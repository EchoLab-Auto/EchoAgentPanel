<script setup lang="ts">
//! 统一入口弹层：Teleport 到 body，统一定位、关闭、焦点与移动端尺寸。
import { nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { isInsideFloatingLayer } from '../floating-layer';

const props = withDefaults(defineProps<{
  modelValue: boolean;
  anchor?: HTMLElement | null;
  placement?: 'top' | 'bottom';
  width?: string;
  maxHeight?: string;
}>(), { anchor: null, placement: 'top', width: '520px', maxHeight: '68vh' });

const emit = defineEmits<{
  (event: 'update:modelValue', value: boolean): void;
  (event: 'open'): void;
  (event: 'close'): void;
}>();

const panelRef = ref<HTMLElement | null>(null);
const isMobile = ref(false);
const panelStyle = ref<Record<string, string>>({});
/**
 * 内容区高度上限（px 字符串）。
 *
 * 由 `updatePosition` 按**可视视口**算出，不再是模板里写死的 `56vh`
 * （2026-11 修复，见 `viewportMetrics` 的注释：`vh` 在 iOS 上等于大视口，
 * 键盘弹起时比可用空间高一倍）。
 */
const bodyMaxHeight = ref<string>(props.maxHeight);
const GAP = 8;
const MARGIN = 12;
const BREAKPOINT = 768;
/** 内容区最小高度：极端矮视口下别把面板压成一条缝（比它矮就让它溢出滚动）。 */
const MIN_BODY_H = 160;
let resizeObserver: ResizeObserver | null = null;
/** rAF 节流句柄：visualViewport 的 scroll 在键盘动画期间会每帧触发。 */
let rafId = 0;

/**
 * 定位参照系：**布局视口**（`position: fixed` 的参照物）与**可视视口**
 * （软键盘弹起后被压小的那个）必须分开取。
 *
 * 为什么不能都用 `window.innerHeight`（2026-11 修复）：
 * iOS Safari 键盘弹起时 `innerHeight` **不变**——这正是 index.html 要写
 * `--app-h` 闭环、ChatView 要挂 `visualViewport` 的原因。但
 * `visualViewport.height` 会掉到约 45%。于是旧实现有两个坑：
 *   ① 高度上限写死 `56vh`（vh = 大视口）→ 面板比可用空间高一倍，底部被键盘吃掉；
 *   ② 定位只挂 `window resize`，而 iOS 键盘弹起**不派发** window.resize →
 *      `updatePosition` 一次都不跑，面板停在键盘抬起前的位置、整块滑到键盘后面。
 * Android（`interactive-widget=resizes-content`）的 innerHeight 会跟着缩，
 * 所以只有 iOS 坏——最难在日常测试里发现的一半。
 */
function viewportMetrics() {
  const layoutH = window.innerHeight;
  const vv = window.visualViewport;
  if (!vv) return { layoutH, visibleTop: 0, visibleBottom: layoutH, visibleH: layoutH };
  const visibleH = vv.height;
  const visibleTop = vv.offsetTop;
  return { layoutH, visibleTop, visibleBottom: visibleTop + visibleH, visibleH };
}

function updatePosition() {
  if (typeof window === 'undefined') return;
  const vw = window.innerWidth;
  const { layoutH, visibleTop, visibleBottom, visibleH } = viewportMetrics();
  const mobile = vw < BREAKPOINT;
  isMobile.value = mobile;
  const rect = props.anchor?.getBoundingClientRect() ?? null;
  if (mobile) {
    // 底边贴锚点上缘。`layoutH - anchorTop` 给出「锚点距布局视口底部」，
    // 而 CSS 的 `bottom` 正是相对布局视口 —— 同源相减，键盘把入口行顶上去
    // 之后（`rect.top` 变小）面板自动跟着上移，不需要再叠加键盘偏移量。
    // 锚点若已被键盘挤出可视区（低于可视区底），退化为贴可视区底部，
    // 至少保证面板整块看得见。
    const anchorTop =
      rect && rect.top >= visibleTop && rect.top <= visibleBottom ? rect.top : visibleBottom;
    // 左右留白跟安全区（2026-11 移动端体检）：横屏刘海机型的
    // `safe-area-inset-left/right` ≈ 47px，裸 8px 会让面板首尾内容压在
    // 刘海/圆角死区里。写法与 ChatView 的入口行一致
    // （`max(基准, env(safe-area-inset-*))`）。
    const offset = Math.max(8, layoutH - anchorTop + GAP);
    panelStyle.value = {
      left: 'max(8px, env(safe-area-inset-left, 0px))',
      right: 'max(8px, env(safe-area-inset-right, 0px))',
      width: 'auto',
      top: 'auto',
      bottom: `calc(${offset}px + env(safe-area-inset-bottom, 0px))`,
    };
    // 高度上限按**可视高度**算：键盘占掉一半就只给一半，留出上下各 12 的净距。
    bodyMaxHeight.value = `${Math.max(MIN_BODY_H, Math.round(visibleH - MARGIN * 2))}px`;
    return;
  }
  bodyMaxHeight.value = props.maxHeight;
  const match = /^(\d+(?:\.\d+)?)px$/.exec(props.width.trim());
  const requested = match ? Number(match[1]) : vw - MARGIN * 2;
  const width = Math.max(0, Math.min(requested, vw - MARGIN * 2));
  const center = rect ? rect.left + rect.width / 2 : vw / 2;
  const left = Math.max(MARGIN, Math.min(center - width / 2, vw - MARGIN - width));
  const style: Record<string, string> = { left: `${left}px`, width: `${width}px` };
  if (props.placement === 'bottom') {
    style.top = `${Math.max(MARGIN, (rect?.bottom ?? 0) + GAP)}px`;
    style.bottom = 'auto';
  } else {
    style.bottom = `${Math.max(GAP, layoutH - (rect?.top ?? layoutH) + GAP)}px`;
    style.top = 'auto';
  }
  panelStyle.value = style;
}

/**
 * 节流入口：`visualViewport` 的 `scroll` 在键盘动画期间逐帧触发，而
 * `updatePosition` 要读 `getBoundingClientRect`（强制同步布局）再写样式，
 * 直接挂上去会与浏览器自己的滚动打架。合并到下一帧即可（视觉上无差别）。
 */
function schedulePosition() {
  if (typeof requestAnimationFrame !== 'function') {
    updatePosition();
    return;
  }
  if (rafId) return;
  rafId = requestAnimationFrame(() => {
    rafId = 0;
    updatePosition();
  });
}

function requestClose() {
  if (props.modelValue) emit('update:modelValue', false);
}

function onPointerDown(event: PointerEvent) {
  const target = event.target as Node | null;
  if (
    target
    && (panelRef.value?.contains(target)
      || props.anchor?.contains(target)
      || isInsideFloatingLayer(target))
  ) return;
  requestClose();
}
function onKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') { event.stopPropagation(); requestClose(); }
}
function observe() {
  resizeObserver?.disconnect();
  if (typeof ResizeObserver === 'undefined') return;
  resizeObserver = new ResizeObserver(updatePosition);
  if (props.anchor) resizeObserver.observe(props.anchor);
  if (panelRef.value) resizeObserver.observe(panelRef.value);
}
function attach() {
  document.addEventListener('pointerdown', onPointerDown, true);
  document.addEventListener('keydown', onKeydown, true);
  window.addEventListener('resize', schedulePosition);
  window.addEventListener('scroll', schedulePosition, true);
  // 键盘：iOS 只派发 visualViewport 的 resize/scroll，window 上什么都没有
  // （见 viewportMetrics 的注释）。桌面 visualViewport 恒等于窗口 → 多挂无害。
  window.visualViewport?.addEventListener('resize', schedulePosition);
  window.visualViewport?.addEventListener('scroll', schedulePosition);
}
function detach() {
  document.removeEventListener('pointerdown', onPointerDown, true);
  document.removeEventListener('keydown', onKeydown, true);
  window.removeEventListener('resize', schedulePosition);
  window.removeEventListener('scroll', schedulePosition, true);
  window.visualViewport?.removeEventListener('resize', schedulePosition);
  window.visualViewport?.removeEventListener('scroll', schedulePosition);
  if (rafId) {
    if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
    rafId = 0;
  }
  resizeObserver?.disconnect();
  resizeObserver = null;
}

watch(() => props.modelValue, async (open, wasOpen) => {
  if (open === wasOpen) return;
  if (open) {
    updatePosition();
    attach();
    await nextTick();
    observe();
    panelRef.value?.focus({ preventScroll: true });
    emit('open');
  } else if (wasOpen !== undefined) {
    // 首帧（immediate，wasOpen === undefined）本就关闭 → 不重复 detach、
    // 也不去抢 anchor 的焦点。
    detach();
    props.anchor?.focus({ preventScroll: true });
    emit('close');
  }
}, { immediate: true });

watch(() => props.anchor, () => {
  if (props.modelValue) { updatePosition(); observe(); }
});
onBeforeUnmount(detach);
</script>

<template>
  <Teleport to="body">
    <div
      v-if="modelValue"
      ref="panelRef"
      class="panel-popover"
      :class="{ 'panel-popover--mobile': isMobile }"
      :style="panelStyle"
      role="dialog"
      tabindex="-1"
    >
      <div class="panel-popover__body" :style="{ maxHeight: bodyMaxHeight }">
        <slot />
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.panel-popover {
  position: fixed;
  /* 层级走库的 token（2026-11 收编）：这里是 300（`--nm-z-popover`），
     原先自造的 `30` 让它落到 toast（500）之下，也与「浮层该在通知之上」
     的既有约定（见 styles.css 里 `.nm-popover:has(.api-picker__panel)`
     那段复盘）冲突。自造数字是同一类事故反复出现的原因。 */
  z-index: var(--nm-z-popover, 300);
  max-width: calc(100vw - 24px);
  border: 1px solid var(--panel-glass-border);
  border-radius: 24px;
  background: color-mix(in srgb, var(--nm-surface-raised) 52%, transparent);
  /* 玻璃档位统一走 `--panel-glass-filter`（2026-11，见 styles.css）。 */
  backdrop-filter: var(--panel-glass-filter);
  -webkit-backdrop-filter: var(--panel-glass-filter);
  box-shadow: var(--panel-glass-shadow-lg);
  color: var(--nm-text-primary);
  outline: none;
  animation: panel-popover-in 0.14s ease-out;
}
.panel-popover__body { overflow: auto; padding: 18px; border-radius: inherit; overscroll-behavior: contain; }
.panel-popover--mobile { max-width: none; border-radius: 20px; }
@keyframes panel-popover-in { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: translateY(0); } }
@media (prefers-reduced-motion: reduce) { .panel-popover { animation: none; } }
</style>
