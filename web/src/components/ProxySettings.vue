<script setup lang="ts">
//! 网络代理设置（2026-11）：控制 `echo-agent.proxy` 模块托管出口代理。
//!
//! 这一页回答三个问题：
//! 1. **现在通不通**（单元状态 / 当前节点 / 落地国家 / 出口 IP）
//! 2. **怎么配**（订阅地址、端口、允许地区）
//! 3. **出事怎么办**（下载二进制 / 同步订阅 / 重新挑节点 / 重启 / 探测）
//!
//! 所有写操作都走 `InvokeService`（服务名 `echo-agent.proxy`），与读同一通道——
//! 代理模块把"读与写"放在一个服务里，因为它们的上下文完全一致（同一份设置），
//! 分成两个通道只会让"改完要不要刷新状态"变成调用方的心智负担。
import { computed, onMounted, onUnmounted, ref } from 'vue';
import NeumorphismButton from '@echolab-auto/ui-frame/components/NeumorphismButton';
import NeumorphismCard from '@echolab-auto/ui-frame/components/NeumorphismCard';
import NeumorphismDivider from '@echolab-auto/ui-frame/components/NeumorphismDivider';
import NeumorphismInput from '@echolab-auto/ui-frame/components/NeumorphismInput';
import NeumorphismProgress from '@echolab-auto/ui-frame/components/NeumorphismProgress';
import NeumorphismSwitch from '@echolab-auto/ui-frame/components/NeumorphismSwitch';
import NeumorphismTag, { type TagVariant } from '@echolab-auto/ui-frame/components/NeumorphismTag';
import { invokeService } from '../panel-services';

const SERVICE = 'echo-agent.proxy';

// ── 服务端形状（与 `service.rs::status` 一一对应）────────────────────────────
interface UnitState {
  name: string;
  active_state: string;
  sub_state: string;
  main_pid: number;
  exec_main_status: number;
  running: boolean;
}
interface BinaryState {
  path: string;
  present: boolean;
  pinned_version: string;
}
interface PickRecord {
  node: string;
  location: string;
  exit_ip: string;
  probed: number;
  elapsed_ms: number;
  summary: string;
}
interface ProxySettings {
  subscription_url: string;
  subscription_user_agent: string;
  mixed_port: number;
  controller_port: number;
  dns_port: number;
  binary_path: string;
  /** GitHub 加速前缀（逗号分隔）。空 = 用内置候选；direct = 只用直连。 */
  download_mirror: string;
  /** systemd 作用域：`auto` / `system` / `user`。 */
  service_scope: string;
  unit_name: string;
  allowed_countries: string;
  exclude_keywords: string[];
  auto_start: boolean;
  pick_after_refresh: boolean;
  auto_heal: boolean;
}
/**
 * 后台任务进度（与 Core 的 `TaskSnapshot::to_json` 一一对应）。
 *
 * 为什么进度要**查询**而不是等写方法的返回值：这个模块的长操作全部超过面板
 * 15 秒的服务超时（安装几分钟、启动 65 秒、挑节点预算 150 秒），阻塞式等待
 * 必然先超时——用户看到"失败"而 Core 还在跑。所以写方法只负责"开始"，
 * 这里回答"到哪了"。
 */
/** 代理组里的一个节点（与 Core 的 `picker::GroupNode` 投影同形）。 */
interface ProxyNode {
  name: string;
  /** mihomo 的类型（Shadowsocks / Vmess / Hysteria2 / Direct…） */
  type: string;
  /** 最近一次测速结果；`null` = **还没测过**（不是"不通"）。 */
  delay_ms: number | null;
  current: boolean;
}

interface ProxyTask {
  /** install / start / restart / refresh / pick；空 = 从未跑过 */
  kind: string;
  /** idle / running / done / failed */
  state: 'idle' | 'running' | 'done' | 'failed';
  running: boolean;
  /** 阶段标识：download / write-config / waiting-controller / picking / done … */
  step: string;
  /** 阶段的人话名称（后端给，前端直接显示）。 */
  label: string;
  /** 细粒度线索（「已试 3/7 个节点」「5.0 MB / 10.0 MB」），后端组织。 */
  detail: string | null;
  downloaded: number;
  total: number | null;
  /** 0–100；不可测时为 null（进度条转不确定态，而不是假装 0%）。 */
  percent: number | null;
  bytes_per_sec: number | null;
  started_ms: number;
  finished_ms: number | null;
  elapsed_ms: number;
  error: string | null;
  /** 任务自己的结果（安装路径 / 挑中的节点），成功后才有。 */
  result: Record<string, unknown> | null;
}
interface ProxyStatus {
  module: string;
  unit: UnitState;
  binary: BinaryState;
  task: ProxyTask;
  /** 已保存地址；旧 Core 不返回此字段。 */
  configured_proxy_url?: string | null;
  /** 已确认的运行地址；null 不代表单元已停止。 */
  proxy_url: string | null;
  group: string;
  member_count: number;
  current_node: string;
  subscription_configured: boolean;
  last_pick: PickRecord | null;
  last_error: string | null;
  settings: ProxySettings;
}

const status = ref<ProxyStatus | null>(null);
const draft = ref<ProxySettings | null>(null);
const loading = ref(true);
const busy = ref<string>('');
const message = ref<{ ok: boolean; text: string } | null>(null);

/** 本轮是否有未保存的设置改动（端口类改动需要重启才生效，别让人以为已生效）。 */
const dirty = computed(() => {
  if (!status.value || !draft.value) return false;
  return JSON.stringify(status.value.settings) !== JSON.stringify(draft.value);
});

const runningLabel = computed(() => {
  const unit = status.value?.unit;
  if (!unit) return '未知';
  if (unit.running) return '运行中';
  if (unit.active_state === 'failed') return '失败';
  if (unit.active_state === 'activating') return '启动中';
  return unit.active_state === 'inactive' ? '已停止' : unit.active_state;
});

/** 任务种类的中文名（进度块的标题）。 */
const TASK_TITLES: Record<string, string> = {
  install: '二进制安装',
  start: '启动代理',
  restart: '重启代理',
  refresh: '同步订阅',
  pick: '挑节点',
};

/** 当前任务（`idle` 时也有对象，模板据此决定是否渲染那一块）。 */
const task = computed<ProxyTask | null>(() => status.value?.task ?? null);
const taskRunning = computed(() => task.value?.running === true);
const taskTitle = computed(() => TASK_TITLES[task.value?.kind ?? ''] ?? '后台任务');

const taskTagType = computed<TagVariant>(() => {
  switch (task.value?.state) {
    case 'running':
      return 'info';
    case 'done':
      return 'success';
    case 'failed':
      return 'error';
    default:
      return 'info';
  }
});

const taskLabel = computed(() => {
  switch (task.value?.state) {
    case 'running':
      return task.value.label || '执行中';
    case 'done':
      return task.value.label || '已完成';
    case 'failed':
      return '失败';
    default:
      return '未执行';
  }
});

const runningTagType = computed<TagVariant>(() => {
  const unit = status.value?.unit;
  if (!unit) return 'info';
  if (unit.running) return 'success';
  if (unit.active_state === 'failed') return 'error';
  return 'info';
});

/**
 * 从「装二进制」到「能出去」的四步。
 *
 * ## 为什么要有这个
 *
 * 这一页原来是一排平铺的按钮：下载二进制 / 同步订阅 / 挑节点 / 启动 / 停止 /
 * 重启。它们的**顺序是有硬约束的**（没二进制不能启动；没订阅地址不能启动；
 * 没启动不能挑节点），而按钮本身不表达这个顺序——用户只能靠点错一次、读一句
 * 错误、再猜下一步。装完二进制的下一步是"填订阅并保存"，但那一刻界面上只有
 * 一个「下载二进制」按钮从灰变亮，没有任何东西告诉你该往下走。
 *
 * 所以这里把顺序显式画出来：每步标完成 / 待办 / 被前面卡住，当前该做的那一步
 * 直接给按钮。判据全部来自 `proxy.status` 的事实字段，不额外存状态——
 * 刷新页面、换台机器打开，看到的是同一份进度。
 *
 * ## 为什么"确认出口"不是独立一步
 *
 * 曾经把它列成第五步，判据也是 `last_pick`——结果第四步一完成，第五步同时变
 * 完成，那一步永远不会是"当前步"。根因是它**不是一个独立动作**：picker 的
 * 定义就是"连上并打 trace，拿到落地国家与出口 IP 才算选中"，验证已经内含在
 * 挑节点里。所以出口信息作为挑节点的**结果**展示，而不是再画一个必然被跳过的
 * 步骤。想要单独复核时，「测试连通性」按钮随时可用。
 */
type StepState = 'done' | 'current' | 'blocked' | 'todo';

interface FlowStep {
  key: string;
  title: string;
  /** 这一页为什么需要这一步（一句人话）。 */
  hint: string;
  state: StepState;
  /** 当前步的操作（只有 current 步给按钮）。 */
  action?: { label: string; run: () => void };
}

const binaryReady = computed(() => status.value?.binary.present === true);
const subscriptionReady = computed(() => status.value?.subscription_configured === true);
const running = computed(() => status.value?.unit.running === true);
const nodeReady = computed(
  () => !!(status.value?.current_node || status.value?.last_pick?.node),
);

const flowSteps = computed<FlowStep[]>(() => {
  const steps: Array<Omit<FlowStep, 'state'>> = [
    {
      key: 'binary',
      title: '装二进制',
      hint: `托管 mihomo ${status.value?.binary.pinned_version ?? ''}（固定版本，下完自动校验哈希）`.trim(),
      action: { label: '下载二进制', run: () => void startTask('download') },
    },
    {
      key: 'subscription',
      title: '填订阅并保存',
      hint: '机场给的 Clash 订阅链接，落盘后用来生成代理配置',
    },
    {
      key: 'start',
      title: '启动代理',
      hint: '拉起独立的 systemd 单元，Core 重启不会把它带走',
      action: { label: '启动', run: () => void startTask('start') },
    },
    {
      key: 'pick',
      title: '挑一个能落地的节点',
      hint: '逐个切换并打 trace，拿到落地国家与出口 IP 才算选中',
      action: { label: '挑节点', run: () => void startTask('pick') },
    },
  ];
  const done = [binaryReady.value, subscriptionReady.value, running.value, nodeReady.value];
  // 当前步 = 第一个未完成的步。它之前全 done，之后全"被卡住"——直接说清楚
  // "为什么这步点不了"，比把按钮置灰让人自己猜要好。
  const firstUndone = done.findIndex((value) => !value);
  return steps.map((step, index) => ({
    ...step,
    state:
      done[index] ? 'done'
      : index === firstUndone ? 'current'
      : 'blocked',
  }));
});

const doneCount = computed(() => flowSteps.value.filter((step) => step.state === 'done').length);

// ── 节点列表（2026-12：像 Clash 一样直接点选）─────────────────────
//
// 为什么单独一个列表而不是只留「重新挑节点」：自动挑选是"给我一个能用的"，
// 而用户经常有更具体的要求——"我要香港那个"、"这个节点今天快"。只给自动
// 挑选等于把"选哪个"这件事从用户手里拿走了。
const nodes = ref<ProxyNode[]>([]);
const nodesLoading = ref(false);
const nodesError = ref('');
/** 正在切换的节点名（只有一个，避免连点造成多次 PUT 竞争）。 */
const selecting = ref('');

/** 延迟的展示：未测过 / 毫秒 / 颜色分档。 */
function delayText(delay: number | null): string {
  if (delay === null) return '未测速';
  return `${delay} ms`;
}

/** 延迟分档（<150 绿 / <400 黄 / 其它红），与 Clash 的观感一致。 */
function delayTone(delay: number | null): 'ok' | 'warn' | 'bad' | 'idle' {
  if (delay === null) return 'idle';
  if (delay < 150) return 'ok';
  if (delay < 400) return 'warn';
  return 'bad';
}

/** 拉节点列表。代理没在跑时是**预期**错误（控制口不通），不弹红条。 */
async function loadNodes(force = false) {
  if (!running.value) {
    nodes.value = [];
    nodesError.value = '';
    return;
  }
  nodesLoading.value = true;
  try {
    const data = (await invokeService(SERVICE, 'proxy.nodes')) as {
      nodes?: ProxyNode[];
      current?: string;
    };
    nodes.value = data.nodes ?? [];
    nodesError.value = '';
  } catch (error) {
    nodesError.value = error instanceof Error ? error.message : String(error);
    // 轮询失败不弹 message（会每几秒刷一次），只有主动点「刷新节点」才报。
    if (force) fail(error);
  } finally {
    nodesLoading.value = false;
  }
}

/**
 * 切到指定节点。
 *
 * `proxy.select` 是**同步**的（切换毫秒级 + 一次 trace ≤10s），所以这里可以
 * 直接等结果并把落地/出口报给用户——不需要任务槽那套轮询。切完立刻重拉列表，
 * 让"当前"标记跟着动。
 */
async function selectNode(node: ProxyNode) {
  if (selecting.value || node.current || taskRunning.value) return;
  selecting.value = node.name;
  message.value = null;
  try {
    const data = (await invokeService(SERVICE, 'proxy.select', { name: node.name })) as {
      node?: string;
      location?: string;
      exit_ip?: string;
    };
    const parts = [data.node ?? node.name];
    if (data.location) parts.push(`落地 ${data.location}`);
    if (data.exit_ip) parts.push(`出口 ${data.exit_ip}`);
    succeed(`已切换到 ${parts.join(' · ')}`);
    await refresh(true);
    await loadNodes();
  } catch (error) {
    fail(error);
  } finally {
    selecting.value = '';
  }
}

/** 主按钮是否可用：二进制就位且订阅已配置（否则点了只会得到一句错误）。 */
const canStart = computed(() => binaryReady.value && subscriptionReady.value);

/** 当前出口的一句话（挑节点的结果；「确认出口」不单独占一步，见 flowSteps 的注释）。 */
const exitSummary = computed(() => {
  const pick = status.value?.last_pick;
  const node = status.value?.current_node || pick?.node;
  if (!node) return '';
  const parts = [node];
  if (pick?.location) parts.push(`落地 ${pick.location}`);
  if (pick?.exit_ip) parts.push(`出口 ${pick.exit_ip}`);
  return parts.join(' · ');
});

/** 任务结果里的安装路径（只有 install 会带；其余任务没有可展示的路径）。 */
const taskResultPath = computed(() => {
  const path = task.value?.result?.['path'];
  return typeof path === 'string' ? path : '';
});

function fail(error: unknown) {
  const text = error instanceof Error ? error.message : String(error);
  message.value = { ok: false, text };
}

function succeed(text: string) {
  message.value = { ok: true, text };
}

/** 拉一次状态；顺手把 settings 灌进 draft（未编辑时保持同步）。 */
async function refresh(force = false) {
  try {
    const data = (await invokeService(SERVICE, 'proxy.status')) as ProxyStatus;
    status.value = data;
    // 用户正在编辑时不覆盖草稿——否则每 3 秒一次的轮询会把输入抹掉，
    // 表现成"打字打着打着就跳回旧值"。
    if (force || !dirty.value || !draft.value) {
      draft.value = JSON.parse(JSON.stringify(data.settings)) as ProxySettings;
    }
    loading.value = false;
  } catch (error) {
    loading.value = false;
    // 轮询失败不弹错误（会每 3 秒刷一次）；只有用户主动点按钮才报。
    if (force) fail(error);
  }
}

/** 跑一个写操作：置忙 → 调用 → 刷状态 → 报结果。 */
async function run(label: string, method: string, payload: Record<string, unknown> = {}) {
  busy.value = label;
  message.value = null;
  try {
    const data = await invokeService(SERVICE, method, payload);
    await refresh(true);
    const detail = describeResult(method, data);
    succeed(`${label}完成${detail ? `：${detail}` : ''}`);
  } catch (error) {
    fail(error);
  } finally {
    busy.value = '';
  }
}

/** 把方法的回执翻译成人话（各方法返回的字段不同）。 */
function describeResult(method: string, data: unknown): string {
  const value = (data ?? {}) as Record<string, unknown>;
  // 长操作（install / start / restart / refresh / pick）不走 `run`——它们
  // 经 `startTask` 只拿"已开始"回执，结果由轮询的任务快照给出。
  switch (method) {
    case 'proxy.probe':
      return `loc=${value['loc'] ?? '?'} ip=${value['ip'] ?? '?'}`;
    case 'proxy.stop':
      return '已停止';
    default:
      return '';
  }
}

async function save() {
  if (!draft.value) return;
  // 端口字段在输入框里是字符串（`NeumorphismInput` 给 string），提交前转回数字：
  // 后端用 `serde_json::from_value::<Settings>` 严格反序列化，字符串会直接报
  // "invalid type: string"。
  const payload = {
    ...draft.value,
    mixed_port: Number(draft.value.mixed_port),
    controller_port: Number(draft.value.controller_port),
    dns_port: Number(draft.value.dns_port),
  };
  busy.value = '保存设置';
  message.value = null;
  try {
    await invokeService(SERVICE, 'proxy.settings.set', payload as Record<string, unknown>);
    await refresh(true);
    succeed('设置已保存；端口类改动需要点「重启代理」才生效');
  } catch (error) {
    fail(error);
  } finally {
    busy.value = '';
  }
}

/**
 * 端口草稿（字符串 ↔ 数字）。
 *
 * `NeumorphismInput` 的 `modelValue` 是 **string**（组件的契约），而设置里端口
 * 是 `u16`。直接 `v-model.number` 会在类型层就报错（而且运行时 `""` 会变成
 * `NaN`，`NaN` 序列化成 JSON 是 `null`，后端会报"invalid type: null"）。
 * 所以在这里显式做两向转换：空串保持空串（用户正在删数字），提交时再兜底。
 */
const portText = computed({
  get: () => ({
    mixed: String(draft.value?.mixed_port ?? ''),
    controller: String(draft.value?.controller_port ?? ''),
    dns: String(draft.value?.dns_port ?? ''),
  }),
  set: (next: { mixed: string; controller: string; dns: string }) => {
    if (!draft.value) return;
    draft.value.mixed_port = toPort(next.mixed, draft.value.mixed_port);
    draft.value.controller_port = toPort(next.controller, draft.value.controller_port);
    draft.value.dns_port = toPort(next.dns, draft.value.dns_port);
  },
});

/** 解析端口：非法输入保留旧值（而不是写成 0/NaN——那会让保存直接失败）。 */
function toPort(text: string, fallback: number): number {
  const parsed = Number.parseInt(text, 10);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 65535) return fallback;
  return parsed;
}

/** 字节数（B / KB / MB / GB）。`null` 显示破折号而不是 0——"不知道"和"零"不是一回事。 */
function formatBytes(bytes: number | null | undefined): string {
  if (bytes == null) return '—';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value.toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
}

/** 速率：小于 1 B/s 时显示 0（EMA 在首帧是 0，写着"0 B/s"比"—"更诚实）。 */
function formatRate(rate: number | null | undefined): string {
  if (rate == null) return '—';
  return `${formatBytes(Math.max(0, rate))}/s`;
}

function formatElapsed(ms: number | null | undefined): string {
  if (!ms || ms <= 0) return '—';
  const total = Math.floor(ms / 1000);
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return minutes > 0 ? `${minutes} 分 ${seconds} 秒` : `${seconds} 秒`;
}

/** 排除词是逗号分隔的字符串（settings.json 里是数组）。 */
const excludeText = computed({
  get: () => (draft.value?.exclude_keywords ?? []).join('，'),
  set: (text: string) => {
    if (!draft.value) return;
    draft.value.exclude_keywords = text
      .split(/[,，]/)
      .map(word => word.trim())
      .filter(word => word.length > 0);
  },
});

/** 长操作 → 服务方法。这几个都只返回"已开始"，进度由轮询给出。 */
const TASK_METHODS: Record<string, string> = {
  download: 'proxy.install',
  start: 'proxy.start',
  restart: 'proxy.restart',
  refresh: 'proxy.refresh',
  pick: 'proxy.pick',
};

/**
 * 触发一个长操作。
 *
 * **不 await 到做完**，也不进 `busy`：这些操作全在分钟级，等它们返回只会撞上
 * 服务端 15 秒超时；而占住 `busy` 会把其余按钮全禁掉、把轮询也停掉——那样
 * 进度块永远停在第一帧。这里只等"已开始"的回执，进度交给轮询。
 */
async function startTask(kind: keyof typeof TASK_METHODS) {
  const method = TASK_METHODS[kind];
  message.value = null;
  try {
    const data = (await invokeService(SERVICE, method)) as {
      started?: boolean;
      note?: string;
    };
    await refresh(true);
    if (data?.started === false) {
      // 已有任务在跑：不是失败，但也别让用户以为新操作生效了。
      message.value = { ok: false, text: data.note ?? '已有任务在跑，等它结束' };
    } else {
      succeed('已开始，进度见下方');
    }
  } catch (error) {
    fail(error);
  }
}

// 自适应轮询：安装中 800ms（进度条要跟得上），平时 3 秒（代理是常驻进程，
// 状态会自己变：崩溃重启、订阅更新）。用 setTimeout 链而不是 setInterval，
// 因为间隔本身要随状态变。
const POLL_FAST_MS = 800;
const POLL_SLOW_MS = 3000;
let timer: number | undefined;
let stopped = false;

function scheduleNext() {
  if (stopped) return;
  const delay = taskRunning.value ? POLL_FAST_MS : POLL_SLOW_MS;
  timer = window.setTimeout(async () => {
    // 页面不可见时不打接口——切到别的设置页还继续轮询就是纯浪费。
    // `busy` 时也跳过（那次操作自己有回执，插进去的刷新只会抢锁）。
    if (document.visibilityState === 'visible' && !busy.value) {
      await refresh();
      // 节点列表跟状态同频刷新：它只多一次本地 HTTP（控制口在 127.0.0.1），
      // 但能让"当前"标记与延迟跟着变——否则手动切过节点后列表还停在旧值。
      // 正在切换 / 有后台任务时跳过：那两类操作会自己改列表。
      if (!selecting.value && !taskRunning.value && !nodesLoading.value) {
        void loadNodes();
      }
    }
    scheduleNext();
  }, delay);
}

onMounted(() => {
  // 先拿状态再拿节点：节点列表只有在"代理在跑"时才有意义（`loadNodes` 也
  // 依赖 `running` 判断），顺序反了会白发一次必然失败的请求。
  void (async () => {
    await refresh(true);
    await loadNodes();
  })();
  scheduleNext();
});
onUnmounted(() => {
  stopped = true;
  if (timer !== undefined) window.clearTimeout(timer);
});
</script>

<template>
  <div class="proxy-settings">
    <p class="proxy-settings__intro">
      出口代理只服务 OpenAI / ChatGPT 订阅通道（其余通道直连）。代理进程由本模块托管，
      跑在独立的 systemd transient 单元里——Core 重启不会把它带走。
    </p>

    <div v-if="message" class="proxy-settings__message" :class="`proxy-settings__message--${message.ok ? 'ok' : 'error'}`">
      {{ message.text }}
    </div>

    <!-- 使用流程（2026-12）：装 → 配 → 启 → 挑 → 验。
         这一页的按钮顺序有硬约束，平铺的按钮不表达它——所以把顺序画出来，
         只在当前该做的那一步给按钮，其余步骤直接说明"被哪一步卡住"。 -->
    <NeumorphismCard no-padding class="proxy-settings__card proxy-settings__flow">
      <div class="proxy-settings__head">
        <span class="proxy-settings__title">使用流程</span>
        <span class="proxy-settings__muted">{{ doneCount }} / {{ flowSteps.length }} 步完成</span>
      </div>
      <ol class="proxy-settings__steps">
        <li
          v-for="(step, index) in flowSteps"
          :key="step.key"
          class="proxy-settings__step"
          :class="`proxy-settings__step--${step.state}`"
        >
          <span class="proxy-settings__step-index">
            <template v-if="step.state === 'done'">✓</template>
            <template v-else>{{ index + 1 }}</template>
          </span>
          <div class="proxy-settings__step-body">
            <div class="proxy-settings__step-title">
              {{ step.title }}
              <span v-if="step.state === 'current'" class="proxy-settings__step-badge">下一步</span>
              <span v-else-if="step.state === 'blocked'" class="proxy-settings__step-badge proxy-settings__step-badge--muted">
                需先完成上一步
              </span>
            </div>
            <div class="proxy-settings__hint">{{ step.hint }}</div>
          </div>
          <NeumorphismButton :size="32"
            v-if="step.state === 'current' && step.action"
            :disabled="taskRunning || !!busy"
            @click="step.action.run()"
          >
            {{ taskRunning ? '执行中…' : step.action.label }}
          </NeumorphismButton>
        </li>
      </ol>
      <div v-if="status?.proxy_url && flowSteps.every((step) => step.state === 'done')" class="proxy-settings__flow-done">
        代理已就绪：ChatGPT 订阅通道会经它出境，其余 provider 仍然直连。
        <span v-if="exitSummary" class="proxy-settings__flow-exit">{{ exitSummary }}</span>
      </div>
    </NeumorphismCard>

    <NeumorphismCard no-padding class="proxy-settings__card">
      <div class="proxy-settings__head">
        <span class="proxy-settings__title">运行状态</span>
        <NeumorphismTag :variant="runningTagType">{{ runningLabel }}</NeumorphismTag>
      </div>
      <div v-if="loading" class="proxy-settings__muted">读取中…</div>
      <dl v-else-if="status" class="proxy-settings__facts">
        <dt>单元</dt>
        <dd>{{ status.unit.name }}（{{ status.unit.sub_state }}<template v-if="status.unit.main_pid"> · pid {{ status.unit.main_pid }}</template>）</dd>
        <dt>运行地址</dt>
        <dd v-if="!running">（未运行，provider 回落环境变量）</dd>
        <dd v-else>{{ status.proxy_url ?? '运行中，代理地址尚未确认' }}</dd>
        <template v-if="status.configured_proxy_url && status.configured_proxy_url !== status.proxy_url">
          <dt>已保存地址</dt>
          <dd>
            {{ status.configured_proxy_url }}
            <span v-if="running && status.proxy_url">（待重启生效）</span>
          </dd>
        </template>
        <dt>当前节点</dt>
        <dd>{{ status.current_node || '（还没有选中节点）' }}<template v-if="status.member_count"> · 候选 {{ status.member_count }} 个</template></dd>
        <dt>上次挑节点</dt>
        <dd>{{ status.last_pick?.summary ?? '（还没跑过）' }}</dd>
        <dt>二进制</dt>
        <dd>
          {{ status.binary.present ? '已就位' : '缺失' }} · 固定版本 {{ status.binary.pinned_version }}
          <span class="proxy-settings__path">{{ status.binary.path }}</span>
        </dd>
        <dt>上次错误</dt>
        <dd :class="{ 'proxy-settings__error': status.last_error }">{{ status.last_error ?? '无' }}</dd>
      </dl>
      <div class="proxy-settings__actions">
        <!-- 长操作（下载 / 同步 / 挑节点 / 启动 / 重启）都不占 busy、不等到底：
             它们是分钟级的，占住 busy 会把其余按钮全禁掉并把轮询一起停掉。
             互斥由 Core 的任务槽保证，这里只用 `taskRunning` 挡重复点击。 -->
        <NeumorphismButton :size="32" :disabled="!!busy || taskRunning" @click="startTask('download')">下载二进制</NeumorphismButton>
        <NeumorphismButton :size="32" :disabled="!!busy || taskRunning || !subscriptionReady" @click="startTask('refresh')">同步订阅</NeumorphismButton>
        <NeumorphismButton :size="32" :disabled="!!busy || taskRunning || !running" @click="startTask('pick')">重新挑节点</NeumorphismButton>
        <NeumorphismButton :size="32" :disabled="!!busy || !running" @click="run('探测', 'proxy.probe')">测试连通性</NeumorphismButton>
        <NeumorphismButton :size="32" :disabled="!!busy || taskRunning || !canStart" @click="startTask('start')">启动</NeumorphismButton>
        <NeumorphismButton :size="32" :disabled="!!busy || !running" @click="run('停止', 'proxy.stop')">停止</NeumorphismButton>
        <NeumorphismButton :size="32" :disabled="!!busy || taskRunning || !canStart" @click="startTask('restart')">重启代理</NeumorphismButton>
      </div>
      <!-- 后台任务进度（2026-12）：所有长操作都只负责"开始"，这里回答"到哪了"。
           下载的百分比来自字节流；挑节点来自"已试 N/M"；启动只有阶段没有百分比
           ——但阶段必须报出来，否则等待期界面像卡死。 -->
      <div v-if="task && task.state !== 'idle'" class="proxy-settings__task">
        <div class="proxy-settings__task-head">
          <span class="proxy-settings__label">{{ taskTitle }}</span>
          <NeumorphismTag :variant="taskTagType">{{ taskLabel }}</NeumorphismTag>
        </div>
        <NeumorphismProgress
          v-if="task.state !== 'failed'"
          :model-value="task.percent ?? 0"
          :max="100"
          :indeterminate="task.state === 'running' && task.percent === null"
          variant="primary"
          :size="8"
          show-label
        />
        <div class="proxy-settings__task-meta">
          <span v-if="task.detail">{{ task.detail }}</span>
          <span v-else>{{ task.label }}</span>
          <span v-if="task.total !== null">
            {{ formatBytes(task.downloaded) }} / {{ formatBytes(task.total) }}
          </span>
          <span v-else-if="task.downloaded > 0">{{ formatBytes(task.downloaded) }}</span>
          <span v-if="task.bytes_per_sec !== null">{{ formatRate(task.bytes_per_sec) }}</span>
          <span>用时 {{ formatElapsed(task.elapsed_ms) }}</span>
        </div>
        <div v-if="task.error" class="proxy-settings__error">{{ task.error }}</div>
        <div v-else-if="task.state === 'done' && taskResultPath" class="proxy-settings__path">
          {{ taskResultPath }}
        </div>
      </div>
      <div v-if="busy" class="proxy-settings__muted">{{ busy }} 中…</div>
    </NeumorphismCard>

    <!-- 节点列表（2026-12）：像 Clash 一样直接点选。
         自动挑选解决"给我一个能用的"，但用户经常有更具体的要求——所以要
         能看见全部节点、看见延迟、看见哪个是当前的，并且点一下就切过去。 -->
    <NeumorphismCard v-if="running" no-padding class="proxy-settings__card proxy-settings__nodes">
      <div class="proxy-settings__head">
        <span class="proxy-settings__title">节点</span>
        <div class="proxy-settings__nodes-head-right">
          <span class="proxy-settings__muted">
            {{ nodes.length }} 个<template v-if="nodesLoading"> · 刷新中…</template>
          </span>
          <NeumorphismButton :size="28" variant="glass" :disabled="nodesLoading || !!selecting" @click="loadNodes(true)">
            刷新
          </NeumorphismButton>
        </div>
      </div>
      <div v-if="nodesError" class="proxy-settings__error">{{ nodesError }}</div>
      <div v-else-if="nodes.length === 0 && !nodesLoading" class="proxy-settings__muted">
        还没有节点（订阅没拉到？先点「同步订阅」）
      </div>
      <ul v-else class="proxy-settings__node-list">
        <li
          v-for="node in nodes"
          :key="node.name"
          class="proxy-settings__node"
          :class="{
            'proxy-settings__node--current': node.current,
            'proxy-settings__node--busy': selecting === node.name,
          }"
          :title="node.current ? '当前节点' : '点击切换到这个节点'"
          @click="selectNode(node)"
        >
          <span class="proxy-settings__node-dot" :class="{ 'proxy-settings__node-dot--on': node.current }" />
          <span class="proxy-settings__node-name">{{ node.name }}</span>
          <span v-if="node.type" class="proxy-settings__node-type">{{ node.type }}</span>
          <span class="proxy-settings__node-delay" :class="`proxy-settings__node-delay--${delayTone(node.delay_ms)}`">
            {{ selecting === node.name ? '切换中…' : delayText(node.delay_ms) }}
          </span>
        </li>
      </ul>
    </NeumorphismCard>

    <NeumorphismDivider />

    <NeumorphismCard no-padding class="proxy-settings__card">
      <div class="proxy-settings__head">
        <span class="proxy-settings__title">设置</span>
        <NeumorphismButton :size="32" v-if="dirty" :disabled="!!busy" @click="save">保存设置</NeumorphismButton>
      </div>
      <div v-if="!draft" class="proxy-settings__muted">读取中…</div>
      <div v-else class="proxy-settings__form">
        <label class="proxy-settings__field">
          <span class="proxy-settings__label">服务作用域</span>
          <NeumorphismInput v-model="draft.service_scope" placeholder="auto" />
          <span class="proxy-settings__hint">
            auto / system / user。代理单元跑在哪个 systemd manager 里——必须与 Core
            自己的归属一致，否则拿不到状态也停不掉（症状是
            Failed to connect to bus: No medium found）。
            auto 会读 ECHO_SERVICE_SCOPE，没有则探测 /etc/systemd/system 下有没有
            Core 的 unit 文件。
          </span>
        </label>

        <label class="proxy-settings__field">
          <span class="proxy-settings__label">下载镜像</span>
          <NeumorphismInput v-model="draft.download_mirror" placeholder="留空 = 内置候选（ghfast.top 等）；direct = 只用 GitHub 直连" />
          <span class="proxy-settings__hint">
            从 GitHub Releases 取 mihomo 时经它加速，逗号分隔可填多个。
            直连在国内实测 6 KB/s 且会中途挂死（报 request or response body error）；
            走镜像不影响安全——下载内容仍由钉死的 sha256 校验，对不上直接拒绝。
          </span>
        </label>

        <label class="proxy-settings__field">
          <span class="proxy-settings__label">订阅地址</span>
          <NeumorphismInput v-model="draft.subscription_url" placeholder="https://…/client/subscribe?token=…" />
          <span class="proxy-settings__hint">机场给的 Clash 订阅链接。带 token，落盘权限 0600。</span>
        </label>

        <label class="proxy-settings__field">
          <span class="proxy-settings__label">User-Agent</span>
          <NeumorphismInput v-model="draft.subscription_user_agent" placeholder="clash-verge/v2.0.0" />
          <span class="proxy-settings__hint">多数机场按 UA 决定下发哪种格式；默认伪装成 Clash Verge。</span>
        </label>

        <div class="proxy-settings__row">
          <label class="proxy-settings__field proxy-settings__field--narrow">
            <span class="proxy-settings__label">混合端口</span>
            <NeumorphismInput v-model="portText.mixed" type="number" />
            <span class="proxy-settings__hint">provider 连这个（HTTP + SOCKS）</span>
          </label>
          <label class="proxy-settings__field proxy-settings__field--narrow">
            <span class="proxy-settings__label">控制口</span>
            <NeumorphismInput v-model="portText.controller" type="number" />
            <span class="proxy-settings__hint">挑节点 / 读状态走它</span>
          </label>
          <label class="proxy-settings__field proxy-settings__field--narrow">
            <span class="proxy-settings__label">DNS 端口</span>
            <NeumorphismInput v-model="portText.dns" type="number" />
            <span class="proxy-settings__hint">fake-ip 监听，须与上面两个都不同</span>
          </label>
        </div>

        <label class="proxy-settings__field">
          <span class="proxy-settings__label">允许的地区</span>
          <NeumorphismInput v-model="draft.allowed_countries" placeholder="US,JP,SG,DE" />
          <span class="proxy-settings__hint">
            两位国家码，逗号分隔。用于收窄候选；最终判据是 chatgpt.com 的 trace 返回的 loc。
            刻意不含 HK / TW / CN——OpenAI 会拒绝这些地区。
          </span>
        </label>

        <label class="proxy-settings__field">
          <span class="proxy-settings__label">节点名排除词</span>
          <NeumorphismInput v-model="excludeText" placeholder="剩余流量，套餐到期" />
          <span class="proxy-settings__hint">机场把余额/到期信息也塞进节点列表，排除掉。</span>
        </label>

        <label class="proxy-settings__field">
          <span class="proxy-settings__label">二进制路径</span>
          <NeumorphismInput v-model="draft.binary_path" placeholder="留空 = 数据目录下 bin/mihomo" />
          <span class="proxy-settings__hint">留空时「下载二进制」会装到模块数据目录。</span>
        </label>

        <label class="proxy-settings__field">
          <span class="proxy-settings__label">单元名</span>
          <NeumorphismInput v-model="draft.unit_name" placeholder="echo-agent-proxy" />
          <span class="proxy-settings__hint">systemd transient 单元名，多实例部署时区分。</span>
        </label>

        <div class="proxy-settings__toggles">
          <label class="proxy-settings__toggle">
            <span>Core 启动时自动拉起代理</span>
            <NeumorphismSwitch v-model="draft.auto_start" />
          </label>
          <label class="proxy-settings__toggle">
            <span>同步订阅后自动挑节点</span>
            <NeumorphismSwitch v-model="draft.pick_after_refresh" />
          </label>
          <label class="proxy-settings__toggle">
            <span>后台自愈（每 5 分钟检查进程与当前节点，坏了自动修）</span>
            <NeumorphismSwitch v-model="draft.auto_heal" />
          </label>
        </div>
      </div>
    </NeumorphismCard>
  </div>
</template>

<style scoped>
.proxy-settings {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.proxy-settings__intro {
  margin: 0;
  font-size: 12px;
  line-height: 1.6;
  color: var(--nm-text-secondary);
}
/* 四张卡都带 `no-padding`：NeumorphismCard 的 `.nm-card__body` 自带
   `padding: var(--nm-spacing-lg)` = 24px，与这里写的 16/18 **叠加**成 40/42px
   —— 窄屏（375）下卡内可用宽只剩 259px，`dl` 的 92px 标签列再吃掉一大截。 */
.proxy-settings__card {
  padding: 16px 18px;
}
/* 固定最小高度：头部右侧的「保存设置」是 `v-if="dirty"` 的 —— 没有它时头部只有
   标题那一行（约 20px），有它是 32px，一切换整个表单上下跳 12px，
   四张卡的头也因此是 20 / 28(Tag) / 32(按钮) 三种高度。 */
.proxy-settings__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--panel-space-12);
  min-height: 32px;
  margin-bottom: var(--panel-space-12);
}
.proxy-settings__title {
  font-size: var(--nm-font-base);
  font-weight: 600;
}
.proxy-settings__muted {
  font-size: 12px;
  color: var(--nm-text-secondary);
}
.proxy-settings__facts {
  display: grid;
  grid-template-columns: 92px minmax(0, 1fr);
  gap: 8px 12px;
  margin: 0 0 14px;
  font-size: 12px;
  line-height: 1.55;
}
.proxy-settings__facts dt {
  color: var(--nm-text-secondary);
}
.proxy-settings__facts dd {
  margin: 0;
  word-break: break-all;
}
.proxy-settings__path {
  display: block;
  font-family: var(--nm-font-mono, monospace);
  font-size: 12px;
  color: var(--nm-text-secondary);
}
/* 错误信息是 systemd / curl 原文，常含无空格长串（`Failed to connect to bus: …`）。
   原先只有 color，没有断行保护 —— 会直接撑破卡片并触发横向滚动；
   而同一页顶部的 `.proxy-settings__message` 是带底色、带 word-break 的"横幅级"，
   两者严重度相同却长得完全不一样。统一到这里：同色、同断行、同样的小字号行高。 */
.proxy-settings__error {
  color: var(--panel-err);
  font-size: 12px;
  line-height: 1.55;
  overflow-wrap: anywhere;
  word-break: break-word;
}
.proxy-settings__actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.proxy-settings__task {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 14px;
  padding-top: 12px;
  border-top: 1px solid var(--nm-border-subtle, color-mix(in srgb, currentColor 12%, transparent));
}
.proxy-settings__task-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.proxy-settings__task-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  font-size: 12px;
  color: var(--nm-text-secondary);
  font-variant-numeric: tabular-nums;
}
/* 使用流程：步骤列表 */
.proxy-settings__steps {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.proxy-settings__step {
  display: flex;
  align-items: center;
  gap: 12px;
}
.proxy-settings__step-index {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border-radius: 50%;
  font-size: 12px;
  font-weight: 600;
  background: color-mix(in srgb, currentColor 8%, transparent);
  color: var(--nm-text-secondary);
}
.proxy-settings__step--done .proxy-settings__step-index {
  background: color-mix(in srgb, var(--panel-ok) 16%, transparent);
  color: var(--panel-ok);
}
.proxy-settings__step--current .proxy-settings__step-index {
  background: color-mix(in srgb, var(--panel-accent) 18%, transparent);
  color: var(--panel-accent);
}
.proxy-settings__step-body {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.proxy-settings__step-title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  font-weight: 600;
}
.proxy-settings__step--done .proxy-settings__step-title {
  color: var(--nm-text-secondary);
}
.proxy-settings__step--blocked .proxy-settings__step-title {
  color: var(--nm-text-secondary);
}
.proxy-settings__step-badge {
  font-size: 12px;
  font-weight: 500;
  padding: 1px 6px;
  border-radius: var(--panel-radius-pill);
  background: color-mix(in srgb, var(--panel-accent) 16%, transparent);
  color: var(--panel-accent);
}
.proxy-settings__step-badge--muted {
  background: color-mix(in srgb, currentColor 8%, transparent);
  color: var(--nm-text-secondary);
}
.proxy-settings__nodes-head-right {
  display: flex;
  align-items: center;
  gap: 10px;
}
.proxy-settings__node-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin: 0;
  padding: 0;
  list-style: none;
  /* 节点多时只滚列表本身：整页跟着变长会让"设置"那块被推到看不见的地方。 */
  max-height: 340px;
  overflow-y: auto;
}
/* 整行 `cursor:pointer`，但 12px 字号 + 6px 内距只有约 26px 高 ——
   手机上逐条点选极易点错。桌面 32、触屏 44（见文末 pointer: coarse 段）。 */
.proxy-settings__node {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 32px;
  padding: 6px 8px;
  border-radius: var(--panel-radius-md);
  font-size: 12px;
  cursor: pointer;
  transition: background 120ms ease;
}
.proxy-settings__node:hover {
  background: color-mix(in srgb, currentColor 6%, transparent);
}
.proxy-settings__node--current {
  background: color-mix(in srgb, var(--panel-accent) 10%, transparent);
  cursor: default;
}
.proxy-settings__node--busy {
  opacity: 0.6;
  cursor: progress;
}
.proxy-settings__node-dot {
  flex: 0 0 auto;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: color-mix(in srgb, currentColor 22%, transparent);
}
.proxy-settings__node-dot--on {
  background: var(--panel-accent);
}
.proxy-settings__node-name {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.proxy-settings__node--current .proxy-settings__node-name {
  font-weight: 600;
}
.proxy-settings__node-type {
  flex: 0 0 auto;
  font-size: 12px;
  color: var(--nm-text-secondary);
}
.proxy-settings__node-delay {
  flex: 0 0 auto;
  min-width: 58px;
  text-align: right;
  font-variant-numeric: tabular-nums;
  color: var(--nm-text-secondary);
}
.proxy-settings__node-delay--ok {
  color: var(--panel-ok);
}
.proxy-settings__node-delay--warn {
  color: var(--panel-warn);
}
.proxy-settings__node-delay--bad {
  color: var(--panel-err);
}
.proxy-settings__node-delay--idle {
  color: var(--nm-text-secondary);
}
.proxy-settings__flow-done {
  margin-top: 10px;
  font-size: 12px;
  color: var(--panel-ok);
}
.proxy-settings__flow-exit {
  display: block;
  margin-top: 4px;
  font-size: 12px;
  color: var(--nm-text-secondary);
  font-variant-numeric: tabular-nums;
}
.proxy-settings__form {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.proxy-settings__field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.proxy-settings__field--narrow {
  flex: 1 1 0;
  min-width: 0;
}
.proxy-settings__label {
  font-size: 12px;
  font-weight: 600;
}
.proxy-settings__hint {
  font-size: 12px;
  line-height: 1.5;
  color: var(--nm-text-secondary);
}
.proxy-settings__row {
  display: flex;
  gap: 12px;
}
.proxy-settings__toggles {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.proxy-settings__toggle {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  font-size: 12px;
}
.proxy-settings__message {
  padding: 10px 12px;
  border-radius: var(--panel-radius-md);
  font-size: 12px;
  line-height: 1.55;
  word-break: break-word;
}
.proxy-settings__message--ok {
  background: color-mix(in srgb, var(--panel-ok) 12%, transparent);
  color: var(--panel-ok);
}
.proxy-settings__message--error {
  background: color-mix(in srgb, var(--panel-err) 12%, transparent);
  color: var(--panel-err);
}

/* ── 窄屏（≤767.98，与其它设置页同一个断点）─────────────────────────────
   本页此前**没有任何媒体查询**：三个端口字段是 `flex:1 1 0`，375px 下每个只有
   约 78px，number 输入框再扣 spinner 就剩 40px 左右；320px 时数字被截断。 */
@media (max-width: 767.98px), (pointer: coarse) and (max-height: 520px) {
  .proxy-settings__row {
    flex-wrap: wrap;
  }
  .proxy-settings__field--narrow {
    flex: 1 1 100%;
  }
}

/* 触控目标：节点行是"逐条点选"的主操作，桌面 32 / 触屏 44。
   与视口宽度解耦 —— 平板横屏同样需要。 */
@media (pointer: coarse) {
  .proxy-settings__node {
    min-height: 44px;
  }
}
</style>
