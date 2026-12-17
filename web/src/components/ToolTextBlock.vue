<script setup lang="ts">
//! 工具入参 / 出参文本块（2026-12 可读性）：
//!
//! - **保留换行与缩进**的等宽块：Core 的摘要与面板旧 `<pre>` 都把空白折叠了，
//!   bash 的多行命令、带缩进的输出在展开卡里只剩一串看不出结构的字符；
//! - 右上角复制按钮（复制**整段原文**，不是折叠后的可见部分）；
//! - 超过 `maxLines` 行折叠成前 N 行 +「展开全部（共 M 行）」——长输出不再
//!   挤在 220px 的小滚动框里；
//! - 可选语法高亮：按需加载 `@echolab-auto/ui-frame/doc` 的 `highlightCode`
//!   （与文档代码块同一套 token 着色）。**不能静态导入**——doc 模块带 marked
//!   （73KB），会拖进首屏 chunk（见 `MarkdownLazy.vue` 头注）。

import { computed, ref, watch } from 'vue';
import PanelIcon from './PanelIcon.vue';
import { useClipboard } from '@echolab-auto/ui-frame/composables/useClipboard';

const props = withDefaults(
  defineProps<{
    text: string;
    /** 入参（命令）/ 出参（输出） */
    variant?: 'input' | 'output';
    /** 折叠阈值（行数）；0 = 不折叠 */
    maxLines?: number;
    /** 高亮语言（目前只传 'bash'）；空 = 纯文本 */
    lang?: string;
    /** 出参失败态（边框染错误色） */
    failed?: boolean;
  }>(),
  { variant: 'output', maxLines: 0, lang: '', failed: false },
);

const { copied, copy } = useClipboard({ resetDelay: 1500 });

const lines = computed(() => props.text.split('\n'));
const lineCount = computed(() => lines.value.length);
const overflows = computed(() => props.maxLines > 0 && lineCount.value > props.maxLines);
const expanded = ref(false);

/** 折叠时只渲染前 maxLines 行；展开后给全文。 */
const shownText = computed(() =>
  overflows.value && !expanded.value ? lines.value.slice(0, props.maxLines).join('\n') : props.text,
);

// 文本换了（同一行先 running 后完成）→ 回到折叠态。
watch(
  () => props.text,
  () => {
    expanded.value = false;
  },
);

// ── 可选语法高亮：按需加载（与 MarkdownLazy 同一个 doc chunk） ─────────────
type Highlighter = (code: string, lang?: string) => string;
let highlighter: Highlighter | null = null;
let highlighterLoading: Promise<Highlighter | null> | null = null;

function loadHighlighter(): Promise<Highlighter | null> {
  if (!highlighterLoading) {
    highlighterLoading = import('@echolab-auto/ui-frame/doc')
      .then((m) => {
        highlighter = m.highlightCode;
        return highlighter;
      })
      .catch(() => null);
  }
  return highlighterLoading;
}

/** 高亮后的 HTML；null = 未就绪 / 纯文本（此时直接渲染文本节点）。 */
const highlighted = ref<string | null>(null);

watch(
  [shownText, () => props.lang],
  async ([text, lang]) => {
    if (!lang) {
      highlighted.value = null;
      return;
    }
    const fn = highlighter ?? (await loadHighlighter());
    // 异步回来时文本可能已经变了（流式出参）：只采用仍匹配当前内容的结果。
    if (!fn || text !== shownText.value || lang !== props.lang) return;
    highlighted.value = fn(text, lang);
  },
  { immediate: true },
);
</script>

<template>
  <div
    class="tool-text-block"
    :class="[`tool-text-block--${variant}`, { 'tool-text-block--failed': failed }]"
  >
    <button
      type="button"
      class="tool-text-block__copy"
      :class="{ 'tool-text-block__copy--copied': copied }"
      :title="copied ? '已复制' : '复制'"
      :aria-label="copied ? '已复制' : '复制'"
      @click="copy(props.text)"
    >
      <PanelIcon :name="copied ? 'check' : 'copy'" :size="14" />
    </button>
    <pre class="tool-text-block__pre"><code
      v-if="highlighted !== null"
      v-html="highlighted"
    ></code><code v-else>{{ shownText }}</code></pre>
    <button
      v-if="overflows && !expanded"
      type="button"
      class="tool-text-block__more"
      @click="expanded = true"
    >
      展开全部（共 {{ lineCount }} 行）
    </button>
    <button
      v-else-if="overflows && expanded"
      type="button"
      class="tool-text-block__more"
      @click="expanded = false"
    >
      收起
    </button>
  </div>
</template>

<style scoped>
.tool-text-block {
  position: relative;
  margin-top: 6px;
  border-radius: 8px;
  border: 1px solid color-mix(in srgb, var(--nm-text-secondary) 18%, transparent);
  background: color-mix(in srgb, var(--nm-surface-color) 50%, transparent);
}
.tool-text-block--output {
  background: color-mix(in srgb, var(--nm-surface-color) 32%, transparent);
}
.tool-text-block--failed {
  border-color: color-mix(in srgb, var(--panel-err) 45%, transparent);
}

/* 文本本体：`pre-wrap` + `overflow-wrap: anywhere`——保留原文换行/缩进，
   超长行折行而不是从词中间硬断（旧样式是 `word-break: break-word`）。 */
.tool-text-block__pre {
  margin: 0;
  padding: 8px 30px 8px 10px;
  font-family: var(--nm-font-mono);
  font-size: 12px;
  line-height: 1.55;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  color: var(--nm-text-primary);
}
.tool-text-block--input .tool-text-block__pre {
  color: var(--nm-text-secondary);
}
.tool-text-block__pre code {
  font-family: inherit;
  background: transparent;
}

.tool-text-block__copy {
  position: absolute;
  top: 4px;
  right: 4px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--nm-text-secondary);
  cursor: pointer;
  opacity: 0.75;
  transition:
    color 0.15s ease,
    background 0.15s ease,
    opacity 0.15s ease;
}
.tool-text-block__copy:hover {
  color: var(--nm-text-primary);
  background: color-mix(in srgb, var(--nm-text-secondary) 12%, transparent);
  opacity: 1;
}
.tool-text-block__copy--copied {
  color: var(--panel-ok);
  opacity: 1;
}
.tool-text-block__copy:focus-visible {
  outline: 2px solid var(--panel-accent);
  outline-offset: 1px;
}

.tool-text-block__more {
  display: block;
  width: 100%;
  padding: 4px 8px 6px;
  border: none;
  border-top: 1px dashed color-mix(in srgb, var(--nm-text-secondary) 22%, transparent);
  border-radius: 0 0 8px 8px;
  background: transparent;
  color: var(--panel-accent);
  font-size: 12px;
  text-align: center;
  cursor: pointer;
}
.tool-text-block__more:hover {
  background: color-mix(in srgb, var(--panel-accent) 8%, transparent);
}
.tool-text-block__more:focus-visible {
  outline: 2px solid var(--panel-accent);
  outline-offset: -2px;
}
</style>
