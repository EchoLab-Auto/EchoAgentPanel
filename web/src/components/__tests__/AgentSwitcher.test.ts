//! Agent 卡片显示的模型 = **该会话实际路由**的模型（2026-11 回归）。
//!
//! ## 故障形态（用户原话："用 gpt 的时候会自动换到 deepseek"）
//!
//! 卡片此前只读 `team.api_profile`，完全不看会话级覆盖。于是同一个界面对
//! "这条回答用哪个 API" 给出两个答案：
//!
//! - 状态行徽标（`ChatView`，走 `effectiveSessionApi`）：`gpt-6.2-sol`
//! - Agent 卡片（本组件，只读 persona）：`deepseek-flash`
//!
//! 而会话级覆盖是 **per-session** 的：设了 openai 覆盖的对话是 gpt，新开的
//! 对话没有覆盖 → 回落 persona 的 deepseek。两个现象叠起来，用户理解成
//! "切到 gpt 之后又被自动换回 deepseek"。
//!
//! 验收：卡片必须跟随覆盖；但**菜单里其他人格的行**仍显示它们各自的
//! persona 配置（那些 team 没有"当前会话"上下文，拿本会话的覆盖去套是错的）。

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

describe('Agent 卡片：显示会话实际路由的模型', () => {
  it('无会话覆盖 → 显示 persona 的 api_profile 模型', () => {
    seedState();
    wrapper = mountSwitcher('EchoCode', SESSION);
    expect(wrapper.find('.agent-card__model').text()).toBe('deepseek-flash');
  });

  it('有会话覆盖 → 显示覆盖的模型（不再显示 persona 的）', () => {
    seedState();
    setSessionOverrideOptimistic(state, SESSION, null, 'openai');
    wrapper = mountSwitcher('EchoCode', SESSION);
    // 修复前这里会输出 deepseek-flash —— 与状态行徽标矛盾。
    expect(wrapper.find('.agent-card__model').text()).toBe('gpt-6.2-sol');
  });

  it('悬停说明写清模型来自哪一层（"为什么切了 agent 模型没变"的答案）', () => {
    seedState();
    setSessionOverrideOptimistic(state, SESSION, null, 'openai');
    wrapper = mountSwitcher('EchoCode', SESSION);
    const title = wrapper.find('.agent-card__model').attributes('title') ?? '';
    expect(title).toContain('本会话覆盖');
    expect(title).toContain('openai');
  });

  it('切到另一个人格时改判（卡片跟着 activeTeamId 走）', () => {
    seedState();
    wrapper = mountSwitcher('Alice', SESSION);
    expect(wrapper.find('.agent-card__model').text()).toBe('k3.1-pro');
  });

  it('会话覆盖对该人格同样生效（覆盖压过 persona）', () => {
    seedState();
    setSessionOverrideOptimistic(state, SESSION, null, 'deepseek');
    wrapper = mountSwitcher('Alice', SESSION);
    expect(wrapper.find('.agent-card__model').text()).toBe('deepseek-flash');
  });
});

describe('Agent 菜单：其他人格仍显示各自的 persona 配置', () => {
  it('菜单行不受当前会话覆盖影响', () => {
    seedState();
    setSessionOverrideOptimistic(state, SESSION, null, 'openai');
    wrapper = mountSwitcher('EchoCode', SESSION);
    // 卡片是覆盖值，菜单里 EchoCode 那行仍是它自己的 api_profile。
    expect(wrapper.find('.agent-card__model').text()).toBe('gpt-6.2-sol');
    const models = wrapper.findAll('.agent-menu__model').map((n) => n.text());
    expect(models).toContain('deepseek-flash');
    expect(models).toContain('k3.1-pro');
  });
});
