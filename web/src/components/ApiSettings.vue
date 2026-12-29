<script setup lang="ts">
//! API 设置页（设置视图的工作区面板）：概览视图（Profiles 列表）+
//! 按需展开的编辑表单（点击「编辑」/「添加 API 服务商」时出现，保存/收起后回到概览）。
//! 由设置视图整页渲染（原为 SettingsModal 弹窗）；样式类复用 styles.css 全局定义。
//!
//! 2026-09-14：「默认」标记与「设为默认」按钮已移除（默认提供商功能去除）——
//! profiles 只是可供 persona 引用的供应商池，不再有"哪个是默认"的概念。

import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import NeumorphismButton from '@echolab-auto/ui-frame/components/NeumorphismButton';
import NeumorphismCard from '@echolab-auto/ui-frame/components/NeumorphismCard';
import NeumorphismChartLine from '@echolab-auto/ui-frame/components/NeumorphismChartLine';
import NeumorphismInput from '@echolab-auto/ui-frame/components/NeumorphismInput';
import NeumorphismProgress from '@echolab-auto/ui-frame/components/NeumorphismProgress';
import NeumorphismSelect from '@echolab-auto/ui-frame/components/NeumorphismSelect';
import NeumorphismTag from '@echolab-auto/ui-frame/components/NeumorphismTag';
import { ChatCopyButton } from '@echolab-auto/ui-frame/chat';
import { state } from '../store';
import { pushToast } from '../state';
import PanelIcon from './PanelIcon.vue';
import {
  alignBalanceSeries,
  alignUsageSeries,
  entryTotals,
  formatMoney,
  formatTokens,
  formatTsLabel,
  latestBalance,
  usageSeries,
} from '../api-metrics';
import { sendCommand, sendPending } from '../connection';
// 供应商通道能力表（**真值在 Core**，见 api-providers.ts 文件头）：
// 这里只做查找与渲染派生，不再自带任何通道清单。
import {
  balanceKindOf,
  categoriesOf,
  specFor,
  specForOrFallback,
  specsInCategory,
} from '../api-providers';
import type { ApiChannelTable, BalanceKind } from '../api-providers';
import type { ApiChannelInfo, ApiQuota, ApiUsageWindow, ReasoningEffort } from '../protocol';

/** 一个 provider 通道要不要走出口代理（与 Core 的 `ProxyMode` 同名三态）。 */
type ProxyMode = 'auto' | 'always' | 'never';

interface ApiProfile {
  name: string;
  provider: string;
  /** 当前选中的模型（这条供应商配置此刻用哪个）。 */
  model: string;
  /**
   * 该供应商**可用的模型清单**（Core 拉取或用户手填）。
   *
   * 空 = 还没拉过、也没手填过——此时模型那一格退化成文本框。这不是异常状态：
   * 离线部署与不提供列表接口的网关永远是空的。
   */
  models?: string[];
  base_url: string;
  api_key_set: boolean;
  thinking: 'enabled' | 'disabled';
  reasoning_effort: ReasoningEffort;
  /** 缺省（老 Core）当 `auto` 看——与 Core 侧 `#[serde(default)]` 同口径。 */
  proxy?: ProxyMode;
}

/**
 * Core 下发的通道能力表（`ApiChannels` 事件；`null` = 老 Core / 还没到）。
 *
 * **面板不认识任何通道名**：9 条通道、4 个大类、哪条读哪些字段、能不能查余额，
 * 全部来自这里。此前是 Panel 里的一份平行清单，与 Core 的 `create_provider`
 * 分支各改各的。
 */
const channelTable = computed<ApiChannelTable | null>(() => state.apiChannels);

/** 表到之前的兜底提示（表单顶部一行，说明为什么模板区是空的）。 */
const tableMissing = computed(() => categoriesOf(channelTable.value).length === 0);

/**
 * 快速模板：按 Core 给的大类分组。
 *
 * 点击模板 = 选中该通道 + 填好 Core 的默认值，因此模板、Provider 下拉、字段
 * 显隐、卡片功能入口始终同源。
 */
const templateGroups = computed(() =>
  categoriesOf(channelTable.value)
    .map((category) => ({
      ...category,
      items: specsInCategory(channelTable.value, category.id),
    }))
    .filter((group) => group.items.length > 0),
);

/**
 * 代理三态的选项（面板文案，不是协议词汇）。
 *
 *
 * `auto` 是默认，语义必须说清楚：**只有 ChatGPT 订阅通道走代理**。用户最常
 * 问的正是"为什么我配了代理 DeepSeek 还是直连"——答案就在这句里。
 */
const PROXY_OPTIONS: Array<{ label: string; value: ProxyMode }> = [
  { label: '自动（仅 ChatGPT 走）', value: 'auto' },
  { label: '总是走代理', value: 'always' },
  { label: '直连（不走代理）', value: 'never' },
];

const THINKING_OPTIONS = [
  { label: '启用', value: 'enabled' },
  { label: '禁用', value: 'disabled' },
];

/**
 * 老 Core 的兜底档位：`ApiChannelInfo.reasoning_options` 没下发时用它。
 *
 * 新 Core 会按通道下发各自能接受的档位（OpenAI 系完整六档 / Anthropic 四档 /
 * DeepSeek 三档）——面板不再自己假设"所有通道都一样"。
 */
const REASONING_FALLBACK: ReasoningEffort[] = ['low', 'high', 'max'];

const api = computed(() => state.api);

/**
 * 乐观值：用户刚选、Core 还没回推的那个名字。
 *
 * 下拉是**受控**组件（`:model-value` 只认 `state.api.active_api`），而它要等
 * Core 回推 `ApiConfigUpdated` 才变。中间这一趟往返里控件会停在旧值上——
 * 用户看到的是"选了没反应，过一会儿才跳"。跨机 Core 更明显。
 *
 * 所以：选择后立刻显示，回推吻合就清掉；3 秒没回（离线 / 被拒）也清掉——
 * 失败不能停在一个根本没生效的选择上。
 */
const optimisticActive = ref<string | null>(null);
let optimisticTimer: number | undefined;

function clearOptimistic() {
  optimisticActive.value = null;
  if (optimisticTimer !== undefined) {
    window.clearTimeout(optimisticTimer);
    optimisticTimer = undefined;
  }
}

watch(
  () => api.value?.active_api ?? '',
  (real) => {
    if (optimisticActive.value !== null && optimisticActive.value === real) clearOptimistic();
  },
);

onUnmounted(clearOptimistic);

/**
 * 当前显示的激活项：乐观值优先，否则用 Core 的真值。
 *
 * 兜底逻辑与 `api-providers` 一致——`active_api` 指向一个已不存在的 profile 时
 * （配置手改过、或另一台 Core 的池不同），退回"不指定"，不要让控件显示一个
 * 选项列表里没有的值（select 会渲染成空白）。
 */
const activeProfile = computed(() => {
  const profiles = api.value?.profiles ?? [];
  const shown = optimisticActive.value ?? api.value?.active_api ?? '';
  if (shown === '') return '';
  return profiles.some((p) => p.name === shown) ? shown : '';
});

const activeProfileOptions = computed(() => [
  // 不标具体 provider/model：事件里的顶层字段是**解析后**的生效值，激活某个
  // profile 时它就等于那个 profile 的值，写进这一项会自相矛盾。
  { label: '顶层默认配置（不指定 profile）', value: '' },
  ...(api.value?.profiles ?? []).map((p) => ({
    label: `${p.name} · ${[p.provider, p.model].filter(Boolean).join(' / ') || '—'}`,
    value: p.name,
  })),
]);

/**
 * 切换全局默认激活项（空串 = 回到顶层默认配置）。
 *
 * 入参类型跟 ui-frame 的 `NeumorphismSelect` 走（`string | number | 数组 |
 * undefined`）：多选取值在这个下拉里不会出现，统一折成字符串再发。
 */
function setActiveProfile(value: string | number | (string | number)[] | undefined) {
  const name = Array.isArray(value) ? String(value[0] ?? '') : String(value ?? '');
  // 只在**明确拒发**（`false`）时放弃乐观值，别让控件显示一个没提交的选择。
  //
  // 判 `=== false` 而不是取反：`sendCommand` 的返回值不是本函数的契约输入
  // （测试里 mock 成 `vi.fn()` 就是 `undefined`），用取反会把"没返回"误判成
  // "发送失败"，乐观值当场被吞——控件还是弹回旧值。
  if (sendCommand({ SwitchApi: { name } }) === false) {
    clearOptimistic();
    return;
  }
  optimisticActive.value = name;
  if (optimisticTimer !== undefined) window.clearTimeout(optimisticTimer);
  optimisticTimer = window.setTimeout(clearOptimistic, 3000);
}

/** 表单状态：none = 概览（默认）；edit = 编辑已有 profile；add = 新增 API 服务商 */

const formMode = ref<'none' | 'edit' | 'add'>('none');
/** 正在编辑的 profile 名（仅 edit 模式；提交用原名） */
const editingProfile = ref<string | null>(null);
/** 编辑模式的名称输入（可改名，2026-10：Core RenameApi；提交时两步走） */
const editName = ref('');
const provider = ref('');
const model = ref('');
const baseUrl = ref('');
const apiKey = ref('');
const thinking = ref<'enabled' | 'disabled'>('enabled');
const reasoning = ref<ReasoningEffort>('max');
/** 这一家走不走代理（默认 auto = 与引入这个开关之前完全一致）。 */
const proxyMode = ref<ProxyMode>('auto');

/** 表单所属大类：决定 Provider 下拉列出哪些通道（与快速模板的分组同源）。 */
const category = ref('gateway');

/** 全部大类（tab 与分组标题的唯一来源）。 */
const categoryTabs = computed(() => categoriesOf(channelTable.value));

/** 当前类别的说明（tab 下方一行，解释"这一类需要什么"）。 */
const currentCategory = computed(
  () => categoryTabs.value.find((c) => c.id === category.value) ?? categoryTabs.value[0] ?? null,
);

/** 当前 provider 的规格（不识别走兜底：字段全可填，绝不把旧配置锁死）。 */
const currentSpec = computed<ApiChannelInfo>(() =>
  specForOrFallback(channelTable.value, provider.value),
);

/**
 * 当前通道可选的推理强度档位。
 *
 * 真值在 Core：`ApiChannelInfo.reasoning_options`。OpenAI 系是完整六档
 * （none / minimal / low / medium / high / max→xhigh）、Anthropic 系四档、
 * DeepSeek 三档。老 Core 不下发该字段时回落到原来的三档。
 */
const reasoningSelectOptions = computed(() => {
  const list: ReasoningEffort[] = currentSpec.value.reasoning_options?.length
    ? currentSpec.value.reasoning_options
    : REASONING_FALLBACK;
  const options: Array<{ label: string; value: ReasoningEffort }> = list.map((value) => ({
    label: value,
    value,
  }));
  // 当前值不在清单里（旧配置写了个该通道不支持的档）→ 补一项，否则受控下拉
  // 会显示成第一个选项，用户看到的和将要保存的不是同一个值。
  if (reasoning.value && !options.some((o) => o.value === reasoning.value)) {
    options.push({ label: `${reasoning.value}（当前）`, value: reasoning.value });
  }
  return options;
});

/**
 * 当前通道的余额能力。
 *
 * 它决定表单/卡片上出现的是「查余额」「查额度」还是没有入口——这正是用户
 * 报的"用订阅时查余额用不了"：ChatGPT 订阅的额度查询一直存在，只是被写死的
 * deepseek 判定挡掉了。
 */
const currentBalanceKind = computed<BalanceKind>(() =>
  balanceKindOf(channelTable.value, provider.value, baseUrl.value),
);

/**
 * 保存后这张卡会有哪个查询入口（在表单里先说清楚）。
 *
 * 用户报障的原话是"用某一类订阅时一些功能比如查余额就无法使用"——真正难查的
 * 不是功能缺失，而是**配完才知道缺**。这句话把预期提前到配置时。
 */
const balanceHint = computed(() => {
  switch (currentBalanceKind.value) {
    case 'money':
      return '这条通道支持查询账户余额（保存后卡片上有「查余额」）。';
    case 'quota':
      return '这条通道查的是订阅配额，不是金额（保存后卡片上有「查额度」）。';
    case 'usage':
      return '这条通道能查多窗口用量（5 小时 / 周 / 月；保存后卡片上有「查用量」）。';
    default:
      return '这条通道没有余额 / 额度接口——卡片上不会出现查询入口。';
  }
});

/** 添加模式的新 profile 名称（仅 add 模式显示） */
const profileName = ref('');
/** 测试中的目标（'' = 默认配置；否则 profile 名）；null = 空闲 */
const testing = ref<string | null>(null);
/** 本次表单展开后是否发起过测试（name → true），防止展示上次展开的旧结果 */
const formTested = ref<Record<string, boolean>>({});

/** 待确认的改名（已发 RenameApi、等待 profiles 出现新名）；null = 无 */
const pendingRename = ref<{ from: string; to: string } | null>(null);
/** 改名时点下的表单字段快照（确认后按新名补发；含 apiKey） */
let pendingFields: {
  provider: string;
  model: string;
  base_url: string;
  api_key: string;
  thinking: 'enabled' | 'disabled';
  reasoning_effort: ReasoningEffort;
  proxy: ProxyMode;
} | null = null;
/** 改名确认超时计时器（失败/无响应时还原表单，避免卡死） */
let renameTimer: ReturnType<typeof setTimeout> | null = null;
/** 改名的本地错误提示（超时等；Core 失败会回 Error 事件自行展示） */
const renameError = ref('');
let formBaseline = '';

/**
 * 保存成功后要自动拉一次模型清单的目标名（null = 无）。
 *
 * 保存点击时记下，等 Core 的 `ApiConfigUpdated` 回播（= 配置已落盘）后再在
 * `watch(api)` 里发 `RefreshApiModels`：提前发的话 Core 的池还没更新，拉到的
 * 可能仍是旧配置。
 */
let pendingModelRefresh: string | null = null;
/** 当前表单字段值（提交载荷）。 */
function currentFormPayload() {
  return {
    provider: provider.value,
    model: model.value,
    base_url: baseUrl.value,
    api_key: apiKey.value,
    thinking: thinking.value,
    reasoning_effort: reasoning.value,
    proxy: proxyMode.value,
  };
}

/** 基线键：只含会随保存提交的字段（apiKey 另行判定——空 = 保持不变）。 */
function baselineKey(p: { provider: string; model: string; base_url: string }): string {
  return JSON.stringify([p.provider, p.model, p.base_url, thinking.value, reasoning.value]);
}

/** 相对表单打开时是否有字段改动（含填了新 key）。 */
function fieldsChangedSinceOpen(): boolean {
  if (apiKey.value.trim() !== '') return true;
  return baselineKey(currentFormPayload()) !== formBaseline;
}

function clearRenamePending() {
  pendingRename.value = null;
  pendingFields = null;
  if (renameTimer) {
    clearTimeout(renameTimer);
    renameTimer = null;
  }
}

/** 编辑中的目标名：改名输入框（trim 后）；空白回退原名（仅展示用）。 */
const editNameTrimmed = computed(() => editName.value.trim());

/** 名称合法性提示（编辑模式：空白 / 与现有 profile 撞名）。 */
const editNameError = computed(() => {
  if (formMode.value !== 'edit') return '';
  const to = editNameTrimmed.value;
  if (!to) return '名称不能为空';
  if (to !== editingProfile.value && (api.value?.profiles ?? []).some((p) => p.name === to)) {
    return `名称「${to}」已存在，请换一个`;
  }
  return '';
});

/** 保存按钮禁用：改名进行中 / 名称非法 / 添加模式未填名。 */
const saveDisabled = computed(() => {
  if (pendingRename.value) return true;
  if (formMode.value === 'add') return !profileName.value.trim();
  if (formMode.value === 'edit') return editNameError.value !== '';
  return true;
});

const formTarget = computed(() => (formMode.value === 'edit' ? (editingProfile.value ?? '') : ''));

const formTitle = computed(() =>
  formMode.value === 'edit'
    ? `编辑 Profile · ${editNameTrimmed.value || editingProfile.value}`
    : '新增 API 服务商',
);

const saveLabel = computed(() =>
  formMode.value === 'edit'
    ? `保存到 ${editNameTrimmed.value || editingProfile.value}`
    : '保存',
);

function fillForm(p: Partial<{
  provider: string;
  model: string;
  base_url: string;
  thinking: 'enabled' | 'disabled';
  reasoning_effort: ReasoningEffort;
  proxy?: ProxyMode;
}>) {
  if (p.provider !== undefined) {
    provider.value = p.provider;
    // 大类必须跟着 provider 走：tab 高亮错类时，Provider 下拉会把当前通道
    // 漏在外面（用户看到"第三方"而配置里其实是 anthropic）。
    category.value = specForOrFallback(channelTable.value, p.provider).category;
  }
  if (p.model !== undefined) model.value = p.model;
  if (p.base_url !== undefined) baseUrl.value = p.base_url;
  if (p.thinking !== undefined) thinking.value = p.thinking;
  if (p.reasoning_effort !== undefined) reasoning.value = p.reasoning_effort;
  if (p.proxy !== undefined) proxyMode.value = p.proxy;
}

/** 展开表单：清空上次测试结果（仅表单视角，不污染概览的列表结果） */
function resetFormResults() {
  formTested.value = {};
}

/** 概览行里的代理标记。`auto` 也要显示——它回答"为什么这家没走代理"。 */
function proxyBadge(profile: ApiProfile): string {
  switch (profile.proxy ?? 'auto') {
    case 'always':
      return '始终走代理';
    case 'never':
      return '直连';
    default:
      return '代理自动';
  }
}

function openEdit(profile: ApiProfile) {
  formMode.value = 'edit';
  editingProfile.value = profile.name;
  editName.value = profile.name;
  profileName.value = '';
  // 有清单就直接给下拉（这就是我们做这次重构的理由）；没有就退回文本框。
  modelManual.value = (profile.models ?? []).length === 0;
  fillForm(profile);
  apiKey.value = '';
  resetFormResults();
  formBaseline = baselineKey(currentFormPayload());
  renameError.value = '';
  clearRenamePending();
  pendingModelRefresh = null;
}

function openAdd() {
  formMode.value = 'add';
  editingProfile.value = null;
  editName.value = '';
  profileName.value = '';
  // 添加模式：默认落到 Core 表里的第一条网关通道（通常就是「第三方 OpenAI
  // 兼容」——最常见的自建网关场景）；老 Core 没有表时留空，由用户手填。
  // 这里不写死通道名：面板不认识任何通道（见 document/dev/frontend-boundary.md）。
  const defaultChannel = specsInCategory(channelTable.value, 'gateway')[0];
  provider.value = defaultChannel?.provider ?? '';
  category.value = defaultChannel?.category ?? 'gateway';
  // 新建的配置还没有清单（供应商刚填，还没拉过），所以是文本框。
  modelManual.value = true;
  model.value = '';
  baseUrl.value = '';
  thinking.value = 'enabled';
  reasoning.value = 'max';
  // 新建默认 `auto`：与 Core 的 `#[serde(default)]` 一致。若沿用上一次
  // 编辑过的 `never`，用户新建时会得到一个"莫名其妙直连"的配置。
  proxyMode.value = 'auto';
  apiKey.value = '';
  resetFormResults();
  formBaseline = baselineKey(currentFormPayload());
  renameError.value = '';
  clearRenamePending();
  pendingModelRefresh = null;
}

function closeForm() {
  formMode.value = 'none';
  editingProfile.value = null;
  editName.value = '';
  profileName.value = '';
  apiKey.value = '';
  renameError.value = '';
  clearRenamePending();
}

/**
 * 选中一个通道：切大类 + 写入该通道的默认值。
 *
 * 模板按钮与 Provider 下拉共用这**一条**路径。它们此前是两份各自硬编码的
 * 预设（`TEMPLATES` 与 `applyProviderPreset`），已经漂移——下拉里缺
 * `anthropic` / `ollama`，模板里却有，于是"选了却没选中"。
 */
function selectSpec(spec: ApiChannelInfo) {
  category.value = spec.category;
  provider.value = spec.provider;
  // 换了通道 = 换了清单来源，旧清单不再适用 → 回到文本框 + 模板默认名。
  modelManual.value = true;
  model.value = spec.defaults.model;
  baseUrl.value = spec.defaults.base_url;
  thinking.value = spec.defaults.thinking;
  reasoning.value = spec.defaults.reasoning_effort;
  // 切到不读密钥的通道时清掉已输入的 key：界面上已经看不到它了，留着会让人
  // 以为仍然生效（保存时还会原样写进配置）。
  if (!spec.api_key.used) apiKey.value = '';
}

/** 快速模板点击。 */
function applyTemplate(spec: ApiChannelInfo) {
  selectSpec(spec);
}

// ── 联邦分布式供应商共享（2026-10）：从节点导入 ──
// 流程：选 peer → RequestRemoteApiProfiles → Core 经 Query(ApiProfiles)
// 拉远端**脱敏**池 → RemoteApiProfiles 事件存 state.remoteApiProfiles
// → 这里列出 → 「导入」把 provider/model/base_url 预填进添加表单
// （api_key 明文永不过线——用户在本机补填后保存）。

/** 在线的联邦 peer 名列表（联邦页数据；本机 'local' 不算远端）。 */
const federatedPeers = computed(() => {
  const peers = state.federation?.peers ?? [];
  return peers.filter((p) => p.link === 'Online').map((p) => p.name);
});

const importPeer = ref('');
/** 该 peer 最近一次查询结果（state.remoteApiProfiles）。 */
const remotePool = computed(() => (importPeer.value ? state.remoteApiProfiles[importPeer.value] : undefined));
const remoteLoading = ref(false);

function queryRemoteProfiles() {
  if (!importPeer.value) return;
  remoteLoading.value = true;
  sendPending(
    { RequestRemoteApiProfiles: { peer: importPeer.value } },
    'api:remote-profiles',
  );
}

// 查询结果到达（事件写入 state）即结束加载态
watch(remotePool, () => {
  remoteLoading.value = false;
});

/** 把远端条目预填进「添加 API 服务商」表单（key 留空待补）。 */
function importFromRemote(entry: import('../protocol').RemoteApiProfileEntry) {
  openAdd();
  profileName.value = entry.name;
  fillForm({
    provider: entry.provider,
    model: entry.model,
    base_url: entry.base_url,
    thinking: (entry as { thinking?: 'enabled' | 'disabled' }).thinking,
    reasoning_effort: (entry as { reasoning_effort?: ReasoningEffort }).reasoning_effort,
  });
  // 提示 key 需本机补填（远端只回了 key_set 布尔）
  if (!entry.key_set) {
    // 远端自己也没配 key——原样导入也无妨（用户会看到同样的 key 缺失态）
  }
}

/**
 * Provider 下拉变更。
 *
 * 三条分支：已知通道 → 与点模板同一条路径（`selectSpec`）；未识别的旧 provider
 * → 只改名字、**不动**用户手填的地址与模型（猜不出来就不猜）；已识别的
 * 中转站同理走 `selectSpec`（它的默认值本来就是空的）。
 */
function onProviderChange(value: string | number | (string | number)[] | undefined) {
  const v = String(value ?? '');
  const spec = specFor(channelTable.value, v);
  if (!spec) {
    // 旧配置里的未知 provider（`claude` / `moonshot-coding` 之类会被 specFor 归
    // 一到主名，所以这里真的是"表外"）：只切名字，别覆盖已填字段。
    provider.value = v;
    return;
  }
  selectSpec(spec);
}

/**
 * 切换大类：当前通道不属于新类时，落到该类第一个通道。
 *
 * 不无条件重设 provider：用户可能只是点开 tab 看一眼，把他填好的 DeepSeek
 * 配置换成 OpenAI 默认值会很恼人。
 */
function selectCategory(id: string) {
  category.value = id;
  const specs = specsInCategory(channelTable.value, id);
  if (!specs.length) return;
  if (specs.some((spec) => spec.provider === provider.value)) return;
  selectSpec(specs[0]);
}

// ── ChatGPT 订阅登录（2026-11）──────────────────────────────────────
//
// 登录由 Core 发起（它必须自己绑 1455 收回调），面板只负责：拉状态、显示
// URL、在用户点「登录」时发一条命令。**不在浏览器侧做 OAuth**——那会拿到
// 一份只在这台浏览器里有效的令牌，而真正要用的进程在 Core 那边。

const chatgptLogin = computed(() => state.chatgptLogin);
const chatgptStatus = computed(() => state.chatgptLogin.status);

// 登录结束后清空手工输入：留着会让用户以为还得再点一次。
watch(
  () => state.chatgptLogin.pending,
  (pending, was) => {
    if (was && !pending) {
      manualCode.value = '';
      manualSubmitted.value = false;
    }
  },
);
/**
 * 当前表单在编辑 ChatGPT 订阅类供应商。
 *
 * 读能力表的 `login` 字段而不是比对 provider 名：别名 `chatgpt`（旧配置里
 * 存在）同样需要登录块，硬比 `'openai-chatgpt'` 会让它静默缺失。
 */
const isChatGptProvider = computed(() => currentSpec.value.login === 'chatgpt');

function startChatGptLogin() {
  // 命令无载荷：线格式是裸字符串。写成 `{ StartChatGptLogin: {} }` 会让
  // Core 反序列化失败并**静默丢帧**（ProDocRoots 踩过同一个坑）。
  sendCommand('StartChatGptLogin');
}

function cancelChatGptLogin() {
  sendCommand('CancelChatGptLogin');
}

function requestChatGptStatus() {
  sendCommand('RequestChatGptStatus');
}

/**
 * 局域网访问时该在本机跑的那条 SSH 隧道命令。
 *
 * 用 `location.hostname` 而不是写死 localhost：用户从局域网访问面板时，
 * 那个 hostname 就是他实际能连到 Core 机器的地址，直接填进示例最不容易出错。
 */
const lanTunnelHint = computed(() => {
  const host =
    typeof window !== 'undefined' && window.location.hostname
      ? window.location.hostname
      : '<core-host>';
  return `ssh -N -L 1455:127.0.0.1:1455 ${host}`;
});

/**
 * 手工提交授权码（局域网 / 远程部署的主要路径）。
 *
 * 回调固定打 `localhost:1455`，而 `localhost` 是**浏览器那台机器**。用户从
 * 另一台机器登录时，页面会显示「无法访问此页面」——但地址栏里已经带着
 * `code` 与 `state`。把整条 URL 粘回来就能完成登录，不需要隧道、不需要改
 * 监听地址（`gh auth login` 这类 CLI 也是这个做法）。
 */
const manualCode = ref('');
/** 提交过之后保持输入框可见（失败时用户要重贴，不能让内容消失）。 */
const manualSubmitted = ref(false);

function submitManualCode() {
  const input = manualCode.value.trim();
  if (!input) return;
  manualSubmitted.value = true;
  sendCommand({ SubmitChatGptLoginCode: { input } });
}

/** 打开授权 URL（新标签页）。 */
function openChatGptAuthUrl() {
  const url = chatgptLogin.value.url;
  if (!url) return;
  window.open(url, '_blank', 'noopener,noreferrer');
}

/** 复制授权 URL：远程部署时用户要把链接拷到自己的浏览器。 */
async function copyChatGptAuthUrl() {
  const url = chatgptLogin.value.url;
  if (!url) return;
  try {
    await navigator.clipboard.writeText(url);
    pushToast(state, '授权链接已复制', 'success');
  } catch {
    pushToast(state, '复制失败，请手动选中链接', 'error');
  }
}

// 进入设置页拉一次状态；切到该 provider 时再拉一次（用户可能刚在别处登录）。
onMounted(() => {
  requestChatGptStatus();
  // 通道能力表：设置页一打开就拉一次（Core 的静态知识，只在打开时取）。
  sendCommand('QueryApiChannels');
  // 模型清单：进设置页自动给每条可刷新的 profile 拉一次（2026-12 用户要求）。
  autoRefreshModels();
  // 用量窗口（`usage` 能力）：同样进设置页自动查一次（通道表到达后再试一次）。
  autoQueryUsage();
});
watch(channelTable, () => autoQueryUsage());
watch(isChatGptProvider, (chatgpt) => {
  if (chatgpt) requestChatGptStatus();
});

/**
 * Provider 下拉：**只列当前大类下的通道**。
 *
 * 此前是一张固定的 7 项表，其中缺 `anthropic` / `ollama`（快速模板里有），
 * 于是选这两类后下拉显示回退成"第三方"、与真实保存值不一致。现在下拉由能力表
 * 按大类派生，模板、下拉、字段显隐不会再分叉。
 */
const providerSelectOptions = computed(() => {
  const options = specsInCategory(channelTable.value, category.value).map((spec) => ({
    label: spec.label,
    value: spec.provider,
  }));
  // 当前值不在本类里（编辑旧配置时切过大类、或 provider 名在表外）→ 补一项，
  // 否则下拉框会显示成第一个选项，用户看到的和将要保存的不是同一个东西。
  if (provider.value && !options.some((o) => o.value === provider.value)) {
    options.push({
      label: `${specForOrFallback(channelTable.value, provider.value).label}（当前）`,
      value: provider.value,
    });
  }
  return options;
});

const providerSelectValue = computed(() =>
  providerSelectOptions.value.some((o) => o.value === provider.value)
    ? provider.value
    : (providerSelectOptions.value[0]?.value ?? ''),
);

/** 概览视角的测试结果（读 store 缓存，常驻显示） */
function testResultOf(name: string) {
  return state.apiTests[name] ?? null;
}

/** 表单视角的测试结果：仅显示本次展开后测试过的（防旧结果） */
function formResultOf() {
  const name = formTarget.value;
  if (!formTested.value[name]) return null;
  return state.apiTests[name] ?? null;
}

// ── 模型清单（2026-12：一条配置 = 一个供应商，模型是它下面的维度）──
//
// ## 为什么不是"模型输入框旁边加个下拉"
//
// 用户报障是"换模型要复制整条配置"，所以模型这一格必须能**在不碰密钥/端点的
// 前提下**换掉。清单来自 Core（`RefreshApiModels` → `ApiModels` / 池里的
// `profiles[].models`），面板不认识任何模型名。
//
// ## 三种状态
//
// | 清单 | 当前值在清单里 | 界面 |
// |---|---|---|
// | 空 | — | 文本框（还没拉过 / 这家没有列表接口） |
// | 非空 | 在 | 下拉 |
// | 非空 | 不在 | 下拉 + 首项「当前值（不在清单里）」——不能让配置值显示成空 |
//
// 手动输入永远可选（下拉里第一项「手动输入…」）：上游可能刚上线一个还没进
// 列表的型号，硬拦会把用户锁死在自己配过的旧清单里。

/** 正在编辑的 profile 的原始条目（清单来源）。 */
const editingEntry = computed<ApiProfile | null>(() => {
  if (formMode.value !== 'edit' || !editingProfile.value) return null;
  return (api.value?.profiles ?? []).find((p) => p.name === editingProfile.value) ?? null;
});

/** 这一格可用的模型清单（空 = 退化成文本框）。 */
const formModelOptions = computed<string[]>(() => editingEntry.value?.models ?? []);

/** 用户主动切到「手动输入」；换一个 profile 编辑时重置。 */
const modelManual = ref(false);

/** 是否用下拉（有清单 + 没切到手动）。 */
const modelUseList = computed(() => !modelManual.value && formModelOptions.value.length > 0);

/** 下拉选项：当前值不在清单里时补一项（否则控件显示空，像配置丢了）。 */
const modelSelectOptions = computed(() => {
  const list = formModelOptions.value;
  const options = list.map((m) => ({ label: m, value: m }));
  const current = model.value.trim();
  if (current && !list.includes(current)) {
    options.unshift({ label: `${current}（当前值，不在清单里）`, value: current });
  }
  return options;
});

/** 正在刷新模型清单的目标；null = 空闲。 */
const refreshingModels = ref<string | null>(null);

/** 最近一次刷新失败的原因（成功清空）。 */
const modelRefreshError = computed(() => {
  const target = formTarget.value;
  return state.apiModelRefreshes[target]?.error ?? '';
});

/**
 * 要不要显示「刷新模型」。
 *
 * 两个条件：
 * - 目标必须是**已存在**的配置（新建的还没落盘，没有名字可刷）；
 * - 这条通道必须**提供列表接口**（来自 Core 的通道能力表）：ChatGPT 订阅的
 *   模型由订阅档位决定，让人点了再看到一句报错，不如一开始就不给按钮。
 *
 * 表还没到（老 Core）时按"支持"处理——那时按钮点了会拿到 Core 的一句说明，
 * 与引入这个标志位之前的行为一致。
 */
const canRefreshModels = computed(() => {
  if (formMode.value !== 'edit' || !editingProfile.value) return false;
  const spec = specFor(channelTable.value, provider.value);
  // `!== false` 而不是 `=== true`：缺字段（老 Core / 老帧）按"支持"处理。
  // 反过来会让标志位一漏就给不出入口，而"支持列模型"是绝大多数通道的事实。
  return spec ? spec.supports_model_list !== false : true;
});

/**
 * 请 Core 重新拉一次这家供应商的模型清单。
 *
 * 只发命令，等 `ApiModels` 事件回来解除 loading——**不在前端自己拼请求**：
 * 每种通道的列表端点、认证头、响应形状都在 Core 里（`providers::models`），
 * 面板抄一份就是第二份真相（此前"通道能力表"已经因此搬过一次）。
 */
function refreshModels() {
  if (!canRefreshModels.value || refreshingModels.value !== null) return;
  const name = editingProfile.value ?? '';
  refreshingModels.value = name;
  modelRefreshError.value; // 触碰一下让 lint 知道它在模板里被读
  sendCommand({ RefreshApiModels: { name } });
}

/**
 * 这条 profile 能不能拉模型清单（与「刷新模型列表」按钮同口径）。
 *
 * 两个条件：通道提供列表接口（Core 的通道能力表），以及需要密钥的通道已填
 * 密钥。表还没到（老 Core / 首帧）按"支持"处理，与 `canRefreshModels` 一致。
 */
function canListModelsFor(profile: { provider: string; api_key_set: boolean }): boolean {
  const spec = specFor(channelTable.value, profile.provider);
  if (spec && spec.supports_model_list === false) return false;
  if (spec && spec.api_key?.used === false) return true; // 不需要密钥（如 Ollama）
  return profile.api_key_set;
}

/**
 * 自动拉一次模型清单（2026-12 用户要求）：进设置页时给每条可刷新的 profile
 * 各拉一次；保存某条配置后也给它拉一次。
 *
 * 只发命令、不在这里等结果：成功随 `ApiProfilesUpdated` 进池，失败落
 * `ApiModels.error`（与手动刷新同一条路）。
 */
function autoRefreshModels(names?: string[]) {
  const profiles = state.api?.profiles ?? [];
  const targets = names ?? profiles.map((p) => p.name);
  for (const name of targets) {
    const profile = profiles.find((p) => p.name === name);
    if (!profile || !canListModelsFor(profile)) continue;
    sendCommand({ RefreshApiModels: { name } });
  }
}

// 结果到达（无论成败）→ 解除 loading。成功时清单已随 `ApiProfilesUpdated`
// 进池，`formModelOptions` 会自动变成新值（无需在这里拷贝）。
watch(
  () => (refreshingModels.value !== null ? state.apiModelRefreshes[refreshingModels.value] : undefined),
  (record, previous) => {
    if (refreshingModels.value === null) return;
    // 成功是「删掉记录」，所以 previous 存在而 record 消失也算到达。
    if (record !== previous) refreshingModels.value = null;
  },
);

// 兜底：离线 / Core 不回事件时不能永远转圈（与 `runTest` 同一约定）。
watch(refreshingModels, (target) => {
  if (target === null) return;
  setTimeout(() => {
    if (refreshingModels.value === target) refreshingModels.value = null;
  }, 12000);
});

/** 切到手动输入（保留下拉里选中的值作为起点）。 */
function useManualModel() {
  modelManual.value = true;
}

/** 切回下拉（当前值若不在清单外，会被保留成补的那一项）。 */
function useListedModel() {
  modelManual.value = false;
}

function runTest(name: string) {
  // 加载态互斥：一次只能测试一个目标
  if (testing.value !== null && testing.value !== name) return;
  testing.value = name;
  if (formMode.value !== 'none') formTested.value[name] = true;
  sendCommand({ TestApi: { name } });
}

// 测试结果到达（ApiTestResult）→ 解除加载态。
// 跟踪当前目标的结果字段：reducer 原地深变异（引用不变），deep 或按字段跟踪才能触发。
watch(
  () => (testing.value !== null ? state.apiTests[testing.value] : undefined),
  (val) => {
    if (val) testing.value = null;
  },
);

/** 查余额中的目标（'' = 默认配置；否则 profile 名）；null = 空闲 */
const balanceLoading = ref<string | null>(null);

/**
 * 某个 profile 的余额能力（决定卡片上出现「查余额」「查额度」还是不显示）。
 *
 * 读能力表而不是写死 `provider === 'deepseek'`：正是那条硬判定把 ChatGPT 订阅
 * 的额度查询（Core 一直支持，见 `chatgpt_quota_summary`）挡在了界面之外。
 */
function balanceKindFor(profile: ApiProfile): BalanceKind {
  return balanceKindOf(channelTable.value, profile.provider, profile.base_url);
}

/** 余额 / 额度 / 用量入口的按钮文案（订阅通道查的是配额或用量，不是钱）。 */
function balanceButtonLabel(kind: BalanceKind): string {
  if (kind === 'quota') return '查额度';
  if (kind === 'usage') return '查用量';
  return '查余额';
}

/** 未查询时的占位文案（按能力类型）。 */
function balancePlaceholder(kind: BalanceKind): string {
  if (kind === 'quota') return '额度未查询';
  if (kind === 'usage') return '用量未查询';
  return '余额未查询';
}

/**
 * 卡片上的字段摘要：**只列该通道真的会生效的字段**。
 *
 * 此前恒定打印「思考 / 推理」——ChatGPT 订阅与 Ollama 上这两项根本不读，
 * 显示出来等于骗用户"我配了它"。
 */
function fieldSummary(profile: ApiProfile): string {
  const spec = specForOrFallback(channelTable.value, profile.provider);
  const parts: string[] = [];
  if (spec.thinking.used) {
    parts.push(`思考 ${profile.thinking === 'enabled' ? '启用' : '禁用'}`);
  }
  if (spec.reasoning.used) parts.push(`推理 ${profile.reasoning_effort}`);
  parts.push(proxyBadge(profile));
  return parts.join(' · ');
}

// ── 余额 / 用量图表（近 7 天；`ApiMetrics` 事件）──
// 数据来源：Core 本地积累（余额按周期快照 + 每次 LLM 调用的 token 用量）。
// 挂载时拉全量、每 5 分钟自动刷新；手动查余额成功后刷新该目标（新快照即入图）。

/** 指标加载态（刷新按钮用） */
const metricsLoading = ref(false);

function fetchMetrics(name = '') {
  metricsLoading.value = true;
  sendPending({ QueryApiMetrics: { name } }, 'api:metrics');
}

// 指标数据到达（reducer 逐目标覆盖）→ 清除加载态。
watch(
  () => state.apiMetrics,
  () => {
    metricsLoading.value = false;
  },
  { deep: true },
);

let metricsRefreshTimer: number | null = null;
onMounted(() => {
  fetchMetrics('');
  metricsRefreshTimer = window.setInterval(() => fetchMetrics(''), 5 * 60 * 1000);
});
onUnmounted(() => {
  if (metricsRefreshTimer !== null) {
    window.clearInterval(metricsRefreshTimer);
    metricsRefreshTimer = null;
  }
});

// 连接建立（含断线重连）时刷新一次：首挂载的握手期请求走全局暂存队列，
// 重连恢复走这里（与 ShellList 等面板同一模式）。
watch(
  () => state.connected,
  (connected) => {
    if (connected) {
      fetchMetrics('');
      // 首挂载的握手期请求会走全局暂存队列；重连恢复走这里（同一模式）。
      sendCommand('QueryApiChannels');
    }
  },
);

/** 币种（优先最近快照，其次手动查询结果；缺省 CNY） */
function currencyOf(name: string): string {
  return (
    latestBalance(state.apiMetrics[name])?.currency || state.apiBalances[name]?.currency || 'CNY'
  );
}

/**
 * 余额 / 额度展示文本：手动查询结果优先；否则最近快照；都无 = 空。
 *
 * 订阅配额通道（`openai-chatgpt`）**不用金额格式**：它的 `total` 是"已用
 * 百分比"、`currency` 是套餐名——历史遗留的借位。有 `quota` 明细时按明细
 * 拼一行（百分比 / 窗口 / 重置 / 重置卡），没有时退回 Core 给的人话摘要。
 */
function balanceText(name: string): string {
  const b = state.apiBalances[name];
  if (b) {
    if (!b.ok) return b.message;
    if (b.usage_windows?.length) return usageWindowsLine(b.usage_windows);
    if (b.quota) return quotaLine(b.quota);
    return formatMoney(Number(b.total) || 0, b.currency);
  }
  const snap = latestBalance(state.apiMetrics[name]);
  return snap ? formatMoney(snap.total, snap.currency || 'CNY') : '';
}

// ── 多窗口用量（`usage` 能力：OpenCode Go 的 5 小时 / 周 / 月窗口）──

/** 最近一次用量查询的窗口列表（失败 / 没查过 = 空数组）。 */
function usageWindowsOf(name: string): ApiUsageWindow[] {
  const b = state.apiBalances[name];
  return b?.ok ? (b.usage_windows ?? []) : [];
}

/** 窗口的短标签：上游 id → 常见说法；未知原样显示。 */
function usageWindowLabel(id: string): string {
  switch (id) {
    case 'rolling':
      return '5 小时';
    case 'weekly':
      return '本周';
    case 'monthly':
      return '本月';
    default:
      return id;
  }
}

/** 进度条配色：触顶 / 满格红，≥80% 黄，其余主色。 */
function usageWindowVariant(w: ApiUsageWindow): 'primary' | 'warning' | 'error' {
  if (w.reached || w.used_percent >= 100) return 'error';
  if (w.used_percent >= 80) return 'warning';
  return 'primary';
}

/**
 * 当前时刻（Unix 秒）。倒计时按它对 `reset_at` 现算——查询结果里那份
 * `reset_after_seconds` 是**查询那一刻**的快照，放一会儿就旧了。
 * 每 30 秒走一格（见 `USAGE_TICK_MS` 的定时器），分钟精度够用。
 */
const usageNowSec = ref(Math.floor(Date.now() / 1000));

/** 窗口距重置还剩多少秒：优先用绝对时间 `reset_at` 现算；上游没给时退回快照数。 */
function usageWindowRemaining(w: ApiUsageWindow): number {
  if (w.reset_at > 0) return Math.max(0, w.reset_at - usageNowSec.value);
  return Math.max(0, w.reset_after_seconds);
}

/** 窗口的重置倒计时长句（「2 小时 51 分后重置」）：tooltip 用。 */
function usageWindowResetText(w: ApiUsageWindow): string {
  const remaining = usageWindowRemaining(w);
  if (remaining > 0) return `${quotaCountdown(remaining)}后重置`;
  // 时间点已过但新数据还没到（自动重查马上会补）：别显示「0 分后重置」。
  if (w.reset_at > 0) return '即将重置';
  return '';
}

/**
 * 行内倒计时的紧凑写法（day / h / min，排在百分比后面省空间）：
 * `3day 12h 5min` / `4h 37min` / `37min` / `2h`。零的单位省略；满 24 小时
 * 折成 day——`164h` 这种写法没人能一眼换算成「差 6 天」。分钟向上取整：
 * 剩 1 秒也显示 `1min`。
 */
function usageWindowResetShort(w: ApiUsageWindow): string {
  const remaining = usageWindowRemaining(w);
  if (remaining > 0) {
    const totalMinutes = Math.ceil(remaining / 60);
    const days = Math.floor(totalMinutes / 1440);
    const hours = Math.floor((totalMinutes % 1440) / 60);
    const minutes = totalMinutes % 60;
    const parts: string[] = [];
    if (days > 0) parts.push(`${days}day`);
    if (hours > 0) parts.push(`${hours}h`);
    if (minutes > 0) parts.push(`${minutes}min`);
    return parts.join(' ');
  }
  // 时间点已过但新数据还没到（自动重查马上会补）。
  if (w.reset_at > 0) return '即将重置';
  return '';
}

/** 单行窗口的 tooltip：百分比 + 是否触顶 + 重置倒计时。 */
function usageWindowTitle(w: ApiUsageWindow): string {
  const reset = usageWindowResetText(w);
  const parts = [`${usageWindowLabel(w.id)}已用 ${w.used_percent}%`];
  if (w.reached) parts.push('已达上限');
  if (reset) parts.push(reset);
  return parts.join(' · ');
}

/** 三窗口的无进度条摘要（退化形态；`balanceText` 的 usage 分支用）。 */
function usageWindowsLine(windows: ApiUsageWindow[]): string {
  return windows.map((w) => `${usageWindowLabel(w.id)} ${w.used_percent}%`).join(' · ');
}

/**
 * 订阅配额的一行摘要（面板侧格式化）。
 *
 * 为什么不直接用 Core 的 `message`：那是**日志口径**（带"ChatGPT 订阅
 * prolite 已用"这种前缀，一屏只能塞一条）。卡片上要的是短句，且要能被
 * 单行截断（`text-overflow: ellipsis`）——前缀越长，真正有用的"重置卡"越
 * 容易被截掉。所以数值归这里拼，`message` 留作 tooltip（完整版）。
 */
function quotaLine(quota: ApiQuota): string {
  const window =
    quota.window_seconds >= 86400
      ? `${Math.round(quota.window_seconds / 86400)} 天窗口`
      : quota.window_seconds > 0
        ? `${Math.round(quota.window_seconds / 3600)} 小时窗口`
        : '';
  // 倒计时比绝对时间有用（"还有多久能用上"是用户真正关心的），两者都给。
  const reset =
    quota.reset_after_seconds > 0
      ? `${quotaCountdown(quota.reset_after_seconds)}后重置`
      : quota.reset_at > 0
        ? `${formatTsLabel(quota.reset_at * 1000)} 重置`
        : '';
  const cards =
    quota.reset_credits > 0
      ? quota.applicable_reset_credits === quota.reset_credits
        ? `重置卡 ${quota.reset_credits} 张`
        : `重置卡 ${quota.reset_credits} 张（可用 ${quota.applicable_reset_credits} 张）`
      : '无重置卡';
  const extras: string[] = [];
  if (quota.unlimited) extras.push('不限量');
  if (quota.has_credits && quota.credits_balance && quota.credits_balance !== '0') {
    extras.push(`付费余额 ${quota.credits_balance}`);
  }
  if (quota.spend_control_reached) extras.push('已达消费上限');
  return [
    `已用 ${quota.used_percent}%`,
    window,
    reset,
    cards,
    ...extras,
  ]
    .filter(Boolean)
    .join(' · ');
}

/** 秒 → "3 天 2 小时" / "8 小时 22 分" / "14 分"。 */
function quotaCountdown(seconds: number): string {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (hours >= 24) return `${Math.floor(hours / 24)} 天 ${hours % 24} 小时`;
  if (hours > 0) return `${hours} 小时 ${minutes} 分`;
  return `${minutes} 分`;
}

/** 余额状态：ok = 有值（查询结果或快照）；fail = 失败（展示错误文本样式） */
function balanceState(name: string): 'ok' | 'fail' | '' {
  const b = state.apiBalances[name];
  if (b) return b.ok ? 'ok' : 'fail';
  return latestBalance(state.apiMetrics[name]) ? 'ok' : '';
}

/** 余额行 tooltip：查询消息优先，否则快照时间 */
function balanceTitle(name: string): string {
  const b = state.apiBalances[name];
  if (b?.message) return b.message;
  const snap = latestBalance(state.apiMetrics[name]);
  return snap ? `快照 ${formatTsLabel(snap.ts_ms)}` : '';
}

/** 充值 / 赠送分账行（有数据才显示） */
function balanceSubText(name: string): string {
  const b = state.apiBalances[name];
  const snap = latestBalance(state.apiMetrics[name]);
  const granted = b?.granted ?? (snap ? String(snap.granted) : undefined);
  const topped = b?.topped_up ?? (snap ? String(snap.topped_up) : undefined);
  if (granted === undefined && topped === undefined) return '';
  const currency = currencyOf(name);
  return `充值 ${formatMoney(Number(topped) || 0, currency)} · 赠送 ${formatMoney(Number(granted) || 0, currency)}`;
}

function queryBalance(name: string) {
  // 加载态互斥：一次只能查询一个目标
  if (balanceLoading.value !== null && balanceLoading.value !== name) return;
  balanceLoading.value = name;
  sendCommand({ QueryApiBalance: { name } });
}

// 用量窗口（`usage` 能力的通道）：进设置页自动查一次，卡片上直接有数，不必先
// 点「查用量」。通道表是异步到的（QueryApiChannels）——拿到表后才知道谁能查，
// 所以表到达时也要再试一次；profile 清单晚到（刷新页面时首帧还没有 state.api）
// 也要补一次。每个 profile 每次挂载只自动发一次「首查」。
const autoUsageRequested = new Set<string>();
function autoQueryUsage() {
  for (const profile of usageProfiles()) {
    if (autoUsageRequested.has(profile.name)) continue;
    autoUsageRequested.add(profile.name);
    sendCommand({ QueryApiBalance: { name: profile.name } });
  }
}

/** 能查多窗口用量的 profile（`usage` 能力：OpenCode Go）。 */
function usageProfiles() {
  return (state.api?.profiles ?? []).filter((p) => balanceKindFor(p) === 'usage');
}

// 常驻自动刷新（2026-12 用户要求：不点「查用量」也会自动查）：
// - 每 60 秒重查一次（页面不可见时跳过——切走 / 锁屏时不白打网络）；
// - 回到前台（visibilitychange）立刻补一次，不必等下一个整分钟；
// - 倒计时每 30 秒走一格（`usageNowSec`），按 reset_at 现算「X 小时 Y 分后重置」。
const USAGE_REFRESH_MS = 60_000;
const USAGE_TICK_MS = 30_000;

function refreshUsageWindows() {
  if (document.visibilityState !== 'visible') return;
  for (const profile of usageProfiles()) {
    sendCommand({ QueryApiBalance: { name: profile.name } });
  }
}

function onUsageVisibilityChange() {
  if (document.visibilityState === 'visible') refreshUsageWindows();
}

let usageRefreshTimer: number | null = null;
let usageTickTimer: number | null = null;
onMounted(() => {
  usageRefreshTimer = window.setInterval(refreshUsageWindows, USAGE_REFRESH_MS);
  usageTickTimer = window.setInterval(() => {
    usageNowSec.value = Math.floor(Date.now() / 1000);
  }, USAGE_TICK_MS);
  document.addEventListener('visibilitychange', onUsageVisibilityChange);
});
onUnmounted(() => {
  if (usageRefreshTimer !== null) window.clearInterval(usageRefreshTimer);
  if (usageTickTimer !== null) window.clearInterval(usageTickTimer);
  document.removeEventListener('visibilitychange', onUsageVisibilityChange);
});

// profile 清单晚到 / 新增（保存新配置、切到另一台 Core）→ 给新来的补一次首查。
watch(
  () => (state.api?.profiles ?? []).map((p) => p.name).join('\n'),
  () => autoQueryUsage(),
);

// 余额结果到达 → 解除加载态；成功则刷新该目标指标（新快照即时进图）。
watch(
  () => (balanceLoading.value !== null ? state.apiBalances[balanceLoading.value] : undefined),
  (val) => {
    if (val) {
      const name = balanceLoading.value;
      balanceLoading.value = null;
      if (val.ok && name !== null) fetchMetrics(name);
    }
  },
);

// ── 卡片小图 ──

/** 该 profile 是否有可展示的图表数据（余额 ≥ 2 点或有用量） */
/**
 * 近 7 天是否有用量数据（有才显示摘要行）。
 *
 * 卡片上**不再画图**（2026-12 用户要求）：曲线在数据稀疏时是一条平线或
 * 空框——占一屏高度却不传达任何信息，而"近 7 天用了多少"本身一个数字就说完了。
 * 判断沿用 series 的口径：`usage` 里有点才算有数据。
 */
function hasUsageData(name: string): boolean {
  const entry = state.apiMetrics[name];
  if (!entry) return false;
  return usageSeries(entry).length > 0;
}

/** 用量行标题：近 7 天 tokens 总量 + 估算费用 */
function usageLabel(name: string): string {
  const entry = state.apiMetrics[name];
  if (!entry) return '用量 · 近 7 天';
  const totals = entryTotals(entry);
  const cost = totals.cost != null ? ` · 约 ${formatMoney(totals.cost, totals.currency)}` : '';
  return `用量 · 近 7 天 ${formatTokens(totals.tokens)} tokens${cost}`;
}

/** 用量 tooltip 格式化（K/M 缩写） */
function tokenFmt(value: number): string {
  return formatTokens(value);
}

// ── 总览对比图（近 7 天；多 profile，公共时间桶轴）──

const metricsEntries = computed(() => Object.values(state.apiMetrics));
const overviewBalance = computed(() => alignBalanceSeries(metricsEntries.value));
const overviewUsage = computed(() => alignUsageSeries(metricsEntries.value));
const overviewEmpty = computed(
  () => overviewBalance.value.length === 0 && overviewUsage.value.length === 0,
);

/** 总览余额 tooltip：series 名 = profile 名（空名显示为「默认」） */
function overviewBalanceFmt(value: number, seriesName: string): string {
  const key = seriesName === '默认' ? '' : seriesName;
  return formatMoney(value, currencyOf(key));
}

/** 保存：编辑模式存回 profile（改名则两步提交）；添加模式以名称为准新建/覆盖 */
function sendUpdate(name: string, fields: ReturnType<typeof currentFormPayload>) {
  sendCommand({
    UpdateApiConfig: {
      name,
      provider: fields.provider,
      model: fields.model,
      base_url: fields.base_url,
      api_key: fields.api_key,
      thinking: fields.thinking,
      reasoning_effort: fields.reasoning_effort,
      proxy: fields.proxy,
    },
  });
}

function saveForm() {
  if (formMode.value === 'add') {
    const name = profileName.value.trim();
    if (!name) return;
    pendingModelRefresh = name;
    sendUpdate(name, currentFormPayload());
    apiKey.value = '';
    // 保存成功（core 回推 ApiConfigUpdated）后由下方 watch 收起表单
    return;
  }
  if (formMode.value !== 'edit') return;

  const from = editingProfile.value ?? '';
  const to = editNameTrimmed.value;
  if (!to) return;
  if (to === from) {
    // 未改名：原单步保存语义。
    pendingModelRefresh = from;
    sendUpdate(from, currentFormPayload());
    apiKey.value = '';
    return;
  }

  // 改名：两步提交（2026-10）——先 RenameApi，确认成功后才按新名补发
  // UpdateApiConfig。绝不能一步按新名 upsert：改名失败会复制出一份新
  // profile（正是旧 UI 禁用名称框要规避的问题）。
  pendingRename.value = { from, to };
  pendingFields = currentFormPayload();
  renameError.value = '';
  sendCommand({ RenameApi: { from, to } });
  // 确认到达前锁定保存按钮；失败/无响应由超时兜底还原。
  if (renameTimer) clearTimeout(renameTimer);
  renameTimer = setTimeout(() => {
    if (pendingRename.value) {
      renameError.value = '改名未确认（超时）——请重试或检查 Core 日志';
      clearRenamePending();
    }
  }, 10000);
}

// 保存回播（ApiConfigUpdated 重建 state.api 引用）→ 收起表单回到概览。
// 改名进行中跳过：等待 profiles 侧确认（否则任何回播都会把表单提前收起）。
watch(api, () => {
  if (formMode.value === 'none') return;
  if (pendingRename.value) return;
  closeForm();
  // 保存成功（配置已落盘）→ 自动拉一次这条配置的模型清单（2026-12 用户要求）。
  const target = pendingModelRefresh;
  pendingModelRefresh = null;
  if (target !== null) autoRefreshModels([target]);
});

// profiles 列表变化：
// 1) 改名确认：出现新名 → 视为成功（补发字段保存或收起）；
// 2) 编辑中的 profile 被删除（DeleteApi 立即生效）→ 收起表单。
watch(
  () => api.value?.profiles,
  (val) => {
    if (formMode.value !== 'edit' || !val) return;
    const pending = pendingRename.value;
    if (pending && val.some((p) => p.name === pending.to)) {
      // 改名成功：更新表单目标，必要时按新名补发字段保存。
      const fields = pendingFields;
      clearRenamePending();
      editingProfile.value = pending.to;
      editName.value = pending.to;
      if (fieldsChangedSinceOpen() && fields) {
        pendingModelRefresh = pending.to;
        sendUpdate(pending.to, fields);
        apiKey.value = '';
      } else {
        closeForm();
      }
      return;
    }
    if (
      editingProfile.value &&
      !val.some((p) => p.name === editingProfile.value)
    ) {
      // 改名窗口内旧名消失是正常中间态（等上面的成功判定/超时兜底）。
      if (pending) return;
      closeForm();
    }
  },
);
</script>

<template>
  <div class="settings-form api-settings-page">
    <!-- 编辑表单（仅展开态；插入在列表上方） -->
    <div v-if="formMode !== 'none'" class="api-form-section">
      <div class="api-form-title-row">
        <h3 class="api-form-title">{{ formTitle }}</h3>
        <NeumorphismTag v-if="formMode === 'edit'" variant="warning" :size="11">
          编辑中
        </NeumorphismTag>
        <NeumorphismButton :size="32" variant="glass" @click="closeForm">
          收起
        </NeumorphismButton>
      </div>

      <!-- 供应商大类（2026-12 用户报障）：先声明"这是哪种计费方式"，字段显隐、
           Provider 候选、功能入口（查余额 / 查额度）全部随之变化。
           大类与通道全部来自 Core 的 `ApiChannels` 事件（见 api-providers.ts）。 -->
      <template v-if="!tableMissing">
        <label>供应商大类</label>
        <div class="api-category-tabs">
          <button
            v-for="c in categoryTabs"
            :key="c.id"
            class="api-category-tab"
            :class="{ 'api-category-tab--active': category === c.id }"
            @click="selectCategory(c.id)"
          >
            {{ c.label }}
          </button>
        </div>
        <div v-if="currentCategory" class="muted field-hint">{{ currentCategory.hint }}</div>
      </template>

      <label>快速模板</label>
      <!-- 老 Core（没有 ApiChannels 事件）：模板与分组都无从谈起，明确说出来，
           而不是给一个空区块让用户以为界面坏了。字段此时按"全有效"渲染。 -->
      <div v-if="tableMissing" class="muted field-hint">
        当前 Core 未下发供应商通道表（旧版本）：请直接填写下方 Provider 名与地址。
        升级 Core 后这里会出现按大类分组的快速模板。
      </div>
      <div v-for="group in templateGroups" :key="group.id" class="template-group">
        <div class="template-group__title">{{ group.label }}</div>
        <div class="template-grid">
          <button
            v-for="t in group.items"
            :key="t.provider"
            class="template-item"
            :class="{ 'template-item--active': t.provider === provider }"
            :title="t.hint"
            @click="applyTemplate(t)"
          >
            <span class="template-name">{{ t.label }}</span>
            <span class="template-hint">{{ t.hint }}</span>
          </button>
        </div>
      </div>

      <template v-if="formMode === 'edit'">
        <label>Profile 名称</label>
        <NeumorphismInput v-model="editName" placeholder="Profile 名称（可修改，保存时原子改名）" />
        <div v-if="editNameError" class="muted field-hint">{{ editNameError }}</div>
        <div v-else-if="renameError" class="field-hint field-hint--err">{{ renameError }}</div>
        <div v-else-if="pendingRename" class="muted field-hint">
          正在改名「{{ pendingRename.from }}」→「{{ pendingRename.to }}」…
        </div>
      </template>
      <template v-else>
        <label>Profile 名称</label>
        <NeumorphismInput v-model="profileName" placeholder="新服务商名称（必填）" />
      </template>

      <!-- Provider：只列当前大类下的通道，因此"看到的"与"要保存的"始终一致 -->
      <label>Provider</label>
      <!-- 老 Core 没有通道表 → 下拉无从生成，退回自由文本（不锁死用户） -->
      <NeumorphismInput
        v-if="tableMissing"
        v-model="provider"
        placeholder="provider 名（如 deepseek / openai / third-party）"
      />
      <NeumorphismSelect
        v-else
        :model-value="providerSelectValue"
        :options="providerSelectOptions"
        @change="onProviderChange"
      />
      <!-- ChatGPT 订阅：登录入口就在选 provider 的地方（2026-11）。
           用户的诉求原话是"登录要在设置里创建供应商时触发"——所以它出现在
           provider 选择的紧下方，而不是另开一个设置页。 -->
      <div v-if="isChatGptProvider" class="chatgpt-login">
        <div class="chatgpt-login__head">
          <PanelIcon name="lock" size="xs" tone="muted" />
          <span class="chatgpt-login__title">ChatGPT 订阅登录</span>
          <NeumorphismTag v-if="chatgptStatus?.logged_in" :size="11" variant="success">
            已登录
          </NeumorphismTag>
          <NeumorphismTag v-else :size="11" variant="default">未登录</NeumorphismTag>
        </div>

        <div v-if="chatgptStatus?.logged_in" class="chatgpt-login__body">
          <div class="chatgpt-login__email">{{ chatgptStatus.email || '（未回报邮箱）' }}</div>
          <div class="muted field-hint">
            用 Plus/Pro 订阅额度，不单独计 API 费。Key 留空即可——凭据是登录态。
            <span v-if="!chatgptStatus.refreshable">（无 refresh_token：过期后需重新登录）</span>
          </div>
          <NeumorphismButton :size="32" variant="glass" @click="startChatGptLogin">
            重新登录
          </NeumorphismButton>
        </div>

        <div v-else class="chatgpt-login__body">
          <div class="muted field-hint">
            点「登录」后 Core 会生成授权链接；在**任意**浏览器打开它即可，
            回调会打到 Core 那台的 1455 端口。
          </div>
          <NeumorphismButton
            :size="32"
            variant="raised"
            :loading="chatgptLogin.pending"
            @click="startChatGptLogin"
          >
            {{ chatgptLogin.pending ? '等待授权…' : '登录 ChatGPT' }}
          </NeumorphismButton>
        </div>

        <!-- 授权链接：Core 回推后显示。用户可能需要在另一台机器的浏览器打开
             （远程 Core 场景），所以给复制按钮而不是只做「打开」。 -->
        <div v-if="chatgptLogin.url" class="chatgpt-login__url">
          <div class="chatgpt-login__url-head">
            <span>在浏览器打开这个链接完成授权</span>
            <span class="muted">{{ chatgptLogin.redirectUri }}</span>
          </div>
          <div class="chatgpt-login__url-row">
            <code class="chatgpt-login__url-text">{{ chatgptLogin.url }}</code>
            <NeumorphismButton :size="32" variant="glass" @click="copyChatGptAuthUrl">
              复制
            </NeumorphismButton>
            <NeumorphismButton :size="32" variant="glass" @click="openChatGptAuthUrl">
              打开
            </NeumorphismButton>
          </div>
          <!-- 手工提交授权码：局域网 / 远程部署的**主要**通路。
               浏览器跳回它自己的 localhost:1455 会失败，但地址栏是完整的。 -->
          <div class="chatgpt-login__manual">
            <div class="chatgpt-login__manual-head">
              浏览器显示「无法访问此页面」？把地址栏里的**完整链接**粘到这里：
            </div>
            <div class="chatgpt-login__manual-row">
              <!-- 同一行必须同高：Input 不传 size 会落到 field 默认 48，与 32 的按钮
                   上下各差 8px（按钮像浮在行中间）。这一行统一 36。 -->
              <NeumorphismInput
                v-model="manualCode"
                :size="36"
                placeholder="http://localhost:1455/auth/callback?code=…&state=…"
                @keyup.enter="submitManualCode"
              />
              <NeumorphismButton
                :size="36"
                variant="raised"
                :disabled="!manualCode.trim()"
                @click="submitManualCode"
              >
                完成登录
              </NeumorphismButton>
            </div>
          </div>

          <!-- 局域网访问的关键提醒（2026-11）：
               `redirect_uri` 固定是 http://localhost:1455，而 **localhost 指
               浏览器所在的那台机器**。从别的机器打开面板时，跳转会打到那台
               机器自己的 1455，Core 收不到——用户看到"无法访问此网站"却完全
               看不出为什么。这段提示是唯一能在界面上说清这件事的地方。 -->
          <div class="chatgpt-login__lan muted">
            登录由 Core 接收回调（固定 <code>localhost:1455</code>）。
            如果在**另一台机器**上打开这个链接，跳转会打到那台机器自己的
            1455、Core 收不到。在浏览器那台机器上先开隧道：
            <code>{{ lanTunnelHint }}</code>
          </div>
          <NeumorphismButton :size="32" variant="glass" @click="cancelChatGptLogin">
            取消登录
          </NeumorphismButton>
        </div>

        <div v-if="chatgptLogin.error" class="chatgpt-login__error">
          {{ chatgptLogin.error }}
        </div>
      </div>

      <!-- 模型：一个供应商下的**可选维度**（2026-12 重构的核心）。
           有清单 → 下拉（换模型不需要碰密钥/端点，也不必复制整条配置）；
           没清单 → 文本框（还没拉过 / 这家不提供列表接口）；
           两条路永远互通：「手动输入」兜住上游刚上线、还没进列表的型号。 -->
      <label>
        Model
        <button
          v-if="canRefreshModels"
          class="model-refresh"
          type="button"
          :disabled="refreshingModels !== null"
          :title="`向 ${provider || '该供应商'} 拉取可用模型清单（不影响当前模型与密钥）`"
          @click="refreshModels"
        >
          {{ refreshingModels !== null ? '拉取中…' : '刷新模型列表' }}
        </button>
      </label>
      <NeumorphismSelect
        v-if="modelUseList"
        v-model="model"
        :options="modelSelectOptions"
      />
      <NeumorphismInput
        v-else
        v-model="model"
        :placeholder="currentSpec.model_placeholder || currentSpec.defaults.model || '模型名'"
      />
      <div v-if="formModelOptions.length > 0" class="muted field-hint">
        可用 {{ formModelOptions.length }} 个模型（来自 {{ provider || '该供应商' }}）。
        <button v-if="!modelManual" class="model-link" type="button" @click="useManualModel">
          手动输入
        </button>
        <button v-else class="model-link" type="button" @click="useListedModel">
          从清单选
        </button>
      </div>
      <div v-if="modelRefreshError" class="model-refresh-error">{{ modelRefreshError }}</div>

      <!-- Base URL / API Key / 思考模式 / 推理强度：**Core 不读的字段不渲染**。
           此前这四项恒定显示，ChatGPT 订阅（地址固定、凭据是登录态）与 Ollama
           （无密钥、无思考参数）的用户会填一堆永远不生效的值——正是本次报障的
           另一半。不渲染时留一行说明，避免"为什么少了几项"的新疑问。 -->
      <template v-if="currentSpec.base_url.used">
        <label>Base URL</label>
        <NeumorphismInput
          v-model="baseUrl"
          :placeholder="currentSpec.base_url_placeholder || currentSpec.defaults.base_url"
        />
      </template>
      <!-- 字段的说明一律来自 Core 的 note（不生效的原因 / 语义偏差）。
           此前"网关也可提供 /anthropic 端点"这句写死在前端按 provider 名判定，
           那既是一份平行的能力知识，也随通道增删而漏。 -->
      <div v-if="currentSpec.base_url.note" class="muted field-hint">
        {{ currentSpec.base_url.note }}
      </div>

      <template v-if="currentSpec.api_key.used">
        <label>
          API Key {{ api?.api_key_set ? '（已设置，留空保持不变）' : '（未设置）' }}
        </label>
        <NeumorphismInput
          v-model="apiKey"
          type="password"
          :placeholder="api?.api_key_set ? '••••••••' : '输入 API Key'"
        />
      </template>
      <div v-if="currentSpec.api_key.note" class="muted field-hint">
        {{ currentSpec.api_key.note }}
      </div>

      <div v-if="currentSpec.thinking.used || currentSpec.reasoning.used" class="form-row">
        <div v-if="currentSpec.thinking.used">
          <label>思考模式</label>
          <NeumorphismSelect v-model="thinking" :options="THINKING_OPTIONS" />
        </div>
        <div v-if="currentSpec.reasoning.used">
          <label>推理强度</label>
          <NeumorphismSelect v-model="reasoning" :options="reasoningSelectOptions" />
        </div>
      </div>
      <!-- 语义偏差与"不生效"同一条渲染规则：有 note 就显示一句（内容全由 Core 给） -->
      <div v-if="currentSpec.thinking.note" class="muted field-hint">
        {{ currentSpec.thinking.note }}
      </div>
      <div v-if="currentSpec.reasoning.note" class="muted field-hint">
        {{ currentSpec.reasoning.note }}
      </div>
      <!-- 出口代理（2026-12）：按通道开关，不是全局开关。
           全局开关做不到"DeepSeek 直连 + 某个境外网关走代理"这种组合，
           而按 provider 名硬编码只能覆盖写代码时想到的那些名字。 -->
      <div class="form-row">
        <div>
          <label>出口代理</label>
          <NeumorphismSelect v-model="proxyMode" :options="PROXY_OPTIONS" />
        </div>
      </div>
      <!-- 保存后有哪些功能（余额 / 配额 / 都没有）：配置时就说清楚，
           别让用户保存完才发现"这个通道查不了余额"。 -->
      <div class="muted field-hint">{{ balanceHint }}</div>
      <div class="form-actions">
        <NeumorphismButton :size="32"
          variant="glass"
          :loading="testing === formTarget"
          :disabled="testing !== null && testing !== formTarget"
          @click="runTest(formTarget)"
        >
          测试连接
        </NeumorphismButton>
        <NeumorphismButton :size="32"
          variant="primary"
          :disabled="saveDisabled"
          @click="saveForm"
        >
          {{ saveLabel }}
        </NeumorphismButton>
        <NeumorphismButton :size="32" variant="glass" @click="closeForm">取消</NeumorphismButton>
      </div>
      <!-- 改名失败原先渲染在 form-actions 之后，距触发它的「Profile 名称」字段
           隔着 10 个字段：用户改完名字点保存，看不到字段红了，只看到底部一条
           "改名失败"，会当成整个表单保存失败。挪回名称字段下方。 -->
      <div
        v-if="formResultOf()"
        class="api-test-result"
        :class="formResultOf()!.ok ? 'ok' : 'fail'"
      >
        <span class="api-test-badge">
          <PanelIcon
            :name="formResultOf()!.ok ? 'check' : 'close'"
            size="xs"
            :tone="formResultOf()!.ok ? 'ok' : 'err'"
          />
          {{ formResultOf()!.ok ? '连通' : '失败' }}
        </span>
        <span class="api-test-message">{{ formResultOf()!.message }}</span>
        <span class="api-test-latency">{{ formResultOf()!.latencyMs }}ms</span>
      </div>
    </div>

    <!-- 分割线只在表单内出现：它原先在 `formMode` 判断之外，概览态下是页面第一个
         子元素 —— 顶部先来 14px 空白 + 一条贯穿全宽的线，上面什么也没有。 -->
    <hr v-if="formMode !== 'none'" />

    <!-- 余额与用量总览（近 7 天；多 profile 对比） -->
    <div v-if="formMode === 'none' && (api?.profiles?.length ?? 0) > 0" class="api-metrics">
      <div class="api-metrics__head">
        <h3>余额与用量（近 7 天）</h3>
        <NeumorphismButton
          :size="32"
          variant="glass"
          :loading="metricsLoading"
          @click="fetchMetrics('')"
        >
          刷新
        </NeumorphismButton>
      </div>
      <div v-if="overviewEmpty" class="muted api-metrics__hint">
        数据积累中：Core 每 10 分钟采样一次余额；token 用量随对话自动记录（约 5 分钟自动刷新）。
      </div>
      <template v-else>
        <div class="api-metrics__charts">
          <div v-if="overviewBalance.length" class="api-metrics__chart">
            <div class="api-metrics__chart-title">余额</div>
            <NeumorphismChartLine
              :series="overviewBalance"
              :height="220"
              curve="smooth"
              :area="true"
              :show-axis="true"
              :show-grid="true"
              :show-points="false"
              :show-legend="true"
              :animate="false"
              :value-formatter="overviewBalanceFmt"
            />
          </div>
          <div v-if="overviewUsage.length" class="api-metrics__chart">
            <div class="api-metrics__chart-title">用量（tokens / 小时）</div>
            <NeumorphismChartLine
              :series="overviewUsage"
              :height="220"
              curve="smooth"
              :area="true"
              :show-axis="true"
              :show-grid="true"
              :show-points="false"
              :show-legend="true"
              :animate="false"
              :value-formatter="tokenFmt"
            />
          </div>
        </div>
      </template>
    </div>

    <!-- 全局默认激活项（2026-12）：保存 profile 不再顺手激活，切换只有这一处
         显式入口。没有配置过通道的智能体（`api_profile: null`）跟着它走。 -->
    <div
      v-if="formMode === 'none' && (api?.profiles?.length ?? 0) > 0"
      class="api-active-row"
    >
      <div class="api-active-row__text">
        <div class="api-active-row__label">全局默认激活</div>
        <div class="api-active-row__hint">
          未指定通道的智能体用它；切换立即生效，已指定通道的智能体不受影响。
        </div>
      </div>
      <NeumorphismSelect
        class="api-active-row__select"
        id="api-active-profile"
        :model-value="activeProfile"
        :options="activeProfileOptions"
        aria-label="全局默认激活"
        @update:model-value="setActiveProfile"
      />
    </div>

    <h3>API Profiles</h3>
    <div v-if="!api?.profiles || api.profiles.length === 0" class="muted">（暂无 profile）</div>
    <div class="profile-grid">
      <NeumorphismCard
        v-for="profile in api?.profiles"
        :key="profile.name"
        :elevation="2"
        :radius="24"
        hoverable="bulge"
        no-padding
        class="profile-card"
        :class="{ 'profile-card--editing': formMode === 'edit' && editingProfile === profile.name }"
      >
        <template #header>
          <div class="profile-card__head">
            <span class="profile-card__name" :title="profile.name">{{ profile.name }}</span>
            <NeumorphismTag
              v-if="formMode === 'edit' && editingProfile === profile.name"
              variant="warning"
              :size="11"
            >
              编辑中
            </NeumorphismTag>
          </div>
        </template>

        <div class="profile-card__body">
          <div class="profile-card__line" :title="`${profile.provider} / ${profile.model}`">
            {{ profile.provider }} / {{ profile.model }}
          </div>
          <div class="profile-card__url" :title="profile.base_url">{{ profile.base_url }}</div>
          <div class="profile-card__key">
            key
            <PanelIcon v-if="profile.api_key_set" name="check" size="xs" tone="ok" />
            <span v-else>（未设置）</span>
            · {{ fieldSummary(profile) }}
          </div>
        </div>

        <template #footer>
          <div class="profile-card__foot">
            <!-- 余额 / 配额入口：按通道能力出现（`balanceKindFor`）。
                 此前写死 deepseek，ChatGPT 订阅的额度查询因此没有入口。 -->
            <div v-if="balanceKindFor(profile) !== 'none'" class="profile-card__balance">
              <div class="profile-card__balance-col">
                <!-- 多窗口用量（`usage` 能力；OpenCode Go 的 5 小时 / 周 / 月窗口）：
                     每窗一行 = 标签 + 进度条 + 已用百分比 + 重置倒计时（day/h/min 紧凑写法，
                     排在百分比后面；长写法在 tooltip）。 -->
                <div
                  v-if="usageWindowsOf(profile.name).length"
                  class="profile-card__usage-windows"
                >
                  <div
                    v-for="w in usageWindowsOf(profile.name)"
                    :key="w.id"
                    class="profile-card__usage-window"
                    :title="usageWindowTitle(w)"
                  >
                    <span class="profile-card__usage-window-label">{{
                      usageWindowLabel(w.id)
                    }}</span>
                    <NeumorphismProgress
                      :model-value="Math.min(w.used_percent, 100)"
                      :variant="usageWindowVariant(w)"
                      :size="4"
                    />
                    <span class="profile-card__usage-window-percent">{{ w.used_percent }}%</span>
                    <span
                      v-if="usageWindowResetShort(w)"
                      class="profile-card__usage-window-reset"
                    >
                      {{ usageWindowResetShort(w) }}
                    </span>
                  </div>
                </div>
                <span
                  v-else
                  class="profile-card__balance-amount"
                  :class="balanceState(profile.name)"
                  :title="balanceTitle(profile.name)"
                >
                  {{
                    balanceState(profile.name)
                      ? balanceText(profile.name)
                      : balancePlaceholder(balanceKindFor(profile))
                  }}
                </span>
                <!-- 金额类才拆「充值 / 赠送」；订阅配额没有这两个概念 -->
                <span
                  v-if="balanceKindFor(profile) === 'money' && balanceSubText(profile.name)"
                  class="profile-card__balance-sub"
                >
                  {{ balanceSubText(profile.name) }}
                </span>
              </div>
              <NeumorphismButton
                :size="32"
                variant="glass"
                :loading="balanceLoading === profile.name"
                :disabled="balanceLoading !== null && balanceLoading !== profile.name"
                @click="queryBalance(profile.name)"
              >
                {{ balanceButtonLabel(balanceKindFor(profile)) }}
              </NeumorphismButton>
            </div>

            <!-- 用量摘要（近 7 天）：**只出数字，不画曲线**（2026-12 用户要求）。
                 曲线在数据稀疏时就是一条平线或空框——占一屏高度却不传达信息，
                 而"花了多少"用一行文字就说完。 -->
            <div v-if="hasUsageData(profile.name)" class="profile-card__usage">
              {{ usageLabel(profile.name) }}
            </div>

            <!-- 操作行：三按钮等宽网格 -->
            <div class="profile-card__actions">
              <NeumorphismButton
                :size="32"
                variant="glass"
                :loading="testing === profile.name"
                :disabled="testing !== null && testing !== profile.name"
                @click="runTest(profile.name)"
              >
                测试
              </NeumorphismButton>
          <NeumorphismButton :size="32" variant="glass" @click="openEdit(profile)">
                编辑
              </NeumorphismButton>
              <NeumorphismButton
                :size="32"
                variant="glass"
                @click="sendCommand({ DeleteApi: { name: profile.name } })"
              >
                删除
              </NeumorphismButton>
            </div>

            <span
              v-if="testResultOf(profile.name)"
              class="profile-test"
              :class="testResultOf(profile.name)!.ok ? 'ok' : 'fail'"
            >
              <PanelIcon
                :name="testResultOf(profile.name)!.ok ? 'check' : 'close'"
                size="xs"
                :tone="testResultOf(profile.name)!.ok ? 'ok' : 'err'"
              />
              {{ testResultOf(profile.name)!.latencyMs }}ms
              <span class="profile-test-msg" :title="testResultOf(profile.name)!.message">
                {{ testResultOf(profile.name)!.message }}
              </span>
              <ChatCopyButton
                v-if="!testResultOf(profile.name)!.ok"
                class="profile-test-copy"
                :text="testResultOf(profile.name)!.message"
              />
            </span>
          </div>
        </template>
      </NeumorphismCard>
    </div>

    <!-- 联邦分布式供应商共享（2026-10）：从节点导入 -->
    <div v-if="formMode === 'none' && federatedPeers.length" class="api-remote-import">
      <div class="api-remote-import__row">
        <NeumorphismSelect
          v-model="importPeer"
          :options="federatedPeers.map((p) => ({ label: p, value: p }))"
          placeholder="选择联邦节点…"
          :size="36"
        />
        <!-- 与左侧 Select 同高（36）：同一 flex 行里混 36/32 会看出 4px 错位 -->
        <NeumorphismButton
          variant="glass"
          :size="36"
          :disabled="!importPeer || remoteLoading"
          @click="queryRemoteProfiles"
        >
          {{ remoteLoading ? '查询中…' : '查询供应商' }}
        </NeumorphismButton>
      </div>
      <div v-if="remotePool?.error" class="api-remote-import__error">
        {{ remotePool.error }}
      </div>
      <div
        v-for="entry in remotePool?.profiles ?? []"
        :key="entry.name"
        class="api-remote-entry"
      >
        <span class="api-remote-entry__name">{{ entry.name }}</span>
        <span class="muted">{{ entry.provider }} / {{ entry.model }}</span>
        <span v-if="!entry.key_set" class="api-remote-entry__warn" title="远端未配置 key">
          <PanelIcon name="warning" size="xs" tone="warn" />
          无 key
        </span>
        <NeumorphismButton variant="glass" :size="32" @click="importFromRemote(entry)">
          导入
        </NeumorphismButton>
      </div>
      <div
        v-if="remotePool && !remotePool.error && !(remotePool.profiles ?? []).length"
        class="muted"
      >
        （远端无自定义 profile；活跃默认：{{ remotePool.active?.provider ?? '—' }} /
        {{ remotePool.active?.model ?? '—' }}）
      </div>
    </div>

    <!-- 添加 API 服务商（概览态常驻；表单展开时隐藏） -->
    <div v-if="formMode === 'none'" class="profile-add-row">
      <NeumorphismButton :size="32" variant="primary" @click="openAdd">+ 添加 API 服务商</NeumorphismButton>
    </div>
  </div>
</template>

<style scoped>
/* 页面宽度（2026-10 布局优化）：此前硬限 720px——1920 视口下详情面板可用
   1714px，闲置 58%。现跟随容器满宽，仅对超宽屏设 1600px 上限（避免 4K 下
   单行拉得过长反而难读）。 */
.api-settings-page {
  width: 100%;
  /* 上限 1920：≤1920 视口时基本满宽（详情面板内容宽 ≈1682，仅留边距）；
     更宽的屏（2560/4K）停在 1920，避免单行文本过长反而难读。 */
  max-width: 1920px;
}
/* 编辑表单（展开态） */
.api-form-section {
  border: 1px solid color-mix(in srgb, var(--panel-accent) 50%, transparent);
  border-radius: var(--panel-radius-lg);
  padding: 12px 14px;
  margin-bottom: 12px;
  background: color-mix(in srgb, var(--panel-accent) 4%, transparent);
}
.api-form-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0 0 8px;
}
.api-form-title {
  margin: 0;
  font-size: var(--nm-font-base);
  color: var(--nm-text-primary);
}
/* 添加入口 */
.profile-add-row {
  margin-top: 12px;
  display: flex;
}
/* 全局默认激活：左侧说明 + 右侧下拉（窄屏折成两行）。 */
.api-active-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  margin: 4px 0 12px;
  padding: 10px 12px;
  border: 1px solid var(--panel-glass-border);
  border-radius: var(--panel-radius-xl);
  background: color-mix(in srgb, var(--nm-surface-raised) 32%, transparent);
}
.api-active-row__text {
  min-width: 200px;
}
.api-active-row__label {
  font-size: 13px;
  color: var(--nm-text-primary);
}
.api-active-row__hint {
  margin-top: 2px;
  font-size: 12px;
  color: var(--nm-text-secondary);
}
.api-active-row__select {
  min-width: 260px;
}
/* Profiles 卡片网格（卡片本体 = ui-frame NeumorphismCard，槽位结构） */
.profile-grid {
  /* 卡片最小宽 240 → 340：1920 视口（内容宽 1682）自动 4 列 × 413px——
     实测 5 列（330px）会把 key 行与 sparkline 挤成多行，卡高 363 > 4 列的 284，
     整页反而更长。340 是「列数 × 单卡高度」的最优点；2560 宽屏自动升到 5 列。
     grid-auto-rows: 1fr 让同一行的卡片等高。 */
  display: grid;
  /* 同上：`min(340px, 100%)` 让极窄屏（320）也不会把卡片撑出容器。 */
  grid-template-columns: repeat(auto-fill, minmax(min(340px, 100%), 1fr));
  grid-auto-rows: 1fr;
  gap: 14px;
  margin-top: 10px;
}
/* 等高卡片（2026-10）：grid-auto-rows: 1fr 只保证同行等高，卡内需 flex 撑满，
   否则内容少的卡（无余额查询）下方留白不均。 */
/* ChatGPT 订阅登录块（2026-11）：出现在 provider 选择正下方 */
/* 只保留顶部间距：这个块紧跟在 provider 选择器后面，原先无 margin，
   两个带边框的方块边贴边（0px），比任何相邻字段（8px）都紧，读起来像 Select 的下半部分。
   同时去掉自身 1px 边框 —— 它已经在 `.api-form-section`（accent 边框 + 4% 底）里，
   再套一层就是双层边框 + 三层底色。 */
.chatgpt-login {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: var(--panel-space-8);
  padding: 10px 12px;
  border-radius: var(--panel-radius-lg);
  background: var(--nm-surface-color);
  border: 1px solid var(--nm-border-subtle);
}
.chatgpt-login__head {
  display: flex;
  align-items: center;
  gap: 6px;
}
.chatgpt-login__title {
  font-size: 13px;
  font-weight: 600;
  flex: 1 1 auto;
}
.chatgpt-login__body {
  display: flex;
  flex-direction: column;
  gap: 6px;
  align-items: flex-start;
}
.chatgpt-login__email {
  font-size: 13px;
  font-variant-numeric: tabular-nums;
  word-break: break-all;
}
.chatgpt-login__url {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-top: 6px;
  border-top: 1px dashed var(--nm-border-subtle);
}
.chatgpt-login__url-head {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  font-size: 12px;
  justify-content: space-between;
}
.chatgpt-login__url-row {
  display: flex;
  gap: 6px;
  align-items: flex-start;
}
/* URL 很长（含 PKCE challenge）：等宽 + 允许断行，不然会把卡片撑破 */
.chatgpt-login__url-text {
  flex: 1 1 auto;
  min-width: 0;
  font-size: 12px;
  line-height: 1.5;
  word-break: break-all;
  max-height: 84px;
  overflow-y: auto;
  padding: 4px 6px;
  border-radius: var(--panel-radius-sm);
  background: var(--nm-surface-raised);
}
/* 手工提交授权码（局域网主通路） */
.chatgpt-login__manual {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 0 0;
  border-top: 1px dashed var(--nm-border-subtle);
}
.chatgpt-login__manual-head {
  font-size: 12px;
  color: var(--nm-text-secondary);
  line-height: 1.6;
}
.chatgpt-login__manual-row {
  display: flex;
  gap: 6px;
  align-items: center;
}
.chatgpt-login__manual-row > :first-child {
  flex: 1 1 auto;
  min-width: 0;
}

/* 局域网访问提醒：小一号、灰一点，但必须常显——这条提示缺失时用户只会
   看到浏览器的"无法访问此网站"，完全无法联想到回调落点问题。 */
.chatgpt-login__lan {
  font-size: 12px;
  line-height: 1.6;
}
.chatgpt-login__lan code {
  font-size: 12px;
  word-break: break-all;
  padding: 1px 4px;
  border-radius: var(--panel-radius-xs);
  background: var(--nm-surface-raised);
}

.chatgpt-login__error {
  font-size: 12px;
  color: var(--panel-err);
  white-space: pre-wrap;
  word-break: break-word;
}

/* 模型那一格的两个内联动作（刷新清单 / 手动输入）：
   它们是**次要操作**，所以做成文字按钮而不是主按钮——主按钮是「保存」。 */
.model-refresh,
.model-link {
  margin-left: 8px;
  padding: 0;
  border: 0;
  background: none;
  font: inherit;
  font-size: 12px;
  color: var(--nm-text-secondary);
  cursor: pointer;
  text-decoration: underline;
  text-underline-offset: 2px;
}

.model-refresh:hover,
.model-link:hover {
  color: var(--nm-text-primary);
}

.model-refresh:disabled {
  cursor: default;
  opacity: 0.6;
  text-decoration: none;
}

/* 刷新失败：一句话说清原因（没 key / 这家没有列表接口 / 上游 404），
   不弹 toast——它在表单里原位显示，用户改完再点一次就行。 */
.model-refresh-error {
  margin-top: 4px;
  font-size: 12px;
  color: var(--panel-err);
  overflow-wrap: anywhere;
}

.profile-card {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-width: 0;
}
.profile-card > :deep(.nm-card__body) {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
/* 编辑中：主色高亮（保留 nm-card 自身阴影） */
.profile-card--editing {
  outline: 1px solid var(--nm-primary-color);
}
/* header 槽：名称 + 编辑中标签 */
.profile-card__head {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  padding: 10px 14px 8px;
}
.profile-card__name {
  font-weight: 600;
  font-size: 13px;
  color: var(--nm-text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* body 槽：供应商 / 地址 / 状态摘要 */
.profile-card__body {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 0 14px 10px;
  min-height: 62px;
}
.profile-card__line {
  font-size: 12px;
  color: var(--nm-text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.profile-card__url {
  font-size: 12px;
  font-family: var(--nm-font-mono, monospace);
  color: var(--nm-text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.profile-card__key {
  font-size: 12px;
  color: var(--nm-text-secondary);
}
/* footer 槽：余额行 + 操作行（统一纵向节奏） */
.profile-card__foot {
  /* 宽卡时「余额行 | 操作行」并排（各占一半），窄卡自动堆叠；
     操作行与余额行最小宽 200/180px，低于此值折行。 */
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 8px;
  padding: 10px 14px 12px;
}
.profile-card__foot > .profile-card__balance,
.profile-card__foot > .profile-card__actions {
  /* 220px 断点：多列布局（卡宽 ≈390 → 内容 362）时仍上下堆叠，
     单列宽卡（≥约 500px）才并排——避免小屏把两段挤在一起。 */
  flex: 1 1 220px;
  min-width: 0;
}
/* 余额行：金额列左（占满余宽、超长省略），按钮右固定 */
.profile-card__balance {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 28px;
}
/* 金额列：主金额 + 分账行（充值 / 赠送） */
.profile-card__balance-col {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.profile-card__balance-amount {
  min-width: 0;
  font-size: 13px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  color: var(--nm-text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.profile-card__balance-amount.ok {
  color: var(--panel-ok);
}
.profile-card__balance-amount.fail {
  color: var(--panel-err);
  font-size: 12px;
  font-weight: 400;
}
/* 分账行：充值 / 赠送（小字、次要色） */
.profile-card__balance-sub {
  font-size: 12px;
  color: var(--nm-text-secondary);
  font-variant-numeric: tabular-nums;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.profile-card__balance .nm-button,
.profile-card__balance button {
  flex: 0 0 auto;
}
/* 多窗口用量（`usage` 能力）：每窗一行 = 标签 + 进度条 + 百分比 + 倒计时（day/h/min）。 */
.profile-card__usage-windows {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}
.profile-card__usage-window {
  display: grid;
  grid-template-columns: auto minmax(28px, 1fr) auto auto;
  align-items: center;
  gap: 8px;
  min-width: 0;
  font-size: 12px;
  color: var(--nm-text-secondary);
  font-variant-numeric: tabular-nums;
}
.profile-card__usage-window-label {
  white-space: nowrap;
}
.profile-card__usage-window-percent {
  color: var(--nm-text-primary);
  font-weight: 600;
  white-space: nowrap;
}
/* 重置倒计时：排在百分比后（day/h/min 紧凑写法，如 `4day 2h 37min`），不靠悬停 tooltip。
   长写法（「4 小时 37 分后重置」）留在行 title 里。字号沿用行的 12px 档。 */
.profile-card__usage-window-reset {
  color: var(--nm-text-secondary);
  white-space: nowrap;
}
/* 用量摘要行（2026-12：卡片不再画曲线，只留这一行数字）。
   尺寸沿用原图表 label 档（12px 次要色），不新增档位。 */
.profile-card__usage {
  padding-top: 2px;
  font-size: 12px;
  color: var(--nm-text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* 操作行：三按钮等宽网格（排版整齐，不随文本长度抖动） */
.profile-card__actions {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 6px;
}
.profile-card__actions > * {
  width: 100%;
}
/* 测试结果中的复制按钮（失败时附带的复制入口） */
.profile-test-copy {
  flex: 0 0 auto;
}
.api-remote-import {
  margin: 8px 0;
  padding: 10px 12px;
  border-radius: var(--panel-radius-lg);
  background: var(--panel-hover);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.api-remote-import__row { display: flex; gap: 8px; align-items: center; }
.api-remote-import__row > *:first-child { flex: 1; }
/* 查询失败原先走 `.muted`（= --nm-text-secondary），与旁边"余额查不到"这类
   普通说明完全同款 —— 用户不会注意到查询失败。 */
.field-hint--err {
  color: var(--panel-err);
}
.api-remote-import__error {
  font-size: 12px;
  color: var(--panel-err);
  line-height: 1.55;
  overflow-wrap: anywhere;
}
/* 远端 profile 名 + provider/model + 警告 + 导入按钮挤一行：容器不换行、
   名称不可收缩时，名字稍长就整行超宽 —— 外层 `.caps-detail-pane` 是
   overflow-y:auto，横向溢出会变成滚动条，导入按钮被推出可视区。 */
.api-remote-entry {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  font-size: 13px;
}
.api-remote-entry__name {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 600;
}
.api-remote-entry__warn {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  color: var(--panel-warn, #9a6700);
  font-size: 12px;
}
/* 余额与用量总览（近 7 天；多 profile 对比） */
.api-metrics {
  margin: 4px 0 14px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.api-metrics__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.api-metrics__head h3 {
  margin: 0;
}
.api-metrics__hint {
  font-size: 12px;
}
.api-metrics__charts {
  /* 宽屏两张并排（各约占一半），窄屏自动堆叠。
     最小宽用 `min(420px, 100%)` 而不是裸 420px：裸值在 375px 屏上会让每个
     轨道仍占 420px（`auto-fit` 只影响列数，不会缩到比 min 更窄）——整个
     网格宽出容器 61px，图表得横向滑才看得全（2026-11 移动端体检实测：
     `.api-metrics__chart w=420`，detail 面板 scrollWidth 432 > client 359）。 */
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(420px, 100%), 1fr));
  gap: 14px;
}
.api-metrics__chart {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.api-metrics__chart-title {
  font-size: 12px;
  color: var(--nm-text-secondary);
}
</style>
