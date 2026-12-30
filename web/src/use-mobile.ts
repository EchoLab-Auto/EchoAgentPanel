//! 移动端判定（2026-12）：窄屏 **或** 手机横屏。
//!
//! 库的 `useTouchDevice().isMobile` 只看 `innerWidth < 768`。手机横屏
//! （如 844×390）宽度超过 768 → 整个应用落回桌面布局：顶栏变回「聊天 /
//! 设置 / 文档」按钮、双栏侧栏常驻（高度只剩一百多像素）。它跟竖屏是同一
//! 台设备、同一个拇指，应该继续用移动端形态。
//!
//! 判据 `(pointer: coarse) and (max-height: 520px)`：
//!   - `pointer: coarse` 只命中触屏主指针 → 桌面小窗口（高度 < 520）不误伤；
//!   - `max-height: 520px` 覆盖手机横屏（320~440 宽机型的横屏高度约
//!     320~440）；平板横屏（768+ 高）与桌面保持原样。
//!
//! 它与 styles.css / 各组件窄屏块里追加的媒体查询条件逐字同源，改一处必须
//! 两处一起改（见下面 `LANDSCAPE_MOBILE_QUERY` 的注释）。

import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { useTouchDevice } from '@echolab-auto/ui-frame/composables/useTouchDevice';

/** 与 CSS 里 `(pointer: coarse) and (max-height: 520px)` 逐字一致。 */
export const LANDSCAPE_MOBILE_QUERY = '(pointer: coarse) and (max-height: 520px)';

function matchesLandscapeMobile(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia(LANDSCAPE_MOBILE_QUERY).matches
  );
}

/**
 * Panel 的 `isMobile`：`innerWidth < 768`（库口径）**或** 手机横屏。
 *
 * 用法与 `useTouchDevice()` 的 `isMobile` 完全一致（返回只读 computed，
 * 模板里自动解包、`watch(isMobile, …)` 照常工作）。
 */
export function useIsMobile() {
  const { isMobile } = useTouchDevice();
  const landscapeMobile = ref(matchesLandscapeMobile());
  let mq: MediaQueryList | undefined;
  const onChange = (event: MediaQueryListEvent) => {
    landscapeMobile.value = event.matches;
  };

  onMounted(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    mq = window.matchMedia(LANDSCAPE_MOBILE_QUERY);
    // 挂载时再对齐一次（模块加载 → 挂载之间可能转过屏）
    landscapeMobile.value = mq.matches;
    mq.addEventListener?.('change', onChange);
  });

  onBeforeUnmount(() => {
    mq?.removeEventListener?.('change', onChange);
  });

  return computed(() => isMobile.value || landscapeMobile.value);
}
