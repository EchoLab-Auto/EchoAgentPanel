//! 设置视图 - 工具 / 模块工作台契约（2026-09-23 重排版）。
//!
//! 锁定的交互契约：
//! - 工具：默认**按节点**分组（本机 / 各联邦 peer；2026-12）、可切按包 / 按分类 /
//!   平铺；双行行卡 + hover 快速启停、搜索/状态 chips；多 Core 下按选定节点取
//!   列表（toolCatalog）；详情分区（能力说明 / 被谁使用 / 所属包 / 参数表）；
//! - 模块：默认按来源分组（内部 / 外部），可切到门控语义 / kind / 平铺；
//!   多 Core 下按选定节点取列表（moduleCatalog），包规模徽标、
//!   受保护模块不给开关、详情四分区（带来什么 / 被谁使用 / 卸载·重启影响 / 技术信息）；
//! - 交叉跳转：模块成员 chip → 工具/技能分类并选中；工具「所属包」→ 模块分类。

import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { disableAutoUnmount, enableAutoUnmount, mount } from '@vue/test-utils';

vi.mock('../../connection', () => {
  const sendCommand = vi.fn();
  return {
    sendCommand,
    // sendPending = 登记加载跟踪 + 发命令（生产语义）：测试等价转发，
    // 调用记录并入 sendCommand 的 mock，请求类断言无需两处查。
    sendPending: vi.fn((command: unknown) => sendCommand(command as never)),
  };
});

import SettingsView from '../SettingsView.vue';
import { state } from '../../store';
import { sendCommand, sendPending } from '../../connection';
import type { ModuleInfo, SkillInfo } from '../../protocol';

// 每个用例都会替换共享清单，及时卸载，避免旧视图继续响应后续用例的运行态变化。
enableAutoUnmount(afterEach);
afterAll(disableAutoUnmount);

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
    // 缺省空串 = 「按旧 Core 兼容」：moduleOrigin 会回落 builtin 判据。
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

function seed() {
  state.connected = true;
  state.activeRegion = null;
  state.modulesByCore = {};
  state.upstreams = [];
  state.tools = [
    {
      name: 'bash',
      description: 'Run a shell command',
      parameters: {
        type: 'object',
        properties: { command: { type: 'string', description: '命令' } },
        required: ['command'],
      },
      category: 'builtin',
      enabled: true,
      package: 'echo-agent.tools.builtin',
    },
    {
      name: 'send_group_msg',
      description: 'Send a text message to a QQ group',
      parameters: {
        type: 'object',
        properties: {
          group_id: { type: 'integer', description: 'QQ group ID' },
          content: { type: 'string', description: 'Message content' },
        },
        required: ['group_id', 'content'],
      },
      category: 'builtin',
      enabled: false,
      package: 'echo-agent.adapter.qq',
    },
    {
      name: 'standalone_tool',
      description: '独立工具',
      parameters: null,
      category: '',
      enabled: true,
    },
  ] as typeof state.tools;
  state.skills = [
    skill({ name: 'qq-transport', description: 'd', package: 'echo-agent.adapter.qq' }),
  ];
  state.modules = [
    mod({ id: 'echo-agent.tools.builtin', name: '内置工具集', description: '内置工具' }),
    mod({ id: 'echo-agent.adapter.qq', name: 'QQ 实例', kind: 'instance', description: 'QQ 平台' }),
    mod({
      id: 'echo-agent.management.panel',
      name: '管理面',
      kind: 'management',
      description: 'Panel 通道',
      gating: 'process',
    }),
    mod({
      id: 'echo-agent.loop.single',
      name: '单会话循环',
      kind: 'loop',
      description: '单会话',
      gating: 'process',
    }),
    mod({
      id: 'echo-agent.provider.llm',
      name: 'LLM Provider',
      kind: 'provider',
      description: 'provider',
      gating: 'process',
    }),
  ];
  state.teams = [
    { id: 'alix', name: 'Alix', enabled: true, sessions: 0, enabled_modules: ['echo-agent.adapter.qq'] },
  ] as typeof state.teams;
}

async function openCategory(label: string) {
  // 旧 Core 也会由 reducer 创建空串归档；不能用兼容视图代替收到清单。
  if (!Object.keys(state.modulesByCore).length) state.modulesByCore = { '': state.modules };
  const wrapper = mount(SettingsView);
  const nav = wrapper.findAll('.caps-nav-item').find((n) => n.text().includes(label));
  expect(nav).toBeTruthy();
  await nav!.trigger('click');
  return wrapper;
}

function rowNames(wrapper: ReturnType<typeof mount>): string[] {
  return wrapper.findAll('.caps-skill-item').map((r) => r.find('.caps-list-item__name').text());
}

describe('SettingsView 工具工作台', () => {
  beforeEach(() => {
    seed();
    vi.mocked(sendCommand).mockClear();
  });

  it('默认按节点分组：无联邦时只有「本机工具」一组 + 副标题统计 + 状态 chips', async () => {
    const wrapper = await openCategory('工具');
    const groups = wrapper.findAll('.caps-list-group__name').map((g) => g.text());
    // 2026-12 改：默认维度从「按包」改成「按节点」——这一页要回答"能力从哪来"，
    // 联邦代理工具与本机工具混在一屏时按包分只能看出包名，看不出跨机来源。
    expect(groups).toEqual(['本机工具']);
    const subtitle = wrapper.find('.caps-toolbar-title .muted').text();
    expect(subtitle).toContain('共 3 项');
    // 2 个包（内置工具集 + QQ 实例包），独立工具无包归属不计入
    expect(subtitle).toContain('2 个包');
    // 无联邦工具 → 不出现「N 个联邦节点」（单机部署多这行是噪音）
    expect(subtitle).not.toContain('联邦节点');
    expect(subtitle).toContain('1 已禁用');
    const chips = wrapper.findAll('.caps-chip').map((c) => c.text());
    expect(chips.length).toBe(3);
    expect(chips[0]).toContain('全部');
    expect(chips[2]).toContain('1');
  });

  it('切到按包分组：包显示名取模块 manifest 的 name，独立工具排最后', async () => {
    const wrapper = await openCategory('工具');
    // 分组维度分段控件：从「按节点」切到「按包」（第二项）。
    const segmented = wrapper.findAll('.nm-segmented, [aria-label="分组维度"]')[0];
    expect(segmented).toBeTruthy();
    const buttons = segmented!.findAll('button');
    expect(buttons.map((b) => b.text())).toEqual(['按节点', '按包', '按分类', '平铺']);
    await buttons[1].trigger('click');
    const groups = wrapper.findAll('.caps-list-group__name').map((g) => g.text());
    expect(groups).toEqual(['QQ 实例', '内置工具集', '独立工具']);
  });

  it('联邦工具按节点分组：本机一组，每个 peer 一组（离线也在，附链路提示）', async () => {
    state.tools = [
      {
        name: 'bash',
        description: '本机 shell',
        parameters: null,
        category: 'builtin',
        enabled: true,
        package: 'echo-agent.tools.builtin',
      },
      {
        name: 'gpu-01__bash',
        description: '远程 shell',
        parameters: null,
        category: 'federation',
        enabled: true,
        package: 'echo-agent.federation.gpu-01',
      },
      {
        name: 'gpu-01__read_file',
        description: '远程读文件',
        parameters: null,
        category: 'federation',
        enabled: true,
        package: 'echo-agent.federation.gpu-01',
      },
      {
        name: 'lab-02__bash',
        description: '远程 shell 2',
        parameters: null,
        category: 'federation',
        enabled: false,
        package: 'echo-agent.federation.lab-02',
      },
    ] as typeof state.tools;
    // 链路状态：gpu-01 在线，lab-02 离线。
    state.federation = {
      enabled: true,
      node_id: 'self',
      listen: '0.0.0.0:3140',
      panel_ready: true,
      panel_access: 'readonly',
      peers: [
        { name: 'gpu-01', url: 'ws://gpu', token_set: true, allow_tools: [], require_confirm: [], allow_queries: [], allow_subagent: false, link: 'Online', consecutive_failures: 0, active_turns: 0 },
        { name: 'lab-02', url: 'ws://lab', token_set: true, allow_tools: [], require_confirm: [], allow_queries: [], allow_subagent: false, link: 'Offline', consecutive_failures: 3, last_error: 'connect timeout', active_turns: 0 },
      ],
    } as typeof state.federation;

    const wrapper = await openCategory('工具');
    const titles = wrapper.findAll('.caps-list-group__name').map((g) => g.text());
    // 本机组在前，联邦按 peer 分；组名用 peer 配置名（友好名在此环境无映射）
    expect(titles).toEqual(['本机工具', '节点 gpu-01', '节点 lab-02']);
    // 离线节点的工具照旧列出（Core 不摘除），但组头必须说清"调用会失败"
    const hints = wrapper.findAll('.caps-list-group__hint').map((h) => h.text());
    expect(hints.some((h) => h.includes('在线'))).toBe(true);
    expect(hints.some((h) => h.includes('离线') && h.includes('connect timeout'))).toBe(true);
    // 副标题报出联邦节点数（去重）
    const subtitle = wrapper.find('.caps-toolbar-title .muted').text();
    expect(subtitle).toContain('2 个联邦节点');

    // 切到按包：联邦包名不再原样回显长 id，而是「节点 <peer>（联邦）」
    const segmented = wrapper.findAll('[aria-label="分组维度"]')[0]!;
    await segmented.findAll('button')[1].trigger('click');
    const pkgGroups = wrapper.findAll('.caps-list-group__name').map((g) => g.text());
    expect(pkgGroups).toContain('节点 gpu-01（联邦）');
    expect(pkgGroups).toContain('节点 lab-02（联邦）');
    expect(pkgGroups.some((g) => g.includes('echo-agent.federation.'))).toBe(false);

    // 切到按分类：federation 收成中文「联邦工具」
    await segmented.findAll('button')[2].trigger('click');
    const catGroups = wrapper.findAll('.caps-list-group__name').map((g) => g.text());
    expect(catGroups).toContain('联邦工具');
    expect(catGroups).not.toContain('federation');

    state.federation = null;
  });

  it('搜索 + 状态筛选 + 行内快速启停（ToggleTool，不改变选中）', async () => {
    const wrapper = await openCategory('工具');
    await wrapper.find('.caps-filters__search input').setValue('group');
    expect(rowNames(wrapper)).toEqual(['send_group_msg']);
    await wrapper.find('.caps-filters__search input').setValue('');
    const chip = (label: string) => wrapper.findAll('.caps-chip').find((c) => c.text().includes(label))!;
    await chip('已禁用').trigger('click');
    expect(rowNames(wrapper)).toEqual(['send_group_msg']);
    await chip('全部').trigger('click');
    // hover 快速开关 → ToggleTool
    const row = wrapper.findAll('.caps-skill-item').find((r) => r.text().includes('bash'))!;
    expect(row.find('.caps-skill-item__desc').text()).toContain('Run a shell command');
    const input = row.find('.caps-skill-item__quick input');
    expect(input.exists()).toBe(true);
    await input.setValue(false);
    expect(vi.mocked(sendCommand).mock.calls.map((c) => c[0])).toContainEqual({
      ToggleTool: { name: 'bash', enabled: false },
    });
    expect(wrapper.find('.caps-detail').exists()).toBe(false);
  });

  it('工具详情：分区 + 参数表（必填标记）+ 所属包跳转入口', async () => {
    const wrapper = await openCategory('工具');
    const row = wrapper.findAll('.caps-skill-item').find((r) => r.text().includes('send_group_msg'))!;
    await row.trigger('click');
    const titles = wrapper.findAll('.detail-section__title').map((t) => t.text());
    expect(titles.some((t) => t.includes('能力说明'))).toBe(true);
    expect(titles.some((t) => t.includes('被谁使用'))).toBe(true);
    expect(titles.some((t) => t.includes('所属包'))).toBe(true);
    expect(titles.some((t) => t.includes('参数 Schema'))).toBe(true);
    // 参数表：group_id / content 均必填
    expect(wrapper.find('.nm-table').exists()).toBe(true);
    const text = wrapper.find('.detail-section--grow').text();
    expect(text).toContain('group_id');
    expect(text).toContain('必填');
    // 所属包 + 跳转按钮
    expect(wrapper.find('.skill-source').text()).toContain('echo-agent.adapter.qq');
    expect(wrapper.find('.skill-source__actions').exists()).toBe(true);
  });

  it('工具详情：包被禁用时显示警示横幅', async () => {
    // QQ 包模块改为禁用
    (state.modules as typeof state.modules)[1].state = 'failed';
    const wrapper = await openCategory('工具');
    const row = wrapper.findAll('.caps-skill-item').find((r) => r.text().includes('send_group_msg'))!;
    await row.trigger('click');
    expect(wrapper.find('.skill-banner--warn').text()).toContain('QQ 实例');
    // 列表行标记「包已禁用」
    expect(wrapper.findAll('.caps-mark--warn').length).toBeGreaterThan(0);
  });
});

describe('SettingsView 模块工作台', () => {
  beforeEach(() => {
    seed();
    vi.mocked(sendCommand).mockClear();
  });

  it('默认按仓库归属分组（内部 / 外部）+ 副标题统计跟随分组维度', async () => {
    const wrapper = await openCategory('模块');
    const groups = wrapper.findAll('.caps-list-group__name').map((g) => g.text());
    // seed 里 5 个模块都带 tag='inner' 且无 repo_origin → 回落 tag → 内部组
    expect(groups).toEqual(['内部模块']);
    const subtitle = wrapper.find('.caps-toolbar-title .muted').text();
    expect(subtitle).toContain('共 5 项');
    expect(subtitle).toContain('5 内部模块');
    // 分组头附提示：讲清「内部」的边界（本仓代码：编译进 Core + 本仓 stdio）
    const hints = wrapper.findAll('.caps-list-group__hint').map((h) => h.text());
    expect(hints).toHaveLength(1);
    expect(hints[0]).toContain('本仓代码');
    expect(hints[0]).toContain('echo-agent.mcp');
  });

  it('分组按仓库归属：本仓 stdio 模块（repo_origin=self，tag=outside）进「内部模块」组', async () => {
    // 2026-12 用户报障：MCP 客户端代码在本仓（source/modules/agent-module-mcp），
    // 但走 stdio 条目（tag=outside）曾被分到「外部模块」组。
    state.modules = [
      ...state.modules,
      mod({
        id: 'echo-agent.mcp',
        name: 'MCP 客户端',
        tag: 'outside',
        repo_origin: 'self',
        builtin: false,
        runtime: 'subprocess',
        gating: 'process',
      }),
    ];
    const wrapper = await openCategory('模块');
    const groups = wrapper.findAll('.caps-list-group__name').map((g) => g.text());
    expect(groups).toEqual(['内部模块']);
    const mcpRow = wrapper.findAll('.caps-skill-item').find((r) => r.text().includes('MCP 客户端'))!;
    expect(mcpRow.text()).not.toContain('外部来源');
    expect(wrapper.find('.caps-toolbar-title .muted').text()).toContain('6 内部模块');
  });

  it('分组按仓库归属：独立仓模块（repo_origin=external，tag=inner）进「外部模块」组', async () => {
    state.modules = [
      ...state.modules,
      mod({
        id: 'echo-agent.workspace',
        name: '工作区会话',
        tag: 'inner',
        repo_origin: 'external',
        builtin: true,
      }),
    ];
    const wrapper = await openCategory('模块');
    const groups = wrapper.findAll('.caps-list-group__name').map((g) => g.text());
    expect(groups).toEqual(['内部模块', '外部模块']);
    const row = wrapper.findAll('.caps-skill-item').find((r) => r.text().includes('工作区会话'))!;
    expect(row.text()).toContain('外部来源');
    expect(wrapper.find('.caps-toolbar-title .muted').text()).toContain('1 外部模块');
  });
  it('行首显示短 id：剥掉 echo-agent. 前缀，name 紧随其后', async () => {
    const wrapper = await openCategory('模块');
    const rows = wrapper.findAll('.caps-list-item__id');
    expect(rows.length).toBeGreaterThan(0);

    // 前缀剥掉：列表宽 250px，全 id 会把 name 挤成省略号；而后半段才是
    // 区分度所在（`tools.builtin` / `management.panel` / `loop.single`）。
    const texts = rows.map((r) => r.text());
    expect(texts).toContain('tools.builtin');
    expect(texts).toContain('management.panel');
    expect(texts.some((t) => t.startsWith('echo-agent.'))).toBe(false);

    // 完整 id 进 title：想确认全名时 hover 得到，不必点进详情页。
    expect(rows[0].attributes('title')).toMatch(/^echo-agent\./);
  });

  it('非本仓命名的模块 id 原样显示（不按 echo-agent. 截断）', async () => {
    // 外部模块的 id 是装它的人定的——我们无权按自己的命名习惯截断。
    state.modules = [
      ...state.modules,
      mod({
        id: 'vendor.custom.module',
        name: '第三方',
        builtin: false,
      }),
    ];
    const wrapper = await openCategory('模块');
    const texts = wrapper.findAll('.caps-list-item__id').map((r) => r.text());
    expect(texts).toContain('vendor.custom.module');
  });

  it('tag=outside 归到「外部模块」——分组只看 tag', async () => {
    state.modules = [
      ...state.modules,
      mod({
        id: 'example.external',
        name: '外部模块',
        description: '运行期挂载',
        tag: 'outside',
        builtin: false,
        gating: 'process',
      }),
    ];
    const wrapper = await openCategory('模块');
    const groups = wrapper.findAll('.caps-list-group__name').map((g) => g.text());
    expect(groups).toEqual(['内部模块', '外部模块']);
    const subtitle = wrapper.find('.caps-toolbar-title .muted').text();
    expect(subtitle).toContain('6 项');
    expect(subtitle).toContain('1 外部模块');
    expect(subtitle).toContain('5 内部模块');
  });

  it('tag 与 builtin / runtime 正交：builtin=false 但 tag=inner 仍归内部组', async () => {
    // 数据模块（从模块目录发现的 module.toml）可能是进程内实现：
    // 它不是"随二进制发布"，但也不是"运行期装入的独立进程"。
    // 分组语义由 Core 的 tag 定义，两者不必一致。
    state.modules = [
      ...state.modules,
      mod({
        id: 'example.data',
        name: '数据模块',
        description: '目录发现',
        tag: 'inner',
        builtin: false,
        runtime: 'in_process',
        gating: 'process',
      }),
    ];
    const wrapper = await openCategory('模块');
    const groups = wrapper.findAll('.caps-list-group__name').map((g) => g.text());
    expect(groups).toEqual(['内部模块']);
    // 但详情页的来源字段仍如实显示"外部来源"
    expect(wrapper.find('.caps-toolbar-title .muted').text()).toContain('6 内部模块');
  });

  it('旧 Core 缺 tag 字段：单独归「未标注」组（不猜）', async () => {
    state.modules = state.modules.map((p) => {
      const { tag: _drop, ...rest } = p;
      return rest as typeof p;
    });
    const wrapper = await openCategory('模块');
    const groups = wrapper.findAll('.caps-list-group__name').map((g) => g.text());
    expect(groups).toEqual(['未标注']);
    const hint = wrapper.find('.caps-list-group__hint').text();
    expect(hint).toContain('旧版 Core');
  });

  /**
   * 分组与"实现在哪跑"**正交**（2026-11 改）：分组只读 Core 下发的 `tag`。
   *
   * 2026-10-18 曾有一轮报障：QQ 实例描述写着「独立进程」却被归到「内部模块」，
   * 当时的修法是让 Panel 按 `runtime` 自己推。那样有两个毛病：一是同一件事
   * 在 Core 和 Panel 各定义一次（必然漂移），二是 `builtin` / `runtime` 两个
   * 维度撞车时（编译进来的门控壳 + 独立进程实现）无论按哪个推都会有模块被
   * 归错。现在 Core 算 `tag` 下发，Panel 只读。
   */
  it('分组只看 tag：runtime=subprocess 但 tag=inner 仍留在内部组（两个维度正交）', async () => {
    // 平台实例：门控壳编译在 Core 里，实现在独立进程。真实 Core 会给它
    // tag=outside；这里故意留 inner，验证 Panel**不**再自己按 runtime 纠正。
    state.modules = state.modules.map((p) =>
      p.id === 'echo-agent.adapter.qq' ? { ...p, runtime: 'subprocess' } : p,
    );
    const wrapper = await openCategory('模块');

    const groups = wrapper.findAll('.caps-list-group__name').map((g) => g.text());
    // tag 是 inner 就归内部组，runtime 不参与分组
    expect(groups).toEqual(['内部模块']);

    // 但「独立进程」徽标照旧——它读的是 runtime，与分组无关。
    const qqRow = wrapper.findAll('.caps-skill-item').find((r) => r.text().includes('QQ 实例'))!;
    expect(qqRow.text()).toContain('独立进程');
    const innerRow = wrapper.findAll('.caps-skill-item').find((r) => r.text().includes('单会话循环'))!;
    expect(innerRow.text()).not.toContain('独立进程');
  });

  it('tag=outside + runtime=in_process：归外部组（tag 说了算）', async () => {
    state.modules = state.modules.map((p) =>
      p.id === 'echo-agent.adapter.qq'
        ? { ...p, tag: 'outside', runtime: 'in_process' }
        : p,
    );
    const wrapper = await openCategory('模块');
    const groups = wrapper.findAll('.caps-list-group__name').map((g) => g.text());
    expect(groups).toEqual(['内部模块', '外部模块']);
    expect(wrapper.find('.caps-toolbar-title .muted').text()).toContain('1 外部模块');
  });

  it('旧 Core 缺 runtime 字段：一律按进程内渲染（零变化）', async () => {
    state.modules = state.modules.map((p) => ({ ...p, runtime: '' }));
    const wrapper = await openCategory('模块');
    const subtitle = wrapper.find('.caps-toolbar-title .muted').text();
    expect(subtitle).not.toContain('独立进程');
    expect(wrapper.text()).not.toContain('独立进程');
  });

  /**
   * Git 安装：克隆是分钟级操作。旧实现点「安装」立刻关闭弹层，接着是
   * **最长两分钟的零反馈**（2026-10-18 实查：HTTPS 不可达时正是如此，
   * 用户以为按钮没生效）。现在弹层保持打开并显示已等待秒数。
   */
  it('Git 安装：发命令后弹层保持打开并显示进度，技能列表刷新后才关闭', async () => {
    // 弹层走 <teleport to="body">：内容在 wrapper 之外，用原生 DOM 断言。
    const wrapper = await openCategory('技能');
    const gitBtn = wrapper
      .findAll('.caps-toolbar-actions button')
      .find((b) => b.text().includes('Git 安装'))!;
    expect(gitBtn).toBeTruthy();
    await gitBtn.trigger('click');
    await wrapper.vm.$nextTick();

    const urlInput = document.body.querySelector<HTMLInputElement>('.git-modal input')!;
    expect(urlInput).toBeTruthy();
    urlInput.value = 'git@github.com:EchoLab-Auto/skill-echo-prodoc.git';
    urlInput.dispatchEvent(new Event('input'));
    await wrapper.vm.$nextTick();

    const installBtn = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('.git-modal__actions button'),
    ).find((b) => b.textContent?.includes('安装'))!;
    expect(installBtn).toBeTruthy();
    installBtn.click();
    await wrapper.vm.$nextTick();

    // 命令已发出
    expect(vi.mocked(sendCommand)).toHaveBeenCalledWith({
      InstallSkillFromGit: {
        url: 'git@github.com:EchoLab-Auto/skill-echo-prodoc.git',
        name: null,
        branch: null,
      },
    });

    // 弹层仍然打开：有进度条，按钮变「安装中…」且禁用（旧实现此刻已关窗）
    const progress = document.body.querySelector('.git-modal__progress');
    expect(progress).toBeTruthy();
    expect(progress!.textContent).toContain('正在克隆');
    const busyBtn = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('.git-modal__actions button'),
    ).find((b) => b.textContent?.includes('安装中'))!;
    expect(busyBtn.disabled).toBe(true);

    // 技能列表刷新（Core 装完推 SkillsList）→ 进度消失（弹层关闭）
    state.skills = [
      ...state.skills,
      {
        name: 'prodoc-format',
        description: 'ProDoc 规范',
        keywords: [],
        category: '',
        package: '',
        content: '',
                source: { url: 'git@github.com:EchoLab-Auto/skill-echo-prodoc.git', rev: 'f727ad5' },
      } as never,
    ];
    await wrapper.vm.$nextTick();
    await wrapper.vm.$nextTick();
    expect(document.body.querySelector('.git-modal__progress')).toBeNull();
  });

  it('切到门控语义分组：恢复门控 → 通道 → 模式 → 其它 + 语义提示', async () => {
    const wrapper = await openCategory('模块');
    // 分组维度选择器：MODULE_GROUP_OPTIONS 的第二项（按门控语义）
    const segmented = wrapper.findComponent({ name: 'NeumorphismSegmented' });
    await segmented.vm.$emit('update:modelValue', 'semantic');
    const groups = wrapper.findAll('.caps-list-group__name').map((g) => g.text());
    expect(groups).toEqual(['包维度门控', '平台通道', '模式模块（互斥）', '其它']);
    // 语义提示行（门控/通道/模式各一条）
    expect(wrapper.findAll('.caps-list-group__hint').length).toBe(3);
    const subtitle = wrapper.find('.caps-toolbar-title .muted').text();
    expect(subtitle).toContain('1 包维度门控');
    expect(subtitle).toContain('1 模式模块');
  });

  it('行内：包规模徽标 / 受保护锁 / 模式标记；**没有启停开关**', async () => {
    const wrapper = await openCategory('模块');
    const qqRow = wrapper.findAll('.caps-skill-item').find((r) => r.text().includes('QQ 实例'))!;
    // 包规模：1 工具 · 1 技能
    expect(qqRow.text()).toContain('1 工具 · 1 技能');
    const mgmtRow = wrapper.findAll('.caps-skill-item').find((r) => r.text().includes('管理面'))!;
    expect(mgmtRow.text()).toContain('受保护');
    const loopRow = wrapper.findAll('.caps-skill-item').find((r) => r.text().includes('单会话循环'))!;
    expect(loopRow.text()).toContain('模式');

    // 禁用动作已删除：任何模块行都没有启停开关，只有（受保护模块除外的）重启按钮。
    expect(wrapper.findAll('.caps-skill-item__quick input')).toHaveLength(0);
    expect(mgmtRow.find('.module-restart-btn').exists()).toBe(false);
    expect(qqRow.find('.module-restart-btn').exists()).toBe(true);
  });

  it('行内「重启」：已启用且不受保护的模块可发 RestartModule，不改启用状态', async () => {
    const wrapper = await openCategory('模块');
    const qqRow = wrapper.findAll('.caps-skill-item').find((r) => r.text().includes('QQ 实例'))!;
    const btn = qqRow.find('.module-restart-btn');
    expect(btn.exists()).toBe(true);
    await btn.trigger('click');
    expect(vi.mocked(sendCommand).mock.calls.map((c) => c[0])).toContainEqual({
      RestartModule: { id: 'echo-agent.adapter.qq' },
    });
    // 受保护（管理面）不给重启按钮。
    const mgmtRow = wrapper.findAll('.caps-skill-item').find((r) => r.text().includes('管理面'))!;
    expect(mgmtRow.find('.module-restart-btn').exists()).toBe(false);
  });

  it('「重载模块配置」按钮：发 ReloadModules（运行期对账 modules.toml，不重启 Core）', async () => {
    const wrapper = await openCategory('模块');
    const btn = wrapper.findAll('.caps-chip').find((c) => c.text() === '重载模块配置');
    expect(btn).toBeTruthy();
    await btn!.trigger('click');
    expect(vi.mocked(sendCommand).mock.calls.map((c) => c[0])).toContain('ReloadModules');
  });

  it('装配失败的模块不给行内重启按钮（没有可重载的实例）', async () => {
    state.modules = state.modules.map((p) =>
      p.id === 'echo-agent.adapter.qq' ? { ...p, state: 'failed' } : p,
    );
    const wrapper = await openCategory('模块');
    const qqRow = wrapper.findAll('.caps-skill-item').find((r) => r.text().includes('QQ 实例'))!;
    expect(qqRow.find('.module-restart-btn').exists()).toBe(false);
  });

  it('挂载失败：行内出「失败」徽标，详情出失败原因块（与主动禁用区分）', async () => {
    const reason = 'module echo-agent.adapter.qq mount failed: command not found';
    state.modules = state.modules.map((p) =>
      p.id === 'echo-agent.adapter.qq' ? { ...p, state: 'failed', error: reason } : p,
    );
    const wrapper = await openCategory('模块');
    const qqRow = wrapper.findAll('.caps-skill-item').find((r) => r.text().includes('QQ 实例'))!;
    expect(qqRow.find('.caps-mark--err').exists()).toBe(true);
    expect(qqRow.find('.caps-mark--err').text()).toContain('失败');

    await qqRow.trigger('click');
    const banner = wrapper.find('.module-mount-error');
    expect(banner.exists()).toBe(true);
    // 内置模块的 error = 挂载被跳过。
    expect(banner.text()).toContain('挂载失败（已跳过挂载）');
    expect(banner.text()).toContain('command not found');
  });

  it('配置来源层：技术信息里显示 modules.toml 的哪一层；缺省说明未声明', async () => {
    state.modules = state.modules.map((p) =>
      p.id === 'echo-agent.adapter.qq' ? { ...p, config_origin: 'base.toml · layer 0' } : p,
    );
    const wrapper = await openCategory('模块');
    const qqRow = wrapper.findAll('.caps-skill-item').find((r) => r.text().includes('QQ 实例'))!;
    await qqRow.trigger('click');
    // 技术信息默认折叠 → 展开
    const infoTitle = wrapper
      .findAll('.detail-section__title')
      .find((t) => t.text().includes('技术信息'))!;
    await infoTitle.trigger('click');
    const source = wrapper.find('.skill-source');
    expect(source.text()).toContain('配置来源');
    expect(source.text()).toContain('base.toml · layer 0');
  });

  it('来源维度：repo_origin=external 出「外部来源」徽标并归「外部模块」组', async () => {
    // 仓库外编译进来的模块（如 workspace / prodoc）：manifest 编译进二进制
    // （builtin=true）但代码在独立仓 → repo_origin=external → 外部来源。
    state.modules = [
      ...state.modules,
      mod({
        id: 'echo-agent.workspace',
        name: '工作区会话',
        tag: 'inner',
        repo_origin: 'external',
        builtin: true,
      }),
    ];
    const wrapper = await openCategory('模块');
    const groups = wrapper.findAll('.caps-list-group__name').map((g) => g.text());
    expect(groups).toEqual(['内部模块', '外部模块']); // 分组同样按仓库归属
    const row = wrapper.findAll('.caps-skill-item').find((r) => r.text().includes('工作区会话'))!;
    expect(row.text()).toContain('外部来源');

    await row.trigger('click');
    const infoTitle = wrapper
      .findAll('.detail-section__title')
      .find((t) => t.text().includes('技术信息'))!;
    await infoTitle.trigger('click');
    expect(wrapper.find('.skill-source').text()).toContain('外部来源');
  });

  it('来源维度：本仓 stdio 模块（repo_origin=self，builtin=false）不算外部来源', async () => {
    // MCP 客户端：本仓代码（source/modules/agent-module-mcp），但走
    // modules.toml 的 stdio 条目（builtin=false）——旧判据按 builtin 会把它
    // 标成「外部来源」（2026-12 用户报障）。
    state.modules = [
      ...state.modules,
      mod({
        id: 'echo-agent.mcp',
        name: 'MCP 客户端',
        tag: 'outside',
        repo_origin: 'self',
        builtin: false,
        runtime: 'subprocess',
      }),
    ];
    const wrapper = await openCategory('模块');
    const row = wrapper.findAll('.caps-skill-item').find((r) => r.text().includes('MCP 客户端'))!;
    expect(row.text()).not.toContain('外部来源');

    await row.trigger('click');
    const infoTitle = wrapper
      .findAll('.detail-section__title')
      .find((t) => t.text().includes('技术信息'))!;
    await infoTitle.trigger('click');
    expect(wrapper.find('.skill-source').text()).toContain('本仓');
  });

  it('来源维度：旧 Core 无 repo_origin（空串）时回落 builtin 判据', async () => {
    state.modules = [
      ...state.modules,
      mod({ id: 'legacy.stdio', name: '旧版外部条目', repo_origin: '', builtin: false }),
    ];
    const wrapper = await openCategory('模块');
    const row = wrapper.findAll('.caps-skill-item').find((r) => r.text().includes('旧版外部条目'))!;
    expect(row.text()).toContain('外部来源');
  });

  it('本仓模块的技术信息显示「本仓」', async () => {
    const wrapper = await openCategory('模块');
    const row = wrapper.findAll('.caps-skill-item').find((r) => r.text().includes('内置工具集'))!;
    await row.trigger('click');
    const infoTitle = wrapper
      .findAll('.detail-section__title')
      .find((t) => t.text().includes('技术信息'))!;
    await infoTitle.trigger('click');
    const text = wrapper.find('.skill-source').text();
    expect(text).toContain('本仓');
    // 本仓模块不出「外部来源」徽标（不占视觉）。
    expect(row.text()).not.toContain('外部来源');
  });

  it('运行态：failed 出红色「失败」徽标，技术信息显示状态与重启次数', async () => {
    state.modules = [
      ...state.modules.map((p) =>
        p.id === 'echo-agent.adapter.qq'
          ? { ...p, state: 'failed', restarts: 3, generation: 9 }
          : p,
      ),
    ];
    const wrapper = await openCategory('模块');
    const row = wrapper.findAll('.caps-skill-item').find((r) => r.text().includes('QQ 实例'))!;
    const badge = row.find('.caps-mark--err');
    expect(badge.exists()).toBe(true);
    expect(badge.text()).toContain('失败');

    await row.trigger('click');
    const infoTitle = wrapper
      .findAll('.detail-section__title')
      .find((t) => t.text().includes('技术信息'))!;
    await infoTitle.trigger('click');
    const text = wrapper.find('.skill-source').text();
    expect(text).toContain('运行态');
    expect(text).toContain('失败');
    expect(text).toContain('已自动重启 3 次');
    expect(text).toContain('代际 9');
  });

  it('运行态 ready 不在行卡上喊（只有异常态才出徽标）', async () => {
    state.modules = [
      ...state.modules.map((p) =>
        p.id === 'echo-agent.adapter.qq' ? { ...p, state: 'ready', generation: 1 } : p,
      ),
    ];
    const wrapper = await openCategory('模块');
    const row = wrapper.findAll('.caps-skill-item').find((r) => r.text().includes('QQ 实例'))!;
    expect(row.text()).not.toContain('运行中');
  });

  it('外部条目：无安装记录不推断来源或授予卸载权限', async () => {
    state.modules = [
      ...state.modules,
      {
        id: 'example-ext',
        name: '示例外部模块',
        version: '1',
        kind: 'tool',
        description: 'modules.toml 的 stdio 条目',
        tag: 'inner',
        author: '',
                builtin: false,
        runtime: 'subprocess',
        package: 'example-ext',
        gating: 'process',
        state: 'ready',
      },
    ] as typeof state.modules;
    const wrapper = await openCategory('模块');
    const row = wrapper.findAll('.caps-skill-item').find((r) => r.text().includes('示例外部模块'))!;
    await row.trigger('click');
    const impact = wrapper.find('.module-impact').text();
    expect(impact).toContain('未知来源');
    expect(impact).toContain('不提供卸载');
  });

  it('技术信息：定义文件 / 启动命令 / 环境变量键名（排查「为什么不起来」）', async () => {
    state.modules = [
      ...state.modules,
      {
        id: 'example-ext',
        name: '示例外部模块',
        version: '1',
        kind: 'tool',
        description: 'modules.toml 的 stdio 条目',
        tag: 'inner',
        author: '',
                builtin: false,
        runtime: 'subprocess',
        package: 'example-ext',
        gating: 'process',
        state: 'failed',
        error: 'spawn failed: No such file or directory',
        source_path: '/home/me/.config/echo-agent-core/modules.toml',
        command: '/opt/modules/example',
        args: ['--mode', 'fast'],
        env_keys: ['EXAMPLE_TOKEN', 'EXAMPLE_HOME'],
      },
    ] as typeof state.modules;
    const wrapper = await openCategory('模块');
    const row = wrapper.findAll('.caps-skill-item').find((r) => r.text().includes('示例外部模块'))!;
    await row.trigger('click');
    const infoTitle = wrapper
      .findAll('.detail-section__title')
      .find((t) => t.text().includes('技术信息'))!;
    await infoTitle.trigger('click');
    const text = wrapper.find('.skill-source').text();
    expect(text).toContain('定义文件');
    expect(text).toContain('/home/me/.config/echo-agent-core/modules.toml');
    expect(text).toContain('启动命令');
    // 命令与参数拼在一起，便于对照报错里的路径。
    expect(text).toContain('/opt/modules/example --mode fast');
    expect(text).toContain('环境变量');
    expect(text).toContain('EXAMPLE_TOKEN');
    // 值不下发：断言页面里没有形如 KEY=VALUE 的拼接。
    expect(text).not.toContain('EXAMPLE_TOKEN=');
  });

  it('内置模块不显示定义文件/启动命令（没有外部定义）', async () => {
    const wrapper = await openCategory('模块');
    const row = wrapper.findAll('.caps-skill-item').find((r) => r.text().includes('单会话循环'))!;
    await row.trigger('click');
    const infoTitle = wrapper
      .findAll('.detail-section__title')
      .find((t) => t.text().includes('技术信息'))!;
    await infoTitle.trigger('click');
    const text = wrapper.find('.skill-source').text();
    expect(text).not.toContain('定义文件');
    expect(text).not.toContain('启动命令');
  });

  it('模块详情：四分区 + 成员 chips + 卸载/重启影响文案', async () => {
    const wrapper = await openCategory('模块');
    const row = wrapper.findAll('.caps-skill-item').find((r) => r.text().includes('QQ 实例'))!;
    await row.trigger('click');
    const titles = wrapper.findAll('.detail-section__title').map((t) => t.text());
    expect(titles.some((t) => t.includes('这个模块带来什么'))).toBe(true);
    expect(titles.some((t) => t.includes('被谁使用'))).toBe(true);
    // 分区名不能再叫「启停影响」：Core 没有通用在线启停（只有 RestartModule）。
    expect(titles.some((t) => t.includes('卸载 / 重启影响'))).toBe(true);
    expect(titles.some((t) => t.includes('技术信息'))).toBe(true);
    // 成员 chips：工具 + 技能
    const chips = wrapper.findAll('.module-member-chip').map((c) => c.text());
    expect(chips).toContain('send_group_msg');
    expect(chips).toContain('qq-transport');
    // 通道类影响文案
    expect(wrapper.find('.module-impact').text()).toContain('平台通道');
    // 使用面：Alix 在白名单 → 已启用
    expect(wrapper.find('.skill-usage').text()).toContain('Alix');
    expect(wrapper.find('.skill-usage').text()).toContain('已启用');
  });

  it('模块详情：受保护模块显示警示影响文案且不给开关', async () => {
    const wrapper = await openCategory('模块');
    const row = wrapper.findAll('.caps-skill-item').find((r) => r.text().includes('管理面'))!;
    await row.trigger('click');
    const impact = wrapper.find('.module-impact');
    expect(impact.classes()).toContain('module-impact--warn');
    expect(impact.text()).toContain('自锁');
    // 详情头部无启停开关
    expect(wrapper.find('.detail-actions input').exists()).toBe(false);
  });

  it('交叉跳转：模块成员 chip → 工具/技能分类并选中；工具「所属包」→ 模块', async () => {
    const wrapper = await openCategory('模块');
    const row = wrapper.findAll('.caps-skill-item').find((r) => r.text().includes('QQ 实例'))!;
    await row.trigger('click');
    // 点工具 chip → 工具分类并选中
    const toolChip = wrapper.findAll('.module-member-chip').find((c) => c.text() === 'send_group_msg')!;
    await toolChip.trigger('click');
    expect(wrapper.find('.caps-nav-item--active').text()).toContain('工具');
    expect(wrapper.find('.skill-detail h3').text()).toBe('send_group_msg');
    // 工具详情的「所属包」按钮 → 模块分类并选中
    const jumpBtn = wrapper
      .findAll('.skill-source__actions .nm-button')
      .find((b) => b.text().includes('在「模块」中查看'))!;
    await jumpBtn.trigger('click');
    expect(wrapper.find('.caps-nav-item--active').text()).toContain('模块');
    expect(wrapper.find('.skill-detail h3').text()).toBe('QQ 实例');
  });

  it('技术信息折叠：默认收起，点击展开显示 ID/Package/Entry', async () => {
    const wrapper = await openCategory('模块');
    const row = wrapper.findAll('.caps-skill-item').find((r) => r.text().includes('QQ 实例'))!;
    await row.trigger('click');
    expect(wrapper.find('.module-info__head').text()).toContain('技术信息');
    expect(wrapper.find('.skill-source').exists()).toBe(false);
    await wrapper.find('.module-info__head').trigger('click');
    expect(wrapper.find('.skill-source').text()).toContain('echo-agent.adapter.qq');
    expect(wrapper.find('.skill-source').text()).toContain('instance');
  });
});

//! ── 运行态可观测性（D2）───────────────────────────────────────────────
//!
//! D1 核实过的四条事实，这组用例逐条钉住（**都是"别撒谎"的回归**）：
//! 1. 旧版清单只筛 `enabled`，新版包含所有登记：清单存在 ≠ 已挂载/就绪；
//! 2. 进程内也可能有独立运行态（如动态库），空 `state` **不可推断就绪**；
//! 3. `error` 是独立字段，可表示挂载、加载或运行失败；
//! 4. 命令表只有 `RestartModule`（没有 `ToggleModule`）；外置子进程重启走
//!    supervisor 热替换，**需要现成的子进程句柄**——起不来的条目没有句柄，
//!    后端没有可用路径，所以 UI 不能给能点的按钮。
describe('模块运行态可观测性（进程内 / 外部失败 / 受保护）', () => {
  beforeEach(() => {
    seed();
    vi.mocked(sendCommand).mockClear();
  });

  /** 造一个 `modules.toml` 的外部条目（`runtime=subprocess` + `builtin=false`）。 */
  function external(partial: Partial<ModuleInfo> & { id: string }): ModuleInfo {
    return mod({ name: partial.id, builtin: false, runtime: 'subprocess', ...partial });
  }

  async function openModule(wrapper: ReturnType<typeof mount>, name: string) {
    const row = wrapper.findAll('.caps-skill-item').find((r) => r.text().includes(name))!;
    await row.trigger('click');
    return row;
  }

  it('普通进程内模块：运行态「未观测」，不宣称已挂载/就绪，重启可点（重挂载是真路径）', async () => {
    const wrapper = await openCategory('模块');
    const row = await openModule(wrapper, '内置工具集');

    // 行卡：空心点（不是绿点），也没有「已挂载」的假承诺。
    expect(row.find('.caps-skill-item__dot--on').exists()).toBe(false);
    expect(row.find('.caps-skill-item__dot').attributes('title')).toContain('进程内实现');
    expect(row.text()).not.toContain('已挂载');
    expect(row.text()).not.toContain('就绪');
    expect(row.find('.caps-mark--err').exists()).toBe(false);

    // 列表头解释登记与运行态的区别。
    const note = wrapper.find('.caps-list-note');
    expect(note.exists()).toBe(true);
    expect(note.text()).toContain('登记启用不代表运行就绪');

    // 技术信息：运行态写成「未观测」+ 依据（不能靠"省略"让人误读成正常）。
    await wrapper.find('.module-info__head').trigger('click');
    const tech = wrapper.find('.skill-source').text();
    expect(tech).toContain('运行态');
    expect(tech).toContain('未观测');
    expect(tech).toContain('进程内实现');

    // 进程内模块的重启是注册表重挂载（真路径）→ 按钮可用。
    const restart = wrapper
      .findAll('.detail-actions button')
      .find((b) => b.text().includes('重启'))!;
    expect(restart.attributes('disabled')).toBeUndefined();
    expect(wrapper.find('.module-restart-blocked').exists()).toBe(false);
  });

  it('进程内外置模块：按独立运行态筛选，展示代际，不声称有独立进程', async () => {
    state.modules = [
      ...state.modules,
      mod({
        id: 'managed.lib', builtin: false, runtime: 'in_process', state: 'ready', generation: 3,
        repo_origin: 'self', tag: 'outside',
      }),
    ];
    const wrapper = await openCategory('模块');
    const ready = wrapper.findAll('.caps-chip').find((c) => c.text().includes('就绪'))!;
    expect(ready.attributes('title')).not.toContain('外部进程');
    await ready.trigger('click');
    expect(rowNames(wrapper)).toEqual(['managed.lib']);
    const row = await openModule(wrapper, 'managed.lib');
    expect(row.text()).toContain('进程内');
    expect(row.text()).toContain('外置');
    expect(row.text()).toContain('未知来源');
    expect(row.text()).not.toContain('外部来源');
    expect(wrapper.find('.caps-list-group__name').text()).toBe('内部模块');
    expect(row.find('.caps-skill-item__dot--on').attributes('title')).toContain('state = ready');
    expect(row.find('.caps-skill-item__dot--on').attributes('title')).not.toMatch(/外部进程|独立 PID/);
    expect(row.find('.module-restart-btn').exists()).toBe(false);
    await wrapper.find('.module-info__head').trigger('click');
    const tech = wrapper.find('.skill-source').text();
    expect(tech).toContain('进程内');
    expect(tech).toContain('外置管理器');
    expect(tech).toContain('就绪');
    expect(tech).toContain('代际 3');
    expect(wrapper.find('.caps-detail').text()).toContain('动态库');
    expect(wrapper.find('.caps-detail').text()).not.toMatch(/内置|独立进程|独立 PID|外部进程|子进程/);
  });

  it.each([
    ['pending', 0, '启动中'], ['draining', 1, '停止中'], ['stopped', 0, '已停止'],
    ['future', 0, 'future'], ['', 2, '未观测'],
  ] as const)('进程内外置模块 state="%s" generation=%i：不据代际推断就绪，也不可重挂载', async (status, generation, label) => {
    state.modules = [mod({ id: 'managed.lib', builtin: false, state: status, generation })];
    const wrapper = await openCategory('模块');
    const row = await openModule(wrapper, 'managed.lib');
    expect(row.find('.caps-skill-item__dot--on').exists()).toBe(false);
    expect(row.find('.caps-skill-item__dot').attributes('title')).not.toMatch(/外部进程|没有独立运行态/);
    expect(row.find('.module-restart-btn').exists()).toBe(false);
    expect(wrapper.find('.module-restart-blocked').text()).toContain('单独重启');
    await wrapper.find('.module-info__head').trigger('click');
    expect(wrapper.find('.skill-source').text()).toContain(label);
  });

  it('进程内外置模块加载失败：即使代际为 0 也不误报为跳过挂载或进程未启动', async () => {
    state.modules = [mod({ id: 'managed.lib', builtin: false, state: 'failed', error: 'load failed' })];
    const wrapper = await openCategory('模块');
    const row = await openModule(wrapper, 'managed.lib');
    expect(row.find('.caps-skill-item__dot--err').attributes('title')).toContain('load failed');
    expect(row.find('.module-restart-btn').exists()).toBe(false);
    expect(wrapper.find('.module-mount-error').text()).toContain('load failed');
    await wrapper.find('.module-info__head').trigger('click');
    expect(wrapper.find('.skill-source').text()).toContain('代际 0');
    expect(wrapper.find('.caps-detail').text()).not.toMatch(/跳过挂载|进程没起来|子进程|进程握手/);
    expect(wrapper.find('.module-restart-blocked').text()).toContain('重启 Core');
  });

  it('无独立状态的旧数据模块仍可重挂载，内置模块有状态也不推断为外置', async () => {
    state.modules = [
      mod({ id: 'legacy.data', builtin: false }),
      mod({ id: 'builtin.state', builtin: true, state: 'ready', generation: 2 }),
    ];
    const wrapper = await openCategory('模块');
    for (const row of wrapper.findAll('.caps-skill-item')) {
      expect(row.text()).not.toContain('外置');
      expect(row.find('.module-restart-btn').exists()).toBe(true);
    }
    const legacy = await openModule(wrapper, 'legacy.data');
    await legacy.find('.module-restart-btn').trigger('click');
    expect(vi.mocked(sendCommand).mock.calls.map((c) => c[0])).toContainEqual({
      RestartModule: { id: 'legacy.data' },
    });
  });

  it('外部失败：红点 + 失败徽标 + 没有重启路径（没有可热替换的子进程）', async () => {
    state.modules = [
      ...state.modules,
      external({
        id: 'example-ext',
        name: '示例外部模块',
        state: 'failed',
        error: 'spawn failed: No such file or directory',
        command: '/opt/modules/example',
      }),
    ];
    const wrapper = await openCategory('模块');
    const row = await openModule(wrapper, '示例外部模块');

    expect(row.find('.caps-skill-item__dot--err').exists()).toBe(true);
    const badge = row.find('.caps-mark--err');
    expect(badge.exists()).toBe(true);
    expect(badge.text()).toContain('失败');
    // 行内不给按钮（后端 `upgrade` 需要一个在跑的句柄；这里没有）。
    expect(row.find('.module-restart-btn').exists()).toBe(false);

    // 详情：按钮在但禁用（不是能点的假按钮），原因写在块里。
    const restart = wrapper
      .findAll('.detail-actions button')
      .find((b) => b.text().includes('重启'))!;
    expect(restart.attributes('disabled')).toBeDefined();
    const blocked = wrapper.find('.module-restart-blocked');
    expect(blocked.exists()).toBe(true);
    expect(blocked.text()).toContain('没有可用的重启路径');
    expect(blocked.text()).toContain('重启 Core 服务');

    // 失败块改成「启动失败（进程没起来）」，且不再说"点重启即可、无需重启 Core"。
    const banner = wrapper.find('.module-mount-error');
    expect(banner.text()).toContain('启动失败（进程没起来）');
    expect(banner.text()).not.toContain('无需重启 Core');
    expect(banner.text()).toContain('重启 Core 服务');
  });

  it('外部条目 stopped（从未启动）：同样没有可热替换的子进程 → 不给重启', async () => {
    state.modules = [
      ...state.modules,
      external({ id: 'example-idle', name: '未启用外部模块', state: 'stopped' }),
    ];
    const wrapper = await openCategory('模块');
    const row = await openModule(wrapper, '未启用外部模块');
    expect(row.find('.module-restart-btn').exists()).toBe(false);
    expect(wrapper.find('.module-restart-blocked').text()).toContain('热替换需要一个在跑的子进程');
  });

  it.each(['pending', 'draining', 'unknown-future-state'])('外部条目 %s 无法热替换', async (status) => {
    state.modules = [...state.modules, external({ id: 'transition', name: '过渡态外部模块', state: status })];
    const wrapper = await openCategory('模块');
    const row = await openModule(wrapper, '过渡态外部模块');
    expect(row.find('.module-restart-btn').exists()).toBe(false);
    expect(wrapper.find('.module-restart-blocked').text()).toContain('热替换只接受就绪的子进程');
  });

  it('外部就绪：绿点 + 可以重启（发 RestartModule）', async () => {
    state.modules = [
      ...state.modules,
      external({ id: 'example-ok', name: '运行中外部模块', state: 'ready', generation: 2 }),
    ];
    const wrapper = await openCategory('模块');
    const row = await openModule(wrapper, '运行中外部模块');
    expect(row.find('.caps-skill-item__dot--on').exists()).toBe(true);
    // 就绪不喊徽标（只在 tooltip / 详情里说）。
    expect(row.text()).not.toContain('就绪');
    expect(row.find('.caps-skill-item__dot--on').attributes('title')).toContain('独立 PID');

    const restart = wrapper
      .findAll('.detail-actions button')
      .find((b) => b.text().includes('重启'))!;
    expect(restart.attributes('disabled')).toBeUndefined();
    await restart.trigger('click');
    expect(vi.mocked(sendCommand).mock.calls.map((c) => c[0])).toContainEqual({
      RestartModule: { id: 'example-ok' },
    });
  });

  it('受保护（管理面）：不给重启按钮，详情禁用并说明只能重启 Core', async () => {
    const wrapper = await openCategory('模块');
    const row = await openModule(wrapper, '管理面');
    expect(row.find('.module-restart-btn').exists()).toBe(false);
    const lock = row.findAll('.caps-mark').find((m) => m.text().includes('受保护'))!;
    expect(lock.attributes('title')).toContain('management 通道');

    const restart = wrapper
      .findAll('.detail-actions button')
      .find((b) => b.text().includes('重启'))!;
    expect(restart.attributes('disabled')).toBeDefined();
    expect(restart.attributes('title')).toContain('重启 Core 服务');
  });

  it('筛选按可观测性分层：就绪 / 未确认 / 失败，计数与列表同源', async () => {
    state.modules = [
      ...state.modules,
      external({ id: 'example-ok', name: '运行中外部模块', state: 'ready' }),
      external({ id: 'example-bad', name: '失败外部模块', state: 'failed', error: 'boom' }),
    ];
    const wrapper = await openCategory('模块');
    const chip = (label: string) => wrapper.findAll('.caps-chip').find((c) => c.text().includes(label))!;

    // 5 个进程内（未观测）+ 1 就绪 + 1 失败
    expect(chip('全部').text()).toContain('7');
    expect(chip('就绪').text()).toContain('1');
    expect(chip('未确认').text()).toContain('5');
    expect(chip('失败').text()).toContain('1');
    // 副标题同时给出两个"有对比意义"的计数。
    const subtitle = wrapper.find('.caps-toolbar-title .muted').text();
    expect(subtitle).toContain('1 失败');
    expect(subtitle).toContain('1 就绪 · 5 未确认');

    await chip('就绪').trigger('click');
    expect(rowNames(wrapper)).toEqual(['运行中外部模块']);
    await chip('失败').trigger('click');
    expect(rowNames(wrapper)).toEqual(['失败外部模块']);
    await chip('未确认').trigger('click');
    expect(rowNames(wrapper)).not.toContain('运行中外部模块');
    expect(rowNames(wrapper)).toHaveLength(5);
  });
});

describe('多 Core 模块归档（modulesByCore）', () => {
  beforeEach(() => {
    seed();
    vi.mocked(sendCommand).mockClear();
    // 清掉其它用例可能残留的归档
    state.modulesByCore = {};
    state.upstreams = [];
  });

  it('按 core 归档取数：选定节点后列表只显示该节点的模块', async () => {
    state.modulesByCore = {
      core: [...state.modules],
      // 归属由 `modulesByCore` 的键表达（生成的 `ModuleInfo` 没有 `core` 字段）。
      'node-b': [mod({ id: 'node-b.module', name: 'B 节点模块' })],
    };
    state.upstreams = [
      { name: 'core', url: 'ws://a', connectivity: 'online' },
      { name: 'node-b', url: 'ws://b', connectivity: 'online' },
    ] as never;

    const wrapper = await openCategory('模块');
    // 多上游未选定目标时没有默认归档。
    expect(rowNames(wrapper)).toEqual([]);

    // 显式切到 node-b → 只剩 B 的模块
    const select = wrapper.findComponent({ name: 'NeumorphismSelect' });
    await select.vm.$emit('update:modelValue', 'node-b');
    expect(rowNames(wrapper)).toEqual(['B 节点模块']);
    // 统计跟随列表（不串显）
    const subtitle = wrapper.find('.caps-toolbar-title .muted').text();
    expect(subtitle).toContain('共 1 项');
    // 切换节点会**定向**请求该 core 的模块列表（targetCore = 选定节点）
    expect(vi.mocked(sendPending)).toHaveBeenCalledWith(
      'RequestModulesList',
      'settings:modules',
      'node-b',
    );
  });

  it('未选节点且只有一个来源：回退到该来源（单上游无壳场景）', async () => {
    // 单上游不加信封 → 事件 core 为 null → 归档键是空串
    state.modulesByCore = { '': [...state.modules] };
    const wrapper = await openCategory('模块');
    expect(rowNames(wrapper).length).toBe(5);
  });
});
