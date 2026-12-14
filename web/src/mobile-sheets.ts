//! 移动端底部 Sheet 的互斥开关（2026-10 移动端布局 v2）。
//!
//! 移动端（< 768px）有两个底部 Sheet：
//! - `cards`：信息卡片抽屉（侧栏卡片在窄屏的替代）——入口在顶栏右侧
//! - `view`：视图切换菜单（聊天 / 设置 / Shell）——入口在顶栏左侧 `☰`
//!
//! 二者**互斥**：同时只可能开一个（同一时刻只有一个 sheet 占着底部），所以用一个
//! `mobileSheet` 单值而不是两个独立布尔——后者会出现「打开卡片时视图菜单还开着」
//! 的叠层事故。
//!
//! 桌面（≥768px）：两个 Sheet 都不渲染，本模块无消费者（值恒 null）。
//!
//! 跨组件通信：入口在 `App.vue` 顶栏，`cards` 的抽屉本体在 `ChatView.vue`，
//! `view` 的 Sheet 本体是 `MobileViewSheet.vue`——三者是兄弟/父子关系，用模块级
//! ref 通信比往 App 里塞子组件的内部状态干净（同 `railSessionId` 的先例）。

import { computed, ref } from 'vue';
import { popBackLayer, pushBackLayer } from './back-layer';

export type MobileSheet = 'cards' | 'view' | null;

/** 当前打开的 Sheet（null = 都关闭）。 */
export const mobileSheet = ref<MobileSheet>(null);

/**
 * 在返回键层栈里的 id。
 *
 * 两个 Sheet 共用一个 id 是**故意的**：它们互斥，语义上"同一块底部区域"，
 * 切换时只更新 close 回调、不重复压历史（见 `pushBackLayer` 的幂等说明）。
 */
const BACK_LAYER_ID = 'mobile-sheet';

/**
 * 打开指定 Sheet（自动关掉另一个）。
 *
 * ## 为什么动 history（2026-11 移动端逻辑补全）
 *
 * 手机（尤其 Android Chrome / PWA 独立窗口）的「返回」是**系统级手势/按键**。
 * 本应用是固定视口 SPA、没有路由，返回键在没有历史记录时直接**退出应用**——
 * 于是"打开卡片抽屉 → 按返回想关掉它 → 应用没了"。这是移动端最常见的一类
 * 逻辑缺陷，桌面根本不会暴露。
 *
 * 历史条目的压/还、异步竞态与兜底全部交给 `back-layer.ts`（与覆盖面板、
 * 将来的其它移动端层共用同一个栈，避免各压一条互相打架）。
 */
export function openMobileSheet(sheet: Exclude<MobileSheet, null>): void {
  if (mobileSheet.value === sheet) return;
  mobileSheet.value = sheet;
  pushBackLayer(BACK_LAYER_ID, () => {
    mobileSheet.value = null;
  });
}

/** 关闭全部 Sheet（主动关闭会把历史条目还回去，见 back-layer）。 */
export function closeMobileSheet(): void {
  if (mobileSheet.value === null) return;
  mobileSheet.value = null;
  popBackLayer(BACK_LAYER_ID);
}

/** 切换指定 Sheet（已开则关）。 */
export function toggleMobileSheet(sheet: Exclude<MobileSheet, null>): void {
  if (mobileSheet.value === sheet) closeMobileSheet();
  else openMobileSheet(sheet);
}

/**
 * 卡片抽屉的开关（兼容既有调用点 `ChatView.vue`）。
 *
 * v2 之前它是独立的 `ref(false)`；现在只是 `mobileSheet === 'cards'` 的视图，
 * 这样与视图菜单天然互斥。
 */
export const mobileCardsDrawerOpen = computed<boolean>({
  get: () => mobileSheet.value === 'cards',
  set: (value: boolean) => {
    if (value) openMobileSheet('cards');
    else closeMobileSheet();
  },
});

/** 视图菜单的开关（`App.vue` 顶栏 `☰` 用）。 */
export const mobileViewSheetOpen = computed<boolean>({
  get: () => mobileSheet.value === 'view',
  set: (value: boolean) => {
    if (value) openMobileSheet('view');
    else closeMobileSheet();
  },
});
