<script setup lang="ts">
//! 设置视图：API 配置 + 资源管理（技能/工具/模块/智能体）+ 运行日志的统一面板。
//!
//! 布局：左侧一级菜单（API 设置 + 四类资源 + 日志，带计数徽标），右侧为当前分类的工作区——
//! API 为整页表单（ApiSettings）；日志为整页查看器（LogView）；
//! 资源类为 工具条 + 条目列表（分组可折叠）+ 详情/编辑面板。
//! - API：快速模板 / 表单 / 测试连接 / Profiles（UpdateApiConfig / RenameApi / TestApi / SwitchApi / DeleteApi）
//! - 技能：启停、编辑（SaveSkill）、新建、删除（DeleteSkill）、Git 安装/更新/移除来源
//! - 工具：启停（ToggleTool）、参数 Schema 浏览
//! - 模块：清单（当前启用集）+ 重启，没有启停开关（禁用动作已删除）
//! - 智能体：选中即进编辑态（SaveTeam）、启停（ToggleTeam）、删除（DeleteTeam）
//! - 日志：Core/Panel 分段、5s 自动刷新（HTTP /api/logs/{core,panel}）
//! 数据来自后端 SkillsList / ToolsList / ModulesList / TeamsList 事件，打开时主动拉取；
//! API 配置随 state.api 事件更新。

import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { lazy } from '../lazy';

const props = defineProps<{
  activeSessionId?: string | null;
  activeTeamId?: string | null;
}>();
import NeumorphismButton from '@echolab-auto/ui-frame/components/NeumorphismButton';
import NeumorphismCard from '@echolab-auto/ui-frame/components/NeumorphismCard';
import NeumorphismCheckbox from '@echolab-auto/ui-frame/components/NeumorphismCheckbox';
import { failoverEnabled, setFailoverEnabled } from '../failover';
import NeumorphismCollapse from '@echolab-auto/ui-frame/components/NeumorphismCollapse';
import NeumorphismDivider from '@echolab-auto/ui-frame/components/NeumorphismDivider';
import NeumorphismEmpty from '@echolab-auto/ui-frame/components/NeumorphismEmpty';
import { NeumorphismForm, NeumorphismFormItem } from '@echolab-auto/ui-frame/components/NeumorphismForm';
import NeumorphismInput from '@echolab-auto/ui-frame/components/NeumorphismInput';
import NeumorphismModal from '@echolab-auto/ui-frame/components/NeumorphismModal';
import NeumorphismSelect from '@echolab-auto/ui-frame/components/NeumorphismSelect';
import NeumorphismSegmented from '@echolab-auto/ui-frame/components/NeumorphismSegmented';
import NeumorphismSwitch from '@echolab-auto/ui-frame/components/NeumorphismSwitch';
import NeumorphismTable from '@echolab-auto/ui-frame/components/NeumorphismTable';
import NeumorphismTag from '@echolab-auto/ui-frame/components/NeumorphismTag';
import NeumorphismTextarea from '@echolab-auto/ui-frame/components/NeumorphismTextarea';
import { useToast } from '@echolab-auto/ui-frame/composables/useToast';
import { useIsMobile } from '../use-mobile';
import PanelIcon from './PanelIcon.vue';
import { confirmDialog } from '../confirm';
import { popBackLayer, pushBackLayer } from '../back-layer';
import { state } from '../store';
import { coreDisplay, type ModuleEventEntry } from '../state';
import { moveAgentToRegion } from '../agent-placement';
import { parseApiRef, poolForCore } from '../session-api';
import {
  packageLabel,
  MODULE_KIND_LABELS,
  isModuleCheckboxVisible,
  isInstanceModuleKind,
  moduleCheckboxState,
  federationPeerOf,
  toolGroupLabel,
  toolOwnerModule,
} from '../capabilities';
import { federatedPeerLabel } from '../federation-names';
import { sendCommand, sendPending } from '../connection';
import { releasePending, usePending } from '../pending';
import LoadHint from './LoadHint.vue';
import type { ModuleInfo, SkillInfo, TeamInfo, ToolInfo } from '../protocol';
import { MarkdownRenderer, DocFlowCanvas } from '@echolab-auto/ui-frame/doc';
import { buildModuleDependencyModel } from '../module-deps';
// 子设置页按需加载（2026-10 审计修复）：五个子页约 2300 行（含 LogView
// 挂载即开始的 5s 轮询），此前全随设置视图进首包；改为首次切入对应
// 分类时才加载（vite 对每个 import() 自动分包）。
const ApiSettings = lazy(() => import('./ApiSettings.vue'), 'ApiSettings');
const LogView = lazy(() => import('./LogView.vue'), 'LogView');
const FederationSettings = lazy(() => import('./FederationSettings.vue'), 'FederationSettings');
const UpstreamsSettings = lazy(() => import('./UpstreamsSettings.vue'), 'UpstreamsSettings');
const SelfUpdateSettings = lazy(() => import('./SelfUpdateSettings.vue'), 'SelfUpdateSettings');
const ProxySettings = lazy(() => import('./ProxySettings.vue'), 'ProxySettings');
const PanelSecuritySettings = lazy(
  () => import('./PanelSecuritySettings.vue'),
  'PanelSecuritySettings',
);
const PanelDeploymentInfo = lazy(
  () => import('./PanelDeploymentInfo.vue'),
  'PanelDeploymentInfo',
);
const PanelAppearanceSettings = lazy(
  () => import('./PanelAppearanceSettings.vue'),
  'PanelAppearanceSettings',
);
const CredentialSettings = lazy(
  () => import('./CredentialSettings.vue'),
  'CredentialSettings',
);
/**
 * 面板 UI 扩展的加载状态。
 *
 * **静态引入**（不走 `lazy`）：它只是一个 `ref` 的只读渲染，进不了首包多少
 * 体积；而 lazy 会让"这块什么时候加载"多一层时序，排查加载问题的时候反而
 * 要先怀疑这块自己。
 */
import PanelUiExtensions from './PanelUiExtensions.vue';
import ModuleInstallDialog from './ModuleInstallDialog.vue';
import McpServersPanel from './McpServersPanel.vue';

const UNCATEGORIZED = '未分类';
const TOOL_BUILTIN = '内置工具';
const TOOL_OTHER = '扩展工具';
/** Core 给联邦代理工具打的 `category`（`federation`）的中文名。 */
const TOOL_FEDERATION = '联邦工具';

// ── 一级菜单：当前分类 ──
type CategoryKey =
  | 'api'
  | 'skill'
  | 'tool'
  | 'module'
  | 'team'
  | 'cores'
  | 'panel'
  | 'proxy'
  | 'system'
  | 'logs';
const activeCategory = ref<CategoryKey>('api');

// ── 面板分类的二级菜单：概览 / 外观 / 安全（2026-11）──────────────
//
// 「面板」这一页混了三件正交的事，此前纵向挤在一屏里：
//   ① 我在用的是哪种 Panel、它加载了哪些扩展（概览）
//   ② 主题与侧边栏显隐（外观）
//   ③ 谁能访问这个界面（安全）
// 找安全设置要先滚过前两块近千行内容——而这三件事的读者不同（排障的人看
// 概览、调观感的人看外观、配令牌的人看安全），没有理由共享一屏。
//
// 选中项持久化：这是"我常来哪一节"的偏好。与一级分类不同——一级分类每次进
// 设置页都从 API 开始（那是最高频入口），而面板的默认节给「概览」，它是这
// 一页的前置事实（先知道自己在看什么形态的 Panel）。
type PanelSection = 'overview' | 'appearance' | 'security' | 'credentials';
const PANEL_SECTIONS: Array<{ key: PanelSection; label: string; hint: string }> = [
  { key: 'overview', label: '概览', hint: '部署方式与已加载的 UI 扩展' },
  { key: 'appearance', label: '外观', hint: '主题与侧边栏显隐' },
  { key: 'security', label: '安全', hint: '访问令牌与认证开关' },
  // 凭证（2026-12）：这台 Core 上存了哪些第三方登录态。
  // 放在「面板」而不是「API 设置」：它不是供应商密钥，而是"面板上的功能
  // 拿什么身份去访问别的站点"——读者是想用某个功能却发现缺凭证的人。
  { key: 'credentials', label: '凭证', hint: '第三方站点的登录态（仅存本机）' },
];
const PANEL_SECTION_KEY = 'echo-panel-settings-panel-section';
const panelSection = ref<PanelSection>(loadPanelSection());

function loadPanelSection(): PanelSection {
  try {
    const raw = localStorage.getItem(PANEL_SECTION_KEY);
    if (
      raw === 'overview' ||
      raw === 'appearance' ||
      raw === 'security' ||
      raw === 'credentials'
    ) {
      return raw;
    }
  } catch {
    // 隐私模式等：用默认节
  }
  return 'overview';
}

watch(panelSection, (section) => {
  try {
    localStorage.setItem(PANEL_SECTION_KEY, section);
  } catch {
    // 存储不可用：仅本次会话生效
  }
});

// ── 一级菜单的横向可滚性（2026-11 移动端观感）────────────────────────────
//
// 窄屏把 9 个分类压成一条横滑 tab 条（实测总宽 735 / 可视 359，要滑一半才
// 看得到「系统 / 日志」）。问题有两个，都属"用户不知道有东西在那儿"：
//   ① 右缘没有提示——滚动条被隐藏，看着就是"到底了"；
//   ② 切分类（或从别处跳到某分类）后，选中的 tab 可能整条滚出视野，
//      当前在哪反而看不出来。
// 处理方式与 ChatView 的 `entry-row` 完全一致：可滚且未到底时在右缘叠一个
// 「›」（sticky、pointer-events: none）；分类变化时把选中项滚进视野。
const capsNavRef = ref<HTMLElement | null>(null);
const navScrollable = ref(false);
const navAtEnd = ref(false);

function syncNavScroll(): void {
  const el = capsNavRef.value;
  if (!el) return;
  // 1px 容差：设备像素比与亚像素取整会让 scrollLeft 差零点几像素
  navScrollable.value = el.scrollWidth > el.clientWidth + 1;
  navAtEnd.value = el.scrollLeft + el.clientWidth >= el.scrollWidth - 1;
}

watch(activeCategory, async () => {
  await nextTick();
  syncNavScroll();
  // 选中项滚进视野（`inline: 'nearest'` 只在不完全可见时才滚，不会把整条
  // 拖到左端）
  const el = capsNavRef.value?.querySelector<HTMLElement>('.caps-nav-item--active');
  el?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
});


// ── 列表加载跟踪（pending.ts）：四类清单各自的加载/慢/超时三态 ──
// 竖屏移动端（2026-10）：断点与库内 useTouchDevice 同源（innerWidth < 768）。
// 一级菜单变横滑 tab 条；工作台（技能/工具/模块/智能体）从「列表+详情并排」
// 退化为 Master-Detail 二级导航（详情态隐藏列表、头部出现返回按钮）。
const isMobile = useIsMobile();

// 全局 toast（替代 window.alert，2026-10 审计修复）：provider 在 App 根挂载。
const { addToast } = useToast();
const { phase: skillPhase, loading: skillLoading } = usePending('settings:skills');
const { phase: toolPhase, loading: toolLoading } = usePending('settings:tools');
const { phase: modulePhase, loading: moduleLoading } = usePending('settings:modules');
const { phase: teamPhase, loading: teamLoading } = usePending('settings:teams');
onUnmounted(() => {
  releasePending('settings:skills');
  releasePending('settings:tools');
  releasePending('settings:modules');
  releasePending('settings:teams');
});

// count 为 null 的分类不显示计数徽标（日志无条目概念）
const categories = computed(() => [
  { key: 'api' as const, label: 'API 设置', count: (state.api?.profiles?.length ?? 0) as number | null },
  // 清单加载中（loading）暂隐计数徽标——显示旧计数/0 都会被误读。
  { key: 'skill' as const, label: '技能', count: (skillLoading.value ? null : state.skills.length) as number | null },
  { key: 'tool' as const, label: '工具', count: (toolLoading.value ? null : state.tools.length) as number | null },
  { key: 'module' as const, label: '模块', count: (moduleLoading.value ? null : state.modules.length) as number | null },
  { key: 'team' as const, label: '智能体', count: (teamLoading.value ? null : state.teams.length) as number | null },
  { key: 'cores' as const, label: 'Core 连接', count: null as number | null },
  // 面板自身（2026-11）：目前只有「安全」（访问令牌 + 是否强制认证）。
  // 放在「系统」之前：它管的是这个 Web 界面本身，而「系统」管的是 Core。
  { key: 'panel' as const, label: '面板', count: null as number | null },
  // 出口代理（2026-12 升为一级）：`echo-agent.proxy` 模块的控制面。
  // 排在「系统」之前：它回答"这台机器怎么出去"（网络前提），而「系统」管的是
  // 框架自身的升级与维护——两者读者不同（排障 vs 升级）。
  { key: 'proxy' as const, label: '代理', count: null as number | null },
  // 连接管理合并页（2026-10：联邦并入）：上游 Core + 联邦节点。
  { key: 'system' as const, label: '系统', count: null as number | null },
  { key: 'logs' as const, label: '日志', count: null as number | null },
]);
const currentCategory = computed(
  () => categories.value.find((c) => c.key === activeCategory.value)!,
);
const disabledCount = computed(() => {
  switch (activeCategory.value) {
    case 'api':
    case 'logs':
    case 'cores':
    case 'proxy':
      return 0;
    case 'skill':
      return state.skills.filter((s) => !s.enabled).length;
    case 'tool':
      return state.tools.filter((t) => !t.enabled).length;
    case 'module':
      return 0;
    case 'team':
      return state.teams.filter((t) => !t.enabled).length;
  }
});

/** 工具条副标题：API 显示当前生效配置；日志显示来源说明；资源类显示计数统计 */
const toolbarSubtitle = computed(() => {
  if (activeCategory.value === 'api') {
    const a = state.api;
    if (!a) return '配置尚未加载';
    return `当前：${a.provider || '—'} / ${a.model || '—'}${a.active_api ? ` · Profile「${a.active_api}」` : ''}`;
  }
  if (activeCategory.value === 'logs') {
    return 'Core / Panel 运行日志 · 自动刷新 5s';
  }
  if (activeCategory.value === 'cores') {
    // 连接管理合并页（2026-10：联邦并入）：上游 Core + 联邦节点计数
    // （此前 cores 的 count 为 null，落到兜底分支会显示「共 null 项」）。
    const parts = [`上游 ${state.upstreams.length}`];
    // 联邦节点计数：优先按 Core 归档求和（联邦是 Core 之间的网络，
    // 不再只数"运行区域"那一份）；无归档时回落单值字段。
    const fedAll = Object.values(state.federations ?? {});
    const peers = fedAll.length
      ? fedAll.reduce((n, f) => n + (f?.peers?.length ?? 0), 0)
      : state.federation?.peers.length;
    if (peers != null) parts.push(`联邦节点 ${peers}`);
    return parts.join(' · ');
  }
  if (activeCategory.value === 'skill') {
    const c = skillFilterCounts.value;
    const parts = [`共 ${c.all} 项`];
    if (c.disabled) parts.push(`${c.disabled} 已禁用`);
    if (c.always) parts.push(`${c.always} 常驻`);
    if (c.system) parts.push(`${c.system} 系统提示词`);
    if (c.git) parts.push(`${c.git} Git 来源`);
    return parts.join(' · ');
  }
  if (activeCategory.value === 'tool') {
    const c = toolFilterCounts.value;
    // 统计与**列表同源**（toolCatalog = 当前选定节点的工具）：用 state.tools
    // 时选了非 activeRegion 的节点会出现"共 33 项"而列表只有 24 行——模块页
    // 2026-10 修过同一类问题，这里不重犯。
    const catalog = toolCatalog.value;
    const packages = new Set(catalog.map((t) => t.package).filter(Boolean)).size;
    const peers = new Set(
      catalog.map((t) => federationPeerOf(t.package)).filter((p): p is string => !!p),
    ).size;
    const parts = [`共 ${c.all} 项`];
    if (packages) parts.push(`${packages} 个包`);
    // 联邦来源数只在真有联邦工具时报：单机部署多一行「0 个节点」是噪音。
    if (peers) parts.push(`${peers} 个联邦节点`);
    if (c.disabled) parts.push(`${c.disabled} 已禁用`);
    return parts.join(' · ');
  }
  if (activeCategory.value === 'module') {
    const c = moduleFilterCounts.value;
    // 统计必须与**列表同源**（moduleCatalog = 当前选定节点的模块）：
    // 用 state.modules 时选了一个非 activeRegion 的节点会出现"共 5 项"
    // 但列表只显示 2 行（2026-10 多 Core 模块管理）。
    const catalog = moduleCatalog.value;
    const gated = catalog.filter((p) => moduleSemantic(p) === 'gated').length;
    const modes = catalog.filter((p) => moduleSemantic(p) === 'mode').length;
    const outside = catalog.filter((p) => moduleBucket(p) === 'outside').length;
    const parts = [`共 ${c.all} 项`];
    // 当前分组维度决定哪个维度更值得说：按仓库归属分组时先说内部/外部。
    if (moduleGroupBy.value === 'tag') {
      if (outside) parts.push(`${outside} 外部模块`);
      if (c.all - outside) parts.push(`${c.all - outside} 内部模块`);
    } else {
      if (gated) parts.push(`${gated} 包维度门控`);
      if (modes) parts.push(`${modes} 模式模块`);
    }
    // 模块清单里只有 `enabled` 的模块（Core 禁用即卸载），所以这一档说的是
    // **已知失败**（挂载失败 / 外部进程 failed），不是"被禁用的模块"。
    // 就绪与未确认只在存在对比时才报（全是进程内模块时说"5 未确认"纯噪音）。
    if (c.failed) parts.push(`${c.failed} 失败`);
    if (c.ready && c.unready) parts.push(`${c.ready} 就绪 · ${c.unready} 未确认`);
    return parts.join(' · ');
  }
  if (activeCategory.value === 'proxy') {
    return '出口代理 · mihomo 托管 · 只服务 ChatGPT 订阅通道';
  }
  // 计数为 null 的分类（面板 / 系统）没有「共 N 项」可报：旧实现会落到下面
  // 那行，渲染成「共 null 项」。
  if (currentCategory.value.count === null) return '';
  return `共 ${currentCategory.value.count} 项${disabledCount.value ? ` · ${disabledCount.value} 已禁用` : ''}`;
});

// ── 选中状态（各分类独立保持，切回时恢复）──
const selectedSkill = ref<SkillInfo | null>(null);
const selectedTool = ref<ToolInfo | null>(null);
const selectedModule = ref<ModuleInfo | null>(null);
const selectedTeam = ref<TeamInfo | null>(null);
const editing = ref(false);
const creating = ref(false);

/** 切换分类 / 选中条目时丢弃未保存的编辑态 */
function resetTransient() {
  editing.value = false;
  creating.value = false;
  teamEditing.value = false;
}

async function switchCategory(cat: CategoryKey) {
  if (activeCategory.value === cat) return;
  if (activeCategory.value === 'skill' && !(await confirmDiscardSkillEdit())) return;
  if (activeCategory.value === 'team' && !(await confirmDiscardTeamEdit())) return;
  activeCategory.value = cat;
  resetTransient();
}

// ── 条目列表：按分类分组（组可折叠）──
// 排序 locale 约定（2026-10）：全部 `localeCompare` **pin 'en'**——不传
// locale 时按运行环境（LANG）选 collation：本地 zh_CN 与 CI en_US 下
// 「QQ 实例包」与「内置工具集」的顺序相反，测试与行为跨环境分裂
// （本地 zh 环境稳定失败、CI 过）。pin 后两环境完全一致。
const collapsedGroups = ref(new Set<string>());
function toggleGroup(key: string) {
  const next = new Set(collapsedGroups.value);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  collapsedGroups.value = next;
}
function isCollapsed(key: string): boolean {
  return collapsedGroups.value.has(key);
}




// ── 技能工作台（2026-09-23 重排版）：搜索 / 筛选 / 分组维度 / 使用面 ──
//
// 设计动机（用户反馈 + 实测）：
// - 技能全部没有 category，原「按分类」分组只会渲染出一个「未分类」组 → 默认
//   改为「按包」（package 是真实存在的门控单位，与智能体能力勾选区一致）；
// - 列表只显示名字，启停要逐个点进详情 → 行内 hover 快速开关 + 双行信息；
// - 「这技能什么时候进来」「关掉它会影响谁」答不出来 → 详情分区
//   「生效方式（触发词/常驻/系统提示词）」「被谁使用（按 TeamsList 反查）」。

/** 技能过滤维度（互斥单选） */
type SkillFilter = 'all' | 'enabled' | 'disabled' | 'always' | 'system' | 'git';
const skillSearch = ref('');
const skillFilter = ref<SkillFilter>('all');
const skillGroupBy = ref<'package' | 'category' | 'flat'>('package');

const SKILL_FILTERS: { key: SkillFilter; label: string }[] = [
  { key: 'all', label: '全部' },
  { key: 'enabled', label: '已启用' },
  { key: 'disabled', label: '已禁用' },
  { key: 'always', label: '常驻' },
  { key: 'system', label: '系统提示词' },
  { key: 'git', label: 'Git 来源' },
];

const SKILL_GROUP_OPTIONS = [
  { label: '按包', value: 'package' },
  { label: '按分类', value: 'category' },
  { label: '平铺', value: 'flat' },
];

function skillMatchesFilter(s: SkillInfo, filter: SkillFilter): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'enabled':
      return s.enabled;
    case 'disabled':
      return !s.enabled;
    case 'always':
      return s.always;
    case 'system':
      return s.system === true;
    case 'git':
      return !!s.source;
  }
}

const skillFilterCounts = computed(() => {
  const counts: Record<SkillFilter, number> = {
    all: state.skills.length,
    enabled: 0,
    disabled: 0,
    always: 0,
    system: 0,
    git: 0,
  };
  for (const s of state.skills) {
    if (s.enabled) counts.enabled += 1;
    else counts.disabled += 1;
    if (s.always) counts.always += 1;
    if (s.system) counts.system += 1;
    if (s.source) counts.git += 1;
  }
  return counts;
});

const filteredSkills = computed(() => {
  const needle = skillSearch.value.trim().toLowerCase();
  return state.skills.filter((s) => {
    if (!skillMatchesFilter(s, skillFilter.value)) return false;
    if (!needle) return true;
    return (
      s.name.toLowerCase().includes(needle) ||
      (s.description ?? '').toLowerCase().includes(needle) ||
      s.keywords.some((k) => k.toLowerCase().includes(needle))
    );
  });
});

/** 包 → 显示名（已知门控包用中文名；自定义包名原样显示）。
 *  `standalone` = 无包归属时的兜底文案（技能「独立技能」/ 工具「独立工具」）。 */
function skillPackageLabel(pkg: string | null | undefined, standalone = '独立技能'): string {
  if (!pkg) return standalone;
  return packageLabel(pkg, state.modules, standalone);
}

/**
 * 清单只含 **enabled** 的模块（Core 的 `emit_modules_list` 就按这个筛），
 * 已卸载/未启用的模块不在清单里，不会产生包禁用标记。
 */
const disabledModuleIds = computed(
  () => new Set(state.modules.filter((p) => p.state === 'failed').map((p) => p.id)),
);
function skillPackageDisabled(s: SkillInfo): boolean {
  return !!s.package && disabledModuleIds.value.has(s.package);
}

/** 工作台分组：按包 / 按分类 / 平铺（平铺 = 单组）。 */
const skillWorkbenchGroups = computed(() => {
  const groups = new Map<string, { title: string; hint?: string; items: SkillInfo[] }>();
  const push = (key: string, title: string, hint: string | undefined, s: SkillInfo) => {
    if (!groups.has(key)) groups.set(key, { title, hint, items: [] });
    groups.get(key)!.items.push(s);
  };
  for (const s of filteredSkills.value) {
    if (skillGroupBy.value === 'flat') {
      push('__all__', '全部技能', undefined, s);
    } else if (skillGroupBy.value === 'package') {
      const pkg = s.package?.trim();
      const key = pkg ? `pkg:${pkg}` : '__standalone__';
      push(
        key,
        skillPackageLabel(pkg),
        pkg && disabledModuleIds.value.has(pkg) ? '所属包已禁用，包内技能当前不可用' : undefined,
        s,
      );
    } else {
      const cat = s.category?.trim() ? s.category.trim() : UNCATEGORIZED;
      push(`cat:${cat}`, cat, undefined, s);
    }
  }
  const entries = [...groups.entries()].map(([key, v]) => ({
    key,
    title: v.title,
    hint: v.hint,
    items: v.items.sort((a, b) => a.name.localeCompare(b.name, 'en')),
  }));
  // 平铺不排序；其余按名称排序，但把「独立技能」放最后。
  if (skillGroupBy.value === 'flat') return entries;
  return entries.sort((a, b) => {
    if (a.key === '__standalone__') return 1;
    if (b.key === '__standalone__') return -1;
    return a.title.localeCompare(b.title, 'en');
  });
});

/** 技能使用面（被谁使用）：按 TeamsList 反查白名单 / 系统技能 / 禁用。 */
const skillUsageRows = computed(() => {
  const skill = selectedSkill.value;
  if (!skill) return [] as { team: string; label: string; variant: 'primary' | 'error' | 'info' | 'success' }[];
  const rows: { team: string; label: string; variant: 'primary' | 'error' | 'info' | 'success' }[] = [];
  for (const t of state.teams) {
    const name = t.name || t.id;
    if ((t.system_skills ?? []).includes(skill.name)) {
      rows.push({ team: name, label: '系统提示词注入', variant: 'primary' });
    } else if ((t.disabled_skills ?? []).includes(skill.name)) {
      rows.push({ team: name, label: '已禁用', variant: 'error' });
    } else if ((t.enabled_skills ?? []).length && !(t.enabled_skills ?? []).includes(skill.name)) {
      rows.push({ team: name, label: '未列入白名单', variant: 'info' });
    } else {
      rows.push({ team: name, label: '可用', variant: 'success' });
    }
  }
  return rows;
});

/** 技能行内快速开关（不改变选中）。 */
function quickToggleSkill(skill: SkillInfo, enabled: boolean) {
  sendCommand({ ToggleSkill: { name: skill.name, enabled } });
}

/** 用当前技能字段打补丁后保存（详情内的就地操作：常驻/系统/触发词）。 */
function saveSkillPatch(skill: SkillInfo, patch: Partial<SkillInfo>) {
  const merged = { ...skill, ...patch };
  sendCommand({
    SaveSkill: {
      name: merged.name,
      description: merged.description ?? '',
      keywords: merged.keywords ?? [],
      always: merged.always,
      category: merged.category ?? '',
      content: merged.content ?? '',
      system: merged.system ?? false,
    },
  });
}

function toggleSkillAlways(skill: SkillInfo, always: boolean) {
  saveSkillPatch(skill, { always });
}

async function toggleSkillSystem(skill: SkillInfo, system: boolean) {
  if (
    system &&
    !(await confirmDialog(
      `将「${skill.name}」设为系统提示词技能？\n\n其内容会注入该智能体的 base 区（身份/规则层），影响所有启用它的智能体，而不仅是触发词命中时。`,
      { title: '设为系统提示词技能' },
    ))
  ) {
    return;
  }
  saveSkillPatch(skill, { system });
}

function addSkillKeyword(skill: SkillInfo, keyword: string) {
  const kw = keyword.trim();
  if (!kw || skill.keywords.includes(kw)) return;
  saveSkillPatch(skill, { keywords: [...skill.keywords, kw] });
}

function removeSkillKeyword(skill: SkillInfo, keyword: string) {
  saveSkillPatch(skill, { keywords: skill.keywords.filter((k) => k !== keyword) });
}

// 详情 ⋯ 菜单（编辑/删除/更新/移除来源收进菜单）
const skillMenuOpen = ref(false);
// 内容区预览/源码切换
const skillContentMode = ref<'preview' | 'source'>('preview');
// 触发词就地添加输入（每个技能详情一个）
const skillKeywordDraft = ref('');
// 切换选中技能：清空临时态（就地输入 / 菜单 / 预览模式）
watch(
  () => selectedSkill.value?.name,
  () => {
    skillKeywordDraft.value = '';
    skillMenuOpen.value = false;
    skillContentMode.value = 'preview';
  },
);

// ── 列表宽度拖拽（技能工作台：列表 ↔ 详情分栏可调）──
const CAPS_LIST_WIDTH_KEY = 'echo-panel-caps-list-width';
const CAPS_LIST_MIN = 220;
const CAPS_LIST_MAX = 560;
/** 详情栏至少留这么宽，否则正文被压成竖排单字、或直接归零。 */
const CAPS_DETAIL_MIN = 320;
/** 列表左侧被固定吃掉的部分：`.caps` 两侧 padding 32 + 一级菜单 176 + gap 16 + 分隔条 5。 */
const CAPS_LIST_CHROME = 32 + 176 + 16 + 5;

/**
 * 列表宽上限 = min(560, 视口 − 固定开销 − 详情栏最小宽)。
 *
 * 为什么不能只按 560 硬钳制：宽度会写进 localStorage 跨会话保留。把分隔条拖到
 * 560 之后再把窗口缩到 768，`32+176+16+560+5 = 789 > 768`，详情栏算出**负数**
 * （渲染成 0px）——正文整块消失，而 768 以上没有任何断点兜底。
 */
function maxCapsListWidth(): number {
  const vw = typeof window === 'undefined' ? 1280 : window.innerWidth;
  return Math.max(
    CAPS_LIST_MIN,
    Math.min(CAPS_LIST_MAX, vw - CAPS_LIST_CHROME - CAPS_DETAIL_MIN),
  );
}
function clampCapsListWidth(px: number): number {
  return Math.max(CAPS_LIST_MIN, Math.min(maxCapsListWidth(), px));
}
const capsListWidth = ref(loadCapsListWidth());
function loadCapsListWidth(): number {
  try {
    const raw = Number(localStorage.getItem(CAPS_LIST_WIDTH_KEY));
    // 读回时同样要过视口钳制：存入时的窗口比现在宽是常态
    if (Number.isFinite(raw) && raw >= CAPS_LIST_MIN) return clampCapsListWidth(raw);
  } catch {
    // ignore storage errors
  }
  return clampCapsListWidth(320);
}
function startCapsListResize(event: MouseEvent) {
  event.preventDefault();
  const startX = event.clientX;
  const startWidth = capsListWidth.value;
  const onMove = (e: MouseEvent) => {
    capsListWidth.value = clampCapsListWidth(startWidth + (e.clientX - startX));
  };
  const onUp = () => {
    window.removeEventListener('mousemove', onMove);
    window.removeEventListener('mouseup', onUp);
    try {
      localStorage.setItem(CAPS_LIST_WIDTH_KEY, String(capsListWidth.value));
    } catch {
      // ignore storage errors
    }
  };
  window.addEventListener('mousemove', onMove);
  window.addEventListener('mouseup', onUp);
}
/** 窗口变窄时把已存/已拖的宽度收回来，否则上一次会话的值会把详情栏挤没。 */
function syncCapsListWidthToViewport(): void {
  const next = clampCapsListWidth(capsListWidth.value);
  if (next !== capsListWidth.value) capsListWidth.value = next;
}

// ── 技能编辑脏状态：切换条目前确认，页脚常显未保存提示 ──
const skillFormSnapshot = ref('');
function skillSnapshotOf(): string {
  return [
    formName.value,
    formDescription.value,
    formKeywords.value,
    formCategory.value,
    formAlways.value,
    formSystem.value,
    formContent.value,
  ].join('\u0000');
}
const skillFormDirty = computed(
  () =>
    (editing.value || creating.value) &&
    !!skillFormSnapshot.value &&
    skillSnapshotOf() !== skillFormSnapshot.value,
);

/** 有未保存改动时询问；返回 false = 取消当前动作（全局确认框，2026-10）。 */
async function confirmDiscardSkillEdit(): Promise<boolean> {
  if (!skillFormDirty.value) return true;
  return confirmDialog('技能编辑尚未保存，放弃更改？', {
    title: '放弃未保存的编辑',
    danger: true,
    confirmText: '放弃',
  });
}

// ── 工具工作台（2026-09-23 重排版，与技能工作台同构）──
//
// 背景（实测）：24 个工具的 category 全是 `builtin`，「按分类」分组只剩一个
// 「内置工具」；行内只有名字，判断用途/归属要逐个点开；无搜索无筛选。
// 工具的真实归属是 package（门控单位），故默认按包分组。

type ToolFilter = 'all' | 'enabled' | 'disabled';
const toolSearch = ref('');
const toolFilter = ref<ToolFilter>('all');
/**
 * 分组维度。
 *
 * `node`（2026-12）= 按**来源节点**分组：本机工具一组，每个联邦 peer 一组。
 * 联邦代理工具在 Core 侧带 `package = echo-agent.federation.<peer>`，按包分组
 * 时它们会被拆成几个长包名的组、与本机工具混在一屏，看不出"哪些能力来自别的
 * 机器"；这一维直接把来源摊开。
 */
const toolGroupBy = ref<'node' | 'package' | 'category' | 'flat'>('node');

const TOOL_FILTERS: { key: ToolFilter; label: string }[] = [
  { key: 'all', label: '全部' },
  { key: 'enabled', label: '已启用' },
  { key: 'disabled', label: '已禁用' },
];

const TOOL_GROUP_OPTIONS = [
  { label: '按节点', value: 'node' },
  { label: '按包', value: 'package' },
  { label: '按分类', value: 'category' },
  { label: '平铺', value: 'flat' },
];

/**
 * 工具页的**管理节点**（Panel 上游名）。
 *
 * 与模块页同一套三件套（`moduleCore` / `moduleCoreEffective` / `moduleCatalog`），
 * 原因也同一个：`state.tools` 是"最后推送的那份"，多上游下切节点必须换源，
 * 否则用户以为在看 A 机器，实际是 B 机器最后回的那份。
 */
const toolCore = ref<string | null>(state.activeRegion);
watch(
  () => state.activeRegion,
  (next) => {
    toolCore.value = next;
  },
);
/** 可选节点：上游 ∪ 人格归属 core ∪ 已知的 toolsByCore 键。 */
const toolCoreOptions = computed(() => {
  const ids = new Set<string>();
  for (const u of state.upstreams) ids.add(u.name);
  for (const t of state.teams) if (t.core) ids.add(t.core);
  for (const k of Object.keys(state.toolsByCore)) if (k) ids.add(k);
  if (state.activeRegion) ids.add(state.activeRegion);
  return [...ids].sort((a, b) => a.localeCompare(b, 'en'));
});
/** 实际生效的节点（未显式选择时回退 activeRegion → 唯一来源）。 */
const toolCoreEffective = computed<string | null>(() => {
  if (toolCore.value) return toolCore.value;
  if (state.activeRegion) return state.activeRegion;
  const known = Object.keys(state.toolsByCore);
  return known.length === 1 ? known[0] : null;
});
/**
 * 当前节点的工具清单。取数顺位与 `moduleCatalog` 完全一致：
 * 显式选定 → 唯一来源（单上游无信封时键是空串）→ `state.tools` 兼容视图。
 */
const toolCatalog = computed<ToolInfo[]>(() => {
  const known = Object.keys(state.toolsByCore);
  // 从未归档过（旧 Core 不带 core 标记 / 清单一帧还没到）：只能用兼容视图。
  // 少了这一条，多上游下刚打开工具页会闪一屏空白，而不是先给人看手里那份。
  if (known.length === 0) return state.tools;
  const key = toolCoreEffective.value;
  if (key == null) {
    return known.length === 1 ? (state.toolsByCore[known[0]] ?? []) : state.tools;
  }
  const exact = state.toolsByCore[key];
  if (exact) return exact;
  if (known.length === 1) return state.toolsByCore[known[0]] ?? [];
  return [];
});

function toolMatchesFilter(t: ToolInfo, filter: ToolFilter): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'enabled':
      return t.enabled;
    case 'disabled':
      return !t.enabled;
  }
}

const toolFilterCounts = computed(() => {
  const counts: Record<ToolFilter, number> = {
    all: toolCatalog.value.length,
    enabled: 0,
    disabled: 0,
  };
  for (const t of toolCatalog.value) {
    if (t.enabled) counts.enabled += 1;
    else counts.disabled += 1;
  }
  return counts;
});

const filteredTools = computed(() => {
  const needle = toolSearch.value.trim().toLowerCase();
  return toolCatalog.value.filter((t) => {
    if (!toolMatchesFilter(t, toolFilter.value)) return false;
    if (!needle) return true;
    return (
      t.name.toLowerCase().includes(needle) ||
      (t.description ?? '').toLowerCase().includes(needle)
    );
  });
});

/**
 * 工具包显示名（联邦包 → `节点 <友好名>（联邦）`，其余 → 包的中文名）。
 *
 * 判据与措辞的单一来源是 `capabilities.ts::toolGroupLabel`——智能体配置弹层
 * 的工具清单用同一个函数，两处不再各写一份联邦前缀判断（此前这里单独实现
 * 过一次，改一处忘另一处就会出现"设置页好看、弹层还是长包名"）。
 */
function toolPackageLabel(pkg: string | null | undefined, standalone: string): string {
  return toolGroupLabel(pkg, state.modules, standalone);
}

/**
 * 联邦 peer 的链路状态提示（`Online` / `Offline` / 未知）。
 *
 * 为什么要在工具列表里标：peer 掉线时 Core **不摘除**它的代理工具（清单是
 * 注册表快照，不是连通性探针），于是界面上 9 个工具照常列着、点下去必然
 * 失败。把这句写在组标题旁，用户就能把"工具坏了"和"节点离线"分开。
 *
 * 取数顺序与 `federation-names.ts` 一致：先看当前节点的联邦快照，再看
 * 所有 core 的归档（同一 peer 名可能在别的 core 上也有配置）；
 * 都不认识 = 未知（不猜"在线"）。
 */
function peerLinkHint(peer: string): string | undefined {
  const status = state.federation ?? state.federations?.[toolCoreEffective.value ?? ''];
  const exact = status?.peers?.find((p) => p.name === peer);
  if (exact) {
    return exact.link === 'Online'
      ? '联邦链路在线：调用经本机中继到该节点执行'
      : `联邦链路离线（${exact.last_error || '未连接'}）：工具仍在清单里，但调用会失败`;
  }
  for (const fed of Object.values(state.federations ?? {})) {
    const p = fed?.peers?.find((x) => x.name === peer);
    if (p) {
      return p.link === 'Online' ? '联邦链路在线：调用经本机中继到该节点执行' : '联邦链路离线：工具仍在清单里，但调用会失败';
    }
  }
  return undefined;
}

/**
 * 工具分组：按节点 / 按包 / 按分类 / 平铺（无包工具归「独立工具」）。
 *
 * 「按节点」是本页回答"这些能力从哪来"的维度：本机一组，每个联邦 peer 一组。
 * 分组键用 `peer:<配置名>`（配置名稳定，友好名只是展示层），并在 `hint` 里
 * 标出 peer 当前的链路状态——离线节点的工具仍在清单里（Core 不摘除），只是
 * 调用必然失败，这个区别必须在界面上说清，否则用户会以为工具坏了。
 */
const toolWorkbenchGroups = computed(() => {
  const groups = new Map<string, { title: string; hint?: string; items: ToolInfo[] }>();
  const push = (key: string, title: string, hint: string | undefined, t: ToolInfo) => {
    if (!groups.has(key)) groups.set(key, { title, hint, items: [] });
    groups.get(key)!.items.push(t);
  };
  for (const t of filteredTools.value) {
    if (toolGroupBy.value === 'flat') {
      push('__all__', '全部工具', undefined, t);
    } else if (toolGroupBy.value === 'node') {
      const peer = federationPeerOf(t.package);
      if (!peer) {
        push('__local__', '本机工具', undefined, t);
      } else {
        push(`peer:${peer}`, `节点 ${federatedPeerLabel(peer)}`, peerLinkHint(peer), t);
      }
    } else if (toolGroupBy.value === 'package') {
      const pkg = t.package?.trim();
      const key = pkg ? `pkg:${pkg}` : '__standalone__';
      const peer = federationPeerOf(pkg);
      // 联邦包的禁用判据不适用：`disabledModuleIds` 记的是**模块**失败，
      // 而 peer 的可用性由联邦链路决定（见 `peerLinkHint`）。
      const hint = peer
        ? peerLinkHint(peer)
        : pkg && disabledModuleIds.value.has(pkg)
          ? '所属包已禁用，包内工具当前不可用'
          : undefined;
      push(key, toolPackageLabel(pkg, '独立工具'), hint, t);
    } else {
      const cat = t.category?.trim()
        ? t.category === 'builtin'
          ? TOOL_BUILTIN
          : t.category === 'federation'
            ? TOOL_FEDERATION
            : t.category
        : TOOL_OTHER;
      push(`cat:${cat}`, cat, undefined, t);
    }
  }
  const entries = [...groups.entries()].map(([key, v]) => ({
    key,
    title: v.title,
    hint: v.hint,
    items: v.items.sort((a, b) => a.name.localeCompare(b.name, 'en')),
  }));
  if (toolGroupBy.value === 'flat') return entries;
  return entries.sort((a, b) => {
    if (a.key === '__standalone__') return 1;
    if (b.key === '__standalone__') return -1;
    return a.title.localeCompare(b.title, 'en');
  });
});

/** 工具所属包是否被模块全局禁用（禁用后包内工具对模型不可见）。 */
function toolPackageDisabled(t: ToolInfo): boolean {
  return !!t.package && disabledModuleIds.value.has(t.package);
}

function quickToggleTool(tool: ToolInfo, enabled: boolean) {
  // 定向到工具页当前选中的**管理节点**：不带 targetCore 会兜底落到运行区域，
  // 用户在多上游下切到另一台机器再点启停，要么改错机器（同名工具），要么
  // 目标节点根本没有这个工具而静默失败（2026-12 修）。
  sendCommand({ ToggleTool: { name: tool.name, enabled } }, toolCoreEffective.value ?? undefined);
}
/** 工具使用面（被谁使用）：按 TeamsList 反查（与技能同一套四态）。 */
const toolUsageRows = computed(() => {
  const tool = selectedTool.value;
  if (!tool) return [] as { team: string; label: string; variant: 'primary' | 'error' | 'info' | 'success' }[];
  const rows: { team: string; label: string; variant: 'primary' | 'error' | 'info' | 'success' }[] = [];
  for (const t of state.teams) {
    const name = t.name || t.id;
    if ((t.disabled_tools ?? []).includes(tool.name)) {
      rows.push({ team: name, label: '已禁用', variant: 'error' });
    } else if ((t.enabled_tools ?? []).length && !(t.enabled_tools ?? []).includes(tool.name)) {
      rows.push({ team: name, label: '未列入白名单', variant: 'info' });
    } else {
      rows.push({ team: name, label: '可用', variant: 'success' });
    }
  }
  return rows;
});

/** 包内成员（工具 / 技能名列表）；模块详情与工具详情的「所属包」共用。 */
function packageMembers(pkgId: string | undefined): { tools: string[]; skills: string[] } {
  if (!pkgId) return { tools: [], skills: [] };
  return {
    tools: state.tools.filter((t) => t.package === pkgId).map((t) => t.name),
    skills: state.skills.filter((s) => s.package === pkgId).map((s) => s.name),
  };
}

/** 参数 Schema → 表格行（object 的 properties/required；非对象返回空）。 */
const toolParamRows = computed(() => {
  const schema = selectedTool.value?.parameters as
    | { properties?: Record<string, { type?: string; description?: string }>; required?: string[] }
    | null
    | undefined;
  const props = schema?.properties;
  if (!props) return [] as { name: string; type: string; required: boolean; description: string }[];
  const required = new Set(schema?.required ?? []);
  return Object.entries(props).map(([name, def]) => ({
    name,
    type: def?.type ?? '—',
    required: required.has(name),
    description: def?.description ?? '',
  }));
});

// 参数视图：表格 / JSON 原文
const toolParamMode = ref<'table' | 'json'>('table');
watch(
  () => selectedTool.value?.name,
  () => {
    toolParamMode.value = 'table';
    toolParamText.value = '';
    moduleInfoOpen.value = false;
  },
);
const toolParamText = ref('');
async function copyToolParams() {
  const text = paramText(selectedTool.value as ToolInfo);
  toolParamText.value = text;
  try {
    await navigator.clipboard.writeText(text);
    window.setTimeout(() => (toolParamText.value = ''), 1500);
  } catch {
    // 剪贴板不可用时保留文本可见，用户可手动复制
  }
}

// ── 模块工作台（2026-09-23 重排版）──
//
// 背景（实测）：9 个模块按 kind 分成 6 组，`Turn Runner`（英文）与
// 「工具」「技能」两组名误导；三类语义完全不同的模块（整包门控 / 平台通道 /
// 循环模式）平铺混排；详情一行塞满 ID/Package/Entry/Author。
// 门控语义分组把「影响面最大的整包门控」提到最上，模式模块单独成组并注明
// 「互斥；全局停用 ≠ 切换某智能体模式」。

/**
 * 模块筛选维度：**按运行态的可观测性分层**，不按"启用/禁用"。
 *
 * 三层事实（2026-11 核实，D1）：
 * 1. `emit_modules_list` 只筛 `enabled`（禁用即卸载），清单里根本没有
 *    `enabled = false` 的行——所以没有「已禁用」这一档；
 * 2. **清单存在 ≠ 已就绪**：`ModuleInfo.error` 是独立字段（挂载被跳过/外部
 *    进程起不来），那一行的 `enabled` 仍是 true；
 * 3. `state` 只有外部进程（`modules.toml` 的 stdio 条目 / 实例门控壳）才有：
 *    `pending` / `ready` / `draining` / `stopped` / `failed`。**进程内模块的
 *    state 是空串**，空串不可推断"就绪"——既可能挂好也可能没挂。
 *
 * 于是三档：`ready`（能证成就绪）/ `failed`（能证成失败）/ `unready`
 * （其余，含"进程内无字段 → 没证据"与"启动中/停止中/已停止"）。此前那档
 * 叫「正常」、判据是 `state !== 'failed'`——把"没证据"说成了"正常"。
 */
type ModuleFilter = 'all' | 'ready' | 'unready' | 'failed';
const moduleSearch = ref('');
const moduleFilter = ref<ModuleFilter>('all');
const moduleGroupBy = ref<'tag' | 'semantic' | 'kind' | 'flat'>('tag');
const moduleCore = ref<string | null>(state.activeRegion);
// 跟随运行区域（2026-10 多 Core）：选择器初值在挂载时快照，设置页开着期间
// activeRegion 被 TeamsList 校正 / 上游增删改变时不跟随 → 模块面板停在旧 core，
// 与同页其他分类指向不同机器（用户以为改的是"当前这台"）。
watch(
  () => state.activeRegion,
  (next) => {
    moduleCore.value = next;
    selectedModule.value = null;
  },
);
/** 可选的管理节点：上游名 ∪ 人格归属 core ∪ 已知的 modulesByCore 键。 */
const moduleCoreOptions = computed(() => {
  const ids = new Set<string>();
  for (const u of state.upstreams) ids.add(u.name);
  for (const t of state.teams) if (t.core) ids.add(t.core);
  for (const k of Object.keys(state.modulesByCore)) if (k) ids.add(k);
  if (state.activeRegion) ids.add(state.activeRegion);
  return [...ids].sort((a, b) => a.localeCompare(b, 'en'));
});
/**
 * 实际生效的管理节点（选择器显示值）。
 *
 * 未显式选择时回退 activeRegion；再回退"唯一来源"——单上游配置下中继不加
 * 信封，事件里没有 core 名（`modulesByCore` 的键是空串），而选择器的选项
 * 来自上游名，两者永远对不上。此时显示唯一来源，才不会出现"选了个节点却
 * 一片空白"。
 */
const moduleCoreEffective = computed<string | null>(() => {
  if (moduleCore.value) return moduleCore.value;
  if (state.activeRegion) return state.activeRegion;
  const known = Object.keys(state.modulesByCore);
  return known.length === 1 ? known[0] : null;
});
/**
 * 当前节点的模块列表。
 *
 * 取数顺位：显式选定 / activeRegion 的归档 → **唯一来源**（单上游无壳场景，
 * 键为空串）→ `state.modules`（Core 只在"本节点是管理目标"时才更新它，
 * 等价于当前节点的兼容视图）。
 *
 * ⚠️ 不要用 `state.modules` 直接当列表：多 Core 下它是"最后推送的那份"，
 * 选了别的节点会串显。
 */
const moduleCatalog = computed(() => {
  const known = Object.keys(state.modulesByCore);
  const key = moduleCoreEffective.value;
  if (key == null) {
    // 尚未选定节点：只有一个来源就用它，否则用 Core 维护的兼容视图
    // （`state.modules` 只在"本节点是管理目标"时被更新）。
    return known.length === 1 ? (state.modulesByCore[known[0]] ?? []) : state.modules;
  }
  const exact = state.modulesByCore[key];
  if (exact) return exact;
  // 单来源但键对不上（单上游无信封时键是空串，或选择器里是上游名）：
  // 只有一份数据就直接用它，避免"选了个节点却一片空白"。
  if (known.length === 1) return state.modulesByCore[known[0]] ?? [];
  // 多来源且该节点还没推数据 → 空列表（绝不回退，否则串显别个节点）。
  return [];
});

/**
 * 列表行里的**短 id**：剥掉公共前缀 `echo-agent.`。
 *
 * 为什么剥：列表宽 250px，`echo-agent.management.panel`（27 字符）单独一行
 * 就吃满，name 会被挤成省略号。而前缀对所有内置模块都一样——留着它只是让
 * 每个行首都重复一遍同样的十一个字符，区分度全在后半段。
 *
 * 只对**恰好以 `echo-agent.` 开头**的 id 生效：外部模块（子进程）的 id 是
 * 装它的人定的，不该被本仓的命名习惯截断。
 *
 * 完整 id 进 `title` 与详情页的技术信息区（那里本来就有）。
 */
function moduleShortId(id: string): string {
  const prefix = 'echo-agent.';
  return id.startsWith(prefix) ? id.slice(prefix.length) : id;
}

/** 当前节点的模块依赖模型（模块 → 服务键 → 模块，含未被模块满足的键）。 */
const moduleDepModel = computed(() => buildModuleDependencyModel(moduleCatalog.value));

/**
 * 「无模块提供者」的两种事实，按模块聚合成行（一个模块一行，键用「、」连接）。
 *
 * 为什么聚合：本部署有 9 个模块共十几个宿主接缝键，逐条渲染会刷出十几行，
 * 挤掉画布；按模块聚合成 9 行仍然完整，且符合"这个模块还跟什么打交道"的
 * 阅读方式。
 */
function groupServiceRefs(refs: { moduleId: string; key: string; optional: boolean }[]) {
  const rows = new Map<string, { moduleId: string; keys: string[] }>();
  for (const ref of refs) {
    const row = rows.get(ref.moduleId) ?? { moduleId: ref.moduleId, keys: [] };
    row.keys.push(ref.optional ? `${ref.key}（可选）` : ref.key);
    rows.set(ref.moduleId, row);
  }
  return [...rows.values()];
}
const moduleHostProvidedRows = computed(() => groupServiceRefs(moduleDepModel.value.hostProvided));
const moduleMissingRows = computed(() => groupServiceRefs(moduleDepModel.value.missing));
/** 模块工作区的展示形态：列表（默认）/ 依赖树。 */
const moduleViewMode = ref<'list' | 'deps'>('list');

const MODULE_FILTERS: { key: ModuleFilter; label: string; hint: string }[] = [
  { key: 'all', label: '全部', hint: '当前管理节点的模块清单（Core 只下发 enabled 的模块）' },
  { key: 'ready', label: '就绪', hint: '外部进程运行态为 ready（Core 已握手）——这是唯一能证成"在跑"的证据' },
  { key: 'unready', label: '未确认', hint: '没有就绪证据：进程内实现没有运行态字段，或外部进程处于启动中/停止中/已停止' },
  { key: 'failed', label: '失败', hint: '已知失败：挂载失败（error）或外部进程运行态 failed' },
];

const MODULE_GROUP_OPTIONS = [
  { label: '按仓库（内部 / 外部）', value: 'tag' },
  { label: '按门控语义', value: 'semantic' },
  { label: '按 kind', value: 'kind' },
  { label: '平铺', value: 'flat' },
];

/** 门控语义分类（单一来源：分组、行内徽标、详情文案共用）。 */
const MODULE_SEMANTIC_LABELS: Record<string, string> = {
  gated: '包维度门控',
  channel: '平台通道',
  mode: '模式模块（互斥）',
  other: '其它',
};

function moduleSemantic(p: ModuleInfo): 'gated' | 'channel' | 'mode' | 'other' {
  if (p.kind === 'loop') return 'mode';
  if (isInstanceModuleKind(p.kind) || p.kind === 'management') return 'channel';
  // 「包维度门控」= Core 判定的 persona 作用域（旧 Core 无该字段时退回 false，
  // 与删除清单前的行为一致：那时也不在清单里就不会是 gated）。
  if (p.gating === 'persona') return 'gated';
  return 'other';
}

/**
 * 模块的**仓库归属分组**：内部 / 外部（2026-12 改口径：按代码在哪个仓库）。
 *
 * 判据是 `ModuleInfo.repo_origin`（Core 下发）：
 * - `self` → 内部组（本仓 EchoAgentCore 的代码：编译进 Core 的模块 + 本仓
 *   stdio 模块 `echo-agent.mcp`——它的 `tag` 是 `outside`，但代码在本仓）；
 * - `external` → 外部组（独立仓：git 依赖编入的 workspace / prodoc /
 *   subagent、EchoAgentPanel 仓的 panel.web、平台实例、其余 stdio 条目）；
 * - 旧 Core 没有 `repo_origin`（空串）→ 回落 `tag`（`inner` / `outside`）；
 *   两者都没有 → `unknown`，单独归一组而不是猜一个。
 *
 * 与 `runtime`（实现在不在本进程）/ `builtin`（manifest 是否编译进本二进制）
 * 正交——分组只读 Core 下发的字段，Panel 不自己按 runtime 推。
 */
function moduleBucket(p: ModuleInfo): 'inner' | 'outside' | 'unknown' {
  if (p.repo_origin === 'self') return 'inner';
  if (p.repo_origin === 'external') return 'outside';
  if (p.tag === 'inner' || p.tag === 'outside') return p.tag;
  return 'unknown';
}
const MODULE_BUCKET_LABELS = {
  inner: '内部模块',
  outside: '外部模块',
  unknown: '未标注',
} as const;
const MODULE_BUCKET_HINTS: Record<string, string | undefined> = {
  inner: '本仓代码（EchoAgentCore）：编译进 Core 的模块 + 本仓 stdio 模块（echo-agent.mcp）',
  outside: '仓库外（独立仓）：git 依赖编入的 workspace / prodoc / subagent、Panel 仓模块、平台实例、其余 stdio 条目',
  unknown: '旧版 Core 未下发 repo_origin / tag 字段（升级 Core 后归位）',
};

/** 技术信息里的「Tag」行：Core 下发的**原始 tag**（`inner` / `outside` / 空）。 */
function moduleRawTag(p: ModuleInfo): string {
  return p.tag || '—';
}

/**
 * 模块**代码归属的仓库**（「外部来源」判据，2026-12 改口径）。
 *
 * - `self` = 本仓（EchoAgentCore，`source/modules/*` 的代码）——含走
 *   `modules.toml` stdio 条目的本仓模块（`echo-agent.mcp`）；
 * - `external` = 仓库外（独立仓）：以 git 依赖编译进来的 workspace / prodoc /
 *   subagent / panel.web、实例模块的实现进程、其余 stdio 条目（checklist 等）。
 *
 * 判据由 Core 下发（`ModuleInfo.repo_origin`）——它才知道模块代码从哪来。
 * 旧 Core 没有该字段（空串）→ 回落旧判据 `builtin`：`builtin = false`
 * 即外部来源（那时把本仓的 mcp 也标成外部来源，升级 Core 后归位）。
 */
function moduleOrigin(p: ModuleInfo): 'self' | 'external' {
  if (p.repo_origin === 'self' || p.repo_origin === 'external') return p.repo_origin;
  return p.builtin === false ? 'external' : 'self';
}
const MODULE_ORIGIN_LABELS = { self: '本仓', external: '外部来源' } as const;
/** 来源徽标（只在「外部来源」时显示——默认情况不必占视觉）。 */
function moduleOriginBadge(p: ModuleInfo): string {
  return moduleOrigin(p) === 'external' ? MODULE_ORIGIN_LABELS.external : '';
}

/** 实现是否跑在独立子进程（**与分组无关的独立维度**）。 */
function moduleIsSubprocess(p: ModuleInfo): boolean { return p.runtime === 'subprocess'; }
const MODULE_RUNTIME_LABELS = { subprocess: '独立进程', in_process: '进程内' } as const;
/** 运行形态的人读标签（旧 Core 缺字段 → 进程内）。 */
function moduleRuntimeLabel(p: ModuleInfo): string {
  return MODULE_RUNTIME_LABELS[p.runtime === 'subprocess' ? 'subprocess' : 'in_process'];
}

/**
 * 运行态的**原始值**（Core 的 `ModuleInfo.state`）；空串 = Core 没给这个字段。
 *
 * 只有外部进程（`modules.toml` 的 stdio 条目、实例门控壳）才有独立运行态；
 * 进程内实现的空串**不可推断就绪**——它是"无从观测"，不是"正常"。
 */
function moduleRawState(p: ModuleInfo): string {
  return (p.state ?? '').trim();
}

const MODULE_RUNTIME_STATE_LABELS: Record<string, string> = {
  pending: '启动中',
  ready: '就绪',
  draining: '停止中',
  stopped: '已停止',
  failed: '失败',
};

/**
 * `state` 的人读标签；**未识别的值原样返回**（新 Core 加了枚举值时不该静默
 * 消失——宁可显示 `restarting` 也不要显示空白）。空串 → 空串。
 */
function moduleStateLabel(p: ModuleInfo): string {
  const raw = moduleRawState(p);
  if (!raw) return '';
  return MODULE_RUNTIME_STATE_LABELS[raw] ?? raw;
}

/**
 * 面板能断言的运行态**只有四类**（2026-11 D1 核实）：
 *
 * - `ready`：外部进程 `state = ready`（Core 已握手）——唯一能证成"在跑"；
 * - `not_ready`：外部进程在 `pending` / `draining` / `stopped`（可观测但没就绪）；
 * - `failed`：`error` 非空（挂载被跳过 / 外部进程起不来）或 `state = failed`；
 * - `unknown`：`state` 为空（进程内实现、旧 Core）——**没有证据**，
 *   既不能说就绪也不能说失败。
 *
 * 判定顺序很重要：`error` 优先于 `state`。外部进程失败时 Core 会把
 * `SubprocessStatus.error` 补进 `error`（`descriptors()` 里只补空位），
 * 于是"起不来"能同时有两个信号，而挂载失败的进程内模块只有 `error`。
 */
type ModuleRunStatus = 'ready' | 'not_ready' | 'failed' | 'unknown';

function moduleRunStatus(p: ModuleInfo): ModuleRunStatus {
  if (moduleMountError(p)) return 'failed';
  const raw = moduleRawState(p);
  if (raw === 'failed') return 'failed';
  if (raw === 'ready') return 'ready';
  if (raw === 'pending' || raw === 'draining' || raw === 'stopped') return 'not_ready';
  return 'unknown';
}

/** 运行态的一词结论（行卡徽标 / 详情「运行态」行共用）。 */
function moduleRunStatusText(p: ModuleInfo): string {
  switch (moduleRunStatus(p)) {
    case 'ready':
      return '就绪';
    case 'failed':
      return '失败';
    case 'not_ready':
      return moduleStateLabel(p) || '未就绪';
    default:
      return moduleStateLabel(p) || '未观测';
  }
}

/**
 * 运行态的**判定依据**（tooltip / 详情里那行「依据」）。
 *
 * 写清"凭什么是这个结论"，因为面板最容易犯的错就是把"没数据"说成"正常"。
 */
function moduleRunStatusHint(p: ModuleInfo): string {
  const restartNote = moduleRestartNote(p);
  const tail = restartNote ? ` · ${restartNote}` : '';
  switch (moduleRunStatus(p)) {
    case 'ready':
      return `外部进程 state = ready（Core 已握手，独立 PID）${tail}`;
    case 'failed':
      if (moduleMountError(p)) {
        const kind = moduleIsExternalEntry(p) ? '外部进程没起来' : '挂载被跳过';
        return `${kind}：${moduleMountError(p)}${tail}`;
      }
      return `运行态 state = failed${tail}`;
    case 'not_ready':
      return `外部进程 state = ${moduleRawState(p)}（未就绪）${tail}`;
    default:
      return moduleRawState(p)
        ? `Core 下发了未识别的运行态「${moduleRawState(p)}」`
        : moduleIsSubprocess(p)
          ? 'Core 未下发独立进程的运行态，无法确认是否就绪。'
          : '进程内实现：没有独立运行态字段。清单只说明它已启用（Core 只下发 enabled 的模块），是否挂载成功看不出来——能看到的只是"没有 error"';
  }
}

/** 行卡徽标文本：`ready` 与"进程内无字段"都不喊，只标异常与过渡态。 */
function moduleRowStateBadge(p: ModuleInfo): string {
  const status = moduleRunStatus(p);
  if (status === 'ready') return '';
  if (status === 'failed') return '失败';
  // not_ready → 启动中/停止中/已停止；unknown 且无 state → 空串（不喊）。
  return moduleStateLabel(p);
}

function moduleMatchesFilter(p: ModuleInfo, filter: ModuleFilter): boolean {
  const status = moduleRunStatus(p);
  switch (filter) {
    case 'all':
      return true;
    case 'ready':
      return status === 'ready';
    case 'unready':
      return status === 'unknown' || status === 'not_ready';
    case 'failed':
      return status === 'failed';
  }
}

const moduleFilterCounts = computed(() => {
  const counts: Record<ModuleFilter, number> = {
    all: moduleCatalog.value.length,
    ready: 0,
    unready: 0,
    failed: 0,
  };
  for (const p of moduleCatalog.value) {
    switch (moduleRunStatus(p)) {
      case 'ready':
        counts.ready += 1;
        break;
      case 'failed':
        counts.failed += 1;
        break;
      // unknown（进程内无字段）与 not_ready（启动中/停止中/已停止）同属"没就绪证据"
      default:
        counts.unready += 1;
    }
  }
  return counts;
});

/**
 * 清单里是否有"运行态未观测"的模块——决定列表头那条点义说明出不出。
 *
 * 绝大多数部署的模块都是进程内的（`state` 空），这条说明用来挡住最容易被
 * 误读的一步：**清单里有这一行 ≠ 它已经挂好**。
 */
const moduleHasUnobserved = computed(() =>
  moduleCatalog.value.some((p) => moduleRunStatus(p) === 'unknown'),
);

const filteredModules = computed(() => {
  const needle = moduleSearch.value.trim().toLowerCase();
  return moduleCatalog.value.filter((p) => {
    if (!moduleMatchesFilter(p, moduleFilter.value)) return false;
    if (!needle) return true;
    return (
      p.name.toLowerCase().includes(needle) ||
      p.id.toLowerCase().includes(needle) ||
      (p.description ?? '').toLowerCase().includes(needle)
    );
  });
});

/** 模块分组：门控语义 / kind / 平铺。 */
const moduleWorkbenchGroups = computed(() => {
  const groups = new Map<string, { title: string; hint?: string; items: ModuleInfo[] }>();
  const push = (key: string, title: string, hint: string | undefined, p: ModuleInfo) => {
    if (!groups.has(key)) groups.set(key, { title, hint, items: [] });
    groups.get(key)!.items.push(p);
  };
  const SEMANTIC_HINT: Record<string, string | undefined> = {
    gated: '禁用 = 其包内全部工具/技能对所有智能体不可见',
    channel: '平台连接与管理通道；管理面禁用会切断 Panel 通信（受保护）',
    mode: '互斥模式：每智能体的循环模式在「智能体」配置里选；此处全局停用 = 卸载 echo-loop 驱动（两个都停回退内置循环）',
    other: undefined,
  };
  const ORDER: Record<string, number> = { gated: 0, channel: 1, mode: 2, other: 3 };
  for (const p of filteredModules.value) {
    if (moduleGroupBy.value === 'flat') {
      push('__all__', '全部模块', undefined, p);
    } else if (moduleGroupBy.value === 'tag') {
      const bucket = moduleBucket(p);
      push(`tag:${bucket}`, MODULE_BUCKET_LABELS[bucket], MODULE_BUCKET_HINTS[bucket], p);
    } else if (moduleGroupBy.value === 'semantic') {
      const sem = moduleSemantic(p);
      push(`sem:${sem}`, MODULE_SEMANTIC_LABELS[sem], SEMANTIC_HINT[sem], p);
    } else {
      const cat = MODULE_KIND_LABELS[p.kind] ?? p.kind;
      push(`kind:${cat}`, cat, undefined, p);
    }
  }
  const entries = [...groups.entries()].map(([key, v]) => ({
    key,
    title: v.title,
    hint: v.hint,
    items: v.items.sort((a, b) => a.id.localeCompare(b.id, 'en')),
  }));
  if (moduleGroupBy.value !== 'semantic') return entries;
  return entries.sort(
    (a, b) =>
      (ORDER[a.key.replace('sem:', '')] ?? 9) - (ORDER[b.key.replace('sem:', '')] ?? 9),
  );
});

/** 管理面模块受保护（禁用即断连自锁；kind 判定与 core 的拒绝对齐）。 */
function moduleProtected(p: ModuleInfo): boolean {
  return p.id === MANAGEMENT_PANEL_MODULE_ID;
}

/** 模块「带来什么」：包内工具/技能（供列表徽标与详情 chip 展示）。 */
const moduleMembersById = computed(() => {
  const map = new Map<string, { tools: string[]; skills: string[] }>();
  for (const p of state.modules) {
    map.set(p.id, packageMembers(p.package || p.id));
  }
  return map;
});

function moduleMembers(p: ModuleInfo): { tools: string[]; skills: string[] } {
  return moduleMembersById.value.get(p.id) ?? { tools: [], skills: [] };
}

/** 模块使用面（被谁使用）：enabled_modules 白名单反查。 */
const moduleUsageRows = computed(() => {
  const module = selectedModule.value;
  if (!module) return [] as { team: string; label: string; variant: 'primary' | 'error' | 'info' | 'success' }[];
  const rows: { team: string; label: string; variant: 'primary' | 'error' | 'info' | 'success' }[] = [];
  for (const t of state.teams) {
    const name = t.name || t.id;
    const list = t.enabled_modules ?? [];
    if (list.length === 0 || list.includes(module.id)) {
      rows.push({ team: name, label: '已启用', variant: 'success' });
    } else {
      rows.push({ team: name, label: '未列入白名单', variant: 'info' });
    }
  }
  return rows;
});

/**
 * 卸载影响文案（按门控语义分派）。
 *
 * 没有"禁用"这个动作了，所以文案回答的是「**卸载**它会让什么消失」——
 * 那是用户真正要知道的后果（改 `modules.toml` 或删配置后重启 Core 才发生）。
 */
const moduleImpactText = computed(() => {
  const p = selectedModule.value;
  if (!p) return '';
  if (moduleProtected(p)) {
    return '「管理面」模块承载 Panel ↔ Core 的 management 通道：卸载即断连自锁（无法经界面恢复），所以它只能随 Core 一起启停。';
  }
  if (moduleIsExternalEntry(p)) {
    const members = moduleMembers(p);
    const tools = members.tools.length;
    const running = moduleRunStatus(p) === 'ready' || moduleRunStatus(p) === 'not_ready';
    return `外部模块（独立进程）：由 \`modules.toml\` 的 \`[[module]]\` 条目定义，随 Core 启动拉起、随 Core 退出停止${tools > 0 ? `，带来 ${tools} 个工具` : ''}。运行期只能重启（重新握手），不能就地卸载${
      running ? '。' : '；**它现在没有在跑**，热替换没有可用的子进程句柄，改配置后要重启 Core 服务。'
    }`;
  }
  const sem = moduleSemantic(p);
  if (sem === 'gated') {
    const members = moduleMembers(p);
    return `整包门控：它带来 ${members.tools.length} 个工具、${members.skills.length} 个技能；卸载后这些能力对所有智能体都不可见（含白名单内的智能体）。`;
  }
  if (sem === 'channel') {
    return '平台通道：卸载即撤销该实例 / 管理通道注册，对应平台会话与连接停止。';
  }
  if (sem === 'mode') {
    return '循环模块：提供 echo-loop 驱动与 `loop` 服务，卸载后 Agent 没有 turn 驱动（启动期就会明确失败）。';
  }
  return '进程内模块：随 Core 启动挂载，改动需要重启 Core 生效。';
});

// 详情「技术信息」折叠态 + 参数复制反馈文本（选中切换时重置，见上方 watch）
const moduleInfoOpen = ref(false);

/** 跳到指定分类并选中条目（交叉跳转：模块 ⇄ 包内工具/技能）。 */
function jumpToCategory(cat: CategoryKey, name: string) {
  activeCategory.value = cat;
  resetTransient();
  // 取数用**当前节点的 catalog**（工具/模块按管理节点归档），不读兼容视图
  // `state.tools` / `state.modules`——多上游下那可能是另一台机器的最后一份。
  if (cat === 'tool') {
    selectedTool.value = toolCatalog.value.find((t) => t.name === name) ?? null;
  } else if (cat === 'skill') {
    selectedSkill.value = state.skills.find((s) => s.name === name) ?? null;
  } else if (cat === 'module') {
    selectedModule.value = moduleCatalog.value.find((p) => p.id === name) ?? null;
  }
}

/** 当前分类是否存在「工作台」（筛选栏 + 可拖宽列表）：技能/工具/模块。 */
const hasWorkbench = computed(
  () =>
    activeCategory.value === 'skill' ||
    activeCategory.value === 'tool' ||
    activeCategory.value === 'module',
);
// ── 运行区域（多 Core）：「每个区域至少保留一个」判据 ──
/**
 * 可选运行区域 = 已配置上游 ∪ 当前运行区域 ∪ 已有 agent 的归属（同一口径
 * moduleCoreOptions）：上游列表尚未轮询到时也不至于给出空选项。
 */
const regionOptions = computed(() => {
  const ids = new Set(state.upstreams.map((u) => u.name));
  if (state.activeRegion) ids.add(state.activeRegion);
  for (const t of state.teams) if (t.core) ids.add(t.core);
  return [...ids].sort((a, b) => a.localeCompare(b, 'en'));
});
/** 是否多区域部署（决定「运行区域」选择器/徽标是否出现；单上游一律不显示）。 */
const multiRegion = computed(
  () => regionOptions.value.length > 1 || state.knownCores.size > 1,
);
/**
 * 同一区域（core）上的智能体数。
 *
 * 「至少保留一个」的判定必须按**该智能体所在区域**统计：一旦按合并后的
 * `state.teams.length` 判，`A 有 2 个 + B 有 1 个 = 3` 会让 B 的唯一一个也
 * 被允许删除——而区域只能靠"选中 agent"切换，B 删空后再无入口，整台机器
 * 从 UI 上失联。
 */
function teamsInCore(core: string | null | undefined): number {
  return state.teams.filter((t) => (t.core ?? null) === (core ?? null)).length;
}

// 智能体平铺列表：一律平等（去主智能体 2026-09）。排序键是 **(id, 区域)**：
// 多 Core 下同一个 id 可以在多台机器上各有一份，按 id 主序让它们相邻出现，
// 否则看起来就是"同一个名字错行显示了两次"（2026-10 多 Core 交互修复）。
const teamList = computed(() =>
  [...state.teams].sort(
    (a, b) =>
      a.id.localeCompare(b.id, 'en') || (a.core ?? '').localeCompare(b.core ?? '', 'en'),
  ),
);
/** 列表行是否显示区域徽标（多区域部署 + 该条有归属；单上游不占视觉）。 */
function showTeamRegion(core: string | null | undefined): boolean {
  return multiRegion.value && !!core;
}

// ── 条目选中 ──
async function selectSkillItem(s: SkillInfo) {
  // 已选同一技能的只读态：无需确认。编辑中（含点回同一行）都先确认脏改动，
  // 避免「点自己就把未保存内容丢掉」的静默数据丢失。
  const readOnlySame =
    selectedSkill.value?.name === s.name && !editing.value && !creating.value;
  if (!readOnlySame && !(await confirmDiscardSkillEdit())) return;
  resetTransient();
  skillMenuOpen.value = false;
  selectedSkill.value = s;
}
function selectToolItem(t: ToolInfo) {
  resetTransient();
  selectedTool.value = t;
}
function selectModuleItem(p: ModuleInfo) {
  resetTransient();
  selectedModule.value = p;
}
async function selectTeamItem(t: TeamInfo) {
  // 编辑中切条目（含点回自己——会重填表单）先走脏确认，防静默丢改动。
  if (!(await confirmDiscardTeamEdit())) return;
  editing.value = false;
  creating.value = false;
  selectedTeam.value = t;
  // 直接进入编辑态（无需再点"编辑"按钮）
  startTeamEdit(t);
}

// ── 空态提示 ──
const EMPTY_HINT: Record<CategoryKey, string> = {
  api: '',
  skill: '在左侧列表选择技能查看详情；或点右上角「新建技能」',
  tool: '在左侧列表选择工具，查看参数 Schema 与启停',
  module: '在左侧列表选择模块查看详情与启停',
  team: '在左侧列表选择智能体进行配置；或点右上角「新建智能体」',
  cores: '',
  panel: '',
  proxy: '',
  system: '',
  logs: '',
};
const showEmpty = computed(() => {
  switch (activeCategory.value) {
    case 'api':
    case 'logs':
    case 'proxy':
      return false;
    case 'skill':
      return !selectedSkill.value && !editing.value && !creating.value;
    case 'tool':
      return !selectedTool.value;
    case 'module':
      return !selectedModule.value;
    case 'team':
      return !selectedTeam.value && !teamEditing.value;
  }
});

/**
 * 移动端「详情态」：当前分类已选中条目（或处于编辑态）——此时隐藏条目列表、
 * 详情全宽显示（Master-Detail 二级导航；返回按钮见 closeMobileDetail）。
 * 仅工作台类（技能/工具/模块）与智能体有该形态；其余分类是整页表单，恒 false。
 */
const mobileDetailOpen = computed(() => {
  if (!isMobile.value) return false;
  switch (activeCategory.value) {
    case 'skill':
      return !!(selectedSkill.value || editing.value || creating.value);
    case 'tool':
      return !!selectedTool.value;
    case 'module':
      return !!selectedModule.value;
    case 'team':
      return !!(selectedTeam.value || teamEditing.value);
    default:
      return false;
  }
});

/** 工作台根节点的移动端类（列表态/详情态二选一；桌面 undefined = 原样）。 */
const mobileWorkspaceClass = computed(() => {
  if (!isMobile.value) return undefined;
  return mobileDetailOpen.value ? 'caps-workspace--mobile-detail' : 'caps-workspace--mobile-list';
});

/** 移动端详情「返回列表」：与各选择逻辑同口径先走脏确认，再清空选中/编辑态。 */
async function closeMobileDetail() {
  if (activeCategory.value === 'skill' && (editing.value || creating.value)) {
    if (!(await confirmDiscardSkillEdit())) return;
  }
  if (activeCategory.value === 'team' && teamEditing.value) {
    if (!(await confirmDiscardTeamEdit())) return;
  }
  resetTransient();
  selectedSkill.value = null;
  selectedTool.value = null;
  selectedModule.value = null;
  selectedTeam.value = null;
}

/**
 * 移动端详情态接入系统返回键（2026-12）。
 *
 * 窄屏进详情后列表被隐藏、只剩自己的「← 返回」按钮；在此之前没有任何
 * 返回键层栈登记（`back-layer.ts` 文件头写着「将来还有设置页的移动端
 * master-detail」，一直没做）→ Android 返回键直接退出 PWA。
 *
 * 与点「← 返回」同一条路：走 `closeMobileDetail()`（含丢弃改动的确认）。
 * 若用户在确认框里选了"继续编辑"，详情仍开着 —— 把层补压回去，下一次
 * 返回键仍然是退出详情，而不是退出应用。
 */
const SETTINGS_DETAIL_BACK_LAYER = 'settings-detail';

function onBackFromSettingsDetail(): void {
  void closeMobileDetail().then(() => {
    if (mobileDetailOpen.value) {
      pushBackLayer(SETTINGS_DETAIL_BACK_LAYER, onBackFromSettingsDetail);
    }
  });
}

watch(
  mobileDetailOpen,
  (open, was) => {
    if (open && !was) {
      pushBackLayer(SETTINGS_DETAIL_BACK_LAYER, onBackFromSettingsDetail);
    } else if (!open && was) {
      popBackLayer(SETTINGS_DETAIL_BACK_LAYER);
    }
  },
  { flush: 'post' },
);

onUnmounted(() => {
  // 组件卸载（切去其它视图）：层栈里不能留着已不存在的详情层，
  // 否则返回键会被一层已经关不掉的"空层"吃掉。
  popBackLayer(SETTINGS_DETAIL_BACK_LAYER);
});

// ── Team 成员编辑（ui-frame 表单模型，NeumorphismForm 受控）──
const teamFormId = ref('');
const teamFormName = ref('');
const teamFormDescription = ref('');
const teamFormPrompt = ref('');
const teamFormEnabled = ref(true);
const teamEditing = ref(false);
/**
 * 该智能体的**运行区域**（= 它所在的上游 Core 名；null = 单上游/未标注）。
 *
 * 多 Core 下这是「命令发到哪台机器」的唯一显式依据：SaveTeam / DeleteTeam /
 * ToggleTeam 全部按它定向投递。此前三者都不带目标 core，一律落在 activeRegion
 * ——在设置页编辑 B 机器上的智能体，命令实际发进 A；A 上没有该 id 时还会
 * **凭空新建一份同名副本**（2026-10 多 Core 交互修复）。
 */
const teamFormCore = ref<string | null>(null);

// ── 运行区域（Plan B）：agent 自带区域，Panel 统一管理/迁移 ──
/** 可迁移到的其他区域（= 已配置上游，排除该 agent 当前所在区域）。 */
const otherRegions = computed(() =>
  state.upstreams
    .map((u) => u.name)
    .filter((name) => name !== (selectedTeam.value?.core ?? null)),
);
/** 详情页「迁移到其他区域」下拉的选中值（空 = 取第一个可选区域）。 */
const moveTargetRegion = ref('');
async function doMoveRegion() {
  const team = selectedTeam.value;
  const target = moveTargetRegion.value || otherRegions.value[0] || '';
  if (!team || !target) return;
  // 统一口径：用**配置名**（`[cores].name`）——它是命令路由键，也是设置页里
  // 用户自己填的值；区域名（`evence-4090-24` 之类）放 `coreDisplay().title`
  // 里，在需要时悬停可见（见 `state.ts::coreDisplay`）。
  const from = coreDisplay(state, team.core).name;
  const to = coreDisplay(state, target).name;
  const ok = await confirmDialog(
    `把「${team.name}」的运行区域从「${from}」改为「${to}」？\n\n` +
      `· 在目标区域创建/更新该 agent\n` +
      `· 从当前区域删除\n\n` +
      `注意：会话历史仍留在原区域，不会随迁移搬走。`,
    { title: '迁移运行区域', danger: true, confirmText: '迁移' },
  );
  if (!ok) return;
  moveAgentToRegion(team, target);
  selectedTeam.value = null;
}
const teamFormDisabledTools = ref<string[]>([]);
const teamFormDisabledSkills = ref<string[]>([]);
const teamFormEnabledModules = ref<string[]>([]);
const teamFormEnabledTools = ref<string[]>([]);
const teamFormEnabledSkills = ref<string[]>([]);
const teamFormSystemSkills = ref<string[]>([]);
/** 编辑已有成员时 ID 锁定；新建时 ID 可自由输入 */
const teamFormIsEdit = ref(false);

// ── 脏检查（与技能工作台同构；2026-10 巡检补齐）──
// 此前 team 编辑无任何脏保护：点另一条、点「新建智能体」、切分类都会静默
// 丢弃未保存的表单改动（技能工作台早有 skillFormDirty + 切换确认）。
/**
 * 表单里没有输入控件、但必须原样透传的 persona 字段。
 *
 * `SaveTeam` 是整对象覆盖：Core 侧 `process_commands::save_team` 直接用命令
 * 字段构造 `AgentProfile`，漏发它会每次保存都清成“跟随全局默认配置”。
 */
const teamFormApiProfile = ref<string | null>(null);
/**
 * 该 agent 引用里的 `:模型` 段（`kimi:k3` 的 `k3`）。
 *
 * 下拉只能选到**供应商**，而引用允许写成 `供应商:模型`（临时指定模型，不复制
 * 配置）。回填只留供应商名、提交只送供应商名的话，用户的模型指定会被**静默
 * 抹掉**——他保存一次就发现"我设的 k3 没了"，且界面看不出发生过什么。
 * 所以这一段单独存着，提交时原样带回。
 */
const teamFormApiProfileModel = ref<string>('');
// token 配置在输入期间保留字符串，非法文本不能被当成 0 或 null 静默保存。
// 通过校验后才在 teamSaveCommand 中转为 number。
const teamFormMemoryLimit = ref('');
const teamFormContextWindow = ref('');
// Core 为兼容旧面板，会把已有覆盖值收到 None 时解释成“保留旧值”而不是
// “清除覆盖”。因此只有新建或原本就继承全局的字段才允许留空。
const teamFormMemoryLimitCanInherit = computed(
  () => !teamFormIsEdit.value || selectedTeam.value?.memory_limit_tokens == null,
);
const teamFormContextWindowCanInherit = computed(
  () => !teamFormIsEdit.value || selectedTeam.value?.context_window_tokens == null,
);

function tokenInputError(raw: string, min: number, label: string, canInherit: boolean): string {
  const text = raw.trim();
  if (!text) {
    return canInherit ? '' : `${label}已设置人格覆盖，暂不支持清空；请输入新值。`;
  }
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < min) {
    return `${label}必须是大于等于 ${min} 的安全整数${canInherit ? '，或留空继承全局' : ''}。`;
  }
  return '';
}

const teamFormMemoryLimitError = computed(() =>
  tokenInputError(
    teamFormMemoryLimit.value,
    200,
    '上下文容量',
    teamFormMemoryLimitCanInherit.value,
  ),
);
const teamFormContextWindowError = computed(() =>
  tokenInputError(
    teamFormContextWindow.value,
    1,
    '模型窗口',
    teamFormContextWindowCanInherit.value,
  ),
);

/** 已校验的输入才会进入保存命令；原本继承全局时，空串对应 Core 的 None。 */
function optionalTokenNumber(raw: string): number | null {
  return raw.trim() ? Number(raw) : null;
}

function teamSnapshotOf(): string {
  return [
    teamFormId.value,
    teamFormName.value,
    teamFormCore.value ?? '',
    teamFormDescription.value,
    teamFormPrompt.value,
    teamFormEnabled.value ? '1' : '0',
    teamFormMemoryLimit.value,
    teamFormContextWindow.value,
    JSON.stringify(teamFormDisabledTools.value),
    JSON.stringify(teamFormDisabledSkills.value),
    JSON.stringify(teamFormEnabledModules.value),
    JSON.stringify(teamFormEnabledTools.value),
    JSON.stringify(teamFormEnabledSkills.value),
    JSON.stringify(teamFormSystemSkills.value),
  ].join('\u0000');
}
const teamFormSnapshot = ref('');
const teamFormDirty = computed(
  () =>
    teamEditing.value && !!teamFormSnapshot.value && teamSnapshotOf() !== teamFormSnapshot.value,
);

/** 有未保存改动时询问；返回 false = 取消当前动作（与技能工作台同口径）。 */
async function confirmDiscardTeamEdit(): Promise<boolean> {
  if (!teamFormDirty.value) return true;
  return confirmDialog('智能体配置尚未保存，放弃更改？', {
    title: '放弃未保存的编辑',
    danger: true,
    confirmText: '放弃',
  });
}

const teamFormModel = computed(() => ({
  id: teamFormId.value,
  name: teamFormName.value,
  description: teamFormDescription.value,
  system_prompt: teamFormPrompt.value,
  enabled: teamFormEnabled.value,
  memory_limit_tokens: teamFormMemoryLimit.value,
  context_window_tokens: teamFormContextWindow.value,
  disabled_tools: teamFormDisabledTools.value,
  disabled_skills: teamFormDisabledSkills.value,
  enabled_modules: teamFormEnabledModules.value,
  enabled_tools: teamFormEnabledTools.value,
  enabled_skills: teamFormEnabledSkills.value,
  system_skills: teamFormSystemSkills.value,
}));

// 能力列表（复选框）：模块 / 工具 / 技能
// 模块级勾选只保留"整类能力"：kind ∈ {instance, management} ∪ 包维度门控
// 模块（判定单一来源 = capabilities.ts::isModuleCheckboxVisible；
// 编排互斥子模块由「编排模式」分段控件管理）。
const capabilityModuleOptions = computed(() =>
  state.modules
    .filter((p) => isModuleCheckboxVisible(p))
    .map((p) => {
      const readonly = moduleCheckboxState(p) === 'readonly';
      return {
        key: p.id,
        readonly,
        // 只读项在标签上直接说明"为什么勾不动"，省掉一次点击才发现。
        label: `${p.name}（${MODULE_KIND_LABELS[p.kind] ?? p.kind}${readonly ? ' · 进程级' : ''}）`,
      };
    }),
);
/** 可写的键（只读项不进白名单——它们从来不受人格控制）。 */
const capabilityModuleWritableKeys = computed(() =>
  capabilityModuleOptions.value.filter((o) => !o.readonly).map((o) => o.key),
);
// ── 包（package）机制：同 package 的工具+技能可视作一个整体勾选/取消 ──
// 包显示名来源 = capabilities.ts::packageLabel（= 模块 manifest 的 name）。

const capabilityPackages = computed(() => {
  const map = new Map<string, { tools: string[]; skills: string[] }>();
  for (const t of state.tools) {
    // 模块附带的 MCP 工具（`t.module`）：随模块勾选生效，没有独立开关——不进
    // 包勾选清单（见 capabilityAttachedMcpGroups）。
    if (!t.package || toolOwnerModule(t)) continue;
    if (!map.has(t.package)) map.set(t.package, { tools: [], skills: [] });
    map.get(t.package)!.tools.push(t.name);
  }
  for (const sk of state.skills) {
    if (!sk.package) continue;
    if (!map.has(sk.package)) map.set(sk.package, { tools: [], skills: [] });
    map.get(sk.package)!.skills.push(sk.name);
  }
  return [...map.entries()].map(([id, v]) => ({
    id,
    name: packageLabel(id, state.modules),
    tools: v.tools,
    skills: v.skills,
  }));
});

/**
 * 模块附带接入的 MCP（`ToolInfo.module`）：按归属模块分组——**没有独立开关**
 * （随模块在「模块」区的勾选），只在包区折叠显示、标题用模块名。
 */
const capabilityAttachedMcpGroups = computed(() => {
  const map = new Map<string, { id: string; name: string; tools: string[] }>();
  for (const t of state.tools) {
    const moduleId = toolOwnerModule(t);
    if (!moduleId) continue;
    if (!map.has(moduleId)) {
      map.set(moduleId, { id: moduleId, name: packageLabel(moduleId, state.modules), tools: [] });
    }
    map.get(moduleId)!.tools.push(t.name);
  }
  return [...map.values()].sort((a, b) => a.name.localeCompare(b.name, 'en'));
});

function isPackageFullyEnabled(pkg: { tools: string[]; skills: string[] }): boolean {
  // 全部允许 => 视为全选
  const allToolsUnlimited = teamFormEnabledTools.value.length === 0;
  const allSkillsUnlimited = teamFormEnabledSkills.value.length === 0;
  const toolsOk = allToolsUnlimited || pkg.tools.every((t) => teamFormEnabledTools.value.includes(t));
  const skillsOk = allSkillsUnlimited || pkg.skills.every((sk) => teamFormEnabledSkills.value.includes(sk));
  return toolsOk && skillsOk;
}

function togglePackage(pkg: { tools: string[]; skills: string[] }) {
  const enabled = isPackageFullyEnabled(pkg);
  if (enabled) {
    // 取消整个包：从白名单去除包内成员。
    // 空名单 = 不限制（全选）——和单项勾选（toggleAllowlist）一样，第一次取消
    // 必须**先以全量初始化**再减：直接过滤空数组是空操作，点了没反应。
    // 只动本包真有成员的维度：只含技能的包不该顺手把工具名单写成全量
    // （语义等价，但以后新增的工具就不会自动进来了）。
    if (pkg.tools.length) {
      const base = teamFormEnabledTools.value.length
        ? teamFormEnabledTools.value
        : capabilityToolOptions.value.map((o) => o.key);
      teamFormEnabledTools.value = base.filter((t) => !pkg.tools.includes(t));
    }
    if (pkg.skills.length) {
      const base = teamFormEnabledSkills.value.length
        ? teamFormEnabledSkills.value
        : capabilitySkillOptions.value.map((o) => o.key);
      teamFormEnabledSkills.value = base.filter((sk) => !pkg.skills.includes(sk));
    }
  } else {
    // 启用整个包：加入全部成员（保持其它白名单）
    const tSet = new Set(teamFormEnabledTools.value);
    for (const t of pkg.tools) tSet.add(t);
    teamFormEnabledTools.value = [...tSet];
    const sSet = new Set(teamFormEnabledSkills.value);
    for (const sk of pkg.skills) sSet.add(sk);
    teamFormEnabledSkills.value = [...sSet];
  }
}

// 工具按 category 分组（内置工具 / 编排 / 自更新 / 运维），组名 + tag 展示
const CATEGORY_LABEL: Record<string, string> = {
  builtin: '内置工具',
  '编排': '编排',
  '自更新': '自更新',
  '运维': '运维',
};

const capabilityToolGroups = computed(() => {
  const groups = new Map<string, { key: string; label: string; cat: string }[]>();
  for (const t of state.tools) {
    // 模块附带的 MCP 工具：没有独立开关（随模块勾选），不在工具清单里出现。
    if (toolOwnerModule(t)) continue;
    const cat = t.category || 'builtin';
    if (!groups.has(cat)) groups.set(cat, []);
    groups.get(cat)!.push({ key: t.name, label: t.name, cat });
  }
  return [...groups.entries()]
    .sort((a, b) => a[0].localeCompare(b[0], 'en'))
    .map(([cat, items]) => ({
      cat,
      title: CATEGORY_LABEL[cat] ?? cat,
      items: items.sort((a, b) => a.label.localeCompare(b.label, 'en')),
    }));
});

// 能力工具选项：全部工具平铺（模块附带的 MCP 工具除外——它们随模块勾选）。
const capabilityToolOptions = computed(() =>
  state.tools.filter((t) => !toolOwnerModule(t)).map((t) => ({ key: t.name, label: t.name })),
);
const capabilitySkillOptions = computed(() =>
  state.skills.map((s) => ({ key: s.name, label: s.name })),
);

function toggleArrayItem(arr: string[], key: string): string[] {
  return arr.includes(key) ? arr.filter((k) => k !== key) : [...arr, key];
}

// 白名单勾选：current 为空表示"全部启用"；首次取消某项时以全量初始化再取消。
function toggleAllowlist(current: string[], allKeys: string[], key: string): string[] {
  const base = current.length ? current : [...allKeys];
  return toggleArrayItem(base, key);
}

// 每个选项的勾选态：允许列表为空 => 视为全部勾选（未限制）。
function isWhitelisted(current: string[], key: string): boolean {
  return current.length === 0 || current.includes(key);
}

// ── 智能体编辑器：分区折叠（基础 / 提示词 / 能力 / 禁用） ──
const teamSections = [
  { key: 'basic', title: '基础信息' },
  { key: 'prompt', title: '系统提示词' },
  { key: 'caps', title: '启用的能力' },
];
// 默认展开前两个分区；能力分区从摘要行按需展开（避免超长滚动）。
const teamSectionOpen = ref<string[]>(['basic', 'prompt']);

/** 分区摘要：基础（启用态 + 运行区域 + 默认 LLM） */
const teamBasicSummary = computed(() => {
  const parts = [teamFormEnabled.value ? '启用' : '停用'];
  // 多区域部署下把区域并进摘要：「这个 agent 在哪台机器上」是一等信息，
  // 不该只藏在折叠分区里的选择器里（列表行同样带徽标，见 teamList 渲染）。
  if (multiRegion.value) parts.push(coreDisplay(state, teamFormCore.value).name);
  // 默认 LLM 同理：「这个 agent 用哪家的模型」与「在哪台机器上」同级重要，
  // 而它同样只在该分区的折叠体里。跟随全局时不写"跟随全局"（那是默认态，
  // 每行都挂一句只会淹掉摘要），直接省略。
  if (teamFormApiProfile.value) {
    // 摘要写**完整引用**（含 `:模型`），与配置里真实的字符串一致。
    parts.push(
      teamFormApiProfileModel.value
        ? `${teamFormApiProfile.value}:${teamFormApiProfileModel.value}`
        : teamFormApiProfile.value,
    );
  }
  return parts.join(' · ');
});

/**
 * 该智能体所在 Core 的供应商池。
 *
 * 为什么不是 `state.api.profiles`：那是**管理面 core**（activeRegion）那一台的
 * 池。多上游下各台的池不同（实测 core 有 opencode go / deepseek / openai，
 * docker-bin 只有 deepseek），拿错池会出现"列表里没有我想要的 profile"或
 * "选了一个在那台机器上不存在的名字"。池按 core 分桶见 `state.apiPoolByCore`。
 *
 * 回落 `state.api` 只发生在该 core 的池还没到时（首屏一两帧）——那时给一份
 * 可用的选项，比给空下拉强。
 */
const teamApiPool = computed(() => {
  const pool = poolForCore(state, teamFormCore.value);
  if (pool) return { active: pool.active_api, profiles: pool.profiles };
  return { active: state.api?.active_api ?? '', profiles: state.api?.profiles ?? [] };
});

/**
 * 「默认 LLM 提供商」下拉项。
 *
 * 首项是**跟随全局**（value 空串 → 保存成 `api_profile: null`）：那是 Core 的
 * 默认语义，也是绝大多数智能体的现状——不选它就需要给每个 agent 各配一遍，
 * 而全局切一次全都要跟着改。
 */
const teamApiProfileOptions = computed(() => {
  const active = teamApiPool.value.active;
  const follow = active ? `跟随全局激活（${active}）` : '跟随全局激活（顶层默认配置）';
  return [
    { label: follow, value: '' },
    ...teamApiPool.value.profiles.map((p) => ({
      label: `${p.name} · ${[p.provider, p.model].filter(Boolean).join(' / ') || '—'}`,
      value: p.name,
    })),
  ];
});

/** 选中项的解释：生效值是什么、影响面有多大、为什么可能落空。 */
const teamApiProfileHint = computed(() => {
  const name = teamFormApiProfile.value ?? '';
  if (!name) {
    const active = teamApiPool.value.active;
    return active
      ? `不指定：跟随全局激活项「${active}」，全局切换时这个智能体也跟着换。`
      : '不指定：跟随全局顶层默认配置（`[agent].provider/model`）。';
  }
  const profile = teamApiPool.value.profiles.find((p) => p.name === name);
  if (!profile) {
    // Core 侧对悬空引用的处理是"报一条 Error + 回落全局默认"（见
    // `apply_persona_api`），不是拒绝保存——所以这里只说后果，不拦着点保存。
    return `这台 Core 的供应商池里没有「${name}」（可能已删除或改名）：保存后 Core 会回落到全局默认，并报一条错误。`;
  }
  const model = [profile.provider, profile.model].filter(Boolean).join(' / ') || '—';
  return `生效：${model}。只影响这个智能体的会话；会话级覆盖（「当前会话」卡片）仍优先于它。`;
});
/** 分区摘要：提示词（自定义/继承 + 系统技能数） */
const teamPromptSummary = computed(() => {
  const prompt = teamFormPrompt.value.trim() ? '自定义提示词' : '继承全局';
  const n = teamFormSystemSkills.value.length;
  return n > 0 ? `${prompt} · ${n} 个系统技能` : prompt;
});
/** 分区摘要：能力白名单（空表 = 不限制） */
const teamCapsSummary = computed(() => {
  const parts: string[] = [];
  if (teamFormEnabledModules.value.length > 0) parts.push(`${teamFormEnabledModules.value.length} 模块`);
  if (teamFormEnabledTools.value.length > 0) parts.push(`${teamFormEnabledTools.value.length} 工具`);
  if (teamFormEnabledSkills.value.length > 0) parts.push(`${teamFormEnabledSkills.value.length} 技能`);
  return parts.length > 0 ? parts.join(' · ') : '不限制（全部可用）';
});
/** 头像字（取名称首字符） */
const teamAvatarText = computed(() => (teamFormName.value.trim()[0] ?? 'A').toUpperCase());

const teamFormRules = {
  id: [
    { required: true, message: '请输入 ID' },
    {
      pattern: /^[A-Za-z0-9_-]+$/,
      message: '仅允许字母、数字、- 和 _',
    },
  ],
  name: [{ required: true, message: '请输入名称' }],
};

async function startTeamCreate() {
  // 编辑中再点「新建智能体」→ 先确认（否则表单被静默清空）。
  if (!(await confirmDiscardTeamEdit())) return;
  activeCategory.value = 'team';
  teamEditing.value = true;
  teamFormIsEdit.value = false;
  teamFormId.value = '';
  teamFormName.value = '';
  // 新建默认落在**当前运行区域**（用户此刻所在的机器）；多区域下可用
  // 表单里的「运行区域」直接改成别的机器，无需"先建再迁"两步。
  teamFormCore.value = state.activeRegion;
  teamFormDescription.value = '';
  teamFormPrompt.value = '';
  // 启停不在表单里编辑（2026-11）：新建时默认启用，编辑时跟随该人格现状，
  // 保存时原样透传（`SaveTeam` 是整对象覆盖，漏传等于重置）。
  teamFormEnabled.value = true;
  teamFormDisabledTools.value = [];
  teamFormDisabledSkills.value = [];
  teamFormEnabledModules.value = [];
  teamFormEnabledTools.value = [];
  teamFormEnabledSkills.value = [];
  teamFormSystemSkills.value = [];
  teamFormApiProfile.value = null;
  teamFormMemoryLimit.value = '';
  teamFormContextWindow.value = '';
  selectedTeam.value = null;
  teamFormSnapshot.value = teamSnapshotOf();
}

function startTeamEdit(agent: TeamInfo) {
  teamEditing.value = true;
  teamFormIsEdit.value = true;
  teamFormId.value = agent.id;
  teamFormName.value = agent.name;
  // 区域钉到**该条目自己的归属**：编辑 B 机器上的 agent 时命令必须发给 B，
  // 不能跟着 activeRegion（A）走（否则写到 A，甚至凭空新建同名副本）。
  teamFormCore.value = agent.core ?? null;
  teamFormDescription.value = agent.description;
  teamFormPrompt.value = agent.system_prompt ?? '';
  teamFormEnabled.value = agent.enabled;
  teamFormDisabledTools.value = agent.disabled_tools ?? [];
  teamFormDisabledSkills.value = agent.disabled_skills ?? [];
  teamFormEnabledModules.value = agent.enabled_modules ?? [];
  teamFormEnabledTools.value = agent.enabled_tools ?? [];
  teamFormEnabledSkills.value = agent.enabled_skills ?? [];
  teamFormSystemSkills.value = agent.system_skills ?? [];
  // 引用可能是 `供应商:模型`：下拉按供应商匹配，模型段单独留住。
  const apiRef = parseApiRef(agent.api_profile);
  teamFormApiProfile.value = apiRef.name || null;
  teamFormApiProfileModel.value = apiRef.model;
  teamFormMemoryLimit.value = agent.memory_limit_tokens?.toString() ?? '';
  teamFormContextWindow.value = agent.context_window_tokens?.toString() ?? '';
  teamFormSnapshot.value = teamSnapshotOf();
}

function cancelTeamEdit() {
  teamEditing.value = false;
  teamFormSnapshot.value = '';
}

/**
 * 表单 → `SaveTeam` 命令体（两个投递路径共用：就地保存 / 跨区域迁移）。
 *
 * 必须**带全字段**：Core 侧按命令字段整对象重建 `AgentProfile`，漏掉的字段
 * 会被当成"清空"（api_profile → 跟随全局）；token 覆盖值的清空约束见上方校验。
 */
/**
 * persona 的 API 供应商选择变化。
 *
 * 清掉原引用里的 `:模型` 段：换到另一家供应商后旧模型名对它没有意义
 * （`deepseek` 不会有 `k3`），带过去只会换来一句"模型不存在"。
 */
function setTeamApiProfile(next: string) {
  teamFormApiProfile.value = next || null;
  teamFormApiProfileModel.value = '';
}

function teamSaveCommand(id: string) {
  return {
    SaveTeam: {
      id,
      name: teamFormName.value.trim() || id,
      description: teamFormDescription.value.trim(),
      system_prompt: teamFormPrompt.value,
      enabled: teamFormEnabled.value,
      disabled_tools: teamFormDisabledTools.value,
      disabled_skills: teamFormDisabledSkills.value,
      enabled_modules: teamFormEnabledModules.value,
      enabled_tools: teamFormEnabledTools.value,
      enabled_skills: teamFormEnabledSkills.value,
      system_skills: teamFormSystemSkills.value,
      memory_limit_tokens: optionalTokenNumber(teamFormMemoryLimit.value),
      context_window_tokens: optionalTokenNumber(teamFormContextWindow.value),
      // 带回原有的 `:模型` 段（换供应商时它已被清空，见 setTeamApiProfile）。
      api_profile: teamFormApiProfile.value
        ? teamFormApiProfileModel.value
          ? `${teamFormApiProfile.value}:${teamFormApiProfileModel.value}`
          : teamFormApiProfile.value
        : null,
    },
  };
}

async function saveTeam() {
  const id = teamFormId.value.trim() || teamFormName.value.trim();
  if (!id || !teamFormName.value.trim()) return;
  const tokenError = teamFormMemoryLimitError.value || teamFormContextWindowError.value;
  if (tokenError) {
    addToast({ message: tokenError, type: 'warning', duration: 5000 });
    return;
  }
  const target = teamFormCore.value;
  const from = selectedTeam.value?.core ?? null;
  // 编辑时改了运行区域 = 迁移（目标区域保存表单内容 + 源区域删除）。与详情页
  // 的「迁移」按钮同语义，区别是这里带上未保存的表单改动，不用先存一遍再搬。
  const moving = teamFormIsEdit.value && !!selectedTeam.value && (target ?? null) !== from;
  if (moving) {
    const ok = await confirmDialog(
      `把「${teamFormName.value.trim() || id}」的运行区域从「${coreDisplay(state, from).name}」` +
        `改为「${coreDisplay(state, target).name}」？\n\n` +
        `· 在目标区域创建/更新该智能体（保存当前表单内容）\n` +
        `· 从「${coreDisplay(state, from).name}」删除\n\n` +
        `注意：会话历史仍留在原区域，不会随迁移搬走。`,
      { title: '迁移运行区域', danger: true, confirmText: '迁移并保存' },
    );
    if (!ok) return;
    sendCommand(teamSaveCommand(id), target ?? undefined);
    sendCommand({ DeleteTeam: { id } }, from ?? undefined);
    selectedTeam.value = null;
  } else {
    sendCommand(teamSaveCommand(id), target ?? undefined);
  }
  teamEditing.value = false;
  teamFormSnapshot.value = '';
}

async function deleteTeam(team: TeamInfo) {
  // 去主智能体（2026-09）：没有受保护的"主 Agent"；唯一约束是**每个区域**
  // 至少保留一个（见 teamsInCore 的注释：按合并总数判会让某台机器被删空，
  // 之后再无入口切过去）。
  if (teamsInCore(team.core) <= 1) {
    addToast({
      message: `「${coreDisplay(state, team.core).name}」至少保留一个智能体，不能删除该区域最后一个。`,
      type: 'warning',
      duration: 5000,
    });
    return;
  }
  if (
    !(await confirmDialog(
      `确定删除智能体「${team.name}」（${coreDisplay(state, team.core).name}）？该成员的记忆与系统提示词将被移除，此操作不可恢复。`,
      { title: '删除智能体', danger: true, confirmText: '删除' },
    ))
  )
    return;
  // 定向到该条目自己的区域：不带 core 会落到 activeRegion，删掉的是另一台
  // 机器上同 id 的那份。
  sendCommand({ DeleteTeam: { id: team.id } }, team.core ?? undefined);
  selectedTeam.value = null;
  teamEditing.value = false;
  teamFormSnapshot.value = '';
}

// ── 技能启停 ──
function toggleSkill(skill: SkillInfo, enabled: boolean) {
  sendCommand({ ToggleSkill: { name: skill.name, enabled } });
}

// ── 模块重启 ──
// 模块**没有启停开关**：Core 的命令表里只有 `RestartModule`，没有
// `ToggleModule`（2026-11 核实）。清单只包含启用项，关闭的条目不在清单中，所以"在线启停"这条通用路径在协议层就不存在——旧文档里的
// 「行内快速启停」是历史残留，别再照着它开按钮。
//
// 唯一可做的运行期操作是「重启」（卸下 → 重新挂载），**而且不是处处能重启**：
// 见 [`moduleRestartBlockedReason`]——受保护模块与"没有在跑的外部模块"都
// 没有后端路径，UI 不给能点的按钮。
const MANAGEMENT_PANEL_MODULE_ID = 'echo-agent.management.panel';

/**
 * 此刻点「重启」会不会真的有后端路径；返回空串 = 可用，否则是不可用原因。
 *
 * 三条边界（全部来自 Core 实现，不靠猜）：
 *
 * 1. **管理面受保护**：`RestartModule` 对 `management.panel` 直接拒绝
 *    （先卸下 = 先断 management WS，Panel 自锁且无法经界面恢复）。
 * 2. **外部条目要现成句柄**：`RestartModule` 对外部条目走
 *    `upgrade_subprocess` → `SubprocessModuleControl::upgrade`，它要求
 *    `handles` 里有这个 id 的 `ModuleHandle`。启动就失败（`status()` 报
 *    `failed`）或配置关掉从未启动（`stopped`）的条目**没有 handle**，
 *    `upgrade` 只会返回 `不是已启动的外部模块`——那是假按钮。
 * 3. **外部条目只有 `ready` 可热替换**：启动中、排空中以及未观测状态
 *    同样不给入口。
 *
 * 进程内模块没有 `state`，但 `registry.restart` 是**真路径**（重挂载），
 * 所以"进程内 + 无 state"是唯一允许的未知态。
 */
function moduleRestartBlockedReason(p: ModuleInfo): string {
  if (moduleProtected(p)) {
    return '「管理面」模块承载 Panel ↔ Core 的 management 通道：重启会先断开这条通道，Core 也直接拒绝。恢复只能重启 Core 服务。';
  }
  const status = moduleRunStatus(p);
  if (status === 'failed') {
    return moduleIsExternalEntry(p)
      ? '这个外部模块没有在跑（没有可热替换的子进程句柄）：改好 modules.toml 的 command / args 后重启 Core 服务。'
      : '运行态 state = failed：没有可热替换的子进程句柄可供重试，按失败原因修好后重启 Core 服务。';
  }
  if (moduleIsExternalEntry(p) && moduleRawState(p) === 'stopped') {
    return '这个外部模块当前未启动（modules.toml 里未启用或已停止）：热替换需要一个在跑的子进程。先在配置里启用，再重启 Core 服务。';
  }
  if (moduleIsExternalEntry(p) && moduleRawState(p) !== 'ready') {
    const state = moduleStateLabel(p);
    return state
      ? `外部模块当前状态：${state}。热替换只接受就绪的子进程。`
      : 'Core 未下发外部模块运行态，无法确认能否热替换。';
  }
  return '';
}

function moduleCanRestart(p: ModuleInfo): boolean {
  return !moduleRestartBlockedReason(p);
}

/**
 * 模块「重启」= 卸下 + 重新挂载（Core 的 `RestartModule`）。
 *
 * 纯粹让模块按最新配置 / 外部状态重新初始化（子进程模块重新握手、实例模块
 * 重启进程），不触碰任何持久化状态。**没有后端路径时在这里拦住**：
 * UI 已经不给按钮，万一还有入口（快捷键 / 旧缓存）也不发一条注定失败的命令。
 */
function restartModule(module: ModuleInfo, targetCore?: string) {
  const blocked = moduleRestartBlockedReason(module);
  if (blocked) {
    addToast({ message: blocked, type: 'warning', duration: 6000 });
    return;
  }
  sendCommand({ RestartModule: { id: module.id } }, targetCore);
}

/** 行内「重启」入口（列表行与管理面用同一套保护判定）。 */
function quickRestartModule(p: ModuleInfo) {
  restartModule(p, moduleCoreEffective.value ?? undefined);
}

/**
 * 运行期**重载模块配置**（`ReloadModules`）：重读 `modules.toml` 并与当前
 * 模块集对账——新增的起、删掉的停、只改配置的热替换、改了启动形态的停旧
 * 起新（不重启 Core）。结果由 Core 以 `Notice` 回执（全局 toast）+ 重发
 * `ModulesList`（清单随之刷新）。
 */
function reloadModules() {
  sendCommand('ReloadModules', moduleCoreEffective.value ?? undefined);
}

// ── 模块安装 / 卸载（「添加模块」弹层与详情「卸载」）──
const moduleAddOpen = ref(false);

function openModuleAdd() {
  moduleAddOpen.value = true;
}

/**
 * 能否在面板里卸载：只有外部条目（`modules.toml` 的 stdio 子进程模块）。
 *
 * 内置模块（编译进 Core / `kind = "builtin"`）没有可删的登记行，Core 也
 * 直接拒绝；受保护的管理面模块不能动。其余子进程入口不够格——实例门控壳是
 * `subprocess + builtin`，有它自己的启停通道。
 */
function moduleCanUninstall(p: ModuleInfo): boolean {
  return moduleIsExternalEntry(p) && !moduleProtected(p);
}

/**
 * 卸载外部模块（`UninstallModule`）：Core 删 `modules.toml` 的登记行、面板
 * 安装的包存储区与面板扩展，然后对账重载。模块**数据目录**（配置 / 凭证）
 * 保留，重装后仍在。
 */
async function uninstallModule(p: ModuleInfo) {
  if (!moduleCanUninstall(p)) return;
  const ok = await confirmDialog(
    `卸载外部模块「${p.name}」（${p.id}）？\n\n会删除 modules.toml 里它的登记行、面板安装的包文件与面板界面；模块数据（配置 / 凭证）保留。`,
    { title: '卸载模块', danger: true, confirmText: '卸载' },
  );
  if (!ok) return;
  sendCommand({ UninstallModule: { id: p.id } }, moduleCoreEffective.value ?? undefined);
}

// ── 模块安装方式（`ModuleInfo.install`：面板「添加模块」的安装记录）──
/**
 * 安装方式的人读标签（`ModuleInfo.install.kind`）。
 *
 * 未知值原样返回——新 Core 加了安装方式时，界面宁可显示原始码也不要变成空白。
 */
const MODULE_INSTALL_KIND_LABELS: Record<string, string> = {
  dir: '本地文件夹',
  git: 'Git 仓库',
  package: '二进制包',
  upload: '上传的二进制包',
};
function moduleInstallKindLabel(kind: string): string {
  return MODULE_INSTALL_KIND_LABELS[kind] ?? (kind || '未知方式');
}

/**
 * 安装方式一句话：「本地文件夹 · /path」「Git 仓库 · https://…（分支 main）」
 * 「二进制包 · /path.tar.gz」「上传的二进制包 · x.tar.gz」。
 *
 * 空串 = 不是经面板安装的（内置模块 / 手写 modules.toml 的条目；旧 Core 也不
 * 发 `install` 字段）。
 */
function moduleInstallSummary(p: ModuleInfo): string {
  const install = p.install;
  if (!install) return '';
  const label = moduleInstallKindLabel(install.kind ?? '');
  const detail = (install.detail ?? '').trim();
  const branch = (install.branch ?? '').trim();
  const head = detail ? `${label} · ${detail}` : label;
  return branch ? `${head}（分支 ${branch}）` : head;
}

/** 安装时间（unix 秒 → 本地时间字符串；0 / 缺失 = 空串）。 */
function moduleInstalledAt(p: ModuleInfo): string {
  const seconds = p.install?.installed_at ?? 0;
  if (!seconds) return '';
  try {
    return new Date(seconds * 1000).toLocaleString(undefined, { hour12: false });
  } catch {
    return '';
  }
}

/**
 * 模块的**配置来源层**（`modules.toml` / `base.toml · layer 0`）。
 *
 * 空串 = 配置未提及（编译内置的缺省行为）。这条信息来自 Core 的分层合成，
 * 与 `echo-agent-core dump-config` 同源——面板只做展示，不解释合成规则。
 */
function moduleConfigOrigin(p: ModuleInfo): string {
  return (p.config_origin ?? '').trim();
}

/** 挂载或运行失败原因；禁用项不会出现在清单中。 */
function moduleMountError(p: ModuleInfo): string {
  return (p.error ?? '').trim();
}

/**
 * 本模块要求的 **服务键**（`Ctx` 命名空间）；空串 = 无要求（旧 Core 也不发）。
 *
 * 用途不是装饰：挂载前 Core 会逐个校验这些键是否已注册，缺失即拒绝挂载
 * 并落进 `error`。所以这一行是 `error` 的**前置解释**——看到
 * 「缺 loop 服务」时，这里能看出它本来就要求 `loop`。
 */
function moduleRequiredServices(p: ModuleInfo): string {
  return (p.required_services ?? []).filter(Boolean).join('、');
}

/** 软依赖（`Inject::optional`）：缺失不阻止挂载，只影响模块能做到什么。 */
function moduleOptionalServices(p: ModuleInfo): string {
  return (p.optional_services ?? []).filter(Boolean).join('、');
}

/**
 * 此刻**还缺**的硬依赖；非空 = 这个模块在等（Core 会自动追平）。
 *
 * 与 `error` 分开显示：`error` 是挂载失败的原因，这里是"还没轮到的原因"。
 */
function modulePendingServices(p: ModuleInfo): string {
  return (p.pending_services ?? []).filter(Boolean).join('、');
}

/**
 * 模块订阅的事件名（`Contribution::Events` 的进程内等价物）。
 *
 * 空 = 不订阅。想确认"这个模块到底会对什么有反应"时看这一行；实际收到的
 * 事件见 [`moduleRecentEvents`]。
 */
function moduleSubscribedEvents(p: ModuleInfo): string {
  return (p.subscribed_events ?? []).filter(Boolean).join('、');
}

/**
 * 该模块最近发出的**模块事件**（来自 `state.moduleEvents`，最多 5 条）。
 *
 * 只按 `module` 过滤——Core 自己的 lifecycle 事件（`module.mounted`）的
 * `module` 字段是空串，归到"宿主"名下，不混进某个模块的记录里。
 */
function moduleRecentEvents(p: ModuleInfo): ModuleEventEntry[] {
  return state.moduleEvents.filter((e) => e.module === p.id).slice(0, 5);
}

/**
 * 是不是 `modules.toml` 的**外部条目**（stdio 子进程模块）。
 *
 * 判据与 Core 的 `ModuleHost::is_external_entry` 一致：`subprocess` 且
 * `builtin = false`。实例门控壳是 `subprocess + builtin`（manifest 编译在
 * Core 里），不算——它有自己的启停通道。
 */
function moduleIsExternalEntry(p: ModuleInfo): boolean {
  return p.runtime === 'subprocess' && p.builtin === false;
}

/**
 * 启动命令的展示文本：`命令 + 参数`（参数为空时只有命令）。
 *
 * 用途是排查「命令拼错 / 路径不存在 / 参数漏了」——与 `error` 一起看。
 * 命令来自 `modules.toml`，Panel 只展示不执行。
 */
function moduleLaunchCommand(p: ModuleInfo): string {
  const command = (p.command ?? '').trim();
  if (!command) return '';
  const args = p.args ?? [];
  return args.length > 0 ? `${command} ${args.join(' ')}` : command;
}

/** 是否刚从崩溃里恢复过（有重启次数才显示，常态不占视觉）。 */
function moduleRestartNote(p: ModuleInfo): string {
  const restarts = p.restarts ?? 0;
  if (restarts <= 0) return '';
  return `已自动重启 ${restarts} 次`;
}

// ── 工具启停 ──
function toggleTool(tool: ToolInfo, enabled: boolean) {
  // 同 quickToggleTool：必须带上工具页当前的管理节点。
  sendCommand({ ToggleTool: { name: tool.name, enabled } }, toolCoreEffective.value ?? undefined);
}

// ── 外部 Git 来源 skill 管理 ──
// 2026-09-23：安装表单从工具条内联展开改为弹层——内联表单会顶掉列表，
// 安装后又无反馈；弹层关闭即完成，列表由 SkillsList 事件自动刷新。
const gitModalOpen = ref(false);
const gitUrl = ref('');
const gitName = ref('');
const gitBranch = ref('');

function openGitModal() {
  gitInstallError.value = '';
  gitModalOpen.value = true;
}

// 克隆耗时：秒级（本地 / 内网）到分钟级（公网、慢链路，Core 侧硬超时 120s）。
// 弹层在此期间保持打开并显示进度——否则用户面对的是两分钟静默，无从判断
// 是"在跑"还是"点了没反应"（2026-10-18 实查：HTTPS 不可达时正是如此）。
const gitInstalling = ref(false);
const gitInstallError = ref('');
const gitInstallStartedAt = ref(0);
const gitInstallElapsed = ref(0);
const gitInstallSlow = ref(false);
let gitInstallTimer: ReturnType<typeof setInterval> | null = null;

/** Core 侧 git 克隆的硬超时是 120s；超过它再等几秒就按失败处理。 */
const GIT_INSTALL_TIMEOUT_SECS = 135;

function stopGitInstallTimer() {
  if (gitInstallTimer) clearInterval(gitInstallTimer);
  gitInstallTimer = null;
}

function endGitInstall(error = '') {
  gitInstalling.value = false;
  stopGitInstallTimer();
  if (error) gitInstallError.value = error;
}

function startGitInstallWatch() {
  gitInstalling.value = true;
  gitInstallError.value = '';
  gitInstallStartedAt.value = Date.now();
  gitInstallElapsed.value = 0;
  gitInstallSlow.value = false;
  stopGitInstallTimer();
  gitInstallTimer = setInterval(() => {
    const secs = Math.round((Date.now() - gitInstallStartedAt.value) / 1000);
    gitInstallElapsed.value = secs;
    gitInstallSlow.value = secs >= 20;
    // 2026-12 修：失败路径 Core 只回一条 Notice（toast），不发 SkillsList；
    // 之前「安装中」只由技能名集合变化复位 → 失败后按钮永远转圈、取消被禁，
    // 只能 F5。这里兜底两道：收到失败 toast 立刻收尾 + 超过 Core 硬超时收尾。
    if (secs >= GIT_INSTALL_TIMEOUT_SECS) {
      endGitInstall('安装超时（Core 侧最长等 120s），请检查仓库地址与网络后重试。');
    }
  }, 500);
}

/** 技能列表变化 = 安装成功（Core 装完即推 SkillsList）。 */
watch(
  () => state.skills.map((s) => s.name).join('\u0000'),
  () => {
    if (!gitInstalling.value) return;
    endGitInstall();
    gitUrl.value = '';
    gitName.value = '';
    gitBranch.value = '';
    gitModalOpen.value = false;
  },
);

/** 失败回执（Core 只发 Notice → toast）：文本命中安装失败即解除「安装中」。 */
watch(
  () => state.toasts[state.toasts.length - 1]?.id,
  () => {
    if (!gitInstalling.value) return;
    const last = state.toasts[state.toasts.length - 1];
    if (!last || last.kind !== 'error') return;
    if (/install skill source failed/i.test(last.text)) {
      endGitInstall(last.text);
    }
  },
);

onUnmounted(stopGitInstallTimer);

function installGitSkill() {
  if (!gitUrl.value.trim() || gitInstalling.value) return;
  sendCommand({
    InstallSkillFromGit: {
      url: gitUrl.value.trim(),
      name: gitName.value.trim() || null,
      branch: gitBranch.value.trim() || null,
    },
  });
  startGitInstallWatch();
}

function updateGitSkill(skill: SkillInfo) {
  sendCommand({ UpdateSkillFromGit: { name: skill.name } });
}

async function removeGitSource(skill: SkillInfo) {
  if (
    !(await confirmDialog(`移除 ${skill.name} 的 Git 来源记录？（目录保留，可手动删除）`, {
      title: '移除 Git 来源',
      danger: true,
      confirmText: '移除',
    }))
  )
    return;
  sendCommand({ RemoveSkillSource: { name: skill.name } });
  // 移除来源记录后 Core（旧版本）只回一条 Notice、不推 SkillsList：徽标/详情
  // 的「Git 来源」/筛选计数全靠清单，不补拉就只能 F5（2026-12 修：Core 侧也
  // 补了 emit_list，这里再兜一道，按命令队列顺序排在移除之后）。
  refreshSkills();
}

// ── 新建 / 编辑 / 保存 / 删除 ──
async function startCreate() {
  if (!(await confirmDiscardSkillEdit())) return;
  activeCategory.value = 'skill';
  formAlways.value = false;
  formSystem.value = false;
  formContent.value = "";
  creating.value = true;
  editing.value = false;
  selectedSkill.value = null;
  selectedTool.value = null;
  formName.value = '';
  formDescription.value = '';
  formKeywords.value = '';
  formCategory.value = '';
  formAlways.value = false;
  formContent.value = '';
  skillMenuOpen.value = false;
  skillFormSnapshot.value = skillSnapshotOf();
}

// ── 技能编辑表单 ──
const formName = ref('');
const formDescription = ref('');
const formKeywords = ref('');
const formCategory = ref('');
const formAlways = ref(false);
const formSystem = ref(false);
const formContent = ref('');

function startEdit() {
  if (!selectedSkill.value) return;
  const s = selectedSkill.value;
  formName.value = s.name;
  formDescription.value = s.description;
  formKeywords.value = s.keywords.join(', ');
  formCategory.value = s.category ?? '';
  formAlways.value = s.always;
  formSystem.value = s.system ?? false;
  formContent.value = s.content;
  editing.value = true;
  creating.value = false;
  skillMenuOpen.value = false;
  skillFormSnapshot.value = skillSnapshotOf();
}

function cancelEdit() {
  editing.value = false;
  creating.value = false;
  skillFormSnapshot.value = '';
}

function saveSkill() {
  const name = formName.value.trim();
  if (!name) return;
  const keywords = formKeywords.value
    .split(/[,，]/)
    .map((k) => k.trim())
    .filter(Boolean);
  sendCommand({
    SaveSkill: {
      name,
      description: formDescription.value.trim(),
      keywords,
      always: formAlways.value,
      category: formCategory.value.trim(),
      content: formContent.value,
      system: formSystem.value,
    },
  });
  editing.value = false;
  creating.value = false;
  skillFormSnapshot.value = '';
}

async function deleteSkill(skill: SkillInfo) {
  if (
    !(await confirmDialog(`确定删除技能「${skill.name}」？该操作会删除 SKILL.md 文件。`, {
      title: '删除技能',
      danger: true,
      confirmText: '删除',
    }))
  )
    return;
  sendCommand({ DeleteSkill: { name: skill.name } });
  selectedSkill.value = null;
}

// ── 参数 Schema 展示 ──
function paramText(tool: ToolInfo): string {
  try {
    if (tool.parameters == null) return '（无参数）';
    return JSON.stringify(tool.parameters, null, 2);
  } catch {
    return String(tool.parameters);
  }
}

// 数据刷新：面板需要时拉取（列表也可能由后端变更事件自动更新）。
// 各清单独立登记加载跟踪（徽标暂隐 / 列表骨架 / 超时重试，见 pending.ts）。
function refreshSkills() {
  sendPending('RequestSkillsList', 'settings:skills');
}
function refreshTools() {
  // 显式带节点：多上游下不带 targetCore 会被解析到 activeRegion，而用户可能
  // 正在工具页的下拉里看另一台机器（选择器与取数必须指向同一处）。
  sendPending('RequestToolsList', 'settings:tools', toolCoreEffective.value ?? undefined);
}
function refreshModules() {
  // 与切节点时的拉取同口径：带上当前管理节点，否则多上游下会落回运行区域。
  sendPending('RequestModulesList', 'settings:modules', moduleCoreEffective.value ?? undefined);
}
function refreshTeams() {
  sendPending('RequestTeamsList', 'settings:teams');
}
function refresh() {
  refreshSkills();
  refreshTools();
  refreshModules();
  refreshTeams();
}

onMounted(refresh);

// 列表宽度是 viewport-relative 的：窗口一变窄就要收回来（详见 maxCapsListWidth）
onMounted(() => {
  window.addEventListener('resize', syncCapsListWidthToViewport);
  syncCapsListWidthToViewport();
});
onUnmounted(() => {
  window.removeEventListener('resize', syncCapsListWidthToViewport);
});

// 一级菜单的可滚性要等首次布局（含字体）完成才准，`onMounted` 后再量一次。
onMounted(async () => {
  await nextTick();
  syncNavScroll();
});

// 列表更新后，保持选中的对象**重绑到最新那份数据**（2026-12 修）。
//
// 这里原来只对 skills / tools 重绑、对 teams 只做"没了就清空"，modules 完全
// 没有；而详情区读的都是 `selectedXxx` 这个 ref——它存的是**上一份对象**
// 的快照。列表被新事件整体替换后，详情继续显示旧内容；点「编辑」还会把旧值
// 回填进表单，再保存就把刚落盘的改动盖回去（智能体启停按钮第二次点无效、模块
// 重启后详情不变，都是这个根因）。
//
// 身份：skills 按 name；tools 按 name（取当前管理节点的 catalog）；modules
// 按 id（catalog 已是当前节点的）；teams 按 (core, id)（多 Core 下不能让
// 另一台机器上同 id 的条目顶替选中项——2026-10 多 Core 交互修复）。
// 真被删了才清空。
watch(
  () => state.skills,
  () => {
    if (!selectedSkill.value) return;
    const cur = selectedSkill.value;
    selectedSkill.value = state.skills.find((s) => s.name === cur.name) ?? null;
  },
);
watch(toolCatalog, (catalog) => {
  if (!selectedTool.value) return;
  const cur = selectedTool.value;
  selectedTool.value = catalog.find((t) => t.name === cur.name) ?? null;
});
watch(moduleCatalog, (catalog) => {
  if (!selectedModule.value) return;
  const cur = selectedModule.value;
  selectedModule.value = catalog.find((p) => p.id === cur.id) ?? null;
});
watch(
  () => state.teams,
  (teams) => {
    if (!selectedTeam.value) return;
    const cur = selectedTeam.value;
    const found =
      teams.find((t) => t.id === cur.id && (t.core ?? null) === (cur.core ?? null)) ?? null;
    selectedTeam.value = found;
    if (!found) teamEditing.value = false;
  },
);
</script>

<template>
  <div class="caps">
    <!-- 一级菜单。窄屏是横滑 tab 条（9 项总宽 > 可视宽），`navScrollable &&
         !navAtEnd` 时右缘叠一个「›」提示还有更多——滚动条在窄屏被隐藏，
         没有它就只能靠"划一下试试"。 -->
    <nav
      ref="capsNavRef"
      class="caps-nav"
      aria-label="设置分类"
      @scroll.passive="syncNavScroll"
    >
      <!-- 分类是「切换内容面板」的操作，所以用 button 而不是 div：div + @click
           键盘用户按不到（Tab 只能在 8 个可聚焦元素里跳，10 个分类全不可达），
           屏幕阅读器也读不出这是什么。button 天然可聚焦、Enter/Space 触发、
           有 role=button 语义，且不需要手写 keydown 与 roving tabindex。 -->
      <button
        v-for="cat in categories"
        :key="cat.key"
        type="button"
        class="caps-nav-item"
        :class="{ 'caps-nav-item--active': activeCategory === cat.key }"
        :aria-current="activeCategory === cat.key ? 'page' : undefined"
        @click="switchCategory(cat.key)"
      >
        <span class="caps-nav-label">{{ cat.label }}</span>
        <span v-if="cat.count !== null" class="caps-count">{{ cat.count }}</span>
      </button>
      <span v-if="navScrollable && !navAtEnd" class="caps-nav__more" aria-hidden="true">›</span>
    </nav>

    <!-- 分类工作区 -->
    <div class="caps-body">
      <div class="caps-toolbar">
        <!-- 移动端 Master-Detail 返回（2026-10）：仅详情态出现 -->
        <NeumorphismButton
          v-if="mobileDetailOpen"
          :size="32"
          variant="glass"
          class="caps-mobile-back"
          aria-label="返回列表"
          @click="closeMobileDetail"
        >
          ← 返回
        </NeumorphismButton>
        <div class="caps-toolbar-title">
          <h3>{{ currentCategory.label }}</h3>
          <span class="muted">{{ toolbarSubtitle }}</span>
        </div>
        <!-- 列表侧动作（新建 / Git 安装）：详情态没有作用对象，不渲染 -->
        <div v-if="!mobileDetailOpen" class="caps-toolbar-actions">
          <template v-if="activeCategory === 'skill'">
            <NeumorphismButton :size="32" variant="glass" @click="openGitModal">
              Git 安装
            </NeumorphismButton>
            <NeumorphismButton :size="32" variant="glass" @click="startCreate">新建技能</NeumorphismButton>
          </template>
          <NeumorphismButton
            v-if="activeCategory === 'team'"
            :size="32"
            variant="glass"
            @click="startTeamCreate"
          >
            新建智能体
          </NeumorphismButton>
        </div>
      </div>

      <!-- 工作台筛选栏（技能 / 工具 / 模块）：搜索 + 状态筛选 + 分组维度。
           详情态不渲染（2026-11）：它筛的是**列表**，而详情态列表已隐藏，
           111px 高的搜索 + chips + 分组维度纯属占位（实测把详情推到 y=346）。 -->
      <div v-if="activeCategory === 'skill' && !mobileDetailOpen" class="caps-filters">
        <NeumorphismInput
          v-model="skillSearch"
          placeholder="搜索名称 / 描述 / 触发词"
          :size="36"
          class="caps-filters__search"
        />
        <div class="caps-filters__chips">
          <button
            v-for="f in SKILL_FILTERS"
            :key="f.key"
            type="button"
            class="caps-chip"
            :class="{ 'caps-chip--active': skillFilter === f.key }"
            @click="skillFilter = f.key"
          >
            {{ f.label }}
            <span class="caps-chip__count">{{ skillFilterCounts[f.key] }}</span>
          </button>
        </div>
        <NeumorphismSegmented
          v-model="skillGroupBy"
          :options="SKILL_GROUP_OPTIONS"
          :size="26"
          aria-label="分组维度"
        />
      </div>

      <div v-else-if="activeCategory === 'tool'" class="caps-filters">
        <NeumorphismSelect
          :model-value="toolCoreEffective ?? ''"
          :options="toolCoreOptions.map(core => ({ label: coreDisplay(state, core).title, value: core }))"
          :size="36"
          aria-label="管理节点"
          @update:model-value="toolCore = String($event ?? '') || null; sendPending('RequestToolsList', 'settings:tools', toolCoreEffective ?? undefined)"
        />
        <NeumorphismInput
          v-model="toolSearch"
          placeholder="搜索名称 / 描述 / 节点"
          :size="36"
          class="caps-filters__search"
        />
        <div class="caps-filters__chips">
          <button
            v-for="f in TOOL_FILTERS"
            :key="f.key"
            type="button"
            class="caps-chip"
            :class="{ 'caps-chip--active': toolFilter === f.key }"
            @click="toolFilter = f.key"
          >
            {{ f.label }}
            <span class="caps-chip__count">{{ toolFilterCounts[f.key] }}</span>
          </button>
        </div>
        <NeumorphismSegmented
          v-model="toolGroupBy"
          :options="TOOL_GROUP_OPTIONS"
          :size="26"
          aria-label="分组维度"
        />
      </div>

      <div v-else-if="activeCategory === 'module'" class="caps-filters">
        <NeumorphismSelect :model-value="moduleCoreEffective ?? ''" :options="moduleCoreOptions.map(core => ({ label: coreDisplay(state, core).title, value: core }))" :size="36" aria-label="管理节点" @update:model-value="moduleCore = String($event ?? '') || null; selectedModule = null; sendPending('RequestModulesList', 'settings:modules', moduleCoreEffective ?? undefined)" />
        <NeumorphismInput
          v-model="moduleSearch"
          placeholder="搜索名称 / ID / 描述"
          :size="36"
          class="caps-filters__search"
        />
        <div class="caps-filters__chips">
          <button
            v-for="f in MODULE_FILTERS"
            :key="f.key"
            type="button"
            class="caps-chip"
            :class="{ 'caps-chip--active': moduleFilter === f.key }"
            :title="f.hint"
            @click="moduleFilter = f.key"
          >
            {{ f.label }}
            <span class="caps-chip__count">{{ moduleFilterCounts[f.key] }}</span>
          </button>
        </div>
        <NeumorphismSegmented
          v-model="moduleGroupBy"
          :options="MODULE_GROUP_OPTIONS"
          :size="26"
          aria-label="分组维度"
        />
        <NeumorphismSegmented
          v-model="moduleViewMode"
          :options="[{ label: '列表', value: 'list' }, { label: '依赖树', value: 'deps' }]"
          :size="26"
          aria-label="展示形态"
        />
        <button
          type="button"
          class="caps-chip"
          title="添加外部模块：本地文件夹 / Git 仓库 / 二进制包（校验、写入 modules.toml 并热重载）"
          @click="openModuleAdd"
        >
          添加模块
        </button>
        <button
          type="button"
          class="caps-chip"
          title="重读 modules.toml 并与当前模块集对账：新增的起、删掉的停、只改配置的热替换、改了启动形态的停旧起新（不重启 Core）"
          @click="reloadModules"
        >
          重载模块配置
        </button>
      </div>

      <!-- 面板分类的二级菜单（2026-11）：概览 / 外观 / 安全。
           横向 chip 条复用工作台筛选栏的形态与样式（`.caps-filters` +
           `.caps-chip`）——同一个页面里两种"分段选择"长得不一样只会增加
           认知成本。`hint` 只在 title 里给，行内不放：三条副标题并排会把
           这条竖着只有 34px 的带子撑成两行。 -->
      <div v-if="activeCategory === 'panel'" class="caps-filters caps-subnav">
        <div class="caps-filters__chips">
          <button
            v-for="section in PANEL_SECTIONS"
            :key="section.key"
            type="button"
            class="caps-chip"
            :class="{ 'caps-chip--active': panelSection === section.key }"
            :title="section.hint"
            :aria-current="panelSection === section.key ? 'page' : undefined"
            @click="panelSection = section.key"
          >
            {{ section.label }}
          </button>
        </div>
      </div>

      <!-- API 工作区：整页表单（无条目列表） -->
      <div v-if="activeCategory === 'api'" class="caps-workspace">
        <div class="caps-detail-pane">
          <ApiSettings />
        </div>
      </div>

      <!-- Core 连接工作区（2026-10 合并）：上游 Core（聚合视图）+ 联邦网络
           （运行区域 peer 管理 + 邀请串配对）——连接管理统一入口。 -->
      <div v-else-if="activeCategory === 'cores'" class="caps-workspace">
        <div class="caps-detail-pane">
          <!-- 失效转移（P3）：主节点连续离线时是否自动切到在线候选节点。
               语义是**换节点、换会话**——旧节点上的会话不可达（它恢复后仍在，
               不会自动切回）。 -->
          <div class="caps-toggle-row">
            <div>
              <div class="caps-toggle-row__label">主节点失联时自动切换到在线节点</div>
              <div class="caps-toggle-row__desc">连续离线约 24s 后切换；旧节点上的会话暂不可达（恢复后仍在，不自动切回）</div>
            </div>
            <NeumorphismCheckbox
              :model-value="failoverEnabled()"
              @update:model-value="setFailoverEnabled($event)"
            />
          </div>
          <UpstreamsSettings />
          <NeumorphismDivider class="cores-merged__sep" />
          <FederationSettings
            :active-session-id="props.activeSessionId"
            :active-team-id="props.activeTeamId"
          />
        </div>
      </div>

      <!-- 面板工作区（2026-11）：Panel 自身的事实与设置。
           与「Core 连接」分开：那页管的是上游与联邦，这页管的是"这是个什么
           形态的 Panel、谁能打开它"。 -->
      <div v-else-if="activeCategory === 'panel'" class="caps-workspace">
        <div class="caps-detail-pane">
          <!-- 三节按二级菜单切换（`v-if` 而不是 `v-show`）：安全那节有自己的
               异步状态（令牌摘要拉取），藏在 `display: none` 里仍会跑；而且
               一次性把三块都挂上就等于没分节。 -->
          <div class="caps-detail">
            <!-- 概览：部署方式在前——它回答"我在看的是哪一种 Panel"，是理解
                 其余一切（含"为什么这里的更新按钮不一样"）的前置事实。 -->
            <template v-if="panelSection === 'overview'">
              <PanelDeploymentInfo />
              <!-- UI 扩展的加载状态放在部署信息之后：先回答"这是什么形态的
                   Panel"，再说"它加载到了哪些模块界面"。 -->
              <PanelUiExtensions />
            </template>
            <!-- 外观：主题 + 侧边栏显隐（面板级视觉偏好）。 -->
            <PanelAppearanceSettings v-else-if="panelSection === 'appearance'" />
            <!-- 安全：访问令牌与认证开关（这一页唯一会改变"谁能进来"的部分）。 -->
            <PanelSecuritySettings v-else-if="panelSection === 'security'" />
            <!-- 凭证：第三方登录态。这里只做"发起索取 + 撤销"，
                 真正的填写在根部的 `CredentialDialog`——索取可能由任意功能
                 触发，弹层不该绑在某个页面上。 -->
            <CredentialSettings v-else />
          </div>
        </div>
      </div>

      <!-- 代理工作区（2026-12）：出口代理升为一级菜单。
           它此前挂在「系统」里、排在自更新之上，理由只是"自更新要靠网络
           下载"——那是在给自更新找前置。而这一页回答的是"我这台机器怎么
           出去"，与升级维护不是同一件事；升为一级后，模块没挂载时也能直接
           看到「未挂载」，不必在系统页里翻。 -->
      <div v-else-if="activeCategory === 'proxy'" class="caps-workspace">
        <div class="caps-detail-pane">
          <ProxySettings />
        </div>
      </div>

      <!-- 系统工作区：框架自更新 -->
      <div v-else-if="activeCategory === 'system'" class="caps-workspace">
        <div class="caps-detail-pane">
          <SelfUpdateSettings />
        </div>
      </div>

      <!-- 日志工作区：整页查看器（无条目列表；切走即卸载并停止轮询） -->
      <div v-else-if="activeCategory === 'logs'" class="caps-workspace">
        <div class="caps-detail-pane">
          <LogView />
        </div>
      </div>

      <!-- 资源工作区：条目列表 + 详情/编辑（移动端 Master-Detail，见 mobileWorkspaceClass） -->
      <div v-else class="caps-workspace" :class="mobileWorkspaceClass">
        <!-- 条目列表 -->
        <!-- 列表宽度：工作台（技能/工具/模块）可拖拽（其余分类沿用默认 250px）；
             移动端不绑定（列表全宽、详情态隐藏） -->
        <div
          class="caps-list"
          :style="hasWorkbench && !isMobile ? { width: capsListWidth + 'px' } : undefined"
        >
          <!-- 技能：工作台分组（按包 / 按分类 / 平铺）+ 双行行卡 -->
          <template v-if="activeCategory === 'skill'">
            <LoadHint :phase="skillPhase" label="技能清单" @retry="refreshSkills" />
            <div v-for="g in skillWorkbenchGroups" :key="g.key" class="caps-list-group">
              <div class="caps-list-group__head" @click="toggleGroup('skill:' + g.key)">
                <PanelIcon
                  class="caret"
                  :name="isCollapsed('skill:' + g.key) ? 'chevron-right' : 'chevron-down'"
                  :size="12"
                />
                <span class="caps-list-group__name">{{ g.title }}</span>
                <span class="caps-count caps-count--soft">{{ g.items.length }}</span>
              </div>
              <template v-if="g.hint" class="caps-list-group__hint-wrap">
                <div class="caps-list-group__hint">{{ g.hint }}</div>
              </template>
              <template v-if="!isCollapsed('skill:' + g.key)">
                <div
                  v-for="s in g.items"
                  :key="s.name"
                  class="caps-list-item caps-skill-item"
                  :class="{
                    'caps-list-item--active': selectedSkill?.name === s.name && !creating && !editing,
                    'caps-skill-item--off': !s.enabled,
                  }"
                  @click="selectSkillItem(s)"
                >
                  <div class="caps-skill-item__main">
                    <span
                      class="caps-skill-item__dot"
                      :class="{ 'caps-skill-item__dot--on': s.enabled }"
                      :title="s.enabled ? '已启用' : '已禁用'"
                    />
                    <span class="caps-list-item__name">{{ s.name }}</span>
                    <span class="caps-skill-item__marks">
                      <span
                        v-if="s.always"
                        class="caps-mark caps-mark--always caps-mark--icon"
                        title="常驻：每轮都注入"
                      >
                        <PanelIcon name="pin" size="xs" />
                      </span>
                      <span
                        v-if="s.system"
                        class="caps-mark caps-mark--system caps-mark--icon"
                        title="系统提示词技能"
                      >
                        <PanelIcon name="sparkle" size="xs" />
                      </span>
                      <span v-if="s.source" class="caps-mark caps-mark--git" title="外部 Git 来源">Git</span>
                      <span v-if="skillPackageDisabled(s)" class="caps-mark caps-mark--warn" title="所属包已禁用">包已禁用</span>
                    </span>
                    <span class="caps-skill-item__quick" @click.stop>
                      <NeumorphismSwitch
                        :model-value="s.enabled"
                        :size="24"
                        @change="quickToggleSkill(s, $event)"
                      />
                    </span>
                  </div>
                  <div class="caps-skill-item__sub">
                    <span class="caps-skill-item__desc">{{ s.description || '（无描述）' }}</span>
                    <span v-if="s.keywords.length" class="caps-skill-item__kw">
                      {{ s.keywords.slice(0, 3).join(' · ') }}<template v-if="s.keywords.length > 3"> +{{ s.keywords.length - 3 }}</template>
                    </span>
                  </div>
                </div>
              </template>
            </div>
            <div v-if="skillWorkbenchGroups.length === 0 && skillPhase === 'idle'" class="caps-list-empty">
              <span class="muted">无匹配技能</span>
              <NeumorphismButton
                v-if="skillSearch || skillFilter !== 'all'"
                :size="32"
                variant="glass"
                @click="skillSearch = ''; skillFilter = 'all'"
              >
                清除筛选
              </NeumorphismButton>
            </div>
          </template>

          <!-- 工具：工作台分组（按包 / 按分类 / 平铺）+ 双行行卡 -->
          <template v-else-if="activeCategory === 'tool'">
            <!-- MCP 服务器管理区（2026-12）：列 MCP 模块的 server 清单 + 状态，
                 可增删改 / 启停；写用户覆盖层，保存后自动重载。它自带取数，
                 与工具列表互不依赖——保存成功通知本页重拉一次工具清单。 -->
            <McpServersPanel :core="toolCoreEffective" @changed="refreshTools" />
            <LoadHint :phase="toolPhase" label="工具清单" @retry="refreshTools" />
            <div v-for="g in toolWorkbenchGroups" :key="g.key" class="caps-list-group">
              <div class="caps-list-group__head" @click="toggleGroup('tool:' + g.key)">
                <PanelIcon
                  class="caret"
                  :name="isCollapsed('tool:' + g.key) ? 'chevron-right' : 'chevron-down'"
                  :size="12"
                />
                <span class="caps-list-group__name">{{ g.title }}</span>
                <span class="caps-count caps-count--soft">{{ g.items.length }}</span>
              </div>
              <template v-if="g.hint">
                <div class="caps-list-group__hint">{{ g.hint }}</div>
              </template>
              <template v-if="!isCollapsed('tool:' + g.key)">
                <div
                  v-for="t in g.items"
                  :key="t.name"
                  class="caps-list-item caps-skill-item"
                  :class="{
                    'caps-list-item--active': selectedTool?.name === t.name,
                    'caps-skill-item--off': !t.enabled,
                  }"
                  @click="selectToolItem(t)"
                >
                  <div class="caps-skill-item__main">
                    <span
                      class="caps-skill-item__dot"
                      :class="{ 'caps-skill-item__dot--on': t.enabled }"
                      :title="t.enabled ? '已启用' : '已禁用'"
                    />
                    <span class="caps-list-item__name">{{ t.name }}</span>
                    <span class="caps-skill-item__marks">
                      <span v-if="toolPackageDisabled(t)" class="caps-mark caps-mark--warn" title="所属包已禁用">
                        包已禁用
                      </span>
                    </span>
                    <span class="caps-skill-item__quick" @click.stop>
                      <NeumorphismSwitch
                        :model-value="t.enabled"
                        :size="24"
                        @change="quickToggleTool(t, $event)"
                      />
                    </span>
                  </div>
                  <div class="caps-skill-item__sub">
                    <span class="caps-skill-item__desc">{{ t.description || '（无描述）' }}</span>
                  </div>
                </div>
              </template>
            </div>
            <div v-if="toolWorkbenchGroups.length === 0 && toolPhase === 'idle'" class="caps-list-empty">
              <span class="muted">无匹配工具</span>
              <NeumorphismButton
                v-if="toolSearch || toolFilter !== 'all'"
                :size="32"
                variant="glass"
                @click="toolSearch = ''; toolFilter = 'all'"
              >
                清除筛选
              </NeumorphismButton>
            </div>
          </template>

          <!-- 模块：工作台分组（门控语义 / kind / 平铺）+ 双行行卡 -->
          <template v-else-if="activeCategory === 'module' && moduleViewMode === 'list'">
            <LoadHint :phase="modulePhase" label="模块清单" @retry="refreshModules" />
            <!-- 点的语义：只有外部进程能证明"就绪"，进程内模块没有运行态字段 -->
            <div v-if="moduleHasUnobserved" class="caps-list-note" title="清单 = Core 下发的 enabled 模块集合，不等于已就绪">
              空心点＝运行态未观测：进程内实现没有独立运行态字段，清单只说明它已启用
            </div>
            <div v-for="g in moduleWorkbenchGroups" :key="g.key" class="caps-list-group">
              <div class="caps-list-group__head" @click="toggleGroup('module:' + g.key)">
                <PanelIcon
                  class="caret"
                  :name="isCollapsed('module:' + g.key) ? 'chevron-right' : 'chevron-down'"
                  :size="12"
                />
                <span class="caps-list-group__name">{{ g.title }}</span>
                <span class="caps-count caps-count--soft">{{ g.items.length }}</span>
              </div>
              <template v-if="g.hint">
                <div class="caps-list-group__hint caps-list-group__hint--neutral">{{ g.hint }}</div>
              </template>
              <template v-if="!isCollapsed('module:' + g.key)">
                <div
                  v-for="p in g.items"
                  :key="p.id"
                  class="caps-list-item caps-skill-item"
                  :class="{
                    'caps-list-item--active': selectedModule?.id === p.id,
                    'caps-skill-item--off': false,
                  }"
                  @click="selectModuleItem(p)"
                >
                  <div class="caps-skill-item__main">
                    <!-- 点的三态：绿=外部进程就绪 · 红=已知失败 · 空=未观测（进程内无字段） -->
                    <span
                      class="caps-skill-item__dot"
                      :class="{
                        'caps-skill-item__dot--on': moduleRunStatus(p) === 'ready',
                        'caps-skill-item__dot--err': moduleRunStatus(p) === 'failed',
                      }"
                      :title="moduleRunStatusHint(p)"
                    />
                    <span class="caps-list-item__id" :title="p.id">{{ moduleShortId(p.id) }}</span>
                    <span class="caps-list-item__name">{{ p.name }}</span>
                    <span class="caps-skill-item__marks">
                      <span
                        v-if="moduleMembers(p).tools.length || moduleMembers(p).skills.length"
                        class="caps-mark"
                        :title="`包内 ${moduleMembers(p).tools.length} 工具 · ${moduleMembers(p).skills.length} 技能`"
                      >
                        {{ moduleMembers(p).tools.length }} 工具 · {{ moduleMembers(p).skills.length }} 技能
                      </span>
                      <span
                        v-if="moduleIsSubprocess(p)"
                        class="caps-mark caps-mark--system"
                        :title="`实现在独立子进程：Core 侧只有生命周期门控，实现不在这里（${p.name}）`"
                      >
                        独立进程
                      </span>
                      <span
                        v-if="moduleProtected(p)"
                        class="caps-mark caps-mark--warn caps-mark--icon"
                        title="受保护：它承载 Panel ↔ Core 的 management 通道，重启即断连自锁，Core 直接拒绝；停用只能改 core.toml 后重启 Core"
                      >
                        <PanelIcon name="lock" size="xs" tone="warn" />
                        受保护
                      </span>
                      <span v-else-if="moduleSemantic(p) === 'mode'" class="caps-mark caps-mark--system" title="互斥模式模块">
                        模式
                      </span>
                      <!-- 运行态徽标：就绪与"进程内无字段"都不喊；失败/过渡态才出 -->
                      <span
                        v-if="moduleRowStateBadge(p)"
                        class="caps-mark caps-mark--icon"
                        :class="
                          moduleRunStatus(p) === 'failed' ? 'caps-mark--err' : 'caps-mark--system'
                        "
                        :title="moduleRunStatusHint(p)"
                      >
                        <PanelIcon
                          v-if="moduleRunStatus(p) === 'failed'"
                          name="warning"
                          size="xs"
                          tone="err"
                        />
                        {{ moduleRowStateBadge(p) }}
                      </span>
                      <span
                        v-if="moduleOriginBadge(p)"
                        class="caps-mark caps-mark--git"
                        title="来源：模块代码在仓库外（独立仓，不在本仓 EchoAgentCore）"
                      >
                        {{ moduleOriginBadge(p) }}
                      </span>
                    </span>
                    <span class="caps-skill-item__quick" @click.stop>
                      <!-- 没有后端路径就不给按钮（受保护 / 外部模块没在跑） -->
                      <button
                        v-if="moduleCanRestart(p)"
                        type="button"
                        class="module-restart-btn"
                        :title="`重启（卸下后重新挂载）：${p.name}`"
                        aria-label="重启模块"
                        @click="quickRestartModule(p)"
                      >
                        <PanelIcon name="refresh" size="xs" />
                      </button>
                    </span>
                  </div>
                  <div class="caps-skill-item__sub">
                    <span class="caps-skill-item__desc">{{ p.description || '（无描述）' }}</span>
                  </div>
                </div>
              </template>
            </div>
            <div v-if="moduleWorkbenchGroups.length === 0 && modulePhase === 'idle'" class="caps-list-empty">
              <span class="muted">无匹配模块</span>
              <NeumorphismButton
                v-if="moduleSearch || moduleFilter !== 'all'"
                :size="32"
                variant="glass"
                @click="moduleSearch = ''; moduleFilter = 'all'"
              >
                清除筛选
              </NeumorphismButton>
            </div>
          </template>

          <!-- 模块：依赖树（模块 → 服务键 → 模块），与列表互斥 -->
          <template v-else-if="activeCategory === 'module' && moduleViewMode === 'deps'">
            <div class="module-deps-view">
              <div class="module-deps-view__hint">
                从左到右 = 服务提供者 → 服务消费者；边上是服务键，带
                <code>?</code> 的是软依赖（缺失不阻止挂载）。依赖改变时层级和连线会自动重排。
                命中不了任何模块的键不画边，列在下方两张清单里。
              </div>
              <DocFlowCanvas :graph="moduleDepModel.graph" height="560px" />

              <!-- 同一键多个提供者：图上一个都不画会丢信息，只画一个会撒谎 -->
              <div v-if="moduleDepModel.multiProviderKeys.length" class="module-deps-note">
                <div class="module-deps-note__title">同一服务键有多个提供者（注册序后注册者胜出，图上每个都连了边）</div>
                <div
                  v-for="c in moduleDepModel.multiProviderKeys"
                  :key="c.key"
                  class="module-deps-note__line"
                >
                  <code>{{ c.key }}</code>
                  <span class="muted">← {{ c.providers.map((id) => moduleShortId(id)).join(' / ') }}</span>
                </div>
              </div>

              <!-- 真缺失：Core 的 pending_services 非空，这些键正在阻塞挂载 -->
              <div v-if="moduleMissingRows.length" class="module-deps-note module-deps-note--warn">
                <div class="module-deps-note__title">此刻缺失的硬依赖（Core 正在等，阻塞挂载）</div>
                <div
                  v-for="row in moduleMissingRows"
                  :key="`m:${row.moduleId}`"
                  class="module-deps-note__line"
                >
                  <code>{{ moduleShortId(row.moduleId) }}</code>
                  <span class="muted">需要 {{ row.keys.join('、') }}</span>
                </div>
              </div>

              <!-- 宿主接缝：没有模块提供者，但此刻已在服务表里（不是缺失） -->
              <div v-if="moduleHostProvidedRows.length" class="module-deps-note">
                <div class="module-deps-note__title">
                  无模块提供者、由宿主注册在服务表里（宿主接缝，只是不画边）
                </div>
                <div
                  v-for="row in moduleHostProvidedRows"
                  :key="`h:${row.moduleId}`"
                  class="module-deps-note__line"
                >
                  <code>{{ moduleShortId(row.moduleId) }}</code>
                  <span class="muted">{{ row.keys.join('、') }}</span>
                </div>
              </div>
            </div>
          </template>

          <!-- 智能体：平铺列表 -->
          <template v-else>
            <LoadHint :phase="teamPhase" label="智能体清单" @retry="refreshTeams" />
            <div
              v-for="t in teamList"
              :key="`${t.core ?? ''}:${t.id}`"
              class="caps-list-item"
              :class="{
                'caps-list-item--active':
                  selectedTeam?.id === t.id &&
                  (selectedTeam?.core ?? null) === (t.core ?? null),
              }"
              @click="selectTeamItem(t)"
            >
              <span class="caps-list-item__name">{{ t.name }}</span>
              <span
                v-if="showTeamRegion(t.core)"
                class="caps-mark"
                :title="`运行区域：${coreDisplay(state, t.core).title}`"
              >
                {{ coreDisplay(state, t.core).name }}
              </span>
              <!-- 配置态与运行态分开显示（2026-11）：配置说"启用"但实例不在，
                   是启动失败/正在重建，不该谎报成"已停用"。 -->
              <span v-if="!t.enabled" class="muted caps-list-item__flag">已停用</span>
              <span
                v-else-if="t.running === false"
                class="caps-list-item__flag caps-list-item__flag--warn"
                title="配置为启用，但当前没有运行实例（启动失败或正在重建）"
              >
                未运行
              </span>
            </div>
            <div v-if="teamList.length === 0 && teamPhase === 'idle'" class="muted caps-list-empty">（暂无智能体）</div>
          </template>
        </div>

        <!-- 分栏拖拽分隔条（列表宽度可调；技能/工具/模块工作台用） -->
        <div
          v-if="hasWorkbench"
          class="caps-resizer"
          title="拖动调整列表宽度"
          @mousedown="startCapsListResize"
        />

        <!-- 详情 / 编辑面板 -->
        <div class="caps-detail-pane">
          <!-- 空态 -->
          <NeumorphismEmpty v-if="showEmpty" :description="EMPTY_HINT[activeCategory]" />

          <!-- 技能详情（分区检查器：概览 / 生效方式 / 被谁使用 / 来源 / 内容） -->
          <div
            v-else-if="activeCategory === 'skill' && selectedSkill && !editing && !creating"
            class="caps-detail skill-detail"
          >
            <!-- ── 头部：名称 + 启停 + ⋯ 菜单 ── -->
            <div class="detail-head">
              <div class="skill-detail__title">
                <h3>{{ selectedSkill.name }}</h3>
                <span class="skill-detail__pkg">{{ skillPackageLabel(selectedSkill.package) }}</span>
              </div>
              <div class="detail-actions">
                <NeumorphismSwitch
                  :model-value="selectedSkill.enabled"
                  :size="24"
                  active-text="启用"
                  inactive-text="禁用"
                  @change="toggleSkill(selectedSkill!, $event)"
                />
                <span class="skill-menu">
                  <NeumorphismButton
                    :size="32"
                    variant="glass"
                    title="更多操作"
                    @click="skillMenuOpen = !skillMenuOpen"
                  >
                    ⋯
                  </NeumorphismButton>
                  <template v-if="skillMenuOpen">
                    <div class="skill-menu__backdrop" @click="skillMenuOpen = false" />
                    <div class="skill-menu__panel">
                      <button type="button" class="skill-menu__item" @click="startEdit">编辑</button>
                      <button
                        v-if="selectedSkill.source"
                        type="button"
                        class="skill-menu__item"
                        @click="skillMenuOpen = false; updateGitSkill(selectedSkill)"
                      >
                        更新（Git）
                      </button>
                      <button
                        v-if="selectedSkill.source"
                        type="button"
                        class="skill-menu__item"
                        @click="skillMenuOpen = false; removeGitSource(selectedSkill)"
                      >
                        移除来源
                      </button>
                      <button
                        type="button"
                        class="skill-menu__item skill-menu__item--danger"
                        @click="skillMenuOpen = false; deleteSkill(selectedSkill)"
                      >
                        删除
                      </button>
                    </div>
                  </template>
                </span>
              </div>
            </div>

            <!-- 组合并提示：所属包被禁用时技能对所有智能体不可见 -->
            <div v-if="skillPackageDisabled(selectedSkill)" class="skill-banner skill-banner--warn">
              「{{ skillPackageLabel(selectedSkill.package) }}」模块当前已禁用，包内技能对所有智能体不可见；
              在「模块」分类重新启用该包后本技能才会生效。
            </div>
            <div v-if="!selectedSkill.enabled" class="skill-banner">
              该技能已禁用：不参与触发，也不会注入提示词（列表/详情开关可直接启用）。
            </div>

            <p class="skill-detail__desc">{{ selectedSkill.description || '（无描述）' }}</p>

            <!-- ── 生效方式：什么时候进入对话 ── -->
            <div class="detail-section">
              <div class="detail-section__title">生效方式</div>

              <div class="detail-subfield">
                <span class="detail-subfield__label">关键词触发</span>
                <span class="muted detail-subfield__hint">用户消息命中触发词时按需注入</span>
              </div>
              <div class="detail-keywords">
                <NeumorphismTag
                  v-for="k in selectedSkill.keywords"
                  :key="k"
                  :size="11"
                  variant="info"
                  closable
                  @close="removeSkillKeyword(selectedSkill, k)"
                >
                  {{ k }}
                </NeumorphismTag>
                <span v-if="!selectedSkill.keywords.length" class="muted">（无触发词，仅能靠手动/常驻使用）</span>
                <span class="skill-kw-add">
                  <NeumorphismInput
                    v-model="skillKeywordDraft"
                    :size="36"
                    placeholder="＋ 触发词"
                    class="skill-kw-add__input"
                    @keydown.enter.prevent="addSkillKeyword(selectedSkill, skillKeywordDraft); skillKeywordDraft = ''"
                  />
                  <NeumorphismButton
                    :size="36"
                    variant="glass"
                    :disabled="!skillKeywordDraft.trim()"
                    @click="addSkillKeyword(selectedSkill, skillKeywordDraft); skillKeywordDraft = ''"
                  >
                    添加
                  </NeumorphismButton>
                </span>
              </div>

              <div class="detail-field">
                <span>常驻注入（每轮对话都注入，不看触发词）</span>
                <NeumorphismSwitch
                  :model-value="selectedSkill.always"
                  :size="24"
                  @change="toggleSkillAlways(selectedSkill!, $event)"
                />
              </div>

              <div class="detail-field">
                <span>
                  系统提示词（注入 base 区，影响该智能体的身份/规则层）
                  <span
                    class="skill-warn-icon"
                    title="高风险：内容会进入所有启用它的智能体的系统提示词"
                  >
                    <PanelIcon name="warning" size="sm" tone="warn" aria-label="高风险" />
                  </span>
                </span>
                <NeumorphismSwitch
                  :model-value="selectedSkill.system === true"
                  :size="24"
                  @change="toggleSkillSystem(selectedSkill!, $event)"
                />
              </div>
            </div>

            <!-- ── 被谁使用：关掉它会影响谁（按 TeamsList 反查） ── -->
            <div class="detail-section">
              <div class="detail-section__title">被谁使用</div>
              <div v-if="skillUsageRows.length" class="skill-usage">
                <div v-for="row in skillUsageRows" :key="row.team" class="skill-usage__row">
                  <span class="skill-usage__team">{{ row.team }}</span>
                  <NeumorphismTag :variant="row.variant" :size="11">{{ row.label }}</NeumorphismTag>
                </div>
              </div>
              <span v-else class="muted">（无智能体，或智能体列表尚未加载）</span>
            </div>

            <!-- ── 来源：内置 / Git ── -->
            <div class="detail-section">
              <div class="detail-section__title">来源</div>
              <div v-if="selectedSkill.source" class="skill-source">
                <div class="skill-source__row">
                  <span class="muted">仓库</span>
                  <code :title="selectedSkill.source.url">{{ selectedSkill.source.url }}</code>
                </div>
                <div class="skill-source__row">
                  <span class="muted">版本</span>
                  <code>{{ selectedSkill.source.rev }}{{ selectedSkill.source.branch ? ` @ ${selectedSkill.source.branch}` : '' }}</code>
                </div>
                <div v-if="selectedSkill.source.installed_at" class="skill-source__row">
                  <span class="muted">安装时间</span>
                  <code>{{ selectedSkill.source.installed_at }}</code>
                </div>
                <div class="skill-source__actions">
                  <NeumorphismButton :size="32" variant="glass" @click="updateGitSkill(selectedSkill)">更新</NeumorphismButton>
                  <NeumorphismButton :size="32" variant="glass" @click="removeGitSource(selectedSkill)">移除来源</NeumorphismButton>
                </div>
              </div>
              <span v-else class="muted">内置技能（随 Core 分发的 skills 目录）</span>
            </div>

            <!-- ── 内容：frontmatter 摘要 + Markdown 预览/源码 ── -->
            <div class="detail-section detail-section--grow">
              <div class="detail-section__title detail-section__title--row">
                <span>内容（SKILL.md）</span>
                <NeumorphismSegmented
                  v-model="skillContentMode"
                  :options="[{ label: '预览', value: 'preview' }, { label: '源码', value: 'source' }]"
                  :size="26"
                  aria-label="内容视图"
                />
              </div>
              <div class="skill-frontmatter">
                <span class="muted">frontmatter：</span>
                <NeumorphismTag :size="11">{{ selectedSkill.category || '未分类' }}</NeumorphismTag>
                <NeumorphismTag v-if="selectedSkill.always" variant="warning" :size="11">常驻</NeumorphismTag>
                <NeumorphismTag v-if="selectedSkill.system" variant="primary" :size="11">系统提示词</NeumorphismTag>
                <span class="muted">{{ selectedSkill.keywords.length }} 个触发词</span>
              </div>
              <div v-if="skillContentMode === 'preview'" class="skill-content-preview">
                <MarkdownRenderer
                  v-if="selectedSkill.content.trim()"
                  :content="selectedSkill.content"
                  :show-toc="false"
                />
                <span v-else class="muted">（空）</span>
              </div>
              <pre v-else class="content-pre skill-content-pre">{{ selectedSkill.content || '（空）' }}</pre>
            </div>
          </div>

          <!-- 技能编辑 / 新建表单 -->
          <div v-else-if="activeCategory === 'skill' && (editing || creating)" class="caps-detail">
            <div class="detail-head">
              <h3>{{ creating ? '新建技能' : `编辑 ${selectedSkill?.name ?? ''}` }}</h3>
            </div>
            <div class="caps-form">
              <label>名称（目录名 key）</label>
              <NeumorphismInput
                v-model="formName"
                :disabled="editing"
                placeholder="my-skill"
              />
              <label>描述</label>
              <NeumorphismInput v-model="formDescription" placeholder="技能功能描述" />
              <label>触发词（逗号分隔）</label>
              <NeumorphismInput v-model="formKeywords" placeholder="搜索, 查一下" />
              <label>分类</label>
              <NeumorphismInput v-model="formCategory" placeholder="信息检索" />
              <div class="detail-field">
                <span>常驻（总是注入）</span>
                <NeumorphismSwitch v-model="formAlways" :size="24" />
              </div>
              <div class="detail-field">
                <span>系统提示词（注入 base 区，可插拔身份/规则层）</span>
                <NeumorphismSwitch v-model="formSystem" :size="24" />
              </div>
              <label>内容（Markdown 正文）</label>
              <NeumorphismTextarea
                v-model="formContent"
                rows="12"
                auto-resize
                placeholder="# 技能说明…"
              />
              <!-- 吸底操作条：保存状态可见（未保存改动 / 已同步） -->
              <div class="form-actions form-actions--sticky">
                <span class="form-actions__state" :class="{ 'form-actions__state--dirty': skillFormDirty }">
                  {{ skillFormDirty ? '● 有未保存的更改' : '○ 无更改' }}
                </span>
                <NeumorphismButton :size="32" variant="glass" @click="cancelEdit">放弃更改</NeumorphismButton>
                <NeumorphismButton :size="32" variant="primary" :disabled="!formName.trim()" @click="saveSkill">
                  保存
                </NeumorphismButton>
              </div>
            </div>
          </div>

          <!-- 智能体详情 -->
          <div
            v-else-if="activeCategory === 'team' && selectedTeam && !teamEditing"
            class="caps-detail"
          >
            <div class="detail-head">
              <h3>{{ selectedTeam.name }}</h3>
              <div class="detail-actions">
                <NeumorphismButton
                  :size="32"
                  variant="primary"
                  @click="startTeamEdit(selectedTeam!)"
                >
                  编辑
                </NeumorphismButton>
                <NeumorphismButton
                  :size="32"
                  variant="glass"
                  :title="
                    selectedTeam.enabled
                      ? '停止该智能体：卸下运行实例（不删配置、不删磁盘上的会话），之后收不到任何消息'
                      : '重新启用：经同一装配流程重建实例'
                  "
                  @click="
                    sendCommand(
                      { ToggleTeam: { id: selectedTeam!.id, enabled: !selectedTeam!.enabled } },
                      selectedTeam!.core ?? undefined,
                    )
                  "
                >
                  {{ selectedTeam.enabled ? '停用' : '启用' }}
                </NeumorphismButton>
                <NeumorphismButton
                  v-if="teamsInCore(selectedTeam.core) > 1"
                  :size="32"
                  variant="glass"
                  @click="deleteTeam(selectedTeam!)"
                >
                  删除
                </NeumorphismButton>
              </div>
            </div>
            <div class="detail-meta">
              <NeumorphismTag variant="info" :size="11">{{ selectedTeam.sessions }} 会话</NeumorphismTag>
              <NeumorphismTag :size="11">
                单会话
              </NeumorphismTag>
            </div>
            <!-- 启停是**运行控制**，不是配置项（2026-11）：放在操作区，与编辑
                 并列；静态配置（提示词/能力白名单）留在配置弹层里。 -->
            <div class="detail-field">
              <span>运行状态</span>
              <NeumorphismTag
                v-if="!selectedTeam.enabled"
                :size="11"
              >
                已停用（未加载，磁盘上的会话与事件日志保留）
              </NeumorphismTag>
              <NeumorphismTag
                v-else-if="selectedTeam.running === false"
                variant="error"
                :size="11"
              >
                未运行（启动失败或正在重建）
              </NeumorphismTag>
              <NeumorphismTag v-else-if="selectedTeam.running === true" variant="info" :size="11">
                运行中
              </NeumorphismTag>
              <span v-else class="muted">（该 Core 未上报运行状态）</span>
            </div>
            <p class="muted">{{ selectedTeam.description || '（无描述）' }}</p>
            <div class="detail-field">
              <span>运行区域</span>
              <NeumorphismTag variant="info" :size="11">
                {{ coreDisplay(state, selectedTeam.core).name }}
              </NeumorphismTag>
            </div>
            <div v-if="otherRegions.length" class="detail-field">
              <span>迁移到其他区域（会话历史不随迁移）</span>
              <div class="team-move">
                <select v-model="moveTargetRegion" class="team-move__select">
                  <option v-for="r in otherRegions" :key="r" :value="r">
                    {{ coreDisplay(state, r).title }}
                  </option>
                </select>
                <NeumorphismButton :size="32" variant="glass" @click="doMoveRegion">
                  迁移
                </NeumorphismButton>
              </div>
            </div>
            <div class="detail-content">
              <div class="muted content-title">系统提示词（留空 = 继承全局）</div>
              <pre class="content-pre">{{ selectedTeam.system_prompt || '（继承全局）' }}</pre>
            </div>
            <div class="detail-keywords">
              <span class="muted">启用白名单：</span>
              <template v-if="(selectedTeam.enabled_modules?.length ?? 0) + (selectedTeam.enabled_tools?.length ?? 0) + (selectedTeam.enabled_skills?.length ?? 0) > 0">
                <NeumorphismTag v-for="e in selectedTeam.enabled_modules ?? []" :key="e" :size="11" variant="primary">
                  {{ e }}
                </NeumorphismTag>
                <NeumorphismTag v-for="e in selectedTeam.enabled_tools ?? []" :key="e" :size="11" variant="primary">
                  {{ e }}
                </NeumorphismTag>
                <NeumorphismTag v-for="e in selectedTeam.enabled_skills ?? []" :key="e" :size="11" variant="primary">
                  {{ e }}
                </NeumorphismTag>
              </template>
              <span v-else class="muted">全部可用</span>
            </div>
            <div class="detail-keywords">
              <span class="muted">禁用能力：</span>
              <template v-if="(selectedTeam.disabled_tools?.length ?? 0) || (selectedTeam.disabled_skills?.length ?? 0)">
                <NeumorphismTag v-for="d in selectedTeam.disabled_tools ?? []" :key="d" :size="11" variant="error">
                  {{ d }}
                </NeumorphismTag>
                <NeumorphismTag v-for="d in selectedTeam.disabled_skills ?? []" :key="d" :size="11" variant="error">
                  {{ d }}
                </NeumorphismTag>
              </template>
              <span v-else class="muted">无（全部可用）</span>
            </div>
          </div>

          <!-- 智能体编辑 / 新建表单（分区折叠：基础 / 提示词 / 能力 / 禁用） -->
          <div v-else-if="activeCategory === 'team' && teamEditing" class="caps-detail team-editor">
            <!-- 头部信息卡：头像 + 名称 + 状态标签（ui-frame NeumorphismCard） -->
            <NeumorphismCard :elevation="2" :radius="24" no-padding class="team-hero">
              <div class="team-hero__body">
                <div class="team-hero__avatar">{{ teamAvatarText }}</div>
                <div class="team-hero__main">
                  <div class="team-hero__title">
                    <span>{{ teamFormIsEdit ? teamFormName || teamFormId || '未命名' : '新建智能体' }}</span>
                    <!-- 状态标签读**当前运行时**（selectedTeam），不是表单快照：
                         启停按钮立即生效，标签要跟着变；配置说启用但实例不在
                         时显示「未运行」——那是故障，不是用户的停用选择。 -->
                    <NeumorphismTag
                      v-if="teamFormIsEdit && selectedTeam && !selectedTeam.enabled"
                      :size="11"
                    >
                      已停用
                    </NeumorphismTag>
                    <NeumorphismTag
                      v-else-if="teamFormIsEdit && selectedTeam && selectedTeam.running === false"
                      variant="error"
                      :size="11"
                    >
                      未运行
                    </NeumorphismTag>
                    <NeumorphismTag v-else variant="success" :size="11">已启用</NeumorphismTag>
                  </div>
                  <div class="team-hero__id">
                    {{ teamFormIsEdit ? teamFormId : 'ID 待填写' }} · {{ teamBasicSummary }}
                  </div>
                </div>
              </div>
            </NeumorphismCard>

            <!-- 不传 label-width：`direction="vertical"` 时库的
                 `.nm-form-item__label` 恒定 display:block，从不读取宽度 —— 96px
                 是个假承诺，还会让人以为有标签列（一旦库补上这个能力，
                 「上下文容量（tokens）」这种 15 字标签会被挤成两行）。 -->
            <NeumorphismForm
              :model="teamFormModel"
              :rules="teamFormRules"
              direction="vertical"
              @submit="saveTeam"
            >
              <NeumorphismCollapse
                :model-value="teamSectionOpen"
                :items="teamSections"
                @update:model-value="teamSectionOpen = $event"
              >
                <!-- 分区 1：基础信息 -->
                <template #header-basic>
                  <span class="sec-title">基础信息</span>
                  <span class="sec-summary">{{ teamBasicSummary }}</span>
                </template>
                <template #basic>
                  <NeumorphismFormItem label="ID" required name="id" :rules="teamFormRules.id">
                    <NeumorphismInput
                      v-model="teamFormId"
                      placeholder="my-agent"
                      :disabled="teamFormIsEdit"
                    />
                  </NeumorphismFormItem>
                  <NeumorphismFormItem label="名称" required name="name" :rules="teamFormRules.name">
                    <NeumorphismInput v-model="teamFormName" placeholder="写作助理" />
                  </NeumorphismFormItem>
                  <!-- 运行区域（多 Core）：决定这个 agent 建在/跑在哪台机器上。
                       新建时默认当前区域，可直接改成别的机器（无需"先建再迁"）；
                       编辑时改它 = 保存后迁到目标区域（见 saveTeam）。 -->
                  <NeumorphismFormItem v-if="multiRegion" label="运行区域">
                    <NeumorphismSelect
                      :model-value="teamFormCore ?? regionOptions[0] ?? ''"
                      :options="regionOptions.map((r) => ({ label: coreDisplay(state, r).title, value: r }))"
                      :size="36"
                      aria-label="运行区域"
                      @update:model-value="teamFormCore = String($event ?? '') || null"
                    />
                    <p class="muted caps-hint">
                      该智能体的配置与运行都在这个 Core 上；改动已有智能体的区域 = 保存时迁移（会话历史留在原区域）。
                    </p>
                  </NeumorphismFormItem>
                  <NeumorphismFormItem label="描述" name="description">
                    <NeumorphismInput v-model="teamFormDescription" placeholder="专注文档写作" />
                  </NeumorphismFormItem>
                  <!-- 默认 LLM 提供商（2026-12）：这个智能体的会话默认走哪条通道。
                       此前 form 里**有字段无控件**——`teamFormApiProfile` 只在
                       startTeamEdit / startTeamCreate 里被赋值、在 SaveTeam 里被
                       透传，模板中没有任何输入，于是用户无从设置，新建的 agent
                       一律 api_profile=null → 落回全局 active_api（当天那条是
                       配额耗尽的 ChatGPT 通道，一发消息就超时）。 -->
                  <NeumorphismFormItem label="默认 LLM 提供商" name="api_profile">
                    <NeumorphismSelect
                      id="team-api-profile"
                      :model-value="teamFormApiProfile ?? ''"
                      :options="teamApiProfileOptions"
                      :size="36"
                      aria-label="默认 LLM 提供商"
                      @update:model-value="setTeamApiProfile(String($event ?? ''))"
                    />
                    <p class="muted caps-hint">{{ teamApiProfileHint }}</p>
                  </NeumorphismFormItem>
                  <NeumorphismFormItem label="上下文容量（tokens）" name="memory_limit_tokens">
                    <NeumorphismInput
                      id="team-memory-limit"
                      v-model="teamFormMemoryLimit"
                      type="number"
                      inputmode="numeric"
                      min="200"
                      step="1"
                      :placeholder="teamFormMemoryLimitCanInherit ? '留空 = 继承全局' : '请输入新的容量'"
                      :error="teamFormMemoryLimitError"
                    />
                    <p class="muted caps-hint">
                      {{
                        teamFormMemoryLimitCanInherit
                          ? '该智能体会话历史的 token 预算，最低 200；留空继承全局。'
                          : '该智能体已覆盖全局预算，请输入新值；暂不支持通过清空恢复继承。'
                      }}
                      保存后立即生效。
                    </p>
                  </NeumorphismFormItem>
                  <NeumorphismFormItem label="模型窗口（tokens）" name="context_window_tokens">
                    <NeumorphismInput
                      id="team-context-window"
                      v-model="teamFormContextWindow"
                      type="number"
                      inputmode="numeric"
                      min="1"
                      step="1"
                      :placeholder="teamFormContextWindowCanInherit ? '留空 = 继承全局' : '请输入新的模型窗口'"
                      :error="teamFormContextWindowError"
                    />
                    <p class="muted caps-hint">
                      {{
                        teamFormContextWindowCanInherit
                          ? '可选。设置后有效容量按“模型窗口 × 80%”封顶，为提示词和输出预留空间；留空继承全局。'
                          : '该智能体已覆盖全局模型窗口，请输入新值；暂不支持通过清空恢复继承。'
                      }}
                    </p>
                  </NeumorphismFormItem>
                </template>

                <!-- 分区 2：系统提示词 -->
                <template #header-prompt>
                  <span class="sec-title">系统提示词</span>
                  <span class="sec-summary">{{ teamPromptSummary }}</span>
                </template>
                <template #prompt>
                  <NeumorphismFormItem label="提示词" name="system_prompt">
                    <NeumorphismTextarea
                      v-model="teamFormPrompt"
                      rows="6"
                      auto-resize
                      placeholder="你是…（留空 = 继承全局提示词与技能）"
                    />
                  </NeumorphismFormItem>
                  <NeumorphismFormItem label="系统提示词 skills">
                    <p class="muted caps-hint">
                      勾选启用的 skill 作为该 agent 的系统提示词（注入 base 区，
                      热重载/安装即生效）；不勾选则用上方文本。
                    </p>
                    <div class="caps-checkbox-grid caps-checkbox-grid--grid">
                      <NeumorphismCheckbox
                        v-for="sk in state.skills"
                        :key="sk.name"
                        :size="18"
                        :model-value="teamFormSystemSkills.includes(sk.name)"
                        :label="sk.name"
                        @update:model-value="
                          teamFormSystemSkills = toggleArrayItem(teamFormSystemSkills, sk.name)
                        "
                      />
                    </div>
                  </NeumorphismFormItem>
                </template>

                <!-- 分区 3：启用的能力（模块 / 包 / 工具 / 技能） -->
                <template #header-caps>
                  <span class="sec-title">启用的能力</span>
                  <span class="sec-summary">{{ teamCapsSummary }}</span>
                </template>
                <template #caps>
                  <div class="sec-sub">模块</div>
                  <p class="muted caps-hint">
                    勾选该智能体可用的能力块（平台实例 + 能力型模块）；全选 = 不限制（默认）。内置工具集不在此列，请在下方按工具勾选。
                  </p>
                  <div class="caps-checkbox-grid caps-checkbox-grid--grid">
                    <NeumorphismCheckbox
                      v-for="opt in capabilityModuleOptions"
                      :key="opt.key"
                      :size="18"
                      :disabled="opt.readonly"
                      :model-value="
                        opt.readonly || isWhitelisted(teamFormEnabledModules, opt.key)
                      "
                      :label="opt.label"
                      @update:model-value="
                        teamFormEnabledModules = toggleAllowlist(
                          teamFormEnabledModules,
                          capabilityModuleWritableKeys,
                          opt.key,
                        )
                      "
                    />
                    <span v-if="capabilityModuleOptions.length === 0" class="muted">（无）</span>
                  </div>
                  <p v-if="capabilityModuleOptions.some((o) => o.readonly)" class="muted caps-hint">
                    标「进程级」的能力对所有人格始终生效——它不受本白名单控制，要停用请到「模块」页禁用该模块。
                  </p>

                  <NeumorphismDivider dashed inset />
                  <div class="sec-sub">包（Package）</div>
                  <p class="muted caps-hint">
                    同一个包的工具+技能作为一个整体，勾选/取消即同时开关包内所有成员；
                    模块附带的 MCP 随模块勾选（折叠在模块名下），不单独出开关。
                  </p>
                  <div v-for="pkg in capabilityPackages" :key="pkg.id" class="caps-tool-group">
                    <div class="caps-tool-group__head">
                      <NeumorphismCheckbox
                        :size="18"
                        :model-value="isPackageFullyEnabled(pkg)"
                        :label="pkg.name"
                        @update:model-value="togglePackage(pkg)"
                      />
                      <NeumorphismTag :size="11" variant="info">
                        {{ pkg.tools.length + pkg.skills.length }} 项
                      </NeumorphismTag>
                    </div>
                    <div class="muted caps-pkg-members">
                      工具：{{ pkg.tools.join('、') || '—' }}；技能：{{ pkg.skills.join('、') || '—' }}
                    </div>
                  </div>
                  <!-- 模块附带接入的 MCP（`ToolInfo.module`）：没有独立开关——随
                       模块勾选生效；保留显示：折叠、标题用模块名。 -->
                  <details
                    v-for="g in capabilityAttachedMcpGroups"
                    :key="g.id"
                    class="caps-tool-group caps-attached-mcp"
                  >
                    <summary class="caps-attached-mcp__summary">
                      {{ g.name }}<span class="caps-attached-mcp__count">{{ g.tools.length }} 项</span>
                      <span class="muted caps-attached-mcp__hint">跟随模块勾选</span>
                    </summary>
                    <div class="muted caps-pkg-members caps-attached-mcp__members">
                      工具：{{ g.tools.join('、') }}
                    </div>
                  </details>
                  <span
                    v-if="capabilityPackages.length === 0 && capabilityAttachedMcpGroups.length === 0"
                    class="muted"
                    >（无包可勾选）</span
                  >

                  <NeumorphismDivider dashed inset />
                  <div class="sec-sub">工具</div>
                  <p class="muted caps-hint">
                    勾选该智能体可用的工具（按分类分组，含编排/自更新/运维）；全选 = 不限制（默认）。
                  </p>
                  <div v-for="group in capabilityToolGroups" :key="group.cat" class="caps-tool-group">
                    <div class="caps-tool-group__head">
                      {{ group.title }}
                      <NeumorphismTag :size="11" variant="info">{{ group.items.length }}</NeumorphismTag>
                    </div>
                    <div class="caps-checkbox-grid caps-checkbox-grid--grid">
                      <NeumorphismCheckbox
                        v-for="opt in group.items"
                        :key="opt.key"
                        :size="18"
                        :model-value="isWhitelisted(teamFormEnabledTools, opt.key)"
                        :label="opt.label"
                        @update:model-value="teamFormEnabledTools = toggleAllowlist(teamFormEnabledTools, capabilityToolOptions.map(o => o.key), opt.key)"
                      />
                    </div>
                  </div>
                  <span v-if="capabilityToolOptions.length === 0" class="muted">（无）</span>

                  <NeumorphismDivider dashed inset />
                  <div class="sec-sub">技能</div>
                  <p class="muted caps-hint">勾选该智能体激活的技能；全选 = 不限制（默认）。</p>
                  <div class="caps-checkbox-grid caps-checkbox-grid--grid">
                    <NeumorphismCheckbox
                      v-for="opt in capabilitySkillOptions"
                      :key="opt.key"
                      :size="18"
                      :model-value="isWhitelisted(teamFormEnabledSkills, opt.key)"
                      :label="opt.label"
                      @update:model-value="teamFormEnabledSkills = toggleAllowlist(teamFormEnabledSkills, capabilitySkillOptions.map(o => o.key), opt.key)"
                    />
                    <span v-if="capabilitySkillOptions.length === 0" class="muted">（无）</span>
                  </div>
                </template>
              </NeumorphismCollapse>

              <div class="form-actions form-actions--corner">
                <span
                  class="form-actions__state"
                  :class="{ 'form-actions__state--dirty': teamFormDirty }"
                >
                  {{ teamFormDirty ? '● 有未保存的更改' : '○ 无更改' }}
                </span>
                <!-- 启停是**运行控制**，与"保存"分开（2026-11）：点它立即
                     生效，不会把当前运行态顺手写进配置——此前它是表单里的
                     一个开关，用户改完别的字段一保存就把"现在跑不跑"固化成了
                     配置，启动失败也被写成"停用"。 -->
                <NeumorphismButton :size="32"
                  v-if="teamFormIsEdit && selectedTeam"
                  variant="glass"
                  :title="
                    selectedTeam.enabled
                      ? '停止该智能体：卸下运行实例（不删配置、不删磁盘上的会话），之后收不到任何消息'
                      : '重新启用：经同一装配流程重建实例'
                  "
                  @click="
                    sendCommand(
                      { ToggleTeam: { id: selectedTeam.id, enabled: !selectedTeam.enabled } },
                      selectedTeam.core ?? undefined,
                    )
                  "
                >
                  {{ selectedTeam.enabled ? '停用' : '启用' }}
                </NeumorphismButton>
                <NeumorphismButton :size="32"
                  v-if="teamFormIsEdit && selectedTeam && teamsInCore(selectedTeam.core) > 1"
                  variant="glass"
                  class="caps-delete-btn"
                  @click="deleteTeam(selectedTeam)"
                >
                  删除
                </NeumorphismButton>
                <NeumorphismButton :size="32" variant="glass" @click="cancelTeamEdit">放弃更改</NeumorphismButton>
                <NeumorphismButton :size="32" variant="primary" @click="saveTeam">保存</NeumorphismButton>
              </div>
            </NeumorphismForm>
          </div>

          <!-- 模块详情（分区检查器：带来什么 / 被谁使用 / 卸载·重启影响 / 技术信息） -->
          <div v-else-if="activeCategory === 'module' && selectedModule" class="caps-detail skill-detail">
            <div class="detail-head">
              <div class="skill-detail__title">
                <h3>{{ selectedModule.name }}</h3>
                <span class="skill-detail__pkg">{{ MODULE_SEMANTIC_LABELS[moduleSemantic(selectedModule)] }}</span>
              </div>
              <div class="detail-actions">
                <NeumorphismTag v-if="moduleIsSubprocess(selectedModule)" variant="info" :size="11">
                  外部模块 · 独立进程
                </NeumorphismTag>
                <span
                  v-if="moduleProtected(selectedModule)"
                  class="caps-mark caps-mark--warn caps-mark--icon"
                  :title="moduleRestartBlockedReason(selectedModule)"
                >
                  <PanelIcon name="lock" size="xs" tone="warn" />
                  受保护
                </span>
                <!-- 有后端路径才给能点的按钮；没有就禁用并把原因写出来（不给假按钮） -->
                <NeumorphismButton
                  :size="32"
                  variant="glass"
                  :disabled="!moduleCanRestart(selectedModule)"
                  :title="
                    moduleCanRestart(selectedModule)
                      ? '卸下后重新挂载（不改启用状态、不写配置）'
                      : moduleRestartBlockedReason(selectedModule)
                  "
                  @click="restartModule(selectedModule!, moduleCoreEffective ?? undefined)"
                >
                  <PanelIcon name="refresh" size="xs" />
                  重启
                </NeumorphismButton>
                <!-- 卸载：只有外部条目（modules.toml 的 stdio 模块）给入口 -->
                <NeumorphismButton
                  v-if="moduleCanUninstall(selectedModule)"
                  :size="32"
                  variant="glass"
                  class="caps-delete-btn"
                  title="卸载：删除 modules.toml 的登记行、包文件与面板界面（模块数据保留）"
                  @click="uninstallModule(selectedModule!)"
                >
                  卸载
                </NeumorphismButton>
              </div>
            </div>

            <p class="skill-detail__desc">{{ selectedModule.description || '（无描述）' }}</p>

            <!-- 安装方式（只有面板「添加模块」装的才有）：直接摆在详情头部，不必展开技术信息 -->
            <div v-if="selectedModule.install" class="module-install-meta">
              <span class="muted">安装方式</span>
              <code class="module-def-path" :title="moduleInstallSummary(selectedModule)">{{ moduleInstallSummary(selectedModule) }}</code>
              <span v-if="moduleInstalledAt(selectedModule)" class="muted">· {{ moduleInstalledAt(selectedModule) }}</span>
            </div>

            <!-- 装配失败：与「用户主动禁用」区分开（两者 enabled 都是 false） -->
            <div v-if="moduleMountError(selectedModule)" class="module-mount-error">
              <PanelIcon name="warning" size="sm" tone="err" />
              <div>
                <strong>{{ moduleIsExternalEntry(selectedModule) ? '启动失败（进程没起来）' : '挂载失败（已跳过挂载）' }}</strong>
                <p>{{ moduleMountError(selectedModule) }}</p>
                <p class="muted">
                  常见原因：`modules.toml` 里的 `command` 路径不存在/不可执行、模块进程启动后握手失败。
                  <template v-if="moduleCanRestart(selectedModule)">修好后点「重启」即可重试，无需重启 Core。</template>
                  <template v-else>
                    这个模块**没有可热替换的实例**（进程内重挂载走不到它，外部条目的热替换需要一个在跑的子进程），
                    所以修好后要**重启 Core 服务**才生效。
                  </template>
                </p>
              </div>
            </div>

            <!-- 重启入口存在但被拦下：把原因摆在详情里，别只在 tooltip -->
            <div
              v-if="!moduleProtected(selectedModule) && !moduleCanRestart(selectedModule)"
              class="module-restart-blocked"
            >
              <PanelIcon name="lock" size="sm" tone="warn" />
              <div>
                <strong>没有可用的重启路径</strong>
                <p>{{ moduleRestartBlockedReason(selectedModule) }}</p>
              </div>
            </div>

            <!-- 带来什么：包内工具/技能（可点击跳转） -->
            <div class="detail-section">
              <div class="detail-section__title">这个模块带来什么</div>
              <template v-if="moduleMembers(selectedModule).tools.length || moduleMembers(selectedModule).skills.length">
                <div v-if="moduleMembers(selectedModule).tools.length" class="module-members">
                  <span class="muted module-members__label">工具</span>
                  <button
                    v-for="name in moduleMembers(selectedModule).tools"
                    :key="name"
                    type="button"
                    class="module-member-chip"
                    @click="jumpToCategory('tool', name)"
                  >
                    {{ name }}
                  </button>
                </div>
                <div v-if="moduleMembers(selectedModule).skills.length" class="module-members">
                  <span class="muted module-members__label">技能</span>
                  <button
                    v-for="name in moduleMembers(selectedModule).skills"
                    :key="name"
                    type="button"
                    class="module-member-chip"
                    @click="jumpToCategory('skill', name)"
                  >
                    {{ name }}
                  </button>
                </div>
              </template>
              <span v-else class="muted">该模块未注册工具或技能</span>
            </div>

            <div class="detail-section">
              <div class="detail-section__title">被谁使用</div>
              <div v-if="moduleUsageRows.length" class="skill-usage">
                <div v-for="row in moduleUsageRows" :key="row.team" class="skill-usage__row">
                  <span class="skill-usage__team">{{ row.team }}</span>
                  <NeumorphismTag :variant="row.variant" :size="11">{{ row.label }}</NeumorphismTag>
                </div>
              </div>
              <span v-else class="muted">（无智能体，或智能体列表尚未加载）</span>
            </div>

            <div class="detail-section">
              <div class="detail-section__title">卸载 / 重启影响</div>
              <div class="module-impact" :class="{ 'module-impact--warn': moduleProtected(selectedModule) }">
                {{ moduleImpactText }}
              </div>
            </div>

            <!-- 技术信息（折叠：低频信息不占视野） -->
            <div class="detail-section">
              <div
                class="detail-section__title detail-section__title--row module-info__head"
                @click="moduleInfoOpen = !moduleInfoOpen"
              >
                <span>技术信息</span>
                <PanelIcon
                  class="muted"
                  :name="moduleInfoOpen ? 'chevron-down' : 'chevron-right'"
                  :size="12"
                />
              </div>
              <div v-if="moduleInfoOpen" class="skill-source">
                <div class="skill-source__row">
                  <span class="muted">ID</span>
                  <code>{{ selectedModule.id }}</code>
                </div>
                <div class="skill-source__row">
                  <span class="muted">包（Package）</span>
                  <code>{{ selectedModule.package || selectedModule.id }}</code>
                </div>
                <div class="skill-source__row">
                  <span class="muted">kind / 版本</span>
                  <code>{{ selectedModule.kind }} · v{{ selectedModule.version || '—' }}</code>
                </div>
                <div class="skill-source__row">
                  <span class="muted">Tag</span>
                  <code>{{ moduleRawTag(selectedModule) }}</code>
                </div>
                <div class="skill-source__row">
                  <span class="muted">运行形态</span>
                  <code>{{ moduleRuntimeLabel(selectedModule) }}</code>
                </div>
                <div class="skill-source__row">
                  <span class="muted">来源</span>
                  <code>{{ MODULE_ORIGIN_LABELS[moduleOrigin(selectedModule)] }}</code>
                </div>
                <!-- 安装方式：面板「添加模块」装的显示方式 + 详情 + 时间；否则如实说没有记录 -->
                <div class="skill-source__row">
                  <span class="muted">安装方式</span>
                  <code
                    v-if="moduleInstallSummary(selectedModule)"
                    class="module-def-path"
                    :title="moduleInstallSummary(selectedModule)"
                  >{{ moduleInstallSummary(selectedModule) }}</code>
                  <code v-else class="muted">未通过面板安装（内置或手写 modules.toml）</code>
                </div>
                <div v-if="moduleInstalledAt(selectedModule)" class="skill-source__row">
                  <span class="muted">安装时间</span>
                  <code>{{ moduleInstalledAt(selectedModule) }}</code>
                </div>
                <!-- 运行态：**总是**给一行。空 state（进程内）写「未观测」而不是
                     省略——省略会被读成"正常"，而实际情况是面板没证据。 -->
                <div class="skill-source__row">
                  <span class="muted">运行态</span>
                  <code>
                    {{ moduleRunStatusText(selectedModule) }}
                    <template v-if="moduleRestartNote(selectedModule)">
                      · {{ moduleRestartNote(selectedModule) }}
                    </template>
                    <template v-if="selectedModule.generation">
                      · 代际 {{ selectedModule.generation }}
                    </template>
                  </code>
                </div>
                <div class="skill-source__row">
                  <span class="muted">依据</span>
                  <span class="muted skill-source__hint">{{ moduleRunStatusHint(selectedModule) }}</span>
                </div>
                <div class="skill-source__row">
                  <span class="muted">Author</span>
                  <code>{{ selectedModule.author || '—' }}</code>
                </div>
                <div class="skill-source__row">
                  <span class="muted">配置来源</span>
                  <code v-if="moduleConfigOrigin(selectedModule)">{{ moduleConfigOrigin(selectedModule) }}</code>
                  <code v-else class="muted">未在配置中声明（缺省内置行为）</code>
                </div>
                <div v-if="selectedModule.source_path" class="skill-source__row">
                  <span class="muted">定义文件</span>
                  <code class="module-def-path" :title="selectedModule.source_path">{{ selectedModule.source_path }}</code>
                </div>
                <div v-if="moduleLaunchCommand(selectedModule)" class="skill-source__row">
                  <span class="muted">启动命令</span>
                  <code class="module-def-path" :title="moduleLaunchCommand(selectedModule)">{{ moduleLaunchCommand(selectedModule) }}</code>
                </div>
                <div v-if="(selectedModule.env_keys ?? []).length" class="skill-source__row">
                  <span class="muted">环境变量</span>
                  <code class="module-def-path" :title="(selectedModule.env_keys ?? []).join('、')">{{ (selectedModule.env_keys ?? []).join('、') }}</code>
                </div>
                <div v-if="moduleRequiredServices(selectedModule)" class="skill-source__row">
                  <span class="muted">依赖服务</span>
                  <code class="module-def-path" :title="moduleRequiredServices(selectedModule)">{{ moduleRequiredServices(selectedModule) }}</code>
                </div>
                <div v-if="moduleOptionalServices(selectedModule)" class="skill-source__row">
                  <span class="muted">可选依赖</span>
                  <code class="module-def-path" :title="moduleOptionalServices(selectedModule)">{{ moduleOptionalServices(selectedModule) }}</code>
                </div>
                <div v-if="modulePendingServices(selectedModule)" class="skill-source__row">
                  <span class="muted">等待依赖</span>
                  <code class="module-def-path" :title="modulePendingServices(selectedModule)">{{ modulePendingServices(selectedModule) }}</code>
                  <span class="muted">（依赖到位后自动挂载）</span>
                </div>
                <div v-if="moduleSubscribedEvents(selectedModule)" class="skill-source__row">
                  <span class="muted">订阅事件</span>
                  <code class="module-def-path" :title="moduleSubscribedEvents(selectedModule)">{{ moduleSubscribedEvents(selectedModule) }}</code>
                </div>
                <div v-if="moduleRecentEvents(selectedModule).length" class="skill-source__row">
                  <span class="muted">最近事件</span>
                  <code class="module-def-path">
                    {{ moduleRecentEvents(selectedModule).map((e) => e.name).join('、') }}
                  </code>
                </div>
              </div>
            </div>
          </div>

          <!-- 工具详情（分区检查器：概览 / 被谁使用 / 所属包 / 参数） -->
          <div v-else-if="activeCategory === 'tool' && selectedTool" class="caps-detail skill-detail">
            <div class="detail-head">
              <div class="skill-detail__title">
                <h3>{{ selectedTool.name }}</h3>
                <span class="skill-detail__pkg">{{ skillPackageLabel(selectedTool.package, '独立工具') }}</span>
              </div>
              <div class="detail-actions">
                <NeumorphismSwitch
                  :model-value="selectedTool.enabled"
                  :size="24"
                  active-text="启用"
                  inactive-text="禁用"
                  @change="toggleTool(selectedTool!, $event)"
                />
              </div>
            </div>

            <div v-if="toolPackageDisabled(selectedTool)" class="skill-banner skill-banner--warn">
              「{{ skillPackageLabel(selectedTool.package, '独立工具') }}」模块当前已禁用，包内工具对所有智能体不可见；
              在「模块」分类重新启用该包后本工具才会生效。
            </div>
            <div v-if="!selectedTool.enabled" class="skill-banner">
              该工具已禁用：模型不可见、调用会失败（列表/详情开关可直接启用）。
            </div>

            <p class="skill-detail__desc">{{ selectedTool.description || '（无描述）' }}</p>

            <div class="detail-section">
              <div class="detail-section__title">能力说明</div>
              <span class="muted">
                启停是全局开关：禁用后所有智能体都看不到该工具；启用时仍受各智能体的
                工具白名单 / 黑名单（「智能体」配置）约束——两层叠加生效。
              </span>
            </div>

            <div class="detail-section">
              <div class="detail-section__title">被谁使用</div>
              <div v-if="toolUsageRows.length" class="skill-usage">
                <div v-for="row in toolUsageRows" :key="row.team" class="skill-usage__row">
                  <span class="skill-usage__team">{{ row.team }}</span>
                  <NeumorphismTag :variant="row.variant" :size="11">{{ row.label }}</NeumorphismTag>
                </div>
              </div>
              <span v-else class="muted">（无智能体，或智能体列表尚未加载）</span>
            </div>

            <div class="detail-section">
              <div class="detail-section__title">所属包</div>
              <div v-if="selectedTool.package" class="skill-source">
                <div class="skill-source__row">
                  <span class="muted">包</span>
                  <code>{{ selectedTool.package }}</code>
                </div>
                <div class="skill-source__actions">
                  <NeumorphismButton
                    :size="32"
                    variant="glass"
                    @click="jumpToCategory('module', selectedTool!.package!)"
                  >
                    在「模块」中查看 →
                  </NeumorphismButton>
                </div>
              </div>
              <span v-else class="muted">独立工具（无包归属）</span>
            </div>

            <div class="detail-section detail-section--grow">
              <div class="detail-section__title detail-section__title--row">
                <span>参数 Schema</span>
                <span class="skill-param-actions">
                  <NeumorphismSegmented
                    v-model="toolParamMode"
                    :options="[{ label: '参数表', value: 'table' }, { label: 'JSON', value: 'json' }]"
                    :size="26"
                    aria-label="参数视图"
                  />
                  <NeumorphismButton :size="32" variant="glass" @click="copyToolParams">
                    {{ toolParamText ? '已复制' : '复制' }}
                  </NeumorphismButton>
                </span>
              </div>
              <div v-if="toolParamMode === 'table'">
                <NeumorphismTable
                  v-if="toolParamRows.length"
                  :columns="[
                    { key: 'name', label: '参数' },
                    { key: 'type', label: '类型' },
                    { key: 'required', label: '必填' },
                    { key: 'description', label: '说明' },
                  ]"
                  :data="toolParamRows"
                  :size="8"
                >
                  <template #cell-name="{ row }">
                    <code>{{ row.name }}</code>
                  </template>
                  <template #cell-required="{ row }">
                    <NeumorphismTag v-if="row.required" variant="warning" :size="11">必填</NeumorphismTag>
                    <span v-else class="muted">—</span>
                  </template>
                  <template #cell-description="{ row }">
                    <span class="tool-param-desc">{{ row.description || '—' }}</span>
                  </template>
                </NeumorphismTable>
                <pre v-else class="content-pre">{{ paramText(selectedTool) }}</pre>
              </div>
              <pre v-else class="content-pre skill-content-pre">{{ paramText(selectedTool) }}</pre>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- Git 安装技能弹层（2026-09-23：从工具条内联表单改为弹层） -->
    <NeumorphismModal
      :model-value="gitModalOpen"
      title="从 Git 仓库安装技能"
      :size="400"
      :footer="false"
      @update:model-value="gitModalOpen = $event"
    >
      <div class="git-modal">
        <p class="muted caps-hint">
          浅克隆仓库并把技能目录提升到 skills_dir；安装后可在详情页「更新 / 移除来源」。
        </p>
        <div v-if="gitInstalling" class="git-modal__progress" role="status">
          <PanelIcon name="refresh" size="sm" tone="accent" />
          <span>
            正在克隆…已等待 {{ gitInstallElapsed }}s
            <template v-if="gitInstallSlow">（已超过 20s，网络慢或不可达；Core 侧最长等 120s）</template>
          </span>
        </div>
        <p v-if="gitInstallError" class="su-error" role="alert">{{ gitInstallError }}</p>
        <p v-if="!gitInstalling" class="muted caps-hint">
          私有仓库 / 内网仓库建议用 SSH 地址（<code>git@github.com:org/repo.git</code>）：
          HTTPS 若被网络阻断，只能在 120s 超时后失败。
        </p>
        <label class="git-modal__label">仓库 URL（https / ssh / 本地路径）<span class="git-modal__req">*</span></label>
        <NeumorphismInput v-model="gitUrl" placeholder="git@github.com:user/my-skill.git" :size="36" :disabled="gitInstalling" />
        <div class="git-modal__row">
          <div class="git-modal__col">
            <label class="git-modal__label">安装目录名（默认仓库名）</label>
            <NeumorphismInput v-model="gitName" placeholder="my-skill" :size="36" />
          </div>
          <div class="git-modal__col">
            <label class="git-modal__label">分支（默认仓库默认分支）</label>
            <NeumorphismInput v-model="gitBranch" placeholder="main" :size="36" />
          </div>
        </div>
        <div class="git-modal__actions">
          <NeumorphismButton
            :size="32"
            variant="glass"
            :disabled="gitInstalling"
            @click="gitModalOpen = false"
          >
            取消
          </NeumorphismButton>
          <NeumorphismButton
            :size="32"
            variant="primary"
            :disabled="!gitUrl.trim() || gitInstalling"
            @click="installGitSkill"
          >
            {{ gitInstalling ? '安装中…' : '安装' }}
          </NeumorphismButton>
        </div>
      </div>
    </NeumorphismModal>

    <!-- 添加模块弹层（本地文件夹 / Git 仓库 / 二进制包） -->
    <ModuleInstallDialog v-model="moduleAddOpen" :core="moduleCoreEffective ?? undefined" />
  </div>
</template>

<style scoped>
.caps {
  display: flex;
  height: 100%;
  min-height: 0;
  gap: 16px;
  padding: 16px;
}

/* ── 一级菜单 ── */
.caps-nav {
  width: 176px;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
  overflow-y: auto;
}
.caps-nav-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 9px 12px;
  /* button 重置：分类项是 <button>（键盘可达，见模板注释），浏览器默认的
     字体、底色、居中、边框、内边距都不适用。逐条压回原 div 的观感：
     - font: inherit 拿回 13px/600（button 不继承字体）
     - border: none 之后再声明 border-left——顺序不能反，否则 3px 指示条被清掉
     - text-align: left：button 默认居中，而这一项是「标签左、计数右」
     - width: 100%：flex 纵向容器里 button 不会自动撑满 */
  width: 100%;
  border: none;
  border-left: 3px solid transparent;
  border-radius: var(--panel-radius-md);
  background: transparent;
  font-family: inherit;
  font-size: 13px;
  text-align: left;
  cursor: pointer;
  font-weight: 600;
  color: var(--nm-text-secondary);
  transition: background 0.15s, color 0.15s, border-color 0.15s;
  user-select: none;
  /* 点击目标下限 36px（原 padding 撑出来正好 36，这里显式声明，
     以免字号或内边距再调时缩水）；触摸端由文件末的 pointer: coarse 段抬到 44 */
  min-height: 36px;
}

/* 焦点环：分类项改成 <button> 之后才有的概念（div 时代不可聚焦）。
   内缩 2px，避免贴边时被 .caps 的 12px 内边距切掉。 */
.caps-nav-item:focus-visible {
  outline: 2px solid var(--panel-accent);
  outline-offset: -2px;
}
.caps-nav-item:hover {
  background: var(--panel-hover);
}
.caps-nav-item--active {
  color: var(--nm-text-primary);
  border-left-color: var(--panel-accent);
  background: var(--panel-accent-soft);
}
.caps-count {
  min-width: 20px;
  text-align: center;
  font-size: 12px;
  line-height: 1.4;
  padding: 1px 6px;
  border-radius: var(--panel-radius-lg);
  background: color-mix(in srgb, var(--nm-text-secondary) 16%, transparent);
  color: var(--nm-text-secondary);
  font-weight: 600;
}
.caps-nav-item--active .caps-count {
  background: var(--panel-accent);
  color: var(--nm-text-on-primary, #fff);
}
.caps-count--soft {
  margin-left: auto;
}
/* ── 工作区外壳 ── */
.caps-body {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  border-radius: var(--panel-radius-xl);
  background: color-mix(in srgb, var(--nm-text-primary) 4%, transparent);
  overflow: hidden;
}
.caps-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 16px;
  border-bottom: 1px solid var(--nm-border-color, rgba(255, 255, 255, 0.06));
  flex-shrink: 0;
}
.caps-toolbar-title {
  display: flex;
  align-items: baseline;
  gap: 10px;
}
.caps-toolbar-title h3 {
  margin: 0;
  /* 三级：本页标题 18（--nm-font-2xl）/ 正文 13 / 辅助 12。
     原先写 17px 不在 ui-frame 字阶（11/12/13/14/15/16/18）上，是"比 16 大一点"
     的手调值；18 才是字阶里"明显大于正文"的那一档。 */
  font-size: var(--nm-font-2xl);
}
.caps-toolbar-actions {
  display: flex;
  gap: 8px;
}

.caps-workspace {
  flex: 1;
  min-height: 0;
  display: flex;
}

/* Core 连接合并页：上游 Core 与联邦网络两区块之间的分隔线
   （两子页各带 16px 内边距，分隔线贴齐页宽并微收）。
   库的 `.nm-divider--horizontal` 带 width:100%，再叠横向 margin 就比容器
   宽出 32px → 390 宽下整个 Core 连接页横向滚动（2026-12 实测 paneOverflow=32）。
   宽度改 auto 让 margin 算进 100% 里。前缀多一层类，压过库的 (0,2,0)。 */
.cores-merged__sep,
.caps-detail-pane .cores-merged__sep {
  margin: 2px 16px;
  width: auto;
}

/* ── 条目列表 ── */
.caps-list {
  width: 250px;
  flex-shrink: 0;
  overflow-y: auto;
  padding: 8px;
  border-right: 1px solid var(--nm-border-color, rgba(255, 255, 255, 0.06));
}
.caps-list-group__head {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 8px 4px;
  font-size: 12px;
  font-weight: 600;
  color: var(--nm-text-secondary);
  cursor: pointer;
  user-select: none;
}
.caps-list-group__head .caret {
  /* 折叠指示现在是 PanelIcon（12 档），只负责不收缩——原来那套
     `font-size: 10px` + `width: 10px` 是给 ▸/▾ 两个符号字符用的，
     字号守卫为它单独留过口子，现在那个口子可以关了。 */
  flex: 0 0 auto;
}
.caps-list-item {
  display: flex;
  align-items: center;
  gap: 6px;
  /* 单行条目的点击目标下限：12px 字 + 6px 竖内距只有 ~28px */
  min-height: 30px;
  padding: 6px 8px 6px 12px;
  margin: 1px 0;
  border-radius: var(--panel-radius-sm);
  border-left: 3px solid transparent;
  cursor: pointer;
  font-size: 13px;
}
.caps-list-item:hover {
  background: var(--panel-hover);
}
.caps-list-item--active {
  border-left-color: var(--panel-accent);
  background: var(--panel-accent-soft);
}
/**
 * 行内 id：name 之前的等宽小字。
 *
 * 排版取舍：id 最多占 45% 宽度（超了省略），name 拿剩下的——两者都溢出时
 * 优先保住 name（它是人给的标题，id 只是技术标识）。id 用等宽字体，因为
 * 它的价值在于「一眼比对是否相同」，比例字形会让 `l` / `1` / `I` 混淆。
 */
.caps-list-item__id {
  flex: 0 1 auto;
  max-width: 45%;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--nm-font-mono, monospace);
  font-size: 12px;
  color: var(--nm-text-secondary, #8a8f98);
  letter-spacing: -0.2px;
}
.caps-list-item__name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.caps-list-item__flag {
  font-size: 12px;
  flex-shrink: 0;
}
/* 「未运行」= 需要人看一眼（配置说启用、实例却不在）：用错误色，别和
   灰度提示混在一起——这两种状态的处理方式完全不同。 */
.caps-list-item__flag--warn {
  color: var(--nm-color-error, #d9534f);
}
.caps-list-empty {
  padding: 12px;
  font-size: 12px;
}

/* ── 详情 / 编辑面板 ── */
/* 内边距抽成变量：两条吸底操作条用 `bottom: calc(-1 * var(--pane-pad-y))` 抵掉它，
   否则改这一处就要同步改两处 `bottom: -14px` —— 小屏把 padding 收成 10px 12px 时
   正是漏改了 bottom，导致吸底条与滚动容器底部错位 4px。 */
.caps-detail-pane {
  --pane-pad-y: 14px;
  --pane-pad-x: 16px;
  flex: 1;
  min-width: 0;
  overflow-y: auto;
  padding: var(--pane-pad-y) var(--pane-pad-x);
}
.caps-detail {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
/* 详情头：长名称（智能体如 customer-support-agent-v2）会把 h3 撑到 min-content，
   而 `.caps-detail-pane` 是 overflow-y:auto —— 溢出方向被算成 auto，整块出现横向
   滚动条，右侧「编辑/停用/删除」被推出可视区。宽度 768–1100 的断点真空区最常踩。
   两条一起才成立：允许换行 + 让 h3 可收缩并省略。 */
.detail-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--panel-space-8);
}
.detail-head h3 {
  /* 显式定档：不写字号时落到 UA 默认 1.17em（父级 13 → 约 15.2px），
     与 `.caps-toolbar-title h3` 的 18px 相差近 3px 却都属"正文加大"级。 */
  font-size: var(--nm-font-lg);
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.detail-head h3 {
  margin: 0;
}
.detail-actions {
  display: flex;
  gap: 8px;
}
.detail-meta {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.detail-field {
  display: flex;
  align-items: center;
  gap: 12px;
}
.detail-keywords {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.detail-content .content-title {
  margin-bottom: 4px;
}
.content-pre {
  margin: 0;
  padding: 10px;
  border-radius: var(--panel-radius-md);
  background: var(--nm-mask-bg);
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 420px;
  overflow-y: auto;
  font-size: 12px;
}
/* 字段组节奏：label 与自己的控件贴 4px（容器的 gap），字段与字段之间再由 label
   的 margin-top 补 8px —— 于是"控件 → 下一个 label"是 12px，
   一眼能看出"这几个控件属于上面那个标签"。原先统一 gap:8px，
   label 与控件同距，8 个字段读成 16 个等距行，没有组的边界。 */
.caps-form {
  display: flex;
  flex-direction: column;
  gap: var(--panel-space-4);
}
.caps-form > label {
  margin-top: var(--panel-space-8);
}
.caps-form > label:first-child {
  margin-top: 0;
}
.caps-form label {
  font-size: 12px;
  opacity: 0.85;
}
/* 保存条要比字段间距更远，原先 4px 反而比字段间距（8）更近，视觉上黏在最后一个字段上 */
.form-actions {
  display: flex;
  gap: var(--panel-space-8);
  margin-top: var(--panel-space-16);
}
.caps-checkbox-grid {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.caps-checkbox-grid :deep(.nm-checkbox) {
  margin: 0;
}
.caps-hint {
  margin: 0 0 4px;
  font-size: 12px;
}

.caps-delete-btn {
  color: var(--nm-color-error, #ef5350) !important;
}
.form-actions--corner {
  position: sticky;
  bottom: calc(-1 * var(--pane-pad-y, 14px));
  margin-top: 8px;
  padding: 10px 0 4px;
  justify-content: flex-end;
  background: linear-gradient(
    to top,
    var(--nm-surface-raised, #1c1c1c) 60%,
    transparent
  );
}

/* ── 智能体编辑器：头部信息卡 + 分区折叠 ── */
/* 覆盖掉 `.caps-detail` 的 gap:12px 只会让"切分类时同层级区块的呼吸从 12 变 10"，
   与 `.detail-section` 内部的 8px 只差 2px，区块内/间读不出层级。删掉覆盖。 */
.team-hero__body {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 14px;
}
.team-hero__avatar {
  flex: 0 0 auto;
  width: 34px;
  height: 34px;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--panel-accent);
  color: var(--nm-text-on-primary, #000);
  font-weight: 700;
  font-size: 14px;
}
.team-hero__main {
  min-width: 0;
}
.team-hero__title {
  display: flex;
  align-items: center;
  gap: 6px;
  font-weight: 600;
  font-size: 14px;
  color: var(--nm-text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.team-hero__id {
  margin-top: 2px;
  font-size: 12px;
  color: var(--nm-text-secondary);
  font-family: var(--nm-font-mono, monospace);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* 分区标题行：标题 + 摘要（右侧灰字） */
.sec-title {
  font-weight: 600;
  font-size: 13px;
}
.sec-summary {
  margin-left: 8px;
  font-size: 12px;
  font-weight: 400;
  color: var(--nm-text-secondary);
}
/* 分区内子块标题（模块 / 包 / 工具 / 技能） */
.sec-sub {
  margin: 8px 0 4px;
  font-size: 12px;
  font-weight: 600;
  color: var(--nm-text-secondary);
}
/* 复选网格：自适应多列（减少纵向滚动） */
.caps-checkbox-grid--grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(170px, 1fr));
  gap: 6px;
}
/* 2026-12 修：长名字（mcp__github__create_pull_request_review、node-01m7sp2m__bash
   等）会越出 170px 的格子、叠到邻居选项的文字上（实测 53/126 项溢出）。
   做法：格子允许缩（min-width: 0）+ 标签在格子内折行（连续下划线靠
   overflow-wrap: anywhere 才有断点）+ 勾选框与第一行文字对齐。 */
.caps-checkbox-grid--grid :deep(.nm-checkbox) {
  min-width: 0;
  max-width: 100%;
  align-items: flex-start;
}
.caps-checkbox-grid--grid :deep(.nm-checkbox__label) {
  min-width: 0;
  max-width: 100%;
  line-height: 1.35;
  overflow-wrap: anywhere;
}
/* 折叠面板内的表单行间距压缩 */
.team-editor :deep(.nm-collapse__content-inner) {
  padding: 10px 12px;
}
.team-editor :deep(.nm-collapse__item) {
  margin-bottom: 6px;
}

/* 智能体表单：包 / 工具分组 */
.caps-tool-group {
  margin-bottom: 8px;
}
.caps-tool-group__head {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  font-weight: 600;
  color: var(--nm-text-secondary);
  margin-bottom: 4px;
}
.caps-pkg-members {
  font-size: 12px;
  padding-left: 26px;
}
/* 模块附带的 MCP（折叠显示、无独立开关）：summary 就是那一行标题。 */
.caps-attached-mcp__summary {
  cursor: pointer;
  font-size: 12px;
  font-weight: 600;
  color: var(--nm-text-secondary);
  margin-bottom: 4px;
}
.caps-attached-mcp__count {
  margin-left: 6px;
  font-weight: 500;
  color: var(--nm-text-secondary);
}
.caps-attached-mcp__hint {
  margin-left: 6px;
  font-weight: 400;
}
.caps-attached-mcp__members {
  padding-left: 16px;
}

/* Git 安装弹层（原工具条内联表单，2026-09-23 改为弹层） */
.git-modal {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 420px;
}
.git-modal__label {
  font-size: 12px;
  color: var(--nm-text-secondary);
}
.git-modal__req {
  color: var(--panel-err);
  margin-left: 2px;
}
.git-modal__row {
  display: flex;
  gap: 10px;
}
.git-modal__col {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}
.git-modal__progress :deep(svg) {
  animation: git-modal-spin 1.2s linear infinite;
}

@keyframes git-modal-spin {
  to {
    transform: rotate(360deg);
  }
}

.git-modal__progress {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  border-radius: var(--panel-radius-md);
  /* 边框与底色必须同一色相：原先边框引的 `--panel-accent-border` 全库未定义，
     恒定落到蓝色 fallback rgba(120,160,255,.35)，而底色 `--panel-accent-soft`
     是**已定义**的 lime 系 —— 同一块进度条蓝边配黄绿底，深浅主题都错。 */
  border: 1px solid color-mix(in srgb, var(--panel-accent) 35%, transparent);
  background: var(--panel-accent-soft);
  font-size: 12px;
  color: var(--nm-text-secondary);
}

.git-modal__actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 4px;
}

/* ── 技能工作台（2026-09-23 重排版） ─────────────────────────── */

/* 筛选栏：搜索 + 状态 chips + 分组维度 */
.caps-filters {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 16px;
  border-bottom: 1px solid var(--nm-border-color, rgba(255, 255, 255, 0.06));
  flex-shrink: 0;
  flex-wrap: wrap;
}
.caps-filters__search {
  width: 220px;
  flex-shrink: 0;
}
.caps-filters__chips {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
  flex: 1;
  min-width: 0;
}
/* 二级菜单条（2026-11）：复用筛选栏的容器与 chip 样式，只补一条——它上面紧
   挨着工具条（自带下边框），两条线贴在一起像虚线；收紧竖向内边距，视觉上
   归到工具条的延伸。 */
.caps-subnav {
  padding-top: 6px;
  padding-bottom: 6px;
}
.caps-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  /* 点击目标 28px：12px 文字 + 3px 竖内距只得到 23px（实测），比同排的
     NeumorphismSegmented(:size=26) 还矮，看着也不像能点的东西。 */
  min-height: 28px;
  padding: 3px 12px;
  border: 1px solid transparent;
  border-radius: var(--panel-radius-pill);
  background: color-mix(in srgb, var(--nm-text-primary) 6%, transparent);
  color: var(--nm-text-secondary);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  transition: background 0.15s, color 0.15s, border-color 0.15s;
  white-space: nowrap;
  font-family: inherit;
}
.caps-chip:hover {
  background: var(--panel-hover);
  color: var(--nm-text-primary);
}
.caps-chip--active {
  background: var(--panel-accent-soft);
  border-color: var(--panel-accent);
  color: var(--nm-text-primary);
}
.caps-chip__count {
  font-size: 12px;
  padding: 0 4px;
  border-radius: var(--panel-radius-md);
  background: color-mix(in srgb, var(--nm-text-primary) 10%, transparent);
}
.caps-chip--active .caps-chip__count {
  background: var(--panel-accent);
  color: var(--nm-text-on-primary, #fff);
}

/* 列表分组提示行（如「所属包已禁用」） */
.caps-list-group__hint {
  padding: 2px 8px 6px 24px;
  font-size: 12px;
  color: var(--panel-warn);
  line-height: 1.35;
}

/* 技能行卡：双行（主行 + 描述行），hover 出快速开关 */
.caps-skill-item {
  flex-direction: column;
  align-items: stretch;
  gap: 2px;
  padding: 6px 8px 6px 10px;
}
.caps-skill-item--off .caps-skill-item__main,
.caps-skill-item--off .caps-skill-item__sub {
  opacity: 0.55;
}
.caps-skill-item__main {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.caps-skill-item__dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex-shrink: 0;
  border: 1.5px solid var(--nm-text-placeholder, #888);
  background: transparent;
}
.caps-skill-item__dot--on {
  border-color: var(--panel-ok);
  background: var(--panel-ok);
}
.caps-skill-item__marks {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}
.caps-mark {
  font-size: 12px;
  line-height: 1.5;
  padding: 0 4px;
  border-radius: var(--panel-radius-sm);
  color: var(--nm-text-secondary);
  background: color-mix(in srgb, var(--nm-text-primary) 7%, transparent);
}
/* 带图标的徽标：图标与文字同排居中对齐（徽标高度由 padding 决定） */
.caps-mark--icon {
  display: inline-flex;
  align-items: center;
  gap: 3px;
}
.caps-mark--always {
  color: var(--panel-warn);
}
.caps-mark--system {
  color: var(--panel-accent);
}
.caps-mark--git {
  color: var(--nm-text-secondary);
}
.caps-mark--warn {
  color: var(--panel-err);
}
/* 装配失败徽标（挂载被跳过）：与「用户主动禁用」区分，红色强调 */
.caps-mark--err {
  color: var(--panel-err);
  background: color-mix(in srgb, var(--panel-err) 12%, transparent);
}
/* 行内「重启」按钮：hover 才出现（与开关同排，视觉重量低于开关） */
/* 视觉 18×18，命中区 28×28（伪元素补）。
   `min-height: 0` 是为了挡住 ui-frame 在 `pointer: coarse` 下给 `:where(button)`
   的 `min-height: 44px`：本钮只声明了 height 没声明 min-height，
   触屏上会被撑成"18 宽 × 44 高"的一根竖条，把所在行顶高 44px。 */
.module-restart-btn {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  min-height: 0;
  margin-right: 6px;
  padding: 0;
  border: none;
  border-radius: var(--panel-radius-sm);
  background: transparent;
  color: var(--nm-text-secondary);
  cursor: pointer;
  vertical-align: middle;
}
.module-restart-btn::after {
  content: '';
  position: absolute;
  inset: -5px;
}
/* 触屏：命中区补到 44×44（2026-12 手机端体检）。
   视觉盒仍是 18（行内小图标，与开关同排），但 28×28 的命中区只有 44 下限的
   60% —— 模块列表一屏十来个，逐个"点偏"的代价是点开另一个模块的重启确认。
   四向各外扩 13px：左邻是不可点的文本，右邻是行尾留白，扩出去不会抢走任何
   交互（同排的开关在更右边，间距 > 13+13）。 */
@media (pointer: coarse) {
  .module-restart-btn::after {
    inset: -13px;
  }
}
.module-restart-btn:hover {
  color: var(--panel-accent);
  background: color-mix(in srgb, var(--panel-accent) 12%, transparent);
}
/* 详情：有重启入口但后端没有可用路径（受保护 / 外部模块没在跑） */
.module-restart-blocked {
  display: flex;
  gap: 8px;
  align-items: flex-start;
  margin: 8px 0 4px;
  padding: 10px 12px;
  border-radius: var(--panel-radius-lg);
  background: color-mix(in srgb, var(--nm-text-primary) 5%, transparent);
  border: 1px solid color-mix(in srgb, var(--nm-text-primary) 12%, transparent);
  font-size: 12px;
  line-height: 1.5;
}
.module-restart-blocked strong {
  display: block;
  font-size: 12px;
  color: var(--nm-text-secondary);
}
.module-restart-blocked p {
  margin: 4px 0 0;
  color: var(--nm-text-secondary);
}
/* 技术信息「依据」列：长句折行，不撑破详情栏 */
.skill-source__hint {
  font-size: 12px;
  line-height: 1.5;
  word-break: break-word;
}

/* 详情：装配失败提示块 */
.module-mount-error {
  display: flex;
  gap: 8px;
  align-items: flex-start;
  margin: 8px 0 4px;
  padding: 10px 12px;
  border-radius: var(--panel-radius-lg);
  background: color-mix(in srgb, var(--panel-err) 8%, transparent);
  border: 1px solid color-mix(in srgb, var(--panel-err) 28%, transparent);
}
/* 定义文件 / 启动命令：长路径允许折行（不撑破详情栏） */
.module-def-path {
  word-break: break-all;
}
/* 详情头部：安装方式（只有面板「添加模块」装的模块才有这一行） */
.module-install-meta {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 6px;
  margin: 4px 0 2px;
  font-size: 12px;
  line-height: 1.5;
}
.module-mount-error strong {
  display: block;
  font-size: 12px;
  color: var(--panel-err);
}
.module-mount-error p {
  margin: 4px 0 0;
  font-size: 12px;
  line-height: 1.5;
  word-break: break-all;
}
.caps-skill-item__quick {
  margin-left: auto;
  flex-shrink: 0;
  opacity: 0;
  transition: opacity 0.15s;
}
/* 哪些情况把「快速启用开关」显出来。
   ⚠️ 这里曾写成 `.caps-skill-item--active`，而模板里根本**没有**那个 class
   （选中的行挂的是 `.caps-list-item--active`，见 2931 / 3013 / 3083 行）——
   选择器从头到尾没匹配到任何元素，等于"选中行也不显示开关"。 */
.caps-skill-item:hover .caps-skill-item__quick,
.caps-list-item--active .caps-skill-item__quick,
.caps-skill-item:focus-within .caps-skill-item__quick {
  opacity: 1;
}
/* 触屏（无 hover）必须常显（2026-11 移动端体检）：
   上面三条都以「指针悬停 / 精确焦点」为前提，而手机两样都没有——行本体是
   `<div @click>`（无 tabindex → 不会有 focus-within），于是 **opacity: 0 的
   开关仍然接收点击**：每行右侧 24px 是一条看不见的开关，点中即静默启用/
   禁用技能或工具（`@click.stop` 连行跳转都挡住了）。这不是样式瑕疵，是
   "看不见却能改配置"。 */
@media (hover: none) {
  .caps-skill-item__quick {
    opacity: 1;
  }
}
.caps-skill-item__sub {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
  padding-left: 13px;
}
.caps-skill-item__desc {
  font-size: 12px;
  color: var(--nm-text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.caps-skill-item__kw {
  font-size: 12px;
  color: var(--nm-text-placeholder, #888);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 分栏拖拽分隔条 */
/* 视觉 5px，命中区左右各外扩 4px → 13px。
   5px 的纯色条在 1440 宽的屏上只有 0.35% 宽，鼠标要"瞄准"才抓得住。 */
.caps-resizer {
  position: relative;
  width: 5px;
  flex-shrink: 0;
  cursor: col-resize;
  background: transparent;
  transition: background 0.15s;
}
.caps-resizer::after {
  content: '';
  position: absolute;
  inset: 0 -4px;
}
.caps-resizer:hover {
  background: var(--panel-accent-soft);
}

/* 技能详情：分区检查器 */
/* 同上：`.caps-detail` 的 gap:12px 是唯一的区块间节奏。 */
.skill-detail__title {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
}
.skill-detail__pkg {
  font-size: 12px;
  color: var(--nm-text-placeholder, #888);
  padding: 1px 7px;
  border-radius: var(--panel-radius-pill);
  background: color-mix(in srgb, var(--nm-text-primary) 6%, transparent);
}
.skill-detail__desc {
  margin: 0;
  font-size: 13px;
  color: var(--nm-text-secondary);
  line-height: 1.5;
}
.skill-banner {
  padding: 8px 10px;
  border-radius: var(--panel-radius-md);
  font-size: 12px;
  line-height: 1.5;
  background: color-mix(in srgb, var(--nm-text-primary) 5%, transparent);
  color: var(--nm-text-secondary);
}
.skill-banner--warn {
  background: color-mix(in srgb, var(--panel-warn) 14%, transparent);
  color: var(--panel-warn);
}
.detail-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: var(--panel-radius-lg);
  border: 1px solid var(--nm-border-color, rgba(255, 255, 255, 0.06));
  background: color-mix(in srgb, var(--nm-surface-raised) 45%, transparent);
}
.detail-section--grow {
  flex: 1;
  min-height: 0;
}
/* 分区标题原先用 12px/700 + `--nm-text-placeholder`（全页**最淡**的一档），
   而分区正文是 13px + `--nm-text-secondary`（更亮）—— 标题比正文还淡，
   加上 12px 是全页最常用字号（47 处），三级信息几乎同色同号。
   `text-transform: uppercase` 与 `letter-spacing:.4px` 对中文只是把标题拉散。 */
.detail-section__title {
  font-size: 13px;
  font-weight: 600;
  color: var(--nm-text-primary);
}
.detail-section__title--row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.detail-subfield {
  display: flex;
  align-items: baseline;
  gap: 8px;
}
.detail-subfield__label {
  font-size: 12px;
  color: var(--nm-text-secondary);
}
.detail-subfield__hint {
  font-size: 12px;
}
.skill-kw-add {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.skill-kw-add__input {
  width: 130px;
}
.skill-warn-icon {
  display: inline-flex;
  align-items: center;
  cursor: help;
  color: var(--panel-warn);
}
.skill-usage {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.skill-usage__row {
  display: flex;
  align-items: center;
  gap: 8px;
}
.skill-usage__team {
  font-size: 12px;
  min-width: 96px;
}
.skill-source {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.skill-source__row {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
}
.skill-source__row code {
  font-size: 12px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* 例外：模块的「定义文件 / 启动命令」是 60+ 字符的路径，`.module-def-path` 声明了
   `word-break: break-all` 并注释"长路径允许折行"—— 但 `white-space: nowrap` 存在时
   `word-break` **不产生任何折行**，两者打架的结果是路径永远被截成 `…`，
   而那时又没有 `:title`，用户既看不到也复制不了。这里让它独占一行并断词。 */
.skill-source__row code.module-def-path {
  /* 不写 `flex-basis: 100%`：`.skill-source__row` 没有 flex-wrap，basis 100% 只会把
     左侧的「定义文件」标签挤掉，而不是换行。正确做法是让它可收缩、并在自己的盒子里折词
     —— 行变高，但标签仍在第一行。 */
  flex: 1 1 auto;
  min-width: 0;
  white-space: normal;
  overflow-wrap: anywhere;
  word-break: break-all;
  text-overflow: clip;
}
.skill-source__actions {
  display: flex;
  gap: 8px;
  margin-top: 4px;
}
.skill-frontmatter {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 12px;
}
.skill-content-preview {
  max-height: 460px;
  overflow-y: auto;
  padding: 10px 12px;
  border-radius: var(--panel-radius-md);
  background: rgba(0, 0, 0, 0.18);
  font-size: 12px;
}
.skill-content-pre {
  max-height: 460px;
}

/* 详情头部 ⋯ 菜单 */
.skill-menu {
  position: relative;
  display: inline-flex;
}
.skill-menu__backdrop {
  position: fixed;
  inset: 0;
/* 层级走库 token（2026-11 收编）：原来写死 30/31，比 toast（500）低，
   于是「刚弹出的提示盖住刚打开的菜单」——与 styles.css 里
   `.nm-popover:has(.api-picker__panel)` 那段复盘是同一类事故的第二起。
   遮罩用 --nm-z-popover，面板高一层（同一 token 族内 +1）。 */
  z-index: var(--nm-z-popover, 300);
}
.skill-menu__panel {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  /* 面板压在自己的遮罩之上（同一 token 族 +1） */
  z-index: calc(var(--nm-z-popover, 300) + 1);
  display: flex;
  flex-direction: column;
  padding: 4px;
  border-radius: var(--panel-radius-lg);
  border: 1px solid var(--nm-border-color, rgba(255, 255, 255, 0.12));
  background: var(--nm-surface-raised, #2a2a2a);
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.4);
}
.skill-menu__item {
  border: none;
  background: transparent;
  color: var(--nm-text-primary);
  font-size: 13px;
  font-family: inherit;
  text-align: left;
  padding: 6px 10px;
  border-radius: var(--panel-radius-sm);
  cursor: pointer;
}
.skill-menu__item:hover {
  background: var(--panel-hover);
}
.skill-menu__item--danger {
  color: var(--panel-err);
}

/* 编辑表单吸底操作条（脏状态可见） */
.form-actions--sticky {
  position: sticky;
  bottom: calc(-1 * var(--pane-pad-y, 14px));
  align-items: center;
  justify-content: flex-end;
  padding: 8px 0;
  margin-top: 8px;
  border-top: 1px solid var(--nm-border-color, rgba(255, 255, 255, 0.06));
}
.form-actions__state {
  margin-right: auto;
  font-size: 12px;
  color: var(--nm-text-placeholder, #888);
}
.form-actions__state--dirty {
  color: var(--panel-warn);
}

/* 空列表（技能筛选无结果）：文案 + 清除按钮 */
.caps-list-empty {
  display: flex;
  flex-direction: column;
  gap: 8px;
  align-items: flex-start;
}
/**
 * 依赖树视图下方的三张清单（多提供者 / 缺失 / 宿主接缝）。
 *
 * 为什么不都画成节点：宿主接缝（`llm`、`echo-agent.host.*`）不是模块，画成
 * 节点会让"模块图的边"和"宿主提供"混为一谈；而缺失的键没有提供者，画边就是
 * 编造关系。两者都要出现，但出现方式是**事实清单**而不是连线。
 */
.module-deps-note {
  flex-shrink: 0;
  border-top: 1px solid var(--nm-border-color, rgba(255, 255, 255, 0.08));
  padding: 8px 4px 4px;
}
.module-deps-note--warn .module-deps-note__title {
  color: var(--panel-err);
}
.module-deps-note__title {
  color: var(--nm-text-secondary);
  font-size: 12px;
  margin-bottom: 6px;
}
.module-deps-note__line {
  display: flex;
  align-items: baseline;
  gap: 8px;
  font-size: 12px;
  line-height: 1.7;
  min-width: 0;
}
.module-deps-note__line code {
  font-family: var(--nm-font-mono, monospace);
  word-break: break-all;
}
.skill-param-actions {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}
.tool-param-desc {
  font-size: 12px;
  line-height: 1.4;
  white-space: normal;
}

/* 模块依赖树视图：占满列表区，顶部一行读图说明 */
.module-deps-view {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 8px;
  min-height: 0;
  height: 100%;
}
.module-deps-view__hint {
  font-size: 12px;
  color: var(--nm-text-secondary);
  line-height: 1.5;
  flex-shrink: 0;
}

/* 分组提示行：中性色（门控语义说明等） */
.caps-list-group__hint--neutral {
  color: var(--nm-text-placeholder, #888);
}

/* 列表头：点义说明（空心点 = 运行态未观测）——一屏一条，不逐行喊 */
.caps-list-note {
  margin: 2px 2px 8px;
  padding: 6px 8px;
  border-radius: var(--panel-radius-md);
  font-size: 12px;
  line-height: 1.45;
  color: var(--nm-text-placeholder, #888);
  background: color-mix(in srgb, var(--nm-text-primary) 4%, transparent);
}

/* 运行态未知但**不该**算失败：空心点；失败用红色实心点 */
.caps-skill-item__dot--err {
  border-color: var(--panel-err);
  background: var(--panel-err);
}

/* 模块详情：成员 chips（点击跳转到工具/技能分类并选中） */
.module-members {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  flex-wrap: wrap;
}
.module-members__label {
  font-size: 12px;
  min-width: 30px;
  padding-top: 3px;
}
.module-member-chip {
  border: 1px solid var(--nm-border-color, rgba(255, 255, 255, 0.1));
  background: color-mix(in srgb, var(--nm-surface-raised) 60%, transparent);
  color: var(--nm-text-primary);
  font-size: 12px;
  font-family: inherit;
  padding: 2px 8px;
  border-radius: var(--panel-radius-pill);
  cursor: pointer;
  transition: background 0.15s, border-color 0.15s;
}
.module-member-chip:hover {
  background: var(--panel-accent-soft);
  border-color: var(--panel-accent);
}

/* 模块详情：启停影响文案块 */
.module-impact {
  font-size: 12px;
  line-height: 1.55;
  color: var(--nm-text-secondary);
}
.module-impact--warn {
  color: var(--panel-warn);
}

/* 技术信息折叠头可点 */
.module-info__head {
  cursor: pointer;
  user-select: none;
}

.team-move {
  display: flex;
  gap: 8px;
  align-items: center;
}
.team-move__select {
  padding: 3px 8px;
  border-radius: var(--panel-radius-sm);
  border: 1px solid var(--nm-border-color, rgba(255, 255, 255, 0.12));
  background: var(--nm-surface-raised);
  color: var(--nm-text-primary);
  font-size: 12px;
}

/* ═══════════════════════════════════════════════════════════════════════
   竖屏移动端（2026-10，断点 768px，与库 useTouchDevice.isMobile 同源）
   · 一级菜单：168px 竖排 → 顶部横滑 tab 条
   · 工作台：列表+详情并排 → Master-Detail（类由 mobileWorkspaceClass 切换）
   · 详情头部返回按钮：.caps-mobile-back（仅详情态渲染）
   桌面样式即上方默认；本段只做窄屏收敛。参考 document/panel/panel-mobile.md。
   ═══════════════════════════════════════════════════════════════════════ */
@media (max-width: 767.98px), (pointer: coarse) and (max-height: 520px) {
  .caps {
    flex-direction: column;
    gap: 8px;
    padding: 8px;
  }

  /* ── 一级菜单：横滑 tab 条 ── */
  .caps-nav {
    width: auto;
    flex-direction: row;
    flex-wrap: nowrap;
    overflow-x: auto;
    overflow-y: hidden;
    gap: 4px;
    padding-bottom: 2px;
    -webkit-overflow-scrolling: touch;
    scrollbar-width: none;
  }
  .caps-nav::-webkit-scrollbar {
    display: none;
  }
  .caps-nav-item {
    flex: 0 0 auto;
    /* 2026-12 修：桌面竖排菜单的 `width: 100%` 在横排 tab 条里 = 每个分类
       占满整条（390 屏实测每项 374px，10 个分类要横滑十屏才看得完）。
       窄屏按内容宽排。 */
    width: auto;
    padding: 8px 12px;
    min-height: 44px;
  }
  /* 触摸端列表项抬到 44：它是主操作目标（点进去编辑）。
     chip 不跟——移动段末尾已按横向滚动条把它定在 32px（那里要省竖向空间）。 */
  .caps-list-item {
    min-height: 44px;
  }
  /* 「右边还有分类」提示（2026-11）：sticky 右贴边，不随内容滚走；左缘渐隐
     用 mask（不引入新色值，深浅主题都成立）；pointer-events: none 避免挡住
     最后一个 tab 的点击。与 ChatView 的 `.entry-row__more` 同一套配方。 */
  .caps-nav__more {
    position: sticky;
    right: 0;
    flex: 0 0 auto;
    align-self: stretch;
    display: flex;
    align-items: center;
    justify-content: flex-end;
    width: 32px;
    margin-left: -32px;
    font-size: 18px;
    line-height: 1;
    color: var(--nm-text-secondary);
    pointer-events: none;
    -webkit-mask-image: linear-gradient(to right, transparent, #000 45%);
    mask-image: linear-gradient(to right, transparent, #000 45%);
  }

  /* ── 工作区与工具条 ── */
  .caps-toolbar {
    flex-wrap: wrap;
    gap: 8px;
    padding: 10px 12px;
  }

  /* 筛选条（2026-10 修复）：桌面是 flex-wrap 的搜索框 + chips + 分组段选，
     窄屏上三者各自换行 —— 技能分类实测吃掉 **359px**（可视区 686px 的 52%），
     列表只剩 230px、几乎看不到行。窄屏改两行固定形态：搜索独占一行、
     chips 单行横向滚动、分组段选靠右；总高压到 ~86px。 */
  .caps-filters {
    flex-wrap: wrap;
    gap: 6px;
    padding: 6px 10px;
  }
  .caps-filters__search {
    width: 100%;
    flex: 1 1 100%;
  }
  .caps-filters__chips {
    flex-wrap: nowrap;
    overflow-x: auto;
    overflow-y: hidden;
    -webkit-overflow-scrolling: touch;
    scrollbar-width: none;
    padding-bottom: 1px;
  }
  .caps-filters__chips::-webkit-scrollbar {
    display: none;
  }
  .caps-chip {
    flex: 0 0 auto;
    min-height: 32px;
  }
  .caps-mobile-back {
    order: -1;
  }
  .caps-workspace {
    position: relative;
  }

  /* ── Master-Detail：列表态隐藏详情、详情态隐藏列表 ── */
  .caps-workspace--mobile-list .caps-detail-pane {
    display: none;
  }
  .caps-workspace--mobile-detail .caps-list {
    display: none;
  }
  /* 拖动分隔条在窄屏**两种态**都不该存在（2026-12 手机端体检）：
     列表态没有第二列可拖（拖了也没反应），而它的 `::after` 还外扩 4px，
     实测把 `.caps-body` 的 scrollWidth 从 359 撑到 363 —— 容器多出一条
     永远看不全的横向余量。此前只隐藏了详情态那一支。 */
  .caps-workspace--mobile-list .caps-resizer,
  .caps-workspace--mobile-detail .caps-resizer {
    display: none;
  }
  /* ── 详情态：列表侧的操作与筛选条收起（2026-11）─────────────────────
     现场（技能 → 点进某个条目，390×844 实测）：
       nav 64..110 / toolbar 118..235 / filters 235..346 / 详情 346..836
     进详情后屏幕上方 40% 还是**列表用的东西**：标题、Git 安装、新建技能、
     搜索框、状态 chips、分组维度——它们操作的全是被隐藏的列表，真正要看
     的详情被推到 y=346。

     为什么靠模板条件而不是 CSS：`.caps-toolbar` / `.caps-filters` 是
     `.caps-workspace` 的**兄弟**（都在 `.caps-body` 里），
     `.caps-workspace--mobile-detail .caps-filters` 这类后代选择器永远不匹配
     ——第一版就是这么写的，实测 filters 仍 111px 高。所以条件写在模板上
     （`!mobileDetailOpen`），这里只留工具栏自身的收窄。 */
  /* 详情态工具栏收窄：只收内边距，**不动字号**。
     原先靠 `font-size: 12px` 继承式收窄，顺手把 17px 的本页标题一起压到 12px
     —— 比正文（13px）还小，层级直接倒挂。 */
  .caps-workspace--mobile-detail ~ .caps-toolbar {
    padding: 6px 12px;
  }

  /* 移动端列表全宽（inline 宽度已不绑定）；去掉右分隔线 */
  .caps-list {
    width: auto;
    flex: 1;
    border-right: none;
    padding: 6px;
  }
  .caps-detail-pane {
    --pane-pad-y: 10px;
    --pane-pad-x: 12px;
  }

  /* 详情内表格/长内容：横向滚动兜底（外层 min-width:0 已保证可滚） */
  .caps-detail-pane :deep(.nm-table__wrapper) {
    overflow-x: auto;
  }
  /* 表单动作行与详情头：允许换行，防按钮溢出 */
  .detail-head,
  .form-actions {
    flex-wrap: wrap;
    row-gap: 6px;
  }

  /* Git 安装弹层：420px 最小宽在窄屏放不下，改自适应 */
  .git-modal {
    min-width: 0;
  }
}
/* 失效转移开关行（P3）：与上游列表同宽的设置行，不占视觉层级。
   配色一律走 --nm-* 语义令牌。原先引的是 `--surface-2` / `--text-1` /
   `--text-3` 三个**全库从未定义**的名字（tokens.css 415 个令牌里没有它们），
   于是 fallback 恒定生效：亮色主题恰好正常，暗色主题下这块变成浅灰底
   (#eceef3) + 深色字，而周围全是 --nm-* 暗色阶 —— 全页最扎眼的一处主题失效。 */
.caps-toggle-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--panel-space-12);
  padding: var(--panel-space-10) var(--panel-space-16);
  margin-bottom: var(--panel-space-12);
  border-radius: var(--panel-radius-lg);
  background: color-mix(in srgb, var(--nm-text-primary) 5%, transparent);
}
.caps-toggle-row__label {
  font-size: 13px;
  font-weight: 600;
  color: var(--nm-text-primary);
}
.caps-toggle-row__desc {
  margin-top: var(--panel-space-2);
  font-size: 12px;
  color: var(--nm-text-secondary);
}

/* ── 触控目标（pointer: coarse，与视口宽度解耦）────────────────────────
   「点击目标 44px」曾经只写在 `max-width: 767.98px` 段里 —— 挂错了维度：
   iPad 横屏（1024×768，coarse=true / narrow=false）拿到的是桌面尺寸。
   `.caps-nav-item` 的旧注释还写着"触摸端由文件末的 pointer: coarse 段抬到 44"，
   而那段并不存在。

   三个元素各有各的原因：
   · `.caps-nav-item` / `.caps-chip` 是 `<button>`，但自己的 `min-height: 36/28px`
     （特异性 0,2,0）压过 ui-frame 给 `:where(button)` 的 44px（0,1,0）；
   · `.caps-list-item` 是 `<div>`（"点进去编辑"的主操作目标），框架规则根本挂不上。
   命中区大小与"看得见的高度"是两件事：视觉高度仍由桌面档决定，这里只保证可点。 */
@media (pointer: coarse) {
  .caps-nav-item,
  .caps-list-item,
  .caps-chip {
    min-height: 44px;
  }
}

</style>

