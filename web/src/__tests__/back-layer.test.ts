//! 移动端**返回键层栈**的契约（2026-11 移动端体检）。
//!
//! 现场：手机上打开底部 Sheet（卡片抽屉 / ☰ 视图菜单）或会话区覆盖面板
//! （配置 / 上下文 / 会话 / 实例）后，按系统返回（Android 返回键、iOS 边缘
//! 滑动）会**直接离开应用**——因为这是固定视口 SPA，没有路由，也没有任何
//! 历史条目。桌面永远暴露不到这个问题。
//!
//! 契约（本文件锁定）：
//! 1. 压入层 → push 一条历史条目；按返回 → **只关这一层**；
//! 2. 多层时按一次返回只退一层，且关完仍保持"有一条备用条目"；
//! 3. 主动关闭（点遮罩 / 选中项 / 切视图）→ 把那条历史还回去，不攒垃圾；
//! 4. 关闭幂等（抽屉的 `v-model` 与点击遮罩会先后各关一次）；
//! 5. 层栈为空时**不拦截** popstate（真想离开就该离开）；
//! 6. **迟到的 popstate 不得误伤新操作**：主动关闭触发的 `history.back()`
//!    是异步的，期间用户可能已经打开另一个层；
//! 7. 底部 Sheet 与覆盖面板**共用同一个栈**（各自压一套会互相打架）。

import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  backLayerDepth,
  initBackLayerHistory,
  popBackLayer,
  pushBackLayer,
  resetBackLayerForTest,
} from '../back-layer';
import {
  closeMobileSheet,
  mobileCardsDrawerOpen,
  mobileSheet,
  mobileViewSheetOpen,
  openMobileSheet,
  toggleMobileSheet,
} from '../mobile-sheets';
import { entryOverlay, setEntryOverlay } from '../overlays';

beforeEach(() => {
  // 先清**内部记账**再清值（顺序不能反：close 会读记账决定要不要 back()）。
  // 上一个用例里 `history.back` 常被 stub 成空操作，而浏览器规范的
  // "back 之后必派发 popstate"在测试里不成立 —— 账会漏到本用例，
  // 把它第一个 popstate 当自己的账吃掉（表现为"返回没关面板"）。
  resetBackLayerForTest();
  (mobileSheet as unknown as { value: string | null }).value = null;
  entryOverlay.value = null;
});

describe('返回键层栈：只关最上层', () => {
  it('打开时压一条历史；按返回只关掉那一层', () => {
    initBackLayerHistory();
    const push = vi.spyOn(window.history, 'pushState');

    openMobileSheet('cards');
    expect(mobileSheet.value).toBe('cards');
    expect(push, '打开层必须压一条历史（否则返回直接退出应用）').toHaveBeenCalledTimes(1);
    expect(backLayerDepth()).toBe(1);
    push.mockRestore();

    // 模拟系统返回：浏览器先 pop 掉我们压的那条，再派发 popstate
    window.dispatchEvent(new PopStateEvent('popstate'));
    expect(mobileSheet.value, '返回应只关层').toBeNull();
    expect(backLayerDepth()).toBe(0);
  });

  it('主动关闭会把历史条目还回去（不在栈里攒垃圾）', () => {
    const back = vi.spyOn(window.history, 'back').mockImplementation(() => {});
    openMobileSheet('view');
    closeMobileSheet();
    expect(mobileSheet.value).toBeNull();
    expect(back, '主动关闭应回退那条 push').toHaveBeenCalledTimes(1);
    back.mockRestore();
  });

  it('关闭幂等：抽屉 v-model 与遮罩点击先后各关一次也不多退', () => {
    const back = vi.spyOn(window.history, 'back').mockImplementation(() => {});
    openMobileSheet('cards');
    closeMobileSheet();
    closeMobileSheet();
    closeMobileSheet();
    expect(back).toHaveBeenCalledTimes(1);
    back.mockRestore();
  });

  it('层栈为空时不拦截返回（交回浏览器默认行为）', () => {
    initBackLayerHistory();
    const back = vi.spyOn(window.history, 'back').mockImplementation(() => {});
    window.dispatchEvent(new PopStateEvent('popstate'));
    expect(back, '无层时不该调 history.back()').not.toHaveBeenCalled();
    back.mockRestore();
  });

  it('computed 开关也走统一入口（抽屉 v-model 不会绕过 history）', () => {
    const push = vi.spyOn(window.history, 'pushState');
    mobileCardsDrawerOpen.value = true;
    expect(mobileSheet.value).toBe('cards');
    expect(push).toHaveBeenCalledTimes(1);

    // 两个 Sheet 互斥：打开视图菜单会先丢掉卡片抽屉的状态（同一条历史）
    mobileViewSheetOpen.value = true;
    expect(mobileSheet.value).toBe('view');
    expect(push, '互斥切换不重复压历史').toHaveBeenCalledTimes(1);
    push.mockRestore();
  });

  it('toggle 同一 Sheet 两次 = 开 → 关', () => {
    const push = vi.spyOn(window.history, 'pushState');
    const back = vi.spyOn(window.history, 'back').mockImplementation(() => {});
    toggleMobileSheet('view');
    expect(mobileSheet.value).toBe('view');
    toggleMobileSheet('view');
    expect(mobileSheet.value).toBeNull();
    expect(push).toHaveBeenCalledTimes(1);
    expect(back).toHaveBeenCalledTimes(1);
    push.mockRestore();
    back.mockRestore();
  });

  /**
   * 2026-11 竞态：主动关闭 → `history.back()` 出发（popstate 还没到）→
   * 用户在这一瞬间点了 `☰` 打开视图菜单 → 迟到的 popstate 到达。
   * 旧实现只看「栈非空」，把这条 popstate 判成"用户按了返回"，
   * 于是刚打开的菜单被立刻关掉（视觉上是"闪一下就没了"）。
   */
  it('关闭后立刻打开另一个层，迟到的 popstate 不得关掉新的', () => {
    initBackLayerHistory();
    const push = vi.spyOn(window.history, 'pushState');
    const back = vi.spyOn(window.history, 'back').mockImplementation(() => {});

    openMobileSheet('cards');
    closeMobileSheet(); // 主动关闭：back() 出发，popstate 仍在路上
    openMobileSheet('view'); // 用户立刻点 ☰
    expect(push, '新层应压入自己的历史条目').toHaveBeenCalledTimes(2);

    window.dispatchEvent(new PopStateEvent('popstate')); // 迟到的回应
    expect(mobileSheet.value, '迟到 popstate 不该关掉新菜单').toBe('view');

    // 之后用户真正按返回：仍应只关这一层（认领逻辑不能把拦截能力吃掉）
    window.dispatchEvent(new PopStateEvent('popstate'));
    expect(mobileSheet.value, '真实返回仍要关层').toBeNull();

    push.mockRestore();
    back.mockRestore();
  });

  it('多层：一次返回只退一层，且关完仍留着备用条目', () => {
    initBackLayerHistory();
    const push = vi.spyOn(window.history, 'pushState');

    // 底部 Sheet + 覆盖面板同时开着（两层）
    openMobileSheet('cards');
    setEntryOverlay('config');
    // watch 是 pre-flush，等一拍让它注册
    return Promise.resolve().then(() => {
      expect(backLayerDepth()).toBe(2);
      window.dispatchEvent(new PopStateEvent('popstate'));
      // 只退最上面那一层（后压的覆盖面板）
      expect(entryOverlay.value, '返回应只关最上层的覆盖面板').toBeNull();
      expect(mobileSheet.value, '下层的 Sheet 不能被顺手关掉').toBe('cards');
      // 还剩一层 → 必须补压一条，否则下一次返回会漏
      expect(push.mock.calls.length, '关完仍有层时要补压备用条目').toBeGreaterThanOrEqual(2);

      window.dispatchEvent(new PopStateEvent('popstate'));
      expect(mobileSheet.value).toBeNull();
      expect(backLayerDepth()).toBe(0);
      push.mockRestore();
    });
  });

  it('覆盖面板同样接管返回键（不再一句话退出应用）', () => {
    initBackLayerHistory();
    const push = vi.spyOn(window.history, 'pushState');
    setEntryOverlay('context');
    return Promise.resolve().then(() => {
      expect(push, '打开覆盖面板要压历史').toHaveBeenCalledTimes(1);
      window.dispatchEvent(new PopStateEvent('popstate'));
      expect(entryOverlay.value, '返回只关面板，不退出应用').toBeNull();
      push.mockRestore();
    });
  });

  it('popBackLayer 对不存在的 id 是无害的', () => {
    const back = vi.spyOn(window.history, 'back').mockImplementation(() => {});
    popBackLayer('nope');
    expect(back).not.toHaveBeenCalled();
    back.mockRestore();
  });

  it('pushBackLayer 同 id 重入只更新回调、不重复压历史', () => {
    const push = vi.spyOn(window.history, 'pushState');
    let a = 0;
    let b = 0;
    pushBackLayer('x', () => { a += 1; });
    pushBackLayer('x', () => { b += 1; });
    expect(push).toHaveBeenCalledTimes(1);
    expect(backLayerDepth()).toBe(1);
    initBackLayerHistory();
    window.dispatchEvent(new PopStateEvent('popstate'));
    expect(b, '应调用最新注册的回调').toBe(1);
    expect(a).toBe(0);
    push.mockRestore();
  });
});
