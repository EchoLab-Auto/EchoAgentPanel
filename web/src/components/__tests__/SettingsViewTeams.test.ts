//! 设置视图 · 智能体 × 多 Core 契约（2026-10 多 Core 交互修复）：
//!
//! 背景：`activeRegion` 是单值派生量（= 当前选中的 agent/会话所在区域），
//! 所有不带 targetCore 的 `sendCommand` 都落到它上面。智能体分类此前三处写
//! 操作（SaveTeam / DeleteTeam / ToggleTeam）全都不带 core，于是：
//! - 编辑 B 机器上的 agent → 命令发进 A（A 没有该 id 时凭空新建同名副本）；
//! - 删除 B 的 agent → 删掉 A 上同 id 的那份；
//! - 「至少保留一个」按**合并后**总数判 → 可以把某台机器的最后一个删空，
//!   该机器之后再无入口（区域只能靠选 agent 切换）。
//!
//! 另有两个数据损坏点：
//! - `SaveTeam` 是整对象覆盖，表单不透传 api_profile / token 预算 = 每次保存
//!   都把「配置 Agent」弹层里设好的值清空；
//! - 表单没有「运行区域」选择器 → 新建只能落在当前区域，要先建再迁两步。

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { mount } from '@vue/test-utils';

const { sendCommand } = vi.hoisted(() => ({ sendCommand: vi.fn() }));
vi.mock('../../connection', () => ({
  sendCommand,
  sendPending: vi.fn(),
  panelFetch: vi.fn(() => Promise.resolve({ ok: false, json: () => Promise.resolve([]) })),
}));
const { toastSpy } = vi.hoisted(() => ({ toastSpy: vi.fn() }));
vi.mock('@echolab-auto/ui-frame/composables/useToast', () => ({
  useToast: () => ({ addToast: toastSpy }),
}));
vi.mock('../../confirm', () => ({ confirmDialog: vi.fn(() => Promise.resolve(true)) }));

import SettingsView from '../SettingsView.vue';
import { state } from '../../store';

/**
 * 两台上游 Core（core-a / core-b）。
 *
 * 特意让 `alix` 在**两边都有一份**（多 Core 下同名同 id 是常态——每个 Core
 * 都可以有自己的人格），activeRegion 设为 core-a，这样"命令发去了哪里"在
 * 断言里可区分（正确 = 条目自己的 core；错误 = core-a）。
 */
function seed() {
  state.upstreams = [
    { name: 'core-a', url: 'ws://a:3132', connectivity: 'online', auth: 'ok', token_set: false, last_checked: 1, last_error: null },
    { name: 'core-b', url: 'ws://b:3132', connectivity: 'online', auth: 'ok', token_set: false, last_checked: 1, last_error: null },
  ] as never;
  state.knownCores = new Set(['core-a', 'core-b']);
  state.activeRegion = 'core-a';
  state.teams = [
    {
      id: 'alix',
      name: 'Alix',
      description: 'A 上的助手',
      core: 'core-a',
      enabled: true,
      sessions: 1,
      api_profile: 'kimi',
      memory_limit_tokens: 4096,
      context_window_tokens: 200000,
    },
    { id: 'echo', name: 'Echo', description: 'A 上的第二个', core: 'core-a', enabled: true, sessions: 0 },
    { id: 'alix', name: 'Alix', description: 'B 上的同名助手', core: 'core-b', enabled: true, sessions: 3 },
    { id: 'helper', name: 'Helper', description: 'B 上的第二个', core: 'core-b', enabled: true, sessions: 0 },
  ] as never;
  state.skills = [];
  state.tools = [];
  state.modules = [];
  // 供应商池按来源 Core 分桶（2026-12）：两台的池故意不同，用来钉「选项必须
  // 取**该智能体所在那台**的池」，而不是管理面（activeRegion=core-a）那台。
  state.apiPoolByCore = {
    'core-a': {
      active_api: 'kimi',
      profiles: [
        { name: 'kimi', provider: 'moonshot', model: 'k3' },
        { name: 'deepseek', provider: 'deepseek', model: 'deepseek-v4-flash' },
      ],
    },
    'core-b': {
      active_api: 'deepseek',
      profiles: [{ name: 'deepseek', provider: 'deepseek', model: 'deepseek-flash' }],
    },
  } as never;
}

/**
 * 打开设置 → 智能体，并点开 `(name, core)` 那一行。
 *
 * 列表行只显示 name + 区域徽标（同一 id 跨 core 的两行名字相同），所以两者
 * 都要匹配——这也顺带验证了"区域徽标确实渲染出来了"。
 */
async function openTeam(name: string, core: string) {
  const wrapper = mount(SettingsView);
  const nav = wrapper.findAll('.caps-nav-item').find((n) => n.text().includes('智能体'));
  expect(nav).toBeTruthy();
  await nav!.trigger('click');
  const row = wrapper
    .findAll('.caps-list-item')
    .find((el) => el.text().includes(name) && el.text().includes(core));
  expect(row, `未找到 ${name}@${core} 的列表行`).toBeTruthy();
  await row!.trigger('click');
  return wrapper;
}

/** 按钮按文本定位（NeumorphismButton 渲染成 <button class="nm-button">）。 */
function buttonByText(wrapper: ReturnType<typeof mount>, text: string) {
  return wrapper.findAll('button').find((b) => b.text().trim() === text);
}

describe('SettingsView · 智能体 × 多 Core', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    seed();
  });

  it('列表按 (id, 区域) 排序：同名跨 core 的两条相邻，且各带区域徽标', async () => {
    const wrapper = mount(SettingsView);
    await wrapper.findAll('.caps-nav-item').find((n) => n.text().includes('智能体'))!.trigger('click');
    const rows = wrapper.findAll('.caps-list-item').map((r) => r.text());
    // 两条 Alix 必须相邻（否则看起来只是"同一个名字错行显示了两次"）
    const alixIdx = rows.map((t, i) => (t.includes('Alix') ? i : -1)).filter((i) => i >= 0);
    expect(alixIdx).toHaveLength(2);
    expect(alixIdx[1] - alixIdx[0]).toBe(1);
    // 区域徽标（多区域部署才显示）
    expect(rows[alixIdx[0]]).toContain('core-a');
    expect(rows[alixIdx[1]]).toContain('core-b');
  });

  it('编辑 B 机器上的智能体：SaveTeam 定向到它自己的 core（不是 activeRegion）', async () => {
    const wrapper = await openTeam('Alix', 'core-b');
    await buttonByText(wrapper, '保存')!.trigger('click');

    expect(sendCommand).toHaveBeenCalledTimes(1);
    const [cmd, core] = sendCommand.mock.calls[0];
    expect(core).toBe('core-b');
    expect((cmd as { SaveTeam: Record<string, unknown> }).SaveTeam).toMatchObject({
      id: 'alix',
      name: 'Alix',
      description: 'B 上的同名助手',
      // B 上没有配这两项 → 显式 null（而不是"不发"，否则等于保留旧值）
      api_profile: null,
      memory_limit_tokens: null,
      context_window_tokens: null,
    });
  });

  it('编辑 A 机器上已配 API 的智能体：token 预算正确回显，保存不会清空 API / 预算', async () => {
    const wrapper = await openTeam('Alix', 'core-a');
    expect((wrapper.find('#team-memory-limit').element as HTMLInputElement).value).toBe('4096');
    expect((wrapper.find('#team-context-window').element as HTMLInputElement).value).toBe('200000');

    await buttonByText(wrapper, '保存')!.trigger('click');

    const [cmd, core] = sendCommand.mock.calls[0];
    expect(core).toBe('core-a');
    expect((cmd as { SaveTeam: Record<string, unknown> }).SaveTeam).toMatchObject({
      api_profile: 'kimi',
      memory_limit_tokens: 4096,
      context_window_tokens: 200000,
    });
  });

  it('修改上下文容量与模型窗口：纳入脏检查，保存时发送整数', async () => {
    const wrapper = await openTeam('Alix', 'core-a');
    const footer = wrapper.find('.form-actions--corner');
    expect(footer.text()).toContain('无更改');

    await wrapper.find('#team-memory-limit').setValue('131072');
    await wrapper.find('#team-context-window').setValue('262144');
    expect(footer.text()).toContain('有未保存的更改');
    await buttonByText(wrapper, '保存')!.trigger('click');

    expect(sendCommand).toHaveBeenCalledTimes(1);
    const [cmd, core] = sendCommand.mock.calls[0];
    expect(core).toBe('core-a');
    expect((cmd as { SaveTeam: Record<string, unknown> }).SaveTeam).toMatchObject({
      memory_limit_tokens: 131072,
      context_window_tokens: 262144,
    });
  });

  it('已有人格覆盖：清空会明确报错，不会假装已恢复继承全局', async () => {
    const wrapper = await openTeam('Alix', 'core-a');
    await wrapper.find('#team-memory-limit').setValue('');

    expect(wrapper.find('.team-editor').text()).toContain('上下文容量已设置人格覆盖，暂不支持清空');
    await buttonByText(wrapper, '保存')!.trigger('click');

    expect(sendCommand).not.toHaveBeenCalled();
    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'warning', message: expect.stringContaining('暂不支持清空') }),
    );
    expect(wrapper.find('.team-editor').exists()).toBe(true);
  });

  it('非法 token 配置：显示错误并拒绝保存，不覆盖 Core 中的旧值', async () => {
    const wrapper = await openTeam('Alix', 'core-a');
    await wrapper.find('#team-memory-limit').setValue('199');
    await buttonByText(wrapper, '保存')!.trigger('click');

    expect(sendCommand).not.toHaveBeenCalled();
    expect(wrapper.find('.team-editor').text()).toContain('上下文容量必须是大于等于 200');
    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'warning', message: expect.stringContaining('上下文容量') }),
    );
    expect(wrapper.find('.team-editor').exists()).toBe(true);
  });

  // ── 启停（2026-11 单轨化之后的行为契约）────────────────────────────
  //
  // 启停从"配置表单里的一个开关"挪到"列表行/详情的操作按钮"：它是**运行
  // 控制**，与静态配置的生命周期不同。同时 `TeamInfo` 把配置态（enabled）
  // 与运行态（running）分开上报——否则一次启动失败会被显示成"已停用"，
  // 用户点一下保存就把临时故障固化成持久配置。

  it('启停是操作区的按钮，不在配置表单里', async () => {
    const wrapper = await openTeam('Alix', 'core-a');
    // 详情面板的操作区出现「停用」（该条 enabled=true）
    expect(buttonByText(wrapper, '停用')).toBeTruthy();
    // 配置表单里不该再有启停开关（那是配置弹层的事，且已移除）
    expect(wrapper.text()).not.toContain('启用（禁用即卸载记忆');
  });

  it('点「停用」= ToggleTeam(enabled: false) 定向到该条目的 core', async () => {
    const wrapper = await openTeam('Alix', 'core-b');
    await buttonByText(wrapper, '停用')!.trigger('click');

    expect(sendCommand).toHaveBeenCalledTimes(1);
    expect(sendCommand.mock.calls[0]).toEqual([
      { ToggleTeam: { id: 'alix', enabled: false } },
      'core-b',
    ]);
  });

  it('已停用的条目：按钮变成「启用」，点它发 enabled: true', async () => {
    state.teams = (state.teams as never as Array<Record<string, unknown>>).map((t) =>
      t.id === 'alix' && t.core === 'core-b' ? { ...t, enabled: false, running: false } : t,
    ) as never;
    const wrapper = await openTeam('Alix', 'core-b');
    await buttonByText(wrapper, '启用')!.trigger('click');

    expect(sendCommand.mock.calls[0]).toEqual([
      { ToggleTeam: { id: 'alix', enabled: true } },
      'core-b',
    ]);
  });

  it('列表行区分「已停用」与「未运行」（配置态 vs 运行态）', async () => {
    state.teams = (state.teams as never as Array<Record<string, unknown>>).map((t) => {
      if (t.id === 'alix' && t.core === 'core-a') return { ...t, enabled: false, running: false };
      if (t.id === 'alix' && t.core === 'core-b') return { ...t, enabled: true, running: false };
      return t;
    }) as never;
    const wrapper = mount(SettingsView);
    await wrapper.findAll('.caps-nav-item').find((n) => n.text().includes('智能体'))!.trigger('click');

    const rows = wrapper.findAll('.caps-list-item').map((r) => r.text());
    // enabled=false → 已停用（这是用户的选择）
    expect(rows.some((t) => t.includes('Alix') && t.includes('已停用'))).toBe(true);
    // enabled=true 但 running=false → 未运行（这是故障，需要人看）
    expect(rows.some((t) => t.includes('Alix') && t.includes('未运行'))).toBe(true);
  });

  it('DeleteTeam 定向到该条目的 core（不是 activeRegion）', async () => {
    // activeRegion = core-a，删的是 core-b 上的那一条
    const wrapper = await openTeam('Alix', 'core-b');
    await buttonByText(wrapper, '删除')!.trigger('click');

    expect(sendCommand).toHaveBeenCalledTimes(1);
    expect(sendCommand.mock.calls[0]).toEqual([{ DeleteTeam: { id: 'alix' } }, 'core-b']);
  });

  it('「至少保留一个」按区域判：某区域的最后一个不给删除入口（合并总数仍 > 1）', async () => {
    // 只留一个 agent 在 core-b：合并后共 3 个（> 1），但 core-b 只剩 1 个。
    // 此前按 `state.teams.length` 判 → 这里会渲染出「删除」，一点就把 core-b
    // 删空（区域只能靠选中 agent 切换，删空后该机器从 UI 失联）。
    state.teams = state.teams.filter((t) => !((t.core ?? null) === 'core-b' && t.id === 'alix'));
    expect(state.teams.length).toBe(3);
    expect(state.teams.filter((t) => (t.core ?? null) === 'core-b')).toHaveLength(1);

    const wrapper = await openTeam('Helper', 'core-b');
    expect(buttonByText(wrapper, '删除')).toBeUndefined();
    // 详情页同样不给入口（走「放弃更改」进入详情）
    await buttonByText(wrapper, '放弃更改')!.trigger('click');
    expect(wrapper.text()).toContain('运行区域');
    expect(buttonByText(wrapper, '删除')).toBeUndefined();
  });

  it('对照：区域内还有别人时，删除入口正常出现', async () => {
    // core-a 上有 Alix + Echo 两个 → 删除 core-a 的 Alix 是允许的
    const wrapper = await openTeam('Alix', 'core-a');
    expect(buttonByText(wrapper, '删除')).toBeTruthy();
  });

  it('新建智能体：运行区域选择器默认当前区域，改选后可跨机器创建', async () => {
    const wrapper = mount(SettingsView);
    await wrapper.findAll('.caps-nav-item').find((n) => n.text().includes('智能体'))!.trigger('click');
    await buttonByText(wrapper, '新建智能体')!.trigger('click');

    // 表单里出现「运行区域」（多区域部署）
    expect(wrapper.find('.team-editor').text()).toContain('运行区域');

    // 填 ID / 名称
    const inputs = wrapper.findAll('.team-editor input');
    await inputs[0].setValue('newbie');
    await inputs[1].setValue('新人');

    // 改区域为 core-b（NeumorphismSelect 的 update:model-value）
    const select = wrapper.findComponent({ name: 'NeumorphismSelect' });
    expect(select.exists()).toBe(true);
    select.vm.$emit('update:model-value', 'core-b');
    await wrapper.vm.$nextTick();

    await buttonByText(wrapper, '保存')!.trigger('click');
    expect(sendCommand).toHaveBeenCalledTimes(1);
    const [cmd, core] = sendCommand.mock.calls[0];
    expect(core).toBe('core-b');
    expect((cmd as { SaveTeam: Record<string, unknown> }).SaveTeam).toMatchObject({
      id: 'newbie',
      name: '新人',
    });
  });

/** 「默认 LLM 提供商」那个下拉（按 id 定位：本页有两个 NeumorphismSelect）。 */
function apiProfileSelect(wrapper: ReturnType<typeof mount>) {
  const found = wrapper
    .findAllComponents({ name: 'NeumorphismSelect' })
    .find((c) => c.props('id') === 'team-api-profile');
  expect(found, '默认 LLM 提供商下拉不存在').toBeTruthy();
  return found!;
}

describe('SettingsView · 智能体：默认 LLM 提供商', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    seed();
  });

  it('选项取该智能体所在 Core 的池，首项是「跟随全局激活」', async () => {
    const wrapper = await openTeam('Alix', 'core-a');
    const options = apiProfileSelect(wrapper).props('options') as Array<{
      label: string;
      value: string;
    }>;
    // 空串 = 跟随全局（保存成 api_profile: null），后面是该 core 的池
    expect(options.map((o) => o.value)).toEqual(['', 'kimi', 'deepseek']);
    expect(options[0]!.label).toContain('跟随全局');
    expect(options[0]!.label).toContain('kimi'); // 该 core 的激活项
    // 选项标签带 provider / model，选之前就知道会用到什么
    expect(options[1]!.label).toBe('kimi · moonshot / k3');
  });

  it('选项跟着「运行区域」走：切到 core-b 后只剩它那台的 profile', async () => {
    // 多上游下"选哪台机器"与"用哪个 profile"是联动的：core-b 上不存在 kimi，
    // 把 core-a 的池铺出来会让用户选到一个在那台机器上不存在的名字。
    const wrapper = await openTeam('Alix', 'core-a');
    const regionSelect = wrapper
      .findAllComponents({ name: 'NeumorphismSelect' })
      .find((c) => c.props('id') !== 'team-api-profile')!;
    regionSelect.vm.$emit('update:model-value', 'core-b');
    await wrapper.vm.$nextTick();

    const options = apiProfileSelect(wrapper).props('options') as Array<{ value: string }>;
    expect(options.map((o) => o.value)).toEqual(['', 'deepseek']);
  });

  it('保存把选中的 profile 带进 SaveTeam', async () => {
    const wrapper = await openTeam('Alix', 'core-a');
    // 回显：A 上的 Alix 本来就配了 kimi
    expect(apiProfileSelect(wrapper).props('modelValue')).toBe('kimi');

    await apiProfileSelect(wrapper).vm.$emit('update:model-value', 'deepseek');
    await wrapper.vm.$nextTick();
    await buttonByText(wrapper, '保存')!.trigger('click');

    const [cmd, core] = sendCommand.mock.calls[0];
    expect(core).toBe('core-a');
    expect((cmd as { SaveTeam: Record<string, unknown> }).SaveTeam).toMatchObject({
      api_profile: 'deepseek',
    });
  });

  it('选「跟随全局激活」→ api_profile 存成 null（不是空串）', async () => {
    // 空串在 Core 侧会被当成一个叫 "" 的 profile 名，apply_named_profile 找不到
    // 就报错回落——必须是 null，那才是"跟随"的编码。
    const wrapper = await openTeam('Alix', 'core-a');
    await apiProfileSelect(wrapper).vm.$emit('update:model-value', '');
    await wrapper.vm.$nextTick();
    await buttonByText(wrapper, '保存')!.trigger('click');

    const [cmd] = sendCommand.mock.calls[0];
    expect((cmd as { SaveTeam: Record<string, unknown> }).SaveTeam).toMatchObject({
      api_profile: null,
    });
  });

  it('引用悬空（池里没有该名字）时给出回落说明，且不阻止保存', async () => {
    // Core 的 apply_persona_api 对悬空引用是"报 Error + 回落全局默认"，
    // 不是拒绝保存。界面要说清后果，而不是把按钮变灰（用户可能先删了
    // profile 再来改 agent，卡住他就只能改文件）。
    state.teams = [
      {
        id: 'ghosty',
        name: 'Ghosty',
        description: '',
        core: 'core-a',
        enabled: true,
        sessions: 0,
        api_profile: 'ghost',
      },
    ] as never;
    const wrapper = await openTeam('Ghosty', 'core-a');
    expect(wrapper.find('.team-editor').text()).toContain('供应商池里没有「ghost」');
    expect(buttonByText(wrapper, '保存')).toBeTruthy();
  });
});

  it('运行区域下拉的选项 = 配置名 + 区域副注（与设置页/路由键同一口径）', async () => {
    // 2026-10 用户报告：同一台 Core 在设置页写 `core`、会话徽标显示 `core`、
    // 连接状态却显示 `evence-4090-24` —— 三个名字对不上。统一走
    // `state.ts::coreDisplay()` 后，下拉这种有空间的地方给**双名**
    // （`配置名 · 区域 区域名`），一眼能同时认出"键"与"那台机器"。
    state.regions = {
      'core-a': { id: 'node-a', name: 'evence-4090-24' },
      'core-b': { id: 'node-b', name: 'ubuntu24' },
    };
    const wrapper = mount(SettingsView);
    await wrapper.findAll('.caps-nav-item').find((n) => n.text().includes('智能体'))!.trigger('click');
    await buttonByText(wrapper, '新建智能体')!.trigger('click');

    const select = wrapper.findComponent({ name: 'NeumorphismSelect' });
    const options = (select.props('options') ?? []) as Array<{ label: string; value: string }>;
    const labels = options.map((o) => o.label);
    // 主名 = 配置名，副注 = 区域名
    expect(labels).toContain('core-a · 区域 evence-4090-24');
    expect(labels).toContain('core-b · 区域 ubuntu24');
    // value 仍是路由键（下发的 core 参数不能变成显示名）
    expect(options.map((o) => o.value)).toEqual(['core-a', 'core-b']);
  });

  it('编辑时改运行区域 = 迁移：目标区域 SaveTeam（带表单内容）+ 源区域 DeleteTeam', async () => {
    const wrapper = await openTeam('Alix', 'core-b');
    const select = wrapper.findComponent({ name: 'NeumorphismSelect' });
    select.vm.$emit('update:model-value', 'core-a');
    await wrapper.vm.$nextTick();
    await buttonByText(wrapper, '保存')!.trigger('click');

    expect(sendCommand).toHaveBeenCalledTimes(2);
    const [save, saveCore] = sendCommand.mock.calls[0];
    const [del, delCore] = sendCommand.mock.calls[1];
    expect(saveCore).toBe('core-a');
    expect((save as { SaveTeam: Record<string, unknown> }).SaveTeam).toMatchObject({
      id: 'alix',
      description: 'B 上的同名助手',
    });
    expect(delCore).toBe('core-b');
    expect(del).toEqual({ DeleteTeam: { id: 'alix' } });
  });
});
