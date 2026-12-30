//! 每个浏览器会话一个路由器。链路注册、重连与任务取消仍归 bridge。
use super::{
    command_name, reject_to_browser, BroadcastReplay, BrowserMessage, CommandRoute, CoreLink,
    LINK_READY_POLL, LINK_READY_WAIT, SEND_TIMEOUT,
};
use std::{collections::HashMap, sync::Arc};
use tokio::{
    sync::{mpsc, Mutex, RwLock},
    time::Instant,
};
use tracing::warn;

pub(super) struct Router {
    pub(super) links: Arc<RwLock<HashMap<String, CoreLink>>>,
    pub(super) replay: Arc<Mutex<BroadcastReplay>>,
    pub(super) events: mpsc::Sender<BrowserMessage>,
}

impl Router {
    // 逐条等待投递结束，后来的广播不能越过仍在等链路的定向命令。
    pub(super) async fn run(self, mut commands: mpsc::Receiver<(CommandRoute, String)>) {
        while let Some((route, text)) = commands.recv().await {
            match route {
                CommandRoute::Target(name) => self.target(name, text).await,
                CommandRoute::Broadcast => self.broadcast(text).await,
                CommandRoute::Unwrapped => self.unwrapped(text).await,
            }
        }
    }

    async fn target(&self, name: String, text: String) {
        // 定向命令：目标链路**异步**建立（页面刚开、远端上游
        // 跨网络建链慢），握手期命令可能先于链路建成到达。
        // **有界等待链路就绪**吸收建链竞态；上游确实离线时
        // 到点丢弃并告警。
        let deadline = Instant::now() + LINK_READY_WAIT;
        loop {
            let sender = {
                let links = self.links.read().await;
                links.get(&name).map(|link| link.cmd_tx.clone())
            };
            if let Some(tx) = sender {
                let _ = tokio::time::timeout(SEND_TIMEOUT, tx.send(text)).await;
                break;
            }
            if Instant::now() >= deadline {
                let command = command_name(&text);
                warn!(
                    core = %name,
                    command = %command,
                    waited_ms = LINK_READY_WAIT.as_millis() as u64,
                    "targeted command dropped: upstream link not ready"
                );
                reject_to_browser(
                    &self.events,
                    &format!(
                        "命令 {command} 未发送：上游 {name} 的链路未就绪（正在重连），稍后会自动恢复"
                    ),
                );
                break;
            }
            tokio::time::sleep(LINK_READY_POLL).await;
        }
    }

    async fn broadcast(&self, text: String) {
        // 客户端显式声明的广播（只读发现命令）。
        // 先记入重放缓冲（供晚建成的链路补投——见
        // BroadcastReplay），再向当前在线链路扇出。
        self.replay.lock().await.remember(&text);
        let links = self.links.read().await;
        for link in links.values() {
            let _ = tokio::time::timeout(SEND_TIMEOUT, link.cmd_tx.send(text.clone())).await;
        }
    }

    async fn unwrapped(&self, text: String) {
        // 以在线链路数判定，与下行按配置数加壳的规则不同。
        // 链路异步建立：握手期命令可能先于链路建成到达（页面
        // 加载即打引导请求）。**有界等待链路就绪**吸收毫秒级
        // 建链竞态；上游确实离线时到点仍丢弃（附告警）。
        let deadline = Instant::now() + LINK_READY_WAIT;
        loop {
            let sender = {
                let links = self.links.read().await;
                if links.len() > 1 {
                    let command = command_name(&text);
                    warn!(
                        command = %command,
                        links = links.len(),
                        "rejected untargeted command (need {{core}} or {{broadcast:true}} envelope)"
                    );
                    reject_to_browser(
                        &self.events,
                        &format!(
                            "命令 {command} 未发送：多上游（{} 条在线链路）下无法确定目标 Agent，请先选择 Agent 后重试",
                            links.len()
                        ),
                    );
                    break;
                }
                links.values().next().map(|link| link.cmd_tx.clone())
            };
            if let Some(tx) = sender {
                let _ = tokio::time::timeout(SEND_TIMEOUT, tx.send(text)).await;
                break;
            }
            if Instant::now() >= deadline {
                warn!("untargeted command dropped: upstream link not ready");
                break;
            }
            tokio::time::sleep(LINK_READY_POLL).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn only_broadcasts_enter_replay_and_each_link_keeps_fifo() {
        let (events, mut errors) = mpsc::channel(1);
        let replay = Arc::new(Mutex::new(BroadcastReplay::new()));
        let (a, mut first) = mpsc::channel(8);
        let (b, mut second) = mpsc::channel(8);
        let link = |cmd_tx| CoreLink {
            cmd_tx,
            abort: tokio::spawn(async {}).abort_handle(),
        };
        let router = Router {
            links: Arc::new(RwLock::new(HashMap::from([
                ("a".into(), link(a)),
                ("b".into(), link(b)),
            ]))),
            replay: replay.clone(),
            events,
        };
        let (tx, rx) = mpsc::channel(4);
        for (route, text) in [
            (CommandRoute::Broadcast, "first"),
            (CommandRoute::Target("a".into()), "private"),
            (CommandRoute::Unwrapped, "ambiguous"),
            (CommandRoute::Broadcast, "last"),
        ] {
            tx.try_send((route, text.into())).unwrap();
        }
        drop(tx);
        router.run(rx).await;
        assert_eq!(first.try_recv().unwrap(), "first");
        assert_eq!(first.try_recv().unwrap(), "private");
        assert_eq!(first.try_recv().unwrap(), "last");
        assert_eq!(second.try_recv().unwrap(), "first");
        assert_eq!(second.try_recv().unwrap(), "last");
        assert!(first.is_empty() && second.is_empty());
        assert!(matches!(errors.try_recv(), Ok(BrowserMessage::Text(_))));
        assert_eq!(replay.lock().await.snapshot(), ["first", "last"]);
    }
}
