//! 会话级 API 的**入口位置**契约（2026-11 用户要求）。
//!
//! 位置演变（2026-11 用户两次调整后的终态）：
//! ① 原位置：「会话」覆盖面板每行一个下拉——切会话时看不到当前用的是哪个
//!    API，且行内下拉与行选中挤在一行（靠 `@click.stop` 分隔，容易配错）；
//! ② 中间态：搬到输入区状态行的 API 徽标；
//! ③ 终态（用户要求）：入口放在右侧边栏的**「当前会话」卡片**——配置属于
//!    会话属性，和会话名 / 上下文容量在一起才合乎诊断顺序。输入区状态行只
//!    保留只读展示。
//!
//! 本测试锁定：卡片行呈现、点开可改、命令定向、持久化边界如实标注，以及
//! 「会话」面板不再有第二处入口。

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';

const sendCommand = vi.fn();
vi.mock('../connection', () => ({
  sendCommand: (...args: unknown[]) => sendCommand(...args),
}));

import SessionApiPicker from '../components/SessionApiPicker.vue';
import SessionSwitcher from '../components/SessionSwitcher.vue';
import { state } from '../store';
import { setSessionOverrideOptimistic } from '../session-api';
import type { SessionInfo } from '../protocol';

const WORKSPACE = 'local:workspace:echo-agent/v:local_user';
const TUI = 'local:tui::local_user';

beforeEach(() => {
  sendCommand.mockClear();
  document.body.innerHTML = '';
  state.sessionApiOverridesByCore = { '': {}, 'core-a': {} };
  state.teams = [{ id: 'alice', name: 'Alice', enabled: true, sessions: 0 } as never];
  state.activities = {};
  state.api = {
    active_api: 'kimi',
    provider: 'moonshot',
    model: 'k3',
    profiles: [
      { name: 'kimi', provider: 'moonshot', model: 'k3' },
      { name: 'deepseek', provider: 'deepseek', model: 'deepseek-v4-flash' },
    ],
  } as never;
  state.sessions = [
    {
      id: WORKSPACE,
      team_id: 'alice',
      platform: 'local',
      scope: 'workspace',
      user_id: 'local_user',
      nickname: 'echo-agent · v0.2重构',
      group_name: null,
      last_active: 1,
      last_message: '',
    } as SessionInfo,
  ];
});

function mountPicker(over: Record<string, unknown> = {}) {
  return mount(SessionApiPicker, {
    props: { sessionId: WORKSPACE, teamId: 'alice', core: 'core-a', ...over },
    attachTo: document.body,
  });
}

/**
 * 打开浮层并返回选项元素。
 *
 * 内容走 `Teleport` 到 body（浮层不能被困在输入区的 `overflow` 里），所以
 * 查询必须落在 document 上，而不是组件 wrapper 内。
 */
async function openPicker(wrapper: ReturnType<typeof mountPicker>) {
  await wrapper.find('.api-picker__trigger').trigger('click');
  await nextTick();
  await nextTick();
  return Array.from(document.querySelectorAll<HTMLElement>('.api-picker__option'));
}

describe('会话级 API：入口在「当前会话」侧栏卡片', () => {
  it('a) 卡片行显示当前生效的 provider/model，并标出来源层级', () => {
    // Alice 的 api_profile = kimi → provider/model 取自该 profile
    state.teams = [
      { id: 'alice', name: 'Alice', enabled: true, sessions: 0, api_profile: 'kimi' },
    ] as never;
    const wrapper = mountPicker();
    expect(wrapper.find('.api-picker__label').text()).toBe('moonshot / k3');
    expect(wrapper.find('.api-picker__source').text()).toBe('agent「Alice」');
    expect(wrapper.find('.api-picker__trigger').attributes('title')).toContain('profile「kimi」');
    wrapper.unmount();
  });

  it('b) 点开 → 列出「跟随 persona」与全部 profile；选中即发 SetSessionApi', async () => {
    const wrapper = mountPicker();
    const options = await openPicker(wrapper);
    expect(options.length).toBe(3); // 跟随 agent 默认 + 两个 profile
    expect(options[0]!.textContent).toContain('跟随 agent 默认');
    // 顺序 = 供应商池原序（kimi 在前，deepseek 在后）
    const deepseek = options.find((o) => o.textContent?.includes('deepseek'))!;
    expect(deepseek, '供应商池里的 profile 都要能选').toBeTruthy();
    // 选中 deepseek → 命令带 team/session/core（多上游必须定向）
    deepseek.click();
    await nextTick();
    expect(sendCommand).toHaveBeenCalledTimes(1);
    expect(sendCommand.mock.calls[0]![0]).toEqual({
      SetSessionApi: { team_id: 'alice', session_id: WORKSPACE, profile: 'deepseek' },
    });
    expect(sendCommand.mock.calls[0]![1]).toBe('core-a');
    // 乐观更新：徽标立刻指向新值（不等 Core 回推）
    expect(state.sessionApiOverridesByCore['core-a']![WORKSPACE]).toBe('deepseek');
    wrapper.unmount();
  });

  it('c) 选「跟随 agent 默认」→ 发 ClearSessionApi，本地留下显式继承标记', async () => {
    setSessionOverrideOptimistic(state, WORKSPACE, 'core-a', 'deepseek');
    const wrapper = mountPicker();
    const options = await openPicker(wrapper);
    options[0]!.click();
    await nextTick();
    expect(sendCommand.mock.calls[0]![0]).toEqual({
      ClearSessionApi: { team_id: 'alice', session_id: WORKSPACE },
    });
    // **保留空串，不是删键**：空串 = 用户明确选择跟随（Core 侧存成显式继承），
    // 与"从未设过"是两种状态——删键会让工作区文档里的旧 api_profile 被迁回来。
    expect(state.sessionApiOverridesByCore['core-a']![WORKSPACE]).toBe('');
    wrapper.unmount();
  });

  it('d) 两条路径都承诺"重启后仍生效"（都由 Core 持久化）', async () => {
    // 2026-11 之前这里断言过"非工作区会话：Panel 记住并在重连时重放"。
    // 那套 localStorage 补偿已删除——Core 现在持久化全部通道的覆盖
    // （`echo-session-api-{persona}.json` + `SessionApiOverrides` 事件），
    // 所以对用户来说两条路径不再有区别。
    for (const sessionId of [WORKSPACE, TUI]) {
      const wrapper = mountPicker({ sessionId });
      await openPicker(wrapper);
      const hint = document.querySelector('.api-picker__hint')?.textContent ?? '';
      expect(hint, sessionId).toContain('重启后仍生效');
      expect(hint, sessionId).not.toContain('重放');
      wrapper.unmount();
      document.body.innerHTML = '';
    }
  });

  it('d2) 选择后只发命令，不写任何本地存储（Core 是唯一作者）', async () => {
    localStorage.clear();
    const tui = mountPicker({ sessionId: TUI });
    const options = await openPicker(tui);
    // 索引 0 = 「跟随 agent 默认」，1 = kimi，2 = deepseek
    options[2]!.click();
    await nextTick();
    expect(sendCommand).toHaveBeenCalledWith(
      { SetSessionApi: { team_id: 'alice', session_id: TUI, profile: 'deepseek' } },
      'core-a',
    );
    // localStorage 里不该出现覆盖缓存：多浏览器场景下它会互相覆盖
    expect(JSON.stringify(localStorage)).not.toContain('deepseek');
    tui.unmount();
  });

  // 2026-11 用户报「点开弹出的框超出边界，按不到」。
  //
  // 两个独立成因，都要钉住：
  // ① 浮层写死 `position="top"`：内容比触发点上方的空间高时被顶到视口外
  //    （实测 1440×900 下 y=-40，最上面两项点不到）→ 改用 `auto` 让库做
  //    flip + 夹边；
  // ② 选项全铺开 → 浮层高过视口 → 选项区改为独立滚动，高度按视口收缩。
  it('e2) 浮层不用固定方位、选项区可滚动（防溢出视口）', async () => {
    const wrapper = mountPicker();
    // ① 方位交给 auto：写死 top/bottom 任一侧都可能在窄高窗口里溢出
    const popover = wrapper.findComponent({ name: 'NeumorphismPopover' });
    expect(popover.props('position')).toBe('auto');

    // ② 选项包在滚动容器里（头部/脚注留在容器外，滚到哪儿都看得见归属）
    await openPicker(wrapper);
    const list = document.querySelector('.api-picker__list');
    expect(list, '选项必须包在可滚动的列表容器里').toBeTruthy();
    expect(list!.querySelectorAll('.api-picker__option').length).toBe(3);
    // 头部与脚注不在滚动区内
    expect(list!.querySelector('.api-picker__head')).toBeNull();
    expect(list!.querySelector('.api-picker__hint')).toBeNull();
    wrapper.unmount();
  });

  it('e3) 选中即收起浮层（否则面板留在屏幕上，看着像没生效）', async () => {
    const wrapper = mountPicker();
    const options = await openPicker(wrapper);
    // 展开态：浮层出现在 body（Teleport），带 `--visible` 类。
    expect(document.querySelector('.nm-popover'), '先确认已展开').toBeTruthy();

    options[1]!.click();
    await nextTick();
    await nextTick();
    await new Promise((r) => setTimeout(r, 300)); // 等离场过渡跑完
    await nextTick();

    // NeumorphismPopover 没有受控 visible prop：只改本地 `open` 只会换箭头
    // 图标，面板会留在屏幕上。这条断言覆盖"必须调它暴露的 hide()"。
    expect(document.querySelector('.nm-popover--visible')).toBeNull();
    expect(wrapper.find('.api-picker__trigger').attributes('aria-expanded')).toBe('false');
    wrapper.unmount();
  });

  it('e) 回归：「会话」面板不再渲染会话级 API 下拉', () => {
    // 曾经的 `.sw-api` 行内下拉必须彻底消失（否则两处入口会各说各话）。
    const wrapper = mount(SessionSwitcher, {
      props: { activeTeamId: 'alice', activeSessionId: WORKSPACE },
    });
    expect(wrapper.find('.sw-api').exists()).toBe(false);
    expect(wrapper.find('.nm-select').exists()).toBe(false);
    // 会话行本身仍在
    expect(wrapper.findAll('.sw-item').length).toBeGreaterThan(0);
    wrapper.unmount();
  });
});
