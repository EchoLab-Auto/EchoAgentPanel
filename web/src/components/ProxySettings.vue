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
import NeumorphismTag from '@echolab-auto/ui-frame/components/NeumorphismTag';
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
  unit_name: string;
  allowed_countries: string;
  exclude_keywords: string[];
  auto_start: boolean;
  pick_after_refresh: boolean;
  auto_heal: boolean;
}
/**
 * 二进制安装进度（与 Core 的 `InstallSnapshot::to_json` 一一对应）。
 *
 * 为什么进度要**查询**而不是等 `proxy.install` 的返回值：下载在慢链路上是
 * 分钟级的，而 `panel-services` 的超时是 15 秒——阻塞式等待必然先超时，用户
 * 看到"失败"而 Core 还在下。所以 install 只负责"开始"，这里回答"到哪了"。
 */
interface ProxyInstall {
  /** idle / running / done / failed */
  state: 'idle' | 'running' | 'done' | 'failed';
  running: boolean;
  /** 阶段标识：download / verify-archive / extract / verify-binary / install /
   *  self-check / done / failed。 */
  step: string;
  /** 阶段的人话名称（后端给，前端直接显示）。 */
  label: string;
  downloaded: number;
  total: number | null;
  /** 0–100；服务端没给 Content-Length 时为 null（进度条转不确定态）。 */
  percent: number | null;
  bytes_per_sec: number | null;
  started_ms: number;
  finished_ms: number | null;
  elapsed_ms: number;
  error: string | null;
  path: string | null;
}
interface ProxyStatus {
  module: string;
  unit: UnitState;
  binary: BinaryState;
  install: ProxyInstall;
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

/** 安装进度（`idle` 时也要有对象，模板据此决定是否渲染那一块）。 */
const install = computed<ProxyInstall | null>(() => status.value?.install ?? null);
const installRunning = computed(() => install.value?.running === true);

const installTagType = computed(() => {
  switch (install.value?.state) {
    case 'running':
      return 'info';
    case 'done':
      return 'success';
    case 'failed':
      return 'danger';
    default:
      return 'info';
  }
});

const installLabel = computed(() => {
  switch (install.value?.state) {
    case 'running':
      return install.value.label || '安装中';
    case 'done':
      return '已安装';
    case 'failed':
      return '安装失败';
    default:
      return '未安装';
  }
});

const runningTagType = computed(() => {
  const unit = status.value?.unit;
  if (!unit) return 'info';
  if (unit.running) return 'success';
  if (unit.active_state === 'failed') return 'danger';
  return 'info';
});

/** 订阅地址是否已配置（未配置时启动按钮点了只会得到一句"还没有填订阅地址"）。 */
const canStart = computed(() => {
  const s = status.value?.settings;
  return !!s && s.subscription_url.trim().length > 0;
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
  switch (method) {
    case 'proxy.refresh': {
      const parts: string[] = [];
      if (typeof value['config_bytes'] === 'number') {
        parts.push(`配置 ${value['config_bytes']} 字节`);
      }
      if (value['restarted']) parts.push('已重启');
      if (typeof value['pick'] === 'string') parts.push(value['pick']);
      return parts.join('，');
    }
    case 'proxy.pick':
      return typeof value['summary'] === 'string' ? value['summary'] : '';
    case 'proxy.probe':
      return `loc=${value['loc'] ?? '?'} ip=${value['ip'] ?? '?'}`;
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

/**
 * 开始下载二进制。
 *
 * **不 await 到装完**，也不进 `busy`：下载是分钟级的，等它返回只会撞上
 * 服务端 15 秒超时；而占住 `busy` 会把其余按钮全禁掉、把轮询也停掉——那样
 * 进度条永远停在第一帧。这里只等"已开始"的回执，进度交给轮询。
 */
async function startInstall() {
  message.value = null;
  try {
    const data = (await invokeService(SERVICE, 'proxy.install')) as {
      started?: boolean;
      note?: string;
    };
    await refresh(true);
    if (data?.started === false) {
      succeed(data.note ?? '已在下载中');
    } else {
      succeed('已开始下载，进度见下方');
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
  const delay = installRunning.value ? POLL_FAST_MS : POLL_SLOW_MS;
  timer = window.setTimeout(async () => {
    // 页面不可见时不打接口——切到别的设置页还继续轮询就是纯浪费。
    // `busy` 时也跳过（那次操作自己有回执，插进去的刷新只会抢锁）。
    if (document.visibilityState === 'visible' && !busy.value) await refresh();
    scheduleNext();
  }, delay);
}

onMounted(() => {
  void refresh(true);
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

    <NeumorphismCard class="proxy-settings__card">
      <div class="proxy-settings__head">
        <span class="proxy-settings__title">运行状态</span>
        <NeumorphismTag :type="runningTagType">{{ runningLabel }}</NeumorphismTag>
      </div>
      <div v-if="loading" class="proxy-settings__muted">读取中…</div>
      <dl v-else-if="status" class="proxy-settings__facts">
        <dt>单元</dt>
        <dd>{{ status.unit.name }}（{{ status.unit.sub_state }}<template v-if="status.unit.main_pid"> · pid {{ status.unit.main_pid }}</template>）</dd>
        <dt>代理地址</dt>
        <dd>{{ status.proxy_url ?? '（未运行，provider 回落环境变量）' }}</dd>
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
        <!-- 下载不占 busy：它是分钟级的，占住会把其余按钮全禁掉、把轮询也停掉。
             靠 `installRunning` 单独挡重复点击。 -->
        <NeumorphismButton :disabled="!!busy || installRunning" @click="startInstall">
          {{ installRunning ? '下载中…' : '下载二进制' }}
        </NeumorphismButton>
        <NeumorphismButton :disabled="!!busy || !canStart" @click="run('同步订阅', 'proxy.refresh')">同步订阅</NeumorphismButton>
        <NeumorphismButton :disabled="!!busy || !status?.unit.running" @click="run('挑节点', 'proxy.pick')">重新挑节点</NeumorphismButton>
        <NeumorphismButton :disabled="!!busy || !status?.unit.running" @click="run('探测', 'proxy.probe')">测试连通性</NeumorphismButton>
        <NeumorphismButton :disabled="!!busy || !canStart" @click="run('启动', 'proxy.start')">启动</NeumorphismButton>
        <NeumorphismButton :disabled="!!busy || !status?.unit.running" @click="run('停止', 'proxy.stop')">停止</NeumorphismButton>
        <NeumorphismButton :disabled="!!busy || !canStart" @click="run('重启', 'proxy.restart')">重启代理</NeumorphismButton>
      </div>
      <!-- 安装进度（2026-12）：install 只负责"开始"，这里回答"到哪了"。
           五个阶段里只有下载的百分比是真实可测的——但后面四步也必须报出来，
           否则 100% 之后界面会僵住，看起来像卡死。 -->
      <div v-if="install && install.state !== 'idle'" class="proxy-settings__install">
        <div class="proxy-settings__install-head">
          <span class="proxy-settings__label">二进制安装</span>
          <NeumorphismTag :type="installTagType">{{ installLabel }}</NeumorphismTag>
        </div>
        <NeumorphismProgress
          v-if="install.state !== 'failed'"
          :model-value="install.percent ?? 0"
          :max="100"
          :indeterminate="install.state === 'running' && install.percent === null"
          variant="primary"
          :size="8"
          show-label
        />
        <div class="proxy-settings__install-meta">
          <span>{{ install.label }}</span>
          <span v-if="install.total !== null">
            {{ formatBytes(install.downloaded) }} / {{ formatBytes(install.total) }}
          </span>
          <span v-else-if="install.downloaded > 0">{{ formatBytes(install.downloaded) }}</span>
          <span v-if="install.bytes_per_sec !== null">{{ formatRate(install.bytes_per_sec) }}</span>
          <span>用时 {{ formatElapsed(install.elapsed_ms) }}</span>
        </div>
        <div v-if="install.error" class="proxy-settings__error">{{ install.error }}</div>
        <div v-else-if="install.state === 'done' && install.path" class="proxy-settings__path">
          {{ install.path }}
        </div>
      </div>
      <div v-if="busy" class="proxy-settings__muted">{{ busy }} 中…（挑节点与同步订阅是分钟级的，请等它返回）</div>
    </NeumorphismCard>

    <NeumorphismDivider />

    <NeumorphismCard class="proxy-settings__card">
      <div class="proxy-settings__head">
        <span class="proxy-settings__title">设置</span>
        <NeumorphismButton v-if="dirty" :disabled="!!busy" @click="save">保存设置</NeumorphismButton>
      </div>
      <div v-if="!draft" class="proxy-settings__muted">读取中…</div>
      <div v-else class="proxy-settings__form">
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
.proxy-settings__card {
  padding: 16px 18px;
}
.proxy-settings__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 12px;
}
.proxy-settings__title {
  font-size: 14px;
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
  font-size: 11px;
  color: var(--nm-text-secondary);
}
.proxy-settings__error {
  color: var(--nm-danger, #d9534f);
}
.proxy-settings__actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.proxy-settings__install {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 14px;
  padding-top: 12px;
  border-top: 1px solid var(--nm-border-subtle, color-mix(in srgb, currentColor 12%, transparent));
}
.proxy-settings__install-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.proxy-settings__install-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  font-size: 11px;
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
  font-size: 11px;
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
  border-radius: 8px;
  font-size: 12px;
  line-height: 1.55;
  word-break: break-word;
}
.proxy-settings__message--ok {
  background: color-mix(in srgb, var(--nm-success, #2e7d32) 12%, transparent);
  color: var(--nm-success, #2e7d32);
}
.proxy-settings__message--error {
  background: color-mix(in srgb, var(--nm-danger, #d9534f) 12%, transparent);
  color: var(--nm-danger, #d9534f);
}
</style>
