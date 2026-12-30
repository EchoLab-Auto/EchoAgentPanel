//! 一个已配置上游的重连循环及每次建链的读写泵。循环的取消权交给 bridge。
use super::{
    check_seq, connect_upstream, decode_core_frame, effective_url, heartbeat_interval, jittered,
    next_backoff, now_unix, refresh_multi, resume_gap, AppState, BroadcastReplay, BrowserMessage,
    CoreLink, LinkStats, SeqCheck, Upstream, UpstreamHealth, HEALTHY_LINK_AFTER, RECONNECT_BASE,
    SEND_TIMEOUT,
};
use crate::upstreams::UpstreamConfig;
use futures_util::{
    stream::{SplitSink, SplitStream},
    SinkExt, StreamExt,
};
use std::{
    collections::HashMap,
    sync::{atomic::AtomicBool, Arc},
    time::Duration,
};
use tokio::{
    sync::{mpsc, Mutex, RwLock},
    task::AbortHandle,
    time::Instant,
};
use tokio_tungstenite::{tungstenite::Message, MaybeTlsStream, WebSocketStream};
use tracing::{debug, info, warn};

type CoreSocket = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

#[derive(Clone)]
pub(super) struct LinkContext {
    pub(super) state: AppState,
    pub(super) links: Arc<RwLock<HashMap<String, CoreLink>>>,
    pub(super) event_tx: mpsc::Sender<BrowserMessage>,
    pub(super) multi: Arc<AtomicBool>,
    pub(super) replay: Arc<Mutex<BroadcastReplay>>,
    pub(super) reap_after: Duration,
    pub(super) frame_gzip: bool,
}

impl LinkContext {
    pub(super) fn spawn(&self, cfg: UpstreamConfig) -> AbortHandle {
        tokio::spawn(self.clone().run(cfg)).abort_handle()
    }

    async fn run(self, cfg: UpstreamConfig) {
        let Self {
            state,
            links,
            event_tx,
            multi,
            replay,
            reap_after,
            frame_gzip,
        } = self;
        let name = cfg.name.clone();
        // 断连重连循环：Core 重启/闪断后退避重试（1s→30s），不再
        // 一断即永久离线。浏览器断开（event_tx 关闭）即停止。
        // 连续失败计数：≥5 次进入降级（退避上限 60s），成功复位。
        let mut backoff = RECONNECT_BASE;
        let mut failures: u32 = 0;
        // 上一条连接见到的最后一个扇出序号。重连后拿它和新连接首帧
        // 对比即可算出"断链期间丢了 N 条"——这条日志是判断
        // "core 没发 / 中继没收到 / 中继没转给浏览器"的关键证据。
        let mut last_seq_seen: Option<u64> = None;
        loop {
            // 浏览器已断开（事件出口无接收方）→ 退出整个重连循环。
            // （2026-10 修复：此前该存活检查只在链路建立后的读泵
            // 退出路径可达，失败重试中的循环在浏览器关闭后仍无限
            // 重试——僵尸循环。）
            if event_tx.is_closed() {
                break;
            }
            // 重连中状态（首次与每次重试前）——前端可见"正在连接"。
            state.set_health(
                &name,
                UpstreamHealth {
                    connectivity: "connecting".into(),
                    auth: "unknown".into(),
                    last_error: None,
                    last_checked: now_unix(),
                },
            );
            // 每次尝试都**重新解析**拨号地址：SSH 上游为本地隧道
            // 端口（隧道未就绪时等待而不是误拨）；直连上游为配置地址。
            let url = match effective_url(&state, &cfg).await {
                Some(url) => url,
                None => {
                    state.set_health(
                        &name,
                        UpstreamHealth {
                            connectivity: "connecting".into(),
                            auth: "unknown".into(),
                            last_error: Some("SSH 隧道未就绪，等待重试".into()),
                            last_checked: now_unix(),
                        },
                    );
                    failures = failures.saturating_add(1);
                    tokio::time::sleep(jittered(backoff)).await;
                    backoff = next_backoff(backoff, failures);
                    continue;
                }
            };
            let upstream = Upstream {
                name: Arc::from(cfg.name.as_str()),
                url: Arc::from(url.as_str()),
                access_token: Arc::from(cfg.access_token.as_str()),
            };
            let core = match connect_upstream(&state, &cfg, &upstream).await {
                Ok(connected) => connected.ws,
                Err(failure) => {
                    state.set_health(
                        &name,
                        UpstreamHealth {
                            connectivity: "offline".into(),
                            auth: if failure.kind == "auth" {
                                "failed".into()
                            } else {
                                "unknown".into()
                            },
                            last_error: Some(format!("[{}] {}", failure.kind, failure.message)),
                            last_checked: now_unix(),
                        },
                    );
                    failures = failures.saturating_add(1);
                    tokio::time::sleep(jittered(backoff)).await;
                    backoff = next_backoff(backoff, failures);
                    continue;
                }
            };
            backoff = RECONNECT_BASE;
            failures = 0;
            state.set_online_ok(&name);
            // 存活计时：关闭日志里的 `up_ms` 是判断"是抖动还是真断了"
            // 的关键（几秒就断 = 重连风暴，几十分钟 = 偶发网络事件）。
            let link_started = Instant::now();
            let (core_tx, core_rx) = core.split();
            let (cmd_tx, cmd_rx) = mpsc::channel(256);
            let writer = tokio::spawn(write_core(core_tx, cmd_rx));
            let reader = tokio::spawn(read_core(
                core_rx,
                Reader {
                    name: name.clone(),
                    multi: multi.clone(),
                    events: event_tx.clone(),
                    heartbeat_tx: cmd_tx.clone(),
                    resume_from: last_seq_seen,
                    reap_after,
                    frame_gzip,
                },
            ));
            let abort = reader.abort_handle();
            let writer_abort = writer.abort_handle();
            let replay_tx = cmd_tx.clone();
            links
                .write()
                .await
                .insert(name.clone(), CoreLink { cmd_tx, abort });
            // 链路是**异步**建立的：初始那一次 refresh_multi 可能在
            // links 还空时就跑完，此后只有注册表变更才会重算。必须
            // 在这里（以及断开处）刷新，否则多上游永远多=false →
            // 事件不加 core 壳 → 前端把两个 core 的 TeamsList 合并成
            // 一份，最后一个覆盖前一个（表现为某些 agent 消失）。
            refresh_multi(&state.registry, &multi, &links).await;
            state.set_online_ok(&name);
            // 链路**建成**也记一条：只记关闭时，反复重连在日志里只剩
            // 一串没有对应开头的 close，看不出频率与存活时长。
            info!(
                core = %name,
                url = %upstream.url,
                resumed_from = ?last_seq_seen,
                "upstream link up"
            );
            // 握手期广播补投（见 BroadcastReplay）：本链路晚于浏览器
            // 的发现广播（RequestState / RequestTeamsList）建成时，
            // 把最近的广播帧补发一份——否则这次请求对本链路永久丢失
            // （远端 core 的智能体/会话直到下一次广播前都不会出现）。
            // 先快照再发送，避免持锁跨 await；重放与时序无关、幂等。
            let replay_frames = {
                let guard = replay.lock().await;
                guard.snapshot()
            };
            for frame in replay_frames {
                let _ = tokio::time::timeout(SEND_TIMEOUT, replay_tx.send(frame)).await;
            }
            // 读泵退出 = 链路死亡：**必须在本循环内 await**，绝不能
            // 丢进 spawn 分流——否则外层 loop 每 ~50ms 无脑重连，而
            // 旧 socket 的读半边一直被 reader 持有、永不关闭，到 Core
            // 的连接持续泄漏直至进程 FD 耗尽（EMFILE，Panel 表现为
            // "cannot connect ... Too many open files"）。
            let stats = reader.await.unwrap_or_default();
            if stats.last_seq.is_some() {
                last_seq_seen = stats.last_seq;
            }
            // 链路关闭诊断（2026-10）：把这四条计数写进日志，配合
            // 前端 event-seq 的跳号记录即可定位丢帧发生在哪一跳：
            //   frames/last_seq  → Core 侧发到哪（连续即 Core 正常）
            //   seq_gaps/missed  → core→relay 之间丢了几条
            //   non_json         → 无法归属 core 被丢弃的帧
            //   browser_stalled  → 浏览器侧出口先关，剩余帧由重连补拉
            // 原先这条日志有 `frames > 0` 的前置条件：握手成功但**一帧
            // 没收到**就断的链路完全静默——恰恰是"连上就掉"这种最该
            // 看到的形态。现在无条件记，用 `reason` 区分责任方。
            let reason = if stats.close_reason.is_empty() {
                "unknown (task ended without recording a reason)"
            } else {
                stats.close_reason
            };
            if stats.seq_gaps > 0 || stats.non_json > 0 || stats.browser_stalled {
                warn!(
                    core = %name,
                    frames = stats.frames,
                    compressed = stats.compressed,
                    last_seq = ?stats.last_seq,
                    seq_gaps = stats.seq_gaps,
                    missed = stats.seq_missed,
                    non_json = stats.non_json,
                    browser_stalled = stats.browser_stalled,
                    reason,
                    up_ms = link_started.elapsed().as_millis() as u64,
                    "upstream link closed with dropped frames"
                );
            } else {
                info!(
                    core = %name,
                    frames = stats.frames,
                    compressed = stats.compressed,
                    last_seq = ?stats.last_seq,
                    reason,
                    up_ms = link_started.elapsed().as_millis() as u64,
                    "upstream link closed"
                );
            }
            writer_abort.abort();
            links.write().await.remove(&name);
            refresh_multi(&state.registry, &multi, &links).await;
            state.set_offline(&name, None);
            // 浏览器已断开（event_tx 无接收方）→ 结束重连循环，避免
            // 空转建连。
            if event_tx.is_closed() {
                break;
            }
            // 「连上就被断」的抖动必须退避，不能 50ms 无限重连。
            //
            // 此前这里是**固定 50ms**：建链成功时已把 `backoff` 复位成
            // `RECONNECT_BASE`、`failures = 0`，于是握手成功但立刻掉线
            // 的上游（对端刚重启、代理掐空闲连接、认证通过后策略拒绝）
            // 会以 **20 次/秒**的节奏重建——日志里是一串同秒 close，
            // Core 侧则是一串同秒 accept，双方都看不出是同一个根因。
            //
            // 判据用**存活时长**而不是成败：链路活过
            // `HEALTHY_LINK_AFTER` 才算"这条配置是好的"，随时可重连；
            // 短命链路按连续失败处理，走标准退避（1s→…→60s，±20%）。
            let lived = link_started.elapsed();
            if lived < HEALTHY_LINK_AFTER {
                failures = failures.saturating_add(1);
                let wait = jittered(backoff);
                warn!(
                    core = %name,
                    lived_ms = lived.as_millis() as u64,
                    attempt = failures,
                    retry_in_ms = wait.as_millis() as u64,
                    "upstream link died immediately after connect; backing off"
                );
                tokio::time::sleep(wait).await;
                backoff = next_backoff(backoff, failures);
            } else {
                // 长命链路正常断开（对端重启 / 网络切换）：立即重连，
                // 并复位退避——短命抖动会自己把 `failures` 顶上去。
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }
        }
    }
}

async fn write_core(
    mut core_tx: SplitSink<CoreSocket, Message>,
    mut cmd_rx: mpsc::Receiver<String>,
) {
    while let Some(text) = cmd_rx.recv().await {
        // 空字符串 = 心跳占位
        if text.is_empty() {
            if core_tx
                .send(Message::Ping(Vec::new().into()))
                .await
                .is_err()
            {
                break;
            }
            continue;
        }
        let frame = Message::Text(text.into());
        match tokio::time::timeout(SEND_TIMEOUT, core_tx.send(frame)).await {
            Ok(Ok(())) => {}
            _ => break,
        }
    }
    let _ = core_tx.close().await;
}

struct Reader {
    name: String,
    multi: Arc<AtomicBool>,
    events: mpsc::Sender<BrowserMessage>,
    heartbeat_tx: mpsc::Sender<String>,
    resume_from: Option<u64>,
    reap_after: Duration,
    frame_gzip: bool,
}

async fn read_core(mut core_rx: SplitStream<CoreSocket>, reader: Reader) -> LinkStats {
    let Reader {
        name,
        multi,
        events,
        heartbeat_tx,
        resume_from,
        reap_after,
        frame_gzip,
    } = reader;
    let mut last_frame = Instant::now();
    let mut hb = tokio::time::interval(heartbeat_interval());
    hb.tick().await;
    let mut stats = LinkStats::default();
    let mut resume_pending = resume_from.is_some();
    loop {
        tokio::select! {
            message = core_rx.next() => {
                let message = match message {
                    Some(Ok(m)) => m,
                    // 上游关闭：返回统计供外层写日志。
                    // 分清"对端发 Close/断 TCP"（None）与
                    // "协议或传输错误"（Err）——前者通常是
                    // Core 重启或主动断开，后者常伴版本不匹配。
                    Some(Err(e)) => {
                        warn!(core = %name, error = %e, "upstream read error");
                        stats.close_reason = "upstream read error";
                        break;
                    }
                    None => {
                        stats.close_reason = "upstream stream ended";
                        break;
                    }
                };
                last_frame = Instant::now();
                let forward = match message {
                    Message::Text(text) => {
                        let wrap = multi
                            .load(std::sync::atomic::Ordering::Relaxed);
                        match decode_core_frame(&name, &text, wrap) {
                            Some((out, seq)) => {
                                stats.frames += 1;
                                if let Some(cur) = seq {
                                    // 断链后首帧：报出"core 在无接收方
                                    // 期间发了多少条"（浏览器会按
                                    // since_seq 补拉）。
                                    if resume_pending {
                                        resume_pending = false;
                                        if let Some(prev) = resume_from {
                                            let missed = resume_gap(prev, cur);
                                            if missed > 0 {
                                                warn!(
                                                    core = %name,
                                                    last_seq = prev,
                                                    next_seq = cur,
                                                    missed,
                                                    "relay was disconnected from core: events missed in between \
                                                     (browser re-syncs them via since_seq)"
                                                );
                                            }
                                        }
                                    }
                                    // 同一条连接内的跳号 = WS 层真丢帧。
                                    match check_seq(stats.last_seq, cur) {
                                        SeqCheck::Gap { missed } => {
                                            stats.seq_gaps += 1;
                                            stats.seq_missed += missed;
                                            warn!(
                                                core = %name,
                                                prev_seq = stats
                                                    .last_seq
                                                    .unwrap_or_default(),
                                                next_seq = cur,
                                                missed,
                                                "event frames lost inside the upstream link (core→relay)"
                                            );
                                        }
                                        SeqCheck::Reset => debug!(
                                            core = %name,
                                            prev_seq = stats
                                                .last_seq
                                                .unwrap_or_default(),
                                            next_seq = cur,
                                            "event seq went backwards (core restarted?): re-baselining"
                                        ),
                                        _ => {}
                                    }
                                    stats.last_seq = Some(cur);
                                }
                                // 下行帧压缩（2026-11 远程访问优化）：
                                // 只压大帧（阈值见 ws_compress），
                                // 压不动或未达阈值时照旧发明文——
                                // 这条路径永远不会因为压缩而丢帧。
                                match frame_gzip
                                    .then(|| {
                                        crate::ws_compress::compress_frame(&out)
                                    })
                                    .flatten()
                                {
                                    Some(payload) => {
                                        stats.compressed += 1;
                                        BrowserMessage::Binary(payload.into())
                                    }
                                    None => BrowserMessage::Text(out.into()),
                                }
                            }
                            None => {
                                // 加壳模式下无法解析的帧：无法归属
                                // core，只能丢弃——但要留痕。
                                stats.non_json += 1;
                                continue;
                            }
                        }
                    }
                    Message::Ping(p) => {
                        BrowserMessage::Ping(p.to_vec().into())
                    }
                    Message::Pong(p) => {
                        BrowserMessage::Pong(p.to_vec().into())
                    }
                    Message::Binary(payload) => {
                        // 二进制帧在管理面协议里不存在：收到即视为
                        // 协议不匹配（对方不是本协议的 Core，或版本
                        // 错位）。记长度便于区分"心跳怪包"与"整帧"。
                        warn!(
                            core = %name,
                            bytes = payload.len(),
                            "upstream sent an unexpected binary frame; closing link"
                        );
                        stats.close_reason = "upstream sent binary frame";
                        break;
                    }
                    Message::Close(frame) => {
                        // **关帧码是归因的决定性证据**：1001 = 对端
                        // 进程退出/重启，1000 = 对端主动关，1006/无码
                        // = 传输层异常。以前这里直接 break、码被丢掉，
                        // "Core 主动踢人"与"网络掉线"完全分不开。
                        match &frame {
                            Some(frame) => info!(
                                core = %name,
                                // `CloseCode` 不是 tracing::Value
                                // （枚举），转 u16 才是稳定可聚合的
                                // 数值字段。
                                code = u16::from(frame.code),
                                reason = %frame.reason,
                                "upstream sent close"
                            ),
                            None => info!(
                                core = %name,
                                "upstream sent close (no code)"
                            ),
                        }
                        stats.close_reason = "upstream sent close";
                        break;
                    }
                    _ => continue,
                };
                if events.send(forward).await.is_err() {
                    // 浏览器侧出口已关：本链路剩余事件无处可去。
                    stats.browser_stalled = true;
                    stats.close_reason = "browser side gone (relay torn down)";
                    break;
                }
            }
            _ = hb.tick() => {
                if last_frame.elapsed() > reap_after {
                    // 注意：这判的是**上游**静默（core 侧这么久
                    // 一条帧都没来，含它的 Ping）。空闲会话不该
                    // 走到这里（core 每 30s 有 Ping/Pong 往返）。
                    warn!(
                        core = %name,
                        idle_s = last_frame.elapsed().as_secs(),
                        "core side silent, reaping relay link"
                    );
                    stats.close_reason = "upstream silent (reaper)";
                    break;
                }
                let _ = heartbeat_tx.send(String::new()).await;
            }
        }
    }
    stats
}
