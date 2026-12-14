//! 联邦网络（Core ↔ Core）：以 **Core** 为单位的组网管理。
//!
//! 2026-10 校正：联邦是 **Core 之间**的事（peer 链路、邀请串、授权都随
//! Core 配置走），管理面不应跟随"当前选中的 Agent / 运行区域"。本页为
//! 每个上游 Core 各展示一张卡片（节点身份 / 监听地址 / peer 列表 / 邀请
//! 串），并提供「跨 Core 配对」：选定两个 Core 后一键完成
//! 邀请（一侧生成）→ 接入（另一侧添加 peer 并主动连接）。
//!
//! 命令路由：联邦命令全部**显式定向**到目标 Core（`sendCommand(cmd, core)`：
//! 多上游由中继包 `{core, frame}` 定向；单上游无壳直发）。状态按来源 core
//! 归档在 `state.federations` / `state.federationInvites`（reducer 注入）。
//!
//! 手动配对流（等价于跨 Core 配对的两步）：A 点「生成邀请」→ 复制串给 B；
//! B「添加 peer」粘贴串 → 自动解析 url/token → 保存即连。

<script lang="ts">
/** 组建向导的超时/轮询参数（测试注入小值；生产默认）。 */
export const wizardTimeouts = {
  /** 等邀请串返回（含 Core 生成 + 事件回程）。 */
  inviteMs: 8000,
  /** 等链路建立（拨号 + 握手 + 状态广播）。 */
  linkMs: 20000,
  /** 状态轮询间隔。 */
  pollMs: 400,
};
</script>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import NeumorphismButton from '@echolab-auto/ui-frame/components/NeumorphismButton';
import NeumorphismCheckbox from '@echolab-auto/ui-frame/components/NeumorphismCheckbox';
import NeumorphismInput from '@echolab-auto/ui-frame/components/NeumorphismInput';
import NeumorphismSelect from '@echolab-auto/ui-frame/components/NeumorphismSelect';
import NeumorphismStatusDot from '@echolab-auto/ui-frame/components/NeumorphismStatusDot';
import NeumorphismTextarea from '@echolab-auto/ui-frame/components/NeumorphismTextarea';
import { state } from '../store';
import { sendCommand } from '../connection';
import { currentRegion, lastRecentErrorSeq } from '../state';
import { federatedPeerLabel } from '../federation-names';
import type { BackendCommand } from '../protocol';
import type { FederationPeerInfo, FederationStatus, RecentError } from '../state';

const props = defineProps<{
  activeSessionId?: string | null;
  activeTeamId?: string | null;
}>();

// ── Core 目标解析 ──
/** 多上游 = 命令必须显式定向；单上游走无壳直发（与中继语义一致）。 */
const multi = computed(() => state.upstreams.length > 1);

/** 发一条命令到指定 Core（单上游/空名 → 无壳直发）。 */
function sendTo(core: string, cmd: BackendCommand) {
  const target = multi.value && core ? core : undefined;
  if (target) sendCommand(cmd, target);
  else sendCommand(cmd);
}

/** Core 列表（来自 Panel 已配置的上游；尚未拉到清单时留一个占位卡片）。 */
const coreList = computed<Array<{ name: string; online: boolean }>>(() => {
  if (state.upstreams.length) {
    return state.upstreams.map((u) => ({ name: u.name, online: u.connectivity === 'online' }));
  }
  return [{ name: '', online: true }];
});

/** 某 Core 的联邦状态（按来源 core 归档；单上游回落唯一桶）。 */
function fedOf(core: string): FederationStatus | null {
  const exact = state.federations[core];
  if (exact) return exact;
  if (multi.value) return null;
  return Object.values(state.federations)[0] ?? null;
}

/** 某 Core 最近生成的邀请串。 */
function inviteOf(core: string): string {
  const exact = state.federationInvites[core];
  if (exact) return exact;
  if (multi.value) return '';
  const values = Object.values(state.federationInvites);
  return values.length === 1 ? values[0] : '';
}

/** 卡片数据（一次算好，避免模板里反复调用函数）。 */
const cards = computed(() =>
  coreList.value.map((c) => {
    const fed = fedOf(c.name);
    return {
      name: c.name,
      label: c.name || '（当前 Core）',
      online: c.online,
      fed,
      enabled: fed?.enabled ?? false,
      peers: fed?.peers ?? [],
      invite: inviteOf(c.name),
      onlinePeers: (fed?.peers ?? []).filter((p) => p.link === 'Online').length,
    };
  }),
);

function refreshCore(core: string) {
  sendTo(core, 'RequestFederationStatus');
}

function refreshAll() {
  if (state.upstreams.length) state.upstreams.forEach((u) => refreshCore(u.name));
  else refreshCore('');
}

onMounted(refreshAll);
// 上游清单是异步轮询来的：首次到达时补一次全量刷新。
watch(
  () => state.upstreams.length,
  (n, prev) => {
    if (n > 0 && n !== prev) refreshAll();
  },
);

// ── 邀请串 ──
function requestInvite(core: string) {
  sendTo(core, 'RequestFederationInvite');
}

const copiedCore = ref('');
async function copyInvite(core: string) {
  const text = inviteOf(core);
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    copiedCore.value = core;
    window.setTimeout(() => {
      if (copiedCore.value === core) copiedCore.value = '';
    }, 1500);
  } catch {
    /* 剪贴板不可用时用户自行选择复制 */
  }
}

// ── 联邦拓扑（组建向导的数据层）──
//
// 联邦没有中心实体：拓扑从各 Core 的 FederationStatus 推导——节点 =
// Panel 已接入的上游；边 = 某侧 peers 表里指向对方节点的条目。在线
// 链路回传 node_id（精确匹配）；离线条目按名字兜底（Panel 配置名 /
// node_name / node-<id 前 8>）。

interface TopoNode {
  name: string;
  online: boolean;
  fedLoaded: boolean;
  nodeId: string | null;
  nodeName: string | null;
  listen: string;
}

interface TopoEdge {
  a: string;
  b: string;
  online: boolean; // 任一侧链路在线
}

const topoNodes = computed<TopoNode[]>(() =>
  coreList.value
    .filter((c) => c.name)
    .map((c) => {
      const fed = fedOf(c.name);
      return {
        name: c.name,
        online: c.online,
        fedLoaded: !!fed,
        nodeId: fed?.node_id ?? null,
        nodeName: fed?.node_name ?? null,
        listen: fed?.listen ?? '',
      };
    }),
);

function nodeByName(name: string): TopoNode | undefined {
  return topoNodes.value.find((n) => n.name === name);
}

/** 占位提升命名规则的镜像（Core `pick_promoted_peer_name` 无 node_name
 * 分支）：`node-<剥前缀后前 8 位>`；旧 Core 曾产出双前缀 `node-node-…`，
 * 一并兜底匹配。 */
function fallbackPeerNames(nodeId: string): string[] {
  const stripped = nodeId.startsWith('node-') ? nodeId.slice(5) : nodeId;
  return [`node-${stripped.slice(0, 8)}`, `node-${nodeId.slice(0, 8)}`];
}

/** peer 条目是否指向目标节点（node_id 精确优先，名字兜底）。 */
function peerMatchesNode(p: FederationPeerInfo, node: TopoNode): boolean {
  if (p.node_id && node.nodeId) return p.node_id === node.nodeId;
  if (p.name === node.name) return true;
  if (node.nodeName && p.name === node.nodeName) return true;
  if (node.nodeId && fallbackPeerNames(node.nodeId).includes(p.name)) return true;
  return false;
}

/** a 侧 peers 表是否含指向 b 的条目（占位 `invite-*` 不参与——无法归属）。 */
function peerPointsTo(a: TopoNode, b: TopoNode): boolean {
  const fed = fedOf(a.name);
  if (!fed) return false;
  return fed.peers.some((p) => !p.name.startsWith('invite-') && peerMatchesNode(p, b));
}

/** a↔b 是否有在线链路（任一侧在线即在线）。 */
function edgeOnline(a: TopoNode, b: TopoNode): boolean {
  const hit = (from: TopoNode, to: TopoNode) =>
    (fedOf(from.name)?.peers ?? []).some(
      (p) => !p.name.startsWith('invite-') && p.link === 'Online' && peerMatchesNode(p, to),
    );
  return hit(a, b) || hit(b, a);
}

/** 已配置的互联边（全互联补全的输入）。 */
const topoEdges = computed<TopoEdge[]>(() => {
  const nodes = topoNodes.value;
  const edges: TopoEdge[] = [];
  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      const a = nodes[i];
      const b = nodes[j];
      if (!a.fedLoaded && !b.fedLoaded) continue;
      if (peerPointsTo(a, b) || peerPointsTo(b, a)) {
        edges.push({ a: a.name, b: b.name, online: edgeOnline(a, b) });
      }
    }
  }
  return edges;
});

const hasFederation = computed(() => topoEdges.value.length > 0);

const topoSummary = computed(() => {
  const loaded = topoNodes.value.filter((n) => n.fedLoaded);
  const total = (loaded.length * (loaded.length - 1)) / 2;
  const online = topoEdges.value.filter((e) => e.online).length;
  return `${loaded.length} 个节点 · ${topoEdges.value.length}/${total} 条链路已配置 · ${online} 条在线`;
});

// ── 组建向导（创建联邦 / 添加节点）──
//
// 目标：所选节点两两直连（全互联）。已配置的对跳过，缺失的对逐对执行
// 「一侧生成邀请 → 另一侧登记接入」；默认方向失败自动换向重试一次
// （NAT / 多网卡场景首次方向不通常见）。链路建立后 Core 侧握手互告
// 地址、双向自动重连——方向只影响首次建链。

interface PairTask {
  a: string;
  b: string;
  status: 'pending' | 'running' | 'ok' | 'failed';
  detail: string;
}

const wizardOpen = ref(false);
const wizardStep = ref<'select' | 'run'>('select');
const wizardSel = ref<Record<string, boolean>>({});
const wizardTasks = ref<PairTask[]>([]);
const wizardRunning = ref(false);

function openWizard() {
  const sel: Record<string, boolean> = {};
  for (const c of coreList.value) if (c.name) sel[c.name] = c.online;
  wizardSel.value = sel;
  wizardTasks.value = [];
  wizardStep.value = 'select';
  wizardOpen.value = true;
}

function closeWizard() {
  wizardOpen.value = false;
  wizardTasks.value = [];
  refreshAll();
}

function toggleWizardSel(name: string, checked: boolean) {
  wizardSel.value = { ...wizardSel.value, [name]: checked };
}

/** 所选节点计划：待建立对（全互联补全）+ 已互联对数。 */
const wizardPlan = computed(() => {
  const picked = topoNodes.value.filter((n) => wizardSel.value[n.name] && n.online);
  const pairs: Array<[string, string]> = [];
  let existing = 0;
  for (let i = 0; i < picked.length; i++) {
    for (let j = i + 1; j < picked.length; j++) {
      if (peerPointsTo(picked[i], picked[j]) || peerPointsTo(picked[j], picked[i])) {
        existing += 1;
      } else {
        pairs.push([picked[i].name, picked[j].name]);
      }
    }
  }
  return { count: picked.length, pairs, existing };
});

const wizardOkCount = computed(() => wizardTasks.value.filter((t) => t.status === 'ok').length);
const wizardFailCount = computed(
  () => wizardTasks.value.filter((t) => t.status === 'failed').length,
);

async function runWizard() {
  wizardTasks.value = wizardPlan.value.pairs.map(([a, b]) => ({
    a,
    b,
    status: 'pending' as const,
    detail: '',
  }));
  wizardStep.value = 'run';
  if (!wizardTasks.value.length) return;
  wizardRunning.value = true;
  try {
    for (const task of wizardTasks.value) {
      if (!wizardOpen.value) break;
      await executeTask(task);
    }
  } finally {
    wizardRunning.value = false;
  }
  refreshAll();
}

/** 用户手动重试失败项（保留成功项）。 */
async function retryFailed() {
  const failed = wizardTasks.value.filter((t) => t.status === 'failed');
  if (!failed.length) return;
  wizardRunning.value = true;
  try {
    for (const task of failed) {
      await executeTask(task);
    }
  } finally {
    wizardRunning.value = false;
  }
  refreshAll();
}

/** 执行单个配对任务（默认方向 + 换向重试一次）。 */
async function executeTask(task: PairTask) {
  task.status = 'running';
  task.detail = `「${task.a}」邀请，「${task.b}」接入…`;
  let result = await attemptPair(task.a, task.b, false);
  if (!result.ok && wizardOpen.value) {
    task.detail = `换向重试：「${task.b}」邀请，「${task.a}」接入…`;
    result = await attemptPair(task.b, task.a, true);
    if (result.ok) {
      task.status = 'ok';
      task.detail = '已建立（换向重试成功）';
      return;
    }
  }
  if (result.ok) {
    task.status = 'ok';
    task.detail = '已建立';
  } else {
    task.status = 'failed';
    task.detail = result.reason;
  }
}

/** 尝试一次配对：inviter 生成邀请 → joiner 登记接入 → 等链路。失败清理。 */
async function attemptPair(
  inviter: string,
  joiner: string,
  reversed: boolean,
): Promise<{ ok: boolean; reason: string }> {
  const inviterNode = nodeByName(inviter);
  const joinerNode = nodeByName(joiner);
  if (!inviterNode || !joinerNode) return { ok: false, reason: '节点信息缺失（刷新后重试）' };
  if (!inviterNode.online || !joinerNode.online) {
    return { ok: false, reason: '节点离线（命令无法送达）' };
  }
  // 1. 邀请方生成邀请串（等待**新的**邀请事件回程；同时收该 Core 的错误回执）。
  const before = inviteOf(inviter);
  requestInvite(inviter);
  const { invite, error: inviteError } = await waitForInvite(
    inviter,
    before,
    wizardTimeouts.inviteMs,
  );
  if (!invite) {
    // 有 Core 的真实原因就如实转述（不再用前端猜测替换诊断结论）。
    if (inviteError) {
      return { ok: false, reason: `「${inviter}」邀请失败：${inviteError}` };
    }
    return {
      ok: false,
      reason: `「${inviter}」在 ${formatWait(wizardTimeouts.inviteMs)} 内未返回邀请串（未收到错误回执；检查该 Core 是否加载联邦模块、日志是否报错）`,
    };
  }
  const parsed = parseInvite(invite);
  if (!parsed) return { ok: false, reason: '邀请串解析失败（须为 echofed://host:port#token）' };
  // 2. 接入方登记 peer（满权限默认，与 Core 侧占位提升语义一致，可事后收紧）。
  const peerName = inviterNode.nodeName || parsed.name || inviter;
  sendTo(joiner, {
    SaveFederationPeer: {
      peer: {
        name: peerName,
        url: parsed.url,
        token: parsed.token,
        token_set: false,
        allow_tools: ['*'],
        allow_subagent: true,
        require_confirm: [],
        allow_queries: ['*'],
        // 运行期统计（Core 侧维护，新建 peer 从 0 起）
        consecutive_failures: 0,
        active_turns: 0,
        link: 'Offline',
      },
    },
  });
  // 3. 等链路（轮询状态；周期性主动刷新兜底）。
  const ok = await waitForPairLink(inviterNode, joinerNode, wizardTimeouts.linkMs);
  if (ok) return { ok: true, reason: '' };
  // 4. 失败清理：移除接入方刚登记的离线条目（防残留；换向重试也依赖干净状态）。
  sendTo(joiner, { DeleteFederationPeer: { name: peerName } });
  return {
    ok: false,
    reason: reversed
      ? '双向均未在限时内建立链路（检查双方防火墙 / advertise 可达地址）'
      : '链路未建立',
  };
}

/** 等待两节点间链路在线（轮询最新状态；超时 false）。 */
function waitForPairLink(a: TopoNode, b: TopoNode, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const start = Date.now();
    let lastRefresh = 0;
    const tick = () => {
      const curA = nodeByName(a.name) ?? a;
      const curB = nodeByName(b.name) ?? b;
      if (edgeOnline(curA, curB)) return resolve(true);
      const now = Date.now();
      if (now - lastRefresh > 3000) {
        lastRefresh = now;
        // 主动刷新兜底（链路广播之外的保险）。
        sendTo(curA.name, 'RequestFederationStatus');
        sendTo(curB.name, 'RequestFederationStatus');
      }
      if (now - start >= ms) return resolve(false);
      window.setTimeout(tick, wizardTimeouts.pollMs);
    };
    tick();
  });
}

/** 等待时长的可读形式：≥1s 用秒（8s），不足用毫秒（250ms）。 */
function formatWait(ms: number): string {
  return ms >= 1000 ? `${Math.round(ms / 1000)}s` : `${Math.round(ms)}ms`;
}

/**
 * 等待某 Core 返回**新的**邀请串；同时盯 `Error` 事件（2026-11）。
 *
 * ## 为什么必须同时盯错误
 *
 * 此前这里只看"邀请串事件有没有到达"，超时就回一句**硬编码猜测**：
 * `「X」未返回邀请串（联邦未监听 / 无对端可达地址）`。那句话是前端编的，
 * 与 Core 的实际失败原因常常不符——实测 docker-bin 那条链路上，3133 未监听
 * **是正常状态**（缺省合并：联邦并入管理端口 3132），对端 `online=true`、
 * 认证 `ok`，真正的原因 Core 已经用 `Error` 事件回过（进 toast 后 8 秒消失）。
 * 界面于是把一个错误猜测当成诊断结论，把人引向完全错误的方向。
 *
 * 现在：窗口内同 core 的 `Error` 优先作为原因；确实没有任何错误回执时，才用
 * 一句**中性**的"超时"描述（不断言原因）。
 *
 * ## core 归属匹配
 *
 * 单上游时 `store.dispatch` 拿不到上游名（无信封），`recentErrors[].core`
 * 为 `null`——这与 `sendTo` 的加壳判据（`upstreams.length > 1`）是同一条件，
 * 两处必须一致，否则单上游部署永远匹配不到错误。
 */
function waitForInvite(
  core: string,
  before: string,
  ms: number,
): Promise<{ invite: string | null; error: string | null }> {
  const multi = state.upstreams.length > 1;
  const belongsHere = (entry: RecentError) => entry.core === core || (!multi && entry.core == null);
  // 基线序号：只认"我发出命令之后"入库的错误。用序号而不是时间戳——同毫秒
  // 内先后发出的两条命令会撞时间戳，序号单调且不受上限淘汰影响。
  const baseline = lastRecentErrorSeq(state);
  return new Promise((resolve) => {
    const start = Date.now();
    const tick = () => {
      const cur = inviteOf(core);
      if (cur && cur !== before) return resolve({ invite: cur, error: null });
      const failure = state.recentErrors.find(
        (entry) => entry.seq > baseline && belongsHere(entry),
      );
      if (failure) return resolve({ invite: null, error: failure.text });
      if (Date.now() - start >= ms) return resolve({ invite: null, error: null });
      window.setTimeout(tick, 120);
    };
    tick();
  });
}

// ── 添加/编辑表单（作用于指定 Core）──
const showAdd = ref(false);
const formCore = ref('');
const editName = ref('');
const formName = ref('');
const formUrl = ref('');
const formToken = ref('');
const formAllowAll = ref(true);
/** 自定义工具列表（formAllowAll=false 时生效；换行或逗号分隔）。 */
const formToolsCustom = ref('');
/** 允许的只读查询种类（2026-10）：全选 = ["*"]。 */
const QUERY_KINDS: Array<{ key: string; label: string }> = [
  { key: 'session_snapshot', label: '会话快照（trunk 历史）' },
  { key: 'workspace_files', label: '工作区文件列举' },
  { key: 'workspace_git_status', label: '工作区 git 状态' },
  { key: 'browse_directories', label: '目录浏览（选择器）' },
];
const formQueries = ref<string[]>(QUERY_KINDS.map((k) => k.key));
const formAllowSubagent = ref(true);
/** 需人工确认的调用（命中即拒；空 = 无需确认）。 */
const formRequireConfirm = ref('');
const inviteInput = ref('');
const inviteError = ref('');

/** 查询授权勾选（库 Checkbox 为布尔模型；数组语义在本层维护）。 */
function toggleQuery(key: string, checked: boolean) {
  if (checked) {
    if (!formQueries.value.includes(key)) formQueries.value = [...formQueries.value, key];
  } else {
    formQueries.value = formQueries.value.filter((k) => k !== key);
  }
}

/** 解析自定义列表（换行/逗号分隔，去空、去重）。 */
function parseList(raw: string): string[] {
  return Array.from(
    new Set(
      raw
        .split(/[\n,]/)
        .map((item) => item.trim())
        .filter((item) => item.length > 0),
    ),
  );
}

function openAdd(core: string) {
  formCore.value = core;
  editName.value = '';
  formName.value = '';
  formUrl.value = '';
  formToken.value = '';
  // 默认满权限（2026-10）：邀请串即凭证，配对后按互信对待；可在此收紧。
  formAllowAll.value = true;
  formToolsCustom.value = '';
  formQueries.value = QUERY_KINDS.map((k) => k.key);
  formAllowSubagent.value = true;
  formRequireConfirm.value = '';
  inviteInput.value = '';
  inviteError.value = '';
  showAdd.value = true;
}

function openEdit(core: string, peer: FederationPeerInfo) {
  formCore.value = core;
  editName.value = peer.name;
  formName.value = peer.name;
  formUrl.value = peer.url;
  formToken.value = ''; // 留空 = 保留旧 token
  // 回填现有授权（编辑必须有原值，否则保存即静默重置为默认）。
  const tools = peer.allow_tools ?? [];
  formAllowAll.value = tools.includes('*');
  formToolsCustom.value = formAllowAll.value ? '' : tools.join('\n');
  const queries = peer.allow_queries ?? [];
  formQueries.value = queries.includes('*')
    ? QUERY_KINDS.map((k) => k.key)
    : queries.filter((q) => QUERY_KINDS.some((k) => k.key === q));
  formAllowSubagent.value = peer.allow_subagent ?? true;
  formRequireConfirm.value = (peer.require_confirm ?? []).join('\n');
  inviteInput.value = '';
  inviteError.value = '';
  showAdd.value = true;
}

function savePeer() {
  const name = formName.value.trim();
  if (!name) {
    inviteError.value = 'peer 名称不能为空';
    return;
  }
  const queries = formQueries.value;
  sendTo(formCore.value, {
    SaveFederationPeer: {
      peer: {
        name,
        url: formUrl.value.trim(),
        token: formToken.value.trim(),
        token_set: false,
        allow_tools: formAllowAll.value ? ['*'] : parseList(formToolsCustom.value),
        allow_subagent: formAllowSubagent.value,
        require_confirm: parseList(formRequireConfirm.value),
        // 全选（覆盖全部四种）→ 等价 "*"（对端可新增查询种类时自动覆盖）。
        allow_queries: queries.length === QUERY_KINDS.length ? ['*'] : queries,
        // 运行期统计（Core 侧维护，新建 peer 从 0 起）
        consecutive_failures: 0,
        active_turns: 0,
        link: 'Offline',
      },
    },
  });
  showAdd.value = false;
}

function deletePeer(core: string, name: string) {
  sendTo(core, { DeleteFederationPeer: { name } });
}

// ── 连出诊断（2026-10 地址漂移事故）：连续拨号失败/最后错误/最后在线 ──
// 此前拨号失败只有 Core debug 日志，对端外部地址变化（NAT 映射更换）后
// 两边对死地址空转、界面无任何提示——这里把"持续连不上"显性化。

function fmtUnix(sec?: number | null): string {
  if (!sec) return '';
  try {
    return new Date(sec * 1000).toLocaleString(undefined, { hour12: false });
  } catch {
    return '';
  }
}

/** 离线诊断行（连续失败/最后错误 + 最后在线）；无信息时返回空串。 */
function peerDiagLine(p: FederationPeerInfo): string {
  const parts: string[] = [];
  if (p.link !== 'Online') {
    const fails = p.consecutive_failures ?? 0;
    if (fails > 0) {
      parts.push(`连续拨号失败 ${fails} 次`);
      if (p.last_error) parts.push(`最近错误：${String(p.last_error).slice(0, 120)}`);
    }
  }
  if (p.last_online_at) parts.push(`最后在线 ${fmtUnix(p.last_online_at)}`);
  return parts.join(' · ');
}

/** 地址漂移：离线且对端最近宣告的地址与配置不同 → 返回宣告地址。 */
function driftAddress(p: FederationPeerInfo): string {
  if (p.link === 'Online') return '';
  const adv = (p.last_advertise ?? '').trim();
  if (!adv || adv === (p.url ?? '').trim()) return '';
  return adv;
}

/** 一键改用对端宣告地址（保存 peer；token 空 = Core 保留旧值，权限原样）。 */
function applyAdvertisedUrl(core: string, p: FederationPeerInfo) {
  const url = driftAddress(p);
  if (!url) return;
  sendTo(core, {
    SaveFederationPeer: {
      peer: {
        name: p.name,
        url,
        token: '',
        token_set: false,
        allow_tools: p.allow_tools ?? [],
        allow_subagent: p.allow_subagent,
        require_confirm: p.require_confirm ?? [],
        allow_queries: p.allow_queries ?? [],
        // 运行期统计（Core 侧维护，新建 peer 从 0 起）
        consecutive_failures: 0,
        active_turns: 0,
        link: 'Offline',
      },
    },
  });
}

// ── 行内放行（2026-11）：查询白名单的就地开关 ──
//
// 为什么不用编辑表单：目录选择器看不到对端目录时，第一件事就是"给对方开
// browse_directories"，而走表单是"打开表单 → 找到四项复选框 → 勾 → 保存"
// 四步。放行是高频小操作，不该和"改地址/换密钥"这种低频大操作挤一个入口。
//
// 语义与表单**完全一致**（用户指定）：四项全选塌缩为 `["*"]`。注意 `["*"]`
// 除放行全部查询外还豁免执行端文件系统沙箱（ExecutorPolicy::is_full_access），
// 等于让对端读本机任意可读路径——所以命中时在行内给一句显式说明。
/** 行内放行已发保存、尚未收到回执的 peer（`core|name`）。 */
const querySaving = ref<string[]>([]);

/** 行内放行标识：多上游下同名 peer 可能存在于不同 Core。 */
function grantKey(core: string, name: string): string {
  return `${core}|${name}`;
}

/** 该 peer 当前放行的查询种类（`*` = 四项全放行）。 */
function peerQueryKeys(p: FederationPeerInfo): string[] {
  const allowed = p.allow_queries ?? [];
  if (allowed.includes('*')) return QUERY_KINDS.map((k) => k.key);
  return allowed.filter((q) => QUERY_KINDS.some((k) => k.key === q));
}

/**
 * 行内勾选即保存。
 *
 * 两个必须显式处理的点：
 *
 * 1. **必须带上现有 `url`**：Core 侧 url 是原样写回（只有 token 有"空 = 保留
 *    旧值"的继承规则，见 `admin::resolve_token`），传空串会把主动连接地址
 *    抹成"仅接受连入"。
 * 2. **pending 期间不再发**：保存是整条 peer 的覆盖写，两次勾选各带自己的
 *    旧值会互相抹平（第二个请求看不到第一个未落地的结果）。
 */
function togglePeerQuery(core: string, p: FederationPeerInfo, key: string, checked: boolean) {
  const pending = grantKey(core, p.name);
  if (querySaving.value.includes(pending)) return;
  const current = peerQueryKeys(p);
  const next = checked
    ? Array.from(new Set([...current, key]))
    : current.filter((k) => k !== key);
  // 全选塌缩为 "*"（与编辑表单 savePeer 同一规则）。
  const allowQueries = next.length === QUERY_KINDS.length ? ['*'] : next;
  // 与现状等价就不发（重复点同一状态不该产生一次配置写回）。
  if (JSON.stringify(allowQueries) === JSON.stringify(p.allow_queries ?? [])) return;
  querySaving.value = [...querySaving.value, pending];
  sendTo(core, {
    SaveFederationPeer: {
      peer: {
        name: p.name,
        url: p.url ?? '',
        token: '',
        token_set: !!p.token_set,
        allow_tools: p.allow_tools ?? [],
        allow_subagent: !!p.allow_subagent,
        require_confirm: p.require_confirm ?? [],
        allow_queries: allowQueries,
        // 运行期统计（Core 侧维护）
        consecutive_failures: 0,
        active_turns: 0,
        link: 'Offline',
      },
    },
  });
  // 兜底放开：成功时由下一份 FederationStatus 清掉（见下方 watch），
  // 失败时只有 Error 事件（不带状态）——不超时放开会让勾选框永久禁用。
  window.setTimeout(() => {
    querySaving.value = querySaving.value.filter((k) => k !== pending);
  }, 4000);
}

/**
 * 保存回执 = 新的一份 FederationStatus：签名变化即放开 pending。
 *
 * 签名只取 peer 名与查询白名单（本功能唯一改动的字段），避免在线状态/负载
 * 抖动这类高频变化也触发重算。
 */
watch(
  () =>
    cards.value
      .map((c) => c.peers.map((p) => `${p.name}:${(p.allow_queries ?? []).join(',')}`).join(';'))
      .join('|'),
  () => {
    if (querySaving.value.length) querySaving.value = [];
  },
);
// ── 邀请串解析（与 echo-federation invite.rs 同规则：
//    echofed://host:port?name=<别名>#<token>）──
function parseInvite(raw: string): { url: string; token: string; name: string | null } | null {
  const text = raw.trim();
  if (!text.startsWith('echofed://')) return null;
  const hash = text.indexOf('#');
  if (hash < 0 || hash === text.length - 1) return null;
  const token = text.slice(hash + 1).trim();
  if (!token) return null;
  const before = text.slice('echofed://'.length, hash);
  const [hostPortRaw, query] = before.split('?');
  const hp = (hostPortRaw ?? '').replace(/\/+$/, '');
  if (!hp.includes(':')) return null;
  const nameParam = query?.split('&').find((kv) => kv.startsWith('name='));
  let name: string | null = null;
  if (nameParam) {
    try {
      name = decodeURIComponent(nameParam.slice(5));
    } catch {
      name = nameParam.slice(5);
    }
  }
  return { url: `ws://${hp}`, token, name };
}

/** 解析 echofed:// 邀请串填入表单。 */
function applyInvite() {
  inviteError.value = '';
  const parsed = parseInvite(inviteInput.value);
  if (!parsed) {
    inviteError.value = '不是合法的 echofed:// 邀请串（缺 host:port 或 #token）';
    return;
  }
  formUrl.value = parsed.url;
  formToken.value = parsed.token;
  if (!formName.value) {
    formName.value = parsed.name || parsed.url.replace(/^ws:\/\//, '').split(':')[0];
  }
}

// ── 会话迁移（会话级操作；作用于当前会话所属 Core 的在线 peer）──
const migratePeer = ref('');
/** 会话所属 Core（= 当前运行区域；迁移命令按会话路由）。 */
const sessionCore = computed(() => currentRegion(state) ?? '');
const sessionFed = computed(() => fedOf(sessionCore.value));
const onlinePeers = computed(() =>
  (sessionFed.value?.peers ?? []).filter((p: FederationPeerInfo) => p.link === 'Online'),
);
/** 迁移目标下拉（库 Select options；空值 = 自动选首个在线节点）。 */
const migrateOptions = computed(() => [
  { label: '（自动：首个在线节点）', value: '' },
  ...onlinePeers.value.map((p) => ({ label: federatedPeerLabel(p.name, p.node_id, p.node_name), value: p.name })),
]);
/** 迁移要求前端持有的当前会话（global 聚合视图无单一归属，不支持）。 */
const canMigrate = computed(
  () =>
    !!sessionFed.value?.enabled &&
    !!props.activeSessionId &&
    props.activeSessionId !== 'global' &&
    onlinePeers.value.length > 0,
);

function migrateSession() {
  const sessionId = props.activeSessionId;
  if (!sessionId || sessionId === 'global') return;
  const target = migratePeer.value || onlinePeers.value[0]?.name;
  if (!target) return;
  sendCommand({
    MigrateSession: {
      session_id: sessionId,
      team_id: props.activeTeamId ?? null,
      target_peer: target,
    },
  });
}
</script>

<template>
  <div class="fed-page">
    <div class="fed-header">
      <div>
        <div class="fed-title">联邦网络</div>
        <div class="fed-sub">
          Core ↔ Core 直连组网（需 ≥2 个已接入的 Core）：点「{{ hasFederation ? '添加节点' : '创建联邦' }}」选择节点，一键把所选节点两两互联（全互联）；下方每个 Core
          各一份状态、邀请串与权限明细，可手动微调。
        </div>
      </div>
      <div class="fed-actions">
        <NeumorphismButton
          :size="32"
          variant="primary"
          class="fed-create"
          @click="openWizard"
        >
          {{ hasFederation ? '添加节点' : '创建联邦' }}
        </NeumorphismButton>
        <NeumorphismButton
          :size="32"
          variant="glass"
          class="fed-refresh"
          @click="refreshAll"
        >
          刷新全部
        </NeumorphismButton>
      </div>
    </div>

    <!-- 组建向导（创建联邦 / 添加节点）：选定节点 → 全互联自动配对 -->
    <div v-if="wizardOpen" class="fed-wizard">
      <!-- 步骤 1：选择节点 -->
      <template v-if="wizardStep === 'select'">
        <div class="fed-wizard__title">加入联邦的节点（两两直连；已互联的对自动跳过）</div>
        <div class="fed-wizard__nodes">
          <label
            v-for="n in topoNodes"
            :key="n.name"
            class="fed-wizard__node"
            :class="{ 'fed-wizard__node--off': !n.online }"
          >
            <NeumorphismCheckbox
              :model-value="!!wizardSel[n.name]"
              :size="18"
              :disabled="!n.online"
              @update:model-value="(v: boolean) => toggleWizardSel(n.name, v)"
            />
            <span class="fed-dot">
              <NeumorphismStatusDot :status="n.online ? 'online' : 'offline'" :size="8" />
            </span>
            <span class="fed-wizard__name">{{ n.name }}</span>
            <span class="fed-sub fed-wizard__meta">
              {{ n.nodeId ? n.nodeId : n.fedLoaded ? '（无节点 id）' : '（联邦状态未加载）' }}
            </span>
          </label>
          <div v-if="!topoNodes.length" class="fed-empty">
            尚无已接入的 Core——先在「上游 Core」中添加（联邦是 Core 之间的网络）。
          </div>
        </div>
        <div v-if="wizardPlan.count >= 2" class="fed-sub">
          已选 {{ wizardPlan.count }} 个节点：已互联 {{ wizardPlan.existing }} 对，将新建
          <b>{{ wizardPlan.pairs.length }}</b> 对{{
            wizardPlan.pairs.length ? '' : '（无需配置）'
          }}。
        </div>
        <div v-else class="fed-sub fed-sub--warn">至少选择 2 个在线节点。</div>
        <div class="fed-wizard__actions">
          <NeumorphismButton
            :size="32"
            variant="glass"
            class="fed-wizard__cancel"
            @click="closeWizard"
          >
            取消
          </NeumorphismButton>
          <NeumorphismButton
            :size="32"
            variant="primary"
            class="fed-wizard__go"
            :disabled="wizardPlan.pairs.length === 0"
            @click="runWizard"
          >
            开始配置{{
              wizardPlan.pairs.length ? `（${wizardPlan.pairs.length} 对）` : ''
            }}
          </NeumorphismButton>
        </div>
      </template>

      <!-- 步骤 2：执行 -->
      <template v-else>
        <div class="fed-wizard__title">
          {{ wizardRunning ? '配置互联中…' : '配置完成' }}（{{ wizardOkCount }}/{{
            wizardTasks.length
          }}
          成功<template v-if="wizardFailCount"> · {{ wizardFailCount }} 失败</template>）
        </div>
        <div class="fed-wizard__tasks">
          <div v-for="t in wizardTasks" :key="`${t.a}|${t.b}`" class="fed-wizard__task">
            <span class="fed-dot">
              <NeumorphismStatusDot
                :status="
                  t.status === 'ok'
                    ? 'online'
                    : t.status === 'running'
                      ? 'busy'
                      : 'offline'
                "
                :size="8"
              />
            </span>
            <span class="fed-wizard__pair">{{ t.a }} ⇄ {{ t.b }}</span>
            <span class="fed-sub fed-wizard__detail">
              {{
                t.status === 'ok'
                  ? t.detail || '已建立'
                  : t.status === 'running'
                    ? t.detail
                    : t.status === 'failed'
                      ? t.detail
                      : '待执行'
              }}
            </span>
          </div>
          <div v-if="!wizardTasks.length" class="fed-empty">
            所选节点已全部互联，无需配置。
          </div>
        </div>
        <div class="fed-wizard__actions">
          <NeumorphismButton
            v-if="!wizardRunning && wizardFailCount"
            :size="32"
            variant="glass"
            class="fed-wizard__retry"
            @click="retryFailed"
          >
            重试失败项（{{ wizardFailCount }}）
          </NeumorphismButton>
          <NeumorphismButton
            :size="32"
            variant="primary"
            class="fed-wizard__done"
            :disabled="wizardRunning"
            @click="closeWizard"
          >
            {{ wizardRunning ? '配置中…' : '完成' }}
          </NeumorphismButton>
        </div>
      </template>
    </div>

    <!-- 拓扑视图（联邦组建后）：节点间链路一览 -->
    <div v-else class="fed-topo">
      <div class="fed-topo__head">
        <div class="fed-topo__title">互联拓扑</div>
        <div class="fed-sub">{{ topoSummary }}</div>
      </div>
      <div v-if="topoEdges.length" class="fed-topo__edges">
        <div v-for="e in topoEdges" :key="`${e.a}|${e.b}`" class="fed-topo__edge">
          <span class="fed-topo__node">{{ e.a }}</span>
          <span class="fed-topo__line">
            <span class="fed-topo__dash" :class="{ 'fed-topo__dash--on': e.online }" />
          </span>
          <span class="fed-dot">
            <NeumorphismStatusDot :status="e.online ? 'online' : 'offline'" :size="8" />
          </span>
          <span class="fed-topo__line">
            <span class="fed-topo__dash" :class="{ 'fed-topo__dash--on': e.online }" />
          </span>
          <span class="fed-topo__node">{{ e.b }}</span>
        </div>
      </div>
      <div v-else class="fed-sub fed-topo__empty">
        尚未建立任何互联——点「创建联邦」选择节点并一键配置全互联。
      </div>
    </div>

    <!-- 每个 Core 一张卡片 -->
    <div class="fed-cores">
      <div v-for="c in cards" :key="c.name || '(core)'" class="fed-core">
        <div class="fed-core__head">
          <span class="fed-dot">
            <NeumorphismStatusDot :status="c.online ? 'online' : 'offline'" :size="8" />
          </span>
          <div class="fed-core__id">
            <div class="fed-core__name">{{ c.label }}</div>
            <div v-if="c.fed" class="fed-sub">
              节点 {{ c.label }}
              <span v-if="c.fed.node_name && c.fed.node_name !== c.label"> · {{ c.fed.node_name }}</span>
              <span v-if="c.fed.node_id"> · {{ c.fed.node_id }}</span>
              <template v-if="c.fed.listen"> · 监听 {{ c.fed.listen }}</template>
              · {{ c.onlinePeers }}/{{ c.peers.length }} peer 在线
            </div>
            <div v-else class="fed-sub fed-sub--warn">
              联邦状态未加载（点「刷新」重试；Core 离线时不可用）
            </div>
          </div>
          <div class="fed-core__actions">
            <NeumorphismButton
              :size="32"
              variant="glass"
              class="fed-refresh-core"
              @click="refreshCore(c.name)"
            >
              刷新
            </NeumorphismButton>
            <NeumorphismButton
              :size="32"
              variant="glass"
              class="fed-gen-invite"
              @click="requestInvite(c.name)"
            >
              生成邀请
            </NeumorphismButton>
            <NeumorphismButton
              :size="32"
              variant="glass"
              class="fed-add-peer"
              @click="openAdd(c.name)"
            >
              添加 peer
            </NeumorphismButton>
          </div>
        </div>

        <!-- 邀请串输出 -->
        <div v-if="c.invite" class="fed-invite">
          <div class="fed-invite-label">
            邀请串（含共享密钥，按 SSH 密钥同等级保密；发给对端粘贴即可配对）
          </div>
          <div class="fed-invite-row">
            <code class="fed-invite-text">{{ c.invite }}</code>
            <NeumorphismButton
              :size="32"
              variant="glass"
              class="fed-copy-invite"
              @click="copyInvite(c.name)"
            >
              {{ copiedCore === c.name ? '已复制' : '复制' }}
            </NeumorphismButton>
          </div>
        </div>

        <!-- 添加/编辑表单（归属本卡片 Core） -->
        <div v-if="showAdd && formCore === c.name" class="fed-form">
          <div class="fed-form-title">
            {{ editName ? `编辑 peer「${editName}」` : `在「${c.label}」上添加 peer` }}
          </div>
          <div class="fed-form-invite">
            <NeumorphismInput
              v-model="inviteInput"
              class="fed-input"
              :size="36"
              placeholder="粘贴 echofed:// 邀请串自动填充（推荐）"
              @update:model-value="applyInvite"
            />
          </div>
          <div class="fed-form-grid">
            <label class="fed-field">
              <span>名称</span>
              <NeumorphismInput
                v-model="formName"
                class="fed-input"
                :size="36"
                :disabled="!!editName"
                placeholder="gpu-box"
              />
            </label>
            <label class="fed-field">
              <span>地址（留空 = 仅接受对方连入）</span>
              <NeumorphismInput
                v-model="formUrl"
                class="fed-input"
                :size="36"
                placeholder="ws://192.168.1.20:3133"
              />
            </label>
            <label class="fed-field">
              <span>共享密钥{{ editName ? '（留空 = 不变）' : '' }}</span>
              <NeumorphismInput
                v-model="formToken"
                class="fed-input"
                :size="36"
                placeholder="与对端一致"
              />
            </label>
            <div class="fed-field fed-field--check">
              <NeumorphismCheckbox
                v-model="formAllowAll"
                :size="18"
                label="允许对端调用本机全部工具（默认满权限；联邦互信 ≈ SSH 免密）"
              />
            </div>
            <label v-if="!formAllowAll" class="fed-field fed-field--wide">
              <span>允许的工具（换行/逗号分隔；如 bash、read_file）</span>
              <NeumorphismTextarea
                v-model="formToolsCustom"
                class="fed-input fed-textarea"
                :size="36"
                :rows="3"
                placeholder="bash&#10;read_file"
              />
            </label>
            <div class="fed-field fed-field--wide">
              <span>允许的只读查询（跨机工作区/git/浏览所需）</span>
              <div class="fed-checks">
                <div v-for="kind in QUERY_KINDS" :key="kind.key" class="fed-check">
                  <NeumorphismCheckbox
                    :model-value="formQueries.includes(kind.key)"
                    :size="18"
                    :label="kind.label"
                    @update:model-value="(v: boolean) => toggleQuery(kind.key, v)"
                  />
                </div>
              </div>
            </div>
            <div class="fed-field fed-field--check">
              <NeumorphismCheckbox
                v-model="formAllowSubagent"
                :size="18"
                label="接受对端的子代理委派（spawn_subagent node=本机）"
              />
            </div>
            <label class="fed-field fed-field--wide">
              <span>需确认的调用（可选；命中即拒，换行/逗号分隔）</span>
              <NeumorphismInput
                v-model="formRequireConfirm"
                class="fed-input"
                :size="36"
                placeholder="（空 = 无需确认）"
              />
            </label>
          </div>
          <div v-if="inviteError" class="fed-error">{{ inviteError }}</div>
          <div class="fed-form-actions">
            <NeumorphismButton
              :size="32"
              variant="glass"
              class="fed-form-cancel"
              @click="showAdd = false"
            >
              取消
            </NeumorphismButton>
            <NeumorphismButton
              :size="32"
              variant="primary"
              class="fed-form-save"
              @click="savePeer"
            >
              保存
            </NeumorphismButton>
          </div>
        </div>

        <!-- peers 列表 -->
        <div v-if="c.enabled" class="fed-list">
          <div v-if="!c.peers.length" class="fed-empty">
            该 Core 尚未配置 peer——点「生成邀请」把串发给对端，或「添加 peer」粘贴对端邀请串。
          </div>
          <div v-for="p in c.peers" :key="p.name" class="fed-peer">
            <span class="fed-dot" :title="p.link === 'Online' ? '在线' : '离线'">
              <NeumorphismStatusDot
                :status="p.link === 'Online' ? 'online' : 'offline'"
                :size="8"
              />
            </span>
            <div class="fed-peer-main">
              <div class="fed-peer-name" :title="`路由名 ${p.name}`">{{ federatedPeerLabel(p.name, p.node_id, p.node_name) }}</div>
              <div class="fed-peer-url">
                {{ p.url || '（仅接受连入）' }}
                <template v-if="p.node_id"> · 节点 {{ p.node_id }}</template>
              </div>
              <div
                v-if="peerDiagLine(p)"
                class="fed-peer-diag"
                :class="{ 'fed-peer-diag--warn': p.link !== 'Online' }"
              >
                {{ peerDiagLine(p) }}
              </div>
              <div v-if="driftAddress(p)" class="fed-peer-drift">
                对端最近宣告地址：<code>{{ driftAddress(p) }}</code>
                <button
                  class="fed-btn fed-peer-drift-apply"
                  title="把该 peer 的 url 更新为对端最近宣告的地址（token/权限保留）"
                  @click="applyAdvertisedUrl(c.name, p)"
                >
                  改用此地址
                </button>
              </div>
              <!-- 行内放行（2026-11）：勾选即保存，不必打开编辑表单 -->
              <div class="fed-peer-grant">
                <div class="fed-peer-grant__label">
                  允许对端查询：
                  <span
                    v-if="querySaving.includes(grantKey(c.name, p.name))"
                    class="fed-peer-grant__saving"
                  >保存中…</span>
                </div>
                <div class="fed-checks">
                  <div v-for="kind in QUERY_KINDS" :key="kind.key" class="fed-check">
                    <NeumorphismCheckbox
                      :model-value="peerQueryKeys(p).includes(kind.key)"
                      :size="16"
                      :disabled="querySaving.includes(grantKey(c.name, p.name))"
                      :label="kind.label"
                      @update:model-value="(v: boolean) => togglePeerQuery(c.name, p, kind.key, v)"
                    />
                  </div>
                </div>
                <div v-if="(p.allow_queries ?? []).includes('*')" class="fed-peer-grant__warn">
                  当前为「全部查询」——同时豁免对端的文件系统沙箱（对端可读本机任意可读路径）
                </div>
              </div>
            </div>
            <div class="fed-peer-meta">
              {{ p.token_set ? '已配置密钥' : '无密钥' }}
              <template v-if="(p.allow_tools ?? []).includes('*')"> · 全部工具</template>
              <template v-else-if="(p.allow_tools ?? []).length">
                · {{ p.allow_tools.length }} 工具
              </template>
              <template v-else> · 无工具授权</template>
              <template v-if="(p.allow_queries ?? []).includes('*')"> · 全部查询</template>
              <template v-else-if="(p.allow_queries ?? []).length">
                · {{ p.allow_queries.length }} 类查询
              </template>
              <template v-else> · 无查询授权</template>
              <template v-if="p.allow_subagent"> · 接受委派</template>
            </div>
            <div class="fed-peer-actions">
              <NeumorphismButton
                :size="24"
                variant="glass"
                class="fed-peer-edit"
                @click="openEdit(c.name, p)"
              >
                编辑
              </NeumorphismButton>
              <NeumorphismButton
                :size="24"
                variant="glass"
                class="fed-btn--danger fed-peer-del"
                @click="deletePeer(c.name, p.name)"
              >
                删除
              </NeumorphismButton>
            </div>
          </div>
        </div>
        <div v-else-if="c.fed" class="fed-empty">该 Core 未启用联邦（在其配置中开启 federation）。</div>
      </div>
    </div>

    <!-- 会话迁移（会话级操作；作用于当前会话所属 Core 的在线 peer） -->
    <div class="fed-migrate">
      <div class="fed-migrate__text">
        <div class="fed-migrate__title">迁移当前会话</div>
        <div class="fed-sub">
          会话：
          {{ props.activeSessionId && props.activeSessionId !== 'global' ? props.activeSessionId : '（全局视图无单一会话）' }}
          · 人格：{{ props.activeTeamId ?? '（未指定）' }} · 目标 Core 的在线
          peer：{{ onlinePeers.length }}
        </div>
      </div>
      <NeumorphismSelect
        v-model="migratePeer"
        class="fed-migrate__peer"
        :size="36"
        :options="migrateOptions"
        placeholder="（自动：首个在线节点）"
      />
      <NeumorphismButton
        :size="36"
        variant="primary"
        class="fed-migrate__go"
        :disabled="!canMigrate"
        @click="migrateSession"
      >
        迁移
      </NeumorphismButton>
    </div>
  </div>
</template>

<style scoped>
.fed-wizard {
  border: 1px solid var(--nm-border-color);
  border-radius: var(--panel-radius-lg);
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.fed-wizard__title {
  font-weight: 600;
}
.fed-wizard__nodes {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.fed-wizard__node {
  display: flex;
  align-items: center;
  gap: 8px;
  cursor: pointer;
}
.fed-wizard__node--off {
  opacity: 0.55;
  cursor: not-allowed;
}
.fed-wizard__name {
  font-weight: 500;
}
/* 提高特异性：模板里这两处同时带 `fed-sub`（`margin-top:2px`，且声明在后），
   同特异性下源序靠后的赢 —— 这两行"归零"从来没生效过，
   表现为 `align-items:center` 的行里轻微错基。 */
.fed-sub.fed-wizard__meta {
  margin-top: 0;
}
.fed-wizard__tasks {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.fed-wizard__task {
  display: flex;
  align-items: center;
  gap: 8px;
}
.fed-wizard__pair {
  font-weight: 500;
  min-width: 220px;
}
.fed-sub.fed-wizard__detail {
  flex: 1;
  margin-top: 0;
}
.fed-wizard__actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
.fed-topo {
  border: 1px solid var(--nm-border-color);
  border-radius: var(--panel-radius-lg);
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.fed-topo__head {
  display: flex;
  align-items: baseline;
  gap: 10px;
}
.fed-topo__title {
  font-weight: 600;
}
.fed-topo__edges {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.fed-topo__edge {
  display: flex;
  align-items: center;
  gap: 8px;
}
.fed-topo__node {
  font-weight: 500;
  min-width: 120px;
}
.fed-topo__line {
  flex: 1;
  display: flex;
  align-items: center;
}
.fed-topo__dash {
  flex: 1;
  height: 1px;
  background: var(--nm-border-color);
}
.fed-topo__dash--on {
  background: var(--panel-ok, #4caf50);
  height: 2px;
}
.fed-topo__empty {
  padding: 4px 0;
}
.fed-cores {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.fed-core {
  border: 1px solid var(--nm-border-color);
  border-radius: var(--panel-radius-lg);
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.fed-core__head {
  display: flex;
  align-items: flex-start;
  gap: 10px;
}
.fed-core__id {
  flex: 1;
  min-width: 0;
}
.fed-core__name {
  font-weight: 600;
}
.fed-core__actions {
  display: flex;
  gap: 8px;
  flex-shrink: 0;
}
.fed-checks {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 14px;
  font-size: 12px;
}
.fed-check {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  cursor: pointer;
}
.fed-page {
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 14px;
  font-size: 13px;
}
/* 上下间距一律交给 `.fed-page` 的 gap:14px。原先这里又写了 margin:10px 0 4px，
   与 gap 相加成 24 / 18px —— 既不对称，也不与全页任何档位对齐，且同页其它块
   完全由 gap 控制，这一块成了唯一例外。 */
.fed-migrate {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 0;
  padding: 10px 12px;
  border-radius: var(--panel-radius-lg);
  border: 1px solid var(--nm-border-color, rgba(255, 255, 255, 0.1));
}
.fed-migrate__text {
  flex: 1;
  min-width: 0;
}
.fed-migrate__title {
  font-size: 12px;
  font-weight: 600;
  color: var(--nm-text-primary);
}
.fed-migrate__peer {
  max-width: 180px;
}
.fed-header {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
}
/* 二级标题统一到 15px 字阶档。此前四页的"这一块是什么"标题是 15 / 15 / 16 / 16
   三种取值，同一个层级两种大小 —— 层级信号必须可复用。 */
.fed-title {
  font-size: var(--nm-font-lg);
  font-weight: 600;
}
/* 补行高：本文件此前 line-height 声明数为 0，多行说明全交给浏览器默认（≈1.2），
   与安全页 `.sec-sub`（1.6）、外观页 `.hint`（1.5）明显更挤。 */
.fed-sub {
  color: var(--nm-text-secondary);
  line-height: 1.55;
  margin-top: var(--panel-space-2);
}
.fed-sub--warn {
  color: var(--panel-warn);
}
.fed-actions {
  display: flex;
  gap: 8px;
  flex-shrink: 0;
}
/* `.fed-btn` 只描述**裸 `<button>`**（本页只有「改用此地址」一处）。
   挂在 NeumorphismButton 上的 14 处一律不参与，原因有两条：
   ① 它的 `padding` / `font-size` / `border-radius` 与库的 `.nm-button--sized`
      特异性相同（都 0,2,0），但在构建产物里更靠后（style.css 偏移 523898
      vs 199215）—— `:size` 算出的字号与内距被整体覆盖，20 处按钮只剩 min-height；
   ② 它的 1px 描边 + 库残留的 box-shadow，让「玻璃档按钮」变成双重轮廓，
      与 Upstreams（纯 variant="ghost"）并排就是两套按钮语言。
   配套改动：行内「编辑/删除」从 32 改 `:size="24"`，不再靠 `.fed-btn--small` 缩内距。 */
button.fed-btn:not(.nm-button) {
  display: inline-flex;
  align-items: center;
  min-height: 24px;
  padding: 0 var(--panel-space-8);
  border-radius: var(--panel-radius-sm);
  border: 1px solid var(--nm-border-color);
  background: transparent;
  color: inherit;
  cursor: pointer;
  font-family: inherit;
  font-size: 12px;
}
/* 本页没有裸的主按钮 —— 主按钮一律 NeumorphismButton variant="primary"。
   保留这条只为未来加裸按钮时不至于没有强调档。 */
button.fed-btn:not(.nm-button).fed-btn--primary {
  background: var(--panel-accent);
  color: var(--nm-text-on-primary, #fff);
  border-color: transparent;
}
.fed-btn--danger {
  color: var(--panel-err);
}
.fed-invite,
.fed-form {
  border: 1px solid var(--nm-border-color);
  border-radius: var(--panel-radius-md);
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.fed-invite-label {
  color: var(--nm-text-secondary);
  font-size: 12px;
}
.fed-invite-row {
  display: flex;
  gap: 8px;
  align-items: center;
}
.fed-invite-text {
  flex: 1;
  word-break: break-all;
  font-size: 12px;
  background: var(--panel-hover);
  padding: 6px 8px;
  border-radius: var(--panel-radius-sm);
}
.fed-form-title {
  font-weight: 600;
}
.fed-form-grid {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.fed-field {
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.fed-field span {
  font-size: 12px;
  color: var(--nm-text-secondary);
}
.fed-field--check {
  flex-direction: row;
  align-items: center;
  gap: 8px;
}
.fed-input {
  padding: 6px 8px;
  border-radius: var(--panel-radius-sm);
  border: 1px solid var(--nm-border-color);
  background: var(--panel-hover);
  font-size: 12px;
}
.fed-error {
  color: var(--panel-err);
  font-size: 12px;
}
.fed-form-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
.fed-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.fed-empty {
  color: var(--nm-text-secondary);
  padding: 12px;
  text-align: center;
}
/* 顶端对齐：这一行是 4 个兄弟块（状态点 / 主列 / meta / 按钮组），而主列里还叠着
   诊断行、地址漂移提示、权限勾选。只要后两者出现，行高就到 70–120px，
   `align-items: center` 会把 8px 的状态点放到整行垂直中点 —— 离名称 30–50px，
   看不出它在标哪一行。允许换行是因为 meta 与按钮组都 flex-shrink:0，
   不换行时（固定宽 ≈365px）可用宽 < 390px 必然溢出。 */
.fed-peer {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  gap: 10px;
  padding: 8px 10px;
  border: 1px solid var(--nm-border-color);
  border-radius: var(--panel-radius-md);
}
.fed-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex-shrink: 0;
}
.fed-dot--online {
  background: var(--panel-ok);
}
.fed-dot--offline {
  background: var(--nm-text-placeholder);
}
.fed-peer-main {
  flex: 1;
  min-width: 0;
}
/* 状态点/按钮组与主列首行（13px 名称）光学居中对齐 */
.fed-dot,
.fed-peer-actions {
  margin-top: 2px;
}
.fed-peer-name {
  font-weight: 600;
  /* 主机名常是无空格串（gpu-workstation-01.lan）：不折行就画出盒子顶到右侧按钮 */
  overflow-wrap: anywhere;
}
.fed-peer-url {
  /* 与 .up-item__url / .fed-peer-drift code 统一：地址一律等宽，否则同一行里
     "地址 sans / 宣告地址 mono" 混排 */
  font-family: var(--nm-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 12px;
  color: var(--nm-text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.fed-peer-diag {
  margin-top: 2px;
  font-size: 12px;
  color: var(--nm-text-placeholder);
}
.fed-peer-diag--warn {
  color: var(--panel-err, #e5484d);
}
.fed-peer-drift {
  margin-top: 4px;
  font-size: 12px;
  color: var(--panel-warn, #d97706);
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.fed-peer-drift code {
  font-family: var(--nm-font-mono, monospace);
  background: color-mix(in srgb, var(--nm-surface-color) 60%, transparent);
  padding: 0 4px;
  border-radius: var(--panel-radius-xs);
}
.fed-peer-drift-apply {
  /* 高度由 button.fed-btn 的 min-height 兜住（原先只有 padding:0 6px，
     实际高度 ≈ 单行行高 16px，与同排 32px 的组件按钮差一半） */
  margin-left: var(--panel-space-4);
}
.fed-peer-grant {
  margin-top: 6px;
  padding-top: 6px;
  border-top: 1px dashed var(--nm-border-color);
}
.fed-peer-grant__label {
  font-size: 12px;
  color: var(--nm-text-secondary);
  margin-bottom: 3px;
}
.fed-peer-grant__saving {
  margin-left: 6px;
  color: var(--nm-text-placeholder);
}
.fed-peer-grant__warn {
  margin-top: 3px;
  font-size: 12px;
  color: var(--panel-warn, #d97706);
}
/* 允许收缩 + 省略：这一格是一整行固定文本（"已配置密钥 · 全部工具 · 全部查询 ·
   接受委派"），flex-shrink:0 让它既不让位也不能折，窄窗下直接把整行顶出卡片。 */
.fed-peer-meta {
  font-size: 12px;
  color: var(--nm-text-secondary);
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.fed-peer-actions {
  display: flex;
  gap: 6px;
  flex-shrink: 0;
}

/* ── 窄屏（断点 767.98，与外壳一致）───────────────────────────────────
   本页 1701 行、每行都是多列信息 + 状态 + 按钮组，此前**没有任何媒体查询**。
   实测（375px）：`.fed-core__head` 的名称列只剩约 79px（320px 时约 24px，
   中文按字竖排）；`.fed-migrate` 的说明被压到 30–40px；topo 两条 `flex:1`
   虚线压成几像素，"链路"视觉消失。

   ⚠️ 断点从 640 提到 767.98（2026-11 移动端体检）：外壳在 767.98 就切成
   移动形态（`☰`、44px 触控、隐藏全屏），但本页原来只在 ≤640 换行 ——
   641~767px 这段（720×1600 安卓机横屏、iPhone SE 横屏 667、桌面 120%~125%
   缩放）会出现「移动的壳 + 桌面的内脏」：顶栏已是手机形态，这里仍是多列
   单行挤压。本段全部是「换行 / 让位」类规则，放宽到 767.98 只会更松，无害。 */
@media (max-width: 767.98px) {
  /* Core 头：按钮组整体换到第二行并靠右，名称列拿回整行宽 */
  .fed-core__head {
    flex-wrap: wrap;
  }
  .fed-core__actions {
    width: 100%;
    justify-content: flex-end;
  }
  /* 迁移行：说明独占一行，下拉与按钮并排 */
  .fed-migrate {
    flex-wrap: wrap;
  }
  .fed-migrate__text {
    flex: 1 1 100%;
  }
  .fed-migrate__peer {
    flex: 1 1 160px;
    max-width: none;
  }
  /* 拓扑：节点不再强制 120px，长名允许断行 */
  .fed-topo__node {
    min-width: 0;
    flex: 0 1 auto;
    overflow-wrap: anywhere;
  }
  /* peer 行：meta 整体换到第二行，按钮组右对齐，都与名称列解耦 */
  .fed-peer-meta {
    flex: 1 1 100%;
    order: 3;
  }
  .fed-peer-actions {
    margin-left: auto;
  }
}
</style>
