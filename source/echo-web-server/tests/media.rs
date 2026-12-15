//! 媒体库路由端到端：`GET /media/{name}` 从媒体目录取文件（Core 落盘的图片），
//! 目录穿越/非法 id 一律 404。

use axum::routing::get;
use axum::Router;
use reqwest::StatusCode;
use tokio::net::TcpListener;

use echo_web_server::media::media_handler;
use echo_web_server::proxy::AppState;

async fn spawn_panel(media_dir: String) -> String {
    spawn_panel_with(
        media_dir,
        vec![echo_web_server::upstreams::UpstreamConfig::direct(
            "core",
            "ws://127.0.0.1:1",
            "",
        )],
    )
    .await
}

/// 指定上游集合的面板实例（SSH 上游取图测试用）。
async fn spawn_panel_with(
    media_dir: String,
    upstreams: Vec<echo_web_server::upstreams::UpstreamConfig>,
) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let app = Router::new()
        .route("/media/{name}", get(media_handler))
        .with_state(AppState::new(
            echo_web_server::upstreams::UpstreamRegistry::new(upstreams, None),
            "/nonexistent".into(),
            media_dir.into(),
            "".into(),
            echo_web_server::ssh::SshTunnels::new(
                std::env::temp_dir().join("echo-panel-test-tunnels"),
            ),
        ));
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    format!("http://127.0.0.1:{}", address.port())
}

fn temp_dir(tag: &str) -> std::path::PathBuf {
    std::env::temp_dir().join(format!(
        "echo-panel-media-test-{tag}-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ))
}

#[tokio::test]
async fn serves_media_file_with_cache_headers() {
    let dir = temp_dir("serve");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("abc.png"), b"PNGDATA").unwrap();
    let base = spawn_panel(dir.to_string_lossy().into_owned()).await;

    let resp = reqwest::get(format!("{base}/media/abc.png")).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(
        resp.headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok()),
        Some("image/png")
    );
    assert!(resp
        .headers()
        .get(reqwest::header::CACHE_CONTROL)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .contains("immutable"));
    assert_eq!(resp.bytes().await.unwrap().as_ref(), b"PNGDATA");

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn rejects_traversal_and_unknown_files() {
    let dir = temp_dir("reject");
    std::fs::create_dir_all(&dir).unwrap();
    // 目录外放一个"机密"文件，穿越尝试必须取不到。
    let outside = dir.parent().unwrap().join("echo-panel-media-outside.txt");
    std::fs::write(&outside, b"secret").unwrap();
    let base = spawn_panel(dir.to_string_lossy().into_owned()).await;

    for path in [
        "/media/missing.png",
        "/media/..%2fecho-panel-media-outside.txt",
        "/media/%2e%2e%2fecho-panel-media-outside.txt",
    ] {
        let resp = reqwest::get(format!("{base}{path}")).await.unwrap();
        assert_eq!(resp.status(), StatusCode::NOT_FOUND, "{path}");
    }

    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_file(&outside);
}

/// SSH 上游但隧道没建起来（未 ensure）时：远端取图静默失败 → 404
/// （与改造前"远端图不可见"行为一致，不得 500）。
#[tokio::test]
async fn ssh_upstream_without_tunnel_returns_404() {
    let dir = temp_dir("ssh-miss");
    std::fs::create_dir_all(&dir).unwrap();
    let ssh = echo_web_server::ssh::SshConfig {
        host: "127.0.0.1".into(),
        user: "nobody".into(),
        ..echo_web_server::ssh::SshConfig::default()
    };
    let base = spawn_panel_with(
        dir.to_string_lossy().into_owned(),
        vec![echo_web_server::upstreams::UpstreamConfig {
            name: "cloud".into(),
            url: String::new(),
            access_token: String::new(),
            ssh: Some(ssh),
            source: String::new(),
        }],
    )
    .await;
    let resp = reqwest::get(format!("{base}/media/missing.png?core=cloud"))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::NOT_FOUND);
    std::fs::remove_dir_all(&dir).ok();
}

// ── 共享文件下载（`share_file`，2026-12）───────────────────────────────

/// `?name=` = 附件下载，且文件名原样回写（中文靠 RFC 5987 的 `filename*`）。
///
/// 这条断言的**动作**比状态码重要：用户点一下得到的文件名，必须是模型说的
/// 那个名字，而不是媒体库里的内容哈希。
#[tokio::test]
async fn download_query_switches_to_attachment_with_original_name() {
    let dir = temp_dir("download");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("deadbeef.csv"), b"a,b\n1,2\n").unwrap();
    let base = spawn_panel(dir.to_string_lossy().into_owned()).await;

    let resp = reqwest::get(format!(
        "{base}/media/deadbeef.csv?name=%E9%94%80%E5%94%AE%E6%95%B0%E6%8D%AE.csv"
    ))
    .await
    .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let disposition = resp
        .headers()
        .get(reqwest::header::CONTENT_DISPOSITION)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .to_string();
    assert!(disposition.starts_with("attachment;"), "{disposition}");
    assert!(
        disposition.contains("filename*=UTF-8''%E9%94%80%E5%94%AE%E6%95%B0%E6%8D%AE.csv"),
        "中文名必须走 filename*：{disposition}"
    );
    // ASCII 兜底那份把非 ASCII 换成下划线（"销售数据" 四个字 → 四个 `_`；
    // 老客户端不认 filename*，只能拿这份）。
    assert!(disposition.contains("filename=\"____.csv\""), "{disposition}");
    assert_eq!(
        resp.headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok()),
        Some("text/csv; charset=utf-8")
    );
}

/// 不带 `?name=` 的老用法不受影响：仍是内联、无 `Content-Disposition`。
#[tokio::test]
async fn plain_media_request_stays_inline() {
    let dir = temp_dir("inline");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("abc.png"), b"PNGDATA").unwrap();
    let base = spawn_panel(dir.to_string_lossy().into_owned()).await;
    let resp = reqwest::get(format!("{base}/media/abc.png")).await.unwrap();
    assert!(resp
        .headers()
        .get(reqwest::header::CONTENT_DISPOSITION)
        .is_none());
}

/// 流式响应：跨多个读块（> 256 KiB）的内容要原样送达，`Content-Length` 对得上。
#[tokio::test]
async fn streams_large_file_with_content_length() {
    let dir = temp_dir("stream");
    std::fs::create_dir_all(&dir).unwrap();
    // 1 MiB + 7 字节：跨多个 256 KiB 的读块。
    let payload: Vec<u8> = (0..(1024 * 1024 + 7)).map(|i| (i % 251) as u8).collect();
    std::fs::write(dir.join("big.bin"), &payload).unwrap();
    let base = spawn_panel(dir.to_string_lossy().into_owned()).await;
    let resp = reqwest::get(format!("{base}/media/big.bin?name=big.bin"))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let expected_len = payload.len().to_string();
    assert_eq!(
        resp.headers()
            .get(reqwest::header::CONTENT_LENGTH)
            .and_then(|value| value.to_str().ok()),
        Some(expected_len.as_str())
    );
    let body = resp.bytes().await.unwrap();
    assert_eq!(body.len(), payload.len());
    assert_eq!(body.as_ref(), payload.as_slice());
}

/// `?name=` 是**模型可控**输入：路径分隔符与引号必须在进响应头之前被削掉。
#[test]
fn download_name_is_sanitized() {
    use echo_web_server::media::sanitize_download_name;
    assert_eq!(sanitize_download_name("../../etc/passwd"), "passwd");
    assert_eq!(sanitize_download_name("a/b\\c.txt"), "c.txt");
    assert_eq!(sanitize_download_name("bad\"name.txt"), "badname.txt");
    // CRLF 是响应头注入的经典形态：控制字符一律丢弃。
    assert_eq!(sanitize_download_name("a\r\nSet-Cookie: x=1"), "aSet-Cookie: x=1");
    assert_eq!(sanitize_download_name("   "), "");
    assert_eq!(sanitize_download_name("..."), "");
    // 超长名字截断（浏览器与响应头都不该被一个巨大名字撑爆）。
    assert_eq!(sanitize_download_name(&"x".repeat(300)).len(), 120);
}
