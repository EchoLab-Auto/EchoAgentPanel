//! Agent 配置弹层 · 模块附带接入的 MCP（`ToolInfo.module`）。
//!
//! 与设置视图的智能体编辑器同一规则：这类工具没有独立开关（随归属模块勾选），
//! 不在「启用工具」的表里出现，而是折叠显示在模块名下（标题用模块名）。

import { describe, it, expect, beforeEach } from 'vitest';
import { mount } from '@vue/test-utils';
import AgentConfigModal from '../AgentConfigModal.vue';
import { state } from '../../store';
import type { ModuleInfo, TeamInfo } from '../../protocol';

function makeTeam(partial: Partial<TeamInfo> & { id: string }): TeamInfo {
  return {
    name: partial.id,
    node_id: null,
    region_name: null,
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
    ...partial,
  };
}

function mod(partial: Partial<ModuleInfo> & { id: string }): ModuleInfo {
  return {
    name: partial.id,
    version: '1',
    kind: 'tool',
    description: '',
    tag: 'inner',
    author: '',
    builtin: true,
    runtime: 'in_process',
    repo_origin: '',
    package: partial.id,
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
    ...partial,
  };
}

const team = makeTeam({ id: 'alix', name: 'Alix' });

function seed() {
  state.skills = [];
  state.tools = [
    {
      name: 'read_file',
      description: '读文件',
      parameters: null,
      category: 'builtin',
      enabled: true,
      package: 'echo-agent.tools.builtin',
    },
    {
      name: 'mcp__prodoc__prodoc_check',
      description: '检查文档群',
      parameters: null,
      category: 'module',
      enabled: true,
      package: 'mcp:prodoc',
      module: 'echo-agent.prodoc',
    },
  ] as typeof state.tools;
  state.modules = [
    mod({ id: 'echo-agent.tools.builtin', name: '内置工具集' }),
    mod({ id: 'echo-agent.prodoc', name: 'ProDoc 文档群' }),
  ];
}

function mountModal() {
  return mount(AgentConfigModal, { props: { team } });
}

describe('AgentConfigModal · 模块附带 MCP', () => {
  beforeEach(seed);

  it('不出独立开关：工具清单里没有它，也没有 mcp:prodoc 的独立分组', () => {
    const wrapper = mountModal();
    const labels = wrapper.findAll('.nm-checkbox__label').map((n) => n.text());
    expect(labels).not.toContain('mcp__prodoc__prodoc_check');
    expect(wrapper.text()).not.toContain('mcp:prodoc');
  });

  it('保留显示：折叠（默认收起）在模块名下、标注跟随模块勾选', () => {
    const wrapper = mountModal();
    const attached = wrapper.find('details.agent-config__attached-mcp');
    expect(attached.exists()).toBe(true);
    expect(attached.attributes('open')).toBeUndefined();
    expect(attached.find('summary').text()).toContain('ProDoc 文档群');
    expect(attached.find('summary').text()).toContain('跟随模块勾选');
    expect(attached.text()).toContain('mcp__prodoc__prodoc_check');
    expect(attached.findAll('.nm-checkbox').length).toBe(0);
  });

  it('模块区仍有 ProDoc 文档群（唯一的开关）', () => {
    const wrapper = mountModal();
    // 模块表按 kind 分组（「工具（N）」），每一行是模块自己的名字 + 勾选框。
    const rowNames = wrapper.findAll('.agent-config__cell-name-text').map((n) => n.text());
    expect(rowNames).toContain('ProDoc 文档群');
  });
});
