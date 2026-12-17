//! 设置视图 - 智能体编辑器布局契约测试（2026-09 分区折叠改造）。
//! 结构：头部信息卡（NeumorphismCard）+ 四个可折叠分区
//! （基础信息 / 系统提示词 / 启用的能力 / 禁用的能力），
//! 每个分区标题行带摘要；能力分区内含 模块/包/工具/技能 四个子块。

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';

vi.mock('../../confirm', () => ({
  // 确认框服务（与技能工作台测试同款）：默认同意，需要"拒绝"的用例再覆盖。
  confirmDialog: vi.fn(() => Promise.resolve(true)),
}));

import SettingsView from '../SettingsView.vue';
import { confirmDialog } from '../../confirm';
import { state } from '../../store';
import type { ModuleInfo, SkillInfo, TeamInfo } from '../../protocol';

/** TeamInfo 工厂：用例只写差异字段，其余取 Core 的缺省值。 */
function team(partial: Partial<TeamInfo> & { id: string }): TeamInfo {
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

/** SkillInfo 工厂：用例只写差异字段，其余取 Core 的缺省值。 */
function skill(partial: Partial<SkillInfo> & { name: string }): SkillInfo {
  return {
    description: '',
    keywords: [],
    always: false,
    enabled: true,
    category: '',
    content: '',
    system: false,
    ...partial,
  };
}

/** ModuleInfo 工厂：用例只写差异字段，其余取 Core 的缺省值。 */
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

function seed() {
  state.teams = [
    team({
      id: 'EchoCode',
      description: '项目级编程助手',
      sessions: 2,
      enabled_modules: ['echo-agent.tools.builtin'],
      enabled_skills: ['coding'],
    }),
    team({ id: 'base', description: '纯对话', enabled: false }),
  ];
  state.skills = [
    skill({ name: 'coding', description: 'd' }),
    skill({ name: 'calculator', description: 'd' }),
  ];
  state.tools = [
    { name: 'bash', description: 'd', parameters: null, category: 'builtin', enabled: true, package: 'echo-agent.tools.builtin' },
    { name: 'send_private_msg', description: 'd', parameters: null, category: 'builtin', enabled: true, package: 'echo-agent.adapter.qq' },
    { name: 'workspace', description: 'd', parameters: null, category: 'builtin', enabled: true, package: 'echo-agent.workspace' },
  ] as typeof state.tools;
  state.modules = [
    mod({ id: 'echo-agent.tools.builtin', name: '内置工具集' }),
    mod({ id: 'echo-agent.adapter.qq', name: 'QQ 实例', kind: 'instance' }),
    mod({ id: 'echo-agent.workspace', name: '工作区会话' }),
    mod({ id: 'echo-agent.future-interaction', name: '交互示例', kind: 'interaction', gating: 'process' }),
    mod({ id: 'echo-agent.management.panel', name: '管理面', kind: 'management', gating: 'process' }),
  ];
}

async function openTeamEditor() {
  const wrapper = mount(SettingsView);
  const nav = wrapper.findAll('.caps-nav-item').find((n) => n.text().includes('智能体'));
  expect(nav).toBeTruthy();
  await nav!.trigger('click');
  // 列表按 id 排序（去主智能体后无置顶）；显式选中 EchoCode 保持断言稳定。
  const item = wrapper
    .findAll('.caps-list-item')
    .find((el) => el.text().includes('EchoCode'));
  expect(item).toBeTruthy();
  await item!.trigger('click');
  return wrapper;
}

describe('SettingsView 智能体编辑器', () => {
  beforeEach(seed);

  it('头部信息卡：名称 / 标识 / 启用状态（无「主 Agent」标签，去主智能体）', async () => {
    const wrapper = await openTeamEditor();
    const hero = wrapper.find('.team-hero');
    expect(hero.exists()).toBe(true);
    expect(hero.text()).toContain('EchoCode');
    expect(hero.text()).toContain('已启用');
    expect(hero.text()).not.toContain('主 Agent');
    // 头部卡片由 ui-frame NeumorphismCard 渲染
    expect(wrapper.find('.nm-card').exists()).toBe(true);
  });

  it('三个分区折叠：标题带摘要，默认展开基础与提示词（禁用能力分区已移除）', async () => {
    const wrapper = await openTeamEditor();
    const triggers = wrapper.findAll('.nm-collapse__trigger');
    const titles = triggers.map((t) => t.find('.sec-title').text());
    expect(titles).toEqual(['基础信息', '系统提示词', '启用的能力']);
    // 摘要存在
    expect(triggers[0].text()).toContain('启用');
    expect(triggers[1].text()).toContain('继承全局');
    expect(triggers[2].text()).toContain('1 模块');
    // 模块黑名单（禁用能力分区）已移除
    expect(wrapper.text()).not.toContain('黑名单');

    // 默认展开 basic + prompt（面板未折叠）
    const panels = wrapper.findAll('.nm-collapse__panel');
    expect(panels[0].classes()).not.toContain('nm-collapse__panel--collapsed');
    expect(panels[1].classes()).not.toContain('nm-collapse__panel--collapsed');
    expect(panels[2].classes()).toContain('nm-collapse__panel--collapsed');
  });

  it('能力分区：点击展开后包含 模块 / 包 / 工具 / 技能 四个子块', async () => {
    const wrapper = await openTeamEditor();
    const triggers = wrapper.findAll('.nm-collapse__trigger');
    await triggers[2].trigger('click');
    const capsPanel = wrapper.findAll('.nm-collapse__panel')[2];
    const subs = capsPanel.findAll('.sec-sub').map((s) => s.text());
    expect(subs).toContain('模块');
    expect(subs).toContain('包（Package）');
    expect(subs).toContain('工具');
    expect(subs).toContain('技能');
    // 包聚合显示 QQ 包成员（包名 = 模块 manifest 的 name，Panel 不再自带一张表）
    expect(capsPanel.text()).toContain('QQ 实例');
    expect(capsPanel.text()).toContain('send_private_msg');
  });

  it('模块勾选区只显示 Core 判定为 persona 作用域的模块', async () => {
    const wrapper = await openTeamEditor();
    const triggers = wrapper.findAll('.nm-collapse__trigger');
    await triggers[2].trigger('click');
    const capsPanel = wrapper.findAll('.nm-collapse__panel')[2];
    // 工作区会话（kind=tool → persona）：出现在「模块」勾选区。
    // 回归：曾因 kind=tool 且不在 Panel 自己那份清单里而被隐藏。
    expect(capsPanel.text()).toContain('工作区会话（工具）');
    expect(capsPanel.text()).toContain('内置工具集（工具）');
    // 平台实例（kind=instance → persona）：整类能力开关，按 kind 即应可见。
    expect(capsPanel.text()).toContain('QQ 实例（平台实例）');
    // 进程级的「管理面/交互面」：**显示但置灰**。
    // 2026-11 语义：它们对所有人格始终生效，藏起来会让用户以为能力不存在；
    // 显示成不可勾 + 标签注明「进程级」，比给一个勾了不生效的假开关诚实。
    expect(capsPanel.text()).toContain('交互示例（交互 · 进程级）');
    expect(capsPanel.text()).toContain('管理面（管理面 · 进程级）');
    // 提示语存在（解释它们为什么勾不动）
    expect(capsPanel.text()).toContain('对所有人格始终生效');
    // 包维度聚合展示（工作区包 = 其工具集合）
    expect(capsPanel.text()).toContain('工作区会话');
    expect(capsPanel.text()).toContain('workspace');
  });

  it('禁用能力分区已移除（模块黑名单不再可配置）', async () => {
    const wrapper = await openTeamEditor();
    // 不存在第 4 个折叠分区，也没有「禁用的能力」标题
    expect(wrapper.findAll('.nm-collapse__trigger').length).toBe(3);
    expect(wrapper.text()).not.toContain('禁用的能力');
  });

  it('取消编辑回到详情，详情头部有「编辑」按钮', async () => {
    const wrapper = await openTeamEditor();
    // 触发取消：找到粘性页脚中的「放弃更改」
    const cancel = wrapper
      .findAll('.nm-button')
      .find((b) => b.text().includes('放弃更改'));
    expect(cancel).toBeTruthy();
    await cancel!.trigger('click');
    // 详情视图出现且带编辑按钮
    const detail = wrapper.find('.caps-detail');
    expect(detail.text()).toContain('EchoCode');
    const editBtn = wrapper.findAll('.nm-button').find((b) => b.text().trim() === '编辑');
    expect(editBtn).toBeTruthy();
  });

  // ── 脏检查（2026-10 巡检补齐；与技能工作台同口径）──

  it('编辑表单脏状态：改动后底栏显示「有未保存的更改」', async () => {
    const wrapper = await openTeamEditor();
    const footer = wrapper.find('.form-actions--corner');
    expect(footer.text()).toContain('无更改');
    // 修改名称输入（placeholder 定位，避开 disabled 的 ID 输入）
    const nameInput = wrapper.find('.team-editor input[placeholder="写作助理"]');
    expect(nameInput.exists()).toBe(true);
    await nameInput.setValue('EchoCode-改');
    expect(footer.text()).toContain('有未保存的更改');
  });

  it('编辑中点击其他条目先确认（拒绝留在原编辑，同意才切换）', async () => {
    const wrapper = await openTeamEditor();
    const nameInput = wrapper.find('.team-editor input[placeholder="写作助理"]');
    await nameInput.setValue('EchoCode-改');
    const other = wrapper.findAll('.caps-list-item').find((el) => el.text().includes('base'))!;
    // 拒绝放弃 → 留在 EchoCode 编辑（改动保留）
    vi.mocked(confirmDialog).mockResolvedValueOnce(false);
    await other.trigger('click');
    await flushPromises();
    expect(confirmDialog).toHaveBeenCalled();
    expect((nameInput.element as HTMLInputElement).value).toBe('EchoCode-改');
    // 同意放弃 → 切到 base 编辑（表单已重填）
    await other.trigger('click');
    await flushPromises();
    expect((nameInput.element as HTMLInputElement).value).toBe('base');
  });

  it('编辑中切换分类先确认（拒绝留守智能体分类）', async () => {
    const wrapper = await openTeamEditor();
    const nameInput = wrapper.find('.team-editor input[placeholder="写作助理"]');
    await nameInput.setValue('EchoCode-改');
    const skillNav = wrapper.findAll('.caps-nav-item').find((n) => n.text().includes('技能'))!;
    vi.mocked(confirmDialog).mockResolvedValueOnce(false);
    await skillNav.trigger('click');
    await flushPromises();
    expect(confirmDialog).toHaveBeenCalled();
    // 仍在智能体编辑区
    expect(wrapper.find('.team-editor').exists()).toBe(true);
    // 同意 → 切走（编辑区消失）
    await skillNav.trigger('click');
    await flushPromises();
    expect(wrapper.find('.team-editor').exists()).toBe(false);
  });
});
