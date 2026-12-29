//! 智能体编辑器 · 模块附带接入的 MCP（`ToolInfo.module`）。
//!
//! 规则：这类工具**没有独立开关**——随归属模块在「模块」区的勾选生效（Core 侧
//! 同理：门控只看 `enabled_modules`）。面板里：
//! - 包（Package）勾选区不再出现 `mcp:<server>` 的独立包；
//! - 工具勾选区不再出现这些工具的逐项复选框；
//! - 保留显示：在包区折叠（默认收起）展示，标题用模块名（"ProDoc 文档群"）。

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
      enabled_tools: [],
      enabled_skills: [],
      memory_limit_tokens: null,
      context_window_tokens: null,
      api_profile: null,
      available_modules: [],
      available_tools: [],
    },
  ] as never;
  state.skills = [];
  state.tools = [
    {
      name: 'read_file',
      description: 'd',
      parameters: null,
      category: 'builtin',
      enabled: true,
      package: 'echo-agent.tools.builtin',
    },
    // 模块附带接入的 MCP 工具：归属 echo-agent.prodoc，包仍是 mcp:prodoc
    {
      name: 'mcp__prodoc__prodoc_check',
      description: 'd',
      parameters: null,
      category: 'module',
      enabled: true,
      package: 'mcp:prodoc',
      module: 'echo-agent.prodoc',
    },
    {
      name: 'mcp__prodoc__prodoc_docs',
      description: 'd',
      parameters: null,
      category: 'module',
      enabled: true,
      package: 'mcp:prodoc',
      module: 'echo-agent.prodoc',
    },
  ] as never;
  state.modules = [
    {
      id: 'echo-agent.tools.builtin',
      name: '内置工具集',
      version: '1',
      kind: 'tool',
      description: '',
      tag: 'inner',
      author: '',
      builtin: true,
      runtime: 'in_process',
      repo_origin: '',
      package: 'echo-agent.tools.builtin',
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
    {
      id: 'echo-agent.prodoc',
      name: 'ProDoc 文档群',
      version: '1',
      kind: 'tool',
      description: '',
      tag: 'inner',
      author: '',
      builtin: true,
      runtime: 'in_process',
      repo_origin: '',
      package: 'echo-agent.prodoc',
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

/** 打开设置 → 智能体 → worker，展开「启用的能力」面板。 */
async function openCapsPanel() {
  const wrapper = mount(SettingsView);
  const nav = wrapper.findAll('.caps-nav-item').find((n) => n.text().includes('智能体'));
  expect(nav).toBeTruthy();
  await nav!.trigger('click');
  const row = wrapper.findAll('.caps-list-item').find((el) => el.text().includes('worker'));
  expect(row).toBeTruthy();
  await row!.trigger('click');
  const triggers = wrapper.findAll('.nm-collapse__trigger');
  await triggers[2].trigger('click');
  return wrapper.findAll('.nm-collapse__panel')[2];
}

describe('SettingsView · 智能体编辑器 · 模块附带 MCP', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    seed();
  });

  it('没有独立开关：不出现 mcp:prodoc 包，也不出现工具的逐项复选框', async () => {
    const caps = await openCapsPanel();
    expect(caps.text()).not.toContain('mcp:prodoc');
    const labels = caps.findAll('.nm-checkbox__label').map((n) => n.text());
    expect(labels).not.toContain('mcp__prodoc__prodoc_check');
    expect(labels).not.toContain('mcp__prodoc__prodoc_docs');
  });

  it('保留显示：包区折叠（默认收起）在模块名下，标注「跟随模块勾选」', async () => {
    const caps = await openCapsPanel();
    const attached = caps.find('details.caps-attached-mcp');
    expect(attached.exists()).toBe(true);
    expect(attached.attributes('open')).toBeUndefined();
    expect(attached.find('summary').text()).toContain('ProDoc 文档群');
    expect(attached.find('summary').text()).toContain('跟随模块勾选');
    // 折叠内容里仍能看到这两个工具
    expect(attached.text()).toContain('mcp__prodoc__prodoc_check');
    expect(attached.text()).toContain('mcp__prodoc__prodoc_docs');
    // 这个折叠块里没有复选框（没有独立开关）
    expect(attached.findAll('.nm-checkbox').length).toBe(0);
  });

  it('模块区的「ProDoc 文档群」检查框仍是唯一开关', async () => {
    const caps = await openCapsPanel();
    const moduleLabels = caps.findAll('.nm-checkbox__label').map((n) => n.text());
    expect(moduleLabels.some((t) => t.includes('ProDoc 文档群'))).toBe(true);
  });
});
