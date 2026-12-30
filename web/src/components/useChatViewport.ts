interface ChatViewportOptions {
  measure: () => void;
  healAppHeight: () => void;
  keyboardVisible: () => boolean;
  composerFocused: () => boolean;
}

/**
 * 一次激活对应一个监控周期。iOS 切换输入法、点候选栏时可能短暂失焦，
 * 且不一定收到 viewport 事件，所以焦点只影响频率，不能决定是否监控。
 * 由 ChatView 的 KeepAlive 挂卸入口控制周期，不在这里重复注册 Vue 钩子。
 */
export function useChatViewport(options: ChatViewportOptions) {
  let dispose: (() => void) | undefined;

  function start() {
    if (dispose) return;
    let active = true;
    const rotations = new Set<number>();
    function tick() {
      options.measure();
      // 测量可能同步触发停用；旧周期不能给新周期再挂一条轮询。
      if (!active) return;
      const fast = options.keyboardVisible() || options.composerFocused();
      timer = window.setTimeout(tick, fast ? 100 : 500);
    }
    let timer = window.setTimeout(tick, 0);

    function onOrientationChange() {
      // 保留每次旋转的布局稳定期，不重置独立的轮询节拍。
      const id = window.setTimeout(() => {
        rotations.delete(id);
        options.healAppHeight();
        options.measure();
      }, 300);
      rotations.add(id);
    }
    window.addEventListener('orientationchange', onOrientationChange);
    dispose = () => {
      active = false;
      window.removeEventListener('orientationchange', onOrientationChange);
      window.clearTimeout(timer);
      rotations.forEach(id => window.clearTimeout(id));
    };
  }

  function stop() {
    if (!dispose) return;
    dispose();
    dispose = undefined;
    options.healAppHeight();
  }

  return { start, stop };
}
