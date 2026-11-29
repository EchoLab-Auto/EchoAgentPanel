//! 主区视图切换的**唯一**入口（2026-11，扩展用）。
//!
//! ## 为什么需要它
//!
//! 扩展可以注册主区视图（`PanelMainView`，顶栏一级视图），但**只能**被顶栏
//! 按钮或移动端菜单切过去。于是扩展内部「顺手看到的东西点一下就展开成整页」
//! 做不到：一张列表里点某一行进入它的画布视图，只能让用户自己再去顶栏找一次。
//!
//! 注意取舍：**"看一眼就关"的内容不该走这里**，那该用 `overlays`（覆盖面板，
//! 几何等于消息区、点外面或 Esc 关闭）——主区视图会被记成"我现在在做的事"，
//! 刷新后还停在那儿。工作区的提交图就是这样：最初挂在这里，用户要求改成
//! 悬浮面板后才移走（2026-11）。
//!
//! 这里不给扩展 `view` ref（那是 App 的私有状态，让扩展写 ref 等于允许它绕过
//! `setView` 的持久化与移动端抽屉收口）——只暴露一个动作：**请把主区切到这个
//! 视图 id**。校验、持久化、回落全部留在壳里（`App.vue::setView`）。
//!
//! ## 未知 id 也是安全的
//!
//! `setMainView` 只负责转交。传进来的 id 可能属于一个刚被禁用的扩展——壳的
//! `resolvedView` 会把失效的 `ext:` id 回落成聊天视图（并写回偏好），所以这里
//! 不做二次校验：两处判断迟早会不一致，而壳里那一处是**权威**。
//!
//! ## 为什么用「注册句柄」而不是直接 import App
//!
//! `extension-api.ts` 是所有扩展唯一允许依赖的壳入口，它不能反向依赖 `App.vue`
//! （那会把整个应用根组件拉进扩展的依赖图，也让单测必须挂载 App）。句柄由
//! `App.vue` 在模块求值时注册一次，调用方拿到的就是一个函数。

/** 主区视图 id（内置视图名或 `ext:<extension>:<view>`，见 `App.vue::View`）。 */
export type MainViewId = string;

let switcher: ((id: MainViewId) => void) | null = null;

/**
 * 由壳注册切换器（只有 `App.vue` 该调用）。
 *
 * 重复注册是**允许**的：热更新 / 再次挂载时后注册的覆盖先前的，且不会留下
 * 一个指向已销毁实例的旧句柄。
 */
export function registerMainViewSwitcher(fn: (id: MainViewId) => void): void {
  switcher = fn;
}

/**
 * 请求切换主区视图。
 *
 * 返回 `false` = 当前壳没有注册切换器（老版本壳、或测试环境未装配）——
 * 调用方据此**不要**假装切过去了（例如不要立即丢弃自己的「已跳转」态）。
 * 不会抛异常：一个跳转失败不该把调用它的那张卡打成白屏。
 */
export function setMainView(id: MainViewId): boolean {
  if (!switcher) return false;
  try {
    switcher(id);
    return true;
  } catch {
    // 壳内部异常（视图组件已卸载等）：吞掉，返回值说明没切成功
    return false;
  }
}

/** 是否已装配切换器（测试与「老壳」判据用）。 */
export function hasMainViewSwitcher(): boolean {
  return switcher !== null;
}

/** 清空注册（单测隔离）。 */
export function __resetMainViewSwitcherForTest(): void {
  switcher = null;
}
