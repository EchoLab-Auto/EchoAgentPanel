//! 设置视图 · 智能体编辑器「包（Package）」勾选的回归。
//!
//! 白名单为空 = 不限制（全选）。这种状态下点包复选框必须等价于「关掉整个包」
//! （先以全量初始化、再减掉包成员），不能是 `[].filter(...)` 那种空操作——
//! 此前点下去什么都没发生（模型上包仍显示为已勾选）。
//!
//! 另外：只含技能（或只含工具）的包只该动那一维名单，不能顺手把另一维也写成
//! 全量白名单（语义等价，但以后新加的工具/技能就不在名单里了）。

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { mount } from '@vue/test-utils';

const { sendCommand } = vi.hoisted(() => ({ sendCommand: vi.fn() }));
vi.mock('../../connection', () => ({
  sendCommand,
  sendPending: vi.fn(),
  panelFetch: vi.fn(() => Promise.resolve({ ok: false, json: () => Promise.resolve([]) })),
}));
vi.mock('@echolab-auto/ui-frame/composables/useToast', () => ({
  useToast: () => ({ addToast: vi.fn() }),
}));
vi.mock('../../confirm', () => ({ confirmDialog: vi.fn(() => Promise.resolve(true)) }));

import SettingsView from '../SettingsView.vue';
import { state } from '../../store';

function tool(name: string, pkg: string) {
  return {
    name,
    description: 'd',
    parameters: null,
    category: 'builtin',
    enabled: true,
    package: pkg,
  };
}

function skill(name: string, pkg?: string) {
  return {
    name,
    description: '',
    keywords: [],
    always: false,
    enabled: true,
    category: '',
    content: '',
    system: false,
    ...(pkg ? { package: pkg } : {}),
  };
}

function seed() {
  state.upstreams = [];
  state.knownCores = new Set();
  state.activeRegion = '';
  state.teams = [
    {
      id: 'worker',
      name: 'worker',
      description: '',
      enabled: true,
      running: true,
      system_skills: [],
      sessions: 0,
      system_prompt: '',
      disabled_tools: [],
      disabled_skills: [],
      enabled_modules: [],
      // 不限制：两个名单都空
      enabled_tools: [],
      enabled_skills: [],
      memory_limit_tokens: null,
      context_window_tokens: null,
      api_profile: null,
      available_modules: [],
      available_tools: [],
    },
  ] as never;
  state.skills = [skill('coding'), skill('qq-help', 'echo-agent.adapter.qq')] as never;
  state.tools = [
    tool('bash', 'echo-agent.tools.builtin'),
    tool('send_private_msg', 'echo-agent.adapter.qq'),
  ] as never;
  state.modules = [
    {
      id: 'echo-agent.adapter.qq',
      name: 'QQ 实例',
      version: '1',
      kind: 'instance',
      description: '',
      tag: 'inner',
      author: '',
      builtin: true,
      runtime: 'in_process',
      repo_origin: '',
      gating: 'persona',
      config_origin: '',
      state: '',
      restarts: 0,
      generation: 0,
      source_path: '',
      command: '',
      args: [],
      env_keys: [],
      required_services: [],
      provides_services: [],
      optional_services: [],
      pending_services: [],
      subscribed_events: [],
    },
  ] as never;
}

/** 打开设置 → 智能体 → worker 的编辑态。 */
async function openWorkerEditor() {
  const wrapper = mount(SettingsView);
  const nav = wrapper.findAll('.caps-nav-item').find((n) => n.text().includes('智能体'));
  expect(nav).toBeTruthy();
  await nav!.trigger('click');
  const row = wrapper.findAll('.caps-list-item').find((el) => el.text().includes('worker'));
  expect(row, '未找到 worker 的列表行').toBeTruthy();
  await row!.trigger('click');
  return wrapper;
}

/** 展开「启用的能力」并在包区找到指定包的那一组（`.caps-tool-group`）。 */
async function packageGroup(wrapper: ReturnType<typeof mount>, name: string) {
  const triggers = wrapper.findAll('.nm-collapse__trigger');
  await triggers[2].trigger('click');
  const capsPanel = wrapper.findAll('.nm-collapse__panel')[2];
  const groups = capsPanel
    .findAll('.caps-tool-group')
    .filter((g) => g.find('.caps-tool-group__head').exists());
  const group = groups.find((g) => g.text().includes(name));
  expect(group, `未找到包「${name}」的勾选行`).toBeTruthy();
  return group!;
}

function buttonByText(wrapper: ReturnType<typeof mount>, text: string) {
  return wrapper.findAll('button').find((b) => b.text().trim() === text);
}

describe('SettingsView · 智能体编辑器 · 包（Package）勾选', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    seed();
  });

  it('不限制（空名单）时点包复选框 = 关掉整个包，保存的名单是「全量减包成员」', async () => {
    const wrapper = await openWorkerEditor();
    const group = await packageGroup(wrapper, 'QQ 实例');
    const input = group.find('input[type="checkbox"]');
    // 空名单 = 全选 → 复选框此刻是勾上的
    expect((input.element as HTMLInputElement).checked).toBe(true);

    await input.setValue(false);
    // 点完当场生效：名单从「空」变成「全量减 QQ 包成员」
    expect((input.element as HTMLInputElement).checked).toBe(false);

    await buttonByText(wrapper, '保存')!.trigger('click');
    expect(sendCommand).toHaveBeenCalledTimes(1);
    const [cmd] = sendCommand.mock.calls[0];
    const saved = (cmd as { SaveTeam: Record<string, unknown> }).SaveTeam;
    // 工具：只剩非 QQ 包的 bash（技能名单同理只剩 coding）
    expect(saved.enabled_tools).toEqual(['bash']);
    expect(saved.enabled_skills).toEqual(['coding']);
  });

  it('只含技能的包只动技能名单（不把工具名单也写成全量白名单）', async () => {
    // 把 qq 包里唯一的工具拿走：这个包只剩技能
    state.tools = [tool('bash', 'echo-agent.tools.builtin')] as never;
    const wrapper = await openWorkerEditor();
    const group = await packageGroup(wrapper, 'QQ 实例');
    await group.find('input[type="checkbox"]').setValue(false);

    await buttonByText(wrapper, '保存')!.trigger('click');
    const [cmd] = sendCommand.mock.calls[0];
    const saved = (cmd as { SaveTeam: Record<string, unknown> }).SaveTeam;
    expect(saved.enabled_skills).toEqual(['coding']);
    // 工具名单保持「不限制」（空）——没有被顺手写成 ['bash']
    expect(saved.enabled_tools).toEqual([]);
  });
});
