//! 上游管理 HTTP API（多上游聚合视图，2026-10；SSH 接入 2026-10 末）：
//!
//! - `GET    /api/upstreams`        → 上游列表 + 各链路在线状态（token 脱敏）
//! - `POST   /api/upstreams`        → 新增/更新 `{name, url, access_token?, ssh?}`
//! - `DELETE /api/upstreams/{name}` → 删除
//!
//! 薄路由层：参数解析 + 调用 [`UpstreamRegistry`] + 状态码映射。
//! 在线状态由中继编排层（`proxy.rs`）经共享原子表上报，本层只读；
//! SSH 上游额外合并隧道状态（`ssh::SshTunnels`），隧道未在线时其状态
//! 优先展示（比"连接本地端口被拒"的链路错误信息量高）。
//!
//! 隧道生命周期**跟随配置**：upsert 成功后 ensure（幂等；配置未变复用），
//! 直连上游/删除时摘除。

use std::sync::Arc;

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::Json;
use tracing::warn;

use crate::proxy::AppState;
use crate::ssh::SshConfig;
use crate::upstreams::UpstreamConfig;

/// `GET /api/upstreams` 响应元素。
#[derive(serde::Serialize)]
pub struct UpstreamStatus {
    pub name: String,
    /// 直连地址（SSH 接入时为空串——展示走 `ssh` 字段）。
    pub url: String,
    pub token_set: bool,
    /// 接入方式：`direct`（直连）| `ssh`（SSH 隧道）。
    pub access: String,
    /// 当前是否有活跃中继链路（任一浏览器连接的任一上游链路在线即算）。
    pub online: bool,
    /// 连通性：`online` / `connecting` / `offline`。
    pub connectivity: String,
    /// 认证：`ok` / `failed` / `unknown`。
    pub auth: String,
    /// 最近一次连接错误描述（成功时 None）。
    pub last_error: Option<String>,
    /// 最近检查时间（unix 秒）。
    pub last_checked: u64,
    /// SSH 接入详情（`access = "ssh"` 时非空；**凭据不回传**——
    /// password/passphrase 仅以 `password_set` 标记存在与否）。
    pub ssh: Option<SshStatusView>,
    /// 来源（P2 自动发现）：`manual`（人工配置）/ `discovered`（目录派生）。
    /// 前端据此打「自动」徽标，并在删除时区分确认文案。
    pub source: String,
    /// 上游自报的 Core 版本（管理 WS 握手响应头 `x-echo-agent-version`）。
    ///
    /// `None` = 未知：还没连上过，或对端是旧版 Core（不报这个头）。
    /// 前端据此在卡片上显示 `v0.3.8`——多台上游时用来分辨谁是哪一版。
    pub core_version: Option<String>,
    /// 管理协议号，与软件版本独立；未知时显式返回 null。
    pub protocol_version: Option<u32>,
}

/// SSH 接入的状态视图（脱敏）。
#[derive(serde::Serialize)]
pub struct SshStatusView {
    pub host: String,
    pub port: u16,
    pub user: String,
    pub remote_port: u16,
    pub identity_file: String,
    pub password_set: bool,
    /// 远端媒体库目录（空 = 默认 `~/.local/share/echo-agent-core/media`）。
    pub remote_media_dir: String,
    /// 隧道阶段：`connecting` / `online` / `offline`。
    pub phase: String,
    /// 隧道最近错误（建连/认证失败原因）。
    pub error: Option<String>,
    /// 本地转发端口（展示用）。
    pub local_port: Option<u16>,
}

pub async fn list_upstreams(State(state): State<AppState>) -> impl IntoResponse {
    let list = state.registry.list_with_versions().await;
    let health = state.upstream_health();
    let mut out: Vec<UpstreamStatus> = Vec::with_capacity(list.len());
    for (u, core_version, protocol_version) in list {
        let h = health.get(&u.name);
        let mut connectivity = h
            .map(|x| x.connectivity.clone())
            .unwrap_or_else(|| "offline".into());
        let mut auth = h
            .map(|x| x.auth.clone())
            .unwrap_or_else(|| "unknown".into());
        let mut last_error = h.and_then(|x| x.last_error.clone());
        let mut last_checked = h.map(|x| x.last_checked).unwrap_or(0);

        let ssh = match &u.ssh {
            Some(cfg) => {
                let tunnel = state.tunnels.status(&u.name).await;
                // 隧道非在线时其状态优先（链路错误只是"本地端口被拒"的表象）。
                if let Some(tunnel) = &tunnel {
                    if tunnel.phase != "online" {
                        if tunnel.phase == "connecting" {
                            connectivity = "connecting".into();
                        } else {
                            connectivity = "offline".into();
                        }
                        auth = "unknown".into();
                        last_error = tunnel.error.clone().map(|error| format!("SSH: {error}"));
                        last_checked = now_unix();
                    }
                }
                Some(SshStatusView {
                    host: cfg.host.clone(),
                    port: cfg.port,
                    user: cfg.user.clone(),
                    remote_port: cfg.remote_port,
                    identity_file: cfg.identity_file.clone(),
                    password_set: !cfg.password.is_empty(),
                    remote_media_dir: cfg.remote_media_dir.clone(),
                    phase: tunnel
                        .as_ref()
                        .map(|t| t.phase.clone())
                        .unwrap_or_else(|| "connecting".into()),
                    error: tunnel.as_ref().and_then(|t| t.error.clone()),
                    local_port: tunnel.as_ref().and_then(|t| t.local_port),
                })
            }
            None => None,
        };
        out.push(UpstreamStatus {
            online: connectivity == "online",
            connectivity,
            auth,
            last_error,
            last_checked,
            token_set: !u.access_token.is_empty(),
            access: if ssh.is_some() {
                "ssh".into()
            } else {
                "direct".into()
            },
            source: if u.is_discovered() {
                "discovered".into()
            } else {
                "manual".into()
            },
            name: u.name,
            url: sanitize_url(&u.url),
            ssh,
            core_version,
            protocol_version,
        });
    }
    Json(out)
}

fn now_unix() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// URL 凭据脱敏：`ws://user:pass@host` → `ws://***@host`——凭据
/// 绝不回传给任何能打开面板的人（🟡 修复）。
fn sanitize_url(url: &str) -> String {
    match url.split_once("://") {
        Some((scheme, rest)) => match rest.split_once('@') {
            Some((_creds, host)) => format!("{scheme}://***@{host}"),
            None => url.to_string(),
        },
        None => url.to_string(),
    }
}

/// `POST /api/upstreams` 请求体。
#[derive(serde::Deserialize)]
pub struct UpsertBody {
    pub name: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub access_token: String,
    /// SSH 接入段（出现即"接入方式 = SSH"；编辑时 password/passphrase
    /// 留空 = 保留旧值）。
    #[serde(default)]
    pub ssh: Option<SshConfig>,
    /// 来源（P2 自动发现）：`discovered` = 由 Core 的节点目录派生。
    /// 缺省/`manual` = 人工配置（不能覆盖同名的人工条目，反之亦然）。
    #[serde(default)]
    pub source: String,
}

pub async fn upsert_upstream(
    State(state): State<AppState>,
    Json(body): Json<UpsertBody>,
) -> impl IntoResponse {
    match state
        .registry
        .upsert(UpstreamConfig {
            name: body.name,
            url: body.url,
            access_token: body.access_token,
            ssh: body.ssh,
            source: body.source,
        })
        .await
    {
        Ok(effective) => {
            // 隧道生命周期跟随配置：SSH 上游 ensure（幂等；配置未变直接复用），
            // 直连上游摘除残留隧道。
            if let Some(ssh) = &effective.ssh {
                if let Err(message) = state.tunnels.ensure(&effective.name, ssh).await {
                    warn!(upstream = %effective.name, %message, "ssh tunnel ensure failed");
                    return (StatusCode::INTERNAL_SERVER_ERROR, message).into_response();
                }
            } else {
                state.tunnels.remove(&effective.name).await;
            }
            StatusCode::NO_CONTENT.into_response()
        }
        Err(message) => (StatusCode::BAD_REQUEST, message).into_response(),
    }
}

/// `GET /api/panel-identity` — Panel 身份与自动发现能力的**只读视图**。
///
/// 前端在发起发现前先问一次：`{discover: true}` 才去 POST 派生接入点。
/// **不回传密钥明文**（`panel_key_set` 只表明有没有），与令牌类字段同一条
/// 纪律：能连上的人不需要看见凭据，需要配的人自己在配置文件里填。
///
/// 除发现能力外，这里也带**部署事实**（`embedded` / `layout` / `static_dir`
/// …）：「设置 · 面板 → 部署方式」要把它们原样显示出来。只放进程自己知道
/// 的事实，不做跨进程推断——Core 是二进制装还是源码装，本进程无从得知，
/// 于是干脆不猜（见 `layout`）。
#[derive(serde::Serialize)]
pub struct PanelIdentityView {
    /// 是否配置了 Panel 身份密钥。
    pub panel_key_set: bool,
    /// 是否启用自动发现（`panel_key_set && [federation] discover`）。
    pub discover: bool,
    /// 是否跑在 Core 进程内（`agent-module-panel`）。
    ///
    /// 前端用它区分两种形态：内嵌时 Panel 的生命周期与版本都归 Core，
    /// 「重启 Panel」实际是重启 Core。
    pub embedded: bool,
    /// Panel 版本（`CARGO_PKG_VERSION`）。
    ///
    /// 内嵌形态下它等于 Core 的版本——同一份二进制；独立外壳则是外壳自己的。
    pub version: String,
    /// 部署布局：`installed` | `source` | `unknown`（判定见 [`detect_layout`]）。
    pub layout: String,
    /// 正在服务的前端产物目录（绝对路径；`static_dir` 原值相对时已补全）。
    pub static_dir: String,
    /// 应用基址（恒以 `/` 结尾）。
    pub base_path: String,
    /// 实际监听地址。
    pub bind: String,
    /// 子路径部署时是否同时接受根路径入口。
    pub serve_root: bool,
    /// 模块 UI 扩展的根目录（绝对路径；`[server] extensions_dir` 或其推导值）。
    ///
    /// 界面要能把它原样显示出来：扩展加载失败时**唯一**有效的动作是去这个目录
    /// 里把模块产物补上，而用户/运维在没有路径时只能猜。
    pub extensions_dir: String,
    /// 磁盘上**入口文件缺失**的扩展 id（有目录但没有 `index.js`）。
    ///
    /// 与前端清单交叉就能一眼分开两种失败：清单里有、这里也有 → 文件丢了；
    /// 清单里有、这里没有 → 文件在（那问题在版本/SDK 或 bundle 内容本身）。
    pub extensions_broken: Vec<String>,
    /// 磁盘上真正存在入口文件的扩展 id（诊断用，给"到底装了几个"一个事实）。
    pub extensions_ready: Vec<String>,
}

/// 判定前端产物来自**安装布局**还是**源码目录**。
///
/// 只用一个可自证的事实：`static_dir` 落在哪。
///
/// - `installed`：路径含 `libexec` 段 —— 两条安装脚本（`install.sh` /
///   `install-binary.sh`）都把前端装到 `<prefix>/libexec/…/web`，独立外壳
///   与内嵌形态一致。
/// - `source`：`static_dir` 的某个祖先目录里有 `.git` —— 这是从源码 checkout
///   构建出来的 `web/dist`。
/// - `unknown`：两者都不成立（自定义目录、反向代理挂载的静态站等）。
///
/// **刻意不猜"二进制 vs 源码编译"**：那是 Core 的安装方式，Panel 进程读不到
/// 邻进程的状态文件（前缀/用户都可能不同）。猜错的代价是界面给出一个自信
/// 的错误答案，比 `unknown` 差得多。
fn detect_layout(static_dir: &std::path::Path) -> &'static str {
    // 只看最多 6 层祖先：`<checkout>/web/dist` 是常规形态，更深的查找只会在
    // 大目录树上白跑一遍 stat。
    let mut cursor = Some(static_dir);
    let mut depth = 0;
    while let Some(dir) = cursor {
        if depth > 6 {
            break;
        }
        if let Some(name) = dir.file_name() {
            if name == "libexec" {
                return "installed";
            }
        }
        if dir.join(".git").exists() {
            return "source";
        }
        cursor = dir.parent();
        depth += 1;
    }
    "unknown"
}

/// 扫一遍扩展根，分出「入口文件在」与「只有目录、入口不在」两组 id。
///
/// 只认一层子目录里的 `index.js`（与 `panel-extensions/<id>/index.js` 的约定
/// 一致）：更深的布局没有任何模块在用，多扫一层只会把 `index.js.map` 之类误判。
///
/// 目录不存在时两组都是空——**这不是错误**：没装任何带界面的模块的部署本来
/// 就没有这个目录（`update.sh` 快路径也据此不判坏）。
fn scan_extensions(root: &std::path::Path) -> (Vec<String>, Vec<String>) {
    let mut ready = Vec::new();
    let mut broken = Vec::new();
    let Ok(entries) = std::fs::read_dir(root) else {
        return (ready, broken);
    };
    for entry in entries.flatten() {
        if !entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
            continue;
        }
        let Some(name) = entry.file_name().to_str().map(ToString::to_string) else {
            continue;
        };
        if entry.path().join("index.js").is_file() {
            ready.push(name);
        } else {
            broken.push(name);
        }
    }
    ready.sort();
    broken.sort();
    (ready, broken)
}

pub async fn panel_identity(State(state): State<AppState>) -> impl IntoResponse {
    let panel_key_set = !state.registry.panel_key().is_empty();
    // `static_dir` 配置里可能是相对路径（独立外壳的 `web/dist`）：绝对化一次，
    // 让界面上看到的就是进程真正打开的那个目录。
    let static_dir = std::path::absolute(state.static_dir.as_ref())
        .unwrap_or_else(|_| std::path::PathBuf::from(state.static_dir.as_ref()));
    let layout = detect_layout(&static_dir);
    // 扩展根同样绝对化：它在 `panel-identity` 里是**给人照着敲**的路径。
    let extensions_dir = std::path::absolute(state.extensions_dir.as_ref())
        .unwrap_or_else(|_| std::path::PathBuf::from(state.extensions_dir.as_ref()));
    let (extensions_ready, extensions_broken) = scan_extensions(&extensions_dir);
    Json(PanelIdentityView {
        panel_key_set,
        discover: state.registry.can_discover(),
        embedded: state.embedded,
        version: env!("CARGO_PKG_VERSION").to_string(),
        layout: layout.to_string(),
        static_dir: static_dir.display().to_string(),
        base_path: state.base_path.to_string(),
        bind: state.bind.clone(),
        serve_root: state.serve_root,
        extensions_dir: extensions_dir.display().to_string(),
        extensions_broken,
        extensions_ready,
    })
}

/// `POST /api/upstreams/prune` — 目录收敛：删掉不再被目录提到的**派生**接入点，
/// 以及**同一台机器的重复条目**。
///
/// 请求体给出"当前仍然存在"的地址与名字集合（由前端汇总各 Core 的目录得到），
/// 外加"确认重复"的名字集合。后端只在这一条安全边界内行动：
///
/// - **只删 `source = "discovered"` 的条目**——人工配置的一条都不动；
/// - 判据是地址或名字任一对得上就保留（邻居改别名后地址不变，反之亦然）；
/// - `drop_names` 内的条目**无视保留规则一律删除**（2026-10 身份去重：同一台
///   机器有多个地址时，地址会被"目录里确实提到"保住，只靠 keep 集合永远清
///   不掉；判重跑在前端的 `node_id` 识别里，后端只执行）；
/// - 请求体三项全空/非法 → 400，不做任何删除（宁可留旧条目，也不清空配置）。
#[derive(serde::Deserialize)]
pub struct PruneBody {
    #[serde(default)]
    pub keep_urls: Vec<String>,
    #[serde(default)]
    pub keep_names: Vec<String>,
    /// 确认重复、应当移除的派生接入点名（大小写不敏感）。
    ///
    /// 只对 `source = "discovered"` 生效——这类条目本来就由 Panel 自动管理，
    /// 人工条目永远不会出现在这里（前端也不会把它们放进来）。
    #[serde(default)]
    pub drop_names: Vec<String>,
}

#[derive(serde::Serialize)]
pub struct PruneResult {
    /// 被移除的派生接入点名（空 = 无需清理）。
    pub removed: Vec<String>,
}

pub async fn prune_upstreams(
    State(state): State<AppState>,
    Json(body): Json<PruneBody>,
) -> impl IntoResponse {
    // 空集合 = "全网什么都没有"——这大概率是调用方的 bug 或网络抖动，
    // 不能据此清空所有派生接入点（fail-closed）。
    if body.keep_urls.is_empty() && body.keep_names.is_empty() && body.drop_names.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            "keep_urls / keep_names / drop_names 不能全为空（拒绝清空全部派生接入点）",
        )
            .into_response();
    }
    let keep_urls: std::collections::HashSet<String> = body
        .keep_urls
        .into_iter()
        .map(|u| u.trim().trim_end_matches('/').to_string())
        .collect();
    let keep_names: std::collections::HashSet<String> = body
        .keep_names
        .into_iter()
        .map(|n| n.trim().to_lowercase())
        .collect();
    let drop_names: std::collections::HashSet<String> = body
        .drop_names
        .into_iter()
        .map(|n| n.trim().to_lowercase())
        .filter(|n| !n.is_empty())
        .collect();
    let removed = state
        .registry
        .remove_discovered(&keep_urls, &keep_names, &drop_names)
        .await;
    for name in &removed {
        state.tunnels.remove(name).await;
        warn!(upstream = %name, "discovered upstream pruned (stale or duplicate of a manual upstream)");
    }
    Json(PruneResult { removed }).into_response()
}

pub async fn delete_upstream(
    State(state): State<AppState>,
    Path(name): Path<String>,
) -> impl IntoResponse {
    match state.registry.remove(&name).await {
        Ok(true) => {
            state.tunnels.remove(&name).await;
            StatusCode::NO_CONTENT.into_response()
        }
        Ok(false) => (StatusCode::NOT_FOUND, format!("上游 {name} 不存在")).into_response(),
        Err(message) => (StatusCode::INTERNAL_SERVER_ERROR, message).into_response(),
    }
}

/// 路由定义（无状态绑定——由调用方在主 Router 的静态兜底前
/// merge，共享同一 AppState）。
pub fn routes() -> axum::Router<AppState> {
    axum::Router::new()
        .route(
            "/api/upstreams",
            axum::routing::get(list_upstreams).post(upsert_upstream),
        )
        .route(
            "/api/upstreams/{name}",
            axum::routing::delete(delete_upstream),
        )
        .route("/api/panel-identity", axum::routing::get(panel_identity))
        // 面板安全（2026-11）：访问令牌 + 是否强制认证，运行期可改。
        // 走同一个 route_layer（`require_auth`）：认证开启时，读它本身也要
        // 凭据——否则任何能碰到端口的人都能读到令牌摘要。
        .route(
            "/api/security",
            axum::routing::get(crate::security::get_security).post(crate::security::post_security),
        )
        .route("/api/upstreams/prune", axum::routing::post(prune_upstreams))
}

/// Bearer 认证中间件（2026-10 安全收紧）：token 非空时校验
/// `Authorization: Bearer` 或 `?token=`，未通过 401。由 main.rs 挂载
/// 到 /api/*、/media、/logs 路由（WS 握手在 handler 内单独校验）。
pub async fn require_auth(
    State(state): State<AppState>,
    req: axum::extract::Request,
    next: axum::middleware::Next,
) -> axum::response::Response {
    let token = req
        .uri()
        .query()
        .and_then(|q| q.split('&').find_map(|kv| kv.strip_prefix("token=")))
        .map(str::to_string);
    if !state.authorized(req.headers(), token.as_deref()) {
        return axum::http::StatusCode::UNAUTHORIZED.into_response();
    }
    next.run(req).await
}

// 保持 Arc 链接（文档用）
#[allow(dead_code)]
fn _assert_arc(_: Arc<UpstreamConfig>) {}

#[cfg(test)]
mod layout_tests {
    use super::detect_layout;

    /// 安装布局：两条安装脚本都落到 `<prefix>/libexec/<组件>/web`。
    #[test]
    fn libexec_is_installed() {
        let dir = std::env::temp_dir().join("panel-layout-installed/libexec/echo-agent-core/web");
        assert_eq!(detect_layout(&dir), "installed");
    }

    /// 源码目录：`<checkout>/web/dist`，祖先里有 `.git`。
    #[test]
    fn git_ancestor_is_source() {
        let root = std::env::temp_dir().join(format!("panel-layout-src-{}", std::process::id()));
        let static_dir = root.join("web/dist");
        std::fs::create_dir_all(&static_dir).unwrap();
        std::fs::create_dir_all(root.join(".git")).unwrap();
        assert_eq!(detect_layout(&static_dir), "source");
        std::fs::remove_dir_all(&root).ok();
    }

    /// 两者都不成立时必须是 `unknown`——界面宁可说"未知"，也不猜。
    #[test]
    fn arbitrary_dir_is_unknown() {
        let dir = std::env::temp_dir().join(format!("panel-layout-any-{}", std::process::id()));
        assert_eq!(detect_layout(&dir.join("static/web")), "unknown");
    }
}
