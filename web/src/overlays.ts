//! 入口行覆盖面板的**单一**打开状态。
//! 内置与扩展覆盖层共用此状态；扩展 id 使用 `extension:<module>:<slot>`
//! 命名空间，Panel 不需要知道任何模块业务语义。

import { ref, watch } from 'vue';
import { popBackLayer, pushBackLayer } from './back-layer';

/** Panel 壳内置的覆盖层 id。 */
export type BuiltinOverlayId =
  | 'config'
  | 'context'
  | 'sessions'
  | 'instance';

/** 当前打开的覆盖面板（null = 全关）。 */
export const entryOverlay = ref<string | null>(null);

/** 返回键层栈里的 id。 */
const BACK_LAYER_ID = 'entry-overlay';

/**
 * 打开指定面板（自动关掉其它），或传 `null` 全关。
 *
 * ## 为什么要接管返回键（2026-11 移动端体检）
 *
 * 移动端这块面板**几乎铺满聊天区**（`SessionOverlay` 窄屏即近全屏），关闭
 * 语义只有「点面板外 / Esc / 再点同一入口按钮」——而手机上**没有 Esc**，
 * "面板外"只剩顶栏和 44px 的标签条，入口行还被列为 `ignore`（点它不算外部）。
 * 于是「打开配置 → 想关掉 → 按 Android 返回键 → **整个 PWA 退出**」，
 * 编辑中的表单一起丢。底部 Sheet 早就接管了返回键（`back-layer`），
 * 覆盖面板当时没有 —— 两套弹层返回键行为不一致，是这次补上的裂缝。
 *
 * 用 `watch` 而不是在每个调用点手写：`entryOverlay` 是模块级 ref，`ChatView`
 * 有两处直接写 `.value`（`openEntryOverlay` 与关闭收口），`CompactionIndicator`
 * 也直接写（顶栏进度指示器要能打开「上下文」）。挂在 ref 上才不会漏。
 * 副作用是历史操作发生在下一个 tick（watch 默认 `flush: 'pre'`），
 * 对 `pushState` 无影响（不需要用户手势上下文）。
 */
watch(entryOverlay, (id, previous) => {
  if (id && !previous) {
    pushBackLayer(BACK_LAYER_ID, () => {
      entryOverlay.value = null;
    });
  } else if (!id && previous) {
    popBackLayer(BACK_LAYER_ID);
  }
  // `A → B`（面板间直接切换）：同 id 重入，`pushBackLayer` 只更新回调、
  // 不重复压历史，这里无需额外分支。
});

/** 打开指定面板（自动关掉其它），或传 `null` 全关。 */
export function setEntryOverlay(id: string | null): void {
  entryOverlay.value = id;
}

/** 切换指定面板（已开则关）。 */
export function toggleEntryOverlay(id: string): void {
  entryOverlay.value = entryOverlay.value === id ? null : id;
}
