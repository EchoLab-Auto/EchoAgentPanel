//! 媒体库 HTTP 路由：`GET /media/{name}` → Core 落盘的入站图片与共享文件。
//!
//! 背景（2026-09-24）：Core 把 QQ 入站图片与面板上传图片落盘到媒体目录
//! （`~/.local/share/echo-agent-core/media`，内容哈希命名），链路上只传
//! `/media/<id>` 引用。浏览器 `<img>` 从这里取图——同源、可懒加载、
//! 可长期强缓存（名字含内容哈希，字节永不变化）。
//!
//! 2026-12 起这里也供**下载**使用（`share_file` 工具）：同一条路由、同一个
//! 目录，区别只在查询参数 `?name=<原名>`——带上它就以附件形式返回，并把原名
//! 写进 `Content-Disposition`。为什么不另开一条路由：字节的取法（本地命中 →
//! SSH 上游隧道 `cat` → 落缓存）已经有且只有这一份实现，复制一份等于把目录
//! 穿越防护、缓存策略、上游回退都写两遍。
//!
//! 安全：id 字符集限定 `[A-Za-z0-9._-]`、拒绝 `.`/`..`、再做前缀包含检查；
//! `?name=` 会过 [`sanitize_download_name`]（去路径、去控制字符、限长）——
//! 它最终进响应头，绝不能直接信任。

mod range;
use range::ByteRange;
use std::io::SeekFrom;
use std::path::{Path as FsPath, PathBuf};

use axum::extract::{Path, Query, State};
use axum::http::header::{
    ACCEPT_RANGES, CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_LENGTH, CONTENT_RANGE, CONTENT_TYPE,
};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use tokio::io::{AsyncReadExt, AsyncSeekExt};

use crate::proxy::AppState;

/// `GET /media/{name}` 查询参数。
#[derive(Debug, Default, serde::Deserialize)]
pub struct MediaQuery {
    /// 媒体所属上游名（前端按消息来源 core 附加；缺省 = 按注册表顺序
    /// 尝试全部 SSH 上游）。仅作优先级提示——本地命中永远优先。
    pub core: Option<String>,
    /// 下载时的原名（`share_file` 生成链接时带）。有值 = 按附件返回。
    pub name: Option<String>,
}

/// `GET /media/{name}`：按名读取媒体文件。
///
/// 取图顺序（2026-10 SSH 接入）：
/// 1. **本地媒体库**（同机 Core 落盘 / 之前拉取的缓存命中——缓存命中在
///    [`crate::ssh::SshTunnels::fetch_media`] 内部走快路径）；
/// 2. **SSH 上游远端拉取**（`?core=` 提示优先，其余 SSH 上游顺序兜底；
///    拉回后落本地缓存，后续请求直接命中）。
///
/// 未配置 SSH 的远端 Core 无法取图（既有约束：媒体目录只在 Core 本机）——
/// 与改造前行为一致（404）。
pub async fn media_handler(
    Path(name): Path<String>,
    Query(query): Query<MediaQuery>,
    State(state): State<AppState>,
    method: Method,
    headers: HeaderMap,
) -> Response {
    if !valid_media_id(&name) {
        return not_found();
    }
    // 有 `?name=` = 下载（附件），没有 = 内联（图片走 `<img>`）。
    let range = ByteRange::parse(&method, &headers);
    let download = query
        .name
        .as_deref()
        .map(sanitize_download_name)
        .filter(|value| !value.is_empty());
    if let Some(response) = read_local(&state.media_dir, &name, download.as_deref(), range).await {
        return response;
    }
    if let Some(response) = fetch_remote(
        &state,
        &name,
        query.core.as_deref(),
        download.as_deref(),
        range,
    )
    .await
    {
        return response;
    }
    not_found()
}

/// 本地媒体库直读（目录穿越防护 + 强缓存头）。
async fn read_local(
    root: &str,
    name: &str,
    download: Option<&str>,
    range: Option<ByteRange>,
) -> Option<Response> {
    let root = PathBuf::from(root);
    let file = root.join(name);
    if !file.starts_with(&root) {
        return None;
    }
    serve_file(&file, download, range).await
}

/// 经 SSH 隧道从远端上游拉取（按提示 core 优先，其余顺序兜底）。
async fn fetch_remote(
    state: &AppState,
    id: &str,
    hint: Option<&str>,
    download: Option<&str>,
    range: Option<ByteRange>,
) -> Option<Response> {
    let upstreams = state.registry.list().await;
    let mut candidates: Vec<String> = Vec::new();
    if let Some(hint) = hint {
        if upstreams.iter().any(|u| u.name == hint && u.ssh.is_some()) {
            candidates.push(hint.to_string());
        }
    }
    for upstream in &upstreams {
        if upstream.ssh.is_some() && !candidates.iter().any(|name| name == &upstream.name) {
            candidates.push(upstream.name.clone());
        }
    }
    for name in candidates {
        match state.tunnels.fetch_media(&name, id).await {
            Ok(path) => {
                if let Some(response) = serve_file(&path, download, range).await {
                    return Some(response);
                }
            }
            Err(error) => {
                // 远端没有/读取失败 → 试下一个上游（未配置 SSH 的上游
                // 根本无法取图，不在此列）。
                tracing::debug!(upstream = %name, media = %id, %error, "remote media fetch failed");
            }
        }
    }
    None
}

/// 把媒体文件流式发给客户端：读一块发一块，不把整份文件读进内存
/// （共享文件可到 3 GiB——整份 `tokio::fs::read` 进 Vec 会把面板进程撑爆）。
async fn serve_file(
    file: &FsPath,
    download: Option<&str>,
    range: Option<ByteRange>,
) -> Option<Response> {
    let mut handle = tokio::fs::File::open(file).await.ok()?;
    let len = handle.metadata().await.ok()?.len();
    let mut builder = Response::builder()
        .header(CONTENT_TYPE, media_content_type(file))
        .header(ACCEPT_RANGES, "bytes");
    if let Some(name) = download {
        // `filename*` 带 UTF-8 编码（RFC 5987）：中文文件名靠它，`filename`
        // 那份是给只认 ASCII 的老客户端兜底（去掉非 ASCII）。
        let ascii: String = name
            .chars()
            .map(|c| {
                if c.is_ascii() && c != '"' && c != '\\' {
                    c
                } else {
                    '_'
                }
            })
            .collect();
        let encoded = percent_encode(name);
        builder = builder.header(
            CONTENT_DISPOSITION,
            format!("attachment; filename=\"{ascii}\"; filename*=UTF-8''{encoded}"),
        );
    }
    let count = if let Some(range) = range {
        let Some((start, end)) = range.resolve(len) else {
            // 已命中文件：416 必须终止查找，不能改用另一上游的同名文件。
            return builder
                .status(StatusCode::RANGE_NOT_SATISFIABLE)
                .header(CACHE_CONTROL, "no-store")
                .header(CONTENT_RANGE, format!("bytes */{len}"))
                .header(CONTENT_LENGTH, 0)
                .body(axum::body::Body::empty())
                .ok();
        };
        handle.seek(SeekFrom::Start(start)).await.ok()?;
        builder = builder
            .status(StatusCode::PARTIAL_CONTENT)
            .header(CONTENT_RANGE, format!("bytes {start}-{end}/{len}"));
        end - start + 1
    } else {
        len
    };
    builder = builder
        .header(CACHE_CONTROL, "public, max-age=31536000, immutable")
        .header(CONTENT_LENGTH, count);
    let handle = handle.take(count);
    let stream = futures_util::stream::unfold(handle, |mut file| async move {
        let mut buf = vec![0u8; 256 * 1024];
        match file.read(&mut buf).await {
            Ok(0) => None,
            Ok(read) => {
                buf.truncate(read);
                Some((Ok::<_, std::io::Error>(axum::body::Bytes::from(buf)), file))
            }
            Err(error) => Some((Err(error), file)),
        }
    });
    builder.body(axum::body::Body::from_stream(stream)).ok()
}

/// 下载文件名的净化：只留最后一段、去控制字符、限长。
///
/// 它会进 `Content-Disposition` 响应头，所以两道都要做：路径分隔符能让
/// 浏览器把文件落到意外位置（`../../x`），`\r\n` 则可以直接切断/伪造响应头。
/// 空结果由调用方当"没有名字"处理。
pub fn sanitize_download_name(raw: &str) -> String {
    let tail = raw.rsplit(['/', '\\']).next().unwrap_or(raw);
    let cleaned: String = tail
        .chars()
        .filter(|c| !c.is_control() && *c != '"')
        .take(120)
        .collect();
    cleaned.trim().trim_matches('.').to_string()
}

/// 百分号编码（RFC 5987 的 `filename*`）；与 Core 侧 `share_file` 同一规则。
fn percent_encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.as_bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*byte as char)
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

/// 媒体 id 校验（字符集 + 非 `.`/`..`）。
pub fn valid_media_id(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

/// 媒体文件的 Content-Type（按扩展名；未知回退八位字节流）。
pub fn media_content_type(file: &std::path::Path) -> HeaderValue {
    let mime = match file
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.to_ascii_lowercase())
        .as_deref()
    {
        Some("gif") => "image/gif",
        Some("png") => "image/png",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("bmp") => "image/bmp",
        Some("svg") => "image/svg+xml",
        Some("avif") => "image/avif",
        // 共享文件（`share_file`）：常见文档 / 数据 / 压缩包。下载场景靠
        // `Content-Disposition: attachment` 定行为，但类型对了浏览器才给对
        // 图标、系统才用对应的默认程序打开。
        Some("pdf") => "application/pdf",
        Some("txt") | Some("log") => "text/plain; charset=utf-8",
        Some("md") => "text/markdown; charset=utf-8",
        Some("csv") => "text/csv; charset=utf-8",
        Some("json") => "application/json",
        Some("zip") => "application/zip",
        Some("gz") => "application/gzip",
        Some("tar") => "application/x-tar",
        Some("mp3") => "audio/mpeg",
        Some("mp4") => "video/mp4",
        Some("wav") => "audio/wav",
        _ => "application/octet-stream",
    };
    // 非 `'static` 的带 charset 值要运行时构造。
    match HeaderValue::from_str(mime) {
        Ok(value) => value,
        Err(_) => HeaderValue::from_static("application/octet-stream"),
    }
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

    #[test]
    fn media_id_validation() {
        assert!(valid_media_id("abc123.png"));
        assert!(valid_media_id("a-b_c.9.webp"));
        assert!(!valid_media_id(""));
        assert!(!valid_media_id("."));
        assert!(!valid_media_id(".."));
        assert!(!valid_media_id("a/b.png"));
        assert!(!valid_media_id("..%2fetc"));
        assert!(!valid_media_id("a b.png"));
    }

    #[test]
    fn content_type_by_extension() {
        let cases = [
            ("a.png", "image/png"),
            ("a.gif", "image/gif"),
            ("a.jpg", "image/jpeg"),
            ("a.jpeg", "image/jpeg"),
            ("a.webp", "image/webp"),
            ("a.bin", "application/octet-stream"),
            ("noext", "application/octet-stream"),
        ];
        for (name, expected) in cases {
            assert_eq!(
                media_content_type(std::path::Path::new(name)),
                HeaderValue::from_static(expected),
                "{name}"
            );
        }
    }
}
