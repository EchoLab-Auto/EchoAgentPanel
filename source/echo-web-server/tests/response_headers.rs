//! 直接调用生产 Router，不启动监听、上游或部署环境探测。
use std::convert::Infallible;
use std::path::PathBuf;

use axum::body::{to_bytes, Body};
use axum::extract::Request;
use axum::http::StatusCode;
use axum::response::Response;
use axum::{Router, ServiceExt};
use echo_web_server::deployment::DeploymentGate;
use echo_web_server::proxy::AppState;
use echo_web_server::runtime::router_with_gate;
use echo_web_server::security::PanelAuth;
use echo_web_server::ssh::SshTunnels;
use echo_web_server::upstreams::{UpstreamConfig, UpstreamRegistry};

struct Fixture(PathBuf);

impl Fixture {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!(
            "panel-headers-{}-{}",
            std::process::id(),
            rand::random::<u64>()
        ));
        std::fs::create_dir(&dir).unwrap();
        Self(dir)
    }

    fn app(&self, base: &str, gate: DeploymentGate) -> Router {
        let path = self.0.to_str().unwrap();
        let state = AppState::new(
            UpstreamRegistry::new(
                vec![UpstreamConfig::direct("core", "ws://127.0.0.1:1", "")],
                None,
            ),
            path.into(),
            path.into(),
            "".into(),
            SshTunnels::new(self.0.join("tunnels")),
        )
        .with_auth(PanelAuth::new("test", true), "127.0.0.1:0".to_owned())
        .with_base_path(base.to_owned())
        .with_serve_root(false);
        router_with_gate(state, gate)
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

// Router 总是 ready；通过 axum 的 ServiceExt 使用其父 trait，无需新增 tower 依赖。
async fn get(
    mut app: impl ServiceExt<Request, Response = Response, Error = Infallible>,
    uri: &str,
    status: StatusCode,
) -> Response {
    let request = Request::get(uri).body(Body::empty()).unwrap();
    let response = app.call(request).await.unwrap();
    assert_eq!(response.status(), status, "{uri}");
    let headers = response.headers();
    for (name, value) in [
        ("x-content-type-options", "nosniff"),
        ("referrer-policy", "no-referrer"),
    ] {
        assert_eq!(headers.get_all(name).iter().count(), 1, "{uri}: {name}");
        assert_eq!(headers[name], value);
    }
    assert!(!headers.contains_key("content-security-policy"));
    assert!(!headers.contains_key("x-frame-options"));
    response
}

#[tokio::test]
async fn api_auth_and_prefix_rejections() {
    let tmp = Fixture::new();
    let app = tmp.app("/panel/", DeploymentGate::disabled());
    get(
        app.clone(),
        "/panel/api/deployment?token=test",
        StatusCode::OK,
    )
    .await;
    get(
        app.clone(),
        "/panel/api/deployment",
        StatusCode::UNAUTHORIZED,
    )
    .await;
    get(app.clone(), "/panel/ws", StatusCode::UNAUTHORIZED).await;
    get(app, "/outside", StatusCode::NOT_FOUND).await;
}

#[tokio::test]
async fn static_and_media_keep_existing_headers_and_body() {
    let tmp = Fixture::new();
    std::fs::write(tmp.0.join("app.js"), "export default 1").unwrap();
    std::fs::write(tmp.0.join("abc.png"), b"PNGDATA").unwrap();
    let app = tmp.app("/", DeploymentGate::disabled());
    get(app.clone(), "/app.js", StatusCode::OK).await;
    let inline = get(app.clone(), "/media/abc.png?token=test", StatusCode::OK).await;
    assert!(!inline.headers().contains_key("content-disposition"));
    let download = get(
        app,
        "/media/abc.png?token=test&name=pic.png",
        StatusCode::OK,
    )
    .await;
    let headers = download.headers();
    assert_eq!(headers["content-type"], "image/png");
    assert_eq!(headers["content-length"], "7");
    assert_eq!(
        headers["cache-control"],
        "public, max-age=31536000, immutable"
    );
    assert!(headers["content-disposition"]
        .to_str()
        .unwrap()
        .starts_with("attachment; filename=\"pic.png\""));
    assert_eq!(to_bytes(download.into_body(), 7).await.unwrap(), "PNGDATA");
}

#[tokio::test]
async fn gate_short_circuit_keeps_no_store() {
    let tmp = Fixture::new();
    let file = tmp.0.join("broken.json");
    std::fs::write(&file, "{").unwrap();
    let app = tmp.app("/", DeploymentGate::at(file));
    let response = get(app, "/", StatusCode::SERVICE_UNAVAILABLE).await;
    assert_eq!(response.headers()["cache-control"], "no-store");
}
