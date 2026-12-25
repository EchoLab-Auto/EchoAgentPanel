import { computed, shallowRef, type Component, type Ref } from 'vue';
import type { IconName } from '@echolab-auto/ui-frame/icons';
import type { SessionInfo } from '../protocol';


export interface PanelSlotContext {
  teamId: string | null;
  sessionId: string;
  core: string | null;
}

export interface PanelAppContext {
  teamId: Ref<string | null>;
  sessionId: Ref<string>;
  core: Ref<string | null>;
  selectSession(id: string, reason?: string): void;
  setSession(id: string, reason: string): void;
  syncTeamCore(id: string | null, core: string | null): void;
}

export interface PanelEntryAction {
  /** 扩展内稳定 id；完整 overlay id 由注册表加命名空间。 */
  id: string;
  label: string;
  /** PanelIcon 的图标名。 */
  icon: IconName;
  title?: string;
  when(context: PanelSlotContext): boolean;
  /** hover/focus/touch/打开时调用，用于按需预热业务数据。 */
  prefetch?(context: PanelSlotContext): void;
  /**
   * 按钮右上角的数字徽标（`null` / 0 = 不显示）。
   *
   * 壳只负责渲染这个数：它是什么含义（运行中任务数 / 未读数 / 进度…）由扩展
   * 决定。加这个字段而不是让壳读某个模块的状态，正是「壳不认识业务」的边界。
   */
  badge?(context: PanelSlotContext): number | null;
}

/**
 * 扩展提供的**覆盖面板**（浮在主区之上、几何等于会话消息区）。
 *
 * 与 `mainViews` 的分工：这一层是"看一段、按 Esc 就关"的内容（列表 / 表单 /
 * 预览），主区视图是"我现在在做的事"（切走再回来还在原处）。判定标准是用户
 * 会不会想让它在刷新后保留——不会的，就该做成覆盖面板。
 */
export interface PanelOverlay {
  id: string;
  label: string;
  component: Component;
  /**
   * 内容是否由壳加统一内边距（18px，默认 `true`）。
   *
   * 自带标题栏与滚动区的面板（内容贴边才像个面板）传 `false`——与内置的
   * 上下文占用面板同一处理；否则会出现「壳 18px + 内容自己 12px」的双重留白，
   * 且内容的边框不贴边、看着像浮在中间的一条线。
   */
  padded?: boolean;
}

/**
 * 扩展提供的**主区视图**（顶栏可切换的一级视图，与「聊天 / 设置 / Shell」同级）。
 *
 * ## 为什么需要这个扩展点
 *
 * `overlays` 是"浮层"：它盖在当前视图之上、依赖 `SessionOverlay` 的几何，适合
 * 列表与表单这类**看一眼就关**的内容。但有些扩展的内容本身就是一个工作区
 * （文档画布、图编辑器、日志流），它需要
 *
 * - 独占整个主区（浮层里塞一个可平移缩放的画布，边框浪费得可惜）；
 * - 被当成"我现在在做的事"记住（切走再回来还在原处，刷新后仍是那一项）；
 * - 在移动端的视图菜单里与聊天/设置并列，而不是埋在某个按钮后面。
 *
 * 这些都是**视图**的特征，所以给它一个视图级的扩展点，而不是让扩展去模拟。
 *
 * ## 契约
 *
 * - `id` 在扩展内唯一；完整视图 id 由注册表加命名空间（`ext:<extension>:<id>`），
 *   避免两个扩展撞 id。
 * - `when` 用于门控（模块未启用时**不出现**按钮，而不是点进去报错）。
 * - 组件拿到 `teamId` / `sessionId` / `core` 三个 prop（与 overlay 一致），
 *   好让它能按人格/区域取数据。
 * - 视图自己负责占满主区：宿主只给一个 `position: relative` 的容器，padding
 *   与滚动都由视图决定（画布类视图需要的是"零 padding + 自己控制滚动"）。
 */
export interface PanelMainView {
  /** 扩展内稳定 id（完整 id 见 [`mainViewId`]）。 */
  id: string;
  /** 顶栏 / 移动端菜单里的名字。 */
  label: string;
  /** PanelIcon 的图标名。 */
  icon: IconName;
  /** 移动端菜单里的一行说明（可选）。 */
  hint?: string;
  component: Component;
  /** 门控：不满足时该视图不出现在任何入口（默认可见）。 */
  when?(context: PanelSlotContext): boolean;
}

export interface PanelRailCard {
  id: string;
  title: string;
  count?: number;
  countTitle?: string;
  compact?: boolean;
  /**
   * 展开态的最小高度（px，可选）。
   *
   * 给「内容要占满卡体高度」的卡片用（如文件浏览器：内部树做唯一滚动区）。
   * 不声明时走列的默认 80px——那种高度下 `flex: 1` 的内容区会被压到 0。
   */
  minHeight?: number;
  component: Component;
  componentProps?: Record<string, unknown>;
}

/**
 * 一次工具调用的展示信息（壳从时间线消息里取出，**不含任何业务词汇**）。
 *
 * 壳只给"这段时间线里发生过一次叫 X 的工具、入参/出参/状态是什么"——
 * 认不认识 X、要不要接管渲染，是扩展的回答。
 */
export interface PanelInlineTool {
  name: string;
  input?: string;
  output?: string | null;
  /** 工具状态（`running` / `succeeded` / `failed` / `unknown`）。 */
  status?: string;
  elapsedMs?: number;
  /**
   * 工具开始执行的 epoch 毫秒（实时 = ToolCall 的 `started_at_ms`，历史回放
   * 退化为条目秒级 `time * 1000`）。扩展要拿工具消息和自己的记录对号时用。
   */
  startedAtMs?: number;
  /** 展示用的本地时刻（HH:MM:SS）。 */
  time?: string;
}

/**
 * 对话内嵌卡片（2026-12）：**某类工具调用的展示形态**由扩展接管。
 *
 * ## 为什么是"接管渲染"而不是"弹覆盖层"
 *
 * 覆盖层（`overlays`）是浮在会话之上的弹窗——适合"看一眼就关"的列表/表单；
 * 而"模型在等你回答"这件事本身是对话的一部分：问题在对话流里什么位置出现、
 * 回答之后长什么样，都该留在原处（而不是弹窗、关掉就找不到）。所以这类工具
 * 不进「工作条目」chip 组，而是在它那条工具消息的位置上直接渲染一张卡片。
 *
 * 壳只问一句「这次工具调用你领吗」（`matches`），领了就渲染 `component`，
 * 并把 `tool` / `sessionId` / `teamId` / `core` 作为 props 交给它。组件自己
 * 从模块的投影（`ModuleEvent` / `ModuleInvokeResult`）里拿细粒度状态、自己
 * 发回答命令——壳不认识提问、选项、答案任何一个词。
 */
export interface PanelInlineToolRenderer {
  /** 扩展内稳定 id。 */
  id: string;
  /** 返 true = 这次工具调用由本扩展的 `component` 内嵌渲染。 */
  matches(tool: PanelInlineTool): boolean;
  component: Component;
}

export interface PanelExtensionHooks {
  /** 在 App 建立活动 team/session ref 后执行，可安装 watcher。 */
  setup?(context: PanelAppContext): void;
  /** 用户主动切换 team 后的中立会话落点；null 表示本扩展不接管。 */
  teamLanding?(teamId: string | null): string | null;
  /** 用户点选会话前的业务副作用（不能阻止通用选择）。 */
  beforeSessionPick?(sessionId: string, context: PanelAppContext): void;
  /** 返回 false 可阻止一个业务事件进入通用 reducer。 */
  acceptEvent?(event: unknown): boolean;
  /** 为业务通道补充会话标签；返回 null 使用 Panel 的通用分组。 */
  sessionPresentation?(session: SessionInfo): { tag: string; tagTone?: 'accent' } | null;
  /** 是否支持按会话覆盖 API（仅业务通道开放此能力）。 */
  canConfigureSessionApi?(session: SessionInfo): boolean;
  /**
   * 该会话是否有本扩展登记的**运行中**任务。
   *
   * 壳用它决定回合收尾行为（`kind = 'reply'` 时问"回复分支是否还在跑"，
   * 不传 `kind` 时问"这个会话是否还有事在做"）。壳自己不持有任务状态——
   * 那属于提供任务的模块。
   */
  sessionBusy?(core: string | null, sessionId: string, kind?: string): boolean;
  /** 用户取消该会话的工作：扩展据此把自己登记的任务标记为已取消。 */
  cancelSessionWork?(core: string | null, sessionId: string): void;
  /** 上游 core 被移除：扩展清理归属于它的状态。 */
  onCoreRemoved?(core: string): void;
  /**
   * 为一次工具调用提供呈现信息（行标签 / 阶段）。
   *
   * 为什么需要：工具名由提供它的模块定义，壳不该按名字匹配（历史上
   * `run_subagent` / `spawn_subagent` 分叉就出过事故）。扩展认识自己的工具，
   * 就在这里给出"这个工具在做什么"；壳只负责渲染。
   *
   * 返回 `null` = 本扩展不认识这个工具（继续问下一个）。
   */
  toolPresentation?(tool: { name: string; input?: string }): {
    /** 工具行的补充标签（如子代理的目标文案）。 */
    label?: string;
    /** 运行阶段（决定活动浮条文案）。 */
    phase?: 'subagent';
    /**
     * 工具行图标（壳的封闭词汇，见 `ToolIcon.vue` 的 `IconKind`）。
     *
     * 词汇归壳（这是**呈现**），映射归模块（"我这个工具该长什么样"）。这样
     * 壳不必认识任何模块的工具名，模块也不必自带一套 SVG。
     */
    icon?: string;
  } | null;
  /**
   * 接管消息正文里的一次链接点击（返回 `true` = 已处理，壳不再做别的）。
   *
   * ## 为什么这个钩子要做成"通用问句"
   *
   * 消息正文的 Markdown 里可能带**指向某个视图某处**的链接（例如"这篇文档
   * 在文档图里长这样"）。壳不认识那些链接的含义——按模块名或 URL 前缀写
   * 分支，就等于把模块的业务词汇钉回壳里（`ui-extensions` 的边界原则）。
   *
   * 所以壳只问一句"这个 href 你要接吗"，谁认领谁处理；都不认领时链接保持
   * 现状（普通外链照常走浏览器默认行为，相对链接则维持历史上"不跳"的观感）。
   *
   * 约束：**同步返回**。壳在 click 事件里调用它，异步处理会让
   * `preventDefault` 的时机失去意义（浏览器已经开始导航了）。扩展若需要做
   * 异步的事（切视图 → 请求数据），先在这里同步决定"我接了"再开始做。
   */
  linkAction?(href: string, context: PanelSlotContext): boolean;
  /**
   * 宿主通知：「你的投影可能过期了，请自己重拉」。
   *
   * 何时调用（2026-12 补）：事件流跳号（丢了 N 帧，壳自己只能补时间线）、
   * 用户点设置页的「重新加载扩展」。
   *
   * 为什么需要：扩展的数据投影（workspace 的 git/文件/会话、checklist 的
   * 清单、prodoc 的快照…）各自活在扩展内存里，壳的 reducer 看不到、替不了
   * 它补——此前这些状态一旦因丢帧变脏，只能整页 F5。各扩展的 `resync` 只需
   * 照自己 `setup` 里"重连后怎么重建"的做法重跑一遍。
   */
  resync?(reason: 'gap' | 'reload'): void;
}

export interface PanelExtension {
  id: string;
  /** 自带管理入口的平台；扩展尚未加载或加载失败时仍由通用面板接管。 */
  instancePlatform?: string;
  hooks?: PanelExtensionHooks;
  entries?: PanelEntryAction[];
  overlays?: PanelOverlay[];
  /** 主区视图：顶栏可切换的一级视图（见 [`PanelMainView`]）。 */
  mainViews?: PanelMainView[];
  /** 对话内嵌卡片：按工具调用接管渲染（见 [`PanelInlineToolRenderer`]）。 */
  inlineTools?: PanelInlineToolRenderer[];
  /** 扩展提供的稳定卡片槽位，用于即使用户暂无数据也保留布局。 */
  railCardSlots?: string[];
  /** 动态卡片：可用于按 team/session 计算门控、标题和计数。 */
  railCards?(teamId: string | null): PanelRailCard[];
}

const extensions = shallowRef<PanelExtension[]>([]);
const appContext = shallowRef<PanelAppContext | null>(null);

export function definePanelExtension(extension: PanelExtension): PanelExtension {
  return extension;
}

export function registerPanelExtension(extension: PanelExtension): void {
  if (!/^[a-z0-9][a-z0-9.-]*$/.test(extension.id)) {
    throw new Error(`invalid Panel extension id: ${extension.id}`);
  }
  if (extensions.value.some((item) => item.id === extension.id)) {
    throw new Error(`duplicate Panel extension id: ${extension.id}`);
  }
  extensions.value = [...extensions.value, extension];
  // 模块在 App setup 前后加载都安全；已初始化的场景（测试/HMR）立即安装。
  if (appContext.value) installHooks(extension, appContext.value);
}

function installHooks(extension: PanelExtension, context: PanelAppContext): void {
  try {
    extension.hooks?.setup?.(context);
  } catch (error) {
    console.error(`[panel-extension:${extension.id}] setup failed`, error);
  }
}

/** 由应用壳调用一次。扩展之间使用独立命名空间，互不知道对方实现。 */
export function setupPanelExtensions(context: PanelAppContext): void {
  appContext.value = context;
  for (const extension of extensions.value) installHooks(extension, context);
}

/** 扩展注册表变化时通知布局/入口行重算。 */
export const panelExtensionsRevision = computed(() => extensions.value);

/** 调用方传入当前上游的模块 ID；只有入口和对应面板都注册才接管。 */
export function ownsInstanceUi(moduleId: string): boolean {
  return extensions.value.some((ext) => ext.id === moduleId && !!ext.instancePlatform &&
    moduleId === `echo-agent.instance.${ext.instancePlatform}` &&
    ext.entries?.some((entry) => ext.overlays?.some((overlay) => overlay.id === entry.id)));
}

export function panelEntryActions(context: PanelSlotContext): Array<{
  extensionId: string;
  action: PanelEntryAction;
  overlayId: string;
}> {
  // 读取 shallowRef 使 computed 在注册扩展后更新。
  void extensions.value;
  const result: Array<{ extensionId: string; action: PanelEntryAction; overlayId: string }> = [];
  for (const extension of extensions.value) {
    for (const action of extension.entries ?? []) {
      if (!action.when(context)) continue;
      result.push({ extensionId: extension.id, action, overlayId: overlayId(extension.id, action.id) });
    }
  }
  return result;
}

/**
 * 主区视图的完整 id（`ext:<extensionId>:<viewId>`）。
 *
 * 加命名空间的原因与 overlay 相同：`mainViews[].id` 只需在扩展内唯一，两个扩展
 * 都写 `docs` 是完全正常的。持久化到 `view` 偏好里的必须是完整 id，否则刷新后
 * 会切到"另一个扩展的同名视图"。
 */
export function mainViewId(extensionId: string, viewId: string): string {
  return `ext:${extensionId}:${viewId}`;
}

/** 全部可用主区视图（按注册顺序；`context` 用于 `when` 门控）。 */
export function panelMainViews(context: PanelSlotContext): Array<{
  extensionId: string;
  view: PanelMainView;
  viewId: string;
}> {
  void extensions.value;
  return extensions.value.flatMap((extension) =>
    (extension.mainViews ?? [])
      .filter((view) => (view.when ? view.when(context) : true))
      .map((view) => ({
        extensionId: extension.id,
        view,
        viewId: mainViewId(extension.id, view.id),
      })),
  );
}

/** 按完整 id 找一个主区视图（找不到 = 扩展被卸载 / 门控关闭）。 */
export function findMainView(context: PanelSlotContext, id: string): {
  extensionId: string;
  view: PanelMainView;
  viewId: string;
} | null {
  return panelMainViews(context).find((item) => item.viewId === id) ?? null;
}

export function panelOverlays(): Array<{
  extensionId: string;
  overlay: PanelOverlay;
  overlayId: string;
}> {
  void extensions.value;
  return extensions.value.flatMap((extension) =>
    (extension.overlays ?? []).map((overlay) => ({
      extensionId: extension.id,
      overlay,
      overlayId: overlayId(extension.id, overlay.id),
    })),
  );
}

export function panelRailCards(teamId: string | null): PanelRailCard[] {
  void extensions.value;
  return extensions.value.flatMap((extension) =>
    (extension.railCards?.(teamId) ?? []).map((card) => ({
      ...card,
      id: railCardId(extension.id, card.id),
    })),
  );
}

export function panelRailCardIds(): string[] {
  void extensions.value;
  return extensions.value.flatMap((extension) =>
    (extension.railCardSlots ?? []).map((id) => railCardId(extension.id, id)),
  );
}

export function teamLanding(teamId: string | null): string | null {
  for (const extension of extensions.value) {
    const landing = extension.hooks?.teamLanding?.(teamId);
    if (landing) return landing;
  }
  return null;
}

export function beforeSessionPick(sessionId: string): void {
  const context = appContext.value;
  if (!context) return;
  for (const extension of extensions.value) {
    try {
      extension.hooks?.beforeSessionPick?.(sessionId, context);
    } catch (error) {
      console.error(`[panel-extension:${extension.id}] beforeSessionPick failed`, error);
    }
  }
}

export function panelSessionPresentation(session: SessionInfo): { tag: string; tagTone?: 'accent' } | null {
  for (const extension of extensions.value) {
    const presentation = extension.hooks?.sessionPresentation?.(session);
    if (presentation) return presentation;
  }
  return null;
}

/** 是否有任一扩展报告该会话仍有运行中的任务（`kind` 可选过滤）。 */
export function panelSessionBusy(
  core: string | null,
  sessionId: string,
  kind?: string,
): boolean {
  return extensions.value.some((extension) => {
    try {
      return extension.hooks?.sessionBusy?.(core, sessionId, kind) === true;
    } catch (error) {
      console.error(`[panel-extension:${extension.id}] sessionBusy failed`, error);
      return false;
    }
  });
}

/** 通知所有扩展：用户取消了该会话的工作。 */
export function panelCancelSessionWork(core: string | null, sessionId: string): void {
  for (const extension of extensions.value) {
    try {
      extension.hooks?.cancelSessionWork?.(core, sessionId);
    } catch (error) {
      console.error(`[panel-extension:${extension.id}] cancelSessionWork failed`, error);
    }
  }
}

/** 通知所有扩展：某个上游 core 被移除。 */
export function panelCoreRemoved(core: string): void {
  for (const extension of extensions.value) {
    try {
      extension.hooks?.onCoreRemoved?.(core);
    } catch (error) {
      console.error(`[panel-extension:${extension.id}] onCoreRemoved failed`, error);
    }
  }
}

/** 问扩展"这个工具的图标是哪一类"（壳的封闭词汇；null = 不认识）。 */
export function panelToolIcon(toolName: string): string | null {
  for (const extension of extensions.value) {
    try {
      const icon = extension.hooks?.toolPresentation?.({ name: toolName })?.icon;
      if (icon) return icon;
    } catch (error) {
      console.error(`[panel-extension:${extension.id}] toolPresentation(icon) failed`, error);
    }
  }
  return null;
}

/** 问扩展"这个工具怎么呈现"（第一个认领的赢）。 */
export function panelToolPresentation(
  tool: { name: string; input?: string },
): { label?: string; phase?: 'subagent'; icon?: string } | null {
  for (const extension of extensions.value) {
    try {
      const presentation = extension.hooks?.toolPresentation?.(tool);
      if (presentation) return presentation;
    } catch (error) {
      console.error(`[panel-extension:${extension.id}] toolPresentation failed`, error);
    }
  }
  return null;
}

/**
 * 问扩展"这条链接你要接管吗"（第一个认领的赢）。
 *
 * `false` = 没人认领，调用方应保持链接的默认行为。异常算"不认领"：一个扩展
 * 在 click 里抛错不该把用户的这次点击吞掉。
 */
export function panelLinkAction(href: string, context: PanelSlotContext): boolean {
  if (!href) return false;
  for (const extension of extensions.value) {
    try {
      if (extension.hooks?.linkAction?.(href, context)) return true;
    } catch (error) {
      console.error(`[panel-extension:${extension.id}] linkAction failed`, error);
    }
  }
  return false;
}

export function acceptPanelEvent(event: unknown): boolean {
  for (const extension of extensions.value) {
    try {
      if (extension.hooks?.acceptEvent?.(event) === false) return false;
    } catch (error) {
      console.error(`[panel-extension:${extension.id}] acceptEvent failed`, error);
    }
  }
  return true;
}

/**
 * 问扩展"这次工具调用要不要内嵌卡片渲染"（第一个认领的赢；`null` = 没人领，
 * 调用方按普通工具行 / 工作 chip 组渲染）。
 *
 * 与 [`panelToolPresentation`] 的分工：那个是"工具行的标签与图标"（呈现），
 * 这个是"整条工具调用的展示形态"（接管渲染）。
 */
export function panelInlineTool(
  tool: PanelInlineTool,
): { extensionId: string; renderer: PanelInlineToolRenderer } | null {
  for (const extension of extensions.value) {
    for (const renderer of extension.inlineTools ?? []) {
      try {
        if (renderer.matches(tool)) return { extensionId: extension.id, renderer };
      } catch (error) {
        console.error(`[panel-extension:${extension.id}] inlineTools.matches failed`, error);
      }
    }
  }
  return null;
}

/**
 * 通知全部扩展：数据可能过期了，各自重拉（`hooks.resync`）。
 *
 * 单个扩展抛错不影响其它扩展（一个扩展的 bug 不该让整个面板的重同步失败）。
 */
export function notifyPanelExtensionsResync(reason: 'gap' | 'reload'): void {
  for (const extension of extensions.value) {
    try {
      extension.hooks?.resync?.(reason);
    } catch (error) {
      console.error(`[panel-extension:${extension.id}] resync failed`, error);
    }
  }
}

export function overlayId(extensionId: string, id: string): string {
  return `extension:${extensionId}:${id}`;
}

export function railCardId(extensionId: string, id: string): string {
  return `extension:${extensionId}:${id}`;
}

/** 仅供单元测试：清掉模块级注册表与 App 生命周期 watcher。 */
export function __resetPanelExtensionsForTest(): void {
  appContext.value = null;
  extensions.value = [];
}

