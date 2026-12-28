<script setup lang="ts">
//! 聊天主视图：消息列表 + 固定底部输入区（flex 布局，输入区占位不遮挡消息）。
//! 分工（2026-09-30；2026-10-13 元组件层继续收敛）：机制层来自 ui-frame——
//! `useChatScroll`（headless 吸底滚动）+ `ChatComposer`（IME 组合保护）；
//! **行模型与组合由面板自组**：连续工作条目合并（WorkRunGroup：工具调用 +
//! 思考统一为小圆角矩形 chip 的通用排布）、子代理（同列 chip）、消息行
//! （MessageItem，气泡壳为面板 CSS 配方）。滚动区（原 `ChatTray` 组装件）
//! 与跳转钮亦自组（2026-10-13：库侧该组装件因"视觉+行为+按钮+语义四事
//! 打包"被解散，组合权归产品）。
//! 多模态：支持图片粘贴 / 文件选择，data URL 随消息发送给 Core。

import {
  computed,
  nextTick,
  onActivated,
  onBeforeUnmount,
  onDeactivated,
  onMounted,
  ref,
  watch,
  type Component,
} from 'vue';
import { lazy, preloadLazy } from '../lazy';
import NeumorphismButton from '@echolab-auto/ui-frame/components/NeumorphismButton';
import NeumorphismCard from '@echolab-auto/ui-frame/components/NeumorphismCard';
import NeumorphismDrawer from '@echolab-auto/ui-frame/components/NeumorphismDrawer';
import NeumorphismSpinner from '@echolab-auto/ui-frame/components/NeumorphismSpinner';
import { useTouchDevice } from '@echolab-auto/ui-frame/composables/useTouchDevice';
import { useChatScroll } from '@echolab-auto/ui-frame/composables/useChatScroll';
import { ChatComposer, type ChatMessage } from '@echolab-auto/ui-frame/chat';
import PanelIcon from './PanelIcon.vue';
import ChatTabs from './ChatTabs.vue';
import { chatTabs, ensureChatTabsLoaded, syncActiveTab, type ChatTab } from '../chat-tabs';

import { state } from '../store';
import { withBase } from '../base';
import type { IncomingFile, PendingFile } from '../protocol';
import { coreOfSession, effectiveSessionApi, profileMissing, sessionTeam } from '../session-api';
import { activeTeam, pushToast, sessionMessagesFor } from '../state';
import { sendCommand } from '../connection';
import { formatTime, toChatMessage, type ChatMessageWithImages } from '../chat-adapter';
import AgentSwitcher from './AgentSwitcher.vue';
import { sessionScopedKey, teamKey } from '../keys';
import {
  isInstanceModuleKind,
  moduleMounted,
  teamModuleEnabled,
  teamToolAvailable,
} from '../capabilities';
import {
  ownsInstanceUi,
  panelInlineTool,
  panelLinkAction,
  panelToolPresentation,
  type PanelInlineTool,
} from '../extensions/registry';
import MessageItem from './MessageItem.vue';
import { composerCornerSpan, composerOutline, toClipPath } from '../utils/squircle';
import WorkRunGroup, { type WorkRunItem } from './WorkRunGroup.vue';
import PanelSidebar from './PanelSidebar.vue';
import PanelExtensionEntries from './PanelExtensionEntries.vue';
import SessionOverlay, { type OverlayInset } from './SessionOverlay.vue';
import RailDragGhost from './RailDragGhost.vue';
import { railHasVisibleCards, railRegistered } from '../rail-cards';
import { mobileCardsDrawerOpen } from '../mobile-cards';
import { entryOverlay, type BuiltinOverlayId } from '../overlays';
import { requestSessions } from '../session-list';
import { railDragEngaged, railDragPending } from '../rail-drag';
import { isRailCollapsed, toggleRailCollapsed } from '../rail-collapse';
import { claimReasoningAnimation } from '../reasoning-anim';
import {
  rememberChatMessage,
  retainChatMessages,
  reuseChatMessage,
} from '../chat-message-cache';
// 弹层按需加载（2026-10 审计修复）：入口行弹层与配置/上下文覆盖层首次
// 打开时才加载对应 chunk（此前全部静态进首包——不打开也付加载成本）。
//
// 2026-10 补预热（**为什么不满足于"按需"**）：按需下载意味着点开那一刻才开始
// 拉 chunk，而覆盖层是 `v-if="open"` —— 下载期间是一片**空玻璃壳**（连标题栏
// 都在 chunk 里）。实测点开工作区：4G 258ms / 3G 871ms / 弱网(800ms RTT)
// 2104ms 的纯空白，观感与"卡死/按钮不见了"完全一致。
// 现在两条预热时机（见 `warmOverlayChunks`）：入口行首次交互（hover/focus/
// touch）立刻预热，以及首屏空闲时预热全部——按需加载的成本优势保留（不点就
// 不下载），但把等待挪到了用户真正需要之前。
const loaders = {
  agentConfig: () => import('./AgentConfigModal.vue'),
  context: () => import('./ContextView.vue'),
  instance: () => import('./InstancePanel.vue'),
  sessions: () => import('./SessionSwitcher.vue'),
} as const;

const AgentConfigModal = lazy(loaders.agentConfig, 'AgentConfigModal');
const ContextView = lazy(loaders.context, 'ContextView');
const InstancePanel = lazy(loaders.instance, 'InstancePanel');
const SessionSwitcher = lazy(loaders.sessions, 'SessionSwitcher');

/** 入口行按钮 → 对应的 chunk 键（按 `toggleOverlay` 的 id 一一对应）。 */
const WARM_BY_OVERLAY: Record<BuiltinOverlayId, keyof typeof loaders> = {
  config: 'agentConfig',
  context: 'context',
  sessions: 'sessions',
  instance: 'instance',
};

/**
 * 入口行上的「用户意图」事件 → 预热对应 chunk。
 *
 * 挂在容器上而不是每个按钮：入口行最多 8 个控件、还会随模块能力增减，逐个绑
 * 监听每加一个按钮都要改；容器上取一次 `closest` 即可，且 `pointerover` 会
 * 冒泡到容器（`pointerenter` 不冒泡，不能用）。
 *
 * 只处理**认识**的按钮（`data-overlay` 标记），其余（Agent 切换是锚定浮层、
 * 已在首包）忽略。
 */
function warmFromEvent(event: Event): void {
  const target = event.target as HTMLElement | null;
  const host = target?.closest('[data-overlay]') as HTMLElement | null;
  const id = host?.dataset.overlay as BuiltinOverlayId | undefined;
  if (!id) return;
  const scope = WARM_BY_OVERLAY[id];
  if (scope) warmOverlayChunks(scope);
}

/**
 * 预热覆盖面板 chunk。
 *
 * `scope`：
 * - `'all'`：首屏空闲时调一次（`requestIdleCallback`，退回 setTimeout）——
 *   页面加载完、浏览器不忙时把 6 个 chunk 拉下来，点开即开；
 * - `'workspace'` 等：入口行 hover/focus 该按钮时**只**预热它那一份（用户
 *   意图已经很明确，立刻给最高优先级）。
 *
 * 幂等且静默失败：见 `lazy.ts::preloadLazy`。
 */
function warmOverlayChunks(scope: keyof typeof loaders | 'all'): void {
  if (scope === 'all') {
    for (const loader of Object.values(loaders)) preloadLazy(loader);
    return;
  }
  preloadLazy(loaders[scope]);
}

/** 首屏空闲预热（只跑一次；页面隐藏时推迟到可见）。 */
let warmed = false;
let cancelIdleWarmup: (() => void) | undefined;
function scheduleIdleWarmup(): void {
  if (warmed || cancelIdleWarmup) return;
  const run = () => {
    cancelIdleWarmup = undefined;
    if (warmed || typeof document === 'undefined' || document.visibilityState === 'hidden') return;
    warmed = true;
    warmOverlayChunks('all');
  };
  if (typeof window.requestIdleCallback === 'function' && typeof window.cancelIdleCallback === 'function') {
    const handle = window.requestIdleCallback(run, { timeout: 3000 });
    cancelIdleWarmup = () => window.cancelIdleCallback(handle);
  } else {
    const handle = window.setTimeout(run, 1200);
    cancelIdleWarmup = () => window.clearTimeout(handle);
  }
}

const props = defineProps<{
  sessionId: string;
  activeTeamId?: string | null;
}>();

/**
 * 「压缩前的历史」展开层数（2026-11）。
 *
 * 压缩把事件日志的前缀换成一条摘要、原件写进 `archives/`——那段内容在
 * 时间线与投影里永久消失。现在 **Core 负责把它接回同一条消息流**：面板只是
 * 在「上下文已压缩」那一行上给一个「展开」按钮，请求带上 `expand_depth`，
 * Core 解析归档、把前缀派生后拼在分隔行之前返回。
 *
 * 为什么由 Core 拼：边界规则是**事件级**的（`CompactionEvent.replaced_count`
 * 按会话数事件，一次工具调用 + 结果 = 2 事件 = 1 行）。前端拿消息数去切会
 * 切歪，还要自己处理多层递归与去重——那是投影知识，只该存在一处。
 *
 * 默认折叠（`0`）：一份归档 18–23 MB、解析 1–3 s，压缩链实测可达 6 层
 * （`echo-agent/v` 2026-11 合计约 125 MB），不能一进会话就全解析。
 */
const MAX_ARCHIVE_DEPTH = 8;
const archiveDepth = ref(0);

/** 展开层数的持久化键：**按会话**记（换个会话不该沿用别人的展开状态）。 */
function archiveDepthStorageKey(sessionId: string, teamId: string | null): string {
  return `echo-panel:archive-depth:${teamId ?? ''}:${sessionId}`;
}

function storedArchiveDepth(sessionId: string, teamId: string | null): number {
  try {
    const raw = window.localStorage.getItem(archiveDepthStorageKey(sessionId, teamId));
    const depth = raw ? Number.parseInt(raw, 10) : 0;
    return Number.isFinite(depth) && depth > 0 ? Math.min(depth, MAX_ARCHIVE_DEPTH) : 0;
  } catch {
    // 隐私模式 / 存储禁用：宁可不记忆，也不要抛（展开仍然可用）。
    return 0;
  }
}

function persistArchiveDepth(sessionId: string, teamId: string | null, depth: number): void {
  try {
    const key = archiveDepthStorageKey(sessionId, teamId);
    if (depth > 0) window.localStorage.setItem(key, String(depth));
    else window.localStorage.removeItem(key);
  } catch {
    /* 同上：记忆失败不影响展开 */
  }
}

/** 当前会话的显示历史（含展开状态）。 */
const historyState = computed(
  () =>
    state.sessionHistory[sessionScopedKey(state.activeRegion, props.activeTeamId ?? null, props.sessionId)] ??
    null,
);

/**
 * 压缩边界行在列表里的下标（`-1` = 没有）。
 *
 * 展开多层后会有多条边界行（每层一条，越靠上越早）。定位用哪个由
 * [`focusArchiveBoundary`] 决定：首次展开盯**最后**一条（用户点的那条，新内容
 * 就在它上面）；继续展开盯**最前**一条（新内容加在最早那条边界之上）。
 */
function archiveBoundaryIndexes(): number[] {
  const list = sourceMessages.value;
  const out: number[] = [];
  for (let index = 0; index < list.length; index += 1) {
    if (list[index]!.archive) out.push(index);
  }
  return out;
}

/**
 * 展开 / 收起压缩前的历史。
 *
 * 展开 = 层数 +1（Core 一次只解析新增的那一层；浅层命中它的进程内缓存）。
 * 收起 = 归零，回到「只有实时日志 + 分隔行」的默认视图。
 */
/**
 * 「等这批展开数据到了就把视线落到边界上」的一次性标记。
 *
 * 为什么要标记而不是监听消息数：展开后消息数会随**每条新消息**继续变化，
 * 若无条件聚焦，用户正在看当前对话时视图会被反复拽回压缩边界。只有"用户
 * 刚点了展开 / 刚切到已展开的会话"这一次才该移动视线。
 */
const pendingArchiveFocus = ref<null | 'first' | 'last'>(null);

/**
 * 正文里的一条链接被点了。
 *
 * 壳不知道这些链接的含义（那是模块的业务词汇），所以只问扩展一句"你要接吗"，
 * 谁认领谁处理。
 *
 * 都不认领时留一条**兜底**：媒体库文件（`/media/<id>`）直接下载。
 * 没有这条兜底，点击等于什么都没发生——`MarkdownRenderer` 把所有 `/` 开头的
 * 链接都当"文档内链接"拦下了（`preventDefault` + 交给宿主），浏览器自己的
 * 导航已经回不去。`share_file` 给的下载链接正好落在这个缝里：既不是模块要
 * 认领的业务链接，又必须能点。判据只认 `/media/`，别的未知站内链接保持原样
 * （吞掉是既有行为，不在这里扩张语义）。
 *
 * 身份上下文从这里给：`MessageItem` 只负责"哪条链接"，它不持有 team/core。
 */
function handleDocLink(href: string): void {
  const claimed = panelLinkAction(href, {
    teamId: props.activeTeamId ?? null,
    sessionId: props.sessionId,
    core: state.activeRegion ?? null,
  });
  if (!claimed && href.startsWith('/media/')) downloadMedia(href);
}

/**
 * 下载一条媒体库链接（`share_file` 的产物）。
 *
 * 走一个临时 `<a download>` 而不是 `location.assign`：后者会把当前 SPA 导航
 * 走（下载被浏览器拦下时尤其明显——页面直接跳走、WebSocket 断、会话状态丢）。
 * 目标地址带上与 `<img>` 相同的 `?core=` 提示，面板后端才知道该去哪个上游取。
 *
 * 文件名**两头都要给**：
 * - `download` 属性由浏览器直接采用，不依赖服务端——面板后端可能是旧版本
 *   （`echo-web-server` 是 Core 的 git 依赖，服务端改动要等 Core 重新编译），
 *   那时没有 `Content-Disposition`，不给名字就会存成内容哈希；
 * - 服务端的 `Content-Disposition` 才是权威（`download` 对跨源响应会被忽略），
 *   两者一致时不冲突。
 */
function downloadMedia(href: string): void {
  const anchor = document.createElement('a');
  anchor.href = mediaSrc(href);
  anchor.download = fileNameOfMediaLink(href);
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}

/** 从 `/media/<id>?name=<编码原名>` 取下载名；没有 `?name=` 时回 id。 */
function fileNameOfMediaLink(href: string): string {
  const query = href.split('?')[1] ?? '';
  const raw = query
    .split('&')
    .map((pair) => pair.split('='))
    .find(([key]) => key === 'name')?.[1];
  const fallback = href.replace('/media/', '').split('?')[0] ?? 'download';
  if (!raw) return fallback;
  try {
    return decodeURIComponent(raw);
  } catch {
    return fallback;
  }
}

function expandArchive(): void {
  const next = Math.min(archiveDepth.value + 1, MAX_ARCHIVE_DEPTH);
  // 第一次展开盯「用户刚点的那条边界」（新内容在它上面）；之后再展开盯
  // 「最上面那条」（这一层的新内容加在它之上）。
  pendingArchiveFocus.value = archiveDepth.value === 0 ? 'last' : 'first';
  archiveDepth.value = next;
  persistArchiveDepth(props.sessionId, props.activeTeamId ?? null, next);
}

function collapseArchive(): void {
  archiveDepth.value = 0;
  persistArchiveDepth(props.sessionId, props.activeTeamId ?? null, 0);
  pendingArchiveFocus.value = null;
}

/**
 * 展开后把视线落到压缩边界上（否则用户点完"什么都没变"——新展开的一千多
 * 条在渲染窗口之外）。
 *
 * 两道处理：
 * 1. 渲染窗口扩到「边界 + 一屏」（`renderWindow` 是尾部计数），否则边界
 *    根本不在 DOM 里，`scrollIntoView` 找不到目标；
 * 2. 滚到那一行居中——上面就是刚展开的历史，往下就是当前上下文。
 */
async function focusArchiveBoundary(prefer: 'first' | 'last'): Promise<void> {
  const indexes = archiveBoundaryIndexes();
  if (!indexes.length) return;
  const index = prefer === 'first' ? indexes[0]! : indexes[indexes.length - 1]!;
  const total = sourceMessages.value.length;
  const needed = total - index + WINDOW_STEP;
  if (renderWindow.value < needed) renderWindow.value = needed;
  await nextTick();
  const target = listRef.value?.querySelector('[data-archive-boundary]');
  if (target instanceof HTMLElement) target.scrollIntoView({ block: 'center' });
}

const emit = defineEmits<{
  send: [content: string, images: string[], files: PendingFile[]];
  cancel: [];
  selectTeam: [id: string | null, core: string | null];
  selectSession: [id: string, core?: string | null];
  /** 标签切换：目标是三元组，App 需同时钉住 core / team（见 chat-tabs.ts）。 */
  selectTab: [sessionId: string, teamId: string | null, core: string | null];
  openShellDetail: [sessionId: string, core: string | null];
}>();

// ── 会话标签条（2026-11）─────────────────────────────────────────────
//
// 标签组是 per-window 的模块状态（`chat-tabs.ts`），这里只做两件事：
// 1) **任何**到达某会话的路径都登记一个标签（会话切换器 / 工作区激活 /
//    刷新恢复），用户不必先"新建标签"；
// 2) 把点选/关闭的结果交回 App（只有它能同时改 activeSessionId、team、core）。
ensureChatTabsLoaded();
watch(
  () => [state.activeRegion ?? null, props.activeTeamId ?? null, props.sessionId] as const,
  ([core, teamId, sessionId]) => syncActiveTab(core, teamId, sessionId),
  { immediate: true },
);

/** 标签条占位高度（px）；0 = 没有标签（不占位，也不改侧栏上界）。 */
const CHAT_TABS_HEIGHT = 34;
const tabsHeight = computed(() => (chatTabs.value.length ? CHAT_TABS_HEIGHT : 0));
const tabsTop = computed(() => `${tabsHeight.value}px`);

function onTabSelect(tab: ChatTab): void {
  emit('selectTab', tab.sessionId, tab.teamId, tab.core);
}

const input = ref('');
/** 待发送图片（data URL 形式） */
const attachments = ref<string[]>([]);

/**
 * 待发送文件（非图片）。
 *
 * 与 `attachments` 分开的理由是**下游完全不同**：图片进 `images` 作为多模态
 * 载荷发给模型（Core 落盘为 `/media/<id>`），文件进 `files` 只落盘成绝对路径，
 * 由 agent 用 `read_file` 去读。混在一个数组里，Core 只能靠嗅探猜类型。
 *
 * `data` 是 base64（不含 `data:` 前缀）：浏览器 FileReader 给的是 data URI，
 * 这里剥掉前缀——协议层两种都接受，但省下的 20 字节/文件是白省的。
 */
interface PendingAttachmentFile {
  name: string;
  size: number;
  data: string;
}
const pendingFiles = ref<PendingAttachmentFile[]>([]);

/**
 * 单文件上限：20 MB。
 *
 * 与 Core 的 `attachment_store::MAX_ATTACHMENT_BYTES` 同值——前端先拦是为了
 * 给出**立刻的**反馈（读 20 MB → base64 → 等 ws 往返才被拒，用户会以为卡死），
 * 而 Core 侧仍要独立校验：前端校验不是安全边界。
 */
const MAX_PENDING_FILE_BYTES = 20 * 1024 * 1024;

/** 拖拽悬停状态（只在输入区高亮，不接管全局 drop）。 */
const fileDragActive = ref(false);
/** 拖拽深度计数：dragenter/dragleave 在子元素间移动时会成对触发，直接
 * 用布尔量会在光标划过子元素时闪断。 */
let fileDragDepth = 0;

// ── 输入条毛玻璃性能策略（2026-09-18 起；2026-11 收窄触发条件）──
//
// 跨行拖选文字时，输入条的大面积 `backdrop-filter` 每帧都要重新栅格化身后
// 的内容，是拖选卡顿的根治点。策略：**真有选区**时临时关 blur（纯色底撑住
// 视觉），选区结束后恢复。
//
// ## 为什么不是"聚焦就关"（2026-11 修复「点输入框会闪」）
//
// 原实现挂在 `focusin` 上：聚焦即 `--busy`，CSS 把 `backdrop-filter` 设为
// `none` 并把 `--nm-glass-bg` 换成不透明实色。而**聚焦本身不产生大面积
// 重绘**（只有光标闪烁）——这个降级在聚焦路径上毫无收益，代价却是每次点击
// 输入框都跳两下：
//
//   玻璃卡片的 `transition` 含 `background-color 0.5s`，但**不含**
//   `backdrop-filter`。于是点下去的一瞬间模糊消失、底色还要用半秒慢慢变实，
//   中间那半秒是「没模糊但还半透明」的浑浊态；失焦 120ms 后又反向来一次。
//
// 现在只保留真正需要的触发点：
// - `selectionchange` + 选区非空（拖选消息区文字）；
// - 输入框内的选区（`textarea`/`input` 有自己的选区模型，`window.getSelection()`
//   对它返回 collapsed）——由 `composerHasSelection` 读 selectionStart/End 判。
//
// 聚焦 / 失焦不再动 blur。失焦仍保留一个恢复兜底（选区随失焦一起消失时，
// 不一定还有 selectionchange）。
const composerBusy = ref(false);
let blurRestoreTimer: number | undefined;

function suspendComposerBlur() {
  if (blurRestoreTimer !== undefined) {
    window.clearTimeout(blurRestoreTimer);
    blurRestoreTimer = undefined;
  }
  composerBusy.value = true;
}

/**
 * 输入条内（textarea / input）是否真有选区。
 *
 * 为什么要单独判：`window.getSelection()` 对 `textarea` 返回的是 collapsed
 * （其内容由元素自己的 selectionStart/End 管理），所以只靠它永远看不到
 * 用户**在输入框里**拖选文字——那恰恰是最需要降级的场景。
 *
 * 限定"焦点在输入条内"：页面其它 textarea（比如设置页）的选区不该影响
 * 输入条材质。
 */
function composerHasSelection(): boolean {
  const root = composerFloatRef.value;
  const el = document.activeElement;
  if (!root || !el || !root.contains(el)) return false;
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
    const start = el.selectionStart;
    const end = el.selectionEnd;
    return start !== null && end !== null && start !== end;
  }
  return false;
}

/** 当前是否有任何"值得降级"的选区（消息区拖选 或 输入框内拖选）。 */
function hasActiveSelection(): boolean {
  const selection = window.getSelection();
  if (selection && !selection.isCollapsed) return true;
  return composerHasSelection();
}

function restoreComposerBlurSoon() {
  // 拖选结束时 selection 可能先清空再重设：延迟一拍确认无选区再恢复。
  if (blurRestoreTimer !== undefined) window.clearTimeout(blurRestoreTimer);
  blurRestoreTimer = window.setTimeout(() => {
    blurRestoreTimer = undefined;
    if (!hasActiveSelection()) composerBusy.value = false;
  }, 120);
}

/**
 * 输入条内的选区变化（`select` 事件，textarea/input 专用，会冒泡）。
 *
 * 与 `selectionchange` 互为兜底：Safari 对 textarea 的 selectionchange
 * 派发时机不稳定，`select` 在各浏览器都可靠。
 */
function onComposerSelect() {
  if (composerHasSelection()) suspendComposerBlur();
}

function onComposerBlur() {
  // 失焦时选区随之消失，但浏览器不保证再派发一次 selectionchange → 这里兜底。
  if (composerBusy.value) restoreComposerBlurSoon();
}

const fileInput = ref<HTMLInputElement | null>(null);

const connected = computed(() => state.connected);
// ── 入口行覆盖面板：单一状态（2026-10 统一） ──
//
// 用户要求：「入口行除 Agent 切换以外的弹层统一成一种样式（大小 = 会话消息
// 区），并且唤起一个就关掉另一个」。互斥不靠「打开前逐个关」——那样每加一个
// 弹层就要改 N 处；这里只留**一个** id，任何时刻最多一个为真，互斥是结构性的。
//
// 状态本体住在 `overlays.ts`（2026-10 提出去）：顶栏的压缩进度指示器也要能
// 打开「上下文」面板，而它与本组件是兄弟——写不了这里的内部 ref。

/**
 * 覆盖面板**打开前**要立刻发出的数据请求（与 chunk 下载并行）。
 *
 * 背景：面板的数据请求原本都在 `onMounted` 里发 —— 那是 chunk 下载**之后**。
 * 两个网络往返互不依赖却串行，弱网（800ms RTT / 200kbps）下点开工作区要
 * 5552ms 才看到卡片里的按钮（其中 chunk 只占 1102ms）。
 *
 * 目前只有工作区需要（其余面板的数据要么随 `RequestState` 快照已到，要么在
 * 面板里按实例/会话按需拉）。要加新的一项时：这里加一行 + 面板侧的补拉也走
 * 同一个 `ensure*` 函数（它自带"已有数据/已在飞就不发"的去重）。
 */
/**
 * 打开/关闭内置的「会话」面板，并在**打开时**向会话模块的面板服务要一次基线。
 *
 * 为什么要单独一个函数（而不是给 `toggleOverlay` 加 id 特判）：会话列表是
 * **壳内置**的能力，不是扩展提供的——`prefetch` 那条通道只服务扩展（壳不该
 * 认识扩展的业务）。这里反过来：壳自己的面板，壳自己取数。
 *
 * 取数是"基线"，广播仍负责增量（见 `session-list.ts` 的分工表）。失败不阻塞
 * 打开——面板照旧能从广播累积出的 `state.sessions` 渲染。
 */
function toggleSessions() {
  if (entryOverlay.value !== 'sessions') void requestSessions(null);
  toggleOverlay('sessions');
}

/** 标签条 `+` 打开会话面板：此前直接 `toggleOverlay('sessions')` 绕过了上面
 *  的基线拉取（面板内容可能是很久以前的），改为同一入口。 */
function openSessionsOverlay() {
  if (entryOverlay.value === 'sessions') return;
  void requestSessions(null);
  toggleOverlay('sessions');
}

/** 打开某个覆盖面板（自动关闭其它的），或再次点击同一按钮时关闭。
 *
 * 各面板的数据补拉由**提供它的扩展**自己决定（`prefetch`）；壳不做任何
 * 按面板 id 的特判——壳不该知道某个面板是干什么的。 */
function toggleOverlay(id: string) {
  entryOverlay.value = entryOverlay.value === id ? null : id;
}

/** 无条件关闭（点面板外 / Esc / 选择后）。 */
function closeOverlay() {
  entryOverlay.value = null;
}

// 入口按钮固定与输入框间距 12px：观察输入框高度变化（auto-resize），
// bottom = composerHeight + 12(margin) + 12(gap)。
const composerFloatRef = ref<HTMLElement | null>(null);
const entryBottom = ref('170px');
let ctxObserver: ResizeObserver | null = null;
/** 观察 `.chat-view` 自身高度：容器一变矮（--app-h 被改写 / 浏览器压缩布局
 *  视口），键盘抬升量必须重算，否则旧的 inset 会叠加在矮容器里把输入区顶飞。 */
let rootObserver: ResizeObserver | null = null;

/**
 * 输入区轮廓（clip-path）—— 移动端贴合设备屏幕角用。
 *
 * 为什么不用 border-radius：它只能画圆弧，而 iPhone 屏角是超椭圆；圆弧贴
 * 超椭圆无论取什么半径都会在 45° 附近错位（实测最优仍有 2.3px 波动）。
 * 这里直接算真实轮廓的折线交给 `clip-path: path()`（Safari 支持）。
 *
 * 两条 CSS 变量：
 * - `--composer-clip`：外轮廓（卡片裁剪）
 * - `--composer-corner-r`：贴角区半径，供内层控件算同心圆角
 *
 * 桌面 / 直角屏（`--composer-inset` 未定义或屏角为 0）不启用，退回
 * border-radius 口径 —— clip-path 变量留 `none`。
 */
const composerClip = ref('none');
const composerCornerR = ref('');

/**
 * 静止态（单行、无附件）的卡片半径 = 卡片静止高 / 2 —— 上下角尺寸的上限。
 *
 * 为什么需要它：四个角等大要求「上角 + 下角 = 卡片高」，而卡片静止高只有
 * 93px（输入行 65.6 + 状态行 17 + 间隙），一半是 46.5px；贴角跨度 R−d 在
 * iPhone 上是 41~56px，超了就得让两角各吃一半。
 *
 * 为什么不能用「当前高 / 2」：多行输入会把卡片从 93 撑到 170，那样每打一行
 * 两角就长大一次，用户读作抖动。这里把「输入框长出来的高度」从当前高里刨掉，
 * 得到**与内容无关**的静止高：
 *   `restH = 卡片高 − (输入框当前高 − 单行内框高)`
 * 其中「单行内框高」的锚点不能用 `--chat-control-h`（calc 表达式，computed
 * 不求值），改用发送/附件按钮 —— 它们被钉在 `--chat-control-h` 且**不随多行
 * 变高**。任何一步测不到就返回 undefined（调用方退回「按当前半高封顶」）。
 */
function restHalfHeight(): number | undefined {
  const el = composerFloatRef.value;
  const card = el?.querySelector<HTMLElement>('.chat-composer-float__card');
  const field = el?.querySelector<HTMLElement>('.nm-textarea');
  const anchor = el?.querySelector<HTMLElement>('.chat-view__send, .chat-view__attach-btn');
  if (!card || !field || !anchor) return undefined;
  const cardH = card.getBoundingClientRect().height;
  const grew = field.getBoundingClientRect().height - anchor.getBoundingClientRect().height;
  const restH = cardH - Math.max(0, grew);
  // 小于 8px 说明模型对不上（字号被系统放大等），交给默认行为
  return restH > 8 ? restH / 2 : undefined;
}

/** 上一次测到的输入行高度（= --chat-control-h 的 used value）。 */
let lastControlH = 0;

function updateComposerClip() {
  const el = composerFloatRef.value;
  if (!el) return;
  // 输入行高度变了（跨屏角档位：`--chat-control-h` 吃 `--panel-display-radius`），
  // 但库的 auto-resize 高度是**内联 px**，只在自己收到 input 时重算 —— 变矮时
  // 它会卡在旧值上（实测 402 → 393 跨档：按钮 58 → 45.6，文本域仍是 58，
  // 卡片因此停在 105 而不会收到 93）。补一次 input 让库按新 min-height 重算。
  const anchor = el.querySelector<HTMLElement>('.chat-view__send, .chat-view__attach-btn');
  const controlH = anchor?.getBoundingClientRect().height ?? 0;
  if (lastControlH && controlH && Math.abs(controlH - lastControlH) > 0.5) {
    const field = el.querySelector<HTMLTextAreaElement>('.nm-textarea__field');
    if (field?.style.height) field.dispatchEvent(new Event('input', { bubbles: true }));
  }
  if (controlH) lastControlH = controlH;

  const rect = el.getBoundingClientRect();
  const style = getComputedStyle(el);
  const screenRadius = Number.parseFloat(style.getPropertyValue('--panel-display-radius')) || 0;
  // 留白取**实测位置**，不解析 CSS 变量值：变量现在是 clamp()/calc() 表达式
  // （2026-10 起随屏角联动），自定义属性的 computed value 并不求值，
  // parseFloat('clamp(14px, …)') = NaN —— 之前会静默清零、整块 clip 失效。
  // rect.left 就是「输入区左边缘到屏幕左边」的真实距离，与 rect.width 同源；
  // 它含 env(safe-area-inset-left)（横屏刘海时 > 变量值），此时按真实位置
  // 画轮廓才是对的。变量是否**存在**仍作为「是否启用贴合模式」的开关。
  // 键盘态**保持同一套轮廓**（2026-11 用户反馈「形状和原来不一样」）。
  // 见下方说明；这里先不做任何特判。
  //
  // 这里曾有一句「键盘态退回常规圆角（clip-path → none）」，理由是「下角
  // 那对 43px 大圆角失去了贴合对象」。实测证明那是错的：clip-path 是卡片
  // **自身的形状**，它不会露出缺口，只是下角圆角较大而已 —— 与无键盘时
  // 完全相同。摘掉它反而把轮廓从「贴屏角的超椭圆」降级成「24px 常规圆角」，
  // 用户一眼就看出输入框换了模样。
  //
  // 键盘态下左右留白（3vw）、屏角半径（--panel-display-radius）都没变，
  // 所以算出来的轮廓与无键盘时逐点相同 —— 形状严格一致，只有位置变。
  const insetDeclared = style.getPropertyValue('--composer-inset').trim();
  const inset = insetDeclared ? rect.left : 0;
  if (rect.width < 2 || rect.height < 2 || inset <= 0) {
    composerClip.value = 'none';
    composerCornerR.value = '';
    return;
  }
  const geometry = {
    width: rect.width,
    height: rect.height,
    inset,
    screenRadius,
    // 超椭圆指数 2.5：2026-10 用 Apple 官方 bezel PNG 直接量屏幕角得到
    // n = 2.42~2.54（16/17 两代 8 个机型，拟合残差 ≤0.4px），不再是
    // 「45° 落在 0.26~0.29R、对应 n≈2.3~3.0」的区间推测。取 2.5 时
    // 45° 处内缩 = (1−2^(−1/2.5))R = 0.242R；模型若真落在 2.42~2.54，
    // 间隙波动 < 0.5px（n 偏 0.1 约换 0.4px 的角部误差）。
    exponent: 2.5,
    steps: 24,
    // 上下角尺寸锁在「静止态半高」：不锁的话多行输入把卡片从 93 撑到 170 时
    // 两角会跟着长大（旧口径实测上角 9.75 → 34.75 → 58.25），每打一行形状就
    // 变一次 —— 不是用户的操作对象，读起来像抖动。锁住后长出来的高度变成
    // 竖直直边（本来就是更想要的形状）。
    cornerMax: restHalfHeight(),
  } as const;
  composerClip.value = toClipPath(composerOutline(geometry));
  // 内层圆角：真实生效的贴角跨度扣掉 padding+border，与外轮廓同心。
  // 不能再用 `screenRadius − inset` —— 四角等大之后跨度被静止半高封顶，
  // 那个值比实际跨度大一圈，内层控件会显得"比外框还圆"。
  composerCornerR.value = `${Math.max(0, composerCornerSpan(geometry))}px`;
}

const composerStyle = computed(() => ({
  '--composer-clip': composerClip.value,
  ...(composerCornerR.value ? { '--composer-corner-r': composerCornerR.value } : {}),
}));

/**
 * 软键盘适配（移动端，2026-10）：iOS/Android 弹键盘时不改变 layout viewport，
 * 页面 overflow:hidden 的 SPA 里 fixed/absolute 输入区会被键盘盖住。
 * 监听 `visualViewport` 求「可视视口被压缩的高度」，注入输入区/入口行的
 * bottom（桌面恒 0，无影响）。阈值 80px：滤掉地址栏伸缩等 UI 抖动。
 */
const keyboardInset = ref(0);
const keyboardInsetPx = computed(() => `${keyboardInset.value}px`);
/**
 * 「键盘占用着屏幕底部吗」——与 `keyboardInset` **分开**的两件事。
 *
 * keyboardInset 是「我们要主动抬多少」，它会被容器已压缩的情况压成 0；
 * keyboardVisible 是「屏幕下角还在不在」的事实判断。底部留白归零与
 * 贴角轮廓退回常规圆角都该看后者 —— 否则一旦容器被浏览器压矮
 * （inset 归 0），卡片又会退回「等间隙 + 贴屏幕圆角」，于是
 * 键盘上沿之上重新出现那条 3vw 的灰带、两侧还各多一个三角缺口。
 */
const keyboardVisible = ref(false);
/** 闭环校正的轮次计数（见 syncComposerToViewport）。声明在此处是为了让
 *  `updateKeyboardInset` 引用它时不存在 TDZ 区的可读性歧义。 */
/** 连续「测出来不齐」的拍数（键盘态 100ms/拍）。第 12 拍触发自动上报。 */
let misalignedTicks = 0;
/** 自动上报每次会话只发一条，避免刷屏。 */
let anomalyReported = false;
/** visualViewport 事件计数（诊断用：区分「算错」与「没被通知」）。 */
const vvEvents = { resize: 0, scroll: 0 };
let visualViewport: VisualViewport | null = null;
/**
 * 无键盘基准，**按屏幕方向分别记录「见过的最大内部高度」**。
 *
 * 为什么不只存一个数（第一版写法，实测被自己的 resize 监听打回）：
 * 键盘弹出本身就会触发 `window.resize`，若在那时无条件把基准改成新的
 * `innerHeight`（376），缩小量立刻变成 0，键盘再次检测不到 —— 自我覆盖。
 *
 * 为什么按方向分组：横竖屏切换会大幅改变 innerHeight（714 ↔ 390），
 * 单一基准必然把「旋转」误判成「键盘弹出」。
 *
 * 判据「见过就取最大」同时解决两件事：
 *   · 键盘只会让 innerHeight 变小 → 基准不动；
 *   · 浏览器工具条收展带来小幅波动（几十 px）→ 由 80px 阈值吸收。
 *
 * 方向用 `screen.orientation.angle`（0/180 竖屏、90/270 横屏）而不是
 * 比较 innerWidth/innerHeight —— 键盘会把高度压到比宽度还小，
 * 那时 `w > h` 会把竖屏误判成横屏。
 */
const baseByOrientation: Record<string, number> = {};
function orientationKey(): string {
  const raw = screen.orientation?.angle ?? (window as unknown as { orientation?: number }).orientation ?? 0;
  const angle = ((raw % 360) + 360) % 360;
  return angle === 90 || angle === 270 ? 'landscape' : 'portrait';
}
/** 取当前方向的基准（首次见到即记录；变大才更新）。 */
function viewportBaseline(): number {
  const key = orientationKey();
  const h = window.innerHeight;
  const known = baseByOrientation[key];
  if (!known || h > known) baseByOrientation[key] = h;
  return baseByOrientation[key];
}
function countVvEvent(e: Event): void {
  if (e.type === 'resize') vvEvents.resize += 1;
  else vvEvents.scroll += 1;
}

function updateKeyboardInset() {
  if (!visualViewport) return;

  // 「可视视口被压掉多少」——布局视口坐标。这是**抬升的原始需求**。
  const hidden = Math.round(
    window.innerHeight - visualViewport.height - visualViewport.offsetTop,
  );

  // 但「需要抬多少」还取决于**容器自己有没有已经被压矮**。
  //
  // 两种浏览器行为：
  //   A. resizes-visual（iOS Safari / Android Chrome 默认）：布局视口
  //      innerHeight **不变**，键盘只压视觉视口 → 必须自己抬 hidden。
  //   B. resizes-content（部分 WebView / 非默认配置）：布局视口本身被压矮，
  //      `--app-h` 跟着变小、`#app` 真的矮了 → 此时 hidden 也≈0，不该再抬。
  //
  // A、B 用同一个公式 hidden 就能各自得到正确值 —— **前提是 `--app-h`
  // 与 innerHeight 始终同步**。而它们会不同步：index.html 的 setAppHeight
  // 挂在裸 `window.resize` 上，键盘弹出瞬间 innerHeight 可能先变小一次，
  // 把它写成 508 后就不再复原（没有后续 resize 事件）。此时
  //   容器只有 508 高，hidden 仍按 innerHeight=844 算出 336，
  //   两者相加把卡片顶到距屏幕顶 81px 的位置 —— 用户报的
  //   「整个输入区都在屏幕最上方」。
  //
  // 所以先问一句：**容器已经比布局视口矮一截了吗？**
  //   是 → 键盘已经被布局吃掉，不要再抬（这一条也让 --app-h 写坏时自愈）；
  //   否 → 按 hidden 抬，并用容器高封顶，保证任何情况下卡片都不会越过顶部。
  // 键盘在不在：**与页面加载时的基准比**，不能与当前 innerHeight 比。
  //
  // 真机数据（iPhone / iOS 18.7 / Safari 26.6.2，实测三帧）：
  //   ① 无键盘  innerHeight=714  vv.height=714  vv.offsetTop=0    scrollY=0
  //   ② 键盘弹  innerHeight=376  vv.height=376  vv.offsetTop=338  scrollY=338
  //   ③ 收起后  innerHeight=714  vv.height=714  vv.offsetTop=0    scrollY=0
  //
  // 关键：② 里 innerHeight **和** vv.height 一起变成 376 —— iOS Safari 在
  // 键盘弹出时压缩的是**布局视口本身**（等同 resizes-content）。所以
  // `vv.height < innerHeight − 80` 恒为假（376 < 296 不成立），键盘永远
  // 检测不到：`--keyboard` 类从没挂上、`--composer-bottom-px` 从没写入，
  // 卡片停在 3vw 留白处，而容器已被滚到 top=−282 —— 于是卡片 bottom=26，
  // 整个输入区吊在屏幕最上方。这正是用户报的现象。
  //
  // 改法：拿无键盘基准（viewportBaseline，按屏幕方向记录的「见过的最大值」）
  // 比，两个口径任一大幅缩小即判定键盘在。三帧分别得到
  // 714−714=0 / 714−376=338 / 714−714=0，完美区分。
  const base = viewportBaseline();
  const shrunkByInner = base - window.innerHeight;
  const shrunkByVisual = base - visualViewport.height;
  const keyboardOn = shrunkByInner > 80 || shrunkByVisual > 80;
  const visibleChanged = keyboardVisible.value !== keyboardOn;
  keyboardVisible.value = keyboardOn;

  const root = viewRootRef.value;
  const containerH = root?.getBoundingClientRect().height ?? window.innerHeight;
  const containerShrunk = containerH < window.innerHeight - 80;

  // 静止卡片高 ~91px；留 48px 顶部呼吸 → 最多抬到「卡片上沿离顶 48px」。
  const maxLift = Math.max(0, Math.round(containerH - 91 - 48));
  const next = containerShrunk || hidden <= 80 ? 0 : Math.min(hidden, maxLift);

  // early return 必须把 visibleChanged 也算进来：容器被压缩时 next 会从
  // 336 掉回 0，键盘收起时 next 仍是 0 —— 只看 next 会漏掉「贴角轮廓该恢复」
  // 这一次重算，卡片就会一直停在常规圆角上。
  if (next === keyboardInset.value && !visibleChanged) return;
  keyboardInset.value = next;
  // 键盘开合改变「要不要贴屏角」：屏幕下角已经不在可视区，轮廓必须重算
  // （updateComposerClip 内部会据 keyboardInset 退回常规圆角）。
  updateComposerClip();
  // 之后由常驻监控的下一拍（100ms）调 syncComposerToViewport 完成测量校正。
  // 这里不做 rAF 递归 —— 递归 + 迭代计数会耗尽后静默放弃，正是上一版
  // 「有时贴、有时不贴」的根因。
}

/**
 * 把输入区底边摆到「可视区下沿」（2026-11 第四版：单次纠偏，无递归）。
 *
 * 历史（每一版都是被真机数据打回来的）：
 *   ① 纯公式 inset = innerHeight − vv.height − vv.offsetTop
 *      → iOS Safari 的 height/offsetTop 报告顺序不定，双倍位移，卡片飞到顶部。
 *   ② 累加闭环 inset += delta
 *      → 累加量无天然上限，一次错值就单调跑飞（实测偏差 −688）；
 *        且参考系会随容器变形漂移。
 *   ③ 绝对值 wantBottom = 容器底边 − 目标底边 + rAF 递归 & 迭代计数
 *      → 方向正确，但**计数会耗尽后静默放弃**：`syncRounds` 是共享的，
 *        滚动复位分支也累加；一旦 ≥6 就 return，而键盘高度还在变。
 *        表现就是「有时贴住、有时不贴」。
 *
 * 本版：单次纠偏。每次调用只测量一次、写一次值，**不做递归**。
 * 节拍由常驻监控（startKeyboardMonitor）提供 —— 它每 100ms 调一次，
 * 足够覆盖 iOS 键盘动画、输入法切换、表情键盘等所有高度变化，
 * 也不存在「计数耗尽」这种失败模式。
 *
 * 核心一步不变（这是唯一算得准的量）：
 *   CSS `bottom` 的 used value 定义 = 元素底边距包含块底边的距离，
 *   于是 `wantBottom = 容器底边 − 目标底边` 就是唯一正确的值 ——
 *   与容器多高、inset 多少、有没有 clamp 全都无关，且可为负。
 */
function syncComposerToViewport(): void {
  const el = composerFloatRef.value;
  const root = viewRootRef.value;
  const vv = window.visualViewport;
  if (!el || !root) return;

  // ── 键盘态：钉住 #app，从根上禁止 Safari 滚页面 ──────────────────────
  // iOS 为保证聚焦元素可见会滚页面（真机 scrollY 0 → 338，容器 top 56 → −282）。
  // 只靠 scrollTo(0,0) 复位是拉锯。`#app` 改 position:fixed 后脱离子文档流，
  // 文档没有可滚动高度，Safari 想滚也滚不动。收起键盘立刻还原。
  setAppPinned(keyboardVisible.value);

  // ── 无键盘：撤掉内联覆盖，顺手校正 --app-h ────────────────────────────
  if (!vv || !keyboardVisible.value) {
    if (el.style.getPropertyValue('--composer-bottom-px')) {
      el.style.removeProperty('--composer-bottom-px');
    }
    healAppHeight();
    return;
  }

  // ── 键盘态：测量一次、纠偏一次 ──────────────────────────────────────
  // 0) 页面被滚动了（#app 尚未 fixed 的短暂窗口 / 其他原因）：先复位，
  //    本拍不测量 —— scrollTo 异步生效，此刻 rect 还是滚动后的坐标。
  const scrolled = window.scrollY || document.documentElement.scrollTop || 0;
  if (scrolled !== 0) {
    window.scrollTo(0, 0);
    return;
  }

  const rootRect = root.getBoundingClientRect();
  const cardRect = el.getBoundingClientRect();

  // 1) 可视区下沿（布局视口坐标）：
  //   · iOS Safari 键盘态把 innerHeight 与 vv.height 一起压小 → 下沿 = vv.height
  //   · resizes-visual 的浏览器（innerHeight 不变）→ 下沿 = vv.offsetTop + vv.height
  const layoutShrunk = window.innerHeight <= vv.height + 1;
  const targetBottom = layoutShrunk ? vv.height : vv.offsetTop + vv.height;

  // 2) 唯一正确的值（见函数头注释）
  const curBottom = rootRect.bottom - cardRect.bottom;
  const wantBottom = rootRect.bottom - targetBottom;

  // 3) 合理性闸门：卡片底边只可能落在容器底边附近（最坏情况容器装不下
  //    卡片 → wantBottom ≈ −卡片高）。超过 容器高+400 只可能是测量不可信
  //    （布局震荡 / 滚动锚定 / 动画中间态），绝不写入 —— 否则会把卡片推走，
  //    下一拍基于错位继续放大，形成正反馈（实测 −1419 就是这么来的）。
  const rootH = root.clientHeight || rootRect.height;
  if (!Number.isFinite(wantBottom) || Math.abs(wantBottom) > rootH + 400) {
    return;
  }

  if (Math.abs(curBottom - wantBottom) <= 0.5) {
    // 已对齐：记录一次「健康」，供自动上报判断是否只是动画中间态
    if (misalignedTicks > 0) misalignedTicks = 0;
    return;
  }

  el.style.setProperty('--composer-bottom-px', `${wantBottom.toFixed(2)}px`);

  // 4) 偏差持续 → 自动上报（无需 ?diag）。
  //    单拍偏差可能只是键盘动画中间态，连续多拍还在偏就说明真有 bug。
  //    这是本轮新增的「自证通道」：用户遇到问题时数据会自己上传，
  //    不必再让他带参数刷新、口述数字。
  if (Math.abs(curBottom - wantBottom) > 2) {
    misalignedTicks += 1;
    if (misalignedTicks === 12) {
      reportAnomaly('composer misaligned', {
        wantBottom,
        curBottom,
        targetBottom,
        rootH,
        rootRect: { top: rootRect.top, bottom: rootRect.bottom },
        cardRect: { top: cardRect.top, bottom: cardRect.bottom },
        layoutShrunk,
        innerHeight: window.innerHeight,
        vvHeight: vv.height,
        vvOffsetTop: vv.offsetTop,
        appH: getComputedStyle(document.documentElement)
          .getPropertyValue('--app-h')
          .trim(),
      });
    }
  } else {
    misalignedTicks = 0;
  }
}

/** 键盘态把 #app 钉成 fixed（阻止页面滚动）；其余时候还原。 */
function setAppPinned(pinned: boolean): void {
  const appEl = document.getElementById('app');
  if (!appEl) return;
  if (pinned) {
    if (appEl.style.position !== 'fixed') {
      appEl.style.position = 'fixed';
      appEl.style.inset = '0';
    }
  } else if (appEl.style.position === 'fixed') {
    appEl.style.position = '';
    appEl.style.inset = '';
  }
}

/**
 * 自动异常上报（2026-11）：遇到「怎么调都不齐」时把现场数据打给 Panel，
 * 落到 `/tmp/panel-keyboard-diag.jsonl`，排查者本机 tail 即可。
 *
 * 为什么要自动：前几轮全靠用户口述两三个数字，每缺一个字段就多跑一轮。
 * 这里只在**连续 12 拍（≈1.2s）仍有 >2px 偏差**时上报一次，正常使用
 * 不产生任何流量。失败静默 —— 诊断不能影响主流程。
 */
function reportAnomaly(reason: string, detail: Record<string, unknown>): void {
  if (anomalyReported) return;
  anomalyReported = true;
  try {
    void fetch(withBase('/api/diag'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        source: 'ChatView',
        reason,
        detail,
        ua: navigator.userAgent,
        vvEvents,
        ts: Date.now(),
      }),
      keepalive: true,
    }).catch(() => {});
  } catch {
    /* 忽略 */
  }
}

/**
 * 常驻监控（2026-11 第五版）：**组件挂载即启动，卸载才停**。
 *
 * 为什么不再「聚焦时启动、失焦时停止」（上一版的做法，被真机打回）：
 * 那条链有三个可断的点，每个都会让输入区永久不贴：
 *
 *   ① **失焦即停轮询**。iOS Safari 在键盘态里 `document.activeElement`
 *      并非始终指向输入框 —— 点键盘候选栏、切换输入法、点「听写」，
 *      甚至键盘自己的 accessory bar 都可能触发 blur。一旦 `closest()` 判假，
 *      轮询被 `stopKeyboardTracking()` 干掉，之后键盘高度再怎么变都没人管。
 *   ② **启动入口只有 touchstart / pointerdown / focusin**。若页面加载时
 *      输入框已有焦点、或用外接键盘 Tab 聚焦，这三个事件都不发生，
 *      监控从未启动过。
 *   ③ 上一版还有共享的 `syncRounds` 迭代计数，耗尽后静默放弃。
 *
 * 常驻后这些问题一起消失：不看焦点、不看事件，只按节拍照常测量。
 * 代价是每秒 10 次 `getBoundingClientRect` + 一次比较（键盘态），
 * 收敛后不写任何状态 —— 可忽略。
 *
 * 节拍：键盘态 100ms（覆盖键盘动画、高度切换）；有焦点 100ms
 * （尽早发现键盘弹出）；其余 500ms（只为兜住意外，比如 `--app-h` 被写坏）。
 */
let monitorId: number | null = null;

function startKeyboardMonitor(): void {
  if (monitorId !== null) return;
  const tick = () => {
    monitorId = null;
    updateKeyboardInset();
    syncComposerToViewport();
    const focused = !!document.activeElement?.closest('.chat-composer-float');
    const gap = keyboardVisible.value || focused ? 100 : 500;
    monitorId = window.setTimeout(tick, gap);
  };
  monitorId = window.setTimeout(tick, 0);
}

/** 屏幕旋转：延后一拍让布局稳定，再校正 `--app-h` 并重算一次键盘态。 */
function onOrientationChange(): void {
  window.setTimeout(() => {
    healAppHeight();
    updateKeyboardInset();
    syncComposerToViewport();
  }, 300);
}

function stopKeyboardMonitor(): void {
  if (monitorId !== null) {
    window.clearTimeout(monitorId);
    monitorId = null;
  }
  healAppHeight();
}

/**
 * 把 `--app-h` 拉回真实 innerHeight。
 *
 * 只在无键盘时执行：按键态下 innerHeight 本身就已经是压缩后的值，
 * 此时写进去没错（等于布局视口模型），但没必要 —— 交给键盘态的逻辑。
 */
function healAppHeight(): void {
  if (keyboardVisible.value) return;
  const root = document.documentElement;
  const cur = Number.parseFloat(root.style.getPropertyValue('--app-h'));
  if (Number.isNaN(cur)) return; // 内联没写过就别管（dvh/100% 兜底）
  if (Math.abs(cur - window.innerHeight) <= 2) return; // 已经对了，不碰样式
  root.style.setProperty('--app-h', `${window.innerHeight}px`);
}

/** 视图侧效应是否已挂上（KeepAlive 会重复触发 onMounted + onActivated）。 */
let viewEffectsAttached = false;

function attachViewEffects(): void {
  if (viewEffectsAttached) return;
  viewEffectsAttached = true;
  // 常驻监控（不看焦点、不看事件，见 startKeyboardMonitor 的注释）
  startKeyboardMonitor();
  // 旋转后确认一次 --app-h（基准本身由 viewportBaseline() 惰性维护，
  // 见其注释：不能挂在 resize 上无条件更新，那会被键盘自身的 resize 覆盖）。
  window.addEventListener('orientationchange', onOrientationChange);
  // 拖选监听：选区出现即临时关 blur（输入框未聚焦时也可能拖选已输入文本）。
  document.addEventListener('selectionchange', onSelectionChange);
  // 软键盘：**不判断 isMobile**（2026-10-29 修复）。
  //
  // 这里曾经是 `if (isMobile.value && ...)`，而那是一个**从不成立**的条件：
  // `isMobile` 来自 useTouchDevice，它的初值是 false，真值要等它自己的
  // onMounted 里 `updateMobile()` 才写入；而 useTouchDevice() 在 setup 靠后
  // （line ~587）才被调用，它的 onMounted 因此**注册在**本函数之后 ——
  // Vue 按注册顺序执行 mounted 钩子，本函数先跑，此刻 isMobile 还是 false。
  // 结果：键盘监听一次都没挂上，iOS 上键盘抬起时输入区纹丝不动、被键盘
  // 整个盖住（实测：mock visualViewport 派发 resize/scroll 后，ChatView 根
  // 节点的 keyboardInset 变量仍是 0px；mock 上 resize 监听计数只有 1，
  // 来自 index.html 的 --app-h 脚本，本组件那两个（resize + scroll）从未注册）。
  //
  // 不判断也安全：updateKeyboardInset 有 80px 阈值，桌面 visualViewport
  // 恒等于窗口 → inset 恒 0，等于没挂。用「阈值兜底」换取「不依赖任何
  // 时序」，比在这里赌 isMobile 的初值可靠。
  if (window.visualViewport) {
    visualViewport = window.visualViewport;
    visualViewport.addEventListener('resize', countVvEvent);
    visualViewport.addEventListener('scroll', countVvEvent);
    visualViewport.addEventListener('resize', updateKeyboardInset);
    visualViewport.addEventListener('scroll', updateKeyboardInset);
  }
  const target = composerFloatRef.value;
  if (!target) return;
  ctxObserver = new ResizeObserver(() => {
    const h = target.getBoundingClientRect().height;
    entryBottom.value = `${Math.round(h + 24)}px`;
    updateComposerClip();
  });
  ctxObserver.observe(target);

  // 容器高度变化 → 重算键盘抬升（2026-11 用户报「输入区跑到屏幕最上方」）。
  //
  // 事故链：`--app-h` 被写成键盘态高度（508）→ `.chat-view` 只剩 452 高，
  // 但 keyboardInset 仍停在上一轮算出的 336（那是按 844 高容器算的），
  // 两者叠加 → 卡片 top 落到距屏幕顶 81px。只靠 visualViewport 的
  // resize/scroll 事件救不回来：`--app-h` 的变化不产生这两个事件。
  // 容器高度变化是「--app-h 被改」最直接的信号，观察它最可靠。
  if (viewRootRef.value) {
    rootObserver = new ResizeObserver(() => updateKeyboardInset());
    rootObserver.observe(viewRootRef.value);
  }
}

function detachViewEffects(): void {
  if (!viewEffectsAttached) return;
  viewEffectsAttached = false;
  stopKeyboardMonitor();
  window.removeEventListener('orientationchange', onOrientationChange);
  ctxObserver?.disconnect();
  ctxObserver = null;
  rootObserver?.disconnect();
  rootObserver = null;
  document.removeEventListener('selectionchange', onSelectionChange);
  if (visualViewport) {
    visualViewport.removeEventListener('resize', countVvEvent);
    visualViewport.removeEventListener('scroll', countVvEvent);
    visualViewport.removeEventListener('resize', updateKeyboardInset);
    visualViewport.removeEventListener('scroll', updateKeyboardInset);
    visualViewport = null;
  }
  // 停用（KeepAlive）时必须把键盘态**复原**，否则这些全局副作用会漏到
  // 别的视图上：`#app` 停在 `position: fixed`、输入区留着内联 bottom 覆盖
  // （2026-11 移动端体检）。
  keyboardInset.value = 0;
  keyboardVisible.value = false;
  setAppPinned(false);
  composerFloatRef.value?.style.removeProperty('--composer-bottom-px');
}

/**
 * 视图侧效应的挂/卸（2026-11 移动端体检）。
 *
 * ## 为什么不能只挂 `onMounted` / `onBeforeUnmount`
 *
 * `App.vue` 用 `<KeepAlive>` 包住 ChatView（为了保住草稿、附件、滚动位置），
 * 而 KeepAlive 只**停用**不卸载 —— 切到设置页时 `onBeforeUnmount` **不会**
 * 触发。于是旧实现留下三样东西在后台跑：
 *
 * 1. 键盘监控的 `setTimeout` 循环（100/500ms 一拍，每拍两次
 *    `getBoundingClientRect`，是强制同步布局）；
 * 2. 4 个 `visualViewport` 监听 + 2 个 ResizeObserver；
 * 3. 更要紧的是**跨视图的全局副作用**：`updateKeyboardInset` 一旦在设置页
 *    打字时被触发，会沿着 `syncComposerToViewport` 调 `setAppPinned(true)`
 *    —— 把 `#app` 改成 `position: fixed`。用户看到的是"在设置里点一下输入框，
 *    整个面板跳了"。
 *
 * 于是：`onMounted` / `onActivated` 挂（首次挂载两个钩子都会跑，靠
 * `viewEffectsAttached` 幂等），`onDeactivated` / `onBeforeUnmount` 卸。
 */
onMounted(attachViewEffects);
onActivated(attachViewEffects);
onDeactivated(detachViewEffects);
onBeforeUnmount(detachViewEffects);

function onSelectionChange() {
  // 判据统一走 `hasActiveSelection`：它同时看消息区的 `window.getSelection()`
  // 和输入框自己的 selectionStart/End（textarea 的选区不上 `window.getSelection`）。
  if (hasActiveSelection()) {
    suspendComposerBlur();
  } else if (composerBusy.value) {
    // 选择清空：延迟一拍恢复（区分拖选换向与真正结束）。
    restoreComposerBlurSoon();
  }
}

// 实例按钮显隐：仅当当前 Agent（team）启用了 instance 类模块时显示。
// 判据是 Core 下发的结论名单（`TeamInfo.available_modules`，已归一去重），
// 不是用户配置——名单语义（旧前缀归一、空 = 不限）只有 Core 一处实现。

const currentTeam = computed(() => {
  if (!props.activeTeamId) return null;
  // (core, id) 精确匹配（复用 activeTeam 的既有选模口径）：同名人格跨 core 时
  // 不能只按 id 取列表里第一个，否则能力门控读到别 core 的权限画像（2026-11）。
  return activeTeam(state, props.activeTeamId);
});

/**
 * 当前视角下的实例模块 id 列表。
 *
 * **没有 modules 数据 = 没有实例模块**（不回退到任何具体平台）。
 * 提供自有入口的模块不再重复展示通用入口。
 */
const instanceModuleIds = computed<string[]>(() =>
  state.modules.filter((p) => isInstanceModuleKind(p.kind)).map((p) => p.id),
);

/** 仅为没有独立管理入口的平台保留通用按钮。 */
const instanceAvailable = computed(() =>
  instanceModuleIds.value.some((id) => !ownsInstanceUi(id) && teamModuleEnabled(currentTeam.value, id)),
);

watch(instanceAvailable, (available) => {
  if (!available && entryOverlay.value === 'instance') closeOverlay();
});

/**
 * 上下文按钮显隐：看「会话视图命令域」的提供模块在当前 Core 上有没有挂载。
 *
 * 这里**不能**用 teamModuleEnabled(team, …) 判：该命令域（RequestContext /
 * RequestTrunkTimeline / RequestSessionHistory …）的提供者
 * `echo-agent.transcript`（2026-11 S8 外置）与旧 Core 的
 * `echo-agent.management.panel` 都是 kind = interaction / management 的
 * **进程级**模块——enabled_modules 是人格能力白名单，管不着它们。此前判
 * management.panel 的结果是：Coder-002 的白名单里没列它（列的是
 * echo-agent.echo-team.coder-002），按钮就被藏了，可 Core 明明能回
 * ContextSnapshot。
 *
 * 模块清单为空（握手期 / 切区域刚被 resetManagementState 清空）时按「有」
 * 处理：不在数据到达前闪一下。
 */
const CONTEXT_VIEW_MODULE_IDS = ['echo-agent.transcript', 'echo-agent.management.panel'];
const contextAvailable = computed(() => {
  if (state.modules.length === 0) return true;
  return CONTEXT_VIEW_MODULE_IDS.some((id) => moduleMounted(state, id));
});

/** 当前智能体名下的会话（去重团队归属，供「会话」按钮显隐）。 */
const teamSessions = computed(() => {
  const active = props.activeTeamId ?? state.teams[0]?.id ?? null;
  return state.sessions.filter((s) => (s.team_id ?? null) === active);
});

/** 会话按钮显隐：当前人格有多个可切换会话时显示。 */
const sessionSwitcherAvailable = computed(() => teamSessions.value.length > 1);

/**
 * 入口行横向滚动的「还有更多」提示（2026-10 移动端布局 v2）。
 *
 * 背景：入口行最多可挂 8 个控件（AgentSwitcher + 配置/上下文/清单/会话/工作区/
 * 任务/实例），375px 屏上必然溢出。v1 只是 `overflow-x: auto` + 隐藏滚动条——
 * 用户在窄屏上看不出右边还有按钮（实测首屏只露出前 3-4 个）。
 *
 * v2：可滚且未滚到底时，右端叠一个渐隐 + `›` 提示；滚到底即消失。不改布局、
 * 不动按钮顺序（保留肌肉记忆），只补「还有内容」这一条视觉信号。
 * 桌面：入口行不溢出 → `entryScrollable` 恒 false → 提示不渲染，零回归。
 */
const entryRowRef = ref<HTMLElement | null>(null);
const entryScrollable = ref(false);
const entryAtEnd = ref(true);

function syncEntryScroll(): void {
  const el = entryRowRef.value;
  if (!el) return;
  const max = el.scrollWidth - el.clientWidth;
  entryScrollable.value = max > 2;
  entryAtEnd.value = el.scrollLeft >= max - 2;
}

function pickSession(id: string, core: string | null = null) {
  closeOverlay();
  emit('selectSession', id, core);
}

// 入口行按钮随工具可用性增减（会话/工作区/任务/实例各有 v-if），任一变化都要重算。
watch(
  [sessionSwitcherAvailable, instanceAvailable],
  () => void nextTick(syncEntryScroll),
);
onMounted(() => {
  scheduleIdleWarmup();
  syncEntryScroll();
  window.addEventListener('resize', syncEntryScroll, { passive: true });
});
onBeforeUnmount(() => {
  cancelIdleWarmup?.();
  cancelIdleWarmup = undefined;
  window.removeEventListener('resize', syncEntryScroll);
});

// 切换 Agent 时关闭内置面板；扩展面板由通用槽位处理，避免残留禁用 agent 的面板
watch(
  () => props.activeTeamId,
  () => closeOverlay(),
);

// ── 双侧边栏（2026-09-24）：左右两列卡片容器，卡片可互相拖动 ──
// 卡片（连接状态 / 文件浏览器 / Shell / 临时分支）归属哪一列由
// `rail-layout.ts` 持有（可拖动、可持久化）；本组件只负责：
// 1. 两列的显隐——该列**登记**过卡片（`railLayout` 里有 id）或正在拖动时
//    渲染；登记列表为空（从未拖过 / 最后一张卡被拖走）才不占位；
// 2. 消息区留白——某列登记过卡片时给滚动区加同宽内边距，正文不被卡片压住
//    （此前只有右列：消息被限宽 640px 且左对齐，恰好躲开；加了左列后
//    正文会撞上卡片，故改为按列留白）。
// 「工作区」入口按钮仍只负责会话管理/git 弹层（与列无关）。
//
// 列宽 = 卡片 300 + 两侧各 28（`.rail-stack` 的 padding，2026-12 由 12 加宽）。
// 为什么多留：卡片投影要 ~28px 才淡完，只留 12px 时被列边界硬切出一条暗带
// （用户报「卡片与对话区交界有一条突兀分界线」）。列宽同步加宽，卡片仍是 300。
const RAIL_CARD_WIDTH = 300;
const RAIL_PADDING = 28;
const RAIL_WIDTH = RAIL_CARD_WIDTH + RAIL_PADDING * 2;

// 竖屏移动端（2026-10）：断点与库内 useTouchDevice 同源（innerWidth < 768），
// 移动端隐藏双侧边栏（卡片改经顶栏「卡片」抽屉访问）、消息区留白归零、
// 底部弹层改全宽形态。isMobile 变化是响应式的（库 composable 监听 resize）。
const { isMobile } = useTouchDevice();

/**
 * 某列是否有**可见**卡片（门控 × 用户排序）。
 *
 * 只给移动端「卡片」抽屉用：抽屉里没有「列占位」概念，门控不满足的列整块
 * 不渲染（空态由抽屉自己的「（当前无可见卡片）」文案承担）。
 * 桌面两列的存在性走 `railRegistered`（见下方 leftRailVisible），两者语义
 * 不同、不可合并。
 */
function railHasCards(side: 'left' | 'right'): boolean {
  return railHasVisibleCards(side, props.activeTeamId ?? null);
}

/**
 * 列的显隐：该列**登记**过卡片且未被收起，或拖动进行中（拖动时需要两列都
 * 作为投放区——收起的列没有 DOM，不临时出列就无处可落）。
 * 移动端恒不渲染——卡片经顶栏「卡片」抽屉（PanelSidebar 复用）访问。
 *
 * 判据是「登记」而不是「当前可见」（2026-10 用户反馈「左侧栏莫名隐藏」）：
 * 卡片门控依赖**异步到达**的 Core 状态（workspace 激活态 / loopMode / teams
 * 列表 / 模块能力）——切 agent、工作区会话结束、断连重连的瞬时窗口都会让
 * 门控短暂失败。用「可见卡片数」当判据时整列跟着消失再重现（正文行宽也
 * 跟着抖）；左列若只放了条件性卡片（文件浏览器 / 临时分支），抖动最明显。
 * 登记列表只在用户**拖动落位**时变化，是稳定信号——列不再随业务状态闪烁，
 * 卡片进出改为列内部增删（空列在 RailStack 内显示占位提示）。
 * 用户把最后一张卡拖走时登记变空，列照常消失（显式意图，不算闪烁）。
 *
 * 收起（2026-11）是**叠加在登记之上的用户偏好**（见 rail-collapse）：登记
 * 决定"这一列有没有内容"，收起决定"这一列是否让位给正文"。`railDragEngaged`
 * 的优先级高于收起——它是短暂的、必须能覆盖偏好的例外。
 */
const leftRailVisible = computed(
  () =>
    !isMobile.value &&
    ((railRegistered('left') && !isRailCollapsed('left')) || railDragPending.value),
);
const rightRailVisible = computed(
  () =>
    !isMobile.value &&
    ((railRegistered('right') && !isRailCollapsed('right')) || railDragPending.value),
);

/**
 * 把手是否显示：该列有内容（登记过卡片）且不在拖动中。
 *
 * 拖动中隐藏有两个理由：投放区占满整列、把手的命中区会干扰落点判定。
 * 与列的显隐**必须**用 `railRegistered` 而不是 `*RailVisible`——收起时列
 * 不存在，而把手正是"把它叫回来"的唯一入口。
 */
const leftRailToggle = computed(
  () => !isMobile.value && railRegistered('left') && !railDragPending.value,
);
const rightRailToggle = computed(
  () => !isMobile.value && railRegistered('right') && !railDragPending.value,
);

/**
 * 会话区内容与窗口边框的左右净距（2026-11）。
 *
 * **口径来自输入区**：`.chat-composer-float` 的 `left/right` 就是这个值——
 * 用户看到的是「输入区外框离窗口边缘这么远」。消息区、覆盖面板都要落在
 * 同一条竖线上，否则一眼看出错位（此前消息区在无侧栏时内边距是 0，气泡
 * 贴着窗口边缘出血，而输入区却缩进 12px）。
 *
 * 移动端的左右留白另有来源（`--composer-inset` = 3% 屏宽，随屏角半径联动，
 * 见窄屏段），那边的 `.chat-view__list` / `.chat-composer-float` 都有对应
 * 覆盖规则，不读这个常量。
 */
const CHAT_SIDE_GAP = 12;
/** 供 CSS `v-bind` 用（输入区外框的 left/right/bottom 都读它）。 */
const chatSideGapPx = `${CHAT_SIDE_GAP}px`;

/**
 * 消息滚动区的左右留白 = 侧栏列宽（若有）+ 与窗口的净距。
 *
 * 为什么是**相加**：侧栏容器宽 RAIL_WIDTH（= 卡片 300 + 两侧 28 的内边距，
 * 后者是给卡片投影留的衰减空间），卡片内侧边缘在 RAIL_WIDTH − 28，消息区
 * 从 RAIL_WIDTH + 12 起——两者之间那一档就是卡片与正文的间隙。无侧栏时把
 * 这 12px 补回来，于是"有侧栏"与"无侧栏"呼吸宽度一致（而不是"有 12px、没有 0px"）。
 *
 * 与列显隐同判据（收起维度一致、拖动维度**刻意不同**——拖动期间留白不变，
 * 正文行宽全程稳定，落位后一次性过渡 0.24s），因此两处永不打架（否则会
 * 出现「列没了但留白还在」或「列在但正文压到卡片底下」）。相对更早的实现
 * （按「可见卡片」）还有一个好处：门控抖动时留白不跳——此前卡片瞬时门控
 * 失败会让正文行宽在 324px 与 0 之间反复闪（用户观感：边栏莫名隐藏）。
 *
 * 注意返回**带单位的字符串**：`v-bind()` 注入 CSS 变量时数字无单位会被
 * 浏览器丢弃（padding-left: 324 非法）。
 */
const trayPadLeft = computed(() => {
  const rail =
    !isMobile.value && railRegistered('left') && !isRailCollapsed('left') ? RAIL_WIDTH : 0;
  return `${rail + CHAT_SIDE_GAP}px`;
});
const trayPadRight = computed(() => {
  const rail =
    !isMobile.value && railRegistered('right') && !isRailCollapsed('right') ? RAIL_WIDTH : 0;
  return `${rail + CHAT_SIDE_GAP}px`;
});

/**
 * 是否有覆盖面板打开（入口行七项：会话 / 工作区 / 实例 / 任务 / 清单 /
 * 上下文 / 配置）。
 *
 * 用途：「回到底部」悬浮按钮在面板打开时**隐藏**（2026-09-28；2026-10 面板
 * 统一后仍然成立）——按钮浮在消息区下沿，而面板现在**就是**整个消息区，
 * 叠在一起只会互相干扰。与其用更高 z-index 把按钮压在面板之上，不如隐藏。
 */
const anyOverlayOpen = computed(() => entryOverlay.value !== null);

// 当前会话是否在运行任务（用于显示"取消任务"按钮）
const busy = computed(() => {
  const a = state.activities[
    sessionScopedKey(state.activeRegion, state.activeTeamId, props.sessionId)
  ];
  return !!a && ['thinking', 'tool', 'subagent'].includes(a.phase);
});

// ── 覆盖面板的几何：上下边界对齐侧栏（2026-10 统一） ──
//
// 口径演变（两次纠正，写下来免得再猜）：
// 1. 先是「会话消息区」（`.chat-view__tray`）—— 但 tray 是 `flex: 1`，它的
//    下界就是视图底，面板照样铺到底，结果**内容被输入区与入口行挡住**；
// 2. 改成「铺满整个会话视图」（`top/bottom: 0`）—— 盖住了输入区，面板底边
//    落到会话框底，看起来像被截了一段；
// 3. 用户要求「上到会话框顶、下到入口行上边缘」；
// 4. 最终口径（用户）：**上下边界对齐左右侧栏**——`top: 0`、`bottom` 取
//    `.chat-rail` 的同一个表达式 `entryBottom + 45`（入口行高 37 + 8px 间隙）。
//    于是面板上沿与侧栏上沿齐、下沿与侧栏下沿齐，三块（左栏 / 面板 / 右栏）
//    在同一条水平线上收口，输入区与入口行完整露在下方。
//
// 横向扣掉边栏留白（`trayPadLeft/Right`）——侧栏是常驻信息（连接状态 /
// 文件浏览器 / Git / Shell），面板不该把它压掉；扣除后面板的左右边界正好是
// 侧栏的内侧边缘。
const viewRootRef = ref<HTMLElement | null>(null);
const overlayInset = ref<OverlayInset | null>(null);

/**
 * 侧栏下界与入口行的净距（入口行高 37 + 8px 间隙）。
 *
 * **与 `.chat-rail` 的 `bottom` 同一事实源**：覆盖面板的上下边界要对齐侧栏
 * （用户 2026-10 要求），所以两处都读这一个值——CSS 侧经 `v-bind(railEntryGap)`
 * 取用，JS 侧用它算 `overlayInset.bottom`。改动时只改这里。
 */
const RAIL_ENTRY_GAP = 45;
const railEntryGap = `${RAIL_ENTRY_GAP}px`;

/**
 * 列宽（带单位，供 CSS `v-bind` 用）。
 *
 * `.chat-rail` 自己的 `width` 读同一个 `RAIL_WIDTH`，这里再导出一份
 * 是给**把手**定位用：展开时把手要贴在列的内侧边缘（= 列宽），收起时贴 0。
 * 两处若各写一遍数字，改列宽时会漏掉一处，把手就会飘到正文里。
 */
const railWidthPx = `${RAIL_WIDTH}px`;

function syncOverlayInset() {
  const root = viewRootRef.value;
  if (!root) return;
  const r = root.getBoundingClientRect();
  if (r.width <= 0) return;
  const tray = root.querySelector<HTMLElement>('.chat-view__tray');
  const t = tray?.getBoundingClientRect() ?? r;
  const padLeft = Number.parseFloat(trayPadLeft.value) || 0;
  const padRight = Number.parseFloat(trayPadRight.value) || 0;
  // 下界 = 侧栏下界（= 入口行上方 8px 净距）：`entryBottom + RAIL_ENTRY_GAP`，
  // 与 `.chat-rail` 的 bottom 完全一致，所以面板与左右栏上下齐平。窄屏还要
  // 叠加软键盘内缩（入口行在窄屏按 `entryBottom + keyboardInset` 抬升）。
  const bottomBase = Number.parseFloat(entryBottom.value) || 170;
  const bottom = Math.max(0, Math.round(bottomBase + RAIL_ENTRY_GAP + keyboardInset.value));
  overlayInset.value = {
    // 标签条在会话视图顶部：覆盖面板的上界必须让过它，否则点开面板就看不见
    // 现在有哪几个会话标签（切换成本反而升高）。
    top: tabsHeight.value,
    bottom,
    left: Math.max(0, Math.round(t.left - r.left + padLeft)),
    right: Math.max(0, Math.round(r.right - t.right + padRight)),
  };
}

let overlayObserver: ResizeObserver | null = null;
watch(tabsHeight, () => syncOverlayInset());
onMounted(() => {
  syncOverlayInset();
  if (typeof ResizeObserver === 'undefined') return;
  overlayObserver = new ResizeObserver(syncOverlayInset);
  if (viewRootRef.value) overlayObserver.observe(viewRootRef.value);
  const tray = viewRootRef.value?.querySelector<HTMLElement>('.chat-view__tray');
  if (tray) overlayObserver.observe(tray);
});
onBeforeUnmount(() => {
  overlayObserver?.disconnect();
  overlayObserver = null;
});
// 输入区高度 / 边栏留白 / 移动端切换 / 软键盘都会改面板边界的分量；
// 打开面板时也重算一次——关闭期间视口可能变过，而 ResizeObserver 只对
// 「被观察元素自身尺寸变化」触发，未必覆盖得到。
watch(
  [entryBottom, trayPadLeft, trayPadRight, isMobile, keyboardInset, entryOverlay],
  () => void nextTick(syncOverlayInset),
);

const sessionCore = computed(() => coreOfSession(state, props.sessionId));
const configTeam = computed(() => sessionTeam(state, props.activeTeamId, sessionCore.value));
const apiCore = computed(() => sessionCore.value ?? configTeam.value?.core ?? null);

// 活动指示浮条：思考/调用工具/子代理 的实时状态，让用户知道 agent 在干什么
const activityText = computed(() => {
  if (!busy.value) return '';
  const a = state.activities[
    sessionScopedKey(state.activeRegion, state.activeTeamId, props.sessionId)
  ];
  switch (a?.phase) {
    case 'thinking':
      return a.detail ? `正在思考：${a.detail}…` : '正在思考…';
    case 'tool': {
      // 工具对当前 agent 不可见（已禁用）时模型不会调用——防御显示通用文案
      if (a.detail && teamToolAvailable(currentTeam.value, a.detail)) {
        return `正在调用工具 ${a.detail}…`;
      }
      return '正在处理…';
    }
    case 'subagent':
      return a?.detail ? `子代理工作中：${a.detail}…` : '子代理工作中…';
    default:
      return '';
  }
});

/**
 * **当前会话真正生效的** API（解析口径见 `../session-api`）。
 *
 * 状态行只**显示**它；可编辑入口在右侧边栏的「当前会话」卡片上（用户要求：
 * 配置属于会话属性，应当和会话名/上下文容量放在一起，而不是塞在输入区底部）。
 */
const apiEffective = computed(() =>
  effectiveSessionApi(
    state,
    props.sessionId,
    props.activeTeamId ?? null,
    apiCore.value,
  ),
);
const apiLabel = computed(() => apiEffective.value.label);

/**
 * 只读徽标的悬停说明：生效层级 + profile 名。
 *
 * 编辑入口不在这里（在侧栏「当前会话」卡片），但"这个 API 是哪来的"仍要
 * 随手可查——排障时最常问的就是"为什么切了 agent 模型没变"。
 */
const apiStatusTitle = computed(() => {
  const { name, scope, label } = apiEffective.value;
  const profile = name ? ` · profile「${name}」` : '';
  const missing = profileMissing(state, name, apiCore.value)
    ? '（这台 Core 的供应商池里没有该 profile，实际回落顶层默认）'
    : '';
  return `当前会话 API：${label || '未知'}\n来源：${scope}${profile}${missing}`;
});

/** 推理消息所属会话当前是否仍在输出（thinking / tool / subagent）——打字机准入条件之一。 */
function reasoningSessionRunning(sessionId: string | undefined): boolean {
  if (!sessionId) return false;
  const phase =
    state.activities[sessionScopedKey(state.activeRegion, state.activeTeamId, sessionId)]?.phase;
  return phase === 'thinking' || phase === 'tool' || phase === 'subagent';
}

// ── 渲染窗口（2026-10 P0 性能止血）────────────────────────────────────
//
// 消息列表此前**全量**适配 + 全量 `v-for`（无虚拟滚动 / 无窗口）：会话多长
// DOM 就有多大、"越用越卡"。实测（本机 CDP，1600×1000，1× CPU）：
//
// | 显示行数 | 单次 delta 全链路 | 一次回答（120 delta）掉帧 | DOM 节点 |
// | --- | --- | --- | --- |
// | 300   | 3.9 ms  | 1 / 119（60fps）  | 3.7 K |
// | 1000  | 12.6 ms | 23 / 119          | 11.5 K |
// | 2000  | 23.1 ms | **117 / 119（30fps）** | 22.8 K |
// | 2000（4× CPU） | — | 118 / 119（7.5fps） | 22.8 K |
//
// 只适配 + 渲染尾部 `WINDOW_INITIAL` 条，更早的按需扩窗（`WINDOW_STEP`）。
// **切片必须在适配之前**：`toChatMessage` / 缓存快照判等是 O(条数) 的，
// 放在切片后（而不是在 messageRows 里切）才能让每次 delta 的成本只与
// **窗口大小**相关，与历史长度无关。
//
// 为什么不做虚拟滚动：变量高度（Markdown / 图片 / 代码块 / 可展开工具卡）
// 的虚拟滚动要重做吸底、锚点跳转、Ctrl+F、入场动画；实测收益等价而风险
// 高得多。
const WINDOW_INITIAL = 200;
const WINDOW_STEP = 200;
const renderWindow = ref(WINDOW_INITIAL);

// 切会话 / 切 agent：回到"最新一屏"（旧窗口大小不透传，避免无谓的长列表）。
watch(
  [() => props.sessionId, () => props.activeTeamId],
  () => {
    renderWindow.value = WINDOW_INITIAL;
  },
);

// 按会话过滤：全局视图显示全部；具体会话只显示归属该会话的消息。
//
// 单独一层：它是**合并历史快照 ⊕ 窗口增量**的唯一入口（见
// state.ts::sessionMessagesFor），一次变更只求值一次，供窗口切片与
// 「加载更早」的计数共用。
const sourceMessages = computed(() =>
  props.sessionId === 'global'
    ? state.trunk
    : sessionMessagesFor(state, props.sessionId, props.activeTeamId ?? null),
);

/** 未渲染的历史条数（>0 时显示「加载更早」入口）。 */
const hiddenMessageCount = computed(() =>
  Math.max(0, sourceMessages.value.length - Math.min(sourceMessages.value.length, renderWindow.value)),
);

/**
 * Core 那边还有更早的条目（`SessionHistory.total > 已加载`）。
 *
 * 渐进式拉取（2026-10）后，"本地已加载的都渲染完"不再等于"没有更早的了"
 * ——首拉只拿 300 条，而事件日志里的会话可能有一千多条。此时按钮必须
 * **仍然显示**（否则用户再也够不到更早的历史），点击改为向 Core 多拉一档。
 */
const olderInCore = computed(() => {
  const sid = props.sessionId;
  if (!sid || sid === 'global') return false;
  const hist = state.sessionHistory[sessionScopedKey(state.activeRegion, props.activeTeamId ?? null, sid)];
  return hist ? hist.total > hist.messages.length : false;
});

/**
 * Core 的时间线缓冲区里还有更早的条目（`TrunkTimeline.has_more`；2026-10 分页）。
 *
 * 首屏只收最新 `TIMELINE_INITIAL_WINDOW` 条（Core 侧 1024 条上限、压缩后约
 * 0.6 MB），更早的内容由「加载更早」按 `RequestTimelineEarlier` 向上翻页。
 *
 * 只对**当前查看的 team**生效：`timelineHasMore` 按 `teamKey(core, team)` 存，
 * 与 `teamTimelines` 同键。
 */
const olderInTimeline = computed(() => {
  if (!state.connected) return false;
  const key = teamKey(state.activeRegion, props.activeTeamId ?? null);
  return state.timelineHasMore[key] === true;
});

/** 「加载更早」入口是否显示（本地未渲染 ∪ 会话历史未拉完 ∪ 时间线未翻完）。 */
const showEarlier = computed(
  () => hiddenMessageCount.value > 0 || olderInCore.value || olderInTimeline.value,
);

/** 入口文案：本地还有就报数，只有远端有就只说"更早"。 */
const earlierLabel = computed(() =>
  hiddenMessageCount.value > 0
    ? `加载更早的消息（还有 ${hiddenMessageCount.value} 条）`
    : '加载更早的消息',
);

// **渲染对象复用**（2026-10 性能修复，见 chat-message-cache.ts）：数据链
// （sessionMessagesFor 的浅拷贝 + toChatMessage）每次都产出全新对象，若直接
// 用它做 v-for 的 :message，任意一条变化都会让 1000+ 个 MessageItem 全部
// re-render。实测 1024 条消息下每次 delta 白花 143.8 ms（FPS 11.7 @4× CPU）。
// 现在按 key 缓存：渲染相关字段未变的条目沿用上次的对象引用，子组件 props
// 恒等 → Vue 跳过；只有真正变化的那一条重建。
//
// 窗口化之后只适配尾部窗口（见上）：缓存里也就只有窗口内的 key 存活。
const messages = computed<ChatMessage[]>(() => {
  const list = sourceMessages.value;
  const start = Math.max(0, list.length - renderWindow.value);
  const out: ChatMessage[] = new Array(list.length - start);
  const alive = new Set<string>();
  for (let i = start; i < list.length; i++) {
    const m = list[i];
    alive.add(m.key);
    // 推理行走原路径：animate 由 claimReasoningAnimation 有状态地决定，
    // 缓存首次结果会改变它的语义（见 chat-message-cache.ts 模块注释）。
    if (m.role === 'reasoning') {
      const cm = toChatMessage(m);
      // 推理行打字机准入（2026-10）：实时到达 + 消息新鲜 + 会话仍在输出，
      // 且从未播放过——重新显示已完成卡片（切会话/重挂载）直接全量显示，
      // 只有正在输出的思考才用打字动画（见 reasoning-anim.ts）。
      cm.animate = claimReasoningAnimation({
        animate: m.animate,
        key: m.key,
        time: m.time,
        sessionRunning: reasoningSessionRunning(m.sessionId),
      });
      out[i - start] = cm;
      continue;
    }
    const cached = reuseChatMessage(m);
    if (cached) {
      out[i - start] = cached;
      continue;
    }
    const cm = toChatMessage(m);
    rememberChatMessage(m, cm);
    out[i - start] = cm;
  }
  // 丢弃已不在列表里的 key（会话切换 / FIFO 淘汰），防无界增长。
  retainChatMessages(alive);
  return out;
});

// 会话历史补拉（2026-10）：共享显示窗口 FIFO 淘汰后旧会话条目不可见——
// 激活会话时从事件日志派生（Core `RequestSessionHistory`）。
//
// **渐进式拉取**（2026-10 内存/切会话治理）：此前固定 `limit: 1000`，而渲染
// 窗口只有 200 条——切一次会话就白拉 5 倍的量（Core 派生 + 传输 +
// `toDisplayMessages` 全量转换 + 写 store，实测切会话 33 ms）。现在按需：
// 初始 `HISTORY_STEP` 条；用户点「加载更早」把窗口扩到已加载量之外时再
// 加拉一档（见 `loadEarlier`）。
const HISTORY_STEP = 300;
const historyLimit = ref(HISTORY_STEP);

watch(
  [
    () => props.sessionId,
    () => props.activeTeamId,
    () => state.connected,
    () => state.activeRegion,
    historyLimit,
    archiveDepth,
  ],
  () => {
    const sid = props.sessionId;
    if (!state.connected || !sid || sid === 'global') return;
    sendCommand({
      RequestSessionHistory: {
        team_id: props.activeTeamId ?? null,
        session_id: sid,
        limit: historyLimit.value,
        // 0 层 = 不展开（Core 只标 `has_older`，不解析任何归档）。
        expand_depth: archiveDepth.value > 0 ? archiveDepth.value : null,
      },
    });
  },
  { immediate: true },
);

// 切会话 / 切 agent：拉取档位复位（新会话从最新一屏开始），展开层数按**该
// 会话**上次的选择恢复（默认折叠 = 0）。
watch([() => props.sessionId, () => props.activeTeamId], () => {
  historyLimit.value = HISTORY_STEP;
  const remembered = storedArchiveDepth(props.sessionId, props.activeTeamId ?? null);
  archiveDepth.value = remembered;
  // 记着"上次是展开的"：切回来也该落在压缩边界上（用户上次就停在那儿），
  // 而不是被吸到底部的最新消息。
  pendingArchiveFocus.value = remembered > 0 ? 'last' : null;
});

// 展开的数据到了之后把视线落到压缩边界上（**只在这一批数据到达时做一次**，
// 见 `pendingArchiveFocus`）。依赖带 `archiveDepth` 是为了处理"Core 缓存命中、
// 条数没变但也该滚过去"的情况。
watch(
  [
    () => historyState.value?.messages.length ?? 0,
    () => historyState.value?.hasOlder ?? false,
    archiveDepth,
  ],
  () => {
    const prefer = pendingArchiveFocus.value;
    if (!prefer || archiveDepth.value === 0) return;
    pendingArchiveFocus.value = null;
    void focusArchiveBoundary(prefer);
  },
);

// ── 连续工作条目合并（2026-10 一般化；2026-09-19 起仅合并工具调用）──
// 工具调用与思考（推理）连续出现时合成一条 WorkRunGroup：折叠态 = 一排
// 小圆角矩形 chip（同一套通用排布——横向扩展、空间不足自动换行），点击
// chip 在下方浮现具体内容卡片；工具运行中默认折叠、全部完成且有失败时
// 自动展开首个失败项；思考播放中自动展开、播完自动收起（见 WorkRunGroup）。
type ChatRow =
  | { kind: 'single'; message: ChatMessage }
  | {
      /** 内嵌工具卡片（2026-12）：扩展认领的工具调用整条在对话流里渲染成卡片。 */
      kind: 'inline-tool';
      key: string;
      message: ChatMessageWithImages;
      tool: PanelInlineTool;
      component: Component;
    }
  | { kind: 'work-group'; key: string; items: WorkRunItem[] };

/**
 * 工作行对象缓存（2026-10 P0 性能止血）：`messageRows` 是**数组级** computed
 * ——任意一条消息变化（流式 delta 每几十毫秒一次）都会让它整体重算，于是
 * 每次都要对**全部**消息重跑 `workRowOf`（每条工作行还要 `formatTime` +
 * `JSON.parse` 子代理参数）。实测 2000 行时这一块占单次 delta 的 19%
 * （另 44% 是 Intl，见 `chat-adapter.ts::formatTime` 的 memo）。
 *
 * 未变消息的渲染对象已被 `chat-message-cache` 复用（**引用恒等**），因此可以
 * 直接用它做 WeakMap 键：只有真正变化的那一条会重建 WorkRunItem。
 * 用 WeakMap 而非 Map：消息被 FIFO 淘汰后条目随对象一起回收，无需手工清理。
 * 推理行走原路径（`messages` 刻意不缓存其渲染对象，见 chat-message-cache
 * 模块注释）→ 每次都是新对象 → 不命中，行为与之前一致。
 */
const workRowCache = new WeakMap<ChatMessageWithImages, WorkRunItem | null>();

const workRowOf = (m: ChatMessageWithImages): WorkRunItem | null => {
  const cached = workRowCache.get(m);
  if (cached !== undefined) return cached;
  const built = buildWorkRow(m);
  workRowCache.set(m, built);
  return built;
};

const buildWorkRow = (m: ChatMessageWithImages): WorkRunItem | null => {
  // 思考（推理）：面板扩展角色（库 ChatRole 无该角色，宽松比较后收窄）
  // ——与工具同列 chip，点击展开正文。
  if ((m.role as string) === 'reasoning') {
    return {
      kind: 'reasoning',
      key: String(m.id),
      text: m.content,
      // animate 已由 messages 内的打字机准入改写为布尔（命中才 true）。
      animate: m.animate === true,
      streaming: m.streaming === true,
      time: m.time ? formatTime(m.time) : undefined,
    };
  }
  // 子代理完成回报（`<subagent_event>` 合并钩子→结构化载荷）：与工具/思考
  // 同列 chip（同一套一般化排布），点击展开结论。载荷缺失时按内容降级。
  if ((m.role as string) === 'subagent') {
    const sub = m.subagent;
    return {
      kind: 'subagent',
      key: String(m.id),
      task: sub?.task ?? m.content,
      result: sub?.result ?? '',
      success: sub?.success ?? true,
      running: sub?.running === true,
      time: m.time ? formatTime(m.time) : undefined,
      profile: sub?.profile,
      model: sub?.model,
    };
  }
  const tool = m.tool;
  if (m.role !== 'tool' || !tool) return null;
  return {
    kind: 'tool',
    key: String(m.id),
    name: tool.name,
    input: tool.input,
    output: tool.output,
    status: tool.status,
    // 工具名由**提供它的模块**定义：壳不按名字匹配，问扩展"这个工具怎么呈现"。
    label: panelToolPresentation({ name: tool.name, input: tool.input })?.label,
    time: m.time ? formatTime(m.time) : undefined,
    startedAtMs: tool.startedAtMs,
    elapsedMs: tool.elapsedMs,
  };
};

/**
 * 内嵌工具卡片（2026-12）：这次工具调用有没有被某个扩展**认领**成对话流里
 * 的一张内嵌卡片（而不是并入工作 chip 组）。
 *
 * 与 `workRowOf` 同样的 WeakMap 缓存口径：未变消息复用渲染对象 → 只对真正
 * 变化的工具行重新问一次扩展。
 */
const inlineRowCache = new WeakMap<
  ChatMessageWithImages,
  { tool: PanelInlineTool; component: Component } | null
>();

const inlineRowOf = (
  m: ChatMessageWithImages,
): { tool: PanelInlineTool; component: Component } | null => {
  const cached = inlineRowCache.get(m);
  if (cached !== undefined) return cached;
  const tool = m.tool;
  let built: { tool: PanelInlineTool; component: Component } | null = null;
  if (m.role === 'tool' && tool) {
    const view: PanelInlineTool = {
      name: tool.name,
      input: tool.input,
      output: tool.output,
      status: tool.status,
      elapsedMs: tool.elapsedMs,
      // 开始时刻：实时有精确值；历史条目只有秒级 `time`，退化为 time*1000。
      startedAtMs:
        tool.startedAtMs ?? (typeof m.time === 'number' && m.time > 0 ? m.time * 1000 : undefined),
      time: m.time ? formatTime(m.time) : undefined,
    };
    const hit = panelInlineTool(view);
    if (hit) built = { tool: view, component: hit.renderer.component };
  }
  inlineRowCache.set(m, built);
  return built;
};

/**
 * 行对象缓存（2026-10 性能修复，P0 第二步）：**让没变化的行保持引用恒等**。
 *
 * 上一步（`workRowOf` 的 WeakMap）只稳住了**条目**（`WorkRunItem`），但
 * `messageRows` 每次都新建 `rows` 数组与每个组的 `items` 数组——于是任意一条
 * 消息变化（流式 delta 每几十毫秒一次）都会让窗口里**每个** `WorkRunGroup`
 * 拿到"新"的 `items` prop（数组引用变了），全部重渲染。
 *
 * 实测（vitest，100 组 × 5 chip，窗口 200 条 → 渲染 34 组）：
 *   修复前：10 次 delta → 子组件 update **340 次**（= 34 组 × 10 次，全部）
 *   修复后：10 次 delta → 只更新真正变化的那一组
 *
 * 做法：条目对象本身已是复用的（渲染对象缓存 + WeakMap），所以"成员引用全等"
 * 等价于"内容没变"。行外壳因此可以复用——连同它的 `items` 数组一起。配合模板
 * 上的 `v-memo="[row]"`，未变化的行连 vnode 都不再创建。
 */
const rowCache = new Map<string, ChatRow>();

/** 两个条目数组是否引用全等（长度 + 逐项 ===）。 */
function sameItemRefs(a: WorkRunItem[], b: WorkRunItem[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

const messageRows = computed<ChatRow[]>(() => {
  // 两趟：先切段（相邻工作条目合并），再按段复用行外壳。
  // 为什么要分两趟：一个组的成员要扫完才知道，边扫边建就没有"上一次的成员表"
  // 可比。
  type Segment =
    | { kind: 'single'; message: ChatMessageWithImages }
    | {
        kind: 'inline';
        message: ChatMessageWithImages;
        tool: PanelInlineTool;
        component: Component;
      }
    | { kind: 'work'; items: WorkRunItem[] };
  const segments: Segment[] = [];
  for (const m of messages.value) {
    // 扩展认领的内嵌工具卡片：独立成行（**不**并入工作 chip 组）。
    const inline = inlineRowOf(m);
    if (inline) {
      segments.push({ kind: 'inline', message: m, tool: inline.tool, component: inline.component });
      continue;
    }
    const item = workRowOf(m);
    if (!item) {
      segments.push({ kind: 'single', message: m });
      continue;
    }
    const last = segments[segments.length - 1];
    if (last && last.kind === 'work') last.items.push(item);
    else segments.push({ kind: 'work', items: [item] });
  }

  const rows: ChatRow[] = [];
  const seen = new Set<string>();
  for (const seg of segments) {
    if (seg.kind === 'inline') {
      const key = `inline:${String(seg.message.id)}`;
      seen.add(key);
      const prev = rowCache.get(key);
      if (prev && prev.kind === 'inline-tool' && prev.message === seg.message) {
        rows.push(prev);
      } else {
        const row: ChatRow = {
          kind: 'inline-tool',
          key,
          message: seg.message,
          tool: seg.tool,
          component: seg.component,
        };
        rowCache.set(key, row);
        rows.push(row);
      }
      continue;
    }
    if (seg.kind === 'single') {
      const key = String(seg.message.id);
      seen.add(key);
      const prev = rowCache.get(key);
      if (prev && prev.kind === 'single' && prev.message === seg.message) {
        rows.push(prev);
      } else {
        const row: ChatRow = { kind: 'single', message: seg.message };
        rowCache.set(key, row);
        rows.push(row);
      }
      continue;
    }
    const key = `work:${seg.items[0]!.key}`;
    seen.add(key);
    const prev = rowCache.get(key);
    if (prev && prev.kind === 'work-group' && sameItemRefs(prev.items, seg.items)) {
      rows.push(prev);
    } else {
      const row: ChatRow = { kind: 'work-group', key, items: seg.items };
      rowCache.set(key, row);
      rows.push(row);
    }
  }
  // 清理已消失的行（FIFO 窗口淘汰 / 切会话 / 组被拆开）：缓存规模始终 = 当前行数。
  if (rowCache.size > seen.size) {
    for (const key of rowCache.keys()) if (!seen.has(key)) rowCache.delete(key);
  }
  return rows;
});

function rowKey(row: ChatRow): string {
  return row.kind === 'single' ? String(row.message.id) : row.key;
}

/**
 * 「加载更早」：扩窗 + 保持视觉位置。
 *
 * 补偿基准用**距底部距离**（前插场景下等价于"当前视野不动"，且对浏览器
 * 自带 scroll anchoring 幂等——它若已补偿，这里再设一次结果不变）。
 *
 * **多次补偿**（2026-10 实测）：前插的 200 行里含延迟加载的 Markdown
 * chunk 与图片，其高度在插入后还会变化（一次补偿会残留 ~100 px 偏移）。
 * 因此在 nextTick / 下一帧 / 300 ms 后各补偿一次——每次都按**最新**
 * scrollHeight 重算，收敛且互不叠加（只改 scrollTop，不改高度）。
 */
async function loadEarlier(): Promise<void> {
  const list = listRef.value;
  const fromBottom = list ? list.scrollHeight - list.scrollTop : 0;
  // 本地已加载的都渲染完，但更早的内容还在 Core：
  // 1) 会话历史未拉完（`SessionHistory.total > 已加载`）→ 多拉一档；
  // 2) 否则（全局视图 / 历史已到顶）→ 按最老条目的 seq 向上翻时间线页。
  // 两条路径都**先不扩窗**：新条目到达后 `hiddenMessageCount` 自然 > 0，
  // 入口仍在，用户可继续点（手感一致）。
  if (renderWindow.value >= sourceMessages.value.length) {
    if (olderInCore.value) {
      historyLimit.value += HISTORY_STEP;
      return;
    }
    if (olderInTimeline.value) {
      // 锚点 = 已加载的**最老条目的 ord**（不是 seq、也不是条数）：
      // seq 会因就地更新而乱序，条数会被分页期间的新增打乱——只有 ord
      // 严格递增且永不变更，翻页才不漏条目。
      const anchorOrd = sourceMessages.value[0]?.ord ?? 0;
      if (anchorOrd > 0) {
        sendCommand({
          RequestTimelineEarlier: {
            team_id: props.activeTeamId ?? null,
            before_ord: anchorOrd,
            limit: WINDOW_STEP * 2,
          },
        });
      }
      return;
    }
  }
  renderWindow.value += WINDOW_STEP;
  const restore = () => {
    if (list) list.scrollTop = list.scrollHeight - fromBottom;
  };
  await nextTick();
  restore();
  requestAnimationFrame(() => {
    restore();
    window.setTimeout(restore, 300);
  });
}
/** 吸底观察源：最后一条消息的尾部内容（滚动区内容同源）。 */
function trayWatchSource(): unknown {
  const last = messages.value[messages.value.length - 1];
  return [
    messages.value.length,
    last?.content,
    last?.reasoning?.length,
    last?.tool?.output,
    last?.branch?.entries.length,
  ];
}

// 吸底滚动（headless，2026-10-13 起直用 useChatScroll——原 ChatTray 组装件
// 已解散：滚动井视觉与跳转钮由本组件自组，见样式区与模板）。
const listRef = ref<HTMLElement | null>(null);
/**
 * 吸底判据的容差（距离底部多少 px 之内算"贴底、可以自动跟随"）。
 *
 * 库的默认值是写死的 120px —— 在桌面（消息区 ~800px）是 15%，在手机上
 * （消息区只剩 ~400px）是 **30%**：用户上滑 100px 回去读刚过去的那段，
 * 流式输出时下一个 delta 到达就被拽回最底，等于读不了。
 * （2026-11 移动端体检；`useChatScroll` 的 `recheck` 也没被解构 ——
 * 它的 `isNearBottom` 只在 scroll 事件里更新，容器尺寸变化不重算，
 * 但这里不需要它：`threshold` 收紧后误判窗口已经消失。）
 */
const scrollThreshold = computed(() => (isMobile.value ? 56 : 120));

const { showJumpButton, handleScroll, scrollToBottom } = useChatScroll({
  container: listRef,
  watchSource: trayWatchSource,
  threshold: scrollThreshold,
});

// 初始挂载即定位到底部（瞬时，无平滑动画；同原 ChatTray 行为）。
onMounted(async () => {
  await nextTick();
  scrollToBottom('auto');
});

const emptyText = computed(() =>
  props.sessionId === 'global'
    ? '（暂无消息，从下方输入开始对话）'
    : `（会话 ${props.sessionId} 暂无消息，从下方输入开始对话）`,
);

/**
 * 首屏/重连加载态（2026-09-30）：消息列为空时的三态区分——
 *   1. 未连接     → 「正在连接 Core…」；
 *   2. 已连接但本次连接尚未收到过 TrunkTimeline → 「正在加载时间线…」；
 *   3. 收到过（哪怕空快照）→ 真正空态的「（暂无消息…）」（emptyText）。
 * 有磁盘缓存时时间线在挂载前已 hydrate（trunk 非空），直接进入正常渲染。
 */
const timelineLoading = computed(
  () => connected.value && !state.timelineArrivedOnce && state.trunk.length === 0,
);

// 空串占位 → 库回退到 locale 默认（输入消息，Enter 发送…）。
// 移动端（2026-10）：窄输入框里默认占位文本（303px）必然折行——即便库侧
// 已修「placeholder 撑高」，单行内也会被拦腰截断；且「Enter 发送 / Shift+
// Enter」在触屏键盘上本就不成立。移动端改用短占位。
const placeholder = computed(() => {
  if (!connected.value) {
    return isMobile.value ? '未连接到 Core…' : '未连接到 Core，暂时无法发送';
  }
  return isMobile.value ? '输入消息…' : '';
});

// ── 图片工具：压缩为 data URL（最长边 1600，优先 JPEG 0.85）──
// 多模态 API 按像素计 token，但请求体积由编码后大小决定：PNG 截图动辄数 MB，
// 直接塞进请求会让端点拒收整段请求。超过阈值就退化为 JPEG 并逐级缩小。
const MAX_ATTACHMENT_CHARS = 1_500_000;

function renderToDataUrl(img: HTMLImageElement, maxEdge: number, png: boolean): string {
  const scale = Math.min(1, maxEdge / Math.max(img.width, img.height));
  const w = Math.max(1, Math.round(img.width * scale));
  const h = Math.max(1, Math.round(img.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('canvas 不可用');
  ctx.drawImage(img, 0, 0, w, h);
  return canvas.toDataURL(png ? 'image/png' : 'image/jpeg', 0.85);
}

function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('读取文件失败'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('图片解码失败'));
      img.onload = () => {
        try {
          // PNG 只在编码前体积不大时才保留无损（保透明），否则一律 JPEG。
          const keepPng = file.type === 'image/png' && file.size <= MAX_ATTACHMENT_CHARS * 0.75;
          let edge = 1600;
          let data = renderToDataUrl(img, edge, keepPng);
          for (let i = 0; i < 3 && data.length > MAX_ATTACHMENT_CHARS; i++) {
            edge = Math.max(320, Math.round(edge * 0.65));
            data = renderToDataUrl(img, edge, false);
          }
          resolve(data);
        } catch (e) {
          reject(e);
        }
      };
      img.src = String(reader.result);
    };
    reader.readAsDataURL(file);
  });
}

/** 读成 base64（去掉 `data:...;base64,` 前缀）。 */
function readFileBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('读取文件失败'));
    reader.onload = () => {
      const result = String(reader.result ?? '');
      const marker = ';base64,';
      const at = result.indexOf(marker);
      resolve(at === -1 ? result : result.slice(at + marker.length));
    };
    reader.readAsDataURL(file);
  });
}

/**
 * 接收拖入 / 粘贴的文件：图片走预览，其余走文件附件。
 *
 * 超限的文件**逐个报告**而不是静默跳过：用户拖了 5 个文件、其中 1 个是
 * 100 MB 的视频时，"4 个成功"和"5 个成功但有一个永远是空的"是两种体验。
 */
async function addFiles(files: FileList | File[]) {
  const list = Array.from(files);
  const rejected: string[] = [];
  for (const file of list) {
    if (file.type.startsWith('image/')) {
      try {
        attachments.value.push(await fileToDataUrl(file));
      } catch {
        // 跳过无法解码的图片
      }
      continue;
    }
    if (file.size > MAX_PENDING_FILE_BYTES) {
      rejected.push(file.name);
      continue;
    }
    try {
      pendingFiles.value.push({
        name: file.name || 'file',
        size: file.size,
        data: await readFileBase64(file),
      });
    } catch {
      rejected.push(file.name);
    }
  }
  if (rejected.length) {
    pushToast(
      state,
      `文件过大或读取失败（上限 ${MAX_PENDING_FILE_BYTES / 1024 / 1024} MB）：${rejected.join('、')}`,
      'error',
    );
  }
}

function removeAttachment(index: number) {
  attachments.value.splice(index, 1);
}

function removePendingFile(index: number) {
  pendingFiles.value.splice(index, 1);
}

/** 人类可读体积（附件条展示用）。 */
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * 拖拽进入输入区。
 *
 * 只认 `Files`（外部文件拖入）：面板内部有 rail 卡片拖拽（`rail-drag`），
 * 不拦的话内部拖拽会被当成文件投放；反之亦然，所以两侧都判 `types`。
 */
function onFileDragEnter(event: DragEvent) {
  if (!event.dataTransfer?.types.includes('Files')) return;
  fileDragDepth += 1;
  fileDragActive.value = true;
}

function onFileDragOver(event: DragEvent) {
  if (!event.dataTransfer?.types.includes('Files')) return;
  // 必须 preventDefault：否则浏览器会用默认行为（导航到该文件）替换整页。
  event.preventDefault();
  event.dataTransfer.dropEffect = 'copy';
}

function onFileDragLeave() {
  fileDragDepth = Math.max(0, fileDragDepth - 1);
  if (fileDragDepth === 0) fileDragActive.value = false;
}

function onFileDrop(event: DragEvent) {
  const dropped = event.dataTransfer?.files;
  if (!dropped || dropped.length === 0) return;
  event.preventDefault();
  fileDragDepth = 0;
  fileDragActive.value = false;
  void addFiles(dropped);
}

function onPaste(event: ClipboardEvent) {
  const files = event.clipboardData?.files;
  if (files && files.length > 0) {
    event.preventDefault();
    void addFiles(files);
  }
}

// 发送：文本 + 图片 + 文件一起发出；发送后清空。
function onSend(content: string) {
  emit('send', content, attachments.value.slice(), pendingFiles.value.slice());
  attachments.value = [];
  pendingFiles.value = [];
}

// 消息是否带图（ChatMessage 类型无 images，扩展字段来自 chat-adapter）
// 消息图片：元素要么是可展示的 URL（Core 落盘图 `/media/<id>` 或遗留
// data URI），要么是空串（Core 侧"图片已省略"占位，保留数组长度以便计数）。
function imagesOf(message: ChatMessage): string[] {
  return (message as ChatMessageWithImages).images ?? [];
}

/**
 * 消息里已落盘的文件附件。
 *
 * 展示用：用户发过的文件在气泡里要看得见（否则刷新后只剩 agent 那边的路径，
 * 用户没法确认自己到底发了什么）。`error` 非空 = Core 没存下，照样显示，
 * 但标出来——静默消失比显示一个失败项糟糕得多。
 */
function filesOf(message: ChatMessage): IncomingFile[] {
  return (message as ChatMessageWithImages).files ?? [];
}

// 媒体引用地址：`/media/<id>` 附当前运行区域的 `?core=` 提示——Panel 后端
// 优先在该上游（SSH 隧道）拉取；本机媒体库命中路径不受影响（多一个查询
// 参数而已）。data URI 等其它形式原样返回。
//
// 前缀化必须在这一层做：`/media/<id>` 是 Core 落盘时写进**消息数据**的绝对
// 路径，历史记录里存的永远是 `/media/…`。子路径部署下浏览器要的是
// `/agent-panel/media/…`，改数据不现实，所以在这里翻译——它是全仓唯一渲染
// 媒体引用的出口。
function mediaSrc(img: string): string {
  if (!img.startsWith('/media/')) return img;
  const src = withBase(img);
  const core = state.activeRegion;
  if (!core) return src;
  return `${src}${src.includes('?') ? '&' : '?'}core=${encodeURIComponent(core)}`;
}
</script>

<template>
  <div
    ref="viewRootRef"
    class="chat-view"
    :class="{ 'chat-view--overlay-open': anyOverlayOpen, 'chat-view--tabs': tabsHeight > 0 }"
    @paste="onPaste"
  >
    <!-- 会话标签条（2026-11）：点选 = 切到该 (core, team, session)；`+` 打开
         已有的「会话」覆盖面板挑一个（不新增第二套选择器）。 -->
    <ChatTabs @select="onTabSelect" @create="openSessionsOverlay" />
    <!-- 上下文入口：输入框上方左侧，磨砂玻璃按钮 -->
    <div
      ref="entryRowRef"
      class="entry-row"
      @scroll.passive="syncEntryScroll"
      @pointerover="warmFromEvent"
      @focusin="warmFromEvent"
      @touchstart.passive="warmFromEvent"
    >
      <AgentSwitcher
        :active-team-id="props.activeTeamId ?? null"
        :session-id="props.sessionId"
        @select="(id, core) => emit('selectTeam', id, core)"
      />
      <!-- 配置当前 Agent：跳转到资源页并打开该 team 的配置编辑 -->
      <NeumorphismButton
        class="ctx-entry"
        variant="glass"
        shape="pill"
        :size="32"
        title="配置当前 Agent（系统提示词 / 能力白名单 / 禁用工具等）"
        data-overlay="config"
        @click="toggleOverlay('config')"
      >
        <PanelIcon class="ctx-entry__icon" name="gear" :size="14" />
        配置
      </NeumorphismButton>
      <NeumorphismButton
        v-if="contextAvailable"
        class="ctx-entry"
        variant="glass"
        shape="pill"
        :size="32"
        title="查看上下文占用"
        data-overlay="context"
        @click="toggleOverlay('context')"
      >
        <PanelIcon class="ctx-entry__icon" name="pie-chart" :size="14" />
        上下文
      </NeumorphismButton>
      <NeumorphismButton
        v-if="sessionSwitcherAvailable"
        class="ctx-entry"
        variant="glass"
        shape="pill"
        :size="32"
        title="切换会话（每个群/私聊独立上下文）"
        data-overlay="sessions"
        @click="toggleSessions()"
        @pointerenter="requestSessions(null)"
        @focusin="requestSessions(null)"
      >
        <PanelIcon class="ctx-entry__icon" name="message" :size="14" />
        会话
      </NeumorphismButton>
      <PanelExtensionEntries
        :team-id="props.activeTeamId ?? null"
        :session-id="props.sessionId"
        :inset="overlayInset"
        :ignore="entryRowRef"
        :host="viewRootRef"
        @changed="syncEntryScroll"
        @select-session="pickSession"
        @close="closeOverlay()"
      />
      <NeumorphismButton
        v-if="instanceAvailable"
        class="ctx-entry"
        variant="glass"
        shape="pill"
        :size="32"
        title="平台实例"
        data-overlay="instance"
        @click="toggleOverlay('instance')"
      >
        <PanelIcon class="ctx-entry__icon" name="cube" :size="14" />
        实例
      </NeumorphismButton>
      <!-- 「还有更多」提示（2026-10 v2）：仅在入口行可横滚且未滚到底时出现。
           叠在容器右端（sticky 右贴边，不随内容滚动），滚到底即消失。 -->
      <span
        v-if="entryScrollable && !entryAtEnd"
        class="entry-row__more"
        aria-hidden="true"
      >›</span>
    </div>

    <!-- 入口行覆盖面板（2026-10 统一）：除 Agent 切换外的七项共用
         `SessionOverlay` —— 几何 = 会话消息区的矩形、同一套玻璃外壳、点外面 /
         Esc 关闭；开关由单一 `entryOverlay` 驱动，因此**同一时刻只可能开一个**
         （唤起另一个自动关掉当前）。Agent 切换仍用锚定浮层（PanelPopover）。 -->
    <SessionOverlay
      :open="entryOverlay === 'sessions'"
      :inset="overlayInset"
      :ignore="entryRowRef"
      label="会话"
      @close="closeOverlay()"
    >
      <SessionSwitcher
        :active-team-id="props.activeTeamId ?? null"
        :active-session-id="props.sessionId"
        @select="pickSession"
      />
    </SessionOverlay>
    <SessionOverlay
      :open="entryOverlay === 'instance'"
      :inset="overlayInset"
      :ignore="entryRowRef"
      label="实例管理"
      @close="closeOverlay()"
    >
      <InstancePanel :team-id="props.activeTeamId ?? null" :core="state.activeRegion ?? null" />
    </SessionOverlay>
    <!-- 上下文占用：同一外壳（内容自带标题与分块列表，故外壳不加内边距）。 -->
    <SessionOverlay
      :open="entryOverlay === 'context'"
      :inset="overlayInset"
      :ignore="entryRowRef"
      :padded="false"
      label="上下文占用"
      @close="closeOverlay()"
    >
      <div class="ctx-pane">
        <div class="ctx-pane__head">
          <h3 class="ctx-pane__title">上下文占用</h3>
          <span class="ctx-pane__id">{{ props.activeTeamId ?? 'default' }}</span>
        </div>
        <div class="ctx-pane__body">
          <ContextView
            :team-id="props.activeTeamId ?? null"
            :session-id="props.sessionId"
            :core="state.activeRegion ?? null"
          />
        </div>
      </div>
    </SessionOverlay>
    <!-- 消息列表：flex:1，滚动区独立（2026-10-13 起自组——原 ChatTray 组装件
         解散，吸底行为改直用 headless useChatScroll）。
         行模型由面板自组：连续工作条目（工具调用 + 思考 + 子代理完成）合并
         为一排小圆角矩形 chip（WorkRunGroup），其余消息逐条 MessageItem。 -->
    <div class="chat-view__tray">
      <div
        ref="listRef"
        class="chat-view__list"
        role="log"
        aria-live="polite"
        @scroll="handleScroll"
      >
      <div v-if="messageRows.length === 0" class="chat-view__empty">
        <template v-if="!connected">
          <NeumorphismSpinner :size="28" />
          <span>正在连接 Core…</span>
        </template>
        <template v-else-if="timelineLoading">
          <NeumorphismSpinner :size="28" />
          <span>正在加载时间线…</span>
        </template>
        <span v-else>{{ emptyText }}</span>
      </div>
      <!-- 渲染窗口入口（2026-10 P0）：消息只渲染尾部 200 行，更早的按需
           扩窗——全量 v-for 是"越用越卡"的主因（见 setup 里的实测表）。 -->
      <div v-if="showEarlier" class="chat-view__earlier">
        <button
          type="button"
          class="chat-view__earlier-btn"
          data-testid="chat-load-earlier"
          @click="loadEarlier"
        >
          {{ earlierLabel }}
        </button>
      </div>
      <template v-for="row in messageRows" :key="rowKey(row)">
        <!-- v-memo：行对象引用不变（= 该行内容未变，见 setup 里的 rowCache）时
             连 vnode 都不再创建——流式 delta 只 patch 真正变化的那一行。 -->
        <WorkRunGroup
          v-if="row.kind === 'work-group'"
          v-memo="[row]"
          :items="row.items"
          class="chat-view__item"
          @download="downloadMedia"
        />
        <!-- 内嵌工具卡片（2026-12）：扩展认领的工具调用在对话流里直接渲染成
             一张卡片（不弹覆盖层）。壳只传"这次工具调用 + 身份上下文"，内容
             由扩展组件自己画。 -->
        <template v-else-if="row.kind === 'inline-tool'">
          <div
            v-memo="[row]"
            class="chat-view__item chat-view__item--inline"
            :class="{ 'chat-view__item--enter': row.message.animate }"
          >
            <component
              :is="row.component"
              :tool="row.tool"
              :session-id="props.sessionId"
              :team-id="props.activeTeamId ?? null"
              :core="state.activeRegion ?? null"
            />
          </div>
        </template>
        <template v-else-if="row.kind === 'single'">
          <div
            v-memo="[row]"
            class="chat-view__item chat-view__item--msg"
            :class="{ 'chat-view__item--enter': (row.message as ChatMessageWithImages).animate }"
            :data-archive-boundary="(row.message as ChatMessageWithImages).archive || undefined"
          >
            <div v-if="imagesOf(row.message).length" class="chat-view__images">
              <template v-for="(img, i) in imagesOf(row.message)" :key="i">
                <!-- 可展示项：Core 落盘图的 /media/<id> 引用（同源、懒加载、
                     强缓存）或遗留的 data URI。省略项（空串）计数占位。 -->
                <img
                  v-if="img"
                  :src="mediaSrc(img)"
                  class="chat-view__image"
                  alt=""
                  loading="lazy"
                  decoding="async"
                />
                <span v-else class="chat-view__image-elided" title="图片数据过大，已省略">
                  图片已省略
                </span>
              </template>
            </div>
            <div v-if="filesOf(row.message).length" class="chat-view__sent-files">
              <div
                v-for="(f, i) in filesOf(row.message)"
                :key="`${f.name}-${i}`"
                class="chat-view__sent-file"
                :class="{ 'chat-view__sent-file--failed': !f.path }"
                :title="f.path ?? f.error ?? ''"
              >
                <PanelIcon name="file" size="xs" />
                <span class="chat-view__sent-file-name">{{ f.name }}</span>
                <span class="chat-view__sent-file-size">
                  {{ f.path ? formatBytes(f.size) : (f.error ?? '未保存') }}
                </span>
              </div>
            </div>
            <MessageItem
              :message="row.message"
              :format-time="formatTime"
              :archive-expanded="archiveDepth > 0"
              :archive-has-older="historyState?.hasOlder === true"
              :archive-unavailable="historyState?.olderUnavailable === true"
              @expand-archive="expandArchive"
              @collapse-archive="collapseArchive"
              @doc-link="handleDocLink"
            />
          </div>
        </template>
      </template>
      </div>
      <!-- 「回到底部」：离开底部时浮现（信号来自 useChatScroll；落位与
           隐藏规则见样式区——避开悬浮输入区与右侧栏卡片）。 -->
      <button
        v-if="showJumpButton"
        type="button"
        class="chat-view__jump"
        aria-label="跳转到最新消息"
        title="跳转到最新消息"
        @click="scrollToBottom()"
      >
        <PanelIcon name="arrow-down" :size="16" />
      </button>
    </div>

    <!-- Agent 配置：外壳由组件内部的 `SessionOverlay` 提供（与其它七项同一套
         几何 / 玻璃 / 关闭语义），内容自带头部与表单 padding。 -->
    <AgentConfigModal
      v-if="entryOverlay === 'config' && configTeam"
      :team="configTeam"
      :session-id="props.sessionId"
      :effective-api="apiEffective"
      :inset="overlayInset"
      @close="closeOverlay()"
    />

    <!-- 双侧边栏（2026-09-24）：左右各一列卡片栈，卡片可在两列之间拖动
         （机制与动画见 ../rail-drag.ts；列显隐：该列**登记**过卡片或拖动中
         ——判据是登记而非「可见」，见上方 leftRailVisible 的注释）。
         列的进出走 Transition（opacity + 侧向轻移，仅 transform/opacity）：
         拖动中出现的投放区**不做入场过渡**（`.chat-rail--dropzone` 覆盖为
         `transition: none`）——落点命中读的是列矩形，动画位移会让命中飘。 -->
    <Transition name="chat-rail">
      <aside
        v-if="leftRailVisible"
        class="chat-rail chat-rail--left"
        :class="{ 'chat-rail--dropzone': railDragEngaged }"
      >
        <PanelSidebar
          side="left"
          :team-id="props.activeTeamId ?? null"
          @open-shell-detail="(id, core) => emit('openShellDetail', id, core)"
        />
      </aside>
    </Transition>
    <Transition name="chat-rail">
      <aside
        v-if="rightRailVisible"
        class="chat-rail chat-rail--right"
        :class="{ 'chat-rail--dropzone': railDragEngaged }"
      >
        <PanelSidebar
          side="right"
          :team-id="props.activeTeamId ?? null"
          @open-shell-detail="(id, core) => emit('openShellDetail', id, core)"
        />
      </aside>
    </Transition>

    <!-- 侧栏收起/展开把手（2026-11）。
         为什么必须是**列外**的独立元素：收起的列整块不渲染（`v-if` 为假），
         列内的任何按钮都跟着消失——没有它，用户收起后就没有任何入口能展开，
         这个功能等于单向不可逆。
         位置：展开时贴列的内侧边缘（`left/right: railWidthPx`，正好是
         列与正文的分界线）；收起时贴视口边缘（`0`）。纵向居中、14×64px 的
         窄条——只在自身矩形内接管指针，不挡正文的点击与拖选。
         拖动中不渲染（见 leftRailToggle 的注释）。 -->
    <button
      v-if="leftRailToggle"
      type="button"
      class="rail-toggle rail-toggle--left"
      :class="{ 'rail-toggle--collapsed': isRailCollapsed('left') }"
      :aria-label="isRailCollapsed('left') ? '展开左侧栏' : '收起左侧栏'"
      :aria-expanded="!isRailCollapsed('left')"
      :title="isRailCollapsed('left') ? '展开左侧栏' : '收起左侧栏'"
      data-rail-toggle="left"
      @click="toggleRailCollapsed('left')"
    >
      <!-- 12px 微图标：线宽取 2.5（§8 的微图标补偿档），与原来内联的 2.5 一致。 -->
      <PanelIcon
        :name="isRailCollapsed('left') ? 'chevron-right' : 'chevron-left'"
        :size="12"
        :stroke-width="2.5"
      />
    </button>
    <button
      v-if="rightRailToggle"
      type="button"
      class="rail-toggle rail-toggle--right"
      :class="{ 'rail-toggle--collapsed': isRailCollapsed('right') }"
      :aria-label="isRailCollapsed('right') ? '展开右侧栏' : '收起右侧栏'"
      :aria-expanded="!isRailCollapsed('right')"
      :title="isRailCollapsed('right') ? '展开右侧栏' : '收起右侧栏'"
      data-rail-toggle="right"
      @click="toggleRailCollapsed('right')"
    >
      <PanelIcon
        :name="isRailCollapsed('right') ? 'chevron-left' : 'chevron-right'"
        :size="12"
        :stroke-width="2.5"
      />
    </button>

    <!-- 拖动拖影：跟随指针的卡片缩影（Teleport 到 body，fixed 定位） -->
    <RailDragGhost />
    <!-- 卡片抽屉（竖屏移动端，2026-10）：双侧边栏在窄屏隐藏（压死正文），
         卡片改经顶栏「卡片」按钮打开的底部 Drawer 访问——复用 PanelSidebar
         （门控/排序/工作区绑定全继承）。仅移动端渲染，桌面零影响。 -->
    <NeumorphismDrawer
      v-if="isMobile"
      v-model="mobileCardsDrawerOpen"
      position="bottom"
      title="信息卡片"
      width="78%"
    >
      <div class="mobile-cards">
        <PanelSidebar
          v-if="railHasCards('left')"
          side="left"
          :drag-enabled="false"
          :team-id="props.activeTeamId ?? null"
          @open-shell-detail="(id, core) => emit('openShellDetail', id, core)"
        />
        <PanelSidebar
          v-if="railHasCards('right')"
          side="right"
          :drag-enabled="false"
          :team-id="props.activeTeamId ?? null"
          @open-shell-detail="(id, core) => emit('openShellDetail', id, core)"
        />
        <p v-if="!railHasCards('left') && !railHasCards('right')" class="mobile-cards__empty">
          （当前无可见卡片）
        </p>
      </div>
    </NeumorphismDrawer>

    <!-- 输入区：作为 flex 子项固定占位（不遮挡消息），视觉上悬浮。
         选区监听（2026-11）：**不再挂 focusin** —— 聚焦本身不产生大面积重绘，
         而原实现会在点击时把毛玻璃瞬间换成实色（`backdrop-filter` 的开关不在
         库卡片的 transition 列表里，底色却要 0.5s 渐变，中间那半秒就是用户
         看到的闪烁）。真正需要降级的是**拖选文字**，由这里的 `select`
         （textarea 内选区）与 document 的 `selectionchange`（消息区拖选）
         共同覆盖；`focusout` 只用于失焦时的恢复兜底。 -->
    <div
      ref="composerFloatRef"
      class="chat-composer-float"
      :class="{
        'chat-composer-float--busy': composerBusy,
        'chat-composer-float--clipped': composerClip !== 'none',
        // 键盘抬起 = 屏幕下角让位给键盘，底部留白随之归零（见 --composer-bottom-gap）
        'chat-composer-float--keyboard': keyboardVisible,
        // 拖入文件时高亮（见下方 --drop 样式）
        'chat-composer-float--drop': fileDragActive,
      }"
      :style="composerStyle"
      @select="onComposerSelect"
      @focusout="onComposerBlur"
      @dragenter.prevent="onFileDragEnter"
      @dragover="onFileDragOver"
      @dragleave="onFileDragLeave"
      @drop="onFileDrop"
    >
      <!-- 投影补层（只在移动端 clip 生效时显示）：见下方 __halo 的样式注释 ——
           `clip-path` 会把卡片**自身**的外阴影一起裁掉，手机上的悬浮观感只能
           由这一层（未裁剪的兄弟节点 + blur）补出来。桌面没有 clip，卡片自带
           的 float 环境投影已经够，这层 display:none 避免双重阴影。 -->
      <div class="chat-composer-float__halo" aria-hidden="true"></div>
      <!-- 卡片本体：ui-frame NeumorphismCard **glass="float"**（悬浮档）——
           材质（半透明 + backdrop blur）+ 向外环境投影（`0 4px 16px` +
           `0 2px 4px`）都由库提供，视觉上是一块浮在消息之上的磨砂托盘。
           内层 __body 只做 padding 与内容排布。 -->
      <!-- 轮廓交给库卡片（2026-10）：
           · 移动端 → `clip-path`：设备屏角的**偏移曲线**（下角贴屏角、上角吃剩余
             高度），由 composerOutline 算好后原样传入；
            · 桌面/直角屏 → `squircle="2.5"`：卡片按自己生效的 border-radius 生成
             等半径超椭圆（圆弧贴超椭圆会在 45° 附近错位）。
           两者都由 ui-frame 落地，面板不再自己写 clip-path。 -->
      <NeumorphismCard
        class="chat-composer-float__card"
        glass="float"
        :squircle="composerClip === 'none' ? 2.5 : false"
        :clip-path="composerClip === 'none' ? undefined : composerClip"
        no-padding
      >
        <div class="chat-composer-float__body">
          <!-- 待发送图片预览 -->
          <div v-if="attachments.length" class="chat-view__attachments">
            <div v-for="(img, i) in attachments" :key="i" class="chat-view__attach">
              <img :src="img" class="chat-view__attach-img" alt="" />
              <button
                class="chat-view__attach-remove"
                title="移除"
                aria-label="移除图片"
                @click="removeAttachment(i)"
              >
                <PanelIcon name="close" size="xs" />
              </button>
            </div>
          </div>
          <!-- 待发送文件：只显示名字与体积（不预览内容——可能是 PDF/zip/源码）。
               文件名来自浏览器，Core 落盘前会再消毒一次。 -->
          <div v-if="pendingFiles.length" class="chat-view__files">
            <div v-for="(f, i) in pendingFiles" :key="`${f.name}-${i}`" class="chat-view__file">
              <PanelIcon name="file" size="xs" />
              <span class="chat-view__file-name" :title="f.name">{{ f.name }}</span>
              <span class="chat-view__file-size">{{ formatBytes(f.size) }}</span>
              <button
                class="chat-view__file-remove"
                title="移除"
                aria-label="移除文件"
                @click="removePendingFile(i)"
              >
                <PanelIcon name="close" size="xs" />
              </button>
            </div>
          </div>
          <!-- 契约：ChatComposer 提供 #actions 插槽时*替换*渲染默认发送按钮，
               因此必须自己渲染 submit 按钮；删除该插槽会恢复库默认发送按钮。 -->
          <!-- focus-effect="glow"：聚焦时主色光从输入槽**内部**亮起
               （`inset 0 0 18px` 光晕 + 1px 内描边，抑制默认外环）——这是
               ui-frame 自带的内辉光实现，不在面板侧手写 box-shadow。
               卡片本身用 glass="pressed"（另一处库实现）：常态就是内凹的
               内辉光/内阴影质感，聚焦时再叠一层主色内光。 -->
          <ChatComposer
            v-model="input"
            :disabled="!connected"
            :cancelable="false"
            :rows="1"
            :placeholder="placeholder"
            focus-effect="glow"
            @send="onSend"
            @cancel="emit('cancel')"
          >
            <template #actions="{ submit, canSubmit }">
              <!-- 取消任务（2026-12 用户要求）：文字省略，改图标。
                   原来「取消任务」四个字把按钮撑到 ~90px 宽，busy 时和
                   attach / send 挤在同一行 —— 窄屏上文本域被压掉一大截。
                   图标是 `square`（停止方块）；语义靠 aria-label / title 兜住。 -->
              <NeumorphismButton
                v-if="busy"
                class="chat-view__cancel"
                :size="32"
                variant="glass"
                title="取消任务"
                aria-label="取消任务"
                @click="emit('cancel')"
              >
                <PanelIcon class="chat-view__icon" name="square" :size="16" />
              </NeumorphismButton>
              <!-- 附件入口（2026-11）：**不再**限定 `accept="image/*"`。
                   只收图片的那版对用户是"没有文件入口"——看不到按钮能选 PDF，
                   就只能靠拖拽，而拖拽没有任何视觉提示。选中的文件由
                   `addFiles` 按 MIME 分流：图片进多模态，其余落盘成路径。 -->
              <NeumorphismButton
                class="chat-view__attach-btn"
                :size="32"
                variant="glass"
                title="添加附件：文件或图片（也可直接拖入、或粘贴截图）"
                aria-label="添加附件"
                @click="fileInput?.click()"
              >
                <PanelIcon class="chat-view__icon" name="paperclip" :size="16" />
              </NeumorphismButton>
              <input
                ref="fileInput"
                type="file"
                multiple
                class="chat-view__file-input"
                @change="
                  (e) => {
                    const el = e.target as HTMLInputElement;
                    if (el.files?.length) void addFiles(el.files);
                    el.value = '';
                  }
                "
              />
              <!-- 发送（2026-12 用户要求）：文字省略，只留图标。
                   原来「图标 + 发送」是内联胶囊（padding 0 14px），现在与
                   附件按钮同形：方形、宽 = 高 = --chat-control-h。 -->
              <NeumorphismButton
                class="chat-view__send"
                :size="32"
                variant="raised"
                :disabled="!canSubmit"
                title="发送（Enter）"
                aria-label="发送"
                @click="submit"
              >
                <PanelIcon class="chat-view__icon" name="send" :size="16" />
              </NeumorphismButton>
            </template>
          </ChatComposer>
          <!-- 状态行（2026-10）：取代入口行的浮条。贴在文本域/操作行**下方**、
               玻璃层内——它描述的是「这次输入会得到什么响应」，属于输入区自己
               的状态，而不是入口行（导航/配置）的一部分。
               行本身常驻（API 徽标总在）；相位文案变化时读屏器会播报，
               但不会打断用户正在输入的内容（live region 只包相位文案）。 -->
          <div v-if="apiLabel || activityText" class="chat-status">
            <!-- 左：当前会话生效的 provider / model。**常显**（不随忙碌消失）——
                 用户要"随时能看出这条回答是哪个 API 产出的"。三层来源（会话
                 覆盖 / agent 的 api_profile / 全局 active_api）取最靠前的一层
                 ——即本会话实际生效者，见 setup 里的 `apiEffective`。 -->
            <!-- 只读展示：可编辑入口在右侧边栏「当前会话」卡片上（见
                 `SessionContextCard`）。输入区这行是"这次输入会得到什么响应"的
                 状态提示，不放配置动作。 -->
            <span v-if="apiLabel" class="chat-status__api" :title="apiStatusTitle">{{ apiLabel }}</span>
            <!-- 右：相位文案，仅忙碌时存在。live region 只包这一段——API 名是
                 静态信息，重复播报只会吵。 -->
            <span v-if="activityText" class="chat-status__live" role="status" aria-live="polite">
              <span class="chat-status__spinner" aria-hidden="true" />
              <span class="chat-status__text">{{ activityText }}</span>
            </span>
          </div>
        </div>
      </NeumorphismCard>
    </div>
  </div>
</template>

<style scoped>
/*
 * 布局契约（有对应测试，改动需同步更新 src/components/ChatView.test.ts）：
 * 1. .chat-view 是纵向 flex 容器 + position:relative（定位上下文）；
 * 2. .chat-view__list（2026-10-13 起自身即滚动区——原 ChatTray 组装件解散）
 *    flex:1 + min-height:0 + overflow-y:auto，内容可滚动到输入框之下
 *    （输入框悬浮在上层，毛玻璃透出下层消息）；底部 padding-bottom 在
 *    滚动区内部预留输入框高度，保证最后一条消息仍可滚出可见；
 * 3. .chat-composer-float position:absolute 固定于底部（吸底悬浮），
 *    z-index 高于消息列表；半透明毛玻璃背景透出滚过的消息。
 */
.chat-view {
  position: relative;
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}

/* 双侧边栏（2026-09-24）：会话视图左右两侧的常驻悬浮区（透明容器）；
   卡片本体是 RailStack 里的悬浮圆角矩形（毛玻璃）。
   空列仅在拖动中出现（作为投放区），因此平时只剩有卡片的列。 */
.chat-rail {
  position: absolute;
  /* 标签条占位：有标签时侧栏整体下移，避免卡片被标签条压住（两者都在
     会话视图顶部，侧栏是绝对定位、不参与 flex 布局）。 */
  top: v-bind(tabsTop);
  /* 下界统一让出入口行（底部功能条）：入口行高 37px（实测，由按钮尺寸决定）
     + 8px 间隙 = `RAIL_ENTRY_GAP`。**与覆盖面板的 `overlayInset.bottom` 同源**
     ——会话区覆盖面板的上下边界要对齐侧栏，所以两处都读这一个常量。 */
  bottom: calc(v-bind(entryBottom) + v-bind(railEntryGap));
  z-index: 4;
  /* 列宽：与把手定位同一事实源（`RAIL_WIDTH`）。此前这里写死 324px，
     而把手要贴在这个宽度上——两处数字各写一遍，改一处就会错位。 */
  width: v-bind(railWidthPx);
  display: flex;
  flex-direction: column;
}
.chat-rail--left {
  left: 0;
}
.chat-rail--right {
  right: 0;
}
.chat-rail > :deep(.rail-stack) {
  flex: 1;
  min-height: 0;
}
/* 列开合过渡（Transition 注入的类）：只动 opacity/transform（可合成） */
.chat-rail-enter-active,
.chat-rail-leave-active {
  transition:
    opacity 0.2s ease-out,
    transform 0.2s cubic-bezier(0.22, 0.61, 0.36, 1);
}
.chat-rail-enter-from,
.chat-rail-leave-to {
  opacity: 0;
}
.chat-rail--left.chat-rail-enter-from,
.chat-rail--left.chat-rail-leave-to {
  transform: translateX(-12px);
}
.chat-rail--right.chat-rail-enter-from,
.chat-rail--right.chat-rail-leave-to {
  transform: translateX(12px);
}
/* 拖动中：列是投放区，必须即时出现/消失（不做位移，落点命中才准） */
.chat-rail--dropzone.chat-rail-enter-active,
.chat-rail--dropzone.chat-rail-leave-active {
  transition: none;
}
/* 减少动态效果：列进出直接切换 */
@media (prefers-reduced-motion: reduce) {
  .chat-rail-enter-active,
  .chat-rail-leave-active {
    transition: none;
  }
}

/* 拖动中：投放区提示（列内空态另有虚线框，见 RailStack） */
.chat-rail--dropzone > :deep(.rail-stack) {
  border-radius: 24px;
  background: color-mix(in srgb, var(--panel-accent) 5%, transparent);
  outline: 1px dashed color-mix(in srgb, var(--panel-accent) 28%, transparent);
  outline-offset: -4px;
}

/* ── 侧栏收起/展开把手（2026-11）────────────────────────────────────────
   形态：14×64 的窄条，纵向居中，贴着"列与正文的分界线"。
   - **展开态**：贴在列的内侧边缘（`left/right: 列宽`），淡到 35% 不抢注意力；
   - **收起态**：贴到视口边缘（`0`），对比度提高、加一点底色——此刻它是
     该列**唯一**的入口，必须一眼可见；
   - 宽度只有 14px 且纵向只有 64px：正文的点击与跨行拖选几乎不受影响
     （拖选是水平方向的长距离动作，14px 的竖直窄条挡不住）。
   层级 5：高于两列（4）与消息区，低于覆盖面板（6）与入口行（7）——
   面板打开时把手被盖住是可接受的（关掉面板即可回来），而把手压在面板
   内容上会真的挡住东西。 */
.rail-toggle {
  position: absolute;
  top: 50%;
  transform: translateY(-50%);
  z-index: 5;
  width: 14px;
  height: 64px;
  padding: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  border: 1px solid transparent;
  background: transparent;
  color: var(--nm-text-secondary);
  cursor: pointer;
  opacity: 0.35;
  transition:
    opacity 0.18s ease,
    background-color 0.18s ease,
    border-color 0.18s ease;
}
/* 左列：展开贴在列的内侧边缘，收起贴左边缘。圆角朝正文一侧。 */
.rail-toggle--left {
  left: v-bind(railWidthPx);
  border-radius: 0 8px 8px 0;
}
.rail-toggle--left.rail-toggle--collapsed {
  left: 0;
}
/* 右列：镜像。 */
.rail-toggle--right {
  right: v-bind(railWidthPx);
  border-radius: 8px 0 0 8px;
}
.rail-toggle--right.rail-toggle--collapsed {
  right: 0;
}
/* 收起态：这是该列的唯一入口，给足可见性（底色 + 边框 + 高对比）。 */
.rail-toggle--collapsed {
  opacity: 0.9;
  background: var(--nm-surface-color);
  border-color: var(--panel-glass-border);
  color: var(--nm-text-primary);
  box-shadow: var(--panel-glass-shadow-md);
}
/* 悬停：无论哪一态都提升到全不透明（它有明确的动作语义）。 */
.rail-toggle:hover,
.rail-toggle:focus-visible {
  opacity: 1;
}
.rail-toggle:focus-visible {
  outline: 2px solid var(--panel-accent);
  outline-offset: 1px;
}
/* 减少动态效果：不做过渡（与列进出同口径）。 */
@media (prefers-reduced-motion: reduce) {
  .rail-toggle {
    transition: none;
  }
}
/* 触屏（无 hover）：常驻可见，否则 35% 透明度在手指下几乎点不到。 */
@media (hover: none) {
  .rail-toggle {
    opacity: 0.85;
  }
}

/* 托盘包装（2026-10-13）：跳转钮的定位上下文（原 ChatTray 根元素的职责）。 */
.chat-view__tray {
  position: relative;
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

/* 滚动区（2026-10-13 起本元素自身即滚动区——原 ChatTray 组装件解散，
   滚动井视觉 / 吸底行为（headless useChatScroll）/ 跳转钮全部自组）。
   预留空间加在滚动区*内部*——外层 padding 会压缩滚动高度，消息将永远
   无法滚到输入框后方；滚动区自身延伸到输入框后方，消息才能从毛玻璃
   底下划过。滚动井：凹陷背景（--nm-chat-tray-bg + inset 阴影）。 */
.chat-view__list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  background-color: var(--nm-chat-tray-bg);
  box-shadow:
    inset 2px 2px 6px var(--nm-shadow-dark),
    inset -2px -2px 6px var(--nm-shadow-light);
  scrollbar-width: thin;
  scrollbar-color: var(--nm-neutral-300) transparent;

  /* 预留：
     - 底部：按输入框最大高度(5行,约156px) + 边距(12px) + 松量；
     - 左右：侧栏列宽 **+ 与窗口的净距**（`CHAT_SIDE_GAP`，与输入区外框
       落在同一条竖线上；无侧栏时就是那 12px——此前是 0，气泡贴着窗口边缘
       出血，而输入区缩进 12px，一眼就看得出错位）。拖动中留白不跟随，
       避免落位时行宽二次跳变。

     行距（2026-09-28 紧凑化）：库默认 12px 对"工作行"（推理块 / 工具行）
     过宽——一回合里推理与工具交替十几次，屏幕被空白吃掉。改为 6px：
     消息气泡用 .chat-view__item--msg 的 3px 边距补回呼吸（气泡间仍约 12px），
     工作行保持 6px 紧排；推理块/工具行自身不再带外边距。 */
  gap: 6px;
  /* 上下 18px；左右由下面两条 v-bind 覆盖（这里的 var 只是兜底，恒被覆盖）。 */
  padding: 18px var(--nm-spacing-md);
  /* 底部留白 = 输入区顶边 + 入口行高(+8 净距)，**与入口行/侧栏/覆盖面板
     同一个事实源**（`entryBottom` 由 ResizeObserver 实测输入区高度写入，
     `railEntryGap` = 入口行 37 + 8）。
     2026-11 修复：此前是写死常量（桌面 190 / 移动 165）。输入区有
     `max-height: calc(8em + 20px)`（5 行 ≈ 215 卡片），草稿超过 3 行时
     卡片比常量高 50~60px —— 最后 1~2 条消息永久被压在卡片下方，
     `scrollToBottom()` 也停在"被盖住"的位置（滚到底就是遮挡区）。
     改成派生量后，卡片长高留白同步长高。手感上与旧常量等价：
     桌面 144+45≈189、移动 115+45≈160，正是原来那两个值。 */
  padding-bottom: calc(v-bind(entryBottom) + v-bind(railEntryGap));
  padding-left: v-bind(trayPadLeft);
  padding-right: v-bind(trayPadRight);
  transition: padding 0.24s cubic-bezier(0.22, 0.61, 0.36, 1);
}

/* 消息气泡（用户/Agent/系统/分支合并）：在 6px 容器间距上补 3px 边距，
   与旧版 12px 行距等效；工作行不受影响。 */
.chat-view__item--msg {
  margin: 3px 0;
  /* flex 列容器：让 MessageItem 内气泡的 `align-self`（库语义）生效——
     user 靠右 / agent 靠左 / system 居中，且短消息贴内容、长消息随列宽伸展
     （2026-09-30 修复：此前为 block，对齐失效导致全部左对齐固定宽）。 */
  display: flex;
  flex-direction: column;
}

/* 内嵌工具卡片（2026-12）：扩展认领的工具调用在对话流里直接成为一张卡片。
   与 agent 消息同侧（靠左）、宽度随内容（上限 = 消息列的 88%，与气泡同口径）——
   它不是气泡所以宽度由内容决定，短卡片不该被拉满整列。 */
.chat-view__item--inline {
  margin: 3px 0;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  max-width: 88%;
}

/* 空态占位（行模型自组后由面板提供）；加载三态：转圈 + 文案垂直堆叠 */
.chat-view__empty {
  margin: auto;
  padding: 24px;
  color: var(--nm-text-placeholder);
  font-size: var(--nm-font-sm);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
}

/* 渲染窗口入口（2026-10 P0）：只渲染尾部 200 行，更早的按需扩窗。
   轻量文字按钮——它不是主操作，不该抢视觉（与吸底/跳转钮的分量区分）。 */
.chat-view__earlier {
  display: flex;
  justify-content: center;
  padding: var(--nm-spacing-sm) 0;
}
.chat-view__earlier-btn {
  border: none;
  background: transparent;
  color: var(--nm-text-secondary);
  font-size: var(--nm-font-sm);
  cursor: pointer;
  padding: var(--nm-spacing-2xs) var(--nm-spacing-sm);
  border-radius: var(--nm-border-radius-xs);
}
.chat-view__earlier-btn:hover {
  color: var(--nm-text-primary);
  background-color: var(--nm-surface-raised);
}

/* 吸底悬浮输入区：absolute 脱离文档流，盖在消息列表之上。
   结构（2026-10）：
     __halo  投影补层（仅移动端 clip 生效时启用）
     __card  NeumorphismCard glass="float" —— 材质/圆角/向外环境投影全归它
             （悬浮观感）
     __body  内层：只做 padding 与内容排布
   桌面走卡片自己的 border-radius；移动端走 JS 算的 clip-path 超椭圆轮廓。

   投影为什么需要一个额外的兄弟层：clip-path 会把元素**自身向外的**
   box-shadow 整块裁掉，而移动端卡片必须挂超椭圆 clip —— 手机上的悬浮投影
   只能由 __halo（未裁剪 + blur）补，桌面则关掉它避免双重阴影。 */
.chat-composer-float {
  /* 输入行几何单一事实来源（圆角/高度都从这里派生）：
     - --chat-field-font：输入框实际字号（桌面 14px；移动端/iOS 16px，
       见窄屏段与 iOS 段）。取消/附件/发送三颗控件高度必须与「初始 1 行
       输入框内框」等高 —— 字号一变，高度跟着算，不再各自抄死 42px。
     - 圆角同心：外框 24px、padding 12px → 内框/按钮 12px（桌面口径）。 */
  --chat-field-font: var(--nm-field-font-md, 14px);
  --chat-control-h: calc(
    var(--nm-field-padding-y-md, 10px) * 2 + var(--chat-field-font) * 1.6
  );
  /* 圆角同心的单一事实来源（2026-10 二次修正）：
     外框圆角 R、内边距 P、边框 B → 内层圆角必须取 R − P − B。
     此前只减 P（漏了 1px 边框），内外角心相差 1px，角上间隙比边上宽 1px
     —— 这就是"输入框圆角跟外框不平行"的直接原因。三者都提成变量后，
     公式只写一次，改任何一个数内层自动跟随。 */
  --composer-radius: 24px;
  --composer-padding: 12px;
  /* 卡片自带 1px 内高光边（`--nm-glass-border-opacity`），不再有独立的描边层
     —— 设 0 让「内层圆角 = 外框 − padding − border」与「静止条高」两条派生
     公式仍成立（卡片高度 = 内容 + 2×padding）。 */
  --composer-border: 0px;
  /* 状态行高度：常驻行与忙碌行同高，同时是 API 徽标的 line-height
     （盒子铺满行高 → 徽标下边缘 = 行下边缘，三处等距的 ③ 才成立）。 */
  --chat-status-h: 17px;
  /* 贴角区半径：移动端由 JS 写成「R屏角 − 留白」（超椭圆口径）；
     桌面/直角屏没有贴角区，等于外框半径，公式退化成原来的 R−P−B。 */
  --composer-corner-r: var(--composer-radius);
  --composer-inner-radius: max(
    0px,
    calc(var(--composer-corner-r) - var(--composer-padding) - var(--composer-border))
  );
  position: absolute;
  /* 左右与窗口边框的净距 —— 会话区内容的**统一左边线**（2026-11）。
     消息区的左右内边距读同一个常量（`CHAT_SIDE_GAP`，见 setup 的说明），
     于是气泡边缘、输入区外框落在同一条竖线上。两处都走 `v-bind` 而不是
     各写 12px：改一处漏一处，就是"输入区缩进 12、气泡缩进 0"那种错位。 */
  left: v-bind(chatSideGapPx);
  right: v-bind(chatSideGapPx);
  bottom: v-bind(chatSideGapPx);
  z-index: 5;
  /* 外层只剩"定位 + 尺寸"，自己没有形状（背景/描边/裁剪都在子层）。
     必须让命中穿透，否则它那圈**矩形**会在角部拦住点击（消息列表、
     跳过按钮等），而视觉上那里是空的。可交互性由子层按各自形状恢复。 */
  pointer-events: none;
}

/* 投影补层（2026-10 用户要求输入区「悬浮」）——
   为什么非要独立的兄弟层：卡片用 `glass="float"`，它的悬浮感来自**向外的**
   box-shadow；而移动端为了贴 iPhone 超椭圆屏角给卡片挂了 `clip-path`，
   clip 裁的是元素**整个渲染结果**，连同自己的外阴影一起裁掉（实测：注入
   6px 外投影红环，clip 生效时只剩 955 个红像素、关掉 clip 是 47939 —— 差 50 倍）。
   所以手机上的投影必须画在**未被裁剪**的兄弟节点上：本层只做 `filter: blur`
   负责柔化，形状交给两个伪元素的 clip-path（与卡片同一轮廓）。
   本层绝不能挂 backdrop-filter：`filter` 会创建新的 backdrop root，卡片的
   毛玻璃会失效。
   桌面（无 clip）不启用 —— 卡片自带的 float 投影已经够，叠一层就是双重阴影。

   ## 为什么是**两层**（2026-10 用户报「边框有点下宽上窄」）

   单层 + `translateY(12px)` 是「光从上方来」的写法，但它有两个副作用，实测
   把卡片的上/下观感拉开到 3.6 倍（中线灰度、相对无投影对照的暗化积分）：

     ① 底部只有 12px 可用（间距 = 屏宽 3%），而位移 12 + 模糊 16 = 28px，
        影子**被视口硬切**——底边挂一条又浓又硬的暗带（峰值 Δ29）；
     ② 卡片背景是 65% 半透明 + backdrop-filter，影子不只是外阴影，还透过
        玻璃把**卡片内部**的下半区压暗（内部 Δ13 vs 顶部 Δ8）。

   于是顶边是「一条细亮线 + 几乎没有影子」，底边是「亮线 + 浓暗带」，读起来
   就是「下宽上窄」——而 clip-path 折线的镜像偏差其实是 0.00px（几何无辜）。

   改成两层后（本文件下方 `::before` 环境层 + `::after` 落地层）：
     顶峰值 Δ18 / 底峰值 Δ21（1.2×，原 2.2×）、暗化积分 117 : 163（1.4×，原 3.6×）、
     卡片内部上/下 Δ 基本相等。既有四周均匀的「环境光」定义边缘，又保留一点
     向下的方向感，且位移降到 4px 后不再被视口截断。 */
.chat-composer-float__halo {
  position: absolute;
  inset: 0;
  z-index: 0;
  pointer-events: none;
  display: none;
  /* 模糊只写在这里：两层的柔化一起做。10px 与层内 4px 位移配平后
     底部余量（12px）刚好够，不会被视口截断 */
  filter: blur(10px);
}
.chat-composer-float--clipped .chat-composer-float__halo {
  display: block;
}
/* 两层共用形状：与卡片轮廓完全一致 */
.chat-composer-float__halo::before,
.chat-composer-float__halo::after {
  content: '';
  position: absolute;
  inset: 0;
  border-radius: var(--composer-radius);
  clip-path: var(--composer-clip, none);
}
/* 环境层：四周均匀，负责给**上边**也补一条边缘定义（这正是原来缺的） */
.chat-composer-float__halo::before {
  background: var(--composer-halo-ambient, rgba(15, 23, 42, 0.08));
}
/* 落地层：轻微下移，保留「光从上方来」的方向感 */
.chat-composer-float__halo::after {
  background: var(--composer-halo, rgba(15, 23, 42, 0.12));
  transform: translateY(4px);
}

/* 卡片本体：ui-frame NeumorphismCard（**glass="float"**，悬浮档）。
   向外环境投影（`0 4px 16px` ambient + `0 2px 4px` 加深）+ 半透明底 +
   backdrop blur 全部由库提供 —— 面板侧不写 box-shadow。

   本层只覆盖输入区特有的两件事：圆角取 --composer-radius、挂超椭圆 clip。
   选择器带 `.chat-composer-float` 前缀：卡片自己的 `--nm-border-radius-*`
   档位类与本文特异性相同（都是单类 + scoped 属性），靠层叠顺序不可靠。 */
.chat-composer-float .chat-composer-float__card {
  position: relative;
  z-index: 1;
  pointer-events: auto;
  /* 圆角档位：桌面由卡片自己读它生成超椭圆（squircle prop），移动端被
     clip-path 覆盖并由库把 border-radius 归零。 */
  border-radius: var(--composer-radius);
  /* 性能（2026-09-18 起、2026-10 随卡片迁移沿用）：库默认 20px + saturate，
     输入区降到 10px 且不加 saturate —— 大面积 backdrop-filter 每次重绘全量
     重栅格化，跨行拖选每帧触发。用变量覆盖保持与卡片同一实现路径。 */
  --nm-glass-blur: 10px;
}

/* 内层：只负责 padding 与内容排布（卡片已 no-padding）。 */
.chat-composer-float__body {
  position: relative;
  padding: var(--composer-padding);
}

/* 拖选期间：临时关毛玻璃（纯色底撑住视觉），拖选重绘不再触发大面积 blur
   重栅格化。触发条件见 setup 里的 composerHasSelection / onSelectionChange
   ——**只有真有选区时**才进这个状态（聚焦不再触发，那会在每次点击输入框时
   闪一下，见模板上的注释）。

   `transition: none` 是必须的：库的玻璃卡片对 `background-color` 挂了 0.5s
   过渡，而 `backdrop-filter` 不在过渡列表里（瞬时）。若不管，进入这个状态
   时会先"模糊消失、底色还在慢慢变实"，退出时反向再来一次——正是用户报的
   「样式变化闪烁」。降级态本来就是"为了性能牺牲观感"，干脆硬切，两个方向
   都在一帧内完成。 */
.chat-composer-float--busy .chat-composer-float__card {
  backdrop-filter: none !important;
  -webkit-backdrop-filter: none !important;
  --nm-glass-bg: var(--nm-surface-raised);
  transition: none !important;
}
/* clip 生效时必须清掉 border-radius —— 两者是**取交集**关系：留着 24px 圆角
   会把超椭圆轮廓又裁回圆角矩形（实测角部间隙 14→16.6px，等于白改）。
   用 class 而非媒体查询做门控：JS 没算出轮廓时（首帧/异常）仍保留圆角兜底。 */
.chat-composer-float--clipped .chat-composer-float__halo::before {
  border-radius: 0;
}

/* 深色主题：投影要更重（浅底靠光、深底靠影），取值与 --panel-glass-shadow-md 同源。
   两层都调：环境层略轻（避免四周发闷），落地层保持原来的浓度。 */
:root[data-theme='dark'] .chat-composer-float {
  --composer-halo-ambient: rgba(0, 0, 0, 0.28);
  --composer-halo: rgba(0, 0, 0, 0.40);
}

/* 拖选卡顿根治之二（2026-09-18，2026-10 收敛）：库 NeumorphismTextarea 的
   hover/focused 1px translateY 抬升已在库侧移除（transform 层导致大段文本
   拖选慢路径，见 ui-frame CHANGELOG Unreleased）——此处的应用侧
   `transform: none !important` 覆盖已随之删除，不再需要。 */

/* 吸底跳转按钮（「回到底部」，2026-10-13 起自组——视觉吸收自原 ChatTray，
   落位沿用 2026-09-28 重排）：
   - 库默认贴右下角（right/bottom = 16px）——既被悬浮输入区压住，又被
     右侧栏卡片盖住（rail 列 z-index 4）；现落位：**右侧栏列左侧 16px**
     （无右栏时回到默认 16px 边距），纵向与边栏列底对齐（入口行上方 8px，
     同 `calc(entryBottom + 45px)`）。
   - 显式 z-index 5：高于 rail 列（4）、低于入口行（6）；纵向已错开，
     仅作防御。 */
.chat-view__jump {
  position: absolute;
  right: calc(v-bind(trayPadRight) + 16px);
  bottom: calc(v-bind(entryBottom) + v-bind(railEntryGap));
  z-index: 5;
  width: 36px;
  height: 36px;
  border: none;
  border-radius: var(--nm-border-radius-full);
  background-color: var(--nm-surface-color);
  color: var(--nm-text-secondary);
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  box-shadow:
    4px 4px 10px var(--nm-shadow-dark),
    -3px -3px 8px var(--nm-shadow-light);
  transition:
    transform 0.25s cubic-bezier(0.34, 1.56, 0.64, 1),
    color 0.2s ease;
}
@media (hover: hover) {
  .chat-view__jump:hover {
    transform: translateY(-2px);
    color: var(--nm-text-primary);
  }
}
.chat-view__jump:active {
  transform: translateY(0);
}
@media (prefers-reduced-motion: reduce) {
  .chat-view__jump {
    transition: none;
  }
}
/* 会话区浮层打开期间隐藏（浮层从入口行向上展开，窄视口下会盖住按钮；
   见 anyOverlayOpen 注释——隐藏比叠层更好）。 */
.chat-view--overlay-open .chat-view__jump {
  display: none;
}

/* actions 行：图片按钮 + 发送按钮底对齐、间距统一 */
.chat-composer-float :deep(.nm-chat-composer__row) {
  align-items: flex-end;
  gap: 10px;
}
.chat-composer-float :deep(.nm-chat-composer__field) {
  flex: 1;
  min-width: 0;
}

/* 图标基准：取 --nm-icon-size-md（16px）——此前 17px/15px 两个自造档位，
  同一输入行内发送钮与附件钮图标大小不一致（UI Frame §8：尺寸须取
  12/14/16/18/20/24/32 枚举档）。 */
/* 尺寸由 `:size` 给（NeumorphismIcon 出 width/height 属性）；这里只管排版。 */
.chat-view__icon {
  flex: 0 0 auto;
}
.chat-view__cancel {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  /* 与单行输入框内框等高，与发送/图片按钮保持同排同高
     （--chat-control-h 随输入字号重算：移动端/iOS 16px → 45.6px） */
  /* 纯图标方块（2026-12）：宽 = 高 = 控件高，去掉文字按钮的横向 padding。
     与附件按钮同形（`width: ... !important` 是压过 NeumorphismButton 自己的
     宽度；只有 !important 能赢，同 `.chat-view__attach-btn`）。 */
  width: var(--chat-control-h) !important;
  height: var(--chat-control-h) !important;
  min-height: var(--chat-control-h);
  padding: 0;
  border-radius: var(--composer-inner-radius) !important;
}

/* 图片附件按钮：方形圆角；高度与"初始 1 行时的输入框内框"等高
   （10px*2 padding + 14px*1.6 行高 = 42px），且固定不随 textarea 动态调整 */
.chat-view__attach-btn {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: var(--chat-control-h) !important; /* 正方形：宽 = 高 */
  height: var(--chat-control-h) !important;
  border-radius: var(--composer-inner-radius) !important; /* 与内框 textarea 圆角一致 */
  padding: 0;
}


/* 发送按钮：**纯图标方形**（2026-12 用户要求「文字省略，用图标代替」）。
   此前是「图标 + 文字」的内联胶囊（padding 0 14px）—— 省下的宽度让给
   文本域（窄屏上它原本被三个按钮挤得只剩半截）。
   高度与"初始 1 行时的输入框内框"等高（42px），固定在输入框外框右下角
   （bottom 等距），不随 textarea 多行变高而移动 */
.chat-view__send {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: var(--chat-control-h) !important;
  min-height: var(--chat-control-h);
  height: var(--chat-control-h) !important;
  padding: 0;
  /* 与外框右下角同心：圆心重合 ⟺ 内半径 = 外半径 − padding − border */
  border-radius: var(--composer-inner-radius) !important;
}


/* 消息内图片 */
.chat-view__image-elided {
  display: inline-flex;
  align-items: center;
  padding: 4px 10px;
  border-radius: 10px;
  border: 1px dashed var(--nm-border-color, rgba(255, 255, 255, 0.2));
  font-size: 12px;
  color: var(--nm-text-placeholder, #888);
}
.chat-view__images {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 6px;
}
.chat-view__image {
  max-width: 260px;
  max-height: 200px;
  border-radius: 12px;
  border: 1px solid var(--nm-border-subtle);
  object-fit: contain;
  background: var(--nm-bg-color);
  box-shadow: 0 2px 10px var(--nm-shadow-dark, rgba(0, 0, 0, 0.28));
}

/* 待发送附件预览 */
.chat-view__attachments {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 6px;
}
.chat-view__attach {
  position: relative;
}
.chat-view__attach-img {
  width: 64px;
  height: 64px;
  object-fit: cover;
  border-radius: 10px;
  border: 1px solid var(--nm-border-subtle);
  box-shadow: 0 2px 8px var(--nm-shadow-dark, rgba(0, 0, 0, 0.25));
  transition: transform 0.15s ease;
}
.chat-view__attach:hover .chat-view__attach-img {
  transform: translateY(-1px);
}
.chat-view__attach-remove {
  position: absolute;
  top: -7px;
  right: -7px;
  width: 20px;
  height: 20px;
  border-radius: 50%;
  border: none;
  background: var(--nm-surface-color);
  color: var(--nm-text-secondary);
  cursor: pointer;
  box-shadow: 0 2px 6px var(--nm-shadow-dark, rgba(0, 0, 0, 0.35));
  transition: color 0.15s ease, background 0.15s ease;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  color: var(--nm-text-secondary);
}
.chat-view__attach-remove:hover {
  color: var(--nm-text-primary);
  background: var(--nm-surface-raised);
}
/* 待发送文件条：一行一个文件（名字可能很长，超出省略、hover 看全名）。 */
.chat-view__files {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-bottom: 6px;
  /* 与图片区同宽策略：跟着输入框走，不撑破卡片 */
  min-width: 0;
}
.chat-view__file {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  padding: 3px 6px 3px 8px;
  border-radius: 9px;
  background: var(--nm-surface-color);
  border: 1px solid var(--nm-border-subtle);
  font-size: 12px;
  color: var(--nm-text-secondary);
  max-width: 320px;
}
.chat-view__file-name {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--nm-text-primary);
}
.chat-view__file-size {
  flex: 0 0 auto;
  font-variant-numeric: tabular-nums;
  opacity: 0.75;
}
.chat-view__file-remove {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  padding: 0;
  border: none;
  border-radius: 50%;
  background: transparent;
  color: var(--nm-text-secondary);
  cursor: pointer;
  transition: color 0.15s ease, background 0.15s ease;
}
.chat-view__file-remove:hover {
  color: var(--nm-text-primary);
  background: var(--nm-surface-raised);
}

/* 已发送的文件（用户气泡上方，与待发送的 `.chat-view__file` 同形但不可移除） */
.chat-view__sent-files {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-bottom: 6px;
  align-items: flex-end;
}
.chat-view__sent-file {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  max-width: 320px;
  padding: 3px 8px;
  border-radius: 9px;
  background: var(--nm-surface-color);
  border: 1px solid var(--nm-border-subtle);
  font-size: 12px;
  color: var(--nm-text-secondary);
}
/* 未落盘（超过上限 / 写盘失败）：整行降饱和 + 错误色文字，肉眼可辨。 */
.chat-view__sent-file--failed {
  opacity: 0.7;
  border-style: dashed;
  border-color: var(--panel-err);
}
.chat-view__sent-file--failed .chat-view__sent-file-size {
  color: var(--panel-err);
}
.chat-view__sent-file-name {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--nm-text-primary);
}
.chat-view__sent-file-size {
  flex: 0 0 auto;
  font-variant-numeric: tabular-nums;
  opacity: 0.75;
}

/* 拖入文件时输入区高亮：只用描边与底色，不加 blur/阴影——
   拖拽期间每次 dragover 都可能触发重绘，这条路径上不能再叠滤镜。 */
.chat-composer-float--drop :deep(.chat-composer-float__card) {
  outline: 2px dashed var(--panel-accent);
  outline-offset: -6px;
}
.chat-composer-float--drop .chat-composer-float__body::after {
  content: '松手即可添加文件';
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: inherit;
  background: color-mix(in srgb, var(--panel-accent) 8%, transparent);
  color: var(--panel-accent);
  font-size: 13px;
  pointer-events: none;
}

.chat-view__attach-btn {
  border: none;
  background: transparent;
  font-size: 18px;
  cursor: pointer;
  opacity: 0.85;
}
.chat-view__attach-btn:hover {
  opacity: 1;
}
.chat-view__file-input {
  display: none;
}
/* 输入框排布：内框零 padding（外框 12px 等宽）；meta 行紧凑；
   取消/图片/发送 同一 34px 高、底部对齐 */
.chat-composer-float :deep(.nm-chat-composer) {
  padding: 0;
}
.chat-composer-float :deep(.nm-chat-composer__meta) {
  position: absolute;
  top: 6px;
  right: 12px;
  min-height: 0;
  margin: 0;
  pointer-events: none;
}
.chat-composer-float :deep(.nm-chat-composer__meta .nm-chat-composer__cancel) {
  pointer-events: auto;
}
.chat-composer-float :deep(.nm-chat-composer__cancel) {
  width: 74px;
  height: 34px;
}
.chat-composer-float :deep(.nm-chat-composer__row) {
  align-items: flex-end;
}
/* 视觉闭环修复：textarea 组件底部 footer（字数统计占位）导致
   输入框可视底与 wrapper 底差 8px → 下间距(21px) > 左/上(13px)。
   隐藏 footer 并消除 wrapper 底部空隙，使下间距=13px 与左右等宽。 */
.chat-composer-float :deep(.nm-textarea__footer) {
  display: none !important;
}
.chat-composer-float :deep(.nm-textarea__wrapper) {
  padding-bottom: 0 !important;
}
.chat-composer-float :deep(.nm-textarea) {
  margin-bottom: 0 !important;
}
/* 默认 1 行，随内容自动扩展，最多 5 行：
   5 × 1.6em(行高) + 上下 padding(10px × 2)；超过后内部滚动。
   覆盖 auto-resize 的 overflow:hidden，使上限生效时可滚动。 */
.chat-composer-float :deep(.nm-textarea__field) {
  max-height: calc(8em + 20px);
  overflow-y: auto;
  /* 选择性能（2026-09-18）：把文本层提升为独立合成层，跨行拖选时
     选区重绘封装在本层内，不再每帧波及祖先毛玻璃层的整块重栅格化。 */
  will-change: transform;
  transform: translateZ(0);
}
/* 圆角同心：内框圆角 = 外框 − padding − border（见 --composer-inner-radius）。
   border-radius 是**边框盒**上的半径，而内层从 padding 盒开始，两者之间还隔着
   1px 边框——漏减边框就是「角上比边上松 1px」，肉眼读作"不同心"。 */
.chat-composer-float :deep(.nm-textarea.nm-textarea) {
  /* 内框圆角整体统一（库默认右 16px 会与按钮不一致）：
     外框 24px - 12px padding = 12px，左右均与外框同心 */
  border-radius: var(--composer-inner-radius);
}

/* 入口行按钮：视觉（磨砂玻璃/胶囊/悬浮）由 ui-frame NeumorphismButton
   variant=glass shape=pill size=small 提供。
   更透：作用域内下调玻璃底色不透明度（45% vs 库默认 65%），
   并把模糊提到 24px 保持可读性。 */
/* 入口按钮的玻璃令牌下调 + 图标排版。
   这段曾经被复制了 5 份（内容逐字相同）——CSS 里后写的就是后写，多出来的
   四份除了让 grep 命中 5 次以外没有任何作用。保留一份。 */
.entry-row {
  --nm-glass-bg: color-mix(in srgb, var(--nm-surface-color) 45%, transparent);
  --nm-glass-blur: 24px;
}
.ctx-entry {
  flex: 0 0 auto;
}
/* 尺寸由 `:size="14"` 给（NeumorphismIcon 出 width/height 属性）。 */
.ctx-entry__icon {
  flex: 0 0 auto;
}

.ctx-pane {
  display: flex;
  flex-direction: column;
  min-height: 0;
  height: 100%;
}
.ctx-pane__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 14px 18px 10px;
  border-bottom: 1px solid var(--nm-border-subtle);
  background: linear-gradient(color-mix(in srgb, #ffffff 6%, transparent), transparent);
}
.ctx-pane__title {
  margin: 0;
  font-size: 15px;
  color: var(--nm-text-primary);
}
.ctx-pane__id {
  font-size: 12px;
  color: var(--nm-text-secondary);
  font-family: var(--nm-font-mono, monospace);
}
.ctx-pane__body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 12px 18px;
}









.entry-row {
  position: absolute;
  left: 20px;
  bottom: v-bind(entryBottom);
  /* 7：高于会话区覆盖面板（6）——面板铺满整个聊天区（连输入区一起盖住），
     入口行作为底部工具条留在最上层，所以面板打开时仍可点另一个按钮直接
     切换。 */
  z-index: 7;
  display: flex;
  align-items: center;
  gap: 8px;
}



/* ── 实时消息入场动画（历史回放不播） ── */
.chat-view__item--enter {
  animation: msg-enter 0.28s ease-out both;
}
@keyframes msg-enter {
  from { opacity: 0; transform: translateY(6px); }
  to { opacity: 1; transform: translateY(0); }
}

/* ── 活动指示浮条：思考中 / 调用工具 / 子代理 ── */
/* 状态行（2026-10）：输入区内部的一行，取代原先入口行左侧的玻璃胶囊浮条。
   为什么不再用胶囊：浮条是「入口行的一个子项」，它的出现/消失会推着 Agent
   切换器到「模型」整排按钮左右移动；文案一长（子代理任务名 72 字符上限）按钮
   还会随 detail 抖动。搬进输入区内、独占一行后，入口行的排布完全稳定。

   ## 三处等距（2026-10 用户要求，有 layout 断言守着）

     ┌─ 外壳（卡片）────────────────────────┐
     │            ↑ P                        │  ← ① 输入框上边框 → 外壳上边框
     │  ┌─ 输入框 ──────────────┐            │
     │  └───────────────────────┘            │
     │            ↕ P                        │  ← ② 输入框下边框 → API 徽标
     │  deepseek / deepseek-flash            │
     │            ↕ P                        │  ← ③ API 徽标 → 外壳下边框
     └───────────────────────────────────────┘

   P = `--composer-padding`（桌面 12 / 窄屏 10）。三处分属三个不同的盒子：
     ① 由 __body 的 padding-top 决定；
     ② 由本行的 margin-top 决定 → 显式写成 var(--composer-padding)；
     ③ 由 __body 的 padding-bottom 决定，但**只有徽标盒高 = 行高**时才等于 P
        （否则行内还会剩一点居中留白）。所以：
          · 行高由 --chat-status-h 单一来源给出（min-height）；
          · 徽标 line-height 取同一个变量，盒子正好铺满行高，上下各 0 余量。
   三者用同源变量后，「改 padding 就三处一起变」是结构性的，不靠人肉对齐。 */
.chat-status {
  display: flex;
  align-items: center;
  gap: 8px;
  /* ② 输入框下边框 → 本行 */
  margin-top: var(--composer-padding);
  padding-left: 2px;
  font-size: 12px;
  line-height: 16px;
  color: var(--nm-text-secondary);
  min-width: 0;
  /* 行高单一来源：常驻行（只有 API 徽标）与忙碌行同高，避免"开始回答时
     输入区突然长高"；徽标 line-height 也取它，见 .chat-status__api。 */
  min-height: var(--chat-status-h);
}
/* API 徽标（provider / model）：**纯文字**（2026-10 用户要求去掉外框）——
   静态信息不需要第二层容器，胶囊反而和输入区卡片抢层次。
   与右侧相位文案靠「色阶」区分：标签用 --nm-text-primary 偏实、
   相位文案保持 --nm-text-secondary 偏淡。 */
.chat-status__api {
  /* 不参与收缩：API 名短且稳定，被相位文案挤掉只会让人看不全。
     上限 55%（超长 provider 名仍在内部省略），余下的宽度全给右侧文案。
     55 而非 45：`deepseek / deepseek-flash` 在 320 宽下正好需要 ~148px，
     45% 会吃掉最后一两个字符。 */
  flex: 0 0 auto;
  min-width: 0;
  max-width: 55%;
  /* 12px（2026-12 手机端体检）：与元信息同档。宽度上限仍是 55%，
     `deepseek / deepseek-flash` 在 320 宽下约需 161px < 176，不触发省略。 */
  font-size: 12px;
  /* 盒子高度 = 行高（不是 15px 的紧凑行盒）：这样徽标的下边缘就是本行的
     下边缘，③「徽标 → 外壳下边框」才精确等于 __body 的 padding-bottom。
     line-height 已让单行文本在盒内垂直居中，故无需 flex 居中。 */
  line-height: var(--chat-status-h);
  /* **必须是块容器，不能用 inline-flex**（2026-10 实测修正）：`text-overflow:
     ellipsis` 只对块容器生效——写成 inline-flex 时文本成了匿名 flex item，
     超长 provider 名会被**硬切在半个字形上**，一个「…」都不画（与下面那行
     注释的承诺相反）。像素对照（headless Chrome，90px 宽、11px 字号）：
       display: block      → 末尾停在 x≈88 并画出「…」三点
       display: inline-flex → 字形一直画到裁剪边 x≈100，无省略号
     块级盒子在父 flex 行里靠 align-items:center 垂直居中（父已有），
     高度仍等于 line-height → ③ 的等距契约不变。 */
  display: block;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  color: var(--nm-text-primary);
  opacity: 0.75;
}
.chat-status__live {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  /* 相位文案是可收缩的一侧：先截它，保住 API 名 */
  flex: 0 1 auto;
  min-width: 0;
}
.chat-status__spinner {
  flex: 0 0 auto;
  width: 10px;
  height: 10px;
  border-radius: 50%;
  border: 2px solid color-mix(in srgb, var(--panel-accent) 30%, transparent);
  border-top-color: var(--panel-accent);
  animation: activity-spin 0.8s linear infinite;
}
.chat-status__text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
@keyframes activity-spin {
  to { transform: rotate(360deg); }
}

/* ═══════════════════════════════════════════════════════════════════════
   竖屏移动端（2026-10，断点 768px，与库 useTouchDevice.isMobile 同源）
   桌面样式即上方默认；本段只做窄屏收敛。参考 document/panel/panel-mobile.md。
   ═══════════════════════════════════════════════════════════════════════ */
@media (max-width: 767.98px) {
  /* 入口行：7 按钮 + AgentSwitcher 必然超宽——改横向滚动工具条，
     右界 8px 保证可滑到底（此前无右界、右侧按钮超出屏外不可达）。
     隐藏滚动条（触摸滑动本身有惯性反馈）。 */
  .entry-row {
    /* 与输入区左缘严格对齐（2026-11 观感）：原本钉 8px，而输入区是
       `--composer-inset`（3% 屏宽 = 11~14px）——两颗并列的浮动件差 3~6px，
       肉眼读作"没对齐"。 */
    left: max(var(--composer-inset, 12px), env(safe-area-inset-left, 0px));
    right: max(var(--composer-inset, 12px), env(safe-area-inset-right, 0px));
    /* 键盘弹出时与输入区同步抬升（入口行锚在输入区上方）。
       `entryBottom = 输入区高 + 24`（24 = 桌面口径的 12 底距 + 12 间隙）。
       移动端输入区底距已改为 --composer-inset(14px)，故这里不再叠加 safe-area
       —— 输入区贴底后安全区不再参与布局；叠上去会多顶 34px。
       实测：entryBottom(92) − 输入区顶(14+68=82) = 10px 间隙 ✓ */
    bottom: calc(v-bind(entryBottom) + v-bind(keyboardInsetPx));
    overflow-x: auto;
    flex-wrap: nowrap;
    -webkit-overflow-scrolling: touch;
    scrollbar-width: none;
    /* 横向滚动容器：纵向滚动完全交给消息区 */
    touch-action: pan-x;
    padding-bottom: 2px;
  }
  .entry-row::-webkit-scrollbar {
    display: none;
  }
  .entry-row > * {
    flex: 0 0 auto;
  }
  /* 状态行（输入区内部）：窄屏给按钮区让位——文案截断，单行不换行，
     避免它把输入区撑高到吃掉消息区可视高度。 */
  .chat-status__text {
    max-width: 62vw;
  }

  /* 「还有更多」提示（v2）：sticky 右贴边叠在滚动容器末端——不随内容滚走，
     也不需要额外包裹层（entry-row 自身就是 overflow-x 容器）。
     左缘渐隐用 mask 实现（不引入新色值，深浅主题都成立）；提示只占右侧 36px，
     遮住的是最后半个按钮的边缘，正好传达「这里还接得住」。 */
  .entry-row__more {
    position: sticky;
    right: 0;
    flex: 0 0 auto;
    align-self: stretch;
    display: flex;
    align-items: center;
    justify-content: flex-end;
    width: 36px;
    margin-left: -36px;
    padding-right: 2px;
    font-size: 20px;
    line-height: 1;
    color: var(--nm-text-secondary);
    pointer-events: none;
    -webkit-mask-image: linear-gradient(to right, transparent, #000 45%);
    mask-image: linear-gradient(to right, transparent, #000 45%);
  }

  /* 输入区与屏幕圆角「等间隙」（2026-10 四次修正：改用 clip-path 精确轮廓）
     ─────────────────────────────────────────────────────────────────────
     判据只有一个：**沿输入区轮廓逐点量到屏幕轮廓的距离，波动越小越平行**。
     在 iPhone 15（393×852，屏角 R=55，DPR 3）实测：
       旧：左右 8 / 底部 42 / 圆弧 r34 → 间隙 8→42px，波动 34.0px
       三次修正：左右 14 / 底部 14 / 圆弧 r20 → 12.6→15.0px，波动 2.3px
       本次：左右 14 / 底部 14 / 超椭圆精确轮廓 → 波动 < 0.3px（仅离散化误差）

     ① 底部留白必须等于左右留白：间隙恒定要求输入区到两条屏边的距离相等。
        底部若还垫着 safe-area(34px)，任何形状都无法让间隙恒定（实测最优
        也只能压到 9.9px）。所以面板贴到屏幕底边 14px，内容不再抬到安全区之上。
     ② 为什么必须用 clip-path：border-radius 只能画圆弧，而屏角是超椭圆。
        圆弧贴超椭圆的误差不可通过调半径消除 —— 圆心重合(r=41)时 45° 处多
        切进 10.4px，最优 r≈20 也仍有 2.3px 波动。轮廓计算见
        utils/squircle.ts（对屏角超椭圆做法线内缩）。
     ③ 四角必须等大（2026-10 用户报「上两个圆角和下两个圆角不相等」）：
        旧口径上角"纵向吃剩余高度"，iPhone 上纵向只有 10~25px，下角却是
        R−14 = 41~56px —— 一眼看出上下不等。现在上角取下角关于水平中轴的
        镜像，并把跨度封顶在「静止态卡片半高」（JS 用 `cornerMax` 传入），
        于是四角同形同大。代价只有「建模屏角比真机略紧」：R=65.5/74.5 时
        下角间隙由恒定 14/18.7px 变成 12.3~14 / 15.6~18.6（±1.7~3px），
        仍读作平行；两全解只有把留白提到 R−半高 ≈ 33~42px，输入区会被
        推得又窄又高，不可取。
     ④ Home 指示条：可视范围距底 8~13px。留白取屏宽 3%（iPhone 上 11.3~13.2px），
        与小屏段的指示条上缘基本齐平 —— 指示条由系统绘制在内容之上，不遮挡。
     ⑤ 键盘弹出时（keyboardInset > 0）面板浮在键盘上方，等间隙已无意义，
        但仍沿用同一轮廓（形状不跳变）。 */
  .chat-composer-float {
    /* 输入字号 14px（2026-10-29 用户要求「移动端输入框字号小一点」）。
       原为 16px —— 那是 **iOS 聚焦防缩放** 的対策（Safari 对 <16px 的输入
       控件聚焦时会自动放大页面）。改小后 iOS 上会出现该缩放行为，属已知
       代价；规避只能靠 viewport 的 maximum-scale，而那是禁止用户双指缩放
       （伤无障碍），故不采用。文末 iOS 段保留了「回退到 16px」的开关说明。
       字号变化会连带 controlH（45.6 → 42.4）；`--composer-padding` 的
       max() 用 controlH 反推，会自动把差额补进 padding，卡片外轮廓高度
       与四角贴屏角的几何**完全不变**（见下方闭环公式 ③）。 */
    --chat-field-font: 14px;

    /* ── 四角等大 + 下角贴屏角：三个量互相约束，公式必须闭环 ──────────

       ① 留白 d = **屏宽的 3%**（用户 2026-10 定的比例）：375→11.25、393→11.79、
          402→12.06、440→13.2。只跟视口宽度有关，与屏角无关。
          **不能依赖输入行高度** —— 四角等大要求输入行高度反过来依赖跨度
          （见 ③），两边互相引用就是 CSS 变量循环，浏览器会把两边都判成无效
          （`--composer-inset` 变空 → JS 侧 rect.left 还算得出，但
          `--chat-control-h` 会整条失效、输入行高度退化为 0）。
       ② 跨度 = R − d：上下两角共用（上角是下角的镜像）。留白变小 → 跨度变大
          （R=74.5：22 → 12.06 使跨度从 52.5 涨到 62.4）。
       ③ 卡片高度必须让「上下两角放得下」：
            卡片静止高 H = 3P + controlH + statusH（P=body 上下 padding、状态行
            自身 margin-top 也是 P）
            要求 H ≥ 2 × span
          留白变小 → 跨度变大 → 卡片得更高（R=74.5：spans 52.5 → 62.4，卡片
          105 → 125）。**多出来的高度给 padding，不给输入行**：卡片是胶囊形，
          里面填一块 78px 高的输入条 + 78px 的圆形按钮不符合触控规范
          （按钮基准 45.6 ≈ iOS 44）。所以
                P = max(10px, (2span − controlH − statusH) / 3)
          R=74.5 时 P = 20.8、输入行仍是 45.6、卡片 125；R=57 时 P 取基准 10、
          卡片 93 —— 小角机型零变化。

       注意变量都是 calc/clamp 表达式、computed 不求值：JS 侧一律用实测
       rect.left 当留白、用实测卡片高反推静止半高（见 updateComposerClip）。 */
    --composer-inset: calc(0.03 * 100vw);
    /* 底部间隙的**默认**值：与左右一致（等间隙）。键盘态由
       `.chat-composer-float--keyboard` 覆盖成 0。 */
    --composer-bottom-gap: var(--composer-inset);
    --composer-span: calc(var(--panel-display-radius) - var(--composer-inset));
    --composer-padding: max(
      10px,
      calc(
        (2 * var(--composer-span) - var(--chat-control-h) - var(--chat-status-h)) / 3
      )
    );

    left: max(var(--composer-inset), env(safe-area-inset-left, 0px));
    right: max(var(--composer-inset), env(safe-area-inset-right, 0px));
    /* 底部间隙单独一个变量：默认与左右同宽（等间隙 + 贴屏角的前提），
       键盘抬起时归零（见下一条规则）—— 否则卡片下沿停在键盘上沿之上
       3vw（390 宽 = 11.7px）处，中间那条露底的灰带就是用户看到的「输入区
       下方一片灰色」。键盘上没有屏幕角要贴，等间隙在这里没有意义。 */
    /* 键盘态由 JS 写入 `--composer-bottom-px`（绝对值，见 syncComposerToViewport），
       一次算准、与容器高度无关，可为负数；非键盘态没有这个变量，退回
       「等间隙 + 键盘偏移」的原口径。
       内层 fallback `0px` 不是装饰：自定义属性缺失时整条 calc 会判为非法值
       （IACVT），`bottom` 退回 `auto` —— 绝对定位元素于是按 static position
       落到容器顶部，这是「输入区跑到屏幕最上方」的另一种成因。 */
    bottom: var(
      --composer-bottom-px,
      calc(var(--composer-bottom-gap, 0px) + v-bind(keyboardInsetPx))
    );
  }

  /* 键盘抬起：底部留白归零，卡片直接坐在键盘上沿。
     左右留白保持不变（卡片宽度不跳变），只是底部不再等间隙。 */
  .chat-composer-float--keyboard {
    --composer-bottom-gap: 0px;
    /* 兜底：无论 JS 算成什么，卡片都不得越过容器顶部（2026-11）。
       `bottom > 100% − 卡片高` 意味着卡片要跑出容器上沿；这里用保守的
       91px（静止卡片高）封顶。正常值远小于它，不受影响；只有算错时才生效，
       效果是「卡片贴住容器顶」，不会整块飞走。 */
    bottom: min(
      var(--composer-bottom-px, calc(var(--composer-bottom-gap, 0px) + v-bind(keyboardInsetPx))),
      calc(100% - 91px)
    );
  }
  /* 打字面字号 = `--chat-field-font`（单一事实来源，别再抄一个 16px）。
     历史教训：上一版把 16px 硬编码在这里当 iOS 防缩放对策，于是「改字号」
     要改两处，漏一处就出现「打字面 16px、但 controlH 按 14px 算」的错位。 */
  .chat-composer-float :deep(.nm-textarea__field) {
    font-size: var(--chat-field-font);
    /* 纵向 padding 取「让 1 行文字恰好填满 --chat-control-h」的对称值：
         padding-y = (controlH − 1.6em) / 2
       - controlH = 45.6（R=55 等小角机型）→ 10px，与库的默认值一致（零回归）；
       - controlH = 58（R=74.5，输入条为「让两角放得下」而抬高）→ 16.2px，
         文本域因此与发送/附件按钮同高，单行文字仍垂直居中。
       多行时 1.6em 只是首行，多出的行照常把文本域撑高。 */
    min-height: var(--chat-control-h);
    padding-block: calc((var(--chat-control-h) - 1.6em) / 2);
  }
  /* 圆角同心（移动口径）：内层一律取 --composer-inner-radius
     （= 跨度 − padding − border；跨度由 JS 写入 --composer-corner-r）。
     R=74.5 机型：跨度 52.5 → 内层 42.5；超过输入框半高（58/2 = 29）时
     浏览器按规范等比削减，视觉上内框自动成为胶囊 —— 与外框的椭圆端头方向
     一致（外框角同样是「一整个半圆」，两者同形）。 */
  .chat-composer-float :deep(.nm-textarea.nm-textarea) {
    border-radius: var(--composer-inner-radius);
    /* 与发送/附件按钮同高（两者都钉在 --chat-control-h）。**必须给容器**
       而不是只给 field：ChatComposer 的输入行是 `align-items: flex-end` 的
       横向 flex，容器矮一截时会底对齐、上方空出一条 —— 实测 402 宽机型
       曾是「按钮 58 / 输入槽 38」，槽比按钮矮 20px。 */
    min-height: var(--chat-control-h);
    align-items: center;
  }
  .chat-composer-float :deep(.chat-view__attach-btn),
  .chat-composer-float :deep(.chat-view__send) {
    border-radius: var(--composer-inner-radius) !important;
  }

  /* 消息宽度：窄屏减少两侧浪费。上限挂在**消息行**上（2026-11）——元信息行
     搬出气泡后，气泡是消息行的 stretch 子项，`88%` 若还写在气泡上就是相对
     消息行自身求解（无意义）；挂在消息行上才真正是"消息列宽的 88%"。
     气泡的上下内边距 8 → 10 已在 MessageItem 里统一（桌面同值，不���分端）。 */
  .chat-view__list :deep(.msg-item) {
    max-width: 88%;
  }

  /* 消息区底部留白：输入区贴底后占位从 110px 降到 82px（14 底距 + 68 高），
     桌面口径的 190px 在这里会空出一大块，收到 130px（= 82 + 48 余量）；
     键盘弹出时按 keyboardInset 同步加高，否则最新消息被键盘压住。 */
  .chat-view__list {
    /* 左右内边距（2026-11 观感）：桌面由 `trayPadLeft/Right`（侧栏列宽）给出，
       窄屏侧栏不存在 → 两个变量都是 0，而基础规则的 `padding: 18px var(...)`
       被 `padding-left/right: v-bind(...)` 覆盖成 0 —— 实测气泡 x=0 / right=vw，
       **直接贴着屏幕边缘出血**（用户气泡右缘被裁一半圆角）。这里给回
       `--composer-inset`（3% 屏宽，11~14px）：气泡、入口行、输入区左缘由此
       全部对齐同一条竖线。 */
    padding-left: max(var(--composer-inset, 12px), env(safe-area-inset-left, 0px));
    padding-right: max(var(--composer-inset, 12px), env(safe-area-inset-right, 0px));
    /* 底部留白：与桌面同源（`entryBottom + railEntryGap`）再加键盘抬升。
       2026-11 修复：此前写死 165px，而输入区最多 5 行（≈215 卡片）——
       草稿变长后最后几条消息被压在卡片/入口行下面，滚到底也看不见。
       数值上与旧常量等价：移动端输入区 91 + 24 = 115（entryBottom），
       +45（入口行 37 + 8 净距）= 160 ≈ 原 165。 */
    padding-bottom: calc(
      v-bind(entryBottom) + v-bind(railEntryGap) + v-bind(keyboardInsetPx)
    );
  }

  /* 会话区覆盖面板的几何已统一由 `SessionOverlay` 按消息区矩形计算
     （窄屏即近全屏）；内部表格各自横向滚动，无需在此覆写。 */
  /* 「回到底部」按钮：右界让开横屏刘海；纵向用桌面口径 entryBottom + 45
     （输入区贴底后不再叠加 safe-area）。 */
  .chat-view__jump {
    right: calc(v-bind(trayPadRight) + 16px + env(safe-area-inset-right, 0px));
    bottom: calc(v-bind(entryBottom) + 45px);
  }
  .mobile-cards {
    display: flex;
    flex-direction: column;
    gap: 10px;
    overflow-y: auto;
    padding-bottom: calc(12px + env(safe-area-inset-bottom, 0px));
  }
  /* 抽屉里的卡片栈 = 一条纵向列表：RailStack 的 `height: 100%` + 槽位
     `flex: 1 1 0` 是「桌面常驻列」语义——在抽屉里会让每列各占满一屏、
     要滚动两次才看全，且卡片被拉成整屏高。改为按内容排列，滚动交给抽屉
     本身（移动端传 drag-enabled=false，无跨列拖动，见 RailStack）。 */
  .mobile-cards :deep(.rail-stack) {
    height: auto;
    min-height: 0;
  }
  .mobile-cards :deep(.rail-stack__list) {
    display: block;
  }
  .mobile-cards :deep(.rail-stack__slot) {
    display: block;
  }
  .mobile-cards :deep(.rail-stack__slot + .rail-stack__slot) {
    margin-top: 12px;
  }
  .mobile-cards__empty {
    margin: 12px 0;
    text-align: center;
    color: var(--nm-text-secondary);
    font-size: 12px;
  }

  /* ── 移动端 UI 字号整体降一档（2026-10-29，与输入框同一批反馈）────────
     只降「界面 chrome」：输入区状态行、入口行按钮、卡片区提示。消息正文
     已在 MessageItem.vue 单独降档（纯文本 12px / Markdown 13px），此处不碰。

     为什么优先改 token 而不是逐个选择器打补丁：入口行 7 颗按钮全部复用
     库的 `--nm-button-font-sm`，在 `.chat-view` 作用域内重定义一次就全覆盖，
     以后新加入口按钮也自动继承，不会漏。
     触摸目标不受影响：库的 `.nm-button--small` 带 `@include nm-touch-min`
     （pointer: coarse 下强制 44×44），字号与内边距都不参与该下限。 */
  .chat-view {
    --nm-button-font-sm: 12px;
  }
  /* 状态行（provider/model + 相位文案）。高度不缩（--chat-status-h 仍 17px）
     —— 它是「常驻行与忙碌行同高」的单一事实来源，也是 API 徽标的 line-height；
     只缩字号，三处等距的几何保持不变。 */
  .chat-status {
    font-size: 12px;
  }
  .chat-status__api {
    /* 10 → 11 → 12（2026-11 / 2026-12 两次移动端体检）：它承载的是
       "这条回答用哪个 provider/model"，是排障时最该一眼看到的信息。
       抬到 12 后仍窄于正文 13，层级还在；行高由 --chat-status-h 定，
       该行高度与三处等距契约都不受影响。 */
    font-size: 12px;
  }
}

/* ── 横屏/矮视口（2026-11）：底部留白按实际遮挡量收 ──────────────────────
   桌面与竖屏的 190px/165px 是给「输入框最多 5 行」预留的。横屏手机高度只有
   390，消息区被压到 ~282px，190 的留白占了 2/3 —— 滚到底时最后一条消息悬在
   输入区上方老远，看着像"列表没内容了"。
   实测遮挡量：输入区顶 281、视口底 390 → 109px，留 16px 呼吸 = 125。
   只在 coarse + 矮视口生效：桌面矮窗口（笔记本 1280×400）不是这个形态，
   它的输入框仍可能展开到 5 行。 */
@media (pointer: coarse) and (max-height: 520px) {
  .chat-view__list {
    padding-bottom: 125px;
  }
}

/* ── 触屏：控件高度必须 ≥ 44px（2026-10-29 随字号下调一并修正）─────────
   ui-frame 的 `base.scss` 在 `pointer: coarse` 下给所有 `:where(button)`
   加了 `min-height: 44px` —— `.chat-view__attach-btn` 是原生 <button>，
   吃这条。字号 16px 时派生高度 45.6 > 44，min-height 不生效，一切正常；
   降到 14px 后派生高度 42.4 < 44，**min-height 反超**：附件按钮 44、
   输入框 42.4，两者差 1.6px，输入行被最高的子元素撑高，textarea 底对齐
   → 输入框上方的间隙比外壳 padding 多 1.6px（layout:mobile 实测
   g1=11.61 vs P=10，5 个机型全挂）。
   给派生量补**同一个 44 下限**，两者重新等高，同时正好对上 iOS 触控标准
   （44×44）。用 `pointer: coarse` 而非宽度断点：iPad 宽屏不受 768 约束，
   但一样是粗指针、一样吃 `:where(button)` 那条规则。
   桌面（细指针）不加下限 —— 那边没有 min-height: 44，派生值 42.4 自洽。 */
@media (pointer: coarse) {
  .chat-composer-float {
    --chat-control-h: max(
      44px,
      calc(var(--nm-field-padding-y-md, 10px) * 2 + var(--chat-field-font) * 1.6)
    );
  }
}

/* iOS 输入字号 16px（2026-11 移动端体检修复，恢复 2026-10-29 注释里预留的开关）
   ─────────────────────────────────────────────────────────────────────
   移动段把字号收到 14px（用户要求「手机上输入框字小一点」），但 **iOS Safari
   对 <16px 的输入控件聚焦时会自动放大整页**。于是出现最糟的因果链：

     点输入框 → 页面放大一档 → `100vw` 不变而可视宽度变小 → 输入区贴屏角
     的超椭圆几何（`--composer-inset` = 3vw、`--composer-span` = 屏角 − 留白）
     全部失配 → 用户看到的是"界面被撑开了"，还得手动点「AA」缩回。

   这套几何是本面板最贵的部分（实测间隙波动 < 0.3px），被一次系统缩放全部
   抵消，不划算。所以：**只在 iOS 恢复 16px，其余平台保持 14px**。

   判据为什么是 `-webkit-touch-callout`：它是 Apple 私有属性，只有 WebKit
   （iOS/iPadOS 上的 Safari、Chrome、微信、所有 WebView）实现它；
   Android Chrome / Firefox / 桌面 Chromium 的 `@supports` 一律为 false，
   照旧 14px。配合 `pointer: coarse` 再排除 Mac Safari（它认这个属性但它
   没有"聚焦缩放"行为，且桌面想要小字号）。

   为什么不会把输入行撑歪：`--chat-control-h` 与 `--composer-padding` 全部由
   `--chat-field-font` 派生（见上方闭环公式与 3856 行的 `font-size`），
   字号 14 → 16 只是让 `--chat-control-h` 由 42.4 变 45.6（仍 < 桌面 5 行
   上限，且 > coarse 的 44 下限），四角贴屏角的轮廓由 JS 重算，不自相矛盾。 */
@supports (-webkit-touch-callout: none) {
  @media (pointer: coarse) {
    .chat-composer-float { --chat-field-font: 16px; }
  }
}
</style>
