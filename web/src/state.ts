import { oneLine, truncate, summarizeArguments, summarizeTimerEvent } from './state_domains/helpers';
import { activity, setPhase } from './state_domains/orchestration';
import { pushTo, finishToolMessage, settleRunningTools, toDisplayMessage, toDisplayMessages, patchToolMessageAt, mergeTimelineEntry, displayContentOf, parseSubagentEvent, startSubagentRun, finishSubagentRun, appendStreamDelta, settleStream, freezeStreams, claimOptimisticUser, type SubagentEventInfo } from './state_domains/timeline';
import { sendCommand } from './connection';
import { instanceOpKey, settleInstanceOp } from './instanceOps';
import { settleInstanceOpsOfCore } from './pending';

//! 前端应用状态与 reducer（移植自 EchoAgentTui 的 state.rs + events.rs）。
//! 事件流从 `/ws` 进来，reducer 把它映射成 React 可渲染的状态。

import type {
  InstanceStatus,
  ApiMetricsEntry,
  ApiProfileInfo,
  ApiQuota,
  ApiChannelCategory,
  ApiChannelInfo,
  BackendEvent,
  CredentialRequest,
  CredentialSummary,
  CompactionPhase,
  ContextBlockInfo,
  ContextMessageInfo,
  IncomingFile,
  SessionInfo,
  SkillInfo,
  ThinkingMode,
  ReasoningEffort,
  TimelineMessage,
  ToolInfo,
  ModuleInfo,
  TeamInfo,
} from './protocol';

import { scopedKey, sessionKey, sessionScopedKey, teamKey } from './keys';

export type { SessionInfo } from './protocol';
import { acceptPanelEvent, panelCancelSessionWork, panelCoreRemoved, panelSessionBusy, panelToolPresentation } from './extensions/registry';

export const TRUNK_SESSION_ID = 'trunk';

/** 运行区域的展示名（缺省回落上游名）。 */
/** failover 初始值（见 `failoverEnabled` 字段注释；放这里避免
 *  `store` ↔ `failover` 循环 import）。 */
function failover_enabled_initial(): boolean {
  if (typeof window === 'undefined') return true;
  try {
    return window.localStorage.getItem('echo-failover-enable') !== '0';
  } catch {
    return true;
  }
}

/** 上游（Core）的展示口径。 */
export interface CoreDisplay {
  /** 配置名（`[cores].name`）：会话徽标与命令路由键同源，**永远是主名**。 */
  name: string;
  /**
   * 区域名（Core 载荷的 `region_name`，如「本机」「AI 站」）。
   * 与配置名相同（或尚未学到）时为 `null` —— 副注只在有信息量时出现。
   */
  region: string | null;
  /** 悬停文案：`配置名 · 区域 X`（区域与主名相同时省略后半段）。 */
  title: string;
}

/**
 * 上游的**统一展示口径：配置名 + 区域副注**（2026-10 用户报告修复）。
 *
 * 背景：同一台 Core 在三个地方各有一个名字，且互相看不出关系——
 * - **配置名**（`[cores].name`）：用户在设置页填的，也是会话列表的 core 徽标、
 *   以及命令信封 `{core: "<name>"}` 里的**路由键**；
 * - **区域名**（`region_name`）：那台机器自称的名字（如 `evence-4090-24`）。
 *
 * 此前「连接状态」卡与 Shell 视图的徽标用的是 `regionLabel()`（区域名），
 * 于是设置页写 `core`、会话徽标显示 `core`、连接状态却显示 `evence-4090-24`
 * ——排查时无法把它们对应起来。
 *
 * 现在所有"展示一个上游"的地方都走本函数：**主名恒为配置名**（它是键，必须
 * 与路由一致），区域名作副注（人对那台机器的称呼，仍有信息量，但不抢主名）。
 */
export function coreDisplay(
  state: AppState,
  core: string | null | undefined,
): CoreDisplay {
  if (!core) return { name: '本机', region: null, title: '本机' };
  const region = state.regions[core]?.name || null;
  // 区域名与配置名相同 = 没有额外信息（Core 侧 `region_name` 缺省时会回落成
  // 上游名，这种部署占多数）——副注不显示，免得一行出现两个一样的名字。
  const distinct = region != null && region !== core;
  return {
    name: core,
    region: distinct ? region : null,
    title: distinct ? `${core} · 区域 ${region}` : core,
  };
}

/** 某 team id 出现在哪些 core 上（去重；null = 单上游/未标注）。 */
export function teamCores(state: AppState, teamId: string): Array<string | null> {
  const out: Array<string | null> = [];
  for (const t of state.teams) {
    if (t.id !== teamId) continue;
    const c = t.core ?? null;
    if (!out.includes(c)) out.push(c);
  }
  return out;
}
export function coreForTeam(
  state: AppState,
  teamId: string,
  preferCore?: string | null,
): string | null | undefined {
  const matches = state.teams.filter((t) => t.id === teamId);
  if (!matches.length) return undefined;
  const preferred = preferCore ?? state.activeRegion;
  if (preferred != null && matches.some((t) => (t.core ?? null) === preferred)) {
    return preferred;
  }
  // 未指定 / 指定的 core 上没有人格：走与「自动钉住」同一套规则（优先在线
  // 节点）。旧实现在这里取"首个带明确 core 的条目"，可能把一个离线节点的
  // 名字当成目标——命令发过去只会超时。
  return pickTeamEntry(state, matches, null)?.core ?? null;
}

/** 在线上游名集合（没有 upstreams 快照时为空集）。 */
function onlineCores(state: AppState): Set<string> {
  return new Set(
    state.upstreams.filter((u) => u.connectivity === 'online').map((u) => u.name),
  );
}

/**
 * 从**同名人格**的候选条目里挑出应当钉住的那一条；`null` = 保持当前区域不动。
 *
 * ## 为什么"已钉住就不换"是硬规则（2026-11 用户报障）
 *
 * 人格身份是 `(core, id)`：A core 上的 `base` 与 B core 上的 `base` 是**两个
 * 不同实体**——不同的 trunk、不同的工具/模块权限、不同的会话。所以"当前区域
 * 已定、但该区域的条目不在本次快照里"只能有三种原因：它离线了、它的
 * `TeamsList` 还没到、或者它刚被删。
 *
 * 前两种都是**暂时的**，而旧实现会在这时回退到"首个带明确 core 的条目"，
 * 也就是另一个 Core 上的同名人格，并把结果写进 `activeRegion` + localStorage：
 *
 * - 视图被切到别人的节点（会话标签的 `core` 从 A 变成 B——用户看到的就是
 *   "标签变成了别的 core 的"）；
 * - 更糟的是**持久化**：一次临时离线变成永久错配，刷新后继续错，且再也
 *   回不到 A（A 恢复也不会自动切回，见 `failover.ts` 的同一条取向）。
 *
 * 第三种（被删）由调用方负责：删除/移除上游时 `removeSessionsOfCore` 已经
 * 把 `activeRegion` 置 null，于是下一次快照会走到"未选定"分支重新挑一个。
 *
 * ## 未选定时的挑法
 *
 * 优先**在线**节点上的条目——否则会把用户送到一个连不上的 Core 上白等。
 * 没有 upstreams 快照（单上游 / 尚未轮询）时退回首个带明确 core 的条目。
 */
export function pickTeamEntry(
  state: AppState,
  matches: TeamInfo[],
  cur: string | null,
): TeamInfo | null {
  if (!matches.length) return null;
  if (cur != null) {
    // 已钉住：只认同一个 core 的条目；缺席即"数据没到"，保持不动。
    return matches.find((t) => (t.core ?? null) === cur) ?? null;
  }
  const live = onlineCores(state);
  if (live.size) {
    const onlineEntry = matches.find((t) => t.core != null && live.has(t.core));
    if (onlineEntry) return onlineEntry;
  }
  return matches.find((t) => t.core != null) ?? matches[0];
}

/**
 * 从**同名会话**的候选条目里挑出应路由/钉住的 core；`undefined` = 不猜。
 *
 * 与会话标签同一口径（`local:tui::local_user` 在每个 core 上都有）：先认
 * 当前区域那一份；没有 `activeRegion` 时**只在全部候选归属一致**的情况下
 * 采用——跨 core 的同名会话是两个实体，随便挑一个就是把命令发给别人的节点
 * （Core 回"会话不存在"，或者更糟：打到另一台机器上一模一样的会话里）。
 */
export function pickSessionCore(
  state: AppState,
  candidates: ReadonlyArray<{ core?: string | null }>,
): string | undefined {
  if (!candidates.length) return undefined;
  const withCore = candidates.filter((s) => s.core);
  if (state.activeRegion) {
    const pinned = withCore.find((s) => s.core === state.activeRegion);
    if (pinned?.core) return pinned.core;
  }
  const owners = new Set(withCore.map((s) => s.core));
  if (owners.size === 1) return withCore[0]?.core ?? undefined;
  return undefined;
}

/** 实时事件是否属于当前显示的 team 时间线。
 * Panel 的 activeTeamId 用 null 表示主/默认 agent；事件未带 team_id（旧
 * core）或 TeamsList 尚未到达时不过滤。多上游下同名 team 跨 core，必须同时
 * 比较来源 core（`core` 由 store.dispatch 注入），否则 A/B core 的推送会串显。 */
/**
 * 当前**运行区域**：优先 `activeRegion`（已由 agent 选择/TeamsList 校正写入），
 * 否则从当前 agent（或首个带归属的 agent）派生。绝不落回某个"管理目标"变量。
 *
 * 推导也走 [`pickTeamEntry`]——"首个带 core 的条目"可能属于一个离线节点，
 * 把命令发过去只会拿到超时。
 */
export function currentRegion(state: AppState): string | null {
  if (state.activeRegion) return state.activeRegion;
  const id = state.activeTeamId;
  const matches = id ? state.teams.filter((t) => t.id === id) : [];
  const fromActive = pickTeamEntry(state, matches, null);
  if (fromActive) return fromActive.core ?? null;
  return pickTeamEntry(state, state.teams, null)?.core ?? null;
}

/**
 * 当前选中的人格条目：按 `(activeRegion, teamId)` 精确匹配。
 *
 * 多 Core 下同 id 的人格不是同一实体。区域已确定却回退到别的 Core，会把
 * 对方的工具/模块权限套用过来；数据尚未到达时应返回 null，而不是猜一个。 */
export function activeTeam(
  state: AppState,
  teamId: string | null = state.activeTeamId,
): TeamInfo | null {
  const id = teamId;
  if (!id) return state.teams[0] ?? null;
  const matches = state.teams.filter((t) => t.id === id);
  if (!matches.length) return null;
  if (state.activeRegion != null) {
    return matches.find((t) => (t.core ?? null) === state.activeRegion) ?? null;
  }
  return matches[0];
}

export function belongsToActiveTeam(
  state: AppState,
  teamId: string | null | undefined,
  core?: string | null,
): boolean {
  if (teamId === undefined) return true;
  if (state.teams.length === 0) return true;
  // 去主智能体（2026-09）：没有"主 agent"归属；未指定 active 时按列表首个。
  const active = state.activeTeamId ?? state.teams[0]?.id ?? null;
  if (active === null) return true;
  if (teamId !== active) return false;
  // 多上游：同名 team 跨 core 时靠 activeRegion 区分；事件未带 core
  // （单上游无信封）时不过滤。
  if (core != null && state.activeRegion != null && core !== state.activeRegion) {
    return false;
  }
  return true;
}

/** 事件载荷的来源 core（dispatch 注入；单上游 → null）。 */
function evtCore(e: unknown): string | null {
  return (e as { core?: string | null } | null | undefined)?.core ?? null;
}

/** 从整帧事件里取载荷的 `team_id`（无人格归属的旧 Core → null）。 */
function payloadTeam(event: unknown): string | null {
  const body = Object.values(event as Record<string, unknown>)[0];
  return (body as { team_id?: string | null } | null | undefined)?.team_id ?? null;
}

/** 从整帧事件里取载荷的 core（管理面过滤用，早于具体 cast）。 */
function payloadCore(event: unknown): string | null {
  const body = Object.values(event as Record<string, unknown>)[0];
  return (body as { core?: string | null } | null | undefined)?.core ?? null;
}

/**
 * 管理面事件是否属于当前选中 core（多上游）。这样"设置页看到的配置"始终是
 * activeRegion 那一份，不会被广播响应里其他 core 的配置覆盖。
 *
 * ## 多上游 + 区域未定：**一条都不落**（2026-12）
 *
 * 旧实现在 `activeRegion == null` 时无条件放行——本意是让单上游（无信封、
 * `core == null`）正常工作，但多上游时这个放行是错的：`RequestState` 是**广播**
 * 给全部上游的，每台各回一份 `ApiConfigUpdated`，而"谁后到谁生效"。实测
 * `docker-bin`（只配了一个 `deepseek`）稳定比 `core` 晚约 45ms，于是每次刷新
 * 首屏都落在 `docker-bin` 那份上：设置页「当前」显示 `deepseek / deepseek-flash`，
 * 供应商下拉里连用户刚选的 profile 都没有——用户读到的结论是"刷新就自动切回
 * 默认 deepseek 了"。
 *
 * 区域未定只发生在首屏一小段时间：`TeamsList` 到达后 `App.vue` 会解析出
 * `activeRegion` 并 `resetManagementState` + 定向重拉（见 `App.vue` 那个
 * watcher），届时才落单值视图。**池不在这里拦**：`apiPoolByCore` 按来源分桶，
 * 会话级 API 的解析要用各台自己的池。
 */
function managementCoreCurrent(state: AppState, core: string | null): boolean {
  if (core == null) return true; // 单上游：没有归属可判
  if (state.activeRegion == null) return state.knownCores.size <= 1;
  return core === state.activeRegion;
}

/** ToolResult 先于 ToolCall 到达时，完成态工具会暂时追加到末尾。 */
function repositionCompletedTool(state: AppState, index: number, startedAtMs: number): void {
  const tool = state.trunk[index];
  if (!tool || tool.role !== 'tool' || tool.tool?.status === 'running') return;
  const sessionId = tool.sessionId;
  let before = -1;
  for (let i = index + 1; i < state.trunk.length; i++) {
    const candidate = state.trunk[i];
    if (candidate.sessionId === sessionId && candidate.role === 'backend') { before = i; break; }
  }
  if (before < 0) {
    for (let i = index - 1; i >= 0; i--) {
      const candidate = state.trunk[i];
      if (candidate.sessionId === sessionId && candidate.role === 'backend' && candidate.time * 1000 >= startedAtMs - 2000) before = i;
    }
  }
  if (before < 0 || before === index) return;
  const [entry] = state.trunk.splice(index, 1);
  state.trunk.splice(before > index ? before - 1 : before, 0, entry!);
}

/** 切换 activeRegion 时清空"单值管理面"缓存，避免短暂显示上一个 core 的值。
 *
 * 只清**单值**槽（同一时刻只代表一个 core 的那些）。带 (core, team, session)
 * 复合键的按域缓存在切区域时保留——换的只是读取用的键，切回来还能立即看到
 * 既有内容，不必等 Core 重发。 */
export function resetManagementState(state: AppState): void {
  state.api = null;
  state.skills = [];
  state.tools = [];
  state.modules = [];
  state.instances = [];
  state.federation = null;
  state.federationInvite = null;
  state.apiTests = {};
  state.apiBalances = {};
  state.apiMetrics = {};
}

export type MsgRole = 'user' | 'backend' | 'reasoning' | 'tool' | 'system' | 'branch' | 'subagent';
/** `unknown` = 回合已结束但没收到该次调用的结果事件（ToolResult 丢失）。
 * 与 failed 区分：不代表执行失败，只代表前端没拿到回执（2026-10）。 */
export type ToolStatus = 'running' | 'succeeded' | 'failed' | 'unknown';

export interface ToolMsg {
  name: string;
  input: string;
  output: string | null;
  status: ToolStatus;
  /** 工具调用精确配对 id（新 core 提供；同名并行调用据此配对） */
  toolCallId?: string;
  /** 执行开始时间（epoch ms；core 提供，运行中实时计时用） */
  startedAtMs?: number;
  /** 执行总耗时（ms；core 上报或按开始时间回算） */
  elapsedMs?: number;
}

export interface DisplayMessage {
  key: string;
  role: MsgRole;
  content: string;
  time: number;
  /** 实时到达的消息打上标记：渲染层对这类消息播放入场动画（历史回放不播）。 */
  animate?: boolean;
  /** 归属会话 key（空 = 全局/未知） */
  sessionId?: string;
  /** 显示时间线条目序号；会话历史合并水位线用（`SessionHistory` 快照与窗口
   * 增量对账：seq > baseSeq 的窗口条目才是快照未覆盖的新条目）。 */
  seq?: number;
  reasoning?: string[];
  tool?: ToolMsg;
  /** 多模态附件（图片 URL / data URI） */
  images?: string[];
  /**
   * 随消息落盘的文件附件（面板拖入 / 平台上传）。
   *
   * 与 `images` 分开：图片会作为多模态载荷发给模型，文件只是一个路径
   * （agent 用 read_file 去读）。混在一起就会让 Core 试着把 PDF 当图片
   * 塞进 content block。
   */
  files?: IncomingFile[];
  /** 临时回复分支的合并块（分支结束后插入主会话） */
  branch?: {
    branchId: string;
    summary: string;
    msgs: BranchMsg[];
  };
  /** 子代理完成回报（role='subagent' 时的结构化载荷）。 */
  subagent?: SubagentEventInfo;
  /** 流式状态（2026-10）：'streaming' = 增量拼接中；'frozen' = 已冻结
   *（工具开始/取消/错误）；undefined = 非流式或已终值对账。 */
  streamState?: 'streaming' | 'frozen';
  /** 流式归属分支（对账用；终值替换后清除）。 */
  streamBranch?: string;
  /**
   * 位置序号（`TimelineMessage.ord`；2026-10 分页锚点）。
   *
   * 与 `seq` 的分工：`seq` 服务增量同步（就地更新会推进它 → 非单调）；
   * `ord` 严格随 push 递增且**永不变更**，因此是唯一稳定的翻页锚点。
   * `undefined`/0 = 旧版 Core 或未赋值（此时不翻页）。
   */
  ord?: number;
  /**
   * 对应的**压缩前归档**文件名（只有「上下文已压缩」提示行带；2026-11）。
   *
   * 压缩把事件日志前缀换成摘要、原件写进 `archives/`，那段历史在时间线里
   * 永久消失。这一行是唯一线索：渲染层据此给出「查看压缩前的历史」入口。
   */
  archive?: string;
  /**
   * 条目身份（Core 信封层的 `entry` 字段；2026-10 条目身份化 P1）。
   *
   * 语义：同一条逻辑条目的**所有事件**共享同一个 id——一段流式输出的全部
   * 增量与它的终值同 id，工具调用与它的结果同 id。因此 Panel 可以**精确**
   * 命中"这条事件属于哪一行"，不必再靠「同角色 + 同时间 + 内容前缀」猜。
   *
   * `undefined` = 旧版 Core 没下发（回退现有判据）或该事件无身份概念。
   */
  entry?: string;
  /**
   * **乐观回显**：本端刚发出、还没收到 Core 回推的用户消息（2026-11）。
   *
   * 远程访问下 `SendMessage` 到 `UserInput` 回推要一个完整往返（广域网上
   * 100~300ms，隧道抖动时更久），此前输入框清空后消息**迟迟不出现**——用户
   * 会以为没发出去而重复发送。现在发送成功即插入本行，真实事件到达时就地
   * 认领（`claimOptimisticUser`），视觉上就是"立刻出现"。
   *
   * 认领失败（Core 改了内容 / 事件丢失）由 `expirePendingMessages` 兜底
   * 清理，绝不留下一条永远"发送中"的幽灵行。
   */
  pending?: boolean;
  /** 乐观行的发送时刻（epoch ms）。`time` 只有秒精度，配对要靠它。 */
  pendingSinceMs?: number;
  source?: {
    instance_name: string;
    platform: string;
    user_id: string;
    user_name: string;
    channel: string;
    group_name: string | null;
  } | null;
}

export interface BranchMsg {
  kind: 'reasoning' | 'tool' | 'content' | 'notice';
  text: string;
  time: number;
  toolName?: string;
  toolCallId?: string;
  input?: string;
  output?: string;
  status?: ToolStatus;
  /** 执行开始时间（epoch ms；core 提供，运行中实时计时用） */
  startedAtMs?: number;
  /** 执行总耗时（ms；core 上报） */
  elapsedMs?: number;
}

/** 一次压缩/归档的进行态（`state.compactions` 的值）。 */
export interface CompactionRun {
  /** 阶段（线上契约，见 `protocol.ts::CompactionPhase`）。 */
  phase: CompactionPhase;
  /** 归属人格（顶栏指示器显示"谁在压缩"）。 */
  teamId?: string | null;
  /**
   * 归属会话。
   *
   * 压缩/归档都是**会话级**操作（2026-10 作用域普查修正了此前的全人格
   * 语义）。顶栏指示器据此只在本窗口正在看的会话上显示——否则 A 窗口压缩
   * 会话 A，B 窗口也画进度条，用户会以为自己那格也在被压缩。
   */
  sessionId?: string | null;
  done: number;
  total: number;
  /** 本次操作涉及的会话数（`summarize` 阶段 `total` 同源）。 */
  sessions: number;
  /** Core 给的用户文案（直接显示，不自己拼）。 */
  message: string;
  /** 收到这条进度的时间（ms）。用于超时兜底——见 `compactionStale`。 */
  at: number;
}

export type AgentPhase = 'thinking' | 'tool' | 'subagent' | 'completed' | 'failed';

/** 联邦 peer 与状态快照：线格式归 protocol.ts（2026-10 巡检——
 * 此前定义在 state.ts，federation 事件联合类型引用不到）。
 * re-export 保持既有 `import type { FederationPeerInfo } from '../state'`
 * 调用点（FederationSettings 等）零改动。 */
export type {
  FederatedNodeInfo,
  FederationDirectory,
  FederationPeerInfo,
  FederationStatus,
} from './protocol';
import type { FederationDirectory, FederationStatus } from './protocol';

export interface AgentActivity {
  phase: AgentPhase;
  detail: string | null;
  startedAt: number;
  toolsCompleted: number;
  subagentsCompleted: number;
  promptTokens: number;
  completionTokens: number;
}

/** `state.browseDirectories` 常驻上限（目录选择器的浏览结果缓存）。 */
export const BROWSE_CACHE_LIMIT = 32;

/** `state.sessions` 常驻上限（按 `last_active` 保留最近的）。 */
export const SESSIONS_LIMIT = 500;

/** `sessionHistory` 常驻上限：超过即按"最久未写入"淘汰（不含 `keep`）。 */
export const SESSION_HISTORY_LIMIT = 12;

/**
 * 修剪会话历史快照（2026-10 内存治理）。
 *
 * `state.sessionHistory` 是「按会话派生的显示历史」缓存：每次激活会话都会
 * 拉一份（上限 1000 条）。此前上限 64 份、按**插入序**淘汰——用户逛过的
 * 会话越多，常驻内存越大，且淘汰的可能是刚用过的那份。
 *
 * 现在：上限 [`SESSION_HISTORY_LIMIT`]；`keep`（本次写入的会话）视为最近
 * 使用，其余按插入序淘汰最旧的。同时把它移回末尾以维持"末尾 = 最近使用"。
 */
function pruneSessionHistory(state: AppState, keep: string): void {
  const store = state.sessionHistory;
  const entries = Object.entries(store);
  if (!(keep in store)) {
    // 极端情况（并发写入竞争）：只做数量裁剪。
    for (let i = 0; i < entries.length - SESSION_HISTORY_LIMIT; i++) delete store[entries[i]![0]];
    return;
  }
  const current = store[keep]!;
  delete store[keep]; // 先摘出，再插回末尾（维持最近使用序）
  store[keep] = current;
  const keys = Object.keys(store);
  const excess = keys.length - SESSION_HISTORY_LIMIT;
  for (let i = 0; i < excess; i++) {
    const victim = keys[i]!;
    if (victim === keep) continue;
    delete store[victim];
  }
}

/** 会话消息 = 派生历史快照 ⊕ 窗口增量（工具条目按 tool_call_id 就地补丁）。
 * 无历史快照时退回窗口过滤（现行为）。共享显示窗口（每人格 1024 条 FIFO）
 * 淘汰旧会话条目后，快照让无近期活动的会话仍能显示完整历史（2026-10）。 */
export function sessionMessagesFor(state: AppState, sessionId: string, teamId: string | null): DisplayMessage[] {
  const key = sessionScopedKey(state.activeRegion, teamId, sessionId);
  const hist = state.sessionHistory[key];
  const windowMsgs = state.trunk.filter((m) => m.sessionId === sessionId);
  if (!hist) return windowMsgs;
  // **写时复制**（2026-10 P0 性能）：此前是 `hist.messages.map(m => ({...m}))`
  // ——每次求值都给**全量历史**逐条建对象。而本函数在每个流式 delta 都会被
  // 调用（ChatView 的 messages computed 依赖它），实测 2000 条历史时这部分
  // 每次白花 ~3 ms 与 2000 次分配（窗口化后渲染只用尾部 200 条，99% 的拷贝
  // 是纯浪费）。改为：数组浅拷贝（O(n) 指针、零对象分配）+ 只有**被补丁的
  // 那一条**才复制对象（见 patchToolMessage）。语义不变：快照对象绝不原地改。
  // 合并（2026-10 重写为两阶段）：**先判定归属，再一次性构建结果**。
  //
  // 为什么不能"边匹配边 splice"：`out.splice(cursor, 0, w)` 会改变后续元素的
  // 下标，而索引里存的是下标——插入一条之后，已建好的索引全部偏移（实测
  // 症状：hist 里的 backend 被判定为"未覆盖"，同一条回答显示两遍）。
  // 原线性实现每次现扫所以不受影响，必须换成"下标只在快照原始坐标里用"。
  //
  // ## 语义（与原实现逐条等价）
  //
  // `state.trunk` 的顺序就是真实时序（实时投影按到达顺序 push，Core 的
  // timeline 也是同一顺序），所以合并必须**按它落位**，不能把"没匹配到快照
  // 的条目"一律追加到末尾——旧版 Core 的历史派生不含推理（`history.rs`：
  // 活链路的 `AssistantMessage.reasoning_content` 恒为 `None`），一律 append
  // 的结果就是"历史回合的思考全堆到正文后面"，刷新才消失。
  //
  // 1. 工具行命中快照 → 就地修补（同一行，不新增）；
  // 2. 其它条目命中快照 → 视为已覆盖，不新增；
  // 3. 水位线内（seq ≤ baseSeq）但判据没命中 → 视为已覆盖（快照被瘦身）；
  //    **推理例外**（两侧都可能被 elide，宁可多显示一条也不丢）；
  // 4. 其余 = 新条目 → 按 trunk 顺序落在"它前面那条已匹配条目"之后。
  const out = hist.messages.slice();
  // **匹配索引**：此前是「每条窗口消息 × 全表线性扫」——实测 3000 条历史 +
  // 1024 条实时窗口时单次 delta **622 ms**（Profiler：55.7% 是 reactive
  // Proxy get，35% 是匹配循环本身）。索引把每次匹配变成一次 Map 查表。
  // 索引只依赖快照的 (role, time) 与工具 call id——补丁（换对象、就地修补）
  // 后都不变，建一次即可用到底（且下标始终是**快照原始坐标**，不受输出偏移
  // 影响，这正是改成两阶段的原因）。
  const index = buildSnapshotIndex(out);
  const result: DisplayMessage[] = [];
  // 快照下标 → result 下标（补丁要用；-1 = 尚未输出）
  const resultOf = new Int32Array(out.length).fill(-1);
  // 快照下标 → 已被某行实时副本认领（1:1 消费计数，见 `coveredByContent`）。
  // 与 `resultOf` 分开：条目可能已被批量铺出，但仍可被认领（此时实时副本
  // 直接丢弃，不再追加）。
  const claimed = new Uint8Array(out.length);
  let snap = 0; // 下一个待输出的快照条目下标
  let cursorEstablished = false;
  // 已输出的最大 time（0 = 还没有）。用于**预筛**迟到条目，见 `lateArrivals`。
  let lastPushedTime = 0;
  // 迟到条目（time 比已输出的更早）：合并结束后统一搬移，见
  // `reorderLateArrivals`。只记**引用**，不记下标（搬移会让下标失效）。
  const lateArrivals: DisplayMessage[] = [];

  /** 把快照里 [snap, upto] 的条目都输出（跳过被覆盖的那条本身）。 */
  const flushThrough = (upto: number) => {
    while (snap <= upto) {
      resultOf[snap] = result.length;
      const entry = out[snap]!;
      result.push(entry);
      if (entry.time > lastPushedTime) lastPushedTime = entry.time;
      snap += 1;
    }
  };

  for (const w of windowMsgs) {
    const seq = w.seq ?? 0;
    const withinWatermark = seq > 0 && seq <= hist.baseSeq;
    // 1) 工具行：就地修补（同一行，不新增）。
    const toolIndex = findToolEntryInIndex(out, w, index);
    if (toolIndex >= 0) {
      patchToolMessageAt(out, toolIndex, w);
      if (resultOf[toolIndex]! < 0) flushThrough(toolIndex); // 该条尚未输出则先铺到它
      result[resultOf[toolIndex]!] = out[toolIndex]!;
      cursorEstablished = true;
      continue;
    }
    // 2) 快照里已有对应条目 → 只前移输出位置。
    //    水位线内的条目要求**完全相等**：它们自带权威身份，用前缀兼容判据
    //    会把内容更全的新条目误判成重复而吞掉（漏显示回答）。
    // 推理不参与 strict：线上瘦身（elide_reasoning_for_wire）会让历史里的
    // 全文与 timeline 里的截断文本无法"完全相等"，strict 会把同一条判成
    // 两条 → 重复显示。
    const strict = withinWatermark && w.role !== 'reasoning';
    let coveredIndex = coveredInIndex(out, w, strict, index);
    if (coveredIndex < 0 && seq === 0) {
      // 兜底身份（2026-10 顺序错乱根治）：实时推送行不带条目级 seq，而 Core
      // 派生历史与实时推送的 `time` 口径不同（carry-forward vs 到达时刻），
      // `(role, time)` 因此常常落空 → 同一条回答被追加成第二份并插到靠后
      // 位置。这里按内容认领，并靠 `claimed` 保证 1:1 消费。
      coveredIndex = coveredByContent(w, index, (i) => claimed[i] === 0);
    }
    if (coveredIndex >= 0) {
      claimed[coveredIndex] = 1;
      flushThrough(coveredIndex); // 已铺出过则是空操作（游标不回退）
      cursorEstablished = true;
      continue;
    }
    // 3) 水位线内（非推理）但内容判据没命中 → 视为已覆盖（快照被瘦身/截断）。
    //    推理**永不**走这条：旧版 Core 的快照不含推理；新版虽含，但推理在
    //    线上会被 `elide_reasoning_for_wire` 截断（前 40 条保留全文，更早的
    //    只留 240 字 + 标记），内容判据仍可能落空——宁可多显示一条，也不能
    //    把推理整条丢掉。
    if (withinWatermark && w.role !== 'reasoning') continue;
    // 4) 新条目：落在当前输出位置。
    //    游标还没建立（trunk 缺少前驱条目，例如已滚出窗口）时用**时间**兜底
    //    ——在尚未输出的快照条目里找第一条更晚的，把它之前的先铺出去。
    //
    //    **工具行例外**（2026-11 顺序修复）：每一条都重新按时间锚定，而不是
    //    只认第一次。工具行的 `time` 是执行开始时刻（真实时序），而它往往
    //    在快照里没有对应条目（`tool_call_id` 缺失 / 压缩吃掉 ToolCall）——
    //    此时若沿用“游标已建立就一路 append”，它会被甩到整段快照之后，表现
    //    为“早开始的工具卡排在更晚的回答后面”。重新锚定只在锚点仍在未输出
    //    区间时生效（`flushThrough` 不回退游标），所以乱序风险为零。
    if (!cursorEstablished || w.role === 'tool') {
      const anchor = timeInsertIndexFrom(out, w, snap);
      flushThrough(anchor - 1);
      cursorEstablished = true;
    }
    // **迟到条目**（2026-11 顺序修复第二轮）：锚点只在「尚未输出」的区间里
    // 找，一旦游标越过它该在的位置（同秒并列、快照时间非单调、条目先被
    // `flushThrough` 成批铺出），`timeInsertIndexFrom` 找不到锚点 → 直接
    // append 到末尾，且**没有回退机制**。实测症状：开始于 110 的工具排在
    // 200 的回答之后。
    //
    // 这里只做**记���**，真正的搬移放到合并结束后统一做（`reorderLateArrivals`）：
    // 合并期间 `resultOf` 存的是 result 下标，中途插入会让所有已记下标偏移。
    if (w.time > 0 && result.length > 0 && w.time < lastPushedTime) {
      lateArrivals.push(w);
    }
    result.push(w);
    if (w.time > lastPushedTime) lastPushedTime = w.time;
  }
  // 收尾：剩余快照条目按原序输出。
  flushThrough(out.length - 1);
  if (lateArrivals.length > 0) reorderLateArrivals(result, lateArrivals);
  return result;
}

/**
 * 把**迟到条目**搬到它按时间该在的位置（2026-11 顺序修复第二轮）。
 *
 * ## 为什么需要单独一趟
 *
 * 合并是「快照 ⊕ 窗口」的两路归并，快照内部顺序是**权威的**（Core 事件
 * 日志的 append 顺序），但它的 `time` 列并不单调：`AssistantMessage` 用
 * 落盘时刻、工具行用 `started_at_ms`、旧事件用 carry-forward（实测 6105 条
 * 派生条目里有 68 处时间递减）。所以**不能对整体按 time 排序**——那会把
 * 权威顺序打乱成另一堆错乱。
 *
 * 能动的只有"实时窗口里迟到的那几条"：它们本来就没有权威位置，只能靠
 * 时间推断。合并结束后对它们逐个做「摘出 → 向前找到第一个不更晚的位置」，
 * 快照条目的相对顺序天然不变（只插不排）。
 *
 * ## 边界（刻意保守）
 *
 * - **不越过用户消息**：`user` 是回合边界，工具/回答越过它跑到上一句话
 *   之前一定是错的。
 * - **只向前、不向后**：只在 `time` 比前一条更晚时才退，遇同秒即停（稳定）。
 * - **回退上限** [`LATE_ARRIVAL_LOOKBACK`]：防止时间戳严重异常（跨天 carry-
 *   forward）时把一条工具甩到几百条之前。
 *
 * 多次搬移按 `late` 的原顺序处理（= trunk 到达顺序），后到的同秒条目不会
 * 越过先到的，trunk 内的相对顺序因此保持。
 */
function reorderLateArrivals(list: DisplayMessage[], late: DisplayMessage[]): void {
  for (const item of late) {
    const from = list.indexOf(item);
    if (from < 0) continue; // 已被补丁换掉对象（不应发生，保守跳过）
    let to = from;
    let steps = 0;
    while (to > 0 && steps < LATE_ARRIVAL_LOOKBACK) {
      const prev = list[to - 1]!;
      if (prev.role === 'user') break; // 回合边界
      if (!(prev.time > item.time)) break; // 前一条不更晚 → 位置正确
      to -= 1;
      steps += 1;
    }
    if (to === from) continue;
    list.splice(from, 1);
    list.splice(to, 0, item);
  }
}

/** 迟到条目单次回退的最大步数（见 [`reorderLateArrivals`]）。 */
const LATE_ARRIVAL_LOOKBACK = 400;
/** Core `elide_reasoning_for_wire` 写入的截断标记（`{head}…\n（较早的推理已截断：原文 N 字）`）。 */
const WIRE_ELISION_MARK = '…\n（较早的推理已截断：原文 ';

/**
 * 推理内容是否指向"同一段思考"。
 *
 * 两侧都可能被瘦身：`TrunkTimeline` 的推理条目在**线上**会被
 * `elide_reasoning_for_wire` 截成 240 字 + 标记，而 `SessionHistory` 派生
 * 给的是全文。先剥掉标记再比前缀，避免"全文 vs 截断"被判成两条而重复。
 *
 * 放开前缀判等在这里是安全的：模型不会两次输出几乎相同的思考（不像短回答
 * 那样容易撞前缀），而漏判的代价是重复一行。
 */
function reasoningCompatible(a: string, b: string): boolean {
  const x = stripWireElision(a);
  const y = stripWireElision(b);
  if (!x || !y) return false;
  return x.startsWith(y) || y.startsWith(x);
}

function stripWireElision(text: string): string {
  const index = text.indexOf(WIRE_ELISION_MARK);
  return index >= 0 ? text.slice(0, index) : text;
}

/**
 * 快照匹配索引（2026-10 P0 第二批性能）。
 *
 * 建一次 O(n)，之后每次匹配 O(候选数)。三类键与两个匹配函数的判据**一一
 * 对应**（只加不换语义）：
 * - `byRoleTime`：`indexCoveredBySnapshot` 的第一道筛（`role` + `time` 相等）；
 * - `byToolCallId`：`findToolEntryIndex` 的 id 精确分支；
 * - `byToolNameRunning`：`findToolEntryIndex` 的无 id 名字兜底分支。
 *
 * 为什么存「下标列表」而不是单值：`byRoleTime` 的候选可能多条（同一秒内
 * 同角色多条消息是常态——一回合的工具行时间戳来自 carry-forward），必须按
 * 原顺序逐个判定内容。
 */
interface SnapshotIndex {
  byRoleTime: Map<string, number[]>;
  byToolCallId: Map<string, number>;
  /**
   * 工具名 + 开始时刻（epoch ms）→ 快照下标。
   *
   * 为什么需要：`tool_call_id` 是**新 Core** 才有的字段，且历史派生时若
   * `ToolCall` 事件已被压缩/归档吃掉就只剩 `ToolResult`（id 为空）。这类
   * 工具行没有 id 可配，只能靠“同一个工具、同一个开始时刻”认出来。
   */
  byToolStart: Map<string, number>;
  /** 工具名 → 最后一个 `running` 工具行的下标（名字兜底用）。 */
  byToolNameRunning: Map<string, number>;
  /**
   * 内容签名 → 快照下标列表（升序）。**`(role, time)` 失效时的兜底身份**
   * （见 `coveredByContent`）：两侧的 `time` 语义并不一致——派生历史里
   * backend / subagent 用 carry-forward（沿用最近一条带时间的事件），而
   * 实时推送用到达时刻，实测同一回合能差 **2251 秒**。此时只有内容还认得出
   * 是同一条。
   */
  bySignature: Map<string, number[]>;
}

const roleTimeKey = (role: string, time: number): string => `${role}|${time}`;

/** 工具行身份：名字 + 开始时刻（epoch ms；无 id 时的配对键）。 */
const toolStartKey = (name: string, startedAtMs: number): string => `${name}|${startedAtMs}`;

/**
 * 内容签名：角色 + 归一化正文（**全文**，不截断——截断会把同一段长回答的
 * 不同段落判成两条）。
 *
 * 为什么需要它（2026-10 会话区顺序错乱根治）：`(role, time)` 这个身份建立
 * 在"两侧时间同源"的假设上，而 Core 的两条投影路径给的 `time` 语义不同：
 *   · `SessionHistory`（按会话派生）：backend / subagent 用 carry-forward
 *     （沿用最近一条带时间的事件，通常是上一个工具的 started_at_ms）；
 *   · `TrunkTimeline` 与实时推送：`Utc::now()`（到达时刻）。
 * 于是同一条回答在两侧"时间不同 → 身份不成立 → 判成新条目 → 追加到合并
 * 游标处"，表现为**同一条回答显示两次、其中一份插在靠后的位置**，以及
 * "思考小方块跑到别的回合里"。内容不依赖任何时间，是这类跨口径对齐唯一
 * 稳的身份。
 *
 * 归一化只做空白折叠 + 去首尾：Core 两侧都不改写正文，这一步纯粹为了容忍
 * JSON 往返与行尾差异。
 */
/**
 * "正文可作身份"的最小长度（归一化后，含角色前缀之外的正文长度）。
 *
 * 60 这个量级的依据：短回答（`ok` / `收到` / `好的` / `继续` 之类）在真实
 * 会话里会重复出现，而它们的内容不携带任何身份信息；一段 ≥60 字的完整
 * 回答或子代理报告在同一会话里重复出现，只可能是同一条被投影了两次。
 * 阈值的作用是把"不可判"的短文本排除在内容匹配之外——代价是极短回答的
 * 重复仍可能留在界面上（可见、可读、用户能判断），而不是冒"吞掉一条真实
 * 回答"的风险。
 */
const CONTENT_IDENTITY_MIN_CHARS = 60;

function contentSignature(role: string, content: string | undefined): string {
  return `${role}|${(content ?? '').replace(/\s+/g, ' ').trim()}`;
}

function buildSnapshotIndex(list: DisplayMessage[]): SnapshotIndex {
  const index: SnapshotIndex = {
    byRoleTime: new Map(),
    byToolCallId: new Map(),
    byToolStart: new Map(),
    byToolNameRunning: new Map(),
    bySignature: new Map(),
  };
  for (let i = 0; i < list.length; i++) {
    const m = list[i]!;
    const key = roleTimeKey(m.role, m.time);
    const bucket = index.byRoleTime.get(key);
    if (bucket) bucket.push(i);
    else index.byRoleTime.set(key, [i]);
    const tool = m.tool;
    if (tool) {
      // 存**最后一个**：原判据自后向前找（后到的是同一 call 的最新态）。
      if (tool.toolCallId) index.byToolCallId.set(tool.toolCallId, i);
      if (typeof tool.startedAtMs === 'number') {
        index.byToolStart.set(toolStartKey(tool.name, tool.startedAtMs), i);
      }
      if (tool.status === 'running') index.byToolNameRunning.set(tool.name, i);
      // 工具行不进内容索引：同名工具连排是常态，`content` 只是工具名、
      // 不具身份性（配对一律走 tool_call_id，见 `findToolEntryInIndex`）。
      continue;
    }
    const sig = contentSignature(m.role, m.content);
    const sigBucket = index.bySignature.get(sig);
    if (sigBucket) sigBucket.push(i);
    else index.bySignature.set(sig, [i]);
  }
  return index;
}

/**
 * 按索引定位工具行（语义同 `findToolEntryIndex`）：
 * - 有 `toolCallId` → 精确命中（不要求 output 非空）；
 * - 无 id 且是完成态增量 → 按工具名找**最后一个 running**；
 * - 无 id 且是运行中 → 不修补（避免抹掉 startedAtMs 让计时跳变）。
 */
function findToolEntryInIndex(
  list: DisplayMessage[],
  incoming: DisplayMessage,
  index: SnapshotIndex,
): number {
  const tool = incoming.tool;
  if (!tool) return -1;
  if (tool.toolCallId) {
    const hit = index.byToolCallId.get(tool.toolCallId);
    // 索引命中的下标必须仍然指向同一条（补丁会换对象，但 call id 不变）。
    return hit !== undefined && list[hit]?.role === 'tool' ? hit : -1;
  }
  // 无 id（旧 Core / 结果先到）：开始时刻是唯一的身份。它不受运行态影响，
  // 因此放在下面的 running 兜底**之前**——先认身份，再猜状态。
  if (typeof tool.startedAtMs === 'number') {
    const hit = index.byToolStart.get(toolStartKey(tool.name, tool.startedAtMs));
    if (hit !== undefined && list[hit]?.role === 'tool') return hit;
  }
  if (tool.output == null) return -1;
  const hit = index.byToolNameRunning.get(tool.name);
  if (hit === undefined) return -1;
  const existing = list[hit];
  if (!existing || existing.role !== 'tool' || existing.tool?.name !== tool.name) return -1;
  if (existing.tool.status !== 'running') return -1;
  return hit;
}

/**
 * 实时条目是否已包含在历史快照里（去重用）。
 *
 * 为什么需要：`SessionHistory` 由 Core 从**事件日志**派生，因此包含当前回合
 * 已落盘的条目（`ToolCall` / `ToolResult` / `AgentReasoning` / `AgentOutput`
 * 都是 durable 事件）；同时 WebSocket 实时事件把这些条目也 push 进了
 * `state.trunk`，而实时条目**不带条目级 seq**（`ToolCall` 等事件只有帧级
 * 事件序号，不是 timeline 条目的 seq）。`hist.baseSeq` 因此只能过滤带 seq
 * 的条目，实时副本全部漏过 → 追加到末尾 → 小方块跑到主回复后面。
 *
 * 判据刻意保守：必须**同角色 + 同时间 + 内容兼容**才判为重复。宁可重复显示
 * 也不丢内容——漏显示一条回答远比多显示一节严重。
 *
 * （匹配走 (role, time) 索引，见 `coveredInIndex`；单条判据见 `coveredBy`。）
 */
function coveredInIndex(
  snapshot: DisplayMessage[],
  live: DisplayMessage,
  strict: boolean,
  index: SnapshotIndex,
): number {
  const bucket = index.byRoleTime.get(roleTimeKey(live.role, live.time));
  if (!bucket) return -1;
  for (const i of bucket) {
    const h = snapshot[i]!;
    if (h.role !== live.role || h.time !== live.time) continue; // 下标被补丁换过
    if (coveredBy(h, live, strict)) return i;
  }
  return -1;
}

/**
 * 内容兜底匹配：`(role, time)` 没命中时的第二道身份（2026-10 顺序错乱根治）。
 *
 * 适用条件（缺一不可，保守是刻意的）：
 * - 只对**实时推送行**（`seq === 0`）生效。带 seq 的条目由水位线
 *   （`seq <= baseSeq`）判定归属，不需要也不应该走内容匹配——同文重复的
 *   新回答会被误吞。
 * - 只认**归一化全文相等**。不做前缀兼容：前缀匹配（`coveredBy` 里给流式
 *   副本用的那条）在兜底场景里会把"新回答恰好以旧回答开头"判定成重复，
 *   而丢一条回答比多一条严重得多。
 * - 正文必须**足够长**（`CONTENT_IDENTITY_MIN_CHARS`）。这不是省事的门槛，
 *   而是语义边界：短文本（`ok` / `收到` / `好的`）**不具身份性**——模型对
 *   同样的问题完全可能给出同样的短回答，此时"快照那条"和"实时这条"在
 *   数据上**不可区分**（同样的角色、同样的正文、时间又不可信）。长文本
 *   反过来近似唯一：一段完整回答/子代理报告重复出现，只可能是同一条被
 *   投影了两次。宁可让极短的重复留在界面上（用户一眼看出是两条回答），
 *   也不能把一条真实回答吞掉。
 * - 候选必须**未被认领**（`available(i)`，见调用处的 `claimed`）。这一条
 *   保证 1:1 消费：同一条快照条目不会被两行实时副本各领一次。
 *
 * ⚠️ 判据必须是"未被认领"而非"尚未输出"（实测修正）：快照条目在合并过程
 * 中是**成批铺出**的（`flushThrough` 会把中间那些一次输出），所以一条实时
 * 副本要认领的孪生条目往往**已经铺出去了**——此时它的内容早就在列表的正确
 * 位置上，实时副本只需**丢弃**（不改游标），绝不能再追加一份。用"尚未输出"
 * 当判据会漏掉这一大类（真实数据上 10 条重复只消掉 6 条，剩 4 条正是这批）。
 *
 * 为什么不能只靠 `(role, time)`：Core 的两条投影路径时间口径不同（派生用
 * carry-forward、实时用到达时刻），实测偏差可达数十分钟，见
 * `contentSignature` 的说明。
 */
function coveredByContent(
  live: DisplayMessage,
  index: SnapshotIndex,
  available: (i: number) => boolean,
): number {
  if (live.role === 'tool') return -1; // 工具行走 tool_call_id 配对
  const signature = contentSignature(live.role, live.content);
  if (signature.length < CONTENT_IDENTITY_MIN_CHARS) return -1; // 短文本不具身份性
  const bucket = index.bySignature.get(signature);
  if (!bucket) return -1;
  // 桶内升序：取最小的"尚未输出"下标 = 最靠前的同名条目（1:1 消费）。
  for (const i of bucket) {
    if (!available(i)) continue;
    return i;
  }
  return -1;
}

/**
 * 单条候选的"是否已覆盖"判据（`coveredInIndex` 内部使用）。
 */
function coveredBy(h: DisplayMessage, live: DisplayMessage, strict: boolean): boolean {
  if (h.content === live.content) return true;
  if (strict) return false; // 水位线内的条目只认完全相等（见调用处注释）
  // 推理：线上会被瘦身（前 40 条保留全文，更早的截成 240 字 + 标记），
  // 所以两侧可能是"全文 vs 截断"——剥掉标记后按前缀判等。
  if (live.role === 'reasoning' && reasoningCompatible(h.content, live.content)) return true;
  // 流式副本可能只是终值的前缀（快照是终值、实时行还在增长），或反过来。
  if (
    live.role === 'backend' &&
    (h.content.startsWith(live.content) || live.content.startsWith(h.content))
  ) {
    return true;
  }
  // 工具行：同名的快照条目已给出完成态（output 非空）→ 实时副本是重复的。
  if (
    live.role === 'tool' &&
    h.tool != null &&
    live.tool != null &&
    h.tool.name === live.tool.name &&
    h.tool.output != null
  ) {
    return true;
  }
  return false;
}

/**
 * 按时间找插入位置（从 `from` 起第一个 `time` 比它大的条目之前）。
 *
 * 只在"trunk 缺少前驱条目"时兜底用（例如前一条已被 FIFO 窗口挤出）。
 * 时间缺失（0）时返回末尾——宁可追加，也不把无时间戳的条目插到开头。
 *
 * 注意 hist 里的 backend 条目时间来自 Core 的 carry-forward（沿用最近一条
 * 带时间事件），可能比真实产出时间**偏早**；所以时间只作兜底，主路径是
 * trunk 顺序（见 `sessionMessagesFor` 的落位逻辑）。
 */
/**
 * 在 `list[from..]` 里找第一条 **比 `w` 更晚** 的条目位置（线性扫）。
 *
 * ## 前提：`list` 的 `time` 单调不减
 *
 * 这个函数是"实时条目插进历史快照"的唯一锚点。它假设快照按时间升序，
 * 于是"第一条更晚的"就是它的插入位置。
 *
 * 这个前提以前**不成立**：派生历史四类条目的 time 语义不同（用户=发送时刻、
 * 回答=完成时刻、工具=开始时刻、结果=carry-forward），实测 347 条里有 10 处
 * 回退——用户抢话时 `assistant_message(晚) → user_message(早)` 是最常见的一
 * 种。锚点算错，新条目就插到了错误的位置（用户报「晚的跑到早的上面」）。
 *
 * 2026-12 起由 Core 保证：`display_history_for_session` 在返回前把时间戳
 * 单调化（`clamp_times_monotonic`，见 `agent-module-session/src/store/history.rs`）。
 * 前端的 `reorderLateArrivals` 仍保留，作为实时条目自身时间异常时的兜底——
 * 两处刻意互不依赖：Core 那次 clamp 管历史，前端那次管实时。
 */
function timeInsertIndexFrom(list: DisplayMessage[], w: DisplayMessage, from: number): number {
  if (!(w.time > 0)) return list.length;
  for (let i = from; i < list.length; i++) {
    if (list[i]!.time > w.time) return i;
  }
  return list.length;
}

export interface ApiConfig {
  provider: string;
  model: string;
  /**
   * **顶层默认配置**的可用模型清单（`[agent].models`；空 = 还没拉过）。
   *
   * 与 `profiles[].models` 同义：设置页在"默认配置"这一档也要有模型下拉，
   * 不能只有具名供应商才有清单。
   */
  models: string[];
  base_url: string;
  api_key_set: boolean;
  thinking: ThinkingMode;
  reasoning_effort: ReasoningEffort;
  system_prompt: string;
  active_api: string;
  profiles: ApiProfileInfo[];
}

export interface Toast {
  id: number;
  text: string;
  kind: 'info' | 'success' | 'error';
}

/**
 * 一条 `Error` 事件的持久化形态（见 [`AppState.recentErrors`]）。
 *
 * `core` 为 `null` = 单上游无壳场景（`store.dispatch` 没拿到上游名）；消费方
 * 必须按"当前是否多上游"决定要不要接受 null——这与 `sendTo` 的加壳判据
 * （`upstreams.length > 1`）是同一条件，两处必须一致，否则永远匹配不上。
 */
export interface RecentError {
  /** 进程内单调递增序号：消费方用「发出命令前的最大值」做基线，只认新条目。
   * 用序号而不是时间戳/数组下标：时间戳会被同毫秒的两条命令混淆，下标会被
   * 上限淘汰（splice 从头部删）打乱。 */
  seq: number;
  core: string | null;
  text: string;
}

/** `recentErrors` 常驻上限（够一次向导的两方向重试 + 并发操作）。 */
export const RECENT_ERRORS_LIMIT = 8;

/** `RecentError.seq` 的发号器（纯内存，进程内唯一即可）。 */
let recentErrorSeq = 0;

/** 当前已入库的最大序号（消费方发命令前的基线）。 */
export function lastRecentErrorSeq(state: AppState): number {
  const last = state.recentErrors[state.recentErrors.length - 1];
  return last ? last.seq : 0;
}

export interface ContextSnapshotData {
  /** 快照归属的会话 id（多会话，2026-09；未指定时为 undefined） */
  session_id?: string | null;
  /** 来源上游 core（多上游聚合；store.dispatch 注入）。 */
  core?: string | null;
  messages: ContextMessageInfo[];
  blocks: ContextBlockInfo[];
  total_tokens: number;
  limit_tokens: number;
}

/// 一个上游 Core 的连接状态（Panel 后端 `/api/upstreams` 的元素）。
export interface UpstreamStatus {
  name: string;
  /// 直连地址（SSH 接入时为空串——展示走 ssh 字段）。
  url: string;
  token_set: boolean;
  /// 接入方式：direct（直连）| ssh（SSH 隧道，2026-10 末）。
  access: 'direct' | 'ssh';
  /// SSH 接入详情（access = 'ssh' 时非空；凭据仅以 password_set 标记）。
  ssh: UpstreamSshStatus | null;
  online: boolean;
  connectivity: 'online' | 'connecting' | 'offline';
  auth: 'ok' | 'failed' | 'unknown';
  last_error: string | null;
  last_checked: number;
  /// 来源（P2 自动发现）：`manual` = 人工配置，`discovered` = 由联邦节点
  /// 目录派生（删除后若仍在联邦中会被下一个巡检周期重新发现）。
  source?: 'manual' | 'discovered';
  /// 该上游自报的 Core 版本（管理 WS 握手响应头 `x-echo-agent-version`）。
  /// 缺省 / null = 未知：还没连上过，或对端是旧版 Core（不报这个头）。
  core_version?: string | null;
}

/// SSH 接入的运行状态（面板「Core 连接」页展示隧道阶段与失败原因）。
export interface UpstreamSshStatus {
  host: string;
  port: number;
  user: string;
  remote_port: number;
  identity_file: string;
  password_set: boolean;
  remote_media_dir: string;
  /// 隧道阶段：connecting / online / offline。
  phase: 'connecting' | 'online' | 'offline';
  error: string | null;
  local_port: number | null;
}

/// 每个 shell 会话保留的命令条数上限（FIFO 淘汰最旧）。
export const SHELL_ENTRIES_LIMIT = 200;

/// 单条命令累积输出的**尾部长**上限（超出则丢头部）。
///
/// 为什么按"尾部"截断：终端视图贴底跟随（`ShellPanel` 自动滚到底），用户看的
/// 永远是最后若干屏；`cat 一个大文件` 或长跑构建日志会让 `output` 无界增长
/// （每条 chunk 都 `+=` 进 reactive 图，且整段渲染进 `<pre>`），是"开久了卡"
/// 的一个真实来源。
export const SHELL_OUTPUT_TAIL = 64 * 1024;

/** 追加一段输出，只保留尾部 [`SHELL_OUTPUT_TAIL`] 个字符（超限时加省略标记）。 */
export function appendBoundedOutput(current: string, chunk: string): string {
  const next = current + chunk;
  if (next.length <= SHELL_OUTPUT_TAIL) return next;
  return `…（较早的输出已省略）\n${next.slice(next.length - SHELL_OUTPUT_TAIL)}`;
}

/// 一个"运行区域"（= 一个承载 agent 的 Core）。
export interface RegionInfo {
  /// 区域 id（= Core 的 NodeId；未学习到 NodeId 时退化为上游名）。
  id: string;
  /// 展示名（`[core].region_name`；缺省 = 上游名）。
  name: string;
}

/** 一条**模块事件**（Core 的 `ModuleEvent`；前端只做展示，不解释语义）。/**
 * 一条**模块事件**（Core 的 `ModuleEvent`；前端只做展示，不解释语义）。
 *
 * `name` / `payload` 是模块与 Core 之间的约定（`module.mounted` 之类由
 * Core 自己发）。保留 `core` 让多上游时能区分是哪个 Core 报的。
 */
export interface ModuleEventEntry {
  /** 来源模块 id（Core 自身发出的为空串）。 */
  module: string;
  /** 事件名（点分小写约定）。 */
  name: string;
  /** 载荷（自由 JSON；展示时按需 stringify）。 */
  payload?: unknown;
  /** 服务端毫秒时间戳。 */
  at_ms?: number;
  /** 来自哪个 Core（多上游聚合时区分来源；空 = 当前默认）。 */
  core?: string;
}

/**
 * 保留的模块事件条数上限。
 *
 * 200 条够看到"启动时谁挂上了 + 最近发生了什么"，同时不会让状态快照变得
 * 臃肿（模块事件是高频观测数据，不设上限会无限增长）。
 */
export const MODULE_EVENT_CAP = 200;

export interface AppState {
  connected: boolean;
  /**
   * 本次连接是否已收到过 TrunkTimeline（聊天区首屏加载态判定，2026-09-30）。
   * onopen 重置为 false；任一 TrunkTimeline 到达置 true——为空时区分
   * 「还在加载」与「确实无消息」。
   */
  timelineArrivedOnce: boolean;
  /**
   * 当前 team 的时间线**是否还有更早的条目**（`TrunkTimeline.has_more`；
   * 2026-10 分页）。
   *
   * 语义：首屏只取最新 N 条（`RequestTrunkTimeline { limit }`），更早的内容
   * 按 `RequestTimelineEarlier` 向上翻。翻到底（`has_more: false`）后前端不再
   * 请求，避免无意义的空往返。
   *
   * 键 = `teamKey(core, team_id)`（与 `teamTimelines` 一致）。
   */
  timelineHasMore: Record<string, boolean>;
  sessions: (SessionInfo & { core?: string | null })[];
  trunk: DisplayMessage[];
  activities: Record<string, AgentActivity>;
  /// 联邦状态快照（`FederationStatus` 事件；None = 未加载或联邦关闭）。
  /// 仅保存"当前运行区域"那一份（activate 区域切换清空）；多 Core 视角见
  /// `federations`。
  federation: FederationStatus | null;
  /// 各 Core 的联邦状态（键 = 上游名；`''` = 单上游/未加壳事件）。
  /// 联邦是 **Core 之间**的网络：管理页按 Core 逐张卡片展示，不跟随当前
  /// Agent/运行区域；单值 `federation` 仍服务区域相关视图（自更新/调度等）。
  federations: Record<string, FederationStatus>;
  /** 自更新状态（`SelfUpdateStatus` 事件；None = 未加载）。 */
  selfUpdateStatus: { state: string; phase?: string | null; revision?: string | null; message?: string | null; updated_at?: string | null } | null;
  /// 本机邀请串（`FederationInvite` 响应；一次性展示，离开联邦页清除）。
  federationInvite: string | null;
  /// 各 Core 最近生成的邀请串（键 = 上游名；`''` = 单上游）。
  federationInvites: Record<string, string>;
  /// **联邦节点目录**（P2 自动发现；键 = 应答 Core 的上游名）。
  ///
  /// 每个条目是"该节点知道哪些邻居"——Panel 把所有条目并起来算全网拓扑与
  /// 待补接入点（联邦不做 gossip，汇总在客户端）。保留原始快照而不是只留
  /// 派生结果：UI 要展示"谁说的、什么时候说的"，排障时这是第一现场。
  federationDirectories: Record<string, FederationDirectory>;
  /// 各 Core 的目录快照到达时刻（unix ms；用于 UI 显示"已知 N 秒前"与
  /// 判断是否需要重新拉取）。
  federationDirectoryAt: Record<string, number>;
  knownCores: Set<string>;
  /// 上游 Core 连接状态（`/api/upstreams` 周期轮询；连接状态卡逐 core 展示）。
  upstreams: UpstreamStatus[];
  /// 上游名 → 运行区域信息（从载荷内建 node_id/region_name 学习）。
  /// 这是 Panel 的"区域注册表"：agent 的「运行区域」即其 `core` 对应的区域名。
  regions: Record<string, RegionInfo>;
  instances: InstanceStatus[];
  api: ApiConfig | null;
  /**
   * ChatGPT 订阅登录的界面态（2026-11）。
   *
   * 为什么放在 state 而不是组件本地：登录是**跨组件、跨事件**的过程
   * （URL 一条事件、结果另一条，中间可能隔几分钟）。放组件里，用户切到别的
   * 页面再回来就丢了 URL，只能重新发起——而重新发起会撞上自己上一次占着
   * 的 1455 端口。
   */
  chatgptLogin: {
    /** 授权 URL（收到 `ChatGptLoginPending` 才有）。 */
    url: string | null;
    /** 回调地址（展示用）。 */
    redirectUri: string;
    /** 正在等回调。 */
    pending: boolean;
    /** 最近一次失败原因（成功后清空）。 */
    error: string | null;
    /** 登录态快照（`RequestChatGptStatus` 的回执）。 */
    status: {
      logged_in: boolean;
      email: string;
      expires_at_ms: number;
      refreshable: boolean;
    } | null;
  };
  // model / systemPrompt 字段已删除（2026-10 巡检：死状态——事件写入后
  // 零读取方；LlmRequest 的模型名可由 api/会话归属推导，SystemPrompt 的
  // 回推文本仅面向调试，无消费方）。

  /**
   * 通用实例状态文档（02a §3.1）：`scopedKey(core, instance)` → `InstanceState`
   * 事件的 `state` 原始文档（**整文档替换**，不做字段 merge）。
   *
   * 值类型 `unknown`：Panel 不校验形状——core 的实例状态文档 schema v1
   * （00 §三）是唯一引用标准；bind 取值容错由渲染器（03a §2.0）负责。
   */
  instanceUiByKey: Record<string, unknown>;

  /** 按会话派生的显示历史（`SessionHistory` 事件；key = sessionScopedKey(core, team, session)）。
   * 合并策略：历史快照 + 窗口增量（seq > baseSeq 的窗口条目；工具按 tool_call_id 就地补丁）。 */
  sessionHistory: Record<
    string,
    {
      messages: DisplayMessage[];
      total: number;
      truncated: boolean;
      /** 合并水位线（`SessionHistory.max_seq`）。 */
      baseSeq: number;
      /** 上面还有更早的历史**没展开**（压缩边界存在且归档还在）。 */
      hasOlder?: boolean;
      /** 上面还有历史，但归档已被轮转清理（读不到）。 */
      olderUnavailable?: boolean;
    }
  >;
  toasts: Toast[];
  /**
   * 最近的 `Error` 事件（带来源 core 归属，2026-11）。
   *
   * 为什么需要它：`toasts` 是**给人看的**，不带 core、也不能被程序消费——
   * 于是联邦组建向导只能靠"邀请串事件有没有到达"判失败，失败原因只能猜
   * （`未返回邀请串（联邦未监听 / 无对端可达地址）`）。而 Core 其实回过
   * 真实原因（`联邦未监听（listen 为空）…` / `…该模块未启用`），它进了
   * toast 就没入库，8 秒后从界面消失。
   *
   * 只保留最近 [`RECENT_ERRORS_LIMIT`] 条：消费方（向导）只需要"我发命令
   * 之后新到的那条"，历史再长没有价值，留着只会无界增长。
   */
  recentErrors: RecentError[];
  /** 目录选择器浏览结果（RequestBrowseDirectories 响应，2026-10）：
   * 键 = 复合 (activeRegion, 请求 path \u0000 '' 表示根列表) → 结果。
   * 每次浏览（进目录/换位置）一次请求一次响应（乱序到达按 path 键隔离）。 */
  browseDirectories: Record<
    string,
    {
      roots: import('./protocol').BrowseRoot[];
      entries: import('./protocol').WorkspaceFileEntry[];
      error: string | null;
    }
  >;
  /** 最近一次联邦远端供应商池查询结果（RequestRemoteApiProfiles 响应；
   * ApiSettings「从节点导入」消费；peer → 响应）。 */
  remoteApiProfiles: Record<
    string,
    { active?: Record<string, unknown> | null; profiles: import('./protocol').RemoteApiProfileEntry[]; error: string | null }
  >;
  /** API 连通性测试结果（name(空=默认) → { ok, message, latencyMs }） */
  apiTests: Record<string, { ok: boolean; message: string; latencyMs: number }>;
  /** API 余额查询结果（name(空=默认) → 余额信息） */
  apiBalances: Record<
    string,
    {
      ok: boolean;
      available: boolean;
      total: string;
      currency: string;
      message: string;
      /** 赠送余额（granted_balance；失败时为空串）。 */
      granted: string;
      /** 充值余额（topped_up_balance；失败时为空串）。 */
      topped_up: string;
      /**
       * 订阅配额明细（只有 `openai-chatgpt` 通道给；金额类通道为 null）。
       *
       * 为什么不复用 `total` / `currency`：那两者的语义是金额，ChatGPT 通道
       * 一直在借位（百分比塞 `total`、套餐名塞 `currency`）。配额窗口、重置卡、
       * 付费余额塞不进去，硬塞会让每个消费方先判断"这个 total 是钱还是百分比"。
       */
      quota?: ApiQuota | null;
    }
  >;
  /** API 指标时间序列（name → 近 7 天余额/用量；`ApiMetrics` 事件填充） */
  apiMetrics: Record<string, ApiMetricsEntry>;
  /**
   * 最近一次**刷新模型列表**的结果（`name`（空 = 默认配置）→ 结果）。
   *
   * ## 为什么不直接读 `api.profiles[].models`
   *
   * 成功时清单确实已经在池里了（Core 先落盘再广播），这里存的是**失败原因**：
   * "这家没有列表接口" / "还没填 key" / "上游 404" 都不能表达成"清单为空"
   * ——空清单是合法状态（还没拉过），把两者混在一起，用户永远搞不清是没点过
   * 刷新还是点了但失败了。所以失败单独留一条，成功则清掉。
   */
  apiModelRefreshes: Record<string, { models: string[]; error: string; at: number }>;
  /**
   * 供应商**通道能力表**（Core 的 `ApiChannels` 事件；`null` = 还没收到）。
   *
   * Core 是唯一真值（`agent-module-provider-llm::channels`）：哪条通道读哪些
   * 配置字段、能不能查余额，全由它下发。`null` 的语义是"老 Core / 还没拉到"，
   * 此时设置页用最小兜底（字段全显示），不会因此报错或丢功能。
   */
  apiChannels: { categories: ApiChannelCategory[]; channels: ApiChannelInfo[] } | null;
  /**
   * 正在进行中的凭证索取（`CredentialRequested`；`null` = 弹层不显示）。
   *
   * 一次只有一份：Core 侧同一目标只允许一个未完成请求，而面板同时开两个
   * 弹层会让用户在两份一样的表单之间犹豫——它们写的是同一格。
   */
  credentialRequest: CredentialRequest | null;
  /**
   * 已存凭证的**元信息**清单（键名与时间，绝不含值）。
   *
   * 面板没有任何路径能读回明文：Core 没有那条命令，这是刻意留的空缺。
   */
  credentials: CredentialSummary[];
  /**
   * 上一次凭证提交的失败原因（`CredentialResolved.ok === false`）。
   *
   * 与 toast 的区别：弹层要**留着**，让用户边看错误边改。失败就收弹层的话，
   * 用户看到的是"弹层没了"，而原因在 toast 里一闪而过——他只能重新走一遍
   * 五步指引。
   */
  credentialError: string | null;
  /** 已发现并注册的技能列表 */
  skills: SkillInfo[];
  /**
   * 已注册的工具定义列表（**当前 activeRegion 的兼容视图**）。
   *
   * ⚠️ 多上游下不要直接当列表用：它只在"本核是管理目标"时被更新，选了另一个
   * core 会串显最后推送的那份。按来源归档见 [`toolsByCore`]——与 `modules`
   * / `modulesByCore` 同一套约定（2026-12 补齐：此前工具页是唯一的例外，
   * 表现是"切到别的节点看到的还是本机工具"）。
   */
  tools: ToolInfo[];
  /**
   * 工具清单按**来源 Core**（Panel 上游名）归档。
   *
   * 键用上游名，单上游无信封时是空串（与 `modulesByCore` 同义）。
   */
  toolsByCore: Record<string, ToolInfo[]>;
  /** 已挂载模块列表（当前 activeRegion 的兼容视图）。 */
  modules: ModuleInfo[];
  /** 各 Core 节点的模块列表。 */
  modulesByCore: Record<string, ModuleInfo[]>;
  /**
   * 最近的**模块事件**（`ModuleEvent`；滚动保留 [`MODULE_EVENT_CAP`] 条）。
   *
   * 用途是排查与观测：谁挂上了、谁发了什么通知。不做领域语义解释——
   * `name`/`payload` 是模块与 Core 的约定，前端只当活动日志。
   */
  moduleEvents: ModuleEventEntry[];
  /**
   * 最近一次模块安装任务的进度（`ModuleInstallProgress`）。
   *
   * `null` = 本次连接还没收到过进度事件。Core 同一时刻只允许一个安装 /
   * 卸载任务，所以单个槽位足够：后一条进度覆盖前一条。`done = true` 后仍
   * 保留最后一条（界面显示结果文案），直到下一次任务开始。
   */
  moduleInstall: {
    /** 来源描述（路径 / URL / 模块 id） */
    source: string;
    /** 阶段：resolve / clone / build / verify / install / reload / done */
    stage: string;
    /** 人读说明 */
    message: string;
    /** 是否已结束 */
    done: boolean;
    /** 结束时的成败（进行中恒为 true） */
    ok: boolean;
    /** 客户端首次见到这条任务的时刻（ms；用于「已等待 Ns」） */
    startedAt: number;
  } | null;
  /** Team 成员列表（多 agent） */
  teams: TeamInfo[];
  /**
   * 会话级 API 覆盖，**按来源 Core 分桶**（2026-12 多上游修复）。
   *
   * 外层 key = Core 名（单上游无信封 → 空串），内层 = `session_id → profile 名`。
   * 空 profile = 用户显式选择「跟随 agent 默认」（显式继承），与"从未设过"是
   * 两种状态，都要保留。
   *
   * ## 为什么必须分桶
   *
   * Core 下发的这条事件是**进程级快照**（`team_id: null`），语义是"我这台 Core
   * 上的全部覆盖"。面板同时连多台上游时每台各发一份；此前用一张扁平表 + 整体
   * 替换，于是**后到的那台把先到的整片抹掉**。
   *
   * 实测（2026-12）：`core` 发 2 条、`docker-bin` 发 0 条且稳定晚约 45ms。
   * 每次 `RequestState` 刷新，面板都落到"没有任何会话级覆盖"，而 Core 仍在按
   * 覆盖路由——用户看到的就是"面板显示的 API 与实际使用的不一致"。
   *
   * 分桶后每台只替换自己那一桶，互不干扰。
   */
  sessionApiOverridesByCore: Record<string, Record<string, string>>;
  /**
   * **各台 Core 的**供应商池（profiles + 全局激活项），按来源 Core 分桶。
   *
   * `state.api` 是"管理面 core 的单值视图"（设置页编辑的就是它），只装
   * `activeRegion` 那一台。而**会话级 API 的解析**要用会话所属那台的池：
   * 多上游下两台的池不同（实测 `core` 有 `opencode go`/`deepseek`/`openai`，
   * `docker-bin` 只有 `deepseek`），拿错池会让 profile 名解析不到、静默回落成
   * 另一台的 provider/model——正是"面板显示的 API 与实际不符"的另一半。
   *
   * 只存解析需要的两项：`ApiConfigUpdated` / `ApiProfilesUpdated` 都带它们，
   * 密钥类字段（`api_key`）本来就不下发。
   */
  apiPoolByCore: Record<string, { active_api: string; profiles: ApiProfileInfo[] }>;
  /** 当前激活 team（null = default/未指定），用于实时事件隔离 */
  activeTeamId: string | null;
  /**
   * 当前选中 agent 的**运行区域**（= 承载它的上游 core；多上游聚合视图）。
   *
   * 这是**派生量**：只在 agent 选择/TeamsList 校正时由 agent 的归属写入，
   * 不存在独立的"管理目标"开关。所有命令的路由、事件过滤、QQ/设置/联邦等
   * 管理面归属都由它决定——选 agent 即选区域。
   * null = 单上游裸帧 / 未标注。
   */
  activeRegion: string | null;
  /**
   * 本窗口**当前正在看的会话**（App.vue 在 `setActiveSession` 时写入）。
   *
   * 用途：Core 的会话级操作回执（`BackendEvent::Notice`）会广播给所有连接。
   * 没有这个字段，A 窗口压缩会话 A 时，B 窗口也会弹「已压缩 N 条」——
   * 用户会以为自己的会话也被改了（2026-10 用户报告的直接诱因）。
   * reducer 在收到带 `session_id` 的回执时只对**本窗口会话**展示。
   * 与 `activeRegion` 一样是 per-window 派生量，不参与任何路由决策。
   */
  windowSessionId: string | null;
  /// **主节点失效转移**开关（P3，2026-11）：`true`（默认）= primary 连续离线
  /// 阈值后自动切到在线候选节点（语义是**换节点、换会话**，不是会话迁移）；
  /// `false` = 只提示不切（原 `activeRegion` 不动，等它恢复）。
  failoverEnabled: boolean;
  /** 后台 shell 会话列表（Shell 面板） */
  shellSessions: import('./protocol').ShellSessionInfo[];
  /** 每会话的终端条目（seq → entry），Shell 面板流式输出 */
  shellTerminals: Record<string, import('./protocol').ShellTerminalEntry[]>;
  /**
   * 各会话的上下文快照（复合键 `(core, session_id)` → 快照，2026-10 多上游修复）。
   *
   * ⚠️ 曾是全局单值槽：多 core 下不同 core 的 `ContextSnapshot` 响应互相覆盖。
   * 按复合键存后写入天然正确；`session_id` 缺失（全局口径请求）时键为
   * `sessionKey(core, '')`。
   */
  contexts: Record<string, ContextSnapshotData>;
  /**
   * 压缩 / 归档的**进行态**（复合键 `(core, team_id)` → 最近一次进度）。
   *
   * 为什么按 (core, team) 存：压缩是 per-persona 的操作，多上游 + 多人格时
   * A 的压缩进度不该显示在 B 的上下文面板上。键与 `sessionKey` 同构。
   *
   * 终态（`done` / `failed`）也留在这里：面板要先显示"已压缩 42 条…"再自己
   * 决定何时收掉（见 `ContextView`），而不是靠另一条 `Error` 事件猜。
   */
  compactions: Record<string, CompactionRun>;
  /**
   * 按 team 缓存的 timeline 全量快照（team_id → { seq, msgs }）。
   * 切换 agent 时先用缓存渲染（消除白屏/网络等待），再后台增量刷新。
   * key: null 表示主/默认 agent。
   */
  teamTimelines: Record<string, { seq: number; msgs: DisplayMessage[] }>;
  /** 当前 state.trunk 归属的 team（null = 主/默认），用于校验缓存一致性 */
  trunkTeamId: string | null;
  // pendingReasoning/completedReasoning 已删除（2026-10 巡检：死状态，
  // 无任何写入/读取方——reasoning 展示由消息条目自带的 reasoning 字段承载）。
}

export function initialState(): AppState {
  return {
    connected: false,
    timelineArrivedOnce: false,
    timelineHasMore: {},
    sessions: [],
    trunk: [],
    activities: {},
    federation: null,
    federations: {},
    selfUpdateStatus: null,
    federationInvite: null,
    federationInvites: {},
    federationDirectories: {},
    federationDirectoryAt: {},
    knownCores: new Set(),
    upstreams: [],
    regions: {},
    instances: [],
    api: null,
    chatgptLogin: {
      url: null,
      redirectUri: '',
      pending: false,
      error: null,
      status: null,
    },
    instanceUiByKey: {},
    sessionHistory: {},
    toasts: [],
    recentErrors: [],
    browseDirectories: {},
    remoteApiProfiles: {},
    apiTests: {},
    apiBalances: {},
    apiMetrics: {},
    apiModelRefreshes: {},
    apiChannels: null,
    credentialRequest: null,
    credentials: [],
    credentialError: null,
    skills: [],
    tools: [],
    toolsByCore: {},
    modules: [],
    modulesByCore: {},
    moduleEvents: [],
    moduleInstall: null,
    teams: [],
    sessionApiOverridesByCore: {},
    apiPoolByCore: {},
    activeTeamId: null,
    activeRegion: null,
    windowSessionId: null,
    failoverEnabled: failover_enabled_initial(),
    shellSessions: [],
    shellTerminals: {},
    contexts: {},
    compactions: {},
    teamTimelines: {},
    trunkTeamId: null,

  };
}

/**
 * 一条会话身份并入 `state.sessions`（**upsert，不删**）。
 *
 * 会话身份 = `(id, team_id)`；`core` 只是**归属标注**，不是身份的一部分。
 *
 * ⚠️ 曾经的 bug：去重要求 core 精确相等，于是中继加壳抖动期间同一会话会以
 * `core=null` 与 `core='core'` 两份并存 → 切换器出现同名重复会话。现在：
 * 无归属的旧副本被"收编"（替换为带归属的），或收到无归属副本时直接丢弃
 * （已有带归属的同名会话）；同时清掉同身份的多余副本。
 *
 * ## 为什么抽成函数
 *
 * 两条路径都要用它：`SessionUpdated`（增量广播）与面板服务的
 * `echo-agent.sessions.list`（一次性基线）。抄两份的话，某天改去重规则只会
 * 改一处——而两处的输入正是同一种数据，分叉表现为"刷新前后列表不一致"。
 *
 * ## 为什么不删
 *
 * 服务回包只做 upsert。删除仍归既有路径（团队被删 / 会话退役），因为回包
 * 可能**晚于**一条更新的广播（`SessionUpdated` 没有序号，无法判定先后）——
 * 拿它当"权威全集"去删，会在抖动时把刚出现的会话删掉。
 */
export function upsertSessionInto(
  state: AppState,
  session: SessionInfo & { core?: string | null },
): void {
  const teamOf = (s: SessionInfo) => s.team_id ?? null;
  const coreOf = (s: SessionInfo & { core?: string | null }) => s.core ?? null;
  const isSame = (s: SessionInfo & { core?: string | null }) =>
    s.id === session.id && teamOf(s) === teamOf(session);
  const incomingCore = coreOf(session);
  const same = state.sessions.filter(isSame);
  const adoptIdx = (() => {
    const exact = same.find((s) => coreOf(s) === incomingCore);
    if (exact) return state.sessions.indexOf(exact);
    const orphan = same.find((s) => coreOf(s) == null);
    if (orphan) return state.sessions.indexOf(orphan);
    return -1;
  })();
  if (adoptIdx >= 0) {
    state.sessions = state.sessions
      .map((s, index) => (index === adoptIdx ? session : s))
      .filter((s, index) => index === adoptIdx || !isSame(s));
    return;
  }
  if (incomingCore != null || same.length === 0) {
    state.sessions.push(session);
    // 会话列表上限（2026-10 内存治理）：QQ 群多时 `SessionUpdated` 会持续
    // 新增，此前只增不裁（`SessionSwitcher` 全量渲染所有条目）。按
    // `last_active` 保留最近的，避免长时间运行后列表无界增长。
    if (state.sessions.length > SESSIONS_LIMIT) {
      state.sessions = state.sessions
        .slice()
        .sort((a, b) => (b.last_active ?? 0) - (a.last_active ?? 0))
        .slice(0, SESSIONS_LIMIT);
    }
  }
}

export function reduce(state: AppState, event: BackendEvent, entry?: string): AppState {
  if (!acceptPanelEvent(event)) return state;
  switch (Object.keys(event)[0]) {
    case 'InstanceStateChanged': {
      if (!managementCoreCurrent(state, payloadCore(event))) return state;
      const e = (event as { InstanceStateChanged: { instance_name: string; connected: boolean; self_id: string | null } }).InstanceStateChanged;
      upsertInstance(state, {
        name: e.instance_name,
        display_name: e.instance_name,
        // `InstanceStateChanged` 只带连接态；其余字段沿用现有条目（由
        // `AdapterList` / `instance_info` 填充）。生成的 `InstanceStatus`
        // 是**完整**形状，所以缺的部分显式给空值，而不是靠可选性蒙混。
        persona: null,
        metadata: [],
        platform: null,
        ui: null,
        session_labels: null,
        connected: e.connected,
        // `InstanceStateChanged` only fires while the instance is running; a
        // disconnected client still means the instance process is up.
        running: true,
        self_id: e.self_id,
        bind_address: '',
        started_at: null,
      });
      return state;
    }
    case 'InstanceList': {
      if (!managementCoreCurrent(state, payloadCore(event))) return state;
      // 启停/重启销账（03b §2.2 收尾）：Core 完成 Start/Stop/RestartInstance
      // 后必重发本事件 → 事件到达即结算该 core 的 `instance:<op>:<core>:<name>`
      // 登记（core 段精确匹配，见 pending.ts::settleInstanceOpsOfCore）。
      settleInstanceOpsOfCore(payloadCore(event));
      const e = (event as { InstanceList: { instances: InstanceStatus[] } }).InstanceList;
      state.instances = e.instances;
      return state;
    }
    case 'MessageReceived': {
      const e = (event as { MessageReceived: Parameters<typeof reduceMessage>[1] }).MessageReceived;
      return reduceMessage(state, e);
    }
    case 'AgentThinking': {
      const e = (event as { AgentThinking: { session_id: string; team_id?: string | null } }).AgentThinking;
      if (!belongsToActiveTeam(state, e.team_id, evtCore(e))) return state;
      activity(state, sessionScopedKey(evtCore(e), e.team_id, e.session_id));
      return state;
    }
    case 'ActiveTurnsSnapshot': {
      // 刷新恢复（2026-10）：运行状态本是瞬时事件流，刷新重连后 Core 在
      // TrunkTimeline 之后补发本快照。按列表重建 running 集合——本地已有
      // 但快照中不存在的 activity 置 completed（多为刷新前已结束的残留）。
      const e = (event as {
        ActiveTurnsSnapshot: {
          session_ids: string[];
          team_id?: string | null;
        };
      }).ActiveTurnsSnapshot;
      if (!belongsToActiveTeam(state, e.team_id, evtCore(e))) return state;
      const core = evtCore(e);
      // activity 键是复合 (core, session_id)：同名跨 core 不互相误杀。
      const running = new Set(e.session_ids.map(id => sessionKey(core, id)));
      // 快照范围：只覆盖"本 core 的该 team"会话的 activity（其他 team/core
      // 正在运行的活动不能被误杀）。
      const scopeOf = (session: { id: string; team_id?: string | null; core?: string | null }) =>
        sessionKey(session.core ?? null, session.id);
      const sameCore = (session: { core?: string | null }) =>
        core == null || (session.core ?? null) === core;
      const scopedIds = e.team_id
        ? new Set(
            state.sessions
              .filter(s => (s.team_id ?? null) === (e.team_id ?? null) && sameCore(s))
              .map(scopeOf),
          )
        : core != null
          ? new Set(state.sessions.filter(sameCore).map(scopeOf))
          : null;
      for (const [key, act] of Object.entries(state.activities)) {
        if (running.has(key)) {
          if (act.phase === 'completed' || act.phase === 'failed') {
            act.phase = 'thinking';
            act.detail = null;
          }
        } else if (
          (act.phase === 'thinking' || act.phase === 'tool' || act.phase === 'subagent') &&
          (scopedIds === null || scopedIds.has(key))
        ) {
          act.phase = 'completed';
          act.detail = null;
        }
      }
      for (const sessionId of e.session_ids) {
        activity(state, sessionScopedKey(core, e.team_id, sessionId));
      }
      return state;
    }
    case 'SelfUpdateStatus': {
      if (!managementCoreCurrent(state, payloadCore(event))) return state;
      state.selfUpdateStatus = (event as { SelfUpdateStatus: AppState['selfUpdateStatus'] }).SelfUpdateStatus;
      return state;
    }
    case 'FederationStatus': {
      const e = (event as { FederationStatus: FederationStatus }).FederationStatus;
      // 按来源 core 归档（联邦是 Core 之间的网络：多 Core 各存一份，
      // 管理页逐 Core 展示，不跟随当前 Agent/运行区域）。
      state.federations[payloadCore(event) ?? ''] = e;
      // 单值字段仍服务"运行区域相关"视图（自更新/调度/目录浏览等）。
      if (managementCoreCurrent(state, payloadCore(event))) state.federation = e;
      return state;
    }
    case 'FederationDirectory': {
      const e = (event as { FederationDirectory: FederationDirectory }).FederationDirectory;
      // 按应答 core 归档（与 Federations 同口径）：拓扑 = 各节点目录的并集，
      // 单条目录只是"这一台知道的邻居"。
      const core = payloadCore(event) ?? '';
      state.federationDirectories[core] = e;
      state.federationDirectoryAt[core] = Date.now();
      return state;
    }
    case 'FederationInvite': {
      const e = (event as { FederationInvite: { invite: string } }).FederationInvite;
      state.federationInvites[payloadCore(event) ?? ''] = e.invite;
      if (managementCoreCurrent(state, payloadCore(event))) state.federationInvite = e.invite;
      return state;
    }
    case 'LlmRequest': {
      const e = (event as { LlmRequest: { session_id: string; team_id?: string | null } }).LlmRequest;
      // 运行态键 `(core, team, session)`：只按 (core, session) 时，多个人格
      // 共用的 `local:tui::local_user` 会串显"正在思考"（2026-10 作用域普查）。
      setPhase(state, sessionScopedKey(evtCore(e), e.team_id, e.session_id), 'thinking', null);
      return state;
    }
    case 'LlmResponse': {
      const e = (event as {
        LlmResponse: {
          session_id: string;
          prompt_tokens: number;
          completion_tokens: number;
          team_id?: string | null;
        };
      }).LlmResponse;
      const act = activity(state, sessionScopedKey(evtCore(e), e.team_id, e.session_id));
      act.promptTokens += e.prompt_tokens;
      act.completionTokens += e.completion_tokens;
      return state;
    }
    case 'AgentReasoning': {
      const e = (event as { AgentReasoning: { session_id: string; branch_id: string; content: string; team_id?: string | null } }).AgentReasoning;
      const content = e.content.trim();
      if (!content) return state;
      // 无论是否存在分支 tab：推理立即按真实时序插入主时间线——
      // 推理块会出现在之前/之后的工具调用之间，而不是等回复完成
      // 后附加在末尾（分支合并块因此不再需要在结束时归档）。
      // 仅当事件属于当前 team 时才进主时间线（跨 agent 不串显）。
      if (belongsToActiveTeam(state, e.team_id, evtCore(e))) {
        // 流式对账：本步推理已按增量实时展示过 → 全量替换该行（不再第二遍
        // 打字动画）；无流式行（非流式路径）→ 既有整段 + 打字动画。
        if (!settleStream(state, 'reasoning', e.session_id, e.branch_id, content)) {
          pushTo(state, 'reasoning', content, Math.floor(Date.now() / 1000), {
            sessionId: e.session_id,
            animate: true,
          });
        }
      }
      return state;
    }
    case 'AgentContentDelta': {
      const e = (event as { AgentContentDelta: { session_id: string; branch_id: string; delta: string; team_id?: string | null } }).AgentContentDelta;
      // 流式正文增量：实时追加到流式行（终值 AgentOutput 到达时全量对账）。
      if (e.delta && belongsToActiveTeam(state, e.team_id, evtCore(e))) {
        appendStreamDelta(state, 'backend', e.session_id, e.branch_id, e.delta, entry);
      }
      return state;
    }
    case 'AgentReasoningDelta': {
      const e = (event as { AgentReasoningDelta: { session_id: string; branch_id: string; delta: string; team_id?: string | null } }).AgentReasoningDelta;
      // 流式推理增量：实时追加到流式行（终值 AgentReasoning 到达时全量对账）。
      if (e.delta && belongsToActiveTeam(state, e.team_id, evtCore(e))) {
        appendStreamDelta(state, 'reasoning', e.session_id, e.branch_id, e.delta, entry);
      }
      return state;
    }
    case 'SubagentStarted': {
      const e = (event as {
        SubagentStarted: {
          session_id: string;
          task: string;
          team_id?: string | null;
          profile?: string | null;
          model?: string | null;
        };
      }).SubagentStarted;
      const core = evtCore(e);
      // 别的人格的事件一律丢弃（2026-10 作用域普查）：此前不校验 team，
      // A 人格派子代理会在 B 人格的窗口里也插一行"子代理运行中"并亮起运行态。
      if (!belongsToActiveTeam(state, e.team_id, core)) return state;
      // 任务条目归**提供它的模块**（`panel-ui` 的 `acceptEvent` 自己归约）；
      // 壳只维护通用活动相位与时间线。
      // 派发位置插一行"子代理运行中"（执行过程就地可见；完成时就地改写为结果）。
      startSubagentRun(state, e.session_id, e.task, e.profile ?? undefined, e.model ?? undefined);
      setPhase(
        state,
        sessionScopedKey(core, e.team_id, e.session_id),
        'subagent',
        truncate(oneLine(e.task), 72),
      );
      return state;
    }
    case 'SubagentCompleted': {
      const e = (event as {
        SubagentCompleted: { session_id: string; success: boolean; team_id?: string | null };
      }).SubagentCompleted;
      const core = evtCore(e);
      if (!belongsToActiveTeam(state, e.team_id, core)) return state;
      const key = sessionScopedKey(core, e.team_id, e.session_id);
      const act = activity(state, key);
      if (e.success) act.subagentsCompleted += 1;
      setPhase(state, key, 'thinking', e.success ? '正在整合 subagent 结果' : 'subagent 失败，正在恢复');
      return state;
    }
    case 'ToolCall': {
      const e = (event as { ToolCall: { session_id: string; tool_name: string; arguments: string; tool_call_id?: string; branch_id?: string; team_id?: string | null; started_at_ms?: number } }).ToolCall;
      const startedAtMs = typeof e.started_at_ms === 'number' ? e.started_at_ms : Date.now();
      const toolPhase = panelToolPresentation({ name: e.tool_name })?.phase;
      setPhase(state, sessionKey(evtCore(e), e.session_id), toolPhase ?? 'tool', e.tool_name);
      // 流式分步切分：工具开始 = 该步内容为中间叙述（此后不再有终值到达）
      // ——冻结当前正文流式行（保留已显示文本）；下一步的增量将新建一行。
      freezeStreams(state, e.session_id, {
        role: 'backend',
        branch: e.branch_id || undefined,
      });
      // 工具调用实时进主时间线（与推理交错）。
      // 仅当事件属于当前 team 时才进主时间线（跨 agent 不串显）。
      if (belongsToActiveTeam(state, e.team_id, evtCore(e))) {
        // 幂等：同 id 的 ToolCall 已在时间线里（重放 / 重连补发 / 结果先到
        // 的乱序场景）就不再建第二条 running 行——否则会出现「一条已完成 +
        // 一条永远读秒」的重复行（2026-10）。
        const duplicateIndex = e.tool_call_id
          ? state.trunk.findIndex((m) => m.role === 'tool' && m.tool?.toolCallId === e.tool_call_id)
          : -1;
        const duplicate = duplicateIndex >= 0;
        if (duplicate) repositionCompletedTool(state, duplicateIndex, startedAtMs);
        if (!duplicate) {
          // `time` 必须是**真实开始时刻**：它是合并历史快照时唯一的时间锚。
          // 用到达时刻会让"早开始、晚投影"的工具行被当成最新条目甩到末尾
          // （实测症状：工具卡插在更晚的 AgentOutput 之后）。
          pushTo(state, 'tool', e.tool_name, Math.floor(startedAtMs / 1000), {
            sessionId: e.session_id,
            animate: true,
            entry, // 条目身份（旧版 Core 为 undefined → 不写字段）
            tool: {
              name: e.tool_name,
              input: summarizeArguments(e.arguments),
              output: null,
              status: 'running',
              toolCallId: e.tool_call_id || undefined,
              startedAtMs,
            },
          });
        }
      }
      return state;
    }
    case 'ToolResult': {
      const e = (event as { ToolResult: { session_id: string; tool_name: string; result: string; tool_call_id?: string; timed_out?: boolean; branch_id?: string; team_id?: string | null; elapsed_ms?: number } }).ToolResult;
      // 工具结果实时回填主时间线（与 ToolCall 精确配对）。
      if (belongsToActiveTeam(state, e.team_id, evtCore(e))) {
        finishToolMessage(state, e.tool_name, e.result, e.tool_call_id, e.timed_out, e.elapsed_ms, entry);
      }
      const act = activity(state, sessionScopedKey(evtCore(e), e.team_id, e.session_id));
      if (!panelToolPresentation({ name: e.tool_name })?.phase) act.toolsCompleted += 1;
      setPhase(state, sessionScopedKey(evtCore(e), e.team_id, e.session_id), 'thinking', null);
      return state;
    }
    case 'CompactionProgress': {
      const e = (
        event as {
          CompactionProgress: {
            team_id?: string | null;
            session_id?: string | null;
            phase: CompactionPhase;
            done?: number;
            total?: number;
            sessions?: number;
            message: string;
          };
        }
      ).CompactionProgress;
      const core = evtCore(e);
      // 按 (core, team) 归档：压缩是 per-persona 操作，A 的进度不该出现在
      // B 的面板上（与 `contexts` 的复合键同一套理由）。
      // team_id 缺失（旧 Core / 无人格归属）时落 `sessionKey(core, '')`。
      // `(core, team, session)`：只按 (core, session) 时，多个人格共用的
      // `local:tui::local_user` 会互相覆盖进度（2026-10 作用域普查）。
      const key = sessionScopedKey(core, e.team_id ?? null, e.session_id ?? '');
      state.compactions[key] = {
        phase: e.phase,
        teamId: e.team_id ?? null,
        sessionId: e.session_id ?? null,
        done: e.done ?? 0,
        total: e.total ?? 0,
        sessions: e.sessions ?? 0,
        message: e.message,
        at: Date.now(),
      };
      return state;
    }
    case 'ContextSnapshot': {
      const e = (event as { ContextSnapshot: ContextSnapshotData }).ContextSnapshot;
      // 按 `(core, team, session)` 复合键存（2026-10 作用域普查）：只按
      // (core, session) 时，多个人格共用的 `local:tui::local_user` 会互相覆盖
      // ——切人格后上下文面板显示别人的人格 tokens/消息。
      // team/session 缺失（旧 Core）时自然退化成更短的键，读侧同样回退。
      const key = sessionScopedKey(evtCore(e), payloadTeam(event), e.session_id ?? '');
      state.contexts[key] = e;
      return state;
    }
    case 'TrunkTimeline': {
      const e = (event as { TrunkTimeline: { messages: TimelineMessage[]; seq?: number; team_id?: string | null; full?: boolean; has_more?: boolean; core?: string | null } }).TrunkTimeline;
      // 多上游：同名 team 跨 core 时只接受当前 activeRegion 的响应——
      // 广播请求（TeamsList 尚未到达时）会让多个 core 各回一份，key 相同
      // 会互相覆盖/串显。core 未标注（单上游/旧 core）时不过滤。
      if (e.core != null && state.activeRegion != null && e.core !== state.activeRegion) {
        return state;
      }
      // 首屏加载态：收到过即说明 Core 已回（哪怕为空）——「暂无消息」只在此时展示。
      state.timelineArrivedOnce = true;
      // ⚠️ 响应归属由后端标注（team_id = 请求值），绝不能拿当前
      // activeTeamId 猜测：其他 agent 的兜底请求若按当前视图路由会
      // 污染 trunk（串显 alix 会话/误清空 self-coding 内容）。
      const seq = e.seq ?? 0;
      // 归属键用复合 (core, team_id)：同名 team 跨 core 时缓存不互相覆盖。
      const key = teamKey(e.core, e.team_id ?? null);
      const cached = state.teamTimelines[key];

      if (e.full === undefined && cached && seq === cached.seq && e.messages.length === 0) {
        // 空增量：仅游标对齐（无变化）。
        return state;
      }
      const isFull = e.full !== undefined ? e.full : !(cached && seq > cached.seq);

      if (!isFull && cached) {
        // 增量：追加新条目。core 对运行中工具条目的就地更新会带新 seq
        // 重新投递完成态——按 tool_call_id 原地修补，不追加重复行。
        //
        // **seq 去重**（2026-10 多窗口）：`TrunkTimeline` 是广播事件——本窗口
        // 请求的响应，**其他所有窗口**也会收到（`RequestTrunkTimeline` 由各
        // 窗口按自己的游标发，Core 只 emit 一次全量广播）。若本窗口游标比
        // 请求方新，同一批条目会被再 push 一遍 → 消息列表出现重复行、key 全
        // 换、看起来像"列表被刷新/换了会话"。用游标以下界过滤即可幂等。
        const floor = cached.seq;
        for (const message of e.messages) {
          const msgSeq = message.seq ?? 0;
          if (msgSeq > 0 && msgSeq <= floor) continue; // 已经见过这一条
          const display = toDisplayMessage(message);
          // 缓存列表只含时间线条目（无实时副本），但仍走同一合并函数以覆盖
          // 「工具就地更新」；trunk 里则可能是实时推送的无-seq 副本，需要
          // 认领升级而不是追加（见 mergeTimelineEntry）。
          if (!mergeTimelineEntry(cached.msgs, display)) cached.msgs.push(display);
          if (state.trunkTeamId === key) {
            // 两个列表各持一份副本（独立 key/对象），避免跨列表别名。
            const forTrunk = toDisplayMessage(message);
            if (!mergeTimelineEntry(state.trunk, forTrunk)) state.trunk.push(forTrunk);
          }
        }
        cached.seq = Math.max(seq, cached.seq);
        return state;
      }

      // 全量（首载/full 标志/seq 回退/ClearHistory 等）：重建对应缓存。
      const converted = toDisplayMessages(e.messages);
      state.teamTimelines[key] = { seq, msgs: converted };
      // 分页水位（2026-10）：本次全量是否被窗口上限截断。缺字段（旧版 Core）
      // 按 false 处理——旧 Core 本来就回全部条目，不需要翻页。
      state.timelineHasMore[key] = e.has_more === true;
      // 仅当响应对应的正是当前查看的 team 时才替换实时视图；其他 team 的
      // 兜底响应只更新缓存。trunk 与缓存解除数组别名（[...converted]），
      // 否则实时推送会污染缓存、切换回来后经增量再投递一次（重复）。
      if (key === teamKey(state.activeRegion, state.activeTeamId)) {
        state.trunkTeamId = key;
        state.trunk = [...converted];
      }
      return state;
    }
    case 'TimelineEarlier': {
      // 更早的一页时间线（2026-10 分页）：**前插**到已加载列表头部，不动
      // 同步游标（`teamTimelines[key].seq` 仍指最新进度）。与 `TrunkTimeline`
      // 分开处理的原因：后者的 `full` 语义是"替换缓存"，混在一起前端很难
      // 判断该替换还是该前插。
      const e = (event as {
        TimelineEarlier: {
          team_id?: string | null;
          messages: TimelineMessage[];
          has_more?: boolean;
          core?: string | null;
        };
      }).TimelineEarlier;
      if (e.core != null && state.activeRegion != null && e.core !== state.activeRegion) {
        return state;
      }
      const key = teamKey(evtCore(e), e.team_id ?? null);
      state.timelineHasMore[key] = e.has_more === true;
      if (!e.messages.length) return state;

      const incoming = toDisplayMessages(e.messages);
      // 只前插**比已加载最老条目更早**的（防重复：同一页被重复请求/重连重放）。
      // `seq === 0` 的旧版条目无法按 seq 比较，按"位置更早"直接收（它们本来
      // 就只出现在时间线头部）。
      const prepend = (list: DisplayMessage[]): DisplayMessage[] => {
        const oldestSeq = list[0]?.seq ?? 0;
        const seen = new Set(list.map((m) => m.key));
        const fresh = incoming.filter((m) => {
          const seq = m.seq ?? 0;
          const older = seq === 0 || oldestSeq === 0 || seq < oldestSeq;
          return older && !seen.has(m.key);
        });
        if (!fresh.length) return list;
        // 解除数组别名（与全量分支同一约定）：新数组，避免与缓存互相污染。
        return [...fresh, ...list];
      };

      const cached = state.teamTimelines[key];
      if (cached) {
        cached.msgs = prepend(cached.msgs);
      }
      // 实时视图：仅当该 team 正是当前查看的 team（否则只更新缓存）。
      if (state.trunkTeamId === key) {
        state.trunk = prepend(state.trunk);
      }
      return state;
    }
    case 'SessionHistory': {
      const e = (event as { SessionHistory: { team_id?: string | null; session_id: string; messages: TimelineMessage[]; total: number; truncated?: boolean; max_seq?: number; has_older?: boolean; older_unavailable?: boolean; core?: string | null } }).SessionHistory;
      if (e.core != null && state.activeRegion != null && e.core !== state.activeRegion) return state;
      const key = sessionScopedKey(evtCore(e), e.team_id ?? null, e.session_id);
      // baseSeq（合并水位线）：优先取服务端下发的 max_seq（派生时快照水位，
      // 避免「派生后~到达前」的新条目被误跳过）；缺失时回退按当前窗口计算。
      const fallbackBase = state.trunk.reduce((max, m) => (m.sessionId === e.session_id && (m.seq ?? 0) > max ? (m.seq ?? 0) : max), 0);
      state.sessionHistory[key] = {
        messages: toDisplayMessages(e.messages),
        total: e.total,
        truncated: !!e.truncated,
        baseSeq: e.max_seq ?? fallbackBase,
        // 展开状态（2026-11）：`has_older` 驱动分隔行上的「展开更早的」；
        // `older_unavailable` = 归档已被轮转清理，按钮改文案并禁用。
        hasOlder: !!e.has_older,
        olderUnavailable: !!e.older_unavailable,
      };
      // 常驻上限（2026-10 内存治理）：此前是最多 **64** 份快照、且按插入序
      // 淘汰（与"最近用过"无关）。实测每份 ≤1000 条、真实内容约 300 字节/条
      // → 逛得多时几十 MB 常驻，GC 压力随使用时长上升。
      //
      // 现在：上限 12 份；**本次写入的会话视为最近使用**（重新插入到末尾），
      // 淘汰最旧的**非本次**会话——不会把刚拉到的快照立刻删掉。
      pruneSessionHistory(state, key);
      return state;
    }
    case 'AgentNarration': {
      const e = (event as { AgentNarration: { session_id: string; branch_id: string; content: string; timestamp?: number; team_id?: string | null } }).AgentNarration;
      // 一步的「中间叙述」全量（同一步里「正文 + 工具调用」的那段正文）。
      //
      // 与 `AgentOutput` 同构，但**不改活动相位**：回合还在继续（最终回答还
      // 没到）。先按 entry 对账把流式行换成全量文本；无流式行（非流式路径）
      // 则整段插入。Core 侧把它落盘（`SessionEvent::Narration`）并进时间线
      // 投影，所以刷新后派生历史里仍有这一条——此前它只活在实时流式窗口，
      // 刷新后气泡消失、原先被它隔开的工作行连成大组并被折叠（2026-12 根治）。
      if (belongsToActiveTeam(state, e.team_id, evtCore(e))) {
        if (!settleStream(state, 'backend', e.session_id, e.branch_id ?? null, e.content, entry)) {
          const time = e.timestamp && e.timestamp > 0 ? e.timestamp : Math.floor(Date.now() / 1000);
          pushTo(state, 'backend', e.content, time, {
            sessionId: e.session_id,
            animate: true,
          });
        }
      }
      return state;
    }
    case 'AgentOutput': {
      const e = (event as { AgentOutput: { session_id: string; content: string; branch_id: string | null; team_id?: string | null } }).AgentOutput;
      // 正式回答仅当属于当前 team 时进主时间线（跨 agent 不串显）。
      // 回答丢失的历史问题由 AgentCompleted 的兜底拉取补齐（core 的
      // full 标志 + 条目级 seq 使兜底拉取不再重复/串显）。
      if (belongsToActiveTeam(state, e.team_id, evtCore(e))) {
        // 正式回答实时进主时间线（推理已按序穿插，无需再附加尾巴）。
        // 流式对账：全量替换流式行（branch_id 缺失=后端路径时取最新流式
        // 行）；无流式行（非流式路径）→ 既有整段 + 入场动画。
        if (!settleStream(state, 'backend', e.session_id, e.branch_id ?? null, e.content, entry)) {
          pushTo(state, 'backend', e.content, Math.floor(Date.now() / 1000), {
            sessionId: e.session_id,
            animate: true,
          });
        }
      }
      const act = state.activities[sessionScopedKey(evtCore(e), e.team_id, e.session_id)];
      if (act && act.phase !== 'completed' && act.phase !== 'failed') {
        act.phase = 'completed';
        act.detail = null;
      }
      return state;
    }
    case 'AgentCompleted': {
      const e = (event as { AgentCompleted: { session_id: string; core?: string | null } }).AgentCompleted;
      const core = evtCore(e);
      // "回复分支还在跑吗"由**持有任务的扩展**回答（壳没有任务字段）。
      if (!panelSessionBusy(core, e.session_id, 'reply')) {
        setPhase(state, sessionKey(core, e.session_id), 'completed', null);
      }
      // 回合收尾兜底（2026-10）：ToolResult 一旦丢失，工具行会永久 running
      // 一直读秒，只能刷新页面才好。turn 结束是"本轮不会再有工具结果"的
      // 确定信号——把该会话残留的 running 行收尾（见 settleRunningTools）。
      // 有并发分支/任务在跑时跳过：它们有各自的结束事件与独立会话。
      const stillBusy = panelSessionBusy(core, e.session_id);
      if (!stillBusy) settleRunningTools(state, e.session_id);
      // 兜底：turn 完成时若该会话仍无任何 backend（回答缺失），主动拉取
      // 时间线对齐——推理/工具已实时显示但回答丢失时保证补齐。
      //
      // 两个防误触发（2026-10 滚动 bug 修复）：
      // 1. 判定从「最后一条不是 backend」改为「连一条 backend/branch 都
      //    没有」——工具回合/系统行收尾时 AgentOutput 已在 trunk 里但不是
      //    最后一条，旧判定会**每轮对话结束都误触发**兜底；
      // 2. 兜底请求带 since_seq（缓存游标）——不带时 Core 回 full:true
      //    全量，前端 trunk 整体替换、消息 key 全部重建，DOM 回顶（用户
      //    看到的「对话框滑到最上面」）。带游标走增量路径：追加不重建。
      const trunk = state.trunk.filter((m) => m.sessionId === e.session_id || m.sessionId === undefined);
      const hasAnswer = trunk.some((m) => m.role === 'backend' || m.role === 'branch');
      if (!hasAnswer) {
        // ⚠️ 兜底请求必须带当前 team_id：team_id: null 会拉回主 agent 的
        // timeline 并污染当前视图（self-coding 下串显 alix 会话）。
        const sinceSeq =
          state.teamTimelines[teamKey(state.activeRegion, state.activeTeamId)]?.seq ?? 0;
        sendCommand({
          RequestTrunkTimeline: { team_id: state.activeTeamId, since_seq: sinceSeq },
        });
      }
      return state;
    }
    case 'SessionUpdated': {
      const e = (event as { SessionUpdated: { session: SessionInfo } }).SessionUpdated;
      upsertSessionInto(state, e.session);
      return state;
    }
    case 'ApiConfigUpdated': {
      // 供应商池**按 core 都收**：会话级 API 的解析要用会话所属那台的池，而
      // `state.api` 只装管理面（activeRegion）那一台。多上游下两台的池不同
      // （实测 core 有 3 个 profile、docker-bin 只有 1 个），只留一台会让
      // 另一台的 profile 名解析不到、静默回落成错台的 provider/model。
      const cfgCore = payloadCore(event) ?? '';
      const cfgEvent = (event as { ApiConfigUpdated: ApiConfig }).ApiConfigUpdated;
      state.apiPoolByCore = {
        ...state.apiPoolByCore,
        [cfgCore]: {
          active_api: cfgEvent.active_api,
          profiles: cfgEvent.profiles ?? [],
        },
      };
      if (!managementCoreCurrent(state, payloadCore(event))) return state;
      const e = (event as { ApiConfigUpdated: ApiConfig }).ApiConfigUpdated;
      state.api = {
        provider: e.provider,
        model: e.model,
        models: e.models ?? [],
        base_url: e.base_url,
        api_key_set: e.api_key_set,
        thinking: e.thinking,
        reasoning_effort: e.reasoning_effort,
        system_prompt: e.system_prompt,
        active_api: e.active_api,
        profiles: e.profiles,
      };
      return state;
    }
    // ── ChatGPT 订阅登录（2026-11）──────────────────────────────────
    case 'ChatGptLoginPending': {
      const e = (event as Extract<BackendEvent, { ChatGptLoginPending: unknown }>)
        .ChatGptLoginPending;
      if (!managementCoreCurrent(state, payloadCore(event))) return state;
      state.chatgptLogin.url = e.url;
      state.chatgptLogin.redirectUri = e.redirect_uri;
      state.chatgptLogin.pending = true;
      state.chatgptLogin.error = null;
      return state;
    }
    case 'ChatGptLoginResult': {
      const e = (event as Extract<BackendEvent, { ChatGptLoginResult: unknown }>)
        .ChatGptLoginResult;
      if (!managementCoreCurrent(state, payloadCore(event))) return state;
      state.chatgptLogin.pending = false;
      // URL 用完即弃：留着会让用户对着一份已经作废的授权链接点来点去
      // （state 已经换过，回调必然被判"不匹配"）。
      state.chatgptLogin.url = null;
      state.chatgptLogin.error = e.ok ? null : (e.error ?? '登录失败');
      if (e.ok) {
        state.chatgptLogin.status = {
          logged_in: true,
          email: e.email,
          // 成功时不知道精确到期时刻，交给随后的 RequestChatGptStatus 补。
          expires_at_ms: state.chatgptLogin.status?.expires_at_ms ?? 0,
          refreshable: true,
        };
        pushToast(state, e.email ? `ChatGPT 登录成功：${e.email}` : 'ChatGPT 登录成功', 'success');
      } else {
        pushToast(state, `ChatGPT 登录失败：${e.error ?? '未知原因'}`, 'error');
      }
      return state;
    }
    case 'ChatGptStatus': {
      const e = (event as Extract<BackendEvent, { ChatGptStatus: unknown }>).ChatGptStatus;
      if (!managementCoreCurrent(state, payloadCore(event))) return state;
      state.chatgptLogin.status = {
        logged_in: e.logged_in,
        email: e.email,
        expires_at_ms: e.expires_at_ms,
        refreshable: e.refreshable,
      };
      return state;
    }
    case 'SessionApiOverrides': {
      const e = (
        event as {
          SessionApiOverrides: {
            team_id?: string | null;
            overrides: { session_id: string; profile: string }[];
            core?: string | null;
          };
        }
      ).SessionApiOverrides;
      // 归属过滤：与其它 per-persona 事件同一条规矩（跨 agent 不串显）。
      // `team_id` 缺省 = 旧 Core 帧，放行。
      if (e.team_id != null && state.activeTeamId != null && e.team_id !== state.activeTeamId) {
        return state;
      }
      // **按来源 Core 分桶**（2026-12 多上游修复）。见
      // `AppState.sessionApiOverridesByCore` 的文档：这张表是"某台 Core 上的
      // 全部覆盖"，多台上游各发一份，扁平表 + 整体替换会让后到的那台把先到的
      // 整片抹掉（实测 docker-bin 的空表稳定晚 45ms，面板因此永远显示"没有
      // 任何会话级覆盖"，而 Core 仍在按覆盖路由）。
      //
      // key 用空串表示"单上游无信封"——与 `core` 缺省同义，行为与分桶之前等价。
      const core = payloadCore(event) ?? '';
      // **桶内整体替换**，不是合并：这是 Core 的路由状态快照，"某个会话不再
      // 出现"就是"它已经没有覆盖了"。合并会让已清除的条目永远留在前端。
      //
      // 与乐观更新的关系：用户点选后本地先改（见 SessionApiPicker），Core
      // 回推的这份快照是权威值——它到达时覆盖乐观值，正是我们要的收敛方向。
      //
      // **空 profile 的条目要保留**（2026-12）：那是"用户明确选择跟随 agent
      // 默认"（显式继承），与"从未设过"是两种状态。过滤掉它，界面上就分不清
      // "我点过跟随"和"这会话没设过"，也让"禁止迁移复活"这条 Core 契约在
      // 前端无迹可寻。真值镜像优先于"看起来干净"。
      const next: Record<string, string> = {};
      for (const item of e.overrides ?? []) {
        if (item.session_id) next[item.session_id] = item.profile ?? '';
      }
      state.sessionApiOverridesByCore = { ...state.sessionApiOverridesByCore, [core]: next };
      return state;
    }
    case 'ApiProfilesUpdated': {
      const poolCore = payloadCore(event) ?? '';
      const poolEvent = (
        event as { ApiProfilesUpdated: { active_api: string; profiles: ApiProfileInfo[] } }
      ).ApiProfilesUpdated;
      // 与 `ApiConfigUpdated` 同一条理由：池按 core 都收（会话解析要用）。
      state.apiPoolByCore = {
        ...state.apiPoolByCore,
        [poolCore]: {
          active_api: poolEvent.active_api,
          profiles: poolEvent.profiles ?? [],
        },
      };
      if (!managementCoreCurrent(state, payloadCore(event))) return state;
      if (state.api) {
        state.api.active_api = poolEvent.active_api;
        state.api.profiles = poolEvent.profiles;
      }
      return state;
    }
    case 'ApiChannels': {
      // 通道能力表（2026-12）：Core 的静态知识，不需要按 core/region 区分——
      // 它讲的是"这个版本的 Core 怎么读配置"，各节点同版本即同表。
      const e = (event as {
        ApiChannels: { categories: ApiChannelCategory[]; channels: ApiChannelInfo[] };
      }).ApiChannels;
      state.apiChannels = {
        categories: e.categories ?? [],
        channels: e.channels ?? [],
      };
      return state;
    }
    case 'CredentialRequested': {
      const e = (event as { CredentialRequested: { request: CredentialRequest } })
        .CredentialRequested;
      state.credentialRequest = e.request ?? null;
      state.credentialError = null;
      return state;
    }
    case 'CredentialResolved': {
      const e = (event as {
        CredentialResolved: { id: string; target: string; ok: boolean; error?: string | null };
      }).CredentialResolved;
      // 只有**当前这份**请求的结算才动弹层：并发的旧请求（用户已取消、Core
      // 又晚回一条）不该把新弹层顶掉。
      const mine = !!state.credentialRequest && state.credentialRequest.id === e.id;
      if (e.ok) {
        if (mine) state.credentialRequest = null;
        state.credentialError = null;
        pushToast(state, e.target ? `凭证已保存：${e.target}` : '凭证操作已完成', 'success');
      } else {
        const message = e.error ?? '提交失败（原因未知）';
        // 失败**不收弹层**：让用户对着错误改，而不是重新走一遍五步指引。
        // 但只有在弹层确实是这一份请求时才留——旧请求的失败不该阻止用户关掉
        // 当前这一份。
        if (mine) {
          state.credentialError = message;
        } else {
          pushToast(state, message, 'error');
        }
      }
      return state;
    }
    case 'CredentialList': {
      const e = (event as { CredentialList: { items: CredentialSummary[] } }).CredentialList;
      state.credentials = e.items ?? [];
      return state;
    }
    case 'BrowseDirectories': {
      const e = (event as {
        BrowseDirectories: {
          path?: string | null;
          roots?: import('./protocol').BrowseRoot[];
          entries?: import('./protocol').WorkspaceFileEntry[];
          error?: string | null;
        };
      }).BrowseDirectories;
      // 键与 DirectoryPicker 的请求键一致：请求 path 为 None（根列表）时
      // 键为空串——同一 activeRegion 下 local 根（''）与 peer 根
      // （'node://peer'）天然不冲突。
      const key = scopedKey(state.activeRegion, e.path ?? '');
      state.browseDirectories[key] = {
        roots: e.roots ?? [],
        entries: e.entries ?? [],
        error: e.error ?? null,
      };
      // 上限（2026-10 内存治理）：目录选择器每次进目录/换位置都会留下一条
      // 结果（含整目录的 `entries`）。长时间浏览会累积成千上万条文件项且
      // 永不释放——只保留最近若干条（超出按插入序淘汰最旧）。
      const browseKeys = Object.keys(state.browseDirectories);
      for (let i = 0; i < browseKeys.length - BROWSE_CACHE_LIMIT; i++) {
        delete state.browseDirectories[browseKeys[i]!];
      }
      return state;
    }
    case 'RemoteApiProfiles': {
      const e = (event as {
        RemoteApiProfiles: {
          peer: string;
          active?: Record<string, unknown> | null;
          profiles?: import('./protocol').RemoteApiProfileEntry[];
          error?: string | null;
        };
      }).RemoteApiProfiles;
      state.remoteApiProfiles[e.peer] = {
        active: e.active ?? null,
        profiles: e.profiles ?? [],
        error: e.error ?? null,
      };
      return state;
    }
    case 'ApiModels': {
      const e = (event as { ApiModels: { name: string; models?: string[]; error?: string } })
        .ApiModels;
      if (!managementCoreCurrent(state, payloadCore(event))) return state;
      if (e.error) {
        // 失败：只记原因，**不动池里的清单**——Core 侧同样没写盘，一次网络
        // 抖动不该把用户手填过的模型清空。
        state.apiModelRefreshes[e.name] = {
          models: [],
          error: e.error,
          at: Date.now(),
        };
      } else {
        // 成功：清掉失败记录（清单本身已随 `ApiProfilesUpdated` 进池）。
        delete state.apiModelRefreshes[e.name];
      }
      return state;
    }
    case 'ApiTestResult': {
      const e = (event as { ApiTestResult: { name: string; ok: boolean; message: string; latency_ms: number } }).ApiTestResult;
      state.apiTests[e.name] = {
        ok: e.ok,
        message: e.message,
        latencyMs: e.latency_ms,
      };
      return state;
    }
    case 'ApiBalanceResult': {
      const e = (
        event as {
          ApiBalanceResult: {
            name: string;
            ok: boolean;
            available: boolean;
            total: string;
            currency: string;
            message: string;
            granted: string;
            topped_up: string;
            quota?: ApiQuota | null;
          };
        }
      ).ApiBalanceResult;
      state.apiBalances[e.name] = {
        ok: e.ok,
        available: e.available,
        total: e.total,
        currency: e.currency,
        message: e.message,
        granted: e.granted,
        topped_up: e.topped_up,
        quota: e.quota ?? null,
      };
      return state;
    }
    case 'ApiMetrics': {
      const e = (event as { ApiMetrics: { entries: ApiMetricsEntry[] } }).ApiMetrics;
      // 逐目标覆盖（"" = 顶层默认；请求单目标时只更新该目标，其余保留）。
      for (const entry of e.entries ?? []) {
        state.apiMetrics[entry.name] = entry;
      }
      return state;
    }
    case 'SkillsList': {
      if (!managementCoreCurrent(state, payloadCore(event))) return state;
      const e = (event as { SkillsList: { skills: SkillInfo[] } }).SkillsList;
      state.skills = e.skills;
      return state;
    }
    case 'ToolsList': {
      const e = (event as { ToolsList: { tools: ToolInfo[] } }).ToolsList;
      const core = payloadCore(event) ?? '';
      // 按来源归档：多上游下面板要能"选哪台看哪台"（工具页的管理节点选择器）。
      // 只留兼容视图（`state.tools`）时那份会被最后到达的响应覆盖，切节点看到
      // 的仍是同一份——模块页 2026-10 修过同一个坑（见 `modulesByCore`）。
      state.toolsByCore[core] = e.tools;
      if (managementCoreCurrent(state, payloadCore(event))) state.tools = e.tools;
      return state;
    }
    case 'ModulesList': {
      const e = (event as { ModulesList: { modules: ModuleInfo[]; core?: string | null } }).ModulesList;
      const core = payloadCore(event) ?? e.core ?? '';
      const modules = (e.modules ?? []).map((p) => ({ ...p, builtin: p.builtin ?? true, core }));
      state.modulesByCore[core] = modules;
      if (managementCoreCurrent(state, core || null)) state.modules = modules;
      return state;
    }
    case 'ModuleEvent': {
      const e = (
        event as {
          ModuleEvent: {
            module?: string;
            name: string;
            payload?: unknown;
            at_ms?: number;
          };
        }
      ).ModuleEvent;
      const core = payloadCore(event) ?? '';
      const entry: ModuleEventEntry = {
        module: e.module ?? '',
        name: e.name,
        payload: e.payload,
        at_ms: e.at_ms,
        core,
      };
      // 滚动保留（新的在前）：只留最近 MODULE_EVENT_CAP 条。
      state.moduleEvents = [entry, ...state.moduleEvents].slice(0, MODULE_EVENT_CAP);
      return state;
    }
    case 'TeamsList': {
      const e = (event as { TeamsList: { teams: TeamInfo[] } }).TeamsList;
      // 多上游聚合：每份 TeamsList 只代表一个来源 core 的人格集合，按
      // (core, id) 合并——整体覆盖会让 A/B 两 core 的列表互相顶掉，选中态
      // 与路由随之错乱（把 A core 的 default 发给 B core →
      // 「智能体 default 不存在」）。单上游时 core 恒为 null，等价于整体替换。
      const incoming = e.teams;
      const incomingCores = new Set<unknown>();
      for (const t of incoming) incomingCores.add(t.core ?? null);
      const kept = state.teams.filter((t) => !incomingCores.has(t.core ?? null));
      const seen = new Set<string>();
      const merged: TeamInfo[] = [];
      for (const t of [...kept, ...incoming]) {
        const key = `${t.core ?? ''}\u0000${t.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        merged.push(t);
      }
      // 当前 active core 的条目排前：`teams[0]` 兜底默认时不会跳到别的 core。
      const activeRegion = state.activeRegion;
      if (activeRegion != null) {
        merged.sort((a, b) => {
          const ac = (a.core ?? null) === activeRegion ? 0 : 1;
          const bc = (b.core ?? null) === activeRegion ? 0 : 1;
          return ac - bc;
        });
      }
      state.teams = merged;
      return state;
    }
    case 'ShellSessionsList': {
      const e = (event as {
        ShellSessionsList: {
          sessions: import('./protocol').ShellSessionInfo[];
          core?: string | null;
        };
      }).ShellSessionsList;
      // 会话 id 是 per-core 的 `sh-{seq}`（每个 core 都从 sh-1 起）：按
      // core 合并，只替换本 core 的切片，避免清掉其他 core 的 shell。
      const cores = new Set<unknown>();
      for (const s of e.sessions) cores.add(s.core ?? null);
      if (cores.size === 0) cores.add(e.core ?? null);
      const kept = state.shellSessions.filter(
        (s) => !cores.has((s as { core?: string | null }).core ?? null),
      );
      state.shellSessions = [...kept, ...e.sessions];
      const live = new Set(e.sessions.map((s) => sessionKey(s.core, s.session_id)));
      for (const key of Object.keys(state.shellTerminals)) {
        const coreOf = key.includes('\u0000') ? key.slice(0, key.indexOf('\u0000')) : null;
        if (cores.has(coreOf) && !live.has(key)) delete state.shellTerminals[key];
      }
      return state;
    }
    case 'ShellSessionStarted': {
      const e = (event as { ShellSessionStarted: { session: import('./protocol').ShellSessionInfo } }).ShellSessionStarted;
      const core = e.session.core ?? null;
      const idx = state.shellSessions.findIndex(
        (s) => s.session_id === e.session.session_id && (s.core ?? null) === core,
      );
      if (idx >= 0) state.shellSessions[idx] = e.session;
      else state.shellSessions.push(e.session);
      state.shellTerminals[sessionKey(core, e.session.session_id)] ??= [];
      return state;
    }
    case 'ShellExecStarted': {
      const e = (event as { ShellExecStarted: { session_id: string; seq: number; command: string; core?: string | null } }).ShellExecStarted;
      const entries = (state.shellTerminals[sessionKey(evtCore(e), e.session_id)] ??= []);
      entries.push({ seq: e.seq, command: e.command, status: 'running', output: '' });
      // 条数上限（2026-10 内存治理）：一个常驻 shell 会跑成百上千条命令，
      // 每条都留着**完整输出**——终端视图只显示尾部，旧的既占内存又拖慢渲染
      // （`ShellPanel` 对每条 entry 都渲染一个 <pre>）。按 FIFO 只留最近 N 条。
      if (entries.length > SHELL_ENTRIES_LIMIT) {
        entries.splice(0, entries.length - SHELL_ENTRIES_LIMIT);
      }
      return state;
    }
    case 'ShellExecOutput': {
      const e = (event as { ShellExecOutput: { session_id: string; seq: number; chunk: string; core?: string | null } }).ShellExecOutput;
      const entries = state.shellTerminals[sessionKey(evtCore(e), e.session_id)];
      if (!entries) return state;
      const entry = entries.find((t) => t.seq === e.seq);
      if (entry) entry.output = appendBoundedOutput(entry.output, e.chunk);
      return state;
    }
    case 'ShellExecDone': {
      const e = (event as { ShellExecDone: { session_id: string; seq: number; success: boolean; elapsed_ms: number; core?: string | null } }).ShellExecDone;
      const entries = state.shellTerminals[sessionKey(evtCore(e), e.session_id)];
      const entry = entries?.find((t) => t.seq === e.seq);
      if (entry) {
        entry.status = entry.output.includes('timeout after') ? 'timeout' : e.success ? 'done' : 'failed';
        entry.elapsed_ms = e.elapsed_ms;
      }
      return state;
    }
    case 'ShellSessionClosed': {
      const e = (event as { ShellSessionClosed: { session_id: string; reason: string; core?: string | null } }).ShellSessionClosed;
      const core = evtCore(e);
      state.shellSessions = state.shellSessions.filter(
        (s) => !(s.session_id === e.session_id && (s.core ?? null) === core),
      );
      delete state.shellTerminals[sessionKey(core, e.session_id)];
      return state;
    }
    // ── 实例泛化（02a §6.2）：统一 op 结果配对与状态文档写入 ────────────
    // 二者都**不**经 managementCoreCurrent 过滤：op 可发往非活跃 core，
    // 且多 core 聚合靠 scopedKey 隔离（过滤会让非活跃 core 的文档永远进不来）。
    // 顺序：两臂互不依赖、各自幂等（结果与状态到达顺序无保证，03a §4.2）。
    case 'InstanceOpResult': {
      const e = (event as {
        InstanceOpResult: {
          instance: string;
          method: string;
          result?: unknown;
          error?: string | null;
          core?: string | null;
        };
      }).InstanceOpResult;
      // 键配对（无线协议无请求 id，02a §1-D1）：resolve 在途 Promise 并放行
      // 同键 FIFO 的下一个；无命中的迟到结果由服务层静默丢弃。
      settleInstanceOp(instanceOpKey(evtCore(e), e.instance, e.method), {
        result: e.result ?? null,
        error: e.error ?? null,
      });
      return state;
    }
    case 'InstanceState': {
      const e = (event as {
        InstanceState: { instance: string; state: unknown; core?: string | null };
      }).InstanceState;
      // 整文档替换，不做字段 merge（02a §3.1）。
      state.instanceUiByKey[scopedKey(evtCore(e), e.instance)] = e.state;
      return state;
    }
    case 'SessionMigrated': {
      const e = (event as {
        SessionMigrated: {
          session_id: string;
          target_peer: string;
          message: string;
          success: boolean;
        };
      }).SessionMigrated;
      // 迁移受理 + 终态两条事件都经此提示；成功/失败给不同语气。
      pushToast(state, e.message, e.success ? 'success' : 'error');
      return state;
    }
    case 'ModuleOpResult': {
      const e = (
        event as { ModuleOpResult: { id: string; op: string; ok: boolean; message: string } }
      ).ModuleOpResult;
      // 结构化回执：成功/失败分开渲染。此前两者都走 `Error`，面板只能靠
      // 文案猜——「已启用」与「启用失败」在 UI 上是同一种提示。
      pushToast(state, e.message, e.ok ? 'success' : 'error');
      return state;
    }
    case 'ModuleInstallProgress': {
      const e = (
        event as {
          ModuleInstallProgress: {
            source: string;
            stage: string;
            message: string;
            done: boolean;
            ok: boolean;
          };
        }
      ).ModuleInstallProgress;
      const prev = state.moduleInstall;
      const sameTask = !!prev && !prev.done && prev.source === e.source;
      state.moduleInstall = {
        source: e.source,
        stage: e.stage,
        message: e.message,
        done: e.done,
        ok: e.ok,
        startedAt: sameTask && prev ? prev.startedAt : Date.now(),
      };
      return state;
    }
    case 'Notice': {
      // 会话级**操作回执**（清理 / 归档 / 压缩 / 会话 API 切换）。与 `Error`
      // 分开的两条理由（2026-10 作用域普查）：
      // 1. 回执不代表回合失败——绝不能冻结流式行/收尾工具行；
      // 2. 回执带 `session_id`，只该在**发起它的那个窗口**展示。Core 把事件
      //    广播给所有连接，其他窗口弹出"已压缩 120 条"会被误读成"我的会话
      //    也被改了"（用户报告的原话）。`session_id` 为空的回执是人格级/
      //    全局操作，所有窗口都该看到。
      const e = (
        event as {
          Notice: {
            team_id?: string | null;
            session_id?: string | null;
            ok?: boolean;
            message: string;
          };
        }
      ).Notice;
      const scope = payloadCore(event);
      const mine = state.windowSessionId;
      if (e.session_id && mine && e.session_id !== mine) return state;
      // 多上游：A 节点上同名会话的回执不该出现在看 B 节点的窗口。
      if (e.session_id && scope && state.activeRegion && scope !== state.activeRegion) return state;
      pushToast(state, e.message, e.ok === false ? 'error' : 'success');
      return state;
    }
    case 'Error': {
      const e = (event as { Error: { session_id: string | null; message: string } }).Error;
      // 会话级操作回执已迁到 `Notice`（2026-10 作用域普查）：`Error{session_id}`
      // 现在只剩**真正的回合/会话错误**，一律按错误处理（冻结流式行、收尾
      // 工具行）。此前"按文案识别会话 API 回执"的补丁已删除。
      if (e.session_id) {
        freezeStreams(state, e.session_id);
        // 错误同样中断本轮：残留 running 工具行一并收尾（否则永久读秒）。
        settleRunningTools(state, e.session_id);
      }
      // 入库一份带 core 归属的副本（`AppState.recentErrors`）：toast 是给人
      // 看的、不带归属、会被自动消隐，而联邦组建向导要的是"我刚发的命令
      // 换回了什么原因"。不带这一步，向导只能猜（2026-11 实测：Core 明确回
      // 「联邦未监听（listen 为空）…」，界面显示的却是前端硬编码的猜测）。
      state.recentErrors.push({
        seq: ++recentErrorSeq,
        core: payloadCore(event),
        text: truncate(e.message, 512),
      });
      if (state.recentErrors.length > RECENT_ERRORS_LIMIT) {
        state.recentErrors.splice(0, state.recentErrors.length - RECENT_ERRORS_LIMIT);
      }
      pushToast(state, e.message, 'error');
      return state;
    }
    default:
      return state;
  }
}

function upsertInstance(state: AppState, entry: InstanceStatus) {
  const index = state.instances.findIndex((a) => a.name === entry.name);
  if (index >= 0) {
    state.instances[index] = { ...state.instances[index], ...entry };
  } else {
    state.instances.push(entry);
  }
}

function reduceMessage(
  state: AppState,
  e: {
    session_id: string;
    instance_name: string;
    platform: string;
    user_id: string;
    user_name: string;
    channel: string;
    group_name: string | null;
    content: string;
    images?: string[];
    files?: IncomingFile[];
    timestamp: number;
    received_at_ms: number;
    message_sequence: number;
    team_id?: string | null;
  },
) {
  // 其他 team 的实时消息不进当前主时间线（跨 agent 不串显）；
  // 其历史会在切换到对应 team 时由增量/全量同步补齐。
  if (!belongsToActiveTeam(state, e.team_id, evtCore(e))) return state;
  if (e.instance_name === 'timer') {
    pushTo(state, 'system', summarizeTimerEvent(e.content), e.timestamp, {
      sessionId: e.session_id,
    });
  } else if (e.instance_name === 'subagent' && parseSubagentEvent(e.content)) {
    // 子代理完成回报：就地把派发位置的"运行中"行改写为结果行（一份委派一行）；
    // 未命中（行已裁掉/刷新后无合成行）则追加，避免结果丢失。
    const subagent = parseSubagentEvent(e.content) as SubagentEventInfo;
    if (!finishSubagentRun(state, e.session_id, subagent)) {
      pushTo(state, 'subagent', subagent.task, e.timestamp, {
        sessionId: e.session_id,
        subagent,
        animate: true,
      });
    }
  } else {
    const content = displayContentOf(e.content);
    const source = {
      instance_name: e.instance_name,
      platform: e.platform,
      user_id: e.user_id,
      user_name: e.user_name,
      channel: e.channel,
      group_name: e.group_name,
    };
    const images = e.images && e.images.length ? e.images : undefined;
    const files = e.files && e.files.length ? e.files : undefined;
    // 乐观行认领（2026-11）：本端刚发出的消息已经在时间线里，**就地升级**
    // 而不是再 push 一条——否则用户会看到自己发的消息出现两次（一次是
    // 本地回显、一次是服务端回推）。保留 `key` 意味着 Vue 复用同一个 DOM
    // 节点，视觉上零跳变。
    const claimed = claimOptimisticUser(state, e.session_id, content);
    if (claimed) {
      claimed.content = content;
      claimed.time = e.timestamp;
      claimed.source = source;
      claimed.images = images;
      claimed.files = files;
      // 入场动画已经播过（乐观行插入时），不要重播。
      claimed.animate = undefined;
    } else {
      pushTo(state, 'user', content, e.timestamp, {
        sessionId: e.session_id,
        source,
        images,
        files,
      });
    }
  }
  return state;
}

/** 乐观取消：立即中断当前会话的活动动画/任务/工具运行态，
 * 不等后端确认（后端随后会发 AgentCompleted 对齐）。 */
export function cancelSessionWork(
  state: AppState,
  sessionId: string,
  core: string | null = null,
  teamId: string | null = state.activeTeamId,
) {
  // 0) 流式：取消即冻结——保留已显示的部分文本，不再等待终值。
  freezeStreams(state, sessionId);
  // 1) 活动 phase → completed：活动浮条/取消按钮立即消失
  //    活动态键是三元 (core, team, session_id)：同名跨 core/人格不误伤。
  const act = state.activities[sessionScopedKey(core, teamId, sessionId)];
  if (act && act.phase !== 'completed' && act.phase !== 'failed') {
    act.phase = 'completed';
    act.detail = null;
  }
  // 2) 运行中的任务（reply/后台/子代理）→ cancelled：由**持有它们的扩展**就地
  //    标记（壳没有任务字段，也不该知道任务长什么样）。
  panelCancelSessionWork(core, sessionId);
  // 3) 主时间线 running 工具卡 → failed + “已取消”
  for (const msg of state.trunk) {
    if (msg.sessionId === sessionId && msg.tool && msg.tool.status === 'running') {
      msg.tool.status = 'failed';
      msg.tool.output = '（已取消）';
    }
  }

}

/** 上游删除的会话清理（2026-10 🟡 修复）：该 core 名下的会话、
 * 活动、选中态一并移除——此前侧栏残留死会话且不会自行消失。 */
export function removeSessionsOfCore(state: AppState, core: string): void {
  // 该 core 下线/移除：人格列表、会话、活动、选中态一并清理——否则残留的
  // 人格条目会让路由继续把命令发往已消失的 core（「智能体 X 不存在」）。
  state.teams = state.teams.filter(t => (t.core ?? null) !== core);
  delete state.regions[core];
  if (state.activeRegion === core) state.activeRegion = null;
  const removed = state.sessions.filter(s => (s as { core?: string | null }).core === core);
  const removedIds = new Set(removed.map(s => s.id));
  state.sessions = state.sessions.filter(s => !removedIds.has(s.id));
  for (const id of removedIds) {
    delete state.activities[sessionKey(core, id)];
  }
  // 该 core 的任务（归模块）与 timeline 缓存（复合键前缀）一并清理，避免残留死条目。
  panelCoreRemoved(core);
  const prefix = `${core}\u0000`;
  for (const key of Object.keys(state.teamTimelines)) {
    if (key.startsWith(prefix)) delete state.teamTimelines[key];
  }
  if (state.trunkTeamId?.startsWith(prefix)) state.trunkTeamId = null;
  // 实例状态文档（02a §5.4-2）：该 core 前缀清理——删除路径不等轮询窗，
  // 立即生效（离线路径的清理钩子在 upstreams.ts，见 instanceOps）。
  for (const key of Object.keys(state.instanceUiByKey)) {
    if (key.startsWith(prefix)) delete state.instanceUiByKey[key];
  }
  // 联邦目录快照（P2）：随 core 一起清——留着会让拓扑继续引用已移除节点。
  delete state.federationDirectories[core];
  delete state.federationDirectoryAt[core];
}

/**
 * 是否为「工作区激活/取消」的成功提示（Core 侧 `workspace/commands.rs` 的
 * `BackendEvent::Error{session_id: None, message}`）。
 *
 * 用前缀匹配而非精确串：文案带工作区名/对话名（`已激活工作区会话：{id}（对话 {conv}）`）。
 */


export function pushToast(state: AppState, text: string, kind: Toast['kind']) {
  state.toasts.push({ id: Date.now() + Math.random(), text: truncate(text, 512), kind });
  if (state.toasts.length > 8) {
    state.toasts.splice(0, state.toasts.length - 8);
  }
}

export function dismissToast(state: AppState, id: number) {
  const index = state.toasts.findIndex((toast) => toast.id === id);
  if (index >= 0) state.toasts.splice(index, 1);
}
