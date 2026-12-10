//! Panel 侧 TOML 配置加载。
//!
//! [`PanelConfig`] — `config/echo-agent-panel.toml`，Web 面板启动时加载
//! （`[logging]` / `[server]` 监听与静态目录 / `[core]` 的 Core 连接地址）。
//! Core 侧配置由 EchoAgentCore 仓库自行定义。
//!

use std::path::Path;

use anyhow::{Context as _, Result};
use serde::Deserialize;

// ── 共享 section ───────────────────────────────────────────────────────────

#[derive(Debug, Clone, Deserialize)]
#[serde(default)]
pub struct LoggingSection {
    pub level: String,
    pub format: String,
    pub log_file: String,
    pub max_file_size_mb: u64,
    pub max_files: usize,
}

impl Default for LoggingSection {
    fn default() -> Self {
        Self {
            level: "info".to_string(),
            format: "text".to_string(),
            log_file: String::new(),
            max_file_size_mb: 20,
            max_files: 5,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(default)]
pub struct ServerSection {
    /// HTTP/WS 监听地址（默认 `0.0.0.0:8080`，允许局域网/外部访问）。
    pub bind_address: String,
    /// 前端静态文件目录（构建后的 `web/dist`）。
    pub static_dir: String,
    /// 媒体库目录（Core 落盘的入站图片；`/media/<id>` 路由从这里读）。
    /// 留空 = 默认 `~/.local/share/echo-agent-core/media`（与 Core 的
    /// `$ECHO_MEDIA_DIR` 缺省一致；两进程同机部署时开箱即用）。
    pub media_dir: String,
    /// 远端媒体缓存目录（SSH 接入时经隧道拉取的图片落这里；`/media/<id>`
    /// 远端命中不到本地媒体库时从这里读/写入）。留空 = 默认
    /// `~/.local/share/echo-agent-panel/media-cache`。
    pub media_cache_dir: String,
    /// 访问令牌（2026-10 安全收紧）：非空时全站（WS/HTTP API/媒体）
    /// 要求 `Authorization: Bearer <token>` 或 `?token=` 查询参数；
    /// 静态前端资源豁免（登录页可加载）。空 = 无认证（仅建议绑
    /// 127.0.0.1 场景使用）。
    #[serde(default)]
    pub access_token: String,
    /// 是否**要求**访问令牌认证（2026-11）。
    ///
    /// 此前"是否生效"由 `access_token` 非空隐式决定，于是"先配好令牌、等
    /// 所有浏览器都拿到再统一开认证"做不到——存进去的那一刻就锁门了。拆成
    /// 两个键之后：令牌可以先存着（`require_token = false`），确认各处都
    /// 拿到之后再打开。
    ///
    /// `require_token = true` 但令牌为空时**不会**锁门（`enforced = false`），
    /// 面板的「设置·面板 → 安全」会把这件事明说——否则用户会把自己关在门外。
    /// 缺省 true：保持"配了令牌就生效"的旧行为。
    #[serde(default = "default_true")]
    pub require_token: bool,
    /// 应用基址（2026-11）。默认 `/` = 独占一个 host 根。
    ///
    /// 被反向代理挂在子路径下时（`https://example.com/agent-panel`）填
    /// `/agent-panel`：所有路由与静态资源都移到该前缀下，`/` 之外的请求由
    /// 外层代理负责。**前端必须用同一个值构建**（`PANEL_BASE=/agent-panel/`），
    /// 否则 HTML 里的资源引用仍指向站点根 —— 典型表现是页面白屏、JS 全部
    /// 404/401。
    #[serde(default = "default_base_path")]
    pub base_path: String,
    /// 子路径部署时，是否**同时**在根路径提供服务（缺省 true）。
    ///
    /// `base_path` 描述的是「这个进程被反向代理挂在哪个前缀下」，不是「这个
    /// 进程只认这个前缀」。两者混作一谈会有个很别扭的副作用：直连监听端口
    /// （`http://10.0.0.5:8080/`）也被要求带前缀，而那条链路上根本没有反向
    /// 代理——本机调试、内网直连、健康检查都会莫名 404。
    ///
    /// 打开（默认）时两个入口都可用：
    ///
    /// - `/agent-panel/...`（规范地址，反代转发用）；
    /// - `/...`（根坐标系，直连用）。
    ///
    /// 根入口**不是重定向**到前缀：重定向只是把「需要加前缀」变成「跳过去之后
    /// 前缀自己出现」，直连的 URL 依旧不是用户想要的那个。
    ///
    /// 什么时候该关掉：把整个 host 都交给面板、又只想让它接管子路径时——
    /// 关掉后前缀之外的请求一律 404，不会落进 SPA 兜底变成「什么都返回 200」。
    #[serde(default = "default_true")]
    pub serve_root: bool,
    /// 模块 UI 扩展 bundle 的根目录（2026-12）。
    ///
    /// 为什么单独一个根：`static_dir` 是**面板自己的构建产物**，发布面板的方式
    /// 是整目录替换（`rm -rf web && cp -a dist web`）。扩展产物却由**各模块**
    /// 产出、落地在 `<static_dir>/panel-extensions/` —— 于是每发布一次面板就
    /// 顺手删掉全部模块界面，界面上只表现成「全部 N 个扩展加载失败」，而 Core
    /// 里模块一切正常（清单照发、日志无异常）。这类事故已发生过两次
    /// （2026-12-07、2026-12-10）。
    ///
    /// 拆成**兄弟目录**之后，替换 `static_dir` 再也碰不到扩展。
    ///
    /// 留空 = 自动取 `static_dir` 的兄弟目录 `panel-extensions`
    /// （`web/dist` → `web/panel-extensions`，安装布局下则是
    /// `<prefix>/libexec/echo-agent-panel/panel-extensions`）。
    ///
    /// 兼容：请求 `panel-extensions/*` 在新根找不到时会回退读
    /// `<static_dir>/panel-extensions`，所以升级**不需要**迁移磁盘上的旧布局
    /// （`scripts/deploy-web.sh` 会顺手搬过去）。
    pub extensions_dir: String,
}

fn default_base_path() -> String {
    "/".to_string()
}

fn default_true() -> bool {
    true
}

impl Default for ServerSection {
    fn default() -> Self {
        Self {
            bind_address: "0.0.0.0:8080".to_string(),
            static_dir: "web/dist".to_string(),
            media_dir: String::new(),
            media_cache_dir: String::new(),
            access_token: String::new(),
            require_token: true,
            base_path: default_base_path(),
            serve_root: true,
            extensions_dir: String::new(),
        }
    }
}

impl ServerSection {
    /// 媒体库目录（配置为空时回退 Core 数据根；HOME 不可用则工作目录）。
    pub fn effective_media_dir(&self) -> std::path::PathBuf {
        let configured = self.media_dir.trim();
        if !configured.is_empty() {
            return std::path::PathBuf::from(configured);
        }
        match std::env::var_os("ECHO_MEDIA_DIR") {
            Some(dir) if !dir.is_empty() => std::path::PathBuf::from(dir),
            _ => match std::env::var_os("HOME") {
                Some(home) => {
                    std::path::PathBuf::from(home).join(".local/share/echo-agent-core/media")
                }
                None => std::path::PathBuf::from("media"),
            },
        }
    }

    /// 远端媒体缓存目录（SSH 拉取的图片；留空 =
    /// `~/.local/share/echo-agent-panel/media-cache`）。
    pub fn effective_media_cache_dir(&self) -> std::path::PathBuf {
        let configured = self.media_cache_dir.trim();
        if !configured.is_empty() {
            return std::path::PathBuf::from(configured);
        }
        match std::env::var_os("HOME") {
            Some(home) if !home.is_empty() => {
                std::path::PathBuf::from(home).join(".local/share/echo-agent-panel/media-cache")
            }
            _ => std::path::PathBuf::from("media-cache"),
        }
    }

    /// 规范化应用基址：恒以 `/` 结尾，根部署为 `/`。
    ///
    /// `agent-panel`、`/agent-panel`、`/agent-panel/` 都归一成 `/agent-panel/`。
    /// 归一化的理由：router 的 `nest` 要求不带尾斜杠（`/agent-panel`），而
    /// 浏览器解析相对引用要求带尾斜杠（否则 `/agent-panelx` 会被当成前缀）。
    /// 两者都从这一个值派生，避免配置里写错一个斜杠就白屏。
    ///
    /// **末尾的 `/` 是有意义的**：`/agent-panel` 与 `/agent-panel/` 在 URL
    /// 语义上是两个地址，浏览器对前者做相对解析会退到 `/`。
    pub fn effective_base_path(&self) -> String {
        normalize_base_path(&self.base_path)
    }

    /// **显式配置**的扩展根（`None` = 没写，应由最终的 `static_dir` 推导）。
    ///
    /// 为什么把"推导"留给调用方：`static_dir` 会在命令行（`--static-dir`）或
    /// 内嵌发现之后才最终确定，而本方法只能看到 TOML 里那份。提前在这里推导，
    /// 一旦命令行覆盖了 `static_dir`，扩展根就会留在旧值上——实测
    /// `--static-dir /x/web` 之后 `extensions_dir` 仍是 `web/panel-extensions`
    /// （相对路径），于是扩展全部读不到。
    pub fn configured_extensions_dir(&self) -> Option<std::path::PathBuf> {
        let configured = self.extensions_dir.trim();
        (!configured.is_empty()).then(|| std::path::PathBuf::from(configured))
    }

    /// 扩展根：显式配置优先，否则取 `static_dir` 的**兄弟**目录。
    ///
    /// 便利方法（给"手里已经有最终 static_dir"的调用方用）；运行库走
    /// [`Self::configured_extensions_dir`] + `static_dir` 推导，理由见上。
    pub fn effective_extensions_dir(&self, static_dir: &std::path::Path) -> std::path::PathBuf {
        self.configured_extensions_dir()
            .unwrap_or_else(|| sibling_extensions_dir(static_dir))
    }
}

/// `static_dir` 的兄弟目录 `panel-extensions`。
///
/// `web/dist` → `web/panel-extensions`；`/x/libexec/echo-agent-panel/web` →
/// `/x/libexec/echo-agent-panel/panel-extensions`。
///
/// 没有父目录的极端输入（`static_dir = ""` 或 `/`）退化为
/// `<static_dir>/panel-extensions`——函数不返回错误，因为调用方是静态文件
/// 服务路径，那里唯一的后果就是"扩展读不到"，不该升级成启动失败。
pub fn sibling_extensions_dir(static_dir: &std::path::Path) -> std::path::PathBuf {
    match static_dir.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent.join("panel-extensions"),
        _ => static_dir.join("panel-extensions"),
    }
}

/// 见 [`ServerSection::effective_base_path`]。
pub fn normalize_base_path(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "/" {
        return "/".to_string();
    }
    let body = trimmed.trim_matches('/');
    if body.is_empty() {
        return "/".to_string();
    }
    format!("/{body}/")
}

#[derive(Debug, Clone, Deserialize)]
#[serde(default)]
pub struct CoreSection {
    /// EchoAgentCore management WebSocket 地址（单上游形态）。
    pub connect_url: String,
    /// Optional bearer token expected by Core's management WebSocket.
    pub access_token: String,
}

impl Default for CoreSection {
    fn default() -> Self {
        Self {
            connect_url: "ws://127.0.0.1:3132".to_string(),
            access_token: String::new(),
        }
    }
}

/// `[[cores]]` 条目（多上游形态，2026-10 聚合视图；SSH 接入 2026-10 末）。
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct UpstreamSection {
    /// 上游名（UI 展示 + 帧打标键）。
    pub name: String,
    pub url: String,
    #[serde(default)]
    pub access_token: String,
    /// SSH 接入参数（出现该段即"接入方式 = SSH"，`url` 被忽略）。
    #[serde(default)]
    pub ssh: Option<crate::ssh::SshConfig>,
    /// 该接入点的来源（P2 自动发现，2026-11）：`manual`（默认，人工配置）
    /// 或 `discovered`（由 Core 的 `FederationDirectory` 派生）。
    ///
    /// 为什么要在配置里留标记：自动派生的条目必须能被**安全移除**（邻居
    /// 从目录里消失后清理），而人工配置的一条都不能自动删。凭"最近是否
    /// 见过"推断不够——重启后面板会把人工条目误判成派生。
    #[serde(default)]
    pub source: String,
}

/// Panel 侧配置：日志、HTTP 服务与 Core 连接。
/// `[federation]` 段（P2 自动发现，2026-11）。
///
/// 只放**Panel 自己的**联邦身份，不放拓扑：拓扑从 Core 的目录事件派生。
#[derive(Debug, Clone, Deserialize)]
#[serde(default)]
pub struct PanelFederationSection {
    /// **Panel 身份密钥**（Core 侧 `[federation] panel_keys` 之一）。
    ///
    /// 自动发现的接入点用这一把密钥连入（而不是各节点的
    /// `management_access_token`）——这正是"一个 Panel 接入全网"的凭据面。
    /// 空 = 不做自动发现（只用手工接入点）。
    pub panel_key: String,
    /// 是否启用自动发现（默认 true；有 `panel_key` 时才真正生效）。
    ///
    /// 关掉它 = 保持"只连我配的那几台"的旧行为（多上游手工维护）。
    pub discover: bool,
}

impl Default for PanelFederationSection {
    fn default() -> Self {
        Self {
            panel_key: String::new(),
            discover: true,
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct PanelConfig {
    pub logging: LoggingSection,
    pub server: ServerSection,
    pub core: CoreSection,
    /// 联邦（Panel 身份密钥 + 自动发现开关）。
    pub federation: PanelFederationSection,
    /// 多上游列表（`[[cores]]`）。
    pub cores: Vec<UpstreamSection>,
    /// `cores` 键是否在配置中出现过（serde 捕获——区分「未配置」与
    /// 「显式空数组」：前者兜底 [core]，后者尊重在线管理的清空）。
    #[serde(skip)]
    pub cores_touched: bool,
}

impl PanelConfig {
    /// 物化上游列表：`cores` 键**出现过**（哪怕空数组——在线管理写
    /// 过的标记）即用之；否则 `[core]` 单上游物化为一条（名为 "core"）。
    /// 命令行 `--core` 覆盖在最后应用（main.rs）。
    pub fn upstreams(&self) -> Vec<UpstreamSection> {
        if self.cores_touched {
            return self.cores.clone();
        }
        vec![UpstreamSection {
            name: "core".to_string(),
            url: self.core.connect_url.clone(),
            access_token: self.core.access_token.clone(),
            ssh: None,
            source: String::new(),
        }]
    }
}

impl PanelConfig {
    /// Load the Panel config file.
    pub fn load(path: &Path) -> Result<Self> {
        let raw = std::fs::read_to_string(path)
            .with_context(|| format!("failed to read config file {}", path.display()))?;
        let mut config: PanelConfig = toml::from_str(&raw)
            .with_context(|| format!("invalid config in {}", path.display()))?;
        // `cores` 键是否出现过（serde 无法自捕获——逐行判非注释表头；
        // 纯文本 contains 会被注释掉的示例 `# [[cores]]` 误命中，导致
        // [core] 兜底静默失效）。
        config.cores_touched = raw.lines().any(|line| {
            let line = line.trim_start();
            // 表头判定：[[ 开头、]] 结尾、中间内容 trim 后恰为 "cores"
            // （兼容 TOML 合法的空格变体 `[[ cores ]]`；注释行 # 开头不命中）。
            line.starts_with("[[")
                && line.ends_with("]]")
                && line[2..line.len() - 2].trim() == "cores"
        });
        validate_logging_level(&config.logging)?;
        Ok(config)
    }
}

fn validate_logging_level(logging: &LoggingSection) -> Result<()> {
    const LOG_LEVELS: &[&str] = &["trace", "debug", "info", "warn", "error"];
    if !LOG_LEVELS.contains(&logging.level.as_str()) {
        anyhow::bail!(
            "[logging] level invalid: \"{}\" (options: {})",
            logging.level,
            LOG_LEVELS.join("/")
        );
    }
    if logging.max_file_size_mb == 0 {
        anyhow::bail!("[logging] max_file_size_mb must be greater than zero");
    }
    if logging.max_files == 0 {
        anyhow::bail!("[logging] max_files must be greater than zero");
    }
    Ok(())
}

#[cfg(test)]
mod cores_touched_tests {
    use super::PanelConfig;

    /// 注释掉的 `# [[cores]]` 示例不得触发 cores_touched（否则 [core]
    /// 兜底静默失效——种子配置即含注释示例）。
    #[test]
    fn commented_cores_header_does_not_touch() {
        let dir = std::env::temp_dir().join(format!("echo-cfg-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("panel.toml");
        std::fs::write(
            &path,
            "[core]\nconnect_url = \"ws://x:1\"\n# [[cores]]\n# name = \"a\"\n",
        )
        .unwrap();
        let cfg = PanelConfig::load(&path).unwrap();
        assert!(!cfg.cores_touched);
        assert_eq!(cfg.upstreams()[0].url, "ws://x:1");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn spaced_cores_header_is_touched() {
        let dir = std::env::temp_dir().join(format!("echo-cfg-test3-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("panel.toml");
        // TOML 合法的 [[ cores ]]（带空格）必须判定 touched——否则静默回退 [core]。
        std::fs::write(
            &path,
            "[core]
connect_url = \"ws://x:1\"
[[ cores ]]
name=\"a\"
url=\"ws://y:2\"
",
        )
        .unwrap();
        let cfg = PanelConfig::load(&path).unwrap();
        assert!(cfg.cores_touched);
        assert_eq!(cfg.upstreams()[0].url, "ws://y:2");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn explicit_empty_cores_is_touched() {
        let dir = std::env::temp_dir().join(format!("echo-cfg-test2-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("panel.toml");
        std::fs::write(
            &path,
            "[core]\nconnect_url = \"ws://x:1\"\n[[cores]]\nname=\"a\"\nurl=\"ws://y:2\"\n",
        )
        .unwrap();
        let cfg = PanelConfig::load(&path).unwrap();
        assert!(cfg.cores_touched);
        assert_eq!(cfg.upstreams()[0].url, "ws://y:2");
        std::fs::remove_dir_all(&dir).ok();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 基址规范化：写三种写法都是同一个前缀，末尾的 `/` 一定要有。
    ///
    /// 末尾斜杠不是洁癖：`/agent-panel` 与 `/agent-panel/` 在 URL 上是两个地址，
    /// 浏览器对前者做相对解析会退到 `/`，表现为「页面打开是别人的」。
    #[test]
    fn base_path_normalizes_to_one_trailing_slash() {
        assert_eq!(normalize_base_path("/"), "/");
        assert_eq!(normalize_base_path(""), "/");
        assert_eq!(normalize_base_path("   "), "/");
        assert_eq!(normalize_base_path("agent-panel"), "/agent-panel/");
        assert_eq!(normalize_base_path("/agent-panel"), "/agent-panel/");
        assert_eq!(normalize_base_path("/agent-panel/"), "/agent-panel/");
        assert_eq!(normalize_base_path("//agent-panel//"), "/agent-panel/");
        assert_eq!(normalize_base_path("a/b"), "/a/b/");
    }

    /// 显式配置的扩展根只在写了的时候生效；没写则返回 `None`，由调用方按
    /// **最终** static_dir 推导（命令行 `--static-dir` 会覆盖配置值）。
    #[test]
    fn extensions_dir_is_only_configured_when_written() {
        let server = ServerSection::default();
        assert_eq!(server.configured_extensions_dir(), None);
        let explicit = ServerSection {
            extensions_dir: " /srv/module-ui ".to_string(),
            ..ServerSection::default()
        };
        assert_eq!(
            explicit.configured_extensions_dir(),
            Some(std::path::PathBuf::from("/srv/module-ui"))
        );
    }

    /// 扩展产物目录默认落在 `static_dir` 的**兄弟**目录。
    ///
    /// 这条钉的是 2026-12 两次「全部扩展加载失败」的结构性修复：面板产物整目录
    /// 替换（`rm -rf web && cp -a dist web`）不该碰到模块产物，所以两者不能是
    /// 父子关系。
    #[test]
    fn extensions_dir_defaults_to_sibling_of_static_dir() {
        let server = ServerSection::default();
        assert!(server.extensions_dir.is_empty(), "缺省不写 = 自动推导");
        assert_eq!(
            server.effective_extensions_dir(std::path::Path::new("web/dist")),
            std::path::PathBuf::from("web/panel-extensions")
        );
        assert_eq!(
            server
                .effective_extensions_dir(std::path::Path::new("/x/libexec/echo-agent-panel/web")),
            std::path::PathBuf::from("/x/libexec/echo-agent-panel/panel-extensions")
        );
        // 极端的无父目录输入不 panic，退化为子目录（读不到扩展而已）。
        assert_eq!(
            server.effective_extensions_dir(std::path::Path::new("/")),
            std::path::PathBuf::from("/panel-extensions")
        );

        // 显式配置优先（自定义布局 / NFS 挂载 / 反代另一台机器的静态站）。
        let explicit = ServerSection {
            extensions_dir: " /srv/module-ui ".to_string(),
            ..ServerSection::default()
        };
        assert_eq!(
            explicit.effective_extensions_dir(std::path::Path::new("web/dist")),
            std::path::PathBuf::from("/srv/module-ui")
        );
    }

    /// 缺省是根：不写 `base_path` 的部署必须与历史行为一致。
    #[test]
    fn base_path_defaults_to_root() {
        let config = PanelConfig::default();
        assert_eq!(config.server.base_path, "/");
        assert_eq!(config.server.effective_base_path(), "/");
    }

    /// `serve_root` 缺省 true：子路径部署时**直连监听端口**也该能在根打开。
    ///
    /// 缺省 false 的后果很具体：本机 `http://10.0.0.5:8080/` 变成 404，而那条
    /// 链路上根本没有反向代理，用户没有任何理由给它加前缀。
    #[test]
    fn serve_root_defaults_to_true_and_can_be_disabled() {
        let config = PanelConfig::default();
        assert!(config.server.serve_root);

        // 不写该键、只写 base_path 时仍然是 true（serde default）。
        let dir = std::env::temp_dir().join(format!("echo-cfg-serve-root-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("panel.toml");
        std::fs::write(&path, "[server]\nbase_path = \"/agent-panel\"\n").unwrap();
        let cfg = PanelConfig::load(&path).unwrap();
        assert!(cfg.server.serve_root);
        assert_eq!(cfg.server.effective_base_path(), "/agent-panel/");

        // 显式关掉：整站交给面板时用严格模式。
        std::fs::write(
            &path,
            "[server]\nbase_path = \"/agent-panel\"\nserve_root = false\n",
        )
        .unwrap();
        let cfg = PanelConfig::load(&path).unwrap();
        assert!(!cfg.server.serve_root);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn panel_config_loads_defaults_and_overrides() {
        let dir = std::env::temp_dir();
        let path = dir.join("echo-panel-config-test.toml");
        std::fs::write(
            &path,
            r#"
[server]
bind_address = "0.0.0.0:9000"

[core]
connect_url = "ws://10.0.0.5:3132"
"#,
        )
        .unwrap();
        let config = PanelConfig::load(&path).unwrap();
        assert_eq!(config.server.bind_address, "0.0.0.0:9000");
        assert_eq!(config.server.static_dir, "web/dist");
        assert_eq!(config.core.connect_url, "ws://10.0.0.5:3132");
        std::fs::remove_file(&path).ok();
    }

    #[test]
    fn default_bind_allows_external_access() {
        let config = PanelConfig::default();
        assert_eq!(config.server.bind_address, "0.0.0.0:8080");
    }

    #[test]
    fn invalid_logging_level_is_rejected() {
        let dir = std::env::temp_dir();
        let path = dir.join("echo-panel-badlog-test.toml");
        std::fs::write(&path, "[logging]\nlevel = \"loud\"\n").unwrap();
        assert!(PanelConfig::load(&path).is_err());
        std::fs::remove_file(&path).ok();
    }

    /// `[[cores]]` 的 `[cores.ssh]` 段解析：默认值 + 覆盖。
    #[test]
    fn upstream_ssh_section_parses() {
        let dir = std::env::temp_dir().join(format!("echo-cfg-ssh-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("panel.toml");
        std::fs::write(
            &path,
            r#"
[[cores]]
name = "cloud"
access_token = "tok"

[cores.ssh]
host = "203.0.113.7"
user = "root"
identity_file = "~/.ssh/cloud"

[[cores]]
name = "direct"
url = "ws://10.0.0.5:3132"
"#,
        )
        .unwrap();
        let cfg = PanelConfig::load(&path).unwrap();
        let upstreams = cfg.upstreams();
        assert_eq!(upstreams.len(), 2);
        let ssh = upstreams[0].ssh.as_ref().expect("ssh section");
        assert_eq!(ssh.host, "203.0.113.7");
        assert_eq!(ssh.user, "root");
        assert_eq!(ssh.port, 22); // 默认值
        assert_eq!(ssh.remote_port, 3132); // 默认值
        assert!(ssh.accept_new_host_key);
        assert!(upstreams[1].ssh.is_none());
        std::fs::remove_dir_all(&dir).ok();
    }
}
