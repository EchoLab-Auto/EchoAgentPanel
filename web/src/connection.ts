//! WebSocket 连接单例：连接 `/ws`，把事件流交给 store，暴露命令发送。
//! （移植自 React 版的 ws.ts useAgentConnection hook。）
//!
//! 韧性设计：
//! - 断线退避重连（500ms 起 ×2，无限重试）：页面可见时上限 3s（部署/重启
//!   后几秒内即恢复，不再「连接中…」卡半分钟）；不可见时上限 30s（省电）
//! - 自愈（heal）：页面回到前台（visibilitychange）或网络恢复（online）时
//!   主动评估连接——已断开则立即重连（不等可能被浏览器冻结的退避定时器）；
//!   显示 OPEN 也可能半死（设备休眠期间对端已消失而本端未察觉），发探测帧，
//!   5s 内无任何下行帧则判死、走标准重连。

import { insecurePanel, requirePatHttps } from './pat-transport';
import { hasGithubPat, singleGithubPat } from './github-pat';
import { watch } from 'vue';
import { state, dispatch } from './store';
import { withBase } from './base';
import { coreForTeam, currentRegion, pickSessionCore, pushToast } from './state';
import { teamKey } from './keys';
import { trackRequest } from './pending';
import {
  dropHeld,
  heldCount,
  hold,
  requiresTeam,
  takeHeldForTeam,
} from './team-guard';
import { resetServiceCalls } from './panel-services';
import { resetModuleOps } from './module-ops';
import { observeEventSeq, resetEventSeq } from './event-seq';
import { notifyPanelExtensionsResync } from './extensions/registry';
import { FRAME_GZIP_PARAM, FrameDecoder, frameGzipQuery } from './ws-codec';
import { expirePendingMessages } from './state_domains/timeline';
import {
  serializeCommand,
  type BackendCommand,
  type BackendEvent,
  type SessionInfo,
} from './protocol';

let socket: WebSocket | null = null;
let started = false;
let retryTimer: number | undefined;
let probeTimer: number | undefined;
/** 最近一次收到下行帧的时间（onopen/onmessage 更新） */
let lastFrameAt = 0;

/**
 * 握手期暂存队列（2026-09-18）。
 *
 * 刷新页面后组件挂载（ShellList/ContextView 等的 onMounted / watch immediate）
 * 会立刻发请求，此时 WS 还在 CONNECTING（实测 t≈43ms，握手完成 t≈81ms）——
 * 旧实现直接判"未连接"弹错并丢弃，于是**每次刷新都弹"未连接到 Core，命令未发送"**，
 * 且这些请求真的丢了。改为握手期静默排队、onopen 引导命令之后按序补发：
 * 既不再误报，也不丢请求（这些请求都幂等，重复发无副作用）。
 */
const pendingCommands: BackendCommand[] = [];
/** 队列上限：握手期正常只有个位数条；上限只用于防御性封顶。 */
const PENDING_LIMIT = 128;

/**
 * 首屏时间线窗口：一次只收最新 N 条（2026-10 分页）。
 *
 * 时间线上限 1024 条、压缩后约 0.6 MB——一次收完既拖慢首帧，也让"只想看最后
 * 一屏"的场景白付传输与解析。渲染窗口本来就是尾部 200 行（`ChatView` 的
 * `WINDOW_INITIAL`），因此首屏也只要 200 条，更早的内容按需向上翻页。
 *
 * 只在**全量**路径生效（`since_seq === 0`）：增量是缺口补齐，截断会让游标与
 * 实际内容不一致。
 */
export const TIMELINE_INITIAL_WINDOW = 200;

/**
 * 请求时间线（**唯一入口**：全量/增量的窗口策略只在这里决定）。
 *
 * `sinceSeq > 0` = 增量补齐：必须**原样**请求缺口，不能带窗口（截断会让
 * 已加载列表与游标不一致，下次增量就会重复拉整段）。
 * `sinceSeq === 0` = 全量首屏：带 `limit: TIMELINE_INITIAL_WINDOW`，只取最新
 * 一屏，更早的内容由 `RequestTimelineEarlier` 向上翻页（渲染窗口本来就只画
 * 尾部 200 行，收全 1024 条是纯浪费）。
 *
 * 集中成一处的原因：此前 `RequestTrunkTimeline` 在 6 个调用点各拼一次参数
 * （connection 引导、App 的 team 切换/兜底/core 解析），漏一个就会走"全量
 * 收 1024 条"的老路径——分页对用户而言就像没生效。
 */
export function requestTimeline(
  teamId: string | null,
  sinceSeq: number,
  core?: string,
): void {
  sendCommand(
    {
      RequestTrunkTimeline: {
        team_id: teamId,
        since_seq: sinceSeq,
        limit: sinceSeq === 0 ? TIMELINE_INITIAL_WINDOW : undefined,
      },
    },
    core,
  );
}

/** 断线重连退避上限：可见时 3s（尽快恢复），不可见时 30s（省电/省资源）。 */
export const RETRY_CAP_VISIBLE_MS = 3_000;
export const RETRY_CAP_HIDDEN_MS = 30_000;

/** 下一档退避：翻倍，上限按页面可见性取。 */
export function nextRetryMs(current: number, visible: boolean): number {
  return Math.min(current * 2, visible ? RETRY_CAP_VISIBLE_MS : RETRY_CAP_HIDDEN_MS);
}

function pageVisible(): boolean {
  return typeof document === 'undefined' || document.visibilityState !== 'hidden';
}

export function startConnection(): void {
  if (started) return;
  started = true;
  // 暂存重放的触发器：`activeTeamId` 一旦解析（并且该人格确实在列表里），
  // 把挂载期积压的会话命令补发出去。注册在 startConnection 而不是模块顶层
  // ——测试 import 本模块时不该有副作用。
  watch(
    () => [state.activeTeamId, state.teams.length] as const,
    () => flushHeldTeamCommands(),
  );
  let retryMs = 500;

  const connect = () => {
    if (retryTimer !== undefined) {
      window.clearTimeout(retryTimer);
      retryTimer = undefined;
    }
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    // Bearer 认证（2026-10）：token 存 localStorage，首访可用
    // ?token=<token> 播种（随后从 URL 擦除防泄漏）。
    const token = ensurePanelToken();
    // 下行帧压缩协商（2026-11 远程访问优化）：只有明确声明支持的连接，
    // 中继才会发压缩帧——旧前端/不支持的浏览器拿到的仍是明文，行为不变。
    const params = new URLSearchParams();
    if (token) params.set('token', token);
    const frameGzip = frameGzipQuery();
    if (frameGzip) params.set(FRAME_GZIP_PARAM, frameGzip);
    const qs = params.toString() ? `?${params.toString()}` : '';
    // 子路径部署时必须是 `/agent-panel/ws`：手写 URL 不会被 vite 的 base 重写，
    // 漏了这一步就是「页面能开、WS 永远连不上」。
    const ws = new WebSocket(`${proto}//${window.location.host}${withBase('/ws')}${qs}`);
    // 压缩帧是**二进制帧**（魔数 + gzip）：默认 `binaryType` 是 'blob'，
    // 那样每次都要异步读 Blob 才能判断是不是压缩帧。设成 'arraybuffer'
    // 后 `onmessage` 里能同步比对 4 字节魔数。
    ws.binaryType = 'arraybuffer';
    socket = ws;
    // 每条连接一条解码链（顺序只在同一条连接内有意义；重连换链可避免
    // 旧连接的挂起解压拖住新连接的帧）。
    const decoder = new FrameDecoder((reason) => console.warn('[ws]', reason));

    ws.onopen = () => {
      if (socket !== ws) {
        ws.close(); // 迟到的旧连接：直接丢弃
        return;
      }
      // 不复用旧连接的模块归档/进度：断线期间可能换了上游，或漏掉任务终态。
      state.modulesByCore = Object.create(null);
      state.moduleInstallByCore = Object.create(null);
      state.moduleInstall = null;
      state.connected = true;
      retryMs = 500;
      // 重置断开提示标志：下次掉线重新提示一次（2026-10 Toast 去风暴）。
      disconnectedNotified = false;
      lastFrameAt = Date.now();
      // 时间线到达标志按"本次连接"计：重连后若无缓存需要重新加载，
      // 聊天区据此显示「正在加载时间线…」而不是「暂无消息」（见 ChatView）。
      state.timelineArrivedOnce = false;
      // 上游清单先落位（本地 HTTP 快照）：`knownCores` 决定命令能否加壳
      // 路由，而它原本只由「收到某 core 的事件」填充——首屏在事件到达前
      // 发的命令都是裸帧，中继在多上游下直接拒收（`rejected untargeted
      // command`，且不回执），对应的数据就永远不出现。用已知上游名预填，
      // 让第一批命令就能定向。
      for (const upstream of state.upstreams) state.knownCores.add(upstream.name);
      // 新连接 = 新基线：Core 的序号是进程级连续的，但重连窗口里丢掉的帧
      // 由下面的 since_seq 补拉负责，不该在重连后第一帧被误判成"跳号"
      // （见 event-seq.ts）。
      resetEventSeq();
      // 重连后清空运行期状态：Core 若已重启，运行中的分支全部消失，
      // 残留的 tab 会永远卡在"运行中"（僵尸标签）。
      // 任务列表归提供它的模块（各有 `panel-ui` 扩展自己处理重连）。
      state.activities = {};
      // 时间线**不再清空**（2026-09 刷新加速）：内存里的 teamTimelines 与
      // 磁盘缓存（trunk-cache）在页面加载时已还原，清空只会让刷新后的首屏
      // 白等一次全量。改为按游标请求增量（since_seq）：Core 侧对"窗口滚出/
      // 游标超前"都会回退全量（响应带 full 标志时这里整体替换），
      // 因此保留旧内容不会造成错配。
      // Bootstrap the panel state on (re)connect.
      // 先广播只读发现命令（RequestState/RequestTeamsList）：必须发往全部在线
      // core，Panel 才能知道有哪些上游。timeline 见下方——core 未知时只能裸
      // 广播，TeamsList 到达后由 App 的 teams watcher 定向补拉（覆盖竞态结果）。
      const broadcastBootstrap: BackendCommand[] = [
        // 只读且需要"发现全部上游"：裸广播给所有在线 core（中继白名单放行）。
        'RequestState',
        // 实例管理数据不在这里预取：打开通用实例面板时按实例经
        // InvokeInstanceOp 自行刷新；无实例（或多实例未指定实例）时预取
        // 必被 Core 拒绝，平白弹出"实例未找到"提示。
        'RequestTeamsList',
      ];
      for (const command of broadcastBootstrap) {
        ws.send(broadcastEnvelope(command));
      }
      // 定向引导（重连场景补发）：单值管理面（实例/Shell 会话）仅当目标
      // 区域已解析时发送。首访（activeRegion 未定）跳过——多上游下这两条
      // 会因解析不出目标被拒发并弹「尚未选择 agent」误报 toast，且随后
      // TeamsList 到达时 App.vue 的 activeRegion watcher 会统一拉全
      // （含这两条），重发纯属重复请求（2026-10 审计修复）。
      if (currentRegion(state)) {
        sendCommand('RequestModulesList');
        sendCommand('RequestInstanceStatus');
        sendCommand({ RequestShellSessions: { team_id: null } });
      }
      // 上次使用的 Agent 的 timeline：经 sendCommand 走统一路由（多上游下
      // core 已从 localStorage 还原/teams 已知时定向；未知则裸广播，
      // TeamsList 到达后 App watcher 会再定向补拉，覆盖竞态结果）。
      let savedTeam: string | null = null;
      let savedCore: string | null = null;
      try {
        savedTeam = localStorage.getItem('echo-panel-active-team');
        savedCore = localStorage.getItem('echo-panel-active-team-core');
      } catch {
        // ignore storage errors (private mode)
      }
      if (savedTeam) {
        const cachedSeq = state.teamTimelines[teamKey(savedCore, savedTeam)]?.seq ?? 0;
        requestTimeline(savedTeam, cachedSeq);
      }
      // 补发握手期暂存的命令（见 pendingCommands 注释）：**重新解析**
      // 目标 core 再加壳发送——入队时的路由可能基于不完整的 teams/会话表。
      for (const queued of pendingCommands) {
        const core = resolveTargetCore(queued);
        const queuedPayload = core
          ? JSON.stringify({ core, frame: { type: 'command', payload: queued } })
          : serializeCommand(queued);
        ws.send(queuedPayload);
      }
      pendingCommands.length = 0;
    };

    ws.onmessage = (message) => {
      // 旧连接可能在 onclose 之后才交付已排队的 message。新连接已经建立时
      // 必须整帧丢弃，否则旧库的高 revision 会在 bootstrap 后污染新基线。
      if (socket !== ws) return;
      lastFrameAt = Date.now();
      // 压缩帧异步解：解码链保证**交付顺序**与到达顺序一致（见 ws-codec 的
      // 顺序说明）。普通帧在链空闲时同步交付，时序与改前完全相同。
      decoder.push(message.data, (text) => {
        if (socket !== ws) return; // 解压期间连接可能已经被替换
        handleFrameText(text);
      });
    };

    ws.onclose = () => {
      if (socket !== ws) return; // 旧连接的迟到事件，忽略
      socket = null;
      state.connected = false;
      // 在飞的面板服务调用全部作废：连接已经没了，回执不可能再来。
      // 必须 **reject** 而不是静默清表——调用方的 `await` 会挂住，视图的
      // 加载态就永远收不掉（2026-11 工作区「看不到文件浏览器」的同款形状）。
      resetServiceCalls('与后端断开');
      resetModuleOps('与后端断开');
      // Toast 去风暴（2026-10 巡检）：仅"已连接后掉线"的首次弹提示
      // ——此前每次 onclose 都弹（服务宕机时每 ≤30s 一条刷屏）。断开
      // 期间的重试不再提示；重连成功由 onopen 的「已连接」提示收尾。
      if (!disconnectedNotified) {
        disconnectedNotified = true;
        pushToast(state, '与后端断开，正在重连…', 'error');
      }
      // 可见时退避封顶 3s：本次等待也按当前可见性封顶（从后台切回前台时
      // 由 heal() 立即重连，不等旧的长定时器）。
      const visible = pageVisible();
      const wait = Math.min(retryMs, visible ? RETRY_CAP_VISIBLE_MS : RETRY_CAP_HIDDEN_MS);
      retryTimer = window.setTimeout(connect, wait);
      retryMs = nextRetryMs(retryMs, visible);
    };

    ws.onerror = () => {
      ws.close();
    };
  };

  // 立即重连：清空可能挂着的退避定时器并复位退避。
  const reconnectNow = () => {
    retryMs = 500;
    connect();
  };

  // 断开提示一次性标志（见 onclose；onopen 复位）。
  let disconnectedNotified = false;

  // 自愈评估：前台可见 / 网络恢复时调用。
  const heal = () => {
    const current = socket;
    if (!current || current.readyState === WebSocket.CLOSED) {
      // 已断开：退避定时器可能被浏览器冻结（标签页休眠），立即重连
      reconnectNow();
      return;
    }
    if (current.readyState !== WebSocket.OPEN) return; // CONNECTING/CLOSING 交给原生回调
    // OPEN 也可能半死：发轻量探测帧（RequestTeamsList 幂等且响应小），
    // 5s 内无任何下行帧 → 判死，主动关闭走标准重连（全量重建）。
    const sentAt = Date.now();
    try {
      current.send(broadcastEnvelope('RequestTeamsList'));
    } catch {
      current.close();
      return;
    }
    if (probeTimer !== undefined) window.clearTimeout(probeTimer);
    probeTimer = window.setTimeout(() => {
      probeTimer = undefined;
      if (socket === current && lastFrameAt < sentAt) current.close();
    }, 5000);
  };
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') heal();
  });
  window.addEventListener('online', heal);

  // 空闲看门狗（2026-10）：WebSocket 可能「半死」——readyState 仍是 OPEN，
  // 但一条帧也收不到（中继任务卡住 / NAT 静默丢弃 / 代理缓冲挂起）。此时
  // 既不触发 onclose（没有"断开"提示），也不会走上面的事件监听自愈：
  // 表现就是「问了之后工具行一直在读秒、等多久都不动，刷新才恢复」。
  //
  // 只要页面可见且超过 WATCHDOG_IDLE_MS 没有任何下行帧，就走 heal()
  // 的探测逻辑（发幂等 RequestTeamsList，5s 无响应即主动 close → 标准
  // 重连 + 按游标增量对账）。空闲会话也会每 45s 产生一次小请求，代价
  // 可忽略（core 侧每 30s 本来就发 Ping）。
  const WATCHDOG_TICK_MS = 30_000;
  const WATCHDOG_IDLE_MS = 45_000;
  window.setInterval(() => {
    // 顺手清理超时未认领的乐观行（2026-11）：`UserInput` 彻底丢失时（断线、
    // Core 拒收且未回推），那条"发送中"会一直挂在时间线末尾。借这里已有的
    // 30s tick 做，不另起定时器；页面隐藏时也无所谓——看不见的东西不急着清。
    expirePendingMessages(state);
    if (document.visibilityState !== 'visible') return;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    if (Date.now() - lastFrameAt < WATCHDOG_IDLE_MS) return;
    heal();
  }, WATCHDOG_TICK_MS);

  connect();
}

/**
 * 显式广播信封：只读发现命令（`RequestState`/`RequestTeamsList`）需要发往
 * 全部在线上游。中继不再按命令名猜只读，改由客户端声明 `broadcast: true`。
 */
function broadcastEnvelope(command: BackendCommand): string {
  return JSON.stringify({ broadcast: true, frame: { type: 'command', payload: command } });
}

/**
 * 发送一次「有响应等待」的请求：登记加载跟踪 + 发命令（见 pending.ts）。
 *
 * `key` 是视图本地命名（如 `'context'`、`'settings:teams'`），同一 key
 * 重复发送即覆盖（重试/切换重拉语义）。`targetCore` 显式指定路由目标
 * （02a S3：实例 op 通道恒显式传 core）；缺省沿用命令自身解析。
 */
export function sendPending(command: BackendCommand, key: string, targetCore?: string): void {
  // **先发再登记**（2026-10 修复）：`sendCommand` 可能**拒发**——多上游下解析
  // 不出目标时不猜、直接弹 toast 并返回 false，命令根本没出去。此前先登记后
  // 发送：拒发时那条等待没人销账，`usePending` 会一路推到 `timeout`
  // （20s），期间面板显示"正在加载…"、内容区空白。用户看到的就是「点开是空
  // 的，过很久才提示，刷新一下又好了」。
  //
  // 现在拒发即不登记：视图当场停在 `idle`（配合各视图的空态文案），
  // toast 已经把原因说清楚了。
  const sent = sendCommand(command, targetCore);
  if (!sent) return;
  // 登记时带上解析出的目标 core：多上游下广播/竞态响应不会误销账别的 core
  // 的等待（见 pending.ts::resolvePendingEvent）。
  trackRequest(key, command, resolveTargetCore(command, targetCore) ?? null);
}

/**
 * 处理一帧**已解封装**的下行文本：拆壳 → dispatch → 序号连续性校验。
 *
 * 从 `onmessage` 里提取出来的原因：压缩帧要经解码链异步交付（见 ws-codec），
 * 而这里必须是"拿到明文就能直接跑"的纯函数形状，否则那段逻辑要嵌两层闭包。
 */
function handleFrameText(text: string): void {
  // 多上游信封（聚合视图，2026-10）：`{core: "<上游名>", frame: <WsMessage>}`。
  // 单上游时中继不加壳，事件就在顶层。
  const { core, event, seq, entry } = parseFrame(text);
  if (event) {
    // 事件信封只用来登记"已知区域"。activeRegion（当前运行区域）是
    // **派生量**——由选中的 agent / 会话决定（App.vue 的 teams watcher
    // 与 onSessionPick），绝不随事件流漂移。
    if (core) state.knownCores.add(core);
    dispatch(event, core, entry ?? undefined);
  }
  // 事件流连续性校验（2026-10，见 event-seq.ts）：序号跳号 = 中间有帧
  // 没到。先 dispatch（让本帧先落地、游标更准），再按游标补拉。
  const observation = observeEventSeq(core, seq);
  if (observation.kind === 'gap') {
    console.warn(
      `[events] 事件流跳号：core=${core ?? '(单上游)'} 缺 ${observation.missed} 条 ` +
        `(最新 seq=${observation.last})，按游标补拉 timeline`,
    );
    requestTimelineResync(core);
    // 丢的帧不只影响时间线：扩展的投影（git 状态 / 文件树 / 清单 / 文档
    // 快照…）也收不到那几帧了。壳自己补不了（壳不认识它们的数据），只能
    // 通知扩展自己重拉（2026-12）。节流 4s，与时间线补拉同节奏。
    resyncExtensionsAfterGap();
  }
}

let lastExtensionResyncAt = 0;
function resyncExtensionsAfterGap(): void {
  const now = Date.now();
  if (now - lastExtensionResyncAt < 4000) return;
  lastExtensionResyncAt = now;
  notifyPanelExtensionsResync('gap');
}

/**
 * 解一帧下行消息：多上游信封拆壳（core 名 + 内层事件），无壳 = 单上游。
 *
 * **只解析一次**（2026-11 清理）：此前这函数把 `JSON.parse` 的结果重新
 * `JSON.stringify` 交给 `parseEvent`，再由 `seqOf` / `entryOf` 各自
 * `JSON.parse` 一遍——一帧 4 次解析。单次成本不大，但流式回答期间每帧都走
 * 这条路径，且它发生在 `dispatch` 之前（同一帧里的解析延迟会直接推迟首字
 * 上屏）。现在一次 `JSON.parse` 得到对象，之后全在对象上取字段。
 */
function parseFrame(text: string): {
  core: string | null;
  event: BackendEvent | null;
  seq: number | null;
  entry: string | null;
} {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    // 非 JSON 帧（历史遗留/心跳占位）：无从解析，等价于改前的"全部返回 null"。
    return { core: null, event: null, seq: null, entry: null };
  }
  // 多上游信封：`{core, frame}`（`frame` 是内层 WsMessage，可能是对象，
  // 也可能是被二次编码的字符串——两种都按下面 eventOf 统一处理）。
  const envelope = value as { core?: unknown; frame?: unknown } | null;
  if (envelope && typeof envelope.core === 'string' && envelope.frame) {
    return {
      core: envelope.core,
      event: eventOf(envelope.frame),
      seq: seqOf(envelope.frame),
      entry: entryOf(envelope.frame),
    };
  }
  return { core: null, event: eventOf(value), seq: seqOf(value), entry: entryOf(value) };
}

/** 从已解析的帧值里取事件载荷（`{type:'event', payload}`）；非事件返回 null。 */
function eventOf(frame: unknown): BackendEvent | null {
  const value = typeof frame === 'string' ? safeParse(frame) : frame;
  if (!value || typeof value !== 'object') return null;
  const holder = value as { type?: unknown; payload?: unknown };
  if (holder.type !== 'event' || !holder.payload) return null;
  return holder.payload as BackendEvent;
}

/** `JSON.parse` 的不会抛版本（非字符串/坏 JSON → null）。 */
function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * 从事件帧里取**条目身份**（Core 信封层的顶层 `entry` 字段，见 Core 的
 * `entry_identity` 模块）。
 *
 * 语义：同一条逻辑条目的所有事件共享同一个 id（一段流式输出的全部增量与
 * 它的终值同 id，工具调用与它的结果同 id），Panel 据此精确对齐实时行与
 * 时间线权威条目，不必再靠「同角色 + 同时间 + 内容前缀」猜。
 *
 * 旧版 Core 不下发 → `null`，所有消费点都有回退路径（灰度双读）。
 */
function entryOf(frame: unknown): string | null {
  try {
    const value = typeof frame === 'string' ? (JSON.parse(frame) as unknown) : frame;
    const entry = (value as { entry?: unknown } | null)?.entry;
    return typeof entry === 'string' && entry ? entry : null;
  } catch {
    return null;
  }
}

/**
 * 从事件帧里取扇出序号（Core 侧 `serialize_event_sequenced` 附加的顶层
 * 字段）。`frame` 既可能是已解析的对象（多上游信封内层），也可能是原始
 * JSON 文本（单上游无壳）。取不到（旧版 Core / 非事件帧）返回 null ——
 * 校验据此跳过，保持向后兼容。
 */
function seqOf(frame: unknown): number | null {
  try {
    const value = typeof frame === 'string' ? (JSON.parse(frame) as unknown) : frame;
    const seq = (value as { seq?: unknown } | null)?.seq;
    return typeof seq === 'number' && Number.isFinite(seq) ? seq : null;
  } catch {
    return null;
  }
}

/** 命令的会话归属解析（2026-10 深度融合 P1）：命令 payload 里带
 * session_id 时，按会话所属 core 自动路由——不再依赖"先设目标"。 */
function coreForCommand(command: BackendCommand): string | null {
  const payload = command as unknown as Record<string, unknown>;
  // BackendCommand 是单键对象（{ CmdName: {...} }）——取第一个值里的
  // session_id / team_id。
  const body = Object.values(payload)[0] as Record<string, unknown> | undefined;
  const sessionId = body?.session_id;
  if (typeof sessionId === 'string' && sessionId) {
    const matches = state.sessions.filter(s => s.id === sessionId) as Array<
      SessionInfo & { core?: string | null }
    >;
    // 同名会话跨 core（每个 core 都有 local:tui::local_user）：优先当前
    // activeRegion 那一份；归属不唯一时**不猜**，继续往下按 team 归属解析，
    // 解析不出就由 `sendCommand` 明确拒发（见 `pickSessionCore`）。
    const core = pickSessionCore(state, matches);
    if (core) return core;
  }
  // 无会话归属（新会话/切换 agent）时按人格所属 core 路由——人格身份是
  // (core, id)，不能只凭裸 team_id 猜。
  const teamId = body?.team_id;
  if (typeof teamId === 'string' && teamId) {
    const owner = coreForTeam(state, teamId);
    if (owner != null) return owner;
  }
  return null;
}

/**
 * 切换到某个 core 后重新拉取"单值管理面"数据（配置/技能/工具/模块/实例/
 * shell/联邦）。这些响应会被 `managementCoreCurrent` 过滤到 activeRegion，
 * 所以切 core 必须重拉一次，否则会短暂显示上一个 core 的值。
 *
 * `includeCatalogs`（2026-10 慢网络加载优化）：技能目录（~20KB）与工具
 * 目录（~16KB）是全部"管理面"响应里最大的两项，且**首屏没有任何消费方**
 * （仅设置页 / Agent 配置弹窗使用，二者打开时各自会拉）。首次区域确定
 * （首屏引导）传 `false` 跳过预取——慢网络下把带宽留给时间线等首屏数据；
 * 切换区域保持 `true`（设置页可能正开着，切完要立即看到新 core 的列表）。
 */
export function requestActiveRegionManagement(options?: { includeCatalogs?: boolean }): void {
  const includeCatalogs = options?.includeCatalogs ?? true;
  sendCommand('RequestState'); // → ApiConfigUpdated / ApiProfilesUpdated
  sendCommand('RequestSystemPrompt');
  sendCommand('RequestInstanceStatus');
  if (includeCatalogs) {
    sendCommand('RequestSkillsList');
    sendCommand('RequestToolsList');
  }
  sendCommand('RequestModulesList');
  sendCommand({ RequestShellSessions: { team_id: null } });
  sendCommand('RequestFederationStatus');
}

/**
 * 解析一条命令的目标 core（路由优先级 + 人格一致性守卫）。`sendCommand` 与
 * `sendPending`（等待态登记）共用，保证"发送目标"和"等待目标"一致。
 */
export function resolveTargetCore(
  command: BackendCommand,
  targetCore?: string,
): string | null | undefined {
  // 路由优先级：显式 targetCore > 会话归属 > 人格归属 > 当前运行区域。
  // 不再有"管理目标 core"这种自由变量，也不兜底首个上游——解析不出目标
  // 就明确拒发（见 sendCommand），绝不猜。
  let core = targetCore ?? coreForCommand(command) ?? currentRegion(state);
  // 一致性守卫：命令带 team_id 时目标 core 必须确实拥有该人格，否则重定向
  // 到拥有人格的 core。多上游下调度/会话归属若选到没有人格的节点，会把
  // A core 的 agent 发给 B core，B 回「智能体 X 不存在」——这里提前纠正。
  const body = Object.values(command as unknown as Record<string, unknown>)[0] as
    | Record<string, unknown>
    | undefined;
  const teamId = body?.team_id;
  if (typeof teamId === 'string' && teamId) {
    const matches = state.teams.filter(t => t.id === teamId);
    if (matches.length) {
      const targetHosts = core != null && matches.some(t => (t.core ?? null) === core);
      if (!targetHosts) {
        const owner = coreForTeam(state, teamId);
        if (owner !== undefined) core = owner;
      }
    }
  }
  return core;
}

/**
 * `team_id` 未解析时暂存会话命令的宽限期（毫秒）。
 *
 * `activeTeamId` 来自 storage，拿不到就等 `TeamsList`（一次往返，正常几十
 * 毫秒）。宽限期只用来兜住"真的没有可选项"（零人格 / 人格全删）的部署：
 * 到点仍未解析就把队列丢掉并给一条可操作的提示——**静默留着**会让视图永远
 * 停在加载态，用户只看到空白。
 */
const HELD_TEAM_GRACE_MS = 4_000;

/** 暂存计时器（首次暂存时起算；重放/丢弃时清掉）。 */
let heldTeamTimer: number | undefined;
/** 宽限提示是否已经弹过（每个"从未解析到解析"的周期只弹一次）。 */
let heldTeamWarned = false;
/** 重放进行中：`sendCommand` 会在重放里被递归调用，避免自我重入。 */
let flushingHeldTeam = false;

/**
 * 暂存一条缺 `team_id` 的会话命令（返回是否已暂存）。
 *
 * 为什么在 `sendCommand` 一处收口：会话命令的发送方散在组件、`state` 兜底
 * 路径，以及**扩展仓**的 panel-ui（工作区面板住在 `agent-module-workspace`，
 * 壳里 grep 不到），逐个加守卫必然漏。
 */
function holdTeamCommand(command: BackendCommand): boolean {
  if (!hold(command)) return false; // 队列封顶：按原路径发，让 Core 说话
  if (heldTeamTimer === undefined) {
    heldTeamTimer = window.setTimeout(() => {
      heldTeamTimer = undefined;
      if (heldCount() === 0) return;
      dropHeld();
      if (heldTeamWarned) return;
      heldTeamWarned = true;
      pushToast(
        state,
        '还没有可用的智能体：会话命令未发送（请先在「设置 → 智能体」创建或选择一个）',
        'error',
      );
    }, HELD_TEAM_GRACE_MS);
  }
  return true;
}

/**
 * `activeTeamId` 解析出来后重放暂存的会话命令。
 *
 * 判据除了"非空"还要"确实存在于 `state.teams`"：storage 里可能留着已删人格，
 * 拿它重放只会换个错误（「智能体 X 不存在」）。宁可继续等，让宽限期给那条
 * 可操作的提示。
 */
export function flushHeldTeamCommands(): void {
  if (flushingHeldTeam || heldCount() === 0) return;
  const teamId = state.activeTeamId;
  if (!teamId) return;
  if (!state.teams.some((team) => team.id === teamId)) return;
  if (heldTeamTimer !== undefined) {
    window.clearTimeout(heldTeamTimer);
    heldTeamTimer = undefined;
  }
  heldTeamWarned = false;
  flushingHeldTeam = true;
  try {
    for (const command of takeHeldForTeam(teamId)) sendCommand(command);
  } finally {
    flushingHeldTeam = false;
  }
}

/** 测试用：清掉暂存与计时器（不重放）。 */
export function resetHeldTeamCommands(): void {
  if (heldTeamTimer !== undefined) {
    window.clearTimeout(heldTeamTimer);
    heldTeamTimer = undefined;
  }
  heldTeamWarned = false;
  flushingHeldTeam = false;
  dropHeld();
}

// 凭据不能用普通路由的回退、调度、团队暂存或断线补发。即使只有一个
// 上游也显式定向，防止确认时与代理实际投递时在线节点发生变化。
function releaseCore(sessionId: string, teamId: string): string | null {
  if (!/^local:(?:tui:|workspace:[^:]+):local_user$/.test(sessionId) || sessionId !== state.windowSessionId ||
      !teamId || teamId !== state.activeTeamId || !state.connected) return null;
  const sole = state.upstreams.length === 1 ? state.upstreams[0].name : null;
  const core = state.activeRegion ?? sole;
  const upstream = state.upstreams.find(u => u.name === core);
  if (!core || upstream?.source !== 'manual' || upstream.connectivity !== 'online' ||
      upstream.auth === 'failed' || (!state.activeRegion && state.knownCores.size > 1)) return null;
  const loopback = (host: string) => ['localhost', '127.0.0.1', '[::1]'].includes(host);
  if (!['http:', 'https:'].includes(window.location.protocol) || (insecurePanel(window.location) && requirePatHttps())) return null;
  if (upstream.access !== 'ssh') {
    try {
      const endpoint = new URL(upstream.url);
      if (endpoint.protocol !== 'wss:' && !(endpoint.protocol === 'ws:' && loopback(endpoint.hostname))) return null;
    } catch { return null; }
  }
  const team = state.teams.find(t => t.id === teamId && (t.core ?? sole) === core);
  if (!team) return null;
  const sessions = state.sessions.filter(s => s.id === sessionId);
  if (sessions.length && !sessions.some(s => (s.core ?? sole) === core &&
      (!s.team_id || s.team_id === teamId) && (!s.node_id || !team.node_id || s.node_id === team.node_id))) {
    return null;
  }
  return core;
}

/** 同步确认并至多尝试一次；返回值仅表示浏览器接受了帧。 */
export function confirmGithubRelease(content: string, sessionId: string, teamId: string): boolean {
  const ws = socket;
  const core = releaseCore(sessionId, teamId);
  if (!singleGithubPat(content) || !core || !ws || ws.readyState !== WebSocket.OPEN) {
    pushToast(state, insecurePanel(window.location) && requirePatHttps()
      ? '凭据未发送。请使用 HTTPS 或本机访问，或在「设置 → 面板 → 安全」修改 HTTPS 要求。'
      : '凭据未发送。请检查当前会话和 Core 连接，远程上游需要 WSS 或 SSH。', 'error');
    return false;
  }
  try {
    const answer = window.confirm(
      (insecurePanel(window.location) ? '当前使用 HTTP，令牌将以明文传输，可能被截获。\n' : '') +
      '将令牌和这段话提交给当前 Core，写入其 ~/.config/echo-release/token（不会覆盖已有文件）？令牌会保留在配置中，聊天只显示脱敏内容。仅在信任此设备和连接时确认。',
    );
    if (answer === false) return false;
    if (answer === true && ws === socket && ws.readyState === WebSocket.OPEN &&
        releaseCore(sessionId, teamId) === core) {
      const command: BackendCommand = { SubmitCredential: {
        id: 'configure-github-release',
        values: { session_id: sessionId, team_id: teamId, content: '/configure-github-release ' + content },
      } };
      ws.send(JSON.stringify({ core, frame: { type: 'command', payload: command } }));
      return true;
    }
  } catch {
    // WebView 可能不提供 confirm；异常本身可能含原文，不外传。
  }
  pushToast(state, '无法确认或发送凭据，未自动重试', 'error');
  return false;
}

/**
 * 发送命令。返回是否已发/已排队（02a S3）：`true` = 已发送或握手期已
 * 排队；`false` = 拒发（多上游解析不出目标 / 未连接 / 握手队列已满）。
 * 返回值加宽是兼容变更，既有调用点可忽略（拒发路径仍弹 toast）。
 *
 * ## 会话命令的 `team_id` 守卫（2026-11）
 *
 * Core 没有"默认人格"：会话类命令缺 `team_id` 一律被拒。而 `activeTeamId`
 * 是异步解析的（storage → `TeamsList`），挂载期发出的命令正好落在这个窗口
 * 里——用户看到的是"一直显示该命令必须指定 team_id"。命中即暂存，解析后
 * 重放（见 `team-guard.ts` 与 [`flushHeldTeamCommands`]），不再让每条命令
 * 各自撞一次同一堵墙。
 */
export function sendCommand(command: BackendCommand, targetCore?: string): boolean {
  // 普通调用者（包括 sendPending）不能绕过确认或把凭据放入队列。
  if (typeof command === 'object' && 'SendMessage' in command &&
      hasGithubPat(command.SendMessage.content)) return false;
  // 先把积压补发（这些命令的 team_id 此刻才有效），再判本条。
  flushHeldTeamCommands();
  if (requiresTeam(command) && holdTeamCommand(command)) return true;
  const core = resolveTargetCore(command, targetCore);
  // 多上游下解析不出目标 = 没有可路由的 agent/区域：明确提示并拒发，
  // 绝不落到某个隐式的"默认 core"。
  if (core == null && state.knownCores.size > 1) {
    pushToast(state, '尚未选择 agent（无法确定运行区域），命令未发送', 'error');
    return false;
  }
  const payload = core
    ? JSON.stringify({ core, frame: { type: 'command', payload: command } })
    : serializeCommand(command);
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(payload);
    return true;
  }
  if (socket && socket.readyState === WebSocket.CONNECTING) {
    // 队列只保留命令，不保留显式 targetCore。模块变更不能在重连后改投当前区域。
    if (command === 'ReloadModules' || (typeof command === 'object' &&
        ('InstallModule' in command || 'UninstallModule' in command || 'RestartModule' in command))) {
      pushToast(state, '连接尚未就绪，模块操作未发送', 'error');
      return false;
    }
    // 握手期（页面刚加载/重连窗口）：静默排队，连接建立后补发。
    // ⚠️ 存的是原始命令而不是已加壳的 payload：入队时 teams 可能尚未到达，
    // 路由会落到 activeRegion/兜底——onopen 补发前必须**重新解析**目标 core，
    // 否则 TeamsList 校正后的归属救不回来（跨 core 误投，2026-10 修复）。
    if (pendingCommands.length < PENDING_LIMIT) {
      pendingCommands.push(command);
      return true;
    }
    return false; // 队列封顶：未排队成功（防御性上限，正常不可达）
  }
  pushToast(state, '未连接到 Core，命令未发送', 'error');
  return false;
}
/** 事件流跳号后的补拉节流窗口（2026-10）。 */
const RESYNC_MIN_INTERVAL_MS = 4000;
let lastResyncAtMs = 0;

/**
 * 按当前游标补拉一次 trunk timeline —— 事件流连续性校验的修复动作。
 *
 * 带 `since_seq` 走增量：不带游标时 Core 回 `full:true` 全量，前端 trunk
 * 整体替换、消息 key 全部重建、DOM 回顶（用户会看到「列表被刷新/换了
 * 会话」）。带游标则只追加缺失条目（工具完成态按 tool_call_id 就地修补）。
 *
 * 节流 4s：一次半死通常连着跳好几十号，逐帧补拉没有意义。
 */
function requestTimelineResync(core: string | null): void {
  const now = Date.now();
  if (now - lastResyncAtMs < RESYNC_MIN_INTERVAL_MS) return;
  lastResyncAtMs = now;
  const region = core ?? state.activeRegion;
  const sinceSeq = state.teamTimelines[teamKey(region, state.activeTeamId)]?.seq ?? 0;
  // 走统一入口（增量路径不加窗口；core 显式指定以定向补拉）。
  requestTimeline(state.activeTeamId, sinceSeq, core ?? undefined);
}

/** 面板访问令牌：URL ?token= 播种一次后存 localStorage；fetch 经
 * `panelFetch`（自动带 Authorization 头）。 */
export function ensurePanelToken(): string {
  const params = new URLSearchParams(window.location.search);
  const fromUrl = params.get('token');
  if (fromUrl) {
    // 存储可能被隐私模式/站点策略禁用；持久化失败不能让 WS 建链中止。
    try {
      window.localStorage.setItem('echo-panel-token', fromUrl);
    } catch {
      // 本次仍用 URL 中的令牌，只是无法跨刷新记住。
    }
    params.delete('token');
    const rest = params.toString();
    try {
      window.history.replaceState(null, '', window.location.pathname + (rest ? `?${rest}` : ''));
    } catch {
      // 某些嵌入式 WebView 禁止改写地址栏；不阻断连接。
    }
    return fromUrl;
  }
  try {
    return window.localStorage.getItem('echo-panel-token') ?? '';
  } catch {
    // localStorage 在某些浏览器安全策略下连 getItem 都会抛 SecurityError。
    // 无令牌时继续匿名建链（require_token=false 的部署仍可正常使用）。
    return '';
  }
}

/** 带认证头的 fetch（token 非空时自动加 Bearer）。
 *
 * 站内绝对路径统一在这里加应用基址：这是本模块所有 HTTP 出站的**唯一**出口，
 * 调用方（`/api/upstreams`、`/api/security`、`/api/panel-identity` …）照旧写
 * `/api/...` 即可，不必各自关心部署在根还是子路径。
 *
 * 令牌取 `ensurePanelToken()` 而不是直接读 localStorage：首次带
 * `?token=xxx` 打开时，模块级/挂载期的第一个请求（实测是 `/api/upstreams`）
 * 可能早于 WS 连接（播种在 `startConnection` 里），那时 localStorage 还空着，
 * 于是首个请求必然 401——界面表现是"上游列表空着/面板像个坏页面"。
 * `ensurePanelToken` 幂等：URL 里没有令牌时它就是一次 localStorage 读。
 */
export function panelFetch(input: string, init?: RequestInit): Promise<Response> {
  const url = withBase(input);
  const token = ensurePanelToken();
  if (!token) return fetch(url, init);
  const headers = new Headers(init?.headers);
  headers.set('Authorization', `Bearer ${token}`);
  return fetch(url, { ...init, headers });
}
