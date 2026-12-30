//! 静态资源路由：gzip 协商、弱 ETag/304 与分路径缓存策略。
//!
//! 背景（2026-09 刷新加速实测）：前端打包后 js/css 合计 1MB+，原先无压缩、
//! 无 ETag —— 缓存 5 分钟过期后或硬刷新时，浏览器每次都要重下全量，在
//! 局域网/慢机上肉眼可见地拖慢面板打开。本模块三件事：
//!
//! - **按路径分级的缓存策略**：`assets/` 下**带内容哈希**的文件名（Vite 的
//!   `index-CHecbJNP.js`）字节永不变化 → `max-age=31536000, immutable`（更新即
//!   换名，无需过期重下）；但 `assets/` 里的**固定名共享入口**（import map 指向
//!   的 `panel-vue.js` / `ui-frame/*.js`）每次重建内容都变而名字不变，只能给
//!   `no-cache` 协商（见 [`content_hashed`] 的说明）；HTML（SPA shell）保持
//!   `no-store`；其余给短缓存 + ETag 兜底。
//! - **gzip 协商**：≥1KB 的文本资源（js/css/html/json/svg/map）在
//!   `Accept-Encoding: gzip` 时压缩发送；压缩结果按 (路径, mtime, 大小)
//!   进程内缓存，命中零开销。
//! - **弱 ETag + `If-None-Match` → 304**：协商缓存让"缓存过期但内容未变"
//!   的场景不再重下字节。

use std::collections::HashMap;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use axum::extract::{OriginalUri, State};
use axum::http::header::{
    ACCEPT_ENCODING, CACHE_CONTROL, CONTENT_ENCODING, CONTENT_TYPE, ETAG, IF_NONE_MATCH, VARY,
};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};

use crate::proxy::AppState;

/// 小于该大小的文件不做压缩（省不了多少，还多一层解压开销）。
const GZIP_MIN_BYTES: u64 = 1024;
/// 压缩产出缓存的条目上限（静态目录文件数有限，防御性封顶）。
const GZIP_CACHE_MAX: usize = 128;

/// 支持的压缩编码（2026-11 加 brotli：同内容在 JS/CSS 上再省 15~20%，
/// 远程访问下这部分直接体现在首屏时间上）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Encoding {
    Gzip,
    Brotli,
}

impl Encoding {
    fn header(self) -> &'static str {
        match self {
            Self::Gzip => "gzip",
            Self::Brotli => "br",
        }
    }

    /// 缓存键的编码位（`PathBuf` 不能直接和 `&str` 组合成可 Hash 的键）。
    fn id(self) -> u8 {
        match self {
            Self::Gzip => 1,
            Self::Brotli => 2,
        }
    }
}

struct EncodedEntry {
    modified: SystemTime,
    plain_len: u64,
    body: Arc<Vec<u8>>,
}

fn encoded_cache() -> &'static Mutex<HashMap<(PathBuf, u8), EncodedEntry>> {
    static CACHE: OnceLock<Mutex<HashMap<(PathBuf, u8), EncodedEntry>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// `GET /<path>` —— 静态文件；找不到时回退 SPA shell（客户端路由）。
///
/// 用的是 [`OriginalUri`] 而不是 `Uri`：静态目录里的相对路径与**前端构建时的
/// 基址**是同一个坐标系，`OriginalUri` 是浏览器实际请求的那条（含子路径前缀），
/// 减掉基址正好是目录内路径。改用 `Uri` 的话，子路径部署下 nest 已经剥过前缀，
/// 看着一样，但基址一改（前缀带不带尾斜杠）就会出现两套推导，不如只留一条。
pub async fn static_handler(
    uri: OriginalUri,
    headers: HeaderMap,
    State(state): State<AppState>,
) -> Response {
    let mut response = static_response(uri, headers, state).await;
    // 统一覆盖 SPA、扩展、304 和缺失资源；不限制嵌入来源或动态模块加载。
    let headers = response.headers_mut();
    headers.insert("x-content-type-options", HeaderValue::from_static("nosniff"));
    headers.insert("referrer-policy", HeaderValue::from_static("no-referrer"));
    response
}

async fn static_response(uri: OriginalUri, headers: HeaderMap, state: AppState) -> Response {
    let static_root = PathBuf::from(state.static_dir.as_ref());
    let extensions_root = PathBuf::from(state.extensions_dir.as_ref());
    let requested = strip_base(uri.path(), state.base_path()).trim_start_matches('/');
    let relative = if requested.is_empty() {
        "index.html"
    } else {
        requested
    };

    // ── 模块 UI 扩展：独立根（2026-12） ──
    //
    // 扩展产物由各模块产出，面板产物由面板构建产出**且整目录替换**。两者同处
    // 一棵子树时，发布一次面板就删光全部模块界面（界面上只表现成「全部 N 个
    // 扩展加载失败」，Core 侧清单照发、日志无异常）。这里让它们分家。
    if let Some(inner) = extensions_inner(relative) {
        if let Some((served_root, served)) = resolve_served(&extensions_root, inner).await {
            return serve_file(&served_root, served, &headers, true).await;
        }
        // 升级过渡：旧部署把扩展放在 `<static_dir>/panel-extensions/` 里。
        // 回退读一次，让"只升级二进制、没搬磁盘"的部署继续能用；正式搬迁由
        // `scripts/deploy-web.sh` / `scripts/deploy-extensions.sh` 完成。
        if extensions_root != static_root {
            if let Some((served_root, served)) = resolve_served(&static_root, relative).await {
                return serve_file(&served_root, served, &headers, true).await;
            }
        }
        // 扩展路径**绝不**回 SPA 壳：拿 HTML 去喂 `import()` 只会得到
        // "Unexpected token '<'"，把真正的原因（文件缺失）变成一个语法错误。
        return missing_asset();
    }

    // ── 面板自身产物 + SPA 兜底 ──
    //
    // 词法解析阶段就拒绝绝对路径与 `..`：`root.join("../x")` 再
    // `starts_with(root)` 仍为真（组件前缀相同），旧检查形同虚设。
    // 存在的文件 / SPA shell 都要 canonicalize：符号链接可以指向根外，
    // 词法前缀检查看不见真实目标。
    if let Some((served_root, served)) = resolve_served(&static_root, relative).await {
        return serve_file(&served_root, served, &headers, false).await;
    }
    // 读不到（不存在）→ SPA 兜底：未知**路由**给 app shell；但看起来是
    // 静态资源的路径（`assets/` 前缀或带非 html 扩展名）必须 404——
    // 否则部署后旧标签页请求旧哈希 chunk 会拿到 200 text/html，动态
    // import 失败、异步组件永久空白（2026-10 弹层空白故障根因）。
    if looks_like_asset(relative) {
        return missing_asset();
    }
    match resolve_served(&static_root, "index.html").await {
        Some((served_root, served)) => serve_file(&served_root, served, &headers, false).await,
        None => not_found(),
    }
}

/// 请求路径在**扩展根**里的相对路径（非扩展请求返回 `None`）。
///
/// `panel-extensions/<id>/index.js` → `Some("<id>/index.js")`。
/// 恰好等于 `panel-extensions` 或带尾斜杠（目录请求）时返回 `Some("")` 之外的
/// 形态统一交给调用方判空——目录没有入口文件，本来就是 404。
fn extensions_inner(relative: &str) -> Option<&str> {
    relative.strip_prefix("panel-extensions/")
}

/// 在 `root` 下解析并确认一个**可服务的文件**（存在、不是目录、符号链接没跑出根）。
///
/// 返回 `(真实根, 真实文件)`：真实根用于计算相对路径——缓存策略按"文件名会不会
/// 变"分档，而符号链接跳转后的相对路径与词法路径可能不同。
async fn resolve_served(root: &Path, relative: &str) -> Option<(PathBuf, PathBuf)> {
    let candidate = resolve_static_path(root, relative)?;
    if tokio::fs::metadata(&candidate).await.is_err() {
        return None;
    }
    match real_path_within(root, &candidate).await {
        Some((root, real)) if !real.is_dir() => Some((root, real)),
        _ => None,
    }
}

/// 去掉应用基址前缀（`/agent-panel/assets/x.js` → `/assets/x.js`）。
///
/// 只剥**整段**前缀：`/agent-panelx` 不会被当成 `/agent-panel` 的子路径。
/// 根部署（`base == "/"`）原样返回。
fn strip_base<'a>(path: &'a str, base: &str) -> &'a str {
    if base.is_empty() || base == "/" {
        return path;
    }
    let base = base.trim_end_matches('/');
    match path.strip_prefix(base) {
        Some("") => "/",
        Some(rest) if rest.starts_with('/') => rest,
        _ => path,
    }
}

/// 把请求路径安全地拼到静态根下；任何可能越界的形态返回 `None`。
///
/// URL 里的 `.` 组件无意义但无害；`..` 一律拒绝——静态资源没有合法理由
/// 使用它，而放开后靠 canonicalize 兜底会把语义交给符号链接解析顺序。
fn resolve_static_path(root: &Path, relative: &str) -> Option<PathBuf> {
    let relative = Path::new(relative);
    if relative.is_absolute() {
        return None;
    }
    for component in relative.components() {
        match component {
            Component::Normal(_) | Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return None,
        }
    }
    let joined = root.join(relative);
    // 保留词法检查作为第二道闸（Windows 前缀等边界形态）。
    joined.starts_with(root).then_some(joined)
}

/// canonicalize 候选路径并确认它仍在 canonicalize 后的静态根内。
/// 返回 `(真实根, 真实文件)`；任一步失败或越界都返回 `None`。
async fn real_path_within(root: &Path, candidate: &Path) -> Option<(PathBuf, PathBuf)> {
    let real_root = tokio::fs::canonicalize(root).await.ok()?;
    let real_candidate = tokio::fs::canonicalize(candidate).await.ok()?;
    real_candidate
        .starts_with(&real_root)
        .then_some((real_root, real_candidate))
}

/// 文件名是否带有**内容哈希**（Vite 产物形如 `index-CHecbJNP.js`）。
///
/// 判据：与 web/public/sw.js 一致：`-` + 恰好 8 位 base64url + 点 + ASCII 字母数字扩展名。
///
/// 为什么要判：`assets/` 下**并非全部**带哈希——面板 import map 的共享入口必须是
/// 固定名字（`panel-vue.js` / `ui-frame/NeumorphismButton.js` …），扩展按裸标识符
/// 引用它们，名字一变全部失联（见 `web/panel-shared.entries.json`）。把它们也标
/// 成 immutable，就等于承诺「这个 URL 的字节永不变化」，而事实是每次重建都变。
fn content_hashed(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    let Some((stem, ext)) = name.rsplit_once('.') else {
        return false;
    };
    // 哈希自身也能含 '-'，不能按最后一个 '-' 切分。
    let bytes = stem.as_bytes();
    !ext.is_empty()
        && ext.bytes().all(|b| b.is_ascii_alphanumeric())
        && bytes.len() >= 9
        && bytes[bytes.len() - 9] == b'-'
        && bytes[bytes.len() - 8..]
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

/// 静态文件的 `Cache-Control` 策略（纯函数，便于单测钉住）。
///
/// 判据是**「这个 URL 的字节会不会变」**，不是「它在不在 assets/」：
///
/// | 形状 | 策略 | 典型文件 |
/// |---|---|---|
/// | HTML（SPA 壳） | `no-store, no-cache, must-revalidate` | `index.html` |
/// | 内容哈希名（`foo-<hash>.js`） | `max-age=31536000, immutable` | 构建出的分块 |
/// | 固定名 + 内容会变 | `no-cache`（每次协商，未变化回 304） | import map 共享入口、`panel-extensions/<id>/index.js` |
/// | 其它（图标等） | `max-age=300` | `icons/*.png` |
///
/// 「固定名」这一档是两次真实事故的产物，不要再合并回最后一档：
///
/// - 2026-11：共享入口（`assets/panel-sdk.js` 等）被标成 immutable，升级后老访客
///   长期拿到旧 barrel，其内部带哈希的 chunk 已不存在 → 404 → 全部 UI 扩展消失；
/// - 2026-12：模块 UI 扩展 bundle（`panel-extensions/*/index.js`）落到 `max-age=300`，
///   重装扩展后刷新页面仍是旧界面——**新功能"不见了"**，而服务端磁盘上是新字节。
///   模块的 bundle 路径是编译期常量（`panel-extensions/<id>/index.js`），文件名
///   永远不变，只能靠每次协商 + ETag。
fn cache_control_for(relative: &Path, content_hashed: bool, in_extensions: bool) -> &'static str {
    if relative.extension().and_then(|ext| ext.to_str()) == Some("html") {
        // HTML（SPA shell）禁止任何缓存：no-store 避免浏览器启发式缓存旧壳。
        return "no-store, no-cache, must-revalidate";
    }
    let in_assets = relative.starts_with("assets");
    if in_assets
        && content_hashed
        && !in_extensions
        && !relative.iter().any(|c| c == "panel-extensions")
    {
        // 内容哈希文件名 → 永久强缓存；新构建换名，天然免过期。
        return "public, max-age=31536000, immutable";
    }
    // 模块 UI 扩展：2026-12 起扩展根是 `static_dir` 的**兄弟目录**
    // （`extensions_dir`），`relative` 是相对扩展根算的（`<id>/index.js`），
    // 不再带 `panel-extensions/` 前缀。只用 `relative` 判断会把它们错判成
    // 「其它」拿 `max-age=300` —— 重装扩展后刷新仍是旧界面（2026-12 事故
    // 复发：扩展目录搬家后判据没跟上）。`in_extensions` 由调用方按真实根给出。
    if in_assets || in_extensions || relative.starts_with("panel-extensions") {
        // 固定名：内容随每次重建变化，名字不能变。每次都协商，ETag 让未变化时
        // 只回 304，代价很小。
        return "no-cache";
    }
    "public, max-age=300"
}

async fn serve_file(
    root: &Path,
    file: PathBuf,
    headers: &HeaderMap,
    in_extensions: bool,
) -> Response {
    let metadata = match tokio::fs::metadata(&file).await {
        Ok(metadata) => metadata,
        Err(_) => return not_found(),
    };
    let modified = metadata.modified().unwrap_or(UNIX_EPOCH);
    let plain_len = metadata.len();
    let etag = etag_for(modified, plain_len);
    let relative = file.strip_prefix(root).unwrap_or(&file).to_path_buf();
    let cache_control = cache_control_for(&relative, content_hashed(&file), in_extensions);

    // 条件请求命中：304 空体（协商缓存），ETag/Cache-Control 照常回带。
    if let Some(if_none_match) = headers.get(IF_NONE_MATCH).and_then(|v| v.to_str().ok()) {
        if etag_matches(if_none_match, &etag) {
            return Response::builder()
                .status(StatusCode::NOT_MODIFIED)
                .header(ETAG, &etag)
                .header(CACHE_CONTROL, cache_control)
                .header(VARY, "accept-encoding")
                .body(axum::body::Body::empty())
                .unwrap_or_else(|_| not_found());
        }
    }

    if let Some(encoding) = negotiate_encoding(headers, &file, plain_len) {
        if let Some(body) = encoded_body(&file, modified, plain_len, encoding).await {
            return Response::builder()
                .header(CONTENT_TYPE, content_type(&file))
                .header(CONTENT_ENCODING, encoding.header())
                .header(VARY, "accept-encoding")
                .header(ETAG, &etag)
                .header(CACHE_CONTROL, cache_control)
                .body(axum::body::Body::from((*body).clone()))
                .unwrap_or_else(|_| not_found());
        }
    }

    match tokio::fs::read(&file).await {
        Ok(bytes) => Response::builder()
            .header(CONTENT_TYPE, content_type(&file))
            .header(VARY, "accept-encoding")
            .header(ETAG, &etag)
            .header(CACHE_CONTROL, cache_control)
            .body(axum::body::Body::from(bytes))
            .unwrap_or_else(|_| not_found()),
        Err(_) => not_found(),
    }
}

/// 选出本次要用的压缩编码；不该压（不可压类型 / 太小的文件）返回 `None`。
///
/// **brotli 优先**：同一份 JS/CSS 通常再省 15~20%，而浏览器解 brotli 与解
/// gzip 一样快。客户端不支持 br 时回退 gzip（老浏览器 / 某些代理会剥掉 br）。
fn negotiate_encoding(headers: &HeaderMap, file: &Path, plain_len: u64) -> Option<Encoding> {
    if !compressible_ext(file) || plain_len < GZIP_MIN_BYTES {
        return None;
    }
    if accepts_encoding(headers, Encoding::Brotli) {
        return Some(Encoding::Brotli);
    }
    if accepts_encoding(headers, Encoding::Gzip) {
        return Some(Encoding::Gzip);
    }
    None
}

/// 取压缩产物：进程内缓存命中（路径 + 编码 + mtime + 大小一致）则直接复用，
/// 否则现压并写入缓存。
///
/// 压缩本身跑在 `spawn_blocking` 里：brotli 质量 5 约 10~20 MB/s，一个
/// 2 MB 的 JS 要 100~200 ms——放在 reactor 线程上会把同一瞬间的其它请求
/// （首屏那 20 多个模块）全部堵住。
async fn encoded_body(
    file: &Path,
    modified: SystemTime,
    plain_len: u64,
    encoding: Encoding,
) -> Option<Arc<Vec<u8>>> {
    let key = (file.to_path_buf(), encoding.id());
    if let Ok(cache) = encoded_cache().lock() {
        if let Some(entry) = cache.get(&key) {
            if entry.modified == modified && entry.plain_len == plain_len {
                return Some(Arc::clone(&entry.body));
            }
        }
    }
    let plain = tokio::fs::read(file).await.ok()?;
    let compressed = tokio::task::spawn_blocking(move || compress_bytes(&plain, encoding))
        .await
        .ok()??;
    let body = Arc::new(compressed);
    if let Ok(mut cache) = encoded_cache().lock() {
        if cache.len() >= GZIP_CACHE_MAX {
            cache.clear();
        }
        cache.insert(
            key,
            EncodedEntry {
                modified,
                plain_len,
                body: Arc::clone(&body),
            },
        );
    }
    Some(body)
}

fn compress_bytes(plain: &[u8], encoding: Encoding) -> Option<Vec<u8>> {
    match encoding {
        Encoding::Gzip => gzip_bytes(plain),
        Encoding::Brotli => brotli_bytes(plain),
    }
}

fn gzip_bytes(plain: &[u8]) -> Option<Vec<u8>> {
    let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::new(6));
    encoder.write_all(plain).ok()?;
    encoder.finish().ok()
}

/// brotli 压缩（质量 5、窗口 22 = 4 MiB）。
///
/// 质量取 5 而不是 11：前者体积只差 2~4%，速度是后者的 5~10 倍。静态资源
/// 在首次请求时现压（之后走缓存），所以首屏延迟比"再小 20KB"重要得多。
fn brotli_bytes(plain: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    {
        let mut writer = brotli::CompressorWriter::new(&mut out, 4096, 5, 22);
        writer.write_all(plain).ok()?;
    }
    Some(out)
}

/// 弱 ETag：`W/"<hex 长度>-<hex mtime 纳秒>"`。跨表示（gzip/identity）共用
/// 合规——弱校验只要求语义等价。
fn etag_for(modified: SystemTime, len: u64) -> String {
    let nanos = modified
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    format!("W/\"{len:x}-{nanos:x}\"")
}

/// `If-None-Match` 与当前 ETag 匹配（支持 `*`、多值列表与 W/ 前缀差异）。
fn etag_matches(header_value: &str, etag: &str) -> bool {
    header_value.split(',').any(|candidate| {
        let candidate = candidate.trim();
        if candidate == "*" {
            return true;
        }
        candidate == etag || candidate.trim_start_matches("W/") == etag.trim_start_matches("W/")
    })
}

fn accepts_encoding(headers: &HeaderMap, encoding: Encoding) -> bool {
    let Some(value) = headers.get(ACCEPT_ENCODING).and_then(|v| v.to_str().ok()) else {
        return false;
    };
    value.split(',').any(|part| {
        let mut bits = part.trim().split(';');
        let name = bits.next().unwrap_or("").trim();
        if !name.eq_ignore_ascii_case(encoding.header()) {
            return false;
        }
        let rejected = bits.any(|param| {
            let param = param.trim().replace(' ', "");
            param
                .strip_prefix("q=")
                .and_then(|q| q.parse::<f32>().ok())
                .map(|q| q <= 0.0)
                .unwrap_or(false)
        });
        !rejected
    })
}

fn compressible_ext(file: &Path) -> bool {
    matches!(
        file.extension().and_then(|ext| ext.to_str()),
        Some("js" | "css" | "html" | "json" | "webmanifest" | "svg" | "map" | "txt" | "xml")
    )
}

fn content_type(file: &Path) -> HeaderValue {
    let mime = match file.extension().and_then(|ext| ext.to_str()) {
        Some("html") => "text/html; charset=utf-8",
        Some("js") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json") | Some("map") => "application/json",
        // PWA manifest（XR 巨幕模式 / 独立应用运行的清单）：浏览器推荐注册的
        // 专用 MIME；缺省 application/octet-stream 会被部分实现拒绝解析。
        Some("webmanifest") => "application/manifest+json",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("ico") => "image/x-icon",
        Some("woff2") => "font/woff2",
        _ => "application/octet-stream",
    };
    HeaderValue::from_static(mime)
}

/// 请求路径是否「看起来是静态资源」：`assets/` 前缀，或最后一段带
/// 扩展名且不是 html。路由式路径（`/`、`/settings`）返回 false。
fn looks_like_asset(relative: &str) -> bool {
    if relative.starts_with("assets/") || relative == "assets" {
        return true;
    }
    let last = relative.rsplit('/').next().unwrap_or("");
    match Path::new(last).extension().and_then(|ext| ext.to_str()) {
        Some(ext) => !ext.eq_ignore_ascii_case("html"),
        None => false,
    }
}

/// 缺失静态资源的 404：`no-store` 防止 404 被强缓存（新部署后同名
/// 资源出现时可立即生效）。
fn missing_asset() -> Response {
    let mut response = not_found();
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

fn not_found() -> Response {
    (
        StatusCode::NOT_FOUND,
        [(CONTENT_TYPE, "text/plain; charset=utf-8")],
        "not found",
    )
        .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 剥基址只剥**整段**前缀：`/agent-panelx` 不是 `/agent-panel` 的子路径。
    ///
    /// 这条如果写成 `strip_prefix` 的直接用，`/agent-panelx/assets/a.js` 会被
    /// 剥成 `x/assets/a.js`，等于把别的应用的资源映射进静态目录 —— 路径穿越
    /// 检查拦不住它（仍在根内），但内容是错的。
    #[test]
    fn strip_base_only_removes_whole_segments() {
        assert_eq!(strip_base("/assets/a.js", "/"), "/assets/a.js");
        assert_eq!(
            strip_base("/agent-panel/assets/a.js", "/agent-panel/"),
            "/assets/a.js"
        );
        assert_eq!(strip_base("/agent-panel", "/agent-panel/"), "/");
        assert_eq!(strip_base("/agent-panel/", "/agent-panel/"), "/");
        assert_eq!(
            strip_base("/agent-panelx/assets/a.js", "/agent-panel/"),
            "/agent-panelx/assets/a.js"
        );
        assert_eq!(strip_base("/", "/agent-panel/"), "/");
    }

    #[test]
    fn webmanifest_is_manifest_json_and_gzip_capable() {
        // PWA manifest：浏览器要求（推荐）application/manifest+json；
        // 作为文本资源参与 gzip 协商（XR 巨幕模式的清单依赖此类型）。
        assert_eq!(
            content_type(Path::new("manifest.webmanifest"))
                .to_str()
                .unwrap(),
            "application/manifest+json"
        );
        assert!(compressible_ext(Path::new("manifest.webmanifest")));
    }

    #[test]
    fn existing_types_and_gzip_rules_stay_stable() {
        assert_eq!(
            content_type(Path::new("assets/app.js")).to_str().unwrap(),
            "text/javascript; charset=utf-8"
        );
        assert_eq!(
            content_type(Path::new("index.html")).to_str().unwrap(),
            "text/html; charset=utf-8"
        );
        assert_eq!(
            content_type(Path::new("icons/icon-192.png"))
                .to_str()
                .unwrap(),
            "image/png"
        );
        assert!(compressible_ext(Path::new("assets/app.css")));
        assert!(!compressible_ext(Path::new("icons/icon-192.png")));
    }

    /// 扩展请求被识别成"扩展根内路径"，其它请求一概不碰扩展根。
    ///
    /// 这条是分家的入口判据：判错（比如把 `panel-extensions` 当普通目录）会让
    /// 扩展回落到 `static_dir`，等于没拆。
    #[test]
    fn extensions_requests_are_split_from_panel_output() {
        assert_eq!(
            extensions_inner("panel-extensions/echo-agent.workspace/index.js"),
            Some("echo-agent.workspace/index.js")
        );
        assert_eq!(
            extensions_inner("panel-extensions/echo-agent.prodoc/chunk-abc.js"),
            Some("echo-agent.prodoc/chunk-abc.js")
        );
        // 只是一段前缀同名：不能误判
        assert_eq!(extensions_inner("panel-extensions.js"), None);
        assert_eq!(extensions_inner("panel-extensionsx/a.js"), None);
        assert_eq!(extensions_inner("assets/panel-extensions/a.js"), None);
        assert_eq!(extensions_inner("index.html"), None);
        // 目录请求（尾斜杠）也归扩展分支——它会解析失败并回 404，
        // 不该掉进 SPA 兜底拿一份 HTML。
        assert_eq!(extensions_inner("panel-extensions/"), Some(""));
    }

    /// 扩展根与新布局的落地判定：文件在扩展根里就能服务；不在就**不能**跑到
    /// `static_dir` 之外去找，也不能把目录当文件。
    #[tokio::test]
    async fn resolve_served_only_serves_files_inside_the_root() {
        let base = std::env::temp_dir().join(format!(
            "panel-static-test-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let root = base.join("panel-extensions");
        std::fs::create_dir_all(root.join("echo-agent.workspace")).unwrap();
        std::fs::write(root.join("echo-agent.workspace/index.js"), "export {};").unwrap();
        std::fs::create_dir_all(base.join("secret")).unwrap();
        std::fs::write(base.join("secret/x.js"), "nope").unwrap();

        // 正常命中
        assert!(resolve_served(&root, "echo-agent.workspace/index.js")
            .await
            .is_some());
        // 目录不是可服务文件
        assert!(resolve_served(&root, "echo-agent.workspace")
            .await
            .is_none());
        // 不存在
        assert!(resolve_served(&root, "echo-agent.missing/index.js")
            .await
            .is_none());
        // 越界（词法阶段就该被拦）
        assert!(resolve_served(&root, "../secret/x.js").await.is_none());
        assert!(resolve_served(&root, "/etc/passwd").await.is_none());

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn static_path_components_cannot_escape_root() {
        let root = Path::new("/srv/panel/web");
        assert!(resolve_static_path(root, "assets/app.js").is_some());
        assert!(resolve_static_path(root, "中文/页面.html").is_some());
        assert!(resolve_static_path(root, ".").is_some());
        assert!(resolve_static_path(root, "../secret.txt").is_none());
        assert!(resolve_static_path(root, "assets/../../secret.txt").is_none());
        assert!(resolve_static_path(root, "/etc/passwd").is_none());
        assert!(resolve_static_path(root, "assets/..").is_none());
    }

    #[test]
    fn content_hashed_recognises_vite_names() {
        // 带哈希（Vite 各类形态）
        for name in [
            "assets/index-CHecbJNP.js",
            "assets/style-BXR0LlrB.css",
            "assets/AgentConfigModal-DX9-3SEp.js",
            "assets/NeumorphismIcon-CFyBR-Sk-D2fpR2o8.js",
            "assets/_plugin-vue_export-helper-CHgC5LLL-Cv-XqcBN.js",
            "assets/ProDocPanel-DjVZYVwD.js",
        ] {
            assert!(content_hashed(Path::new(name)), "{name} 应判为带哈希");
        }
        // 固定名（import map 共享入口 / 普通文件）
        for name in [
            "assets/panel-vue.js",
            "assets/panel-sdk.js",
            "assets/panel-components/PanelIcon.js",
            "assets/ui-frame/NeumorphismButton.js",
            "assets/ui-frame/index.js",
            "index.html",
            "manifest.webmanifest",
        ] {
            assert!(!content_hashed(Path::new(name)), "{name} 应判为不带哈希");
        }
    }

    #[test]
    fn shared_asset_cache_cases() {
        let cases: Vec<(String, String, String)> = serde_json::from_str(include_str!(
            "../../../web/src/__tests__/asset-cache-cases.json"
        ))
        .unwrap();
        for (base, path, expected) in cases {
            let relative = strip_base(&path, &base).trim_start_matches('/');
            let inner = extensions_inner(relative);
            let file = Path::new(inner.unwrap_or(relative));
            let policy = cache_control_for(file, content_hashed(file), inner.is_some());
            assert_eq!(policy, expected, "{base} -> {path}");
        }
    }

    /// 面板的共享入口清单是「固定名」的权威来源：任何一个都不能被判成带哈希。
    /// 清单变了（新增共享入口）而分类器误判时，这里直接红。
    #[test]
    fn panel_shared_entries_are_never_immutable() {
        let manifest =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../web/panel-shared.entries.json");
        let Ok(raw) = std::fs::read_to_string(&manifest) else {
            // 脱离完整仓检出（只拷了 crate）时跳过：这不是被测行为。
            return;
        };
        let json: serde_json::Value = serde_json::from_str(&raw).expect("清单应是合法 JSON");
        let entries = json["entries"].as_array().expect("清单应有 entries 数组");
        for entry in entries {
            let output = entry["output"].as_str().expect("每条应有 output");
            // 面板把它拼到 `assets/` 下再对外服务。
            let served = format!("assets/{output}");
            assert!(
                !content_hashed(Path::new(&served)),
                "共享入口 {served} 被判成带哈希，会被标成 immutable —— \
                 它的名字必须固定，内容每次重建都变"
            );
        }
    }

    /// 缓存策略按「URL 的字节会不会变」分档——固定名文件必须每次协商。
    ///
    /// 三条断言各自对应一次事故形态：
    /// - `panel-extensions/*/index.js` 拿到 `max-age=300` → 重装扩展后刷新仍是旧界面；
    /// - 共享入口被判成 immutable → 升级后老访客永久拿旧 barrel（2026-11）；
    /// - 带哈希分块被降级成协商 → 只是多一次 304，但会丢掉 immutable 的收益。
    #[test]
    fn cache_control_matches_url_stability() {
        let cc = |path: &str, hashed: bool| cache_control_for(Path::new(path), hashed, false);

        // 模块 UI 扩展 bundle：固定名 → 必须每次协商。
        assert_eq!(
            cc("panel-extensions/echo-agent.workspace/index.js", false),
            "no-cache",
            "扩展 bundle 是固定文件名，不能强缓存"
        );
        assert_eq!(
            cc("panel-extensions/echo-agent.prodoc/index.js.map", false),
            "no-cache"
        );

        // import map 共享入口：固定名 → 协商。
        assert_eq!(cc("assets/panel-sdk.js", false), "no-cache");

        // 构建分块：带哈希 → immutable。
        assert_eq!(
            cc("assets/index-CHecbJNP.js", true),
            "public, max-age=31536000, immutable"
        );

        // HTML 壳：no-store。
        assert_eq!(
            cc("index.html", false),
            "no-store, no-cache, must-revalidate"
        );

        // 图标等：短缓存。
        assert_eq!(cc("icons/icon-192.png", false), "public, max-age=300");

        // 2026-12 回归：扩展根搬到兄弟目录后，`relative` 是相对扩展根算的
        // （`<id>/index.js`，**没有** `panel-extensions/` 前缀）—— 必须仍判成
        // 固定名档（no-cache），否则重装扩展后刷新仍是旧界面。
        assert_eq!(
            cache_control_for(Path::new("echo-agent.workspace/index.js"), false, true),
            "no-cache",
            "extensions_dir 下的文件必须 no-cache（不能因相对路径无前缀而掉回 max-age=300）"
        );
        assert_eq!(
            cache_control_for(Path::new("echo-agent.ask-user/index.js.map"), false, true),
            "no-cache"
        );
    }

    #[test]
    fn asset_like_paths_are_detected() {
        assert!(looks_like_asset("assets/missing-abc.js"));
        assert!(looks_like_asset("assets/sub/dir"));
        assert!(looks_like_asset("icons/icon-old.png"));
        assert!(looks_like_asset("manifest.webmanifest"));
        assert!(!looks_like_asset("some/unknown/route"));
        assert!(!looks_like_asset("settings"));
        assert!(!looks_like_asset("page.html"));
        assert!(!looks_like_asset("assetsfoo/route"));
    }
}
