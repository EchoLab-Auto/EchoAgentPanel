//! 移动端「返回键优先关最上层」的**公共层栈**（2026-11 移动端体检）。
//!
//! ## 为什么需要它
//!
//! 本应用是固定视口 SPA、**没有路由**。手机的「返回」是系统级手势/按键，
//! 在没有历史记录时直接**退出应用**（PWA 独立窗口里等于关掉整个面板）。
//! 于是任何"浮在上面、应当能退掉"的 UI 都必须自己接管返回键：
//!
//! - 底部 Sheet（卡片抽屉 / 视图菜单）
//! - 会话区覆盖面板（配置 / 上下文 / 会话 / 实例 / 工作区 …）
//! - 将来还有设置页的移动端 master-detail、浮层
//!
//! 这些 UI 分散在三个模块里（`mobile-sheets.ts` / `overlays.ts` / 组件内部），
//! 如果各自 `pushState` 一套，历史栈会互相打架：A 压一条、B 也压一条，
//! 按一次返回只退掉一条，另一条永久挂在那里 —— 表现为"返回键按了没反应"。
//!
//! ## 机制（一条备用历史条目）
//!
//! 不按层数压历史，而是**始终只压一条**：
//!
//! - 层栈 0 → 1：`pushState` 一条备用条目；
//! - 用户按返回 → popstate 到达 → 关掉栈顶那一层；若关完还有层，
//!   **立刻补压**一条（保持"永远有一条备用"的不变式）；
//! - 用户主动关闭（点遮罩 / 选中项 / 切视图）→ 层栈空了就把那条还回去
//!   （`history.back()`），否则历史栈越攒越深，用户要按 N 次才能退出。
//!
//! 这样「按一次返回 = 退一层」，与层数无关，也不会攒垃圾。
//!
//! ## 两个必须处理的异步陷阱
//!
//! 1. **`history.back()` 是异步的**：调用后要等浏览器遍历历史才派发 popstate。
//!    这段窗口里用户完全可能已经做了下一步操作（最典型：关掉卡片抽屉 → 立刻
//!    点 `☰` 开菜单，手指连点间隔可短到一帧）。若 popstate 看到"栈非空"就关，
//!    会把**刚打开的新层**误关掉。修法：自己发起的 back 先记账
//!    （`pendingOwnBacks`），popstate 到达时优先认领自己的账。
//! 2. **兜底计时器不能太短**：认领账的计时器若设 0ms，会在真正的 popstate
//!    之前就执行、把账清掉 —— 那样陷阱 1 原样复发。真实 popstate 通常几毫秒
//!    内到达，所以给 1s：正常路径由 popstate 清账，计时器只在"浏览器压根不
//!    回话"（部分受限 WebView）时自愈。

interface BackLayer {
  /** 唯一 id（同一类 UI 只有一个实例，重入时只更新回调）。 */
  id: string;
  /** 关掉这一层。由调用方提供，**不要**在里面再调 `popBackLayer` 之外的收口。 */
  close: () => void;
}

/** 层栈（栈顶 = 最后打开的那个）。 */
const stack: BackLayer[] = [];
/** 是否已经为当前层栈压过一条"备用"历史条目。 */
let armed = false;
/** 监控已挂载（幂等）。 */
let listening = false;
/** 我们自己发起、尚未收到 popstate 回应的 `history.back()` 笔数。 */
let pendingOwnBacks = 0;
/** 兜底计时器（见文件头陷阱 2）。 */
let pendingTimer = 0;
/** 正在响应 popstate 的自关闭：此时不能再 `history.back()`，否则连退两层。 */
let closingByPop = false;

/** 认领账的兜底窗口：真实 popstate 在几毫秒内到达，1s 足够宽松。 */
const PENDING_BACK_TIMEOUT_MS = 1000;

function arm(): void {
  try {
    window.history.pushState({ echoBackLayer: stack.length }, '');
    armed = true;
  } catch {
    // 受限 WebView（file:// / 无 history 权限）：不压历史，
    // 退化成"没有返回键支持"，但功能本身不受影响。
    armed = false;
  }
}

/** 主动关闭换来的回退：记账 + 兜底自愈。 */
function goBack(): void {
  armed = false;
  pendingOwnBacks += 1;
  try {
    window.history.back();
  } catch {
    pendingOwnBacks = Math.max(0, pendingOwnBacks - 1);
    return;
  }
  if (typeof window !== 'undefined') {
    window.clearTimeout(pendingTimer);
    pendingTimer = window.setTimeout(() => {
      // 浏览器没回话（受限上下文）：清账，避免吞掉下一次真实的返回。
      pendingOwnBacks = 0;
      pendingTimer = 0;
    }, PENDING_BACK_TIMEOUT_MS);
  }
}

/**
 * 压入一层（同 id 重入只更新 `close`，**不重复压历史**）。
 *
 * 幂等是关键：`cards → view` 这种互斥切换在语义上是"换了个 Sheet"，
 * 不是"多了一层"，不该多压一条历史。
 */
export function pushBackLayer(id: string, close: () => void): void {
  const exist = stack.find((layer) => layer.id === id);
  if (exist) {
    exist.close = close;
    return;
  }
  stack.push({ id, close });
  if (!armed) arm();
}

/**
 * 弹出指定层（不存在则无事发生）。
 *
 * 只在**层栈清空**时才把历史条目还回去 —— 中间层被程序化关掉时，
 * 那条备用条目还要留给剩下的层用。
 */
export function popBackLayer(id: string): void {
  const index = stack.findIndex((layer) => layer.id === id);
  if (index < 0) return;
  stack.splice(index, 1);
  if (stack.length) return;
  if (!armed || closingByPop) return;
  goBack();
}

/** 当前层栈深度（诊断 / 测试用）。 */
export function backLayerDepth(): number {
  return stack.length;
}

/**
 * 挂上返回键监听（幂等；`App.vue` 启动时调一次）。
 *
 * 层栈为空时**不拦截** —— 用户确实想离开时就该离开。
 */
export function initBackLayerHistory(): void {
  if (listening || typeof window === 'undefined') return;
  listening = true;
  window.addEventListener('popstate', () => {
    // 先认领自己的账：这条 popstate 是我们主动 close 换来的，那次回退
    // 发起的当下就已经把层关掉了。期间若用户又开了新层，那是**新操作**，
    // 不能被这条迟到的回调误关（见文件头陷阱 1）。
    if (pendingOwnBacks > 0) {
      pendingOwnBacks -= 1;
      window.clearTimeout(pendingTimer);
      pendingTimer = 0;
      return;
    }
    if (!stack.length) {
      // 不是我们压的条目（用户退到了更早的历史）：不干预。
      armed = false;
      return;
    }
    // 这次返回消费掉了备用条目 —— 先摘层，再调它的 close（close 里
    // 通常会再走 popBackLayer，那时已经找不到自己，天然幂等）。
    armed = false;
    const top = stack.pop()!;
    closingByPop = true;
    try {
      top.close();
    } finally {
      closingByPop = false;
    }
    // 还有层 → 补压一条，维持「永远有一条备用」的不变式。
    if (stack.length) arm();
  });
}

/**
 * 仅供测试：清空层栈与记账。
 *
 * 生产代码不要调用。存在的理由：`pendingOwnBacks` 依赖"`history.back()`
 * 之后浏览器会派发 popstate"这条规范，而单元测试里 `history.back` 是 stub、
 * 永不派发 —— 不清零会让账漏到下一个用例，把它第一个 popstate 吃掉。
 */
export function resetBackLayerForTest(): void {
  stack.length = 0;
  armed = false;
  pendingOwnBacks = 0;
  closingByPop = false;
  if (typeof window !== 'undefined') window.clearTimeout(pendingTimer);
  pendingTimer = 0;
}
