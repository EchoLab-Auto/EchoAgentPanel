import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useChatViewport } from '../useChatViewport';

describe('聊天视口监控', () => {
  const measure = vi.fn<() => void>();
  const healAppHeight = vi.fn<() => void>();
  let visible = false;
  let focused = false;
  const monitor = useChatViewport({
    measure,
    healAppHeight,
    keyboardVisible: () => visible,
    composerFocused: () => focused,
  });
  const rotate = () => window.dispatchEvent(new Event('orientationchange'));

  beforeEach(() => {
    vi.useFakeTimers();
    visible = focused = false;
    measure.mockReset();
    healAppHeight.mockReset();
  });
  afterEach(() => {
    monitor.stop();
    vi.useRealTimers();
  });

  it('重复激活只轮询一次，聚焦或键盘可见时加速，失焦后仍兜底', () => {
    monitor.start();
    monitor.start();
    vi.advanceTimersByTime(499);
    expect(measure).toHaveBeenCalledTimes(1);
    focused = true;
    vi.advanceTimersByTime(1);
    expect(measure).toHaveBeenCalledTimes(2);
    focused = false;
    visible = true;
    vi.advanceTimersByTime(100);
    expect(measure).toHaveBeenCalledTimes(3);
    visible = false;
    vi.advanceTimersByTime(599);
    expect(measure).toHaveBeenCalledTimes(4);
    vi.advanceTimersByTime(1);
    expect(measure).toHaveBeenCalledTimes(5);
  });

  it('旋转等待 300ms 后先校正再测量，不推迟原轮询', () => {
    monitor.start();
    vi.advanceTimersByTime(0);
    measure.mockClear();
    rotate();
    vi.advanceTimersByTime(299);
    expect(healAppHeight).not.toHaveBeenCalled();
    expect(measure).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(healAppHeight).toHaveBeenCalledBefore(measure);
    vi.advanceTimersByTime(200);
    expect(measure).toHaveBeenCalledTimes(2);
  });

  it('停用清除所有旋转任务和监听，立即重启也不接收旧回调', () => {
    monitor.start();
    rotate();
    rotate();
    monitor.stop();
    monitor.stop();
    rotate();
    expect(vi.getTimerCount()).toBe(0);
    monitor.start();
    vi.advanceTimersByTime(400);
    expect(measure).toHaveBeenCalledTimes(1);
    expect(healAppHeight).toHaveBeenCalledTimes(1);
    rotate();
    vi.advanceTimersByTime(300);
    expect(healAppHeight).toHaveBeenCalledTimes(2);
  });

  it('测量期间同步卸载不会重新安排轮询', () => {
    measure.mockImplementationOnce(monitor.stop);
    monitor.start();
    vi.advanceTimersByTime(1000);
    expect(measure).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
