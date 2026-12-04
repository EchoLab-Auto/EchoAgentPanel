//! 日志查看接口：读取 Panel / Core 的 systemd 日志。
//!
//! Core 日志（2026-10 SSH 接入）：`?core=<上游名>` 且该上游为 SSH 接入
//! 时，经隧道在远端执行 journalctl（不再读本机 journal——远程 Core 的
//! 日志本就不在本机）；缺省/直连上游维持本机读取（同机部署行为不变）。
//!
//! ## 两个作用域都要试（2026-12）
//!
//! `journalctl --user` 只覆盖 **user 实例**的 unit。同一套安装也可能落在
//! **系统 journal** 里：容器镜像、`systemctl --system` 安装、或宿主直接以
//! `ExecStart` 拉起 —— 那些部署里 `--user` 恒为 `-- No entries --`，日志页
//! 于是永远显示"未找到"，而 `journalctl -u <unit>` 明明有数据（实测：某容器
//! 部署 Core 的 fd1/2 指向 `/run/systemd/journal/stdout`、unit 属系统级，
//! user 作用域零记录）。
//!
//! 所以读取顺序固定为 **user 优先、系统兜底**：user 有输出就用它（正常用户
//! 部署行为一字不变），空则再查系统 journal。反过来的顺序会让"两处都有同名
//! unit"的机器上读到错误的记录。
//!
//! ## Panel 自己的 unit 是哪个：由 `embedded` 决定
//!
//! 内嵌形态（`agent-module-panel`，Core 的进程内模块）里 Panel 就是 Core 进程
//! 的一部分，它的日志挂在 **Core 的 unit** 下；独立外壳才用自己的 unit。判据
//! 来自 [`AppState::embedded`]（由构造方声明，不是猜 unit 名有没有数据）——
//! 猜错的表现是"独立部署时把 Core 日志当 Panel 日志显示"，比读不到更糟。

use std::process::Command;

use axum::extract::{Query, State};
use axum::http::header::CONTENT_TYPE;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde::Deserialize;

use crate::proxy::AppState;

/// 默认返回最近 300 行；`?lines=N` 可增量控制传输量（前端日志视图默认 100）。
const DEFAULT_LINES: u32 = 300;
const MAX_LINES: u32 = 2000;

/// Core 的 unit 名（两代：历史 `-fixed` 与现役）。
const CORE_UNITS: [&str; 2] = ["echo-agent-core-fixed", "echo-agent-core"];

/// 独立 Panel 外壳的 unit 名（两代）。
const PANEL_UNITS: [&str; 2] = ["echo-agent-panel-fixed", "echo-agent-panel"];

#[derive(Debug, Default, Deserialize)]
pub struct LinesQuery {
    lines: Option<u32>,
    /// 目标上游名（SSH 上游 → 远端 journalctl；其余 → 本机 journal）。
    core: Option<String>,
}

fn clamp_lines(query: &LinesQuery) -> u32 {
    query.lines.unwrap_or(DEFAULT_LINES).clamp(50, MAX_LINES)
}

/// `GET /api/logs/panel?lines=N` — 最近的 Panel 日志。
pub async fn panel_logs(
    Query(query): Query<LinesQuery>,
    State(state): State<AppState>,
) -> Response {
    let n = clamp_lines(&query);
    // 内嵌形态下 Panel 与 Core 同进程、同 unit——读 Panel 自己的 unit 会永远空。
    let units: &[&str] = if state.embedded {
        &CORE_UNITS
    } else {
        &PANEL_UNITS
    };
    let text = tokio::task::spawn_blocking(move || {
        read_journal(units, n).unwrap_or_else(|| missing_text(state.embedded, units, n))
    })
    .await
    .unwrap_or_else(|_| "（日志读取线程异常）".to_string());
    text_response(text)
}

/// `GET /api/logs/core?lines=N&core=<上游名>` — 最近的 Core 日志。
pub async fn core_logs(Query(query): Query<LinesQuery>, State(state): State<AppState>) -> Response {
    let n = clamp_lines(&query);
    // SSH 上游：远端 journalctl（本机 journal 里本就没有它的日志）。
    if let Some(core) = query.core.as_deref().filter(|core| !core.is_empty()) {
        let is_ssh = state
            .registry
            .list()
            .await
            .iter()
            .any(|u| u.name == core && u.ssh.is_some());
        if is_ssh {
            return match state.tunnels.remote_core_logs(core, n).await {
                Ok(text) => text_response(text),
                Err(message) => text_response(format!(
                    "（无法读取远端 Core 日志：{message}）\n提示：确认 SSH 隧道在线（设置·Core 连接），\
                     且 SSH 用户有 journalctl 读取权限（通常为运行 Core 的同一用户；\
                     若远端装在系统作用域，需要 adm / systemd-journal 组）。"
                )),
            };
        }
    }
    let embedded = state.embedded;
    let text = tokio::task::spawn_blocking(move || {
        read_journal(&CORE_UNITS, n).unwrap_or_else(|| missing_text(embedded, &CORE_UNITS, n))
    })
    .await
    .unwrap_or_else(|_| "（日志读取线程异常）".to_string());
    text_response(text)
}

/// 两个作用域都空时的提示：说清查过什么、下一步查哪里。
///
/// 不写"未找到日志"就完事——那句话在过去一年里掩盖了真实原因（作用域不对），
/// 让人以为是日志没产生。
fn missing_text(embedded: bool, units: &[&str], lines: u32) -> String {
    let list = units.join(" / ");
    let panel_hint = if embedded {
        "（本次是内嵌形态：Panel 与 Core 同进程，日志在 Core 的 unit 下）"
    } else {
        ""
    };
    format!(
        "（未在 user 与 system 两个 journal 作用域中找到这些 unit 的日志：{list}；最近 {lines} 行）\n\
         排查：① `journalctl --user -u <unit> -n 50` 与 `journalctl -u <unit> -n 50` 各跑一次；\
         ② `[logging] log_file` 若非空，日志进了轮转文件而不是 journal；\
         ③ 前台启动（无 unit）时日志只在启动它的终端里。{panel_hint}"
    )
}

/// 读取多个单元名的**合并**日志（最近 N 行）。
///
/// 合并而非逐单元取首个非空（2026-10 修复）：`-fixed` 后缀是历史安装的
/// 单元名——单元删除后其旧日志仍留在 journal 里，逐单元策略会命中
/// 「有历史日志但早已停用」的旧单元，把现役单元的日志整个遮蔽
/// （本机实测：面板日志停留在两个月前）。单次合并查询取的是跨单元
/// 的**时间最新 N 行**，现役/历史单元名并存时都能给出正确结果。
///
/// 作用域回退见文件头：先 `--user`，空则系统 journal。
fn read_journal(units: &[&str], lines: u32) -> Option<String> {
    read_journal_in(Scopes::BOTH_CURRENT, units, lines)
}

/// 作用域遍历顺序。`Scopes::BOTH_CURRENT` 是生产语义。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Scopes {
    user_first: bool,
    system: bool,
}

impl Scopes {
    const BOTH_CURRENT: Scopes = Scopes {
        user_first: true,
        system: true,
    };

    /// 按顺序给出要试的作用域（`None` = 不加 `--user`，即系统 journal）。
    fn order(&self) -> Vec<Option<&'static str>> {
        let mut out = Vec::new();
        if self.user_first {
            out.push(Some("--user"));
        }
        if self.system {
            out.push(None);
        }
        out
    }
}

fn read_journal_in(scopes: Scopes, units: &[&str], lines: u32) -> Option<String> {
    read_journal_with("journalctl", scopes, units, lines)
}

/// 可注入可执行文件名的版本：测试用它指向假 journalctl。
///
/// 不用环境变量（并发测试会互相污染），也不把 [`Command`] 抽象成 trait——
/// 这里唯一的外部依赖就是"跑一个进程拿 stdout"，而**参数拼装与作用域顺序**
/// 恰恰是本次要守的东西，换个 trait 会把生产代码绕出一层。
fn read_journal_with(bin: &str, scopes: Scopes, units: &[&str], lines: u32) -> Option<String> {
    for scope in scopes.order() {
        if let Some(text) = read_journal_once(bin, scope, units, lines) {
            return Some(text);
        }
    }
    None
}

/// `journalctl` 的参数表（纯函数：单测直接断言拼装，不依赖能否执行进程）。
///
/// 两代 unit 名放在**同一次**调用里（`-u a -u b`）而不是逐单元循环：
/// journalctl 会返回跨单元时间最新的 N 行，逐单元取首个非空会让已停用的旧
/// 单元残留日志遮蔽现役单元。
fn journal_args(scope: Option<&str>, units: &[&str], lines: u32) -> Vec<String> {
    let mut args: Vec<String> = Vec::new();
    if let Some(flag) = scope {
        args.push(flag.into());
    }
    for unit in units {
        args.push("-u".into());
        args.push((*unit).into());
    }
    args.push("-n".into());
    args.push(lines.to_string());
    args.push("--no-pager".into());
    args.push("-q".into());
    args
}

fn read_journal_once(
    bin: &str,
    scope: Option<&str>,
    units: &[&str],
    lines: u32,
) -> Option<String> {
    let args = journal_args(scope, units, lines);
    let output = Command::new(bin).args(&args).output().ok()?;
    if output.status.success() {
        let stdout = String::from_utf8_lossy(&output.stdout);
        if !stdout.trim().is_empty() {
            return Some(stdout.to_string());
        }
    }
    None
}

fn text_response(text: String) -> Response {
    Response::builder()
        .status(StatusCode::OK)
        .header(CONTENT_TYPE, "text/plain; charset=utf-8")
        .body(axum::body::Body::from(text))
        .unwrap_or_else(|_| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                [(CONTENT_TYPE, "text/plain; charset=utf-8")],
                "internal error",
            )
                .into_response()
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 参数表：user 作用域带 `--user`，两代 unit 名同现于一次调用。
    ///
    /// 这里只断言**拼装**，不跑进程：CI 与容器里 `/tmp` 常挂 `noexec`，
    /// 伪造 journalctl 脚本会以 "Permission denied" 失败，把一条本该稳定
    /// 的断言变成环境探测器。真正要守的是「查哪、按什么顺序、带哪些参数」。
    #[test]
    fn journal_args_carry_both_units_in_one_call() {
        let args = journal_args(Some("--user"), &CORE_UNITS, 120);
        assert_eq!(args[0], "--user");
        assert_eq!(
            args.iter().filter(|a| *a == "-u").count(),
            2,
            "两代 unit 名必须在同一次调用里：{args:?}"
        );
        assert!(args.contains(&"echo-agent-core-fixed".to_string()));
        assert_eq!(
            &args[args.len() - 4..],
            &["-n", "120", "--no-pager", "-q"],
            "尾部固定为 -n <lines> --no-pager -q：{args:?}"
        );
    }

    /// 系统作用是**同一份参数去掉 `--user`**，不是另一套拼装。
    #[test]
    fn system_scope_is_the_same_args_without_user_flag() {
        let user = journal_args(Some("--user"), &CORE_UNITS, 100);
        let system = journal_args(None, &CORE_UNITS, 100);
        assert_eq!(system[0], "-u", "系统作用域必须以 -u 开头：{system:?}");
        assert_eq!(user[1..], system[..], "除 --user 外必须逐字相同");
        assert!(!system.contains(&"--user".to_string()));
    }

    /// 顺序是 user 优先、系统兜底。反过来会在「两处都有同名 unit」的机器上
    /// 读到错误的记录——那比读不到更难排查。
    #[test]
    fn scopes_order_keeps_user_first() {
        assert_eq!(
            Scopes::BOTH_CURRENT.order(),
            vec![Some("--user"), None],
            "顺序：user 优先、系统兜底"
        );
    }

    /// 内嵌形态读 Core 的 unit（Panel 就是 Core 进程），独立形态读自己的。
    #[test]
    fn panel_units_follow_the_embedded_flag() {
        assert_eq!(CORE_UNITS[1], "echo-agent-core");
        assert_eq!(PANEL_UNITS[1], "echo-agent-panel");
        assert_ne!(CORE_UNITS, PANEL_UNITS);
    }

    /// 空提示必须说清「两个作用域都查过」——旧文案只写"未找到日志"，
    /// 把作用域错配掩盖了一年（用户以为是日志没产生）。
    #[test]
    fn missing_text_names_both_scopes_and_embedded_form() {
        let embedded = missing_text(true, &CORE_UNITS, 100);
        assert!(embedded.contains("echo-agent-core"));
        assert!(embedded.contains("内嵌"));
        assert!(embedded.contains("user 与 system"), "必须说清查过两个作用域");

        let standalone = missing_text(false, &PANEL_UNITS, 100);
        assert!(standalone.contains("echo-agent-panel"));
        assert!(!standalone.contains("内嵌"));
    }

    /// 读不到时的兜底：不 panic、返回 None（宁可空也不编造）。
    #[test]
    fn unresolvable_binary_yields_none() {
        assert!(read_journal_with(
            "/nonexistent/journalctl-does-not-exist",
            Scopes::BOTH_CURRENT,
            &CORE_UNITS,
            10
        )
        .is_none());
    }
}
