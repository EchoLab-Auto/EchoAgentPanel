//! 会话级模型选择器契约。
//!
//! 入口在右侧「当前会话」卡片；配置弹层只改 Agent 默认值，不再承担清除会话
//! 覆盖的动作。选择器使用统一的供应商 + 模型选择器，并按会话所属 Core 读取
//! 供应商池；提交后等 Core 回推，不先改本地权威状态。

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';

const sendCommand = vi.fn();
vi.mock('../connection', () => ({
  sendCommand: (...args: unknown[]) => sendCommand(...args),
}));

import SessionApiPicker from '../components/SessionApiPicker.vue';
import SessionSwitcher from '../components/SessionSwitcher.vue';
import ModelProfileSelector from '../components/ModelProfileSelector.vue';
import { state, dispatch } from '../store';
import { setSessionOverrideOptimistic } from '../session-api';
import type { SessionInfo } from '../protocol';

const WORKSPACE = 'local:workspace:echo-agent/v:local_user';
const TUI = 'local:tui::local_user';

beforeEach(() => {
  sendCommand.mockReset();
  sendCommand.mockReturnValue(true);
  document.body.innerHTML = '';
  state.sessionApiOverridesByCore = { '': {}, 'core-a': {} };
  state.apiPoolByCore = {};
  state.activeRegion = null;
  state.teams = [{ id: 'alice', name: 'Alice', enabled: true, sessions: 0 } as never];
  state.activities = {};
  state.api = {
    active_api: 'kimi',
    provider: 'moonshot',
    model: 'k3',
    profiles: [
      { name: 'kimi', provider: 'moonshot', model: 'k3', models: ['k3', 'k3.1-pro'], api_key_set: true },
      { name: 'deepseek', provider: 'deepseek', model: 'deepseek-v4-flash', models: [], api_key_set: true },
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

async function openPicker(wrapper: ReturnType<typeof mountPicker>) {
  await wrapper.find('.api-picker__trigger').trigger('click');
  await nextTick();
  await nextTick();
  return wrapper.findComponent(ModelProfileSelector);
}

function applyButton(): HTMLButtonElement {
  const button = document.querySelector<HTMLButtonElement>('.api-picker__apply');
  expect(button, '应有应用按钮').toBeTruthy();
  return button!;
}

describe('会话级模型：入口在「当前会话」侧栏卡片', () => {
  it('a) 卡片行显示当前生效的 provider/model，并标出来源层级', () => {
    state.teams = [
      { id: 'alice', name: 'Alice', enabled: true, sessions: 0, api_profile: 'kimi' },
    ] as never;
    const wrapper = mountPicker();
    expect(wrapper.find('.api-picker__label').text()).toBe('moonshot / k3');
    expect(wrapper.find('.api-picker__source').text()).toBe('agent「Alice」');
    expect(wrapper.find('.api-picker__trigger').attributes('title')).toContain('profile「kimi」');
    wrapper.unmount();
  });

  it('b) 选择供应商后点应用 → 发 SetSessionApi；Core 回推前不改本地权威表', async () => {
    const wrapper = mountPicker();
    const selector = await openPicker(wrapper);
    expect(selector.props('profiles').map((p: { name: string }) => p.name)).toEqual([
      'kimi',
      'deepseek',
    ]);
    selector.vm.$emit('update:modelValue', 'deepseek');
    await nextTick();
    applyButton().click();
    await nextTick();

    expect(sendCommand).toHaveBeenCalledTimes(1);
    expect(sendCommand.mock.calls[0]![0]).toEqual({
      SetSessionApi: { team_id: 'alice', session_id: WORKSPACE, profile: 'deepseek' },
    });
    expect(sendCommand.mock.calls[0]![1]).toBe('core-a');
    // 不乐观改表：Core 拒绝或断线时界面不会先显示成功。
    expect(state.sessionApiOverridesByCore['core-a']![WORKSPACE]).toBeUndefined();

    dispatch({
      SessionApiOverrides: {
        core: 'core-a',
        overrides: [{ session_id: WORKSPACE, profile: 'deepseek' }],
      },
    } as never);
    expect(state.sessionApiOverridesByCore['core-a']![WORKSPACE]).toBe('deepseek');
    wrapper.unmount();
  });

  it('c) 选择跟随 Agent 默认 → 发 ClearSessionApi，回推后留下显式继承标记', async () => {
    setSessionOverrideOptimistic(state, WORKSPACE, 'core-a', 'deepseek');
    const wrapper = mountPicker();
    const selector = await openPicker(wrapper);
    selector.vm.$emit('update:modelValue', '');
    await nextTick();
    applyButton().click();
    await nextTick();

    expect(sendCommand.mock.calls[0]![0]).toEqual({
      ClearSessionApi: { team_id: 'alice', session_id: WORKSPACE },
    });
    dispatch({
      SessionApiOverrides: {
        core: 'core-a',
        overrides: [{ session_id: WORKSPACE, profile: '' }],
      },
    } as never);
    expect(state.sessionApiOverridesByCore['core-a']![WORKSPACE]).toBe('');
    wrapper.unmount();
  });

  it('d) 两条路径都承诺"重启后仍生效"', async () => {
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

  it('d2) 选择后只发命令，不写任何本地存储', async () => {
    localStorage.clear();
    const tui = mountPicker({ sessionId: TUI });
    const selector = await openPicker(tui);
    selector.vm.$emit('update:modelValue', 'deepseek');
    await nextTick();
    applyButton().click();
    await nextTick();
    expect(sendCommand).toHaveBeenCalledWith(
      { SetSessionApi: { team_id: 'alice', session_id: TUI, profile: 'deepseek' } },
      'core-a',
    );
    expect(JSON.stringify(localStorage)).not.toContain('deepseek');
    tui.unmount();
  });

  it('e2) 浮层用 auto 定位，并使用统一模型选择器（不再平铺长列表）', async () => {
    const wrapper = mountPicker();
    const popover = wrapper.findComponent({ name: 'NeumorphismPopover' });
    expect(popover.props('position')).toBe('auto');
    await openPicker(wrapper);
    expect(document.querySelector('.api-picker__panel')).toBeTruthy();
    expect(document.querySelector('.api-picker__panel .model-profile-selector')).toBeTruthy();
    expect(document.querySelector('.api-picker__option')).toBeNull();
    wrapper.unmount();
  });

  it('e3) 应用后收起浮层', async () => {
    const wrapper = mountPicker();
    const selector = await openPicker(wrapper);
    expect(document.querySelector('.nm-popover'), '先确认已展开').toBeTruthy();
    selector.vm.$emit('update:modelValue', 'kimi');
    await nextTick();
    applyButton().click();
    await nextTick();
    await new Promise((r) => setTimeout(r, 300));
    await nextTick();
    expect(document.querySelector('.nm-popover--visible')).toBeNull();
    expect(wrapper.find('.api-picker__trigger').attributes('aria-expanded')).toBe('false');
    wrapper.unmount();
  });

  it('f) 多 Core：供应商选项取会话所属 Core 的池，而不是管理面 state.api', async () => {
    state.apiPoolByCore = {
      'core-a': {
        active_api: '',
        profiles: [
          {
            name: 'core-a-only',
            provider: 'local',
            model: 'm1',
            models: ['m1'],
            base_url: '',
            api_key_set: true,
            thinking: 'disabled',
            reasoning_effort: 'max',
            proxy: 'auto',
          },
        ],
      },
    };
    const wrapper = mountPicker();
    const selector = await openPicker(wrapper);
    expect(selector.props('profiles').map((p: { name: string }) => p.name)).toEqual(['core-a-only']);
    wrapper.unmount();
  });

  it('g) 发送失败保留浮层并显示错误，不伪装成已切换', async () => {
    sendCommand.mockReturnValue(false);
    const wrapper = mountPicker();
    const selector = await openPicker(wrapper);
    selector.vm.$emit('update:modelValue', 'deepseek');
    await nextTick();
    applyButton().click();
    await nextTick();
    expect(document.querySelector('.api-picker__error')?.textContent).toContain('切换请求未发送');
    expect(document.querySelector('.nm-popover--visible')).toBeTruthy();
    expect(state.sessionApiOverridesByCore['core-a']![WORKSPACE]).toBeUndefined();
    wrapper.unmount();
  });

  it('h) 回归：「会话」面板不再渲染会话级 API 下拉', () => {
    const wrapper = mount(SessionSwitcher, {
      props: { activeTeamId: 'alice', activeSessionId: WORKSPACE },
    });
    expect(wrapper.find('.sw-api').exists()).toBe(false);
    expect(wrapper.find('.nm-select').exists()).toBe(false);
    expect(wrapper.findAll('.sw-item').length).toBeGreaterThan(0);
    wrapper.unmount();
  });
});
