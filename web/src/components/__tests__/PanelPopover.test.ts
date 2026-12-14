// PanelPopover 外部点击判定（2026-10 报障回归）：
// 会话弹层里「会话级 API」下拉由 ui-frame NeumorphismSelect 提供，其选项
// 浮层 **teleport 到 body**（不在 .panel-popover 内）。若外部点击判定只认
// panelRef / anchor，则点选项会被当成"点了面板外"→ 关闭面板 → SessionSwitcher
// 被卸载 → 选项 click 丢失，表现为"会话里右侧没法选模型"。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mount } from '@vue/test-utils';
import { Teleport, defineComponent, h, nextTick } from 'vue';
import PanelPopover from '../PanelPopover.vue';

function makeHarness(slotExtra: () => unknown) {
  const anchor = document.createElement('button');
  document.body.appendChild(anchor);
  const Harness = defineComponent({
    props: { open: { type: Boolean, default: true } },
    emits: ['update:modelValue'],
    setup(props, { emit }) {
      return () =>
        h(
          PanelPopover,
          {
            modelValue: props.open,
            anchor,
            'onUpdate:modelValue': (v: boolean) => emit('update:modelValue', v),
          },
          {
            default: () => [
              h('span', { id: 'pp-inside' }, '面板内部'),
              slotExtra() as never,
            ],
          },
        );
    },
  });
  return { Harness, anchor };
}

/** happy-dom 无 PointerEvent，用普通冒泡事件即可（监听器只读 event.target）。 */
function pointerDown(el: Element) {
  el.dispatchEvent(new Event('pointerdown', { bubbles: true, cancelable: true }));
}

describe('PanelPopover：teleport 浮层不算外部点击', () => {
  // 同一文件内 it 之间共享 document：不清理会命中上一用例残留的元素
  // （已卸载组件上的 ref → contains false，产生假阳性失败）。
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('点击 teleport 到 body 的下拉选项时不关闭面板', async () => {
    const { Harness } = makeHarness(() =>
      h(Teleport, { to: 'body' }, [
        h('div', { id: 'pp-floating', class: 'nm-select__dropdown' }, [
          h('div', { id: 'pp-option', class: 'nm-select__option' }, 'kimi'),
        ]),
      ]),
    );
    const wrapper = mount(Harness, { props: { open: false }, attachTo: document.body });
    await nextTick();
    // 真实时序：弹层由用户点击按钮从关闭→打开（PanelPopover 只在切换时挂监听器）
    await wrapper.setProps({ open: true });
    await nextTick();

    const option = document.getElementById('pp-option');
    expect(option).toBeTruthy();
    pointerDown(option!);
    await nextTick();

    expect(wrapper.emitted('update:modelValue')).toBeFalsy();
    wrapper.unmount();
  });

  it('点击面板内部不关闭面板', async () => {
    const { Harness } = makeHarness(() => null);
    const wrapper = mount(Harness, { props: { open: false }, attachTo: document.body });
    await nextTick();
    // 真实时序：弹层由用户点击按钮从关闭→打开（PanelPopover 只在切换时挂监听器）
    await wrapper.setProps({ open: true });
    await nextTick();

    pointerDown(document.getElementById('pp-inside')!);
    await nextTick();

    expect(wrapper.emitted('update:modelValue')).toBeFalsy();
    wrapper.unmount();
  });

  it('点击真正的面板外部仍然关闭（不回归）', async () => {
    const { Harness } = makeHarness(() => null);
    const wrapper = mount(Harness, { props: { open: false }, attachTo: document.body });
    await nextTick();
    // 真实时序：弹层由用户点击按钮从关闭→打开（PanelPopover 只在切换时挂监听器）
    await wrapper.setProps({ open: true });
    await nextTick();

    const outside = document.createElement('div');
    document.body.appendChild(outside);
    pointerDown(outside);
    await nextTick();

    const emitted = wrapper.emitted('update:modelValue');
    expect(emitted).toBeTruthy();
    expect(emitted![0]).toEqual([false]);
    wrapper.unmount();
    outside.remove();
  });

  it('Escape 仍关闭面板', async () => {
    const { Harness } = makeHarness(() => null);
    const wrapper = mount(Harness, { props: { open: false }, attachTo: document.body });
    await nextTick();
    // 真实时序：弹层由用户点击按钮从关闭→打开（PanelPopover 只在切换时挂监听器）
    await wrapper.setProps({ open: true });
    await nextTick();

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await nextTick();

    expect(wrapper.emitted('update:modelValue')?.[0]).toEqual([false]);
    wrapper.unmount();
  });
});

// 防未使用告警（vi 预留）
void vi;

/**
 * 软键盘适配（2026-11 移动端体检）。
 *
 * 现场：iOS Safari 弹起软键盘时 `window.innerHeight` **不变**（这正是
 * index.html 写 `--app-h` 闭环、ChatView 挂 `visualViewport` 的原因），
 * 但 `visualViewport.height` 会掉到 ~45%。旧实现两处踩坑：
 *   ① `maxHeight: '56vh'` —— vh 按大视口算，面板比可用空间高一倍，底部被键盘吃掉；
 *   ② 只挂 `window.resize` —— iOS 键盘不派发它，位置一次都不重算，
 *      面板停在键盘抬起前的地方，整块滑到键盘后面。
 * Android（interactive-widget=resizes-content）的 innerHeight 会跟着缩，
 * 所以只有 iOS 坏，桌面与普通模拟器永远测不出来。
 */
describe('PanelPopover：iOS 软键盘适配', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const raw = readFileSync(join(here, '..', 'PanelPopover.vue'), 'utf-8');

  it('高度上限读可视视口，不再写死 vh 单位', () => {
    // 注意不能笼统地禁 "56vh"：注释里会提到它。禁的是**代码里**的 vh 字面量。
    expect(raw, '模板里不能再用写死的 vh').not.toMatch(/'56vh'/);
    expect(raw, '更不能用 isMobile 三目切 vh').not.toMatch(/maxHeight:\s*isMobile\s*\?/);
    expect(raw, '上限必须由可视高度派生').toMatch(/visibleH - MARGIN \* 2/);
    expect(raw, '模板绑定算出来的上限').toMatch(/:style="\{ maxHeight: bodyMaxHeight \}"/);
  });

  it('visualViewport 的 resize/scroll 挂上且成对清理（iOS 只派发这两个）', () => {
    expect(raw).toMatch(/visualViewport\?\.addEventListener\('resize'/);
    expect(raw).toMatch(/visualViewport\?\.removeEventListener\('resize'/);
    expect(raw).toMatch(/visualViewport\?\.addEventListener\('scroll'/);
    expect(raw).toMatch(/visualViewport\?\.removeEventListener\('scroll'/);
  });

  it('定位用布局视口高度（fixed 的参照物），不用可视视口高度', () => {
    // bottom 是相对布局视口的量：layoutH - anchorTop。
    // 误用 visibleH 会少算键盘那一段，面板直接落进键盘里。
    expect(raw).toMatch(/layoutH - anchorTop/);
  });

  it('层级走库 token，不再自造 30（否则被 toast 的 500 盖住）', () => {
    expect(raw).toMatch(/z-index: var\(--nm-z-popover, 300\)/);
    expect(raw).not.toMatch(/z-index: 30;/);
  });
});
