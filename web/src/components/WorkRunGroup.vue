<script setup lang="ts">
//! 连续工作条目条（2026-10 一般化；前身 ToolRunGroup 仅处理工具调用）：
//! **工具调用与思考（推理）统一为一排小圆角矩形 chip**——同一套通用排布，
//! 横向扩展、空间不足自动换行；点击 chip 在其下方浮现具体内容卡片：
//! - 工具：名称 / 状态 / 耗时 + 入参出参（`ToolTextBlock`：换行保留、复制、
//!   长文本折叠、bash 高亮；bash 出参剥掉 `$ <命令>` 回显）；
//!
//! 自动开合策略（原两组件的语义在此合流，单一"打开项"）：
//! - 工具运行中不自动展开（行保持紧凑）；全部结束且有失败 → 自动展开首个失败项；
//! - 思考播放中（打字机进行 / 真流式未结束）自动展开，播完自动收起；
//! - 用户手动点击过的条目进入"手动优先"：其自动开合不再被覆盖（含失败项）。
//! 同一时刻至多一个详情卡（对比旧实现：工具卡与思考块可同时各自展开）。

import { computed, ref, watch } from 'vue';
import ToolIcon from './ToolIcon.vue';
import PanelIcon from './PanelIcon.vue';
import ReasoningText from './ReasoningText.vue';
import ElapsedText from './ElapsedText.vue';
import ToolTextBlock from './ToolTextBlock.vue';
/** 工具调用条目（原 ToolRunItem，字段不变）。 */
export interface ToolWorkItem {
  kind: 'tool';
  /** 稳定 key（toolCallId 或消息 key） */
  key: string;
  name: string;
  input?: string;
  output?: string | null;
  status?: string;
  /**
   * 展示标签（缺省用 name）：`spawn_subagent` 传任务摘要，
   * 悬停提示与展开详情头部据此显示"这次派了什么活"。
   */
  label?: string;
  time?: string;
  /** 执行开始时间（epoch ms；core 提供，运行中实时计时用） */
  startedAtMs?: number;
  /** 执行总耗时（ms；core 上报，完成后展示为「耗时 X」） */
  elapsedMs?: number;
}

/** 思考（推理）条目。 */
export interface ReasoningWorkItem {
  kind: 'reasoning';
  key: string;
  text: string;
  /** 打字机准入（由调用方按 reasoning-anim.ts 判定；历史回放为 false） */
  animate?: boolean;
  /** 真流式：内容随增量增长（不播打字机） */
  streaming?: boolean;
  time?: string;
}

/** 子代理完成（`<subagent_event>` 合并钩子）条目。 */
export interface SubagentWorkItem {
  kind: 'subagent';
  key: string;
  /** 委派任务摘要（自含背景；悬停/详情头部展示） */
  task?: string;
  /** 子代理结论正文（运行中时结果未到） */
  result?: string;
  /** 完成是否成功（运行中时未定） */
  success?: boolean;
  /** 运行中：chip 呼吸 + 转圈点；详情提示「结果未到」 */
  running?: boolean;
  time?: string;
  /** 委派的 API profile 名（`spawn_subagent.profile`；未指定 = 继承本 agent）。 */
  profile?: string;
  /** 实际生效的模型名（来自 provider.default_model()）。 */
  model?: string;
}

export type WorkRunItem = ToolWorkItem | ReasoningWorkItem | SubagentWorkItem;

const props = defineProps<{ items: WorkRunItem[] }>();

/**
 * 用户点了详情卡里的下载项（`share_file` 产出的媒体链接）。
 *
 * 本组件不自己拼 URL：`/media/<id>` 要加子路径前缀与 `?core=` 上游提示，
 * 那两件事的权威在 ChatView（它持有当前运行区域）。这里只把 href 交上去。
 */
const emit = defineEmits<{ (event: 'download', href: string): void }>();

// ── 打开项状态：openKey = 当前详情卡；openBy 标注权威来源 ──────────────
const openKey = ref<string | null>(null);
/** 'user' = 用户手动选中（自动逻辑不覆盖）；'auto' = 自动开合。 */
const openBy = ref<'user' | 'auto' | null>(null);
/** 用户手动点击过的条目（手动优先，自动开合不再覆盖）。 */
const userToggled = ref(new Set<string>());
/** 已播完打字机的思考条目（重开详情不重播）。 */
const playedTyping = ref(new Set<string>());

const openItem = computed<WorkRunItem | null>(
  () => props.items.find((i) => i.key === openKey.value) ?? null,
);
const openToolItem = computed<ToolWorkItem | null>(() =>
  openItem.value?.kind === 'tool' ? openItem.value : null,
);
const openReasoningItem = computed<ReasoningWorkItem | null>(() =>
  openItem.value?.kind === 'reasoning' ? openItem.value : null,
);
const openSubagentItem = computed<SubagentWorkItem | null>(() =>
  openItem.value?.kind === 'subagent' ? openItem.value : null,
);

// ── 工具：运行/失败信号（原 ToolRunGroup 逻辑）─────────────────────────
/** 运行中：图标行转圈；默认折叠。 */
const hasRunning = computed(() =>
  props.items.some((i) => i.kind === 'tool' && i.status === 'running'),
);
/** 有失败：完成态下保持展开（首个失败项）——工具失败与子代理失败同策略。 */
const firstFailedKey = computed(
  () =>
    props.items.find(
      (i) =>
        (i.kind === 'tool' && i.status === 'failed') ||
        (i.kind === 'subagent' && i.running !== true && i.success === false),
    )?.key ?? null,
);

// ── 思考：播放中判定（打字机进行 / 真流式未结束）───────────────────────
function reasoningActive(item: ReasoningWorkItem): boolean {
  if (item.text.length === 0) return false;
  if (item.streaming === true) return true;
  return item.animate === true && !playedTyping.value.has(item.key);
}

/** 打字机播放完成 → 记账 + 重估（自动展开的详情同口径收起）。 */
function onReasoningDone(key: string) {
  playedTyping.value.add(key);
  reconcile();
}

// ── 打开项重估（自动开合的唯一决策点）────────────────────────────────
// 优先级：用户选中保持 > 播放中的思考 > 静止后的失败项 > 收起。
function reconcile() {
  if (openBy.value === 'user') {
    if (openKey.value !== null && props.items.some((i) => i.key === openKey.value)) return;
    // 用户选中的项被移除（如会话清空）→ 退回自动逻辑
    openKey.value = null;
    openBy.value = null;
  }
  const active = [...props.items]
    .reverse()
    .find(
      (i): i is ReasoningWorkItem =>
        i.kind === 'reasoning' && reasoningActive(i) && !userToggled.value.has(i.key),
    );
  if (active) {
    openKey.value = active.key;
    openBy.value = 'auto';
    return;
  }
  if (
    !hasRunning.value &&
    firstFailedKey.value !== null &&
    !userToggled.value.has(firstFailedKey.value)
  ) {
    openKey.value = firstFailedKey.value;
    openBy.value = 'auto';
    return;
  }
  openKey.value = null;
  openBy.value = null;
}

// 状态信号：条目增删 / 工具状态 / 思考流式起止 / 子代理运行态——任一变化触发重估。
watch(
  () =>
    props.items
      .map((i) => {
        if (i.kind === 'tool') return `t:${i.key}:${i.status ?? ''}`;
        if (i.kind === 'subagent') {
          return `s:${i.key}:${i.running ? 1 : 0}:${i.success === false ? 'f' : ''}`;
        }
        return `r:${i.key}:${i.streaming ? 1 : 0}:${i.animate ? 1 : 0}`;
      })
      .join('|'),
  () => reconcile(),
  { immediate: true },
);

function toggle(key: string) {
  userToggled.value.add(key);
  if (openKey.value === key) {
    openKey.value = null;
    openBy.value = null;
  } else {
    openKey.value = key;
    openBy.value = 'user';
  }
}

// ── chip 折叠（2026-11 性能止血）───────────────────────────────────────
//
// 一回合里工具与思考可能连续几十上百条：本机实测（`echo-sessions-base.json`，
// 1024 条时间线）单组最大 **270 个 chip**，6 组超过 50，平均 66.6。全量铺开有
// 两个后果：
//   1. DOM 数量（270 chip ≈ 1000+ 节点）。行级缓存只保证"没变化的行不重建"，
//      而**变化的那一行**一旦重建就是整行 270 个 chip 全 diff——流式 delta
//      恰好总落在最后一条上，也就是最大的那一组；
//   2. 读不出"这一轮干了什么"：270 个图标摊成几屏，没有起点也没有终点。
//
// 折叠窗口 = 头 3（这一轮怎么开始的）+ 尾 24（刚刚发生了什么），中间收成
// 一枚「…N」chip，点开即全量。**被展开的条目（openKey）强制留在窗口里**——
// 否则会出现"详情卡开着、对应 chip 被折叠吃掉"的自相矛盾。
const FOLD_THRESHOLD = 32;
const FOLD_HEAD = 3;
const FOLD_TAIL = 24;

/** 用户点过「…N」= 本轮全量渲染（新条目继续追加在尾部）。 */
const allExpanded = ref(false);

/** 是否折叠（条目数未超阈值 / 已全量展开 → 不折叠）。 */
const folded = computed(() => !allExpanded.value && props.items.length > FOLD_THRESHOLD);

/**
 * 一段 chip 序列：`hidden` 有值 = 折叠占位（此时 `items` 为空）。
 *
 * 用可选字段而不是可辨识联合：模板里 `seg.hidden !== undefined` 一处判断就能
 * 同时收窄分支，`vue-tsc` 不必推联合成员。
 */
interface ChipSegment {
  key: string;
  items: WorkRunItem[];
  hidden?: number;
}

const chipSegments = computed<ChipSegment[]>(() => {
  const items = props.items;
  if (!folded.value) return [{ key: 'all', items }];
  const head = items.slice(0, FOLD_HEAD);
  const tail = items.slice(-FOLD_TAIL);
  const shown = new Set([...head, ...tail].map((item) => item.key));
  // 手动展开 / 自动展开（思考播放中、失败项）的条目：在窗口外就钉住。
  const pinned = openKey.value && !shown.has(openKey.value)
    ? items.filter((item) => item.key === openKey.value)
    : [];
  for (const item of pinned) shown.add(item.key);
  const hidden = items.length - shown.size;
  return [
    { key: 'head', items: head },
    ...(hidden > 0 ? [{ key: 'fold', items: [], hidden } as ChipSegment] : []),
    ...(pinned.length ? [{ key: 'pinned', items: pinned }] : []),
    { key: 'tail', items: tail },
  ];
});

/** 折叠占位的悬停 / 无障碍文案。 */
function foldLabel(hidden: number): string {
  return `展开中间被折叠的 ${hidden} 个条目（共 ${props.items.length} 个）`;
}
// ── 悬停 / 角标 / 详情文案 ──────────────────────────────────────────
const STATUS_LABEL: Record<string, string> = {
  running: '运行中',
  succeeded: '成功',
  failed: '失败',
  // 回合已结束但前端没收到该次调用的结果事件（ToolResult 丢失）：
  // 不代表执行失败，只表示没回执——不读秒、不染红（2026-10）。
  unknown: '未收到回执',
};

/**
 * 从工具出参里挑出**可下载的媒体链接**。
 *
 * 为什么需要它：工具出参在面板里是 `<pre>` 纯文本——`share_file` 返回的
 * Markdown 链接在这里不会被渲染成 `<a>`，用户看到一串看不懂的 URL，点不了。
 * 而模型"把链接写进回复"并不是可靠保证（它可能只说了"已发给你"）。
 *
 * 判据只认 `/media/<id>`：id 字符集与服务端 `valid_media_id` 一致
 * （`[A-Za-z0-9._-]`），`?name=` 可选。不做通用 URL 提取——那是另一种语义
 * （外链），不该在这里顺手扩张。
 */
const MEDIA_LINK_RE = /\/media\/[A-Za-z0-9._-]+(?:\?name=[^\s)\]]*)?/g;

function downloadLinks(text: string | null | undefined): { href: string; label: string }[] {
  if (!text) return [];
  const seen = new Set<string>();
  const out: { href: string; label: string }[] = [];
  for (const match of text.matchAll(MEDIA_LINK_RE)) {
    const href = match[0];
    if (seen.has(href)) continue;
    seen.add(href);
    out.push({ href, label: labelOfMediaLink(href) });
  }
  return out;
}

/** 链接的显示名：优先 `?name=`，其次 id 本身。 */
function labelOfMediaLink(href: string): string {
  const query = href.split('?')[1] ?? '';
  const raw = query
    .split('&')
    .map((pair) => pair.split('='))
    .find(([key]) => key === 'name')?.[1];
  if (!raw) return href.replace('/media/', '');
  try {
    return decodeURIComponent(raw);
  } catch {
    // 编码坏了不该让整张卡渲染失败：退回归一化后的 id。
    return href.replace('/media/', '').split('?')[0] ?? href;
  }
}

/** 字数（完整）：如 "1.2k 字"。 */
function fmtCharCount(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k 字` : `${n} 字`;
}
/** 字数（角标紧凑）：如 "1.2k"。 */
function fmtCharCompact(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : `${n}`;
}

/** 思考详情状态：播放中提示 / 静止字数。 */
function reasoningStatusText(item: ReasoningWorkItem): string {
  if (item.streaming) return '实时输出…';
  if (reasoningActive(item)) return '正在推演…';
  return fmtCharCount(item.text.length);
}
// ── 耗时显示：读秒已迁到叶子组件 `ElapsedText`（2026-10 性能拆分）────────
//
// 此前这里是「组内 `now` ref + 50ms setInterval」，而 `elapsedOf/badgeOf/
// durationLabel/titleOf` 都在组内读它 —— **每次 tick 都把整行 chip 连同详情卡
// 一起重渲染**。工作行一多（一回合数十行、上百个 chip），20 Hz × 整行 diff
// 就是纯粹的定时器开销，也是「工作行多了就卡」的常驻来源（实测见
// `ElapsedText.vue` 头注）。现在定时器只活在叶子组件里，父组件 render 与
// tick 彻底解耦。

/**
 * chip 角标是否出现（工具运行中才显示耗时；思考的字数角标另有判据）。
 *
 * 与旧 `badgeOf(item)` 返回 null 的条件等价：running 但没有起点也没有终值
 * 耗时时不显示（否则会渲染出一个空角标）。
 */
function toolBadgeVisible(item: WorkRunItem): boolean {
  if (item.kind !== 'tool' || item.status !== 'running') return false;
  return typeof item.elapsedMs === 'number' || typeof item.startedAtMs === 'number';
}

/** 详情头耗时胶囊是否出现（同上：无从计算时整块不渲染）。 */
function durationVisible(item: ToolWorkItem | null): boolean {
  if (!item) return false;
  return typeof item.elapsedMs === 'number' || typeof item.startedAtMs === 'number';
}

// ── 入参 / 出参块（2026-12 可读性）：bash 的显示规整 ──────────────────
/** 入参块折叠阈值（行）：多数命令 1 行，超 12 行的长脚本默认折起来。 */
const TOOL_INPUT_MAX_LINES = 12;
/** 出参块折叠阈值（行）：超 20 行的输出默认折叠（此前是 220px 小滚动框）。 */
const TOOL_OUTPUT_MAX_LINES = 20;

/**
 * 入参块的高亮语言：只有 `bash` 会给命令原文（其它工具是 `{k=v}` 摘要，高亮
 * 没意义）。`bash-exec` 的入参仍是摘要（带 session_id），不在此列。
 */
function toolInputLang(item: ToolWorkItem): string {
  return item.name === 'bash' ? 'bash' : '';
}

/**
 * 出参块显示的文本：**剥掉 bash 开头的 `$ <命令>` 回显**。
 *
 * Core 的 bash 工具把 `$ {cmd}\n` 放在结果最前面（`coding.rs`），命令本身
 * 已经在入参块里原样展示——不剥就变成同一条命令看两遍、真输出被挤下去。
 * 只在回显与入参**逐字一致**时剥（旧历史里的入参是 `{command=…}` 摘要，对不
 * 上就保持原样，不猜）。
 */
function toolOutputText(item: ToolWorkItem): string {
  const out = item.output ?? '';
  if (item.name !== 'bash' || !item.input) return out;
  const echo = `$ ${item.input}\n`;
  return out.startsWith(echo) ? out.slice(echo.length) : out;
}

/** 当前展开的工具的出参文本（剥回显 + 去尾空白）；空 = 不渲染出参块。 */
const openToolOutputText = computed(() => {
  const item = openToolItem.value;
  return item ? toolOutputText(item).replace(/\s+$/, '') : '';
});

/** 悬停提示里的入参预览：第一行最多 60 字（同一行里多个 bash 才分得清）。 */
function inputPreview(item: ToolWorkItem): string {
  const first = (item.input ?? '').split('\n')[0]?.trim() ?? '';
  return first.length > 60 ? `${first.slice(0, 59)}…` : first;
}
/** 运行/成功/失败 状态文案。 */
function subagentLabel(item: SubagentWorkItem): string {
  if (item.running) return '子代理运行中';
  return item.success === false ? '子代理失败' : '子代理完成';
}
/** 详情头状态胶囊（与工具状态同款三态色）。 */
function subagentStatus(item: SubagentWorkItem): { label: string; cls: string } {
  if (item.running) return { label: '运行中', cls: 'running' };
  return item.success === false
    ? { label: '失败', cls: 'failed' }
    : { label: '成功', cls: 'succeeded' };
}
/** 任务摘要单行化（悬停/详情头部）。 */
function subagentTaskLine(item: SubagentWorkItem): string {
  return (item.task ?? '').replace(/\s+/g, ' ').trim();
}
/** 结论正文（空结果占位；运行中提示结果未到）。 */
function subagentResultText(item: SubagentWorkItem): string {
  if (item.running) return '（结果未到）';
  return item.result?.trim() || '（无结果内容）';
}

/** chip 失败态（工具失败 / 子代理失败，自动展开策略共用）。 */
function chipFailed(item: WorkRunItem): boolean {
  if (item.kind === 'tool') return item.status === 'failed';
  return item.kind === 'subagent' && item.running !== true && item.success === false;
}

/** chip 活动态（思考播放中 / 子代理运行中，呼吸提示）。 */
function chipActive(item: WorkRunItem): boolean {
  if (item.kind === 'reasoning') return reasoningActive(item);
  return item.kind === 'subagent' && item.running === true;
}

/** chip 悬停提示。 */
function titleOf(item: WorkRunItem): string {
  if (item.kind === 'tool') {
    const parts = [item.label ?? item.name];
    // 没有显式 label 的工具（bash / read_file …）：悬停补一段入参首行，
    // 同一排多个同类 chip 才分得清哪次是哪次（label 已带任务摘要的不重复）。
    if (!item.label) {
      const preview = inputPreview(item);
      if (preview) parts.push(preview);
    }
    if (item.status) parts.push(STATUS_LABEL[item.status] ?? item.status);
    // 悬停文案只写**终值**耗时：运行中的读秒在 chip 角标与详情头（`ElapsedText`），
    // 若这里也读秒，title 属性会随 50ms tick 反复改写（父组件已不 tick）。
    if (typeof item.elapsedMs === 'number') parts.push(`耗时 ${item.elapsedMs}ms`);
    return parts.join(' · ');
  }
  if (item.kind === 'subagent') {
    const parts = [subagentLabel(item)];
    const task = subagentTaskLine(item);
    if (task) parts.push(task);
    if (item.time) parts.push(item.time);
    return parts.join(' · ');
  }
  return `思考 · ${reasoningStatusText(item)}`;
}

/** chip 无障碍标签。 */
function ariaOf(item: WorkRunItem): string {
  if (item.kind === 'tool') return item.label ?? item.name;
  if (item.kind === 'subagent') return subagentLabel(item);
  return '思考';
}
</script>

<template>
  <div class="work-run-group" :class="{ 'work-run-group--running': hasRunning }">
    <div class="work-run-group__row">
      <template v-for="seg in chipSegments" :key="seg.key">
        <!-- 折叠占位：中间那一长串收成一枚可点开的 chip（见 setup 里的
             FOLD_THRESHOLD 说明）。与普通 chip 同高，折叠/展开不改变行高基准。 -->
        <button
          v-if="seg.hidden !== undefined"
          type="button"
          class="work-run-group__chip work-run-group__chip--fold"
          :title="foldLabel(seg.hidden)"
          :aria-label="foldLabel(seg.hidden)"
          :aria-expanded="false"
          @click="allExpanded = true"
        >
          …{{ seg.hidden }}
        </button>
        <template v-else>
          <button
            v-for="item in seg.items"
            :key="item.key"
            type="button"
            class="work-run-group__chip"
            :class="[
              `work-run-group__chip--${item.kind}`,
              {
                'work-run-group__chip--open': openKey === item.key,
                'work-run-group__chip--failed': chipFailed(item),
                'work-run-group__chip--active': chipActive(item),
              },
            ]"
            :title="titleOf(item)"
            :aria-label="ariaOf(item)"
            @click="toggle(item.key)"
          >
            <ToolIcon
              v-if="item.kind === 'tool'"
              :name="item.name"
              :loading="item.status === 'running'"
            />
            <!-- 思考：双闪星（几何来自 ui-frame 注册表 `sparkle`） -->
            <PanelIcon
              v-else-if="item.kind === 'reasoning'"
              class="work-run-group__think"
              name="sparkle"
              :size="14"
            />
            <!-- 子代理：分叉流程（一任务派出一子代理；注册表 `network`） -->
            <PanelIcon
              v-else
              class="work-run-group__agent"
              name="network"
              :size="14"
            />
            <span v-if="chipFailed(item)" class="work-run-group__dot work-run-group__dot--failed" />
            <span
              v-if="item.kind === 'subagent' && item.running"
              class="work-run-group__dot work-run-group__dot--live"
            />
            <!-- 工具角标：运行中耗时（读秒在叶子组件里，不再带着整行一起重渲染） -->
            <span v-if="toolBadgeVisible(item)" class="work-run-group__badge">
              <ElapsedText
                :started-at-ms="(item as ToolWorkItem).startedAtMs"
                :elapsed-ms="(item as ToolWorkItem).elapsedMs"
                :running="true"
                compact
              />
            </span>
            <!-- 思考角标：播放中的字数（内容一变本来就要重渲染，留在组内） -->
            <span
              v-else-if="item.kind === 'reasoning' && reasoningActive(item)"
              class="work-run-group__badge work-run-group__badge--reasoning"
            >
              {{ fmtCharCompact(item.text.length) }}
            </span>
          </button>
        </template>
      </template>
      <!-- 全量展开后给一个收口（否则 270 个 chip 只能靠刷新回去） -->
      <button
        v-if="allExpanded && items.length > FOLD_THRESHOLD"
        type="button"
        class="work-run-group__chip work-run-group__chip--fold work-run-group__chip--unfold"
        title="收起中间条目，只看最近的一段"
        aria-label="收起中间条目"
        :aria-expanded="true"
        @click="allExpanded = false"
      >
        收起
      </button>
    </div>

    <div v-if="openItem" class="work-run-group__detail">
      <!-- 工具：名称 / 时间 / 耗时 / 状态 + 入参出参 -->
      <template v-if="openToolItem">
        <div class="work-run-group__detail-head">
          <ToolIcon :name="openToolItem.name" class="work-run-group__detail-icon" />
          <span class="work-run-group__detail-name">{{ openToolItem.label ?? openToolItem.name }}</span>
          <span v-if="openToolItem.time" class="work-run-group__detail-time">{{ openToolItem.time }}</span>
          <span v-if="durationVisible(openToolItem)" class="work-run-group__detail-duration">
            <ElapsedText
              :started-at-ms="openToolItem.startedAtMs"
              :elapsed-ms="openToolItem.elapsedMs"
              :running="openToolItem.status === 'running'"
            />
          </span>
          <span
            v-if="openToolItem.status"
            class="work-run-group__detail-status"
            :class="`work-run-group__detail-status--${openToolItem.status}`"
          >
            {{ STATUS_LABEL[openToolItem.status] ?? openToolItem.status }}
          </span>
        </div>
        <ToolTextBlock
          v-if="openToolItem.input"
          :text="openToolItem.input"
          variant="input"
          :lang="toolInputLang(openToolItem)"
          :max-lines="TOOL_INPUT_MAX_LINES"
        />
        <ToolTextBlock
          v-if="openToolOutputText"
          :text="openToolOutputText"
          variant="output"
          :failed="openToolItem.status === 'failed'"
          :max-lines="TOOL_OUTPUT_MAX_LINES"
        />
        <!-- 出参里的媒体链接（`share_file`）：`<pre>` 不会渲染 Markdown，
             所以这里给一排可点的下载项，别让用户对着裸 URL 干瞪眼。 -->
        <div
          v-if="downloadLinks(openToolItem.output).length"
          class="work-run-group__downloads"
        >
          <button
            v-for="link in downloadLinks(openToolItem.output)"
            :key="link.href"
            type="button"
            class="work-run-group__download"
            :title="`下载 ${link.label}`"
            @click="emit('download', link.href)"
          >
            <PanelIcon name="download" :size="14" />
            <span class="work-run-group__download-name">{{ link.label }}</span>
          </button>
        </div>
      </template>

      <!-- 思考：标题 / 时间 / 播放状态 + 正文（ReasoningText） -->
      <template v-else-if="openReasoningItem">
        <div class="work-run-group__detail-head">
          <PanelIcon
            class="work-run-group__detail-icon"
            name="sparkle"
            :size="14"
            tone="reasoning"
          />
          <span class="work-run-group__detail-name work-run-group__detail-name--reasoning">思考</span>
          <span v-if="openReasoningItem.time" class="work-run-group__detail-time">{{ openReasoningItem.time }}</span>
          <span
            class="work-run-group__detail-status work-run-group__detail-status--reasoning"
            :class="{ 'work-run-group__detail-status--live': reasoningActive(openReasoningItem) }"
          >
            {{ reasoningStatusText(openReasoningItem) }}
          </span>
        </div>
        <div class="work-run-group__body">
          <ReasoningText
            :text="openReasoningItem.text"
            :animate="openReasoningItem.animate === true && !playedTyping.has(openReasoningItem.key)"
            :streaming="openReasoningItem.streaming === true"
            @done="onReasoningDone(openReasoningItem.key)"
          />
        </div>
      </template>

      <!-- 子代理：任务 / 时间 / 运行配置 / 状态 + 结论正文 -->
      <template v-else-if="openSubagentItem">
        <div class="work-run-group__detail-head">
          <PanelIcon
            class="work-run-group__detail-icon"
            name="network"
            :size="14"
            tone="subagent"
          />
          <details class="work-run-group__detail-task">
            <summary class="work-run-group__detail-name work-run-group__detail-name--agent">
              {{ subagentTaskLine(openSubagentItem) || subagentLabel(openSubagentItem) }}
            </summary>
            <pre class="work-run-group__task-full">{{ openSubagentItem.task || '' }}</pre>
          </details>
          <span v-if="openSubagentItem.time" class="work-run-group__detail-time">{{ openSubagentItem.time }}</span>
          <span
            v-if="openSubagentItem.profile || openSubagentItem.model"
            class="work-run-group__detail-runtime"
            :title="`API profile: ${openSubagentItem.profile || '(继承)'}；模型: ${openSubagentItem.model || '未知'}`"
          >
            {{ openSubagentItem.profile || '(继承)' }}<template v-if="openSubagentItem.model"> · {{ openSubagentItem.model }}</template>
          </span>
          <span
            class="work-run-group__detail-status"
            :class="`work-run-group__detail-status--${subagentStatus(openSubagentItem).cls}`"
          >
            {{ subagentStatus(openSubagentItem).label }}
          </span>
        </div>
        <pre class="work-run-group__pre work-run-group__pre--output">{{ subagentResultText(openSubagentItem) }}</pre>
      </template>
    </div>
  </div>
</template>

<style scoped>
.work-run-group {
  display: flex;
  flex-direction: column;
  gap: 5px;
  /* 外边距交给滚动容器 gap 统一控制（紧凑化：工作行 6px 紧排）。 */
  margin: 0;
}

/* 折叠态：chip 行，横向扩展、空间不足自动下移一行 */
.work-run-group__row {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.work-run-group__chip {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  /* 宽度自适应（2026-10-26 用户要求）：角标是 chip **内部**的行内元素，
     有角标时向右撑开，没有时仍正好 30px（min-width 兜底、图标居中不变）。
     此前是 `width: 30px` + 角标绝对定位 —— chip 恒 30 宽，而角标实测
     23~40px（"0.8s"=25 / "1.234s"=35 / "12.345s"=40），只能压在 15px 的
     图标上并溢出 chip 左边缘（实测左溢 7~12px），观感就是"角标糊住图标"。 */
  min-width: 30px;
  height: 26px;
  gap: 4px;
  border-radius: 8px;
  border: 1px solid var(--panel-glass-border);
  /* 材质（2026-10 性能修复）：**不再用 `backdrop-filter`**。
     chip 坐在消息托盘（`--nm-chat-tray-bg`，实色）上，模糊一块纯色背景在
     数学上等于原色——所以 blur(12px) 在这里是纯开销：它给每个 chip 建一个
     合成层，滚动/重绘时都要回读身后的内容。实测 1200 个 chip（=200 工作行）：
       带 backdrop-filter：滚动帧均值 23.1 ms、p95 39.9 ms、掉帧 15/89
       换成等价实色：      滚动帧均值 16.67 ms、p95 16.8 ms、掉帧 0/89
     （本机无头 Chrome，1600×1000；iOS 上这类图层还会在滚动中出现滞后——
     观感即"工作行错位"。）
     等价合成色 = 托盘色 + 40% surface-raised，与原来的半透明叠加结果相同：
     像素对比 A/B 仅 0.47% 差异、chip 区域平均色 210.1 → 210.0。 */
  background: color-mix(in srgb, var(--nm-surface-raised) 40%, var(--nm-chat-tray-bg));
  color: var(--nm-text-secondary);
  cursor: pointer;
  /* 左右各 4px：图标独在时内容 15+8=23 < min-width 30（居中，观感与旧版
     完全一致）；带角标时角标不会贴到 chip 右边框上。 */
  padding: 0 4px;
  box-shadow: 0 3px 8px var(--nm-shadow-dark, rgba(0, 0, 0, 0.25));
  transition: color 0.15s ease, border-color 0.15s ease, transform 0.15s ease;
}
.work-run-group__chip:hover {
  color: var(--nm-text-primary);
  transform: translateY(-1px);
}
.work-run-group__chip--open {
  color: var(--panel-accent);
  border-color: color-mix(in srgb, var(--panel-accent) 55%, transparent);
}
.work-run-group__chip--failed {
  color: var(--panel-err);
}
/* 尺寸不再由这里规定：`PanelIcon` 的 `:size` 会出 width/height 属性，而 ToolIcon
   的尺寸由它自己的 CSS 给（见 ToolIcon.vue）。
   原来这里写的是固定 15px —— 既不在 §8 的枚举档（12/14/16/18/20/24/32）里，又会
   **覆盖** PanelIcon 的 `:size`（CSS 的 width/height 优先于 SVG 的属性），于是模板
   上写 `:size="14"` 实际渲染 15px。 */
.work-run-group__chip svg {
  flex: 0 0 auto;
}

/* 折叠占位（「…N」与「收起」）：虚线框 + 等宽数字，一眼看出"这不是一个工具"。
   与普通 chip 同高（26px），折叠/展开只改变换行数，不改变行高基准。 */
.work-run-group__chip--fold {
  border-style: dashed;
  border-color: color-mix(in srgb, var(--nm-text-secondary) 42%, transparent);
  color: var(--nm-text-secondary);
  /* 12px：折叠占位也是**文字**（「…58」/「收起」），跟设置页家族同一条
     下限（2026-12 手机端体检）。chip 高度仍 26，行盒不变。 */
  font-size: 12px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  letter-spacing: 0.02em;
  box-shadow: none;
  opacity: 0.9;
}
.work-run-group__chip--fold:hover {
  border-color: var(--panel-accent);
  color: var(--panel-accent);
  opacity: 1;
}
/* 「收起」比「…N」弱一档：展开是主路径，收起只是收口 */
.work-run-group__chip--unfold {
  font-weight: 500;
  opacity: 0.7;
}

/* 思考 chip：静态为柔和紫（与工具的灰系同族但可辨识），悬停/展开/播放转亮紫 */
.work-run-group__chip--reasoning {
  color: color-mix(in srgb, var(--panel-reasoning) 85%, var(--nm-text-secondary));
}
.work-run-group__chip--reasoning:hover {
  color: var(--panel-reasoning);
}
.work-run-group__chip--reasoning.work-run-group__chip--open {
  color: var(--panel-reasoning);
  border-color: color-mix(in srgb, var(--panel-reasoning) 55%, transparent);
}

/* 子代理 chip：青色系（与既有"子代理完成"行同色），与工具/思考同规格 */
.work-run-group__chip--subagent {
  color: color-mix(in srgb, var(--panel-subagent) 85%, var(--nm-text-secondary));
}
.work-run-group__chip--subagent:hover {
  color: var(--panel-subagent);
}
.work-run-group__chip--subagent.work-run-group__chip--open {
  color: var(--panel-subagent);
  border-color: color-mix(in srgb, var(--panel-subagent) 55%, transparent);
}
.work-run-group__chip--subagent.work-run-group__chip--failed {
  color: var(--panel-err);
}

/* ── 呼吸动画：光晕走伪元素的 opacity，而不是关键帧里改 box-shadow ────────
   为什么（2026-10 性能）：`box-shadow` 参与关键帧 = 每帧重绘该元素；一个
   运行中的工作行里可能有几十个 chip 同时呼吸，20~60 fps 的重绘直接压在
   合成线程之外的主线程上。改成「静态光晕 + 只动 opacity」后动画可交给
   合成器，主线程零成本（视觉等价：光晕由 24%→32% 的强弱变化，仍可见）。 */
.work-run-group__chip::after {
  content: '';
  position: absolute;
  inset: 0;
  border-radius: inherit;
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.2s ease;
}
/* 运行中的工具：整行轻微呼吸（原 ToolRunGroup 行为） */
.work-run-group--running .work-run-group__chip--tool::after {
  box-shadow: 0 3px 12px color-mix(in srgb, var(--panel-accent) 24%, transparent);
  animation: work-run-pulse 1.6s ease-in-out infinite;
}
@keyframes work-run-pulse {
  50% {
    opacity: 1;
  }
}

/* 播放中的思考：紫色呼吸 + 图标闪烁（"正在思考"） */
.work-run-group__chip--reasoning.work-run-group__chip--active::after {
  box-shadow: 0 3px 12px color-mix(in srgb, var(--panel-reasoning) 32%, transparent);
  animation: work-run-pulse 1.6s ease-in-out infinite;
}
.work-run-group__chip--active .work-run-group__think {
  animation: work-think-pulse 1.2s ease-in-out infinite;
}
@keyframes work-think-pulse {
  0%,
  100% {
    opacity: 1;
  }
  50% {
    opacity: 0.35;
  }
}

/* 运行中的子代理：青色呼吸 + 图标闪烁（与思考同语汇、换色区分） */
.work-run-group__chip--subagent.work-run-group__chip--active::after {
  box-shadow: 0 3px 12px color-mix(in srgb, var(--panel-subagent) 32%, transparent);
  animation: work-run-pulse 1.6s ease-in-out infinite;
}
.work-run-group__chip--active .work-run-group__agent {
  animation: work-think-pulse 1.2s ease-in-out infinite;
}

.work-run-group__dot {
  position: absolute;
  top: -3px;
  right: -3px;
  width: 9px;
  height: 9px;
  border-radius: 50%;
  border: 2px solid color-mix(in srgb, var(--panel-accent) 30%, transparent);
  border-top-color: var(--panel-accent);
  animation: work-run-spin 0.8s linear infinite;
  background: var(--nm-bg-color);
}
.work-run-group__dot--failed {
  border: none;
  background: var(--panel-err);
  animation: none;
}
/* 子代理运行中的转圈点：青色（与 chip 同色系） */
.work-run-group__dot--live {
  border-color: color-mix(in srgb, var(--panel-subagent) 30%, transparent);
  border-top-color: var(--panel-subagent);
}
@keyframes work-run-spin {
  to {
    transform: rotate(360deg);
  }
}

/* 展开态：下方浮现的具体内容卡片。
   材质（2026-11 性能修复）：**不再用 `backdrop-filter`**，理由与上面的 chip
   完全相同——本卡片坐在消息托盘（`--nm-chat-tray-bg`，实色）上，模糊一块
   纯色背景在数学上等于原色，所以 blur(16px) 是纯开销：它给每张展开卡建一个
   合成层，滚动与重绘时都要回读身后的内容（`overflow: auto` 里表现更差）。
   等价合成色 = 托盘色 + 46% surface-raised，与原来的半透明叠加结果一致。 */
.work-run-group__detail {
  border-radius: 14px;
  border: 1px solid var(--panel-glass-border);
  background: color-mix(in srgb, var(--nm-surface-raised) 46%, var(--nm-chat-tray-bg));
  box-shadow: var(--panel-glass-shadow-md);
  padding: 8px 10px;
  animation: work-run-enter 0.18s ease-out both;
}
@keyframes work-run-enter {
  from {
    opacity: 0;
    transform: translateY(-4px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

.work-run-group__detail-head {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
}
/* 同一个类挂在两种图标上，尺寸来源不同，所以这里必须给：
   - PanelIcon 自己有 `:size="14"`（出 width/height 属性）；
   - ToolIcon 没有 size prop，靠 `.tool-icon` 的 CSS 决定。
   两条都要落在 14px 这一档，否则详情头里的图标会与文字基线错位。 */
.work-run-group__detail-icon {
  flex: 0 0 auto;
  width: 14px;
  height: 14px;
}
.work-run-group__detail-name {
  font-family: var(--nm-font-mono, monospace);
  /* 12.5 → 13：半像素字号只会在 DPR 折半时变成 6.25 物理像素+重采样，
     既不是 12 也不是 13 的一档。取正文档（13）保住"这是本次运行的标题"。 */
  font-size: 13px;
  color: var(--nm-text-primary);
}
.work-run-group__detail-name--reasoning {
  font-family: inherit;
}
.work-run-group__detail-name--agent {
  font-family: inherit;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.work-run-group__detail-time {
  font-size: 12px;
  color: var(--nm-text-secondary);
}
/* 子代理：任务摘要的原生折叠容器。summary 是既有单行样式（省略号），
   展开时 pre 显示完整任务（多行、保留换行、不省略）。 */
.work-run-group__detail-task {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
}
.work-run-group__detail-task > summary {
  cursor: pointer;
  list-style: none;        /* 去掉浏览器默认三角；统一用我们既有样式 */
  display: block;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.work-run-group__detail-task > summary::-webkit-details-marker { display: none; }
.work-run-group__detail-task[open] > summary {
  white-space: normal;     /* 展开时摘要也允许换行（与 pre 一致） */
  overflow: visible;
}
.work-run-group__task-full {
  margin: 6px 0 0;
  padding: 8px 10px;
  font-size: 12px;
  line-height: 1.55;
  white-space: pre-wrap;
  word-break: break-word;
  background: color-mix(in srgb, var(--nm-surface-color) 50%, transparent);
  border-radius: 6px;
  color: var(--nm-text-secondary);
}
/* 时间戳旁的「profile · model」胶囊：与时间同字号，弱一档视觉权重。 */
.work-run-group__detail-runtime {
  font-size: 12px;
  padding: 1px 8px;
  border-radius: 999px;
  color: var(--panel-subagent, var(--nm-text-secondary));
  background: color-mix(in srgb, var(--panel-subagent, var(--nm-surface-color)) 12%, transparent);
  border: 1px solid color-mix(in srgb, var(--panel-subagent, var(--nm-surface-color)) 30%, transparent);
  white-space: nowrap;
}
.work-run-group__detail-status {
  margin-left: auto;
  font-size: 12px;
  padding: 1px 8px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--nm-surface-color) 60%, transparent);
  color: var(--nm-text-secondary);
}
.work-run-group__detail-status--running {
  color: var(--panel-accent);
}
.work-run-group__detail-status--succeeded {
  color: var(--panel-ok);
}
.work-run-group__detail-status--failed {
  color: var(--panel-err);
}
.work-run-group__detail-status--reasoning.work-run-group__detail-status--live {
  color: var(--panel-reasoning);
  background: color-mix(in srgb, var(--panel-reasoning) 14%, transparent);
}

.work-run-group__pre {
  margin: 6px 0 0;
  max-height: 220px;
  overflow: auto;
  font-size: 12px;
  line-height: 1.55;
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--nm-text-secondary);
}
.work-run-group__pre--output {
  color: var(--nm-text-primary);
}

/* 出参里的下载项（`share_file`）：一行可点的胶囊，名字是真文件名。
   与详情卡的其它元素同一套令牌；不加边框强调——它不是主要动作，
   而是"出参里那个链接点得动"这一件事的最小表达。 */
.work-run-group__downloads {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 8px;
}
.work-run-group__download {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  max-width: 100%;
  padding: 4px 10px;
  border-radius: var(--nm-border-radius-full, 9999px);
  border: 1px solid color-mix(in srgb, var(--panel-accent) 30%, transparent);
  background: transparent;
  color: var(--panel-accent);
  font-size: 12px;
  line-height: 1.5;
  cursor: pointer;
  transition: background 0.15s, border-color 0.15s;
}
.work-run-group__download:hover {
  background: color-mix(in srgb, var(--panel-accent) 12%, transparent);
  border-color: color-mix(in srgb, var(--panel-accent) 55%, transparent);
}
.work-run-group__download:focus-visible {
  outline: 2px solid var(--panel-accent);
  outline-offset: 2px;
}
.work-run-group__download-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 思考正文容器：与详情头留出间距（正文自身滚动窗口见 ReasoningText） */
.work-run-group__body {
  margin-top: 4px;
}

/* chip 角标：工具=运行中实时耗时 / 思考=播放中字数（50ms 刷新）
   ── 行内布局（2026-10-26 用户要求："角标要在 chip 内部的右边，横向撑宽
   chip"）。此前是 `position: absolute; right/bottom: 1px`，即角标**浮在**
   chip 右下角：chip 恒 30×26、图标 15px 居中，而角标本身 23~40px 宽，
   实测必然盖住图标（overlapIcon=true）且向左溢出 chip 外 7~12px —— 读秒
   越长越糊。改成 flex 子项后，chip 由内容决定宽度（min-width 兜底 30px），
   图标与角标左右并排、互不遮挡。 */
.work-run-group__badge {
  flex: 0 0 auto;
  padding: 0 4px;
  border-radius: 6px;
  /* 9 → 11（2026-12 手机端体检）：角标是**耗时数字**（「0.8s」「1.234s」），
     9px 在 375 屏上要贴着看清，而它是判断"这一步卡了多久"的唯一线索。
     11 是 chip 高 26 里还能容纳的上限（行盒 15.4，上下各留 5.3）。 */
  font-size: 11px;
  /* 固定行盒（15.4px 高）：角标出现/消失不会改变 chip 的高度，chip 只横向变化 */
  line-height: 1.4;
  font-variant-numeric: tabular-nums;
  color: var(--panel-accent);
  background: color-mix(in srgb, var(--nm-bg-color) 78%, transparent);
  border: 1px solid color-mix(in srgb, var(--panel-accent) 35%, transparent);
  pointer-events: none;
  white-space: nowrap;
}
.work-run-group__badge--reasoning {
  color: var(--panel-reasoning);
  border-color: color-mix(in srgb, var(--panel-reasoning) 38%, transparent);
}

/* 详情头部时长：运行中实时刷新，完成后固定为总耗时 */
.work-run-group__detail-duration {
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  color: var(--panel-accent);
  padding: 1px 8px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--panel-accent) 14%, transparent);
}
</style>
