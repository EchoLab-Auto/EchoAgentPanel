<script setup lang="ts">
//! 工具图标：折叠卡与任务行共用，按工具名分派到 ui-frame 的语义图标。
//!
//! **几何一行都不在这里**——12 种图标的 path 全在 ui-frame 注册表
//! （`@echolab-auto/ui-frame/icons`）。这里只有两件事：
//!
//! 1. 工具名 → 语义名的映射（产品词汇 → 通用词汇）；
//! 2. 每种工具的加载动画（靠 `[data-part]` 定位单个子元素）。
//!
//! ## 为什么动画留在这里，而不是跟着图标进库
//!
//! "bash 在跑的时候光标要闪"是**工具的语义**，不是"终端图标长什么样"。库既
//! 不该认识 bash，也不该为它准备一套动画。注册表只提供 `data-part` 这个句柄
//! （`cursor` / `check` / `q1`…），怎么动由消费方决定。
//!
//! ## 曾经的形态
//!
//! 这里曾是 33 条手写图元（path / polyline / line / circle / rect）和 12 套
//! 动画互相绑定：动画靠 `ti-bash__cursor` 这类 class，而 class 只能挂在"自己
//! 画的 svg"上。于是它成了壳里唯一一处绕开 ui-frame 的图标，还逼出一份白名单
//! 豁免。给注册表加了 `part` 之后，几何与动画解耦，那一整块就没了。

import { computed } from 'vue';
import PanelIcon from './PanelIcon.vue';
import { panelToolIcon } from '../extensions/registry';
import type { IconName } from '@echolab-auto/ui-frame/icons';

const props = withDefaults(defineProps<{ name: string; loading?: boolean }>(), {
  loading: false,
});

type IconKind =
  | 'bash'
  | 'files'
  | 'code'
  | 'todo'
  | 'calc'
  | 'search'
  | 'subagent'
  | 'message'
  | 'settings'
  | 'workspace'
  | 'orchestration'
  | 'tool';

/**
 * 工具分类 → ui-frame 语义名。
 *
 * 两个"看起来该新建"的其实复用了既有语义：文件读写用 `file`（而不是另造
 * `file-code`）、实例管理用 `gear`。多一份同义图标，注册表里就有两个 `file`。
 */
const ICONS: Record<IconKind, IconName> = {
  bash: 'terminal',
  files: 'file',
  code: 'code',
  todo: 'list-check',
  calc: 'calculator',
  search: 'search',
  subagent: 'network',
  message: 'message',
  settings: 'gear',
  workspace: 'folder',
  orchestration: 'grid',
  tool: 'wrench',
};

const kind = computed<IconKind>(() => {
  const n = props.name;
  switch (n) {
    case 'bash':
    case 'shell_exec':
    case 'shell_start':
    case 'shell_stop':
      return 'bash';
    case 'read_file':
    case 'write_file':
    case 'edit_file':
    case 'list_files':
      return 'files';
    case 'search_code':
      return 'code';
    case 'calculator':
      return 'calc';
    case 'web_search':
      return 'search';
    case 'send_private_msg':
    case 'send_group_msg':
    case 'send_backend_message':
      return 'message';
    case 'instance_start':
    case 'instance_stop':
    case 'instance_restart':
    case 'instance_status':
      return 'settings';
    default: {
      // 外部模块的工具：壳不认识它们的名字，问提供它的扩展（词汇仍是壳的）。
      const fromExtension = panelToolIcon(n) as IconKind | null;
      return fromExtension ?? 'tool';
    }
  }
});

const animClass = computed(() => (props.loading ? `tool-icon--anim-${kind.value}` : ''));
</script>

<template>
  <PanelIcon :name="ICONS[kind]" :size="14" :class="animClass" />
</template>

<style scoped>
/* 各工具专属加载动画：只动图标本体的**某一条路径**（透明度闪烁、描边、局部
   位移/旋转），没有额外轨道元素。

   定位手段是 `[data-part]`（注册表里声明的具名子元素），不是 class——几何在
   ui-frame 库内，class 挂不进去。`:deep()` 是必需的：`data-part` 在子组件
   内部，scoped 样式默认够不到。

   stroke-dasharray 的值按各路径实际长度调校（偏大只表现为"常亮"，无害）。 */

/* bash：提示符不动，下划线光标闪烁 */
.tool-icon--anim-bash :deep([data-part='cursor']) {
  animation: ti-blink 0.9s steps(2, start) infinite;
}
@keyframes ti-blink {
  50% {
    opacity: 0;
  }
}

/* 文件：折角反复"翻开"（折线透明度脉动） */
.tool-icon--anim-files :deep([data-part='fold']) {
  animation: ti-pulse-opacity 1.2s ease-in-out infinite;
}
@keyframes ti-pulse-opacity {
  50% {
    opacity: 0.25;
  }
}

/* 代码：两侧尖括号交替向内收（编写感） */
.tool-icon--anim-code :deep([data-part='l']) {
  animation: ti-code-l 1s ease-in-out infinite;
}
.tool-icon--anim-code :deep([data-part='r']) {
  animation: ti-code-r 1s ease-in-out infinite;
}
@keyframes ti-code-l {
  50% {
    transform: translateX(1.5px);
  }
}
@keyframes ti-code-r {
  50% {
    transform: translateX(-1.5px);
  }
}

/* 清单：对勾反复描画 */
.tool-icon--anim-todo :deep([data-part='check']) {
  stroke-dasharray: 20;
  animation: ti-draw 1.4s ease-in-out infinite;
}
@keyframes ti-draw {
  0% {
    stroke-dashoffset: 20;
  }
  60% {
    stroke-dashoffset: 0;
  }
  100% {
    stroke-dashoffset: 0;
  }
}

/* 计算器：按键逐个点亮（波浪） */
.tool-icon--anim-calc :deep([data-part^='dot']) {
  animation: ti-pulse-opacity 1.2s ease-in-out infinite;
}
.tool-icon--anim-calc :deep([data-part='dot1']) {
  animation-delay: 0s;
}
.tool-icon--anim-calc :deep([data-part='dot2']) {
  animation-delay: 0.15s;
}
.tool-icon--anim-calc :deep([data-part='dot3']) {
  animation-delay: 0.3s;
}
.tool-icon--anim-calc :deep([data-part='dot4']) {
  animation-delay: 0.45s;
}
.tool-icon--anim-calc :deep([data-part='dot5']) {
  animation-delay: 0.6s;
}
.tool-icon--anim-calc :deep([data-part='dot6']) {
  animation-delay: 0.75s;
}

/* 搜索：放大镜巡游。整个图标就是镜片，所以动根元素（无需 part）。 */
.tool-icon--anim-search {
  transform-box: view-box;
  transform-origin: center;
  animation: ti-search-move 1.3s ease-in-out infinite;
}
@keyframes ti-search-move {
  0% {
    transform: translate(0, 0) scale(1);
  }
  25% {
    transform: translate(-2.2px, -2.2px) scale(1.12);
  }
  50% {
    transform: translate(0, 0) scale(1);
  }
  75% {
    transform: translate(2.2px, 2.2px) scale(0.9);
  }
  100% {
    transform: translate(0, 0) scale(1);
  }
}

/* 子代理：连线依次描画（任务下发到子节点） */
.tool-icon--anim-subagent :deep([data-part='link']) {
  stroke-dasharray: 11;
  animation: ti-draw-link 1.3s ease-in-out infinite;
}
@keyframes ti-draw-link {
  0% {
    stroke-dashoffset: 11;
  }
  55% {
    stroke-dashoffset: 0;
  }
  100% {
    stroke-dashoffset: 0;
  }
}

/* 消息：气泡轻轻"发送"（弹出回弹）。整个图标就是气泡。 */
.tool-icon--anim-message {
  transform-box: view-box;
  transform-origin: center;
  animation: ti-message-send 1.2s ease-in-out infinite;
}
@keyframes ti-message-send {
  0% {
    transform: translate(0, 0) scale(1);
  }
  35% {
    transform: translate(1px, -1.2px) scale(1.06);
  }
  70% {
    transform: translate(0, 0) scale(1);
  }
  100% {
    transform: translate(0, 0) scale(1);
  }
}

/* 设置：齿轮匀速转动（整个图标转，中心圆跟着转看不出来） */
.tool-icon--anim-settings {
  transform-box: view-box;
  transform-origin: center;
  animation: ti-gear-spin 2.4s linear infinite;
}
@keyframes ti-gear-spin {
  to {
    transform: rotate(360deg);
  }
}

/* 工作区：文件夹呼吸（访问中）。整个图标就是文件夹。 */
.tool-icon--anim-workspace {
  animation: ti-pulse-opacity 1.3s ease-in-out infinite;
}

/* 编排：四宫格逐格点亮（分支逐个启动） */
.tool-icon--anim-orchestration :deep([data-part^='q']) {
  animation: ti-pulse-opacity 1.2s ease-in-out infinite;
}
.tool-icon--anim-orchestration :deep([data-part='q1']) {
  animation-delay: 0s;
}
.tool-icon--anim-orchestration :deep([data-part='q2']) {
  animation-delay: 0.3s;
}
.tool-icon--anim-orchestration :deep([data-part='q3']) {
  animation-delay: 0.6s;
}
.tool-icon--anim-orchestration :deep([data-part='q4']) {
  animation-delay: 0.9s;
}

/* 默认（扳手）：左右轻晃，像在拧 */
.tool-icon--anim-tool {
  transform-box: view-box;
  transform-origin: center;
  animation: ti-wrench-turn 1.3s ease-in-out infinite;
}
@keyframes ti-wrench-turn {
  30% {
    transform: rotate(-14deg);
  }
  65% {
    transform: rotate(10deg);
  }
  100% {
    transform: rotate(0deg);
  }
}
</style>
