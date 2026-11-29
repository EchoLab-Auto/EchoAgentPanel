//! 主区视图切换通道（`main-views.ts`）的契约。
//!
//! 扩展**不能**直接写 App 的 `view` ref：那会绕过 `setView` 里的持久化与
//! 移动端抽屉收口。这里只钉注册表本身——「壳把切换器交给它、扩展请它转交」，
//! 以及在没有任何壳时**不抛异常、返回 false**（老壳 / 未装配的测试环境）。

import { describe, it, expect, beforeEach } from 'vitest';
import {
  __resetMainViewSwitcherForTest,
  hasMainViewSwitcher,
  registerMainViewSwitcher,
  setMainView,
} from '../main-views';

describe('主区视图切换通道', () => {
  beforeEach(() => __resetMainViewSwitcherForTest());

  it('未注册时 setMainView 返回 false 且不抛', () => {
    expect(hasMainViewSwitcher()).toBe(false);
    expect(setMainView('ext:echo-agent.workspace:gitgraph')).toBe(false);
  });

  it('注册后原样转交视图 id，并返回 true', () => {
    const seen: string[] = [];
    registerMainViewSwitcher((id) => seen.push(id));
    expect(hasMainViewSwitcher()).toBe(true);
    expect(setMainView('ext:echo-agent.workspace:gitgraph')).toBe(true);
    expect(seen).toEqual(['ext:echo-agent.workspace:gitgraph']);
  });

  it('重复注册后注册者生效（HMR / 重新挂载不留旧句柄）', () => {
    const first: string[] = [];
    const second: string[] = [];
    registerMainViewSwitcher((id) => first.push(id));
    registerMainViewSwitcher((id) => second.push(id));
    setMainView('shell');
    expect(first).toEqual([]);
    expect(second).toEqual(['shell']);
  });

  it('壳内部抛异常时吞掉并返回 false（一张卡的跳转不该打崩界面）', () => {
    registerMainViewSwitcher(() => {
      throw new Error('boom');
    });
    expect(setMainView('chat')).toBe(false);
  });
});
