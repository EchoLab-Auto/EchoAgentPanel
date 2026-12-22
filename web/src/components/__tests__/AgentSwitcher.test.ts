//! Agent 卡片**不显示**模型名（2026-12 用户要求删除卡片上的模型名文字）。
//!
//! 模型信息仍在两处：输入区上方状态行徽标（`ChatView` 的 `.chat-status__api`，
//! 走 `effectiveSessionApi` 的会话覆盖口径）与本卡片向上弹出的菜单（每行是
//! 各 persona 自己的 `api_profile`）。

import { afterEach, describe, expect, it } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';

import AgentSwitcher from '../AgentSwitcher.vue';
import { state } from '../../store';
import { setSessionOverrideOptimistic } from '../../session-api';

const SESSION = 'local:workspace:echo-agent/api:local_user';

let wrapper: VueWrapper | null = null;

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  state.teams = [];
  state.sessionApiOverridesByCore = { '': {} };
  state.activeTeamId = null;
  state.activeRegion = null;
});

/** 两个 persona：EchoCode 固定 deepseek，Alice 固定 kimi。 */
function seedState() {
  state.api = {
    provider: 'deepseek',
    model: 'top-level-model',
    active_api: 'openai',
    profiles: [
      { name: 'openai', provider: 'openai-chatgpt', model: 'gpt-6.2-sol' },
      { name: 'deepseek', provider: 'deepseek', model: 'deepseek-flash' },
      { name: 'kimi', provider: 'kimi', model: 'k3.1-pro' },
    ],
  } as never;
  state.teams = [
    { id: 'EchoCode', name: 'EchoCode', enabled: true, sessions: 0, api_profile: 'deepseek' },
    { id: 'Alice', name: 'Alice', enabled: true, sessions: 0, api_profile: 'kimi' },
  ] as never;
}

function mountSwitcher(activeTeamId: string, sessionId?: string) {
  return mount(AgentSwitcher, {
    props: { activeTeamId, ...(sessionId === undefined ? {} : { sessionId }) },
    global: {
      stubs: {
        PanelPopover: { template: '<div><slot /></div>' },
        NeumorphismStatusDot: true,
      },
    },
  });
}

describe('Agent 卡片：不显示模型名', () => {
  it('无会话覆盖时卡片不含模型名', () => {
    seedState();
    wrapper = mountSwitcher('EchoCode', SESSION);
    expect(wrapper.find('.agent-card__model').exists()).toBe(false);
    expect(wrapper.find('.agent-card').text()).not.toContain('deepseek-flash');
  });

  it('有会话覆盖时卡片也不含模型名', () => {
    seedState();
    setSessionOverrideOptimistic(state, SESSION, null, 'openai');
    wrapper = mountSwitcher('EchoCode', SESSION);
    expect(wrapper.find('.agent-card__model').exists()).toBe(false);
    expect(wrapper.find('.agent-card').text()).not.toContain('gpt-6.2-sol');
  });

  it('切到另一个人格同样不显示模型名', () => {
    seedState();
    wrapper = mountSwitcher('Alice', SESSION);
    expect(wrapper.find('.agent-card__model').exists()).toBe(false);
    expect(wrapper.find('.agent-card').text()).not.toContain('k3.1-pro');
  });

  it('卡片渲染真实的 PanelIcon 下拉箭头（不是未注册的空元素）', () => {
    seedState();
    wrapper = mountSwitcher('EchoCode', SESSION);
    const caret = wrapper.find('.agent-card__caret');
    expect(caret.exists()).toBe(true);
    expect(caret.element.tagName.toLowerCase()).toBe('svg');
    expect(caret.attributes('width')).toBe('14');
    expect(caret.attributes('height')).toBe('14');
  });
});

describe('Agent 菜单：各行仍显示各自的 persona 模型', () => {
  it('菜单行不受当前会话覆盖影响', () => {
    seedState();
    setSessionOverrideOptimistic(state, SESSION, null, 'openai');
    wrapper = mountSwitcher('EchoCode', SESSION);
    const models = wrapper.findAll('.agent-menu__model').map((n) => n.text());
    expect(models).toContain('deepseek-flash');
    expect(models).toContain('k3.1-pro');
    expect(models).not.toContain('gpt-6.2-sol');
  });

  it('切到另一个人格时菜单仍列各行自己的模型', () => {
    seedState();
    wrapper = mountSwitcher('Alice', SESSION);
    const models = wrapper.findAll('.agent-menu__model').map((n) => n.text());
    expect(models).toContain('k3.1-pro');
    expect(models).toContain('deepseek-flash');
  });
});
