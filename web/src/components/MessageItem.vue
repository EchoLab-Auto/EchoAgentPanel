<script setup lang="ts">
//! 消息行（user / agent / system）——面板自组（2026-09-30；2026-10-13 吸收气泡壳；
//! 2026-10-29 外壳改由 ui-frame `NeumorphismCard` 承担，材质零覆盖）。
//!
//! 背景：ui-frame 已移除 chat 组合组件（ChatMessageItem 等）——聊天组合属
//! 产品语义，由宿主自行组装。本组件把「壳」整个交给库的卡片组件
//! （`NeumorphismCard`，**材质零覆盖**：不动阴影档位、底色、圆角），面板侧
//! 只保留**版面**（宽度 / padding）与**对齐**（`align-self`）——
//! 角色区分靠左右对齐一重。正文由延迟加载的
//! `MarkdownLazy` 渲染（2026-10 首屏优化：doc 模块不再静态进入首屏关键路径）；
//! 工作条目行（工具调用 + 思考 + 子代理）由 ChatView 分派给 WorkRunGroup
//! （统一 chip 行）。
//!
//! 语义与迁移前一致：
//! - user 居右、agent 居左（两者同一套卡片材质；正文走 Markdown）、system
//!   居中平铺（细线夹文本，不套卡片）；
//! - 头部：agent 显示角色名，消息带来源（QQ/本地）时附「实例 · 群 · 用户名」，
//!   其后是时间；悬停浮现复制按钮（`ChatCopyButton`，保留的原子组件）。

import { computed } from 'vue';
import { useLocale } from '@echolab-auto/ui-frame/composables/useLocale';
import { ChatCopyButton } from '@echolab-auto/ui-frame/chat';
import NeumorphismCard from '@echolab-auto/ui-frame/components/NeumorphismCard';
import MarkdownLazy from './MarkdownLazy.vue';
import UserMessageText from './UserMessageText.vue';
import type { ChatMessageWithImages } from '../chat-adapter';

const props = defineProps<{
  message: ChatMessageWithImages;
  /** 时间格式化（秒级 Unix 时间戳）；缺省由本组件兜底 */
  formatTime?: (time: number) => string;
  /**
   * 压缩前历史是否**已展开**（2026-11）。
   *
   * 展开 = Core 把归档里的前缀派生后接在同一份历史前面（`expand_depth`），
   * 所以展开后这里看到的就是一条连续的上下文，不需要任何拼接。
   */
  archiveExpanded?: boolean;
  /**
   * 已展开的前提上是否还有**更深一层**的压缩边界。
   *
   * 压缩链实测可达 6 层（每次压缩一份归档）：每点一次「展开更早的」多展开
   * 一层（Core 一次只解析一份 20+ MB 的归档）。
   */
  archiveHasOlder?: boolean;
  /**
   * 更早的历史读不到了（归档已被轮转清理，`archives/` 只保留最近 20 份）。
   *
   * 此时不给「继续展开」，而是标灰说明——不让用户点了才吃一个错误。
   */
  archiveUnavailable?: boolean;
}>();

/**
 * 展开 / 收起压缩前的历史（2026-11）。
 *
 * 只有 `system` 行、且该行带 `archive`（Core 在压缩时把归档名写进提示行）
 * 时才发出。事件冒泡到 ChatView——那里知道当前会话的展开层数，也持有发
 * 命令的上下文（本组件只负责"点哪儿"）。
 */
const emit = defineEmits<{
  (event: 'expand-archive'): void;
  (event: 'collapse-archive'): void;
  /**
   * 正文里的链接被点了（`MarkdownLazy` 转发自 `MarkdownRenderer` 的 `docLink`）。
   *
   * 冒泡到 ChatView：那里才有 `teamId` / `sessionId` / `core`——扩展要按
   * 人格与上游干活。本组件只负责"哪条链接"，不持有身份上下文。
   */
  (event: 'doc-link', href: string): void;
}>();

/** 该行指向的压缩前归档（无 → 不渲染入口）。 */
const archiveName = computed(() => props.message.archive ?? '');

const { t } = useLocale();

const isUser = computed(() => props.message.role === 'user');

/**
 * 流式期间走纯文本（2026-10 P0 性能止血）。
 *
 * `MarkdownLazy` 底层的 `MarkdownRenderer` 对 `content` 是 `watch → doRender`
 * 全量重跑：`marked.parse` + DOMPurify + `v-html` 整段替换（`useMarkdownToc`
 * 还会再 `marked.lexer` 一次）。成本随正文长度线性增长，而流式每条 delta
 * 都会触发一次 —— 一次回答的总成本是 **O(deltas × 长度)**。实测单次 delta
 * 的 flush 成本：900 字 1.3 ms / 4.2 K 2.7 ms / 16.6 K 7.8 ms / 41.5 K
 * 16.9 ms / 83 K **33.3 ms**（4 万字回答 ≈ 累计 1.5–2 s 主线程）。
 *
 * 改为"流式中纯文本、终值一次 Markdown"，总成本降到 O(长度)；副产品是
 * 文本立即可见（不必等 Markdown 成型），观感更快。
 */
const streamingPlain = computed(() => !isUser.value && props.message.streaming === true);

/** 来源标签（多实例场景）：实例 · 群名 · 用户名。 */
const sourceLabel = computed(() => {
  const source = props.message.source;
  if (!source) return '';
  const parts: string[] = [];
  if (source.adapterName) parts.push(source.adapterName);
  if (source.channel?.startsWith('group')) {
    parts.push(t('chatSourceGroup', { name: source.groupName ?? source.channel }));
  }
  if (source.userName) parts.push(source.userName);
  return parts.join(' · ');
});

const timeLabel = computed(() => {
  const time = props.message.time;
  if (!time) return '';
  if (props.formatTime) return props.formatTime(time);
  return new Date(time * 1000).toLocaleTimeString(undefined, { hour12: false });
});
</script>

<template>
  <div
    v-if="message.role === 'system'"
    class="msg-item__bubble msg-item__bubble--system"
    role="note"
  >
    <div class="msg-item__content">
      <span class="msg-item__system-text">{{ message.content }}</span>
      <span v-if="timeLabel" class="msg-item__system-time">{{ timeLabel }}</span>
      <!-- 压缩前历史入口（2026-11）：压缩把事件日志前缀换成摘要、原件写进
           archives/，那段内容在时间线里永久消失——这一行就是分界，所以入口
           挂在它上面（而不是藏在设置里）。

           展开后**内容就在上面**（Core 把它接进了同一份历史），这里只留
           「展开更早的 / 收起」——压缩链可达 6 层，逐层展开。 -->
      <template v-if="archiveName">
        <button
          v-if="props.archiveUnavailable"
          type="button"
          class="msg-item__archive-btn msg-item__archive-btn--gone"
          disabled
          title="更早的归档已被清理（archives 只保留最近 20 份）"
        >
          更早的归档已清理
        </button>
        <template v-else>
          <button
            v-if="!props.archiveExpanded || props.archiveHasOlder"
            type="button"
            class="msg-item__archive-btn"
            :title="`只读查看归档 ${archiveName}，不改变工作上下文`"
            @click="emit('expand-archive')"
          >
            {{ props.archiveExpanded ? '展开更早的归档' : '展开压缩前的历史' }}（只读）
          </button>
          <button
            v-if="props.archiveExpanded"
            type="button"
            class="msg-item__archive-btn msg-item__archive-btn--quiet"
            title="收起历史归档，不改变工作上下文"
            @click="emit('collapse-archive')"
          >
            收起
          </button>
        </template>
      </template>
    </div>
  </div>
  <!-- 外壳 = ui-frame NeumorphismCard，**材质全部走组件默认**（2026-10-29 用户
       要求「不要另外加阴影，用组件原生的」）：不传 elevation / radius，不覆盖
       背景与阴影——阴影 = 组件默认档（elevation 2：ambient + 8px/20px 暗侧 +
       4px/12px 亮侧），底色 = `--nm-surface-color`，圆角 = 默认 24px。
       面板只做**版面**两件事：`no-padding`（库 body 留白 24px 对气泡过大）+
       根节点 padding。`role` / `aria-label` 经 attrs 透传到卡片根节点，
       无障碍语义不变。 -->
  <!-- 消息行 = 「元信息行 + 气泡」两段（2026-11 版面修复）──────────────
       元信息（角色 / 来源 / 时间 / 复制）原本住在气泡**内部顶端**，于是：
       · 气泡上沿到正文 34px、下沿只剩 8px——每条都"上重下轻"，一屏看上去
         像气泡之间隔了一道空带；气泡越高，头部那 20px 越是白占正文空间；
       · 复制键的 44px 触控高度直接把头部行撑成 44（移动端），压掉的气泡
         内部空间比按钮本身大得多。
       移到气泡外层后，气泡只剩正文，内外边距回到对称；元信息成为消息行的
       第一段（与气泡同宽、同侧对齐），语义也更准：它描述的是**这条消息**，
       不是气泡这个容器。 -->
  <div
    v-else
    class="msg-item"
    :class="[
      isUser ? 'msg-item--user' : 'msg-item--agent',
      message.pending ? 'msg-item--pending' : '',
    ]"
  >
    <div class="msg-item__head">
      <span v-if="!isUser" class="msg-item__role">{{ t('chatRoleAgent') }}</span>
      <span v-if="sourceLabel" class="msg-item__source">{{ sourceLabel }}</span>
      <!-- 乐观回显（2026-11）：本端已发出、等 Core 回推。给它一个明确的
           瞬时标记，比让用户对着一条"看起来已经发出去了"的气泡猜要好。 -->
      <span v-if="message.pending" class="msg-item__pending">发送中…</span>
      <span v-if="timeLabel" class="msg-item__time">{{ timeLabel }}</span>
      <span class="msg-item__spacer" />
      <ChatCopyButton class="msg-item__copy" :text="message.content" />
    </div>
    <NeumorphismCard
      no-padding
      class="msg-item__bubble"
      :class="isUser ? 'msg-item__bubble--user' : 'msg-item__bubble--agent'"
      role="article"
      :aria-label="isUser ? t('chatRoleUser') : t('chatRoleAgent')"
    >
      <div class="msg-item__content">
      <!-- 流式中走纯文本（2026-10 P0）：Markdown 渲染器对每条 delta 全量
           重解析（O(deltas × 长度)），终值时一次成型（O(长度)）。 -->
        <span v-if="streamingPlain" class="msg-item__stream">{{ message.content }}</span>
        <MarkdownLazy
          v-else-if="!isUser"
          :content="message.content"
          @doc-link="(href: string) => emit('doc-link', href)"
        />
        <UserMessageText v-else :content="message.content" />
      </div>
    </NeumorphismCard>
  </div>
</template>

<style scoped>
/* ── 气泡壳 = ui-frame `NeumorphismCard` **原生材质**（2026-10-29）─────────
   本样式块**不出现任何材质声明**：没有 box-shadow、没有 background-color、
   没有 border-radius。阴影档位、底色（`--nm-surface-color`）、圆角（默认
   24px，四角等值）、`overflow: hidden` 裁剪全部由卡片组件自己决定——
   面板想调外观就该去改 ui-frame，而不是在宿主里叠一层。
   面板在此只负责**版面**：宽度、内边距、对齐。 */
/* ── 消息行：元信息行 + 气泡（2026-11）───────────────────────────────────
   为什么要有这层：见 template 上方的说明。这里只说版面契约——
   · 宽度由**内容**决定（flex item 非 stretch），上下限交给外层（ChatView
     的 `max-width: 88%` 挂在 `.msg-item` 上，占的是消息列宽的比例）；
   · `align-items: stretch` 让气泡铺满消息行宽度，于是元信息行与气泡同宽、
     左缘严格对齐；短消息时气泡会跟随元信息行（"Agent 12:34 + 复制"约
     120px）略宽一点——这正是微信 / Telegram 的做法，比让时间戳溢出气泡
     左侧好看得多。 */
.msg-item {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 2px;
  min-width: 0;
  max-width: 100%;
}

/* 对齐仅对 flex 列容器（.chat-view__item--msg）生效，见 ChatView。
   角色区分只剩「左右对齐」这一重——色调与圆角都交回组件的统一材质。 */
.msg-item--user {
  align-self: flex-end;
}

.msg-item--agent {
  align-self: flex-start;
}

.msg-item__bubble {
  /* 宽度动态化（2026-09-30 语义保持）：解除库默认上限 min(78%, 640px)——
     短消息贴内容收紧，长消息/代码/表格随**消息列可用宽度**伸展（列宽本身
     随左右侧栏卡片显隐动态变化，见 ChatView 的托盘 padding）。 */
  max-width: 100%;
  /* padding 属版面（卡片带 no-padding，body 留白为 0）。
     上下对称（2026-11）：元信息行搬出去后，气泡里只剩正文，8px 与 14px 的
     不对称已经没有必要。 */
  padding: 10px var(--nm-spacing-14);
}

/* 类名仍然留在气泡上（外部样式与测试按它取元素），但布局职责已交给
   `.msg-item--user/--agent`：气泡在消息行里是 stretch 子项，不需要 align-self。 */
.msg-item__bubble--user,
.msg-item__bubble--agent {
  align-self: stretch;
}

/* system：居中平铺（细线夹文本），无气泡 */
.msg-item__bubble--system {
  align-self: center;
  max-width: 92%;
  padding: 0 var(--nm-spacing-sm);
  color: var(--nm-chat-system-color);
  font-size: var(--nm-font-sm);
  display: flex;
  align-items: center;
  gap: var(--nm-spacing-sm);
}
.msg-item__bubble--system::before,
.msg-item__bubble--system::after {
  content: '';
  height: 1px;
  width: 32px;
  background: var(--nm-shadow-dark);
}

/* 头部行：角色 / 来源 / 时间 + 悬停浮现的复制按钮 */
.msg-item__head {
  display: flex;
  align-items: center;
  gap: var(--nm-spacing-xs);
  /* 与气泡的间距由 `.msg-item` 的 gap(2px) 给出（2026-11） */
  min-width: 0;
}
/* 元信息文本可省略，复制键不让位（2026-11）：head 的 max-content 参与消息行
   宽度计算，所以短气泡本来就跟 head 同宽；但超长来源（`实例 · 群 · 用户名`
   三段拼起来）在窄屏会顶到 `max-width: 88%` 上限，那时必须牺牲标签而不是
   按钮——复制键是这里唯一的操作。 */
.msg-item__role,
.msg-item__source,
.msg-item__time {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.msg-item__copy {
  flex: none;
}
.msg-item__spacer {
  flex: 1;
}
/* 乐观回显（2026-11 远程访问优化）：本端已发出、等 Core 回推的那一小段。
   刻意不占用 `msg-item__spacer` 的位置（那一格是复制键的左推手），所以用
   `flex: none` 并排在时间前面。
   颜色取 secondary：它是**瞬时**状态，不该和正文抢注意力；回推到达后这个
   标记直接消失（`pending` 被清除），不做淡出动画——为 100ms 的一次性提示
   挂 transition 反而制造一次合成层。 */
.msg-item__pending {
  flex: none;
  color: var(--nm-text-secondary);
  font-size: var(--nm-font-xs, 0.75em);
  letter-spacing: 0.02em;
}
/* 气泡本体淡一档：让"还在路上"与"已经落地"在没有标记的地方也分得出来
   （气泡是一大块实色，任何读取都先看到它）。只改 opacity——可合成，
   不触发重排与重绘。 */
.msg-item--pending .msg-item__bubble {
  opacity: 0.72;
}
.msg-item__copy {
  opacity: 0;
  transition: opacity 0.2s ease;
}
@media (hover: hover) {
  /* 悬停目标变成整条消息行（2026-11）：复制键已不在气泡内部 */
  .msg-item:hover .msg-item__copy {
    opacity: 1;
  }
}
@media (hover: none) {
  .msg-item__copy {
    opacity: 1;
  }
}
@media (prefers-reduced-motion: reduce) {
  .msg-item__copy {
    transition: none;
  }
}

/* 正文排版 */
.msg-item__content {
  color: var(--nm-text-primary);
  font-size: var(--nm-font-md);
  line-height: 1.65;
  white-space: pre-wrap;
  word-break: break-word;
}
/* MarkdownRenderer 自带排版，关闭外层 pre-wrap 双重作用 */
.msg-item__content:has(.neumorphism-markdown) {
  white-space: normal;
}
.msg-item__bubble--system .msg-item__content {
  color: inherit;
  font-size: inherit;
}

/* ── 移动端（<768px）：气泡正文字号降一档（2026-10-29 用户反馈「手机上字太大」）
   桌面正文 13px（`--nm-font-md`）。注意 agent 消息走 Markdown 渲染器，其
   `.neumorphism-markdown-content` **自带** 15px（`--nm-font-lg`），不继承外层
   `.msg-item__content` —— 只压外层的话手机上 agent 气泡仍是 15px，故必须
   `:deep` 单独压一档。移动端口径：纯文本 12px、Markdown 13px，与桌面同档差。 */
@media (max-width: 767.98px), (pointer: coarse) and (max-height: 520px) {
  .msg-item__content {
    font-size: var(--nm-font-sm);
  }
  .msg-item__content :deep(.neumorphism-markdown-content) {
    font-size: var(--nm-font-md);
  }
  /* 行内代码（`.inline-code`）在库里是 `0.88em` —— 落在这条移动端 13px 上
     就等于 11.44px，比正文小一档半且带半像素。这里钉到 12px：仍然是
     「比正文小一档」的视觉层级，但不再掉到 12 以下。代码块（`pre code`）
     不在此列，它本来就是 13px。 */
  .msg-item__content :deep(.inline-code) {
    font-size: 12px;
  }
}
/* Markdown 标题锚点（doc 模块的 `#` 链接）在聊天气泡里没有目录导航语义，
   且其绝对定位（标题右缘 -22px）会撑出气泡的横向 scrollWidth（实测 22px，
   气泡贴边时视觉上探出边缘）；气泡内直接隐藏。 */
.msg-item__bubble :deep(.heading-anchor) {
  display: none;
}

.msg-item__role {
  /* 2026-12 手机端体检：元信息（角色 / 时间 / 来源 / 复制）此前 11px —— 低于
     设置页家族已生效的 12px 下限，同一台手机上两种最小字号。统一到 12px
     （正文 13px 不动：更早的一次反馈明确要求手机端"字小一点"）。 */
  font-size: 12px;
  font-weight: 600;
  color: var(--nm-text-secondary);
  letter-spacing: 0.02em;
}
.msg-item__source {
  font-size: 12px;
  color: var(--nm-text-placeholder);
}
.msg-item__time {
  font-size: 12px;
  color: var(--nm-text-disabled);
  font-variant-numeric: tabular-nums;
}
.msg-item__system-time {
  font-size: 12px;
  color: var(--nm-text-disabled);
}

/* 「查看压缩前的历史」：系统提示行里的次级动作。
   小、可点、不与正文抢视觉（正文是灰细字），但必须在触屏上点得到——
   min-height 交给粗指针规则兜（`.msg-item__archive-btn` 是原生 button，
   ui-frame 的 coarse 规则已覆盖 min-height: 44px）。 */
.msg-item__archive-btn {
  flex: none;
  padding: 1px 8px;
  border: 1px solid var(--nm-border-color);
  border-radius: 999px;
  background: transparent;
  color: var(--nm-text-secondary);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
  transition: color 0.15s ease, border-color 0.15s ease;
}
.msg-item__archive-btn:hover {
  color: var(--nm-text-primary);
  border-color: var(--nm-text-secondary);
}
/* 「收起」：同一行的次级动作，比展开弱一档（展开才是主路径）。 */
.msg-item__archive-btn--quiet {
  border-color: transparent;
  color: var(--nm-text-disabled);
}
.msg-item__archive-btn--quiet:hover {
  color: var(--nm-text-secondary);
  border-color: var(--nm-border-color);
}

/* 归档已被轮转清理：保留入口（让用户知道"这里曾经有历史"）但不可点。 */
.msg-item__archive-btn--gone {
  opacity: 0.55;
  cursor: default;
  text-decoration: line-through;
}
</style>
