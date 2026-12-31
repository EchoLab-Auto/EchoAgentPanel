// 设置 → 模块：「添加模块」弹层与「卸载」入口的交互契约。
//
// - 「添加模块」按钮打开弹层（三种来源页签：本地文件夹 / Git 仓库 / 二进制包）；
// - 提交后发 `InstallModule`（source 的 kind 跟页签走）；
// - 进行中的安装进度（state.moduleInstall）在弹层里显示；
// - 面板管理的外置子进程详情有「卸载」，确认后发 `UninstallModule`；
// - 内置 / 受保护模块没有「卸载」入口。

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';

vi.mock('../../connection', () => {
  const sendCommand = vi.fn();
  return {
    sendCommand,
    sendPending: vi.fn((command: unknown) => sendCommand(command as never)),
  };
});

vi.mock('../../confirm', () => ({
  confirmDialog: vi.fn(() => Promise.resolve(true)),
}));

import SettingsView from '../SettingsView.vue';
import { state, dispatch } from '../../store';
import ModuleInstallDialog from '../ModuleInstallDialog.vue';
import { sendCommand } from '../../connection';
import { confirmDialog } from '../../confirm';
import type { ModuleInfo } from '../../protocol';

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

function sentCommands(): unknown[] {
  return vi.mocked(sendCommand).mock.calls.map((c) => c[0]);
}

/** 已挂载的实例：弹层内容 teleport 到 document.body，测试结束必须 unmount 才算清干净。 */
const mounted: Array<ReturnType<typeof mount>> = [];

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
});

async function openModules() {
  const wrapper = mount(SettingsView);
  mounted.push(wrapper);
  const nav = wrapper.findAll('.caps-nav-item').find((n) => n.text().includes('模块'));
  expect(nav).toBeTruthy();
  await nav!.trigger('click');
  return wrapper;
}

function addBtn(wrapper: ReturnType<typeof mount>) {
  return wrapper.findAll('.caps-chip').find((c) => c.text() === '添加模块');
}

describe('设置 → 模块：添加模块', () => {
  beforeEach(() => {
    state.connected = true;
    state.moduleInstall = null;
    state.modules = [
      mod({ id: 'echo-agent.tools.builtin', name: '内置工具集', builtin: true }),
      mod({
        id: 'echo-agent.checklist',
        name: '任务清单',
        tag: 'outside',
        builtin: false,
        runtime: 'subprocess',
        repo_origin: 'external',
        state: 'ready',
      }),
    ];
    state.modulesByCore = { '': state.modules };
    state.teams = [
      { id: 'alix', name: 'Alix', enabled: true, sessions: 0, enabled_modules: [] },
    ] as unknown as typeof state.teams;
    vi.mocked(sendCommand).mockClear();
    vi.mocked(confirmDialog).mockClear();
    vi.mocked(confirmDialog).mockResolvedValue(true);
  });

  it('「添加模块」按钮打开弹层，切到 Git 页签提交后发 InstallModule(git)', async () => {
    const wrapper = await openModules();
    const btn = addBtn(wrapper);
    expect(btn).toBeTruthy();
    await btn!.trigger('click');
    await wrapper.vm.$nextTick();

    const dialog = document.body.querySelector('.module-add');
    expect(dialog).toBeTruthy();
    expect(dialog!.textContent).toContain('不能从面板卸载或覆盖');
    const tabButtons = Array.from(document.body.querySelectorAll<HTMLButtonElement>('.module-add button'));
    const gitTab = tabButtons.find((b) => b.textContent?.trim() === 'Git 仓库');
    expect(gitTab).toBeTruthy();
    gitTab!.click();
    await wrapper.vm.$nextTick();

    const inputs = Array.from(
      document.body.querySelectorAll<HTMLInputElement>('.module-add__body input'),
    );
    expect(inputs.length).toBeGreaterThanOrEqual(2);
    inputs[0]!.value = 'https://github.com/EchoLab-Auto/agent-module-checklist.git';
    inputs[0]!.dispatchEvent(new Event('input'));
    await wrapper.vm.$nextTick();

    const installBtn = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('.module-add__actions button'),
    ).find((b) => b.textContent?.includes('安装'))!;
    expect(installBtn).toBeTruthy();
    installBtn.click();
    await wrapper.vm.$nextTick();

    expect(sentCommands()).toContainEqual({
      InstallModule: {
        source: {
          kind: 'git',
          url: 'https://github.com/EchoLab-Auto/agent-module-checklist.git',
          branch: null,
        },
      },
    });
  });

  it('本地文件夹页签：填路径提交 → InstallModule(dir)', async () => {
    const wrapper = await openModules();
    await addBtn(wrapper)!.trigger('click');
    await wrapper.vm.$nextTick();

    const input = document.body.querySelector<HTMLInputElement>('.module-add__body input')!;
    expect(input).toBeTruthy();
    input.value = '/root/src/agent-module-checklist';
    input.dispatchEvent(new Event('input'));
    await wrapper.vm.$nextTick();

    const installBtn = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('.module-add__actions button'),
    ).find((b) => b.textContent?.includes('安装'))!;
    installBtn.click();
    await wrapper.vm.$nextTick();

    expect(sentCommands()).toContainEqual({
      InstallModule: { source: { kind: 'dir', path: '/root/src/agent-module-checklist' } },
    });
  });

  it('进行中的安装进度显示在弹层里（取自 state.moduleInstall）', async () => {
    state.moduleInstall = {
      source: 'dir:/root/src/agent-module-checklist',
      stage: 'build',
      message: '构建模块（cargo build --release，可能需要几分钟）…',
      done: false,
      ok: true,
      startedAt: Date.now(),
    };
    const wrapper = await openModules();
    await addBtn(wrapper)!.trigger('click');
    await wrapper.vm.$nextTick();

    const progress = document.body.querySelector('.module-add__progress');
    expect(progress).toBeTruthy();
    expect(progress!.textContent).toContain('构建模块');
    const installBtn = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('.module-add__actions button'),
    ).find((b) => b.textContent?.includes('安装中'))!;
    expect(installBtn).toBeTruthy();
    expect(installBtn.disabled).toBe(true);
  });
});

describe('设置 → 模块：卸载', () => {
  beforeEach(() => {
    state.connected = true;
    state.moduleInstall = null;
    state.modules = [
      mod({ id: 'echo-agent.tools.builtin', name: '内置工具集', builtin: true }),
      mod({
        id: 'echo-agent.checklist',
        name: '任务清单',
        tag: 'outside',
        builtin: false,
        runtime: 'subprocess',
        repo_origin: 'external',
        install: { kind: 'git', detail: 'repo', installed_at: 0 },
        state: 'ready',
      }),
    ];
    state.modulesByCore = { '': state.modules };
    state.teams = [
      { id: 'alix', name: 'Alix', enabled: true, sessions: 0, enabled_modules: [] },
    ] as unknown as typeof state.teams;
    vi.mocked(sendCommand).mockClear();
    vi.mocked(confirmDialog).mockClear();
    vi.mocked(confirmDialog).mockResolvedValue(true);
  });

  it('面板管理的外部条目详情有「卸载」：确认后发 UninstallModule', async () => {
    const wrapper = await openModules();
    const row = wrapper.findAll('.caps-skill-item').find((r) => r.text().includes('任务清单'))!;
    await row.trigger('click');
    await wrapper.vm.$nextTick();

    const uninstall = Array.from(
      wrapper.findAll('.detail-actions button'),
    ).find((b) => b.text().includes('卸载'));
    expect(uninstall).toBeTruthy();
    await uninstall!.trigger('click');
    await flushPromises();

    expect(confirmDialog).toHaveBeenCalled();
    expect(sentCommands()).toContainEqual({ UninstallModule: { id: 'echo-agent.checklist' } });
  });

  it('内置模块没有「卸载」入口', async () => {
    const wrapper = await openModules();
    const row = wrapper.findAll('.caps-skill-item').find((r) => r.text().includes('内置工具集'))!;
    await row.trigger('click');
    await wrapper.vm.$nextTick();

    const uninstall = Array.from(
      wrapper.findAll('.detail-actions button'),
    ).find((b) => b.text().includes('卸载'));
    expect(uninstall).toBeUndefined();
  });
});

describe('设置 → 模块：安装方式', () => {
  beforeEach(() => {
    state.connected = true;
    state.moduleInstall = null;
    state.modules = [
      mod({
        id: 'echo-agent.checklist',
        name: '任务清单',
        tag: 'outside',
        builtin: false,
        runtime: 'subprocess',
        repo_origin: 'external',
        state: 'ready',
        install: {
          kind: 'git',
          detail: 'https://github.com/EchoLab-Auto/agent-module-checklist.git',
          branch: 'main',
          installed_at: 1_700_000_000,
        },
      }),
      mod({ id: 'echo-agent.tools.builtin', name: '内置工具集', builtin: true }),
    ];
    state.modulesByCore = { '': state.modules };
    state.teams = [
      { id: 'alix', name: 'Alix', enabled: true, sessions: 0, enabled_modules: [] },
    ] as unknown as typeof state.teams;
    vi.mocked(sendCommand).mockClear();
  });

  it('面板安装的模块：详情头部直接显示安装方式（Git 仓库 + URL + 分支）', async () => {
    const wrapper = await openModules();
    const row = wrapper.findAll('.caps-skill-item').find((r) => r.text().includes('任务清单'))!;
    await row.trigger('click');
    await wrapper.vm.$nextTick();

    const meta = wrapper.find('.module-install-meta');
    expect(meta.exists()).toBe(true);
    expect(meta.text()).toContain('安装方式');
    expect(meta.text()).toContain('面板管理');
    expect(wrapper.find('.module-impact').text()).toContain('保留配置与凭证');
    expect(meta.text()).toContain('Git 仓库');
    expect(meta.text()).toContain('https://github.com/EchoLab-Auto/agent-module-checklist.git');
    expect(meta.text()).toContain('分支 main');
  });

  it('技术信息里的「安装方式」行：面板安装的有来源，内置模块标明内置', async () => {
    const wrapper = await openModules();

    // 面板安装的模块
    let row = wrapper.findAll('.caps-skill-item').find((r) => r.text().includes('任务清单'))!;
    await row.trigger('click');
    await wrapper.vm.$nextTick();
    let infoTitle = wrapper
      .findAll('.detail-section__title')
      .find((t) => t.text().includes('技术信息'))!;
    await infoTitle.trigger('click');
    const rowsGit = wrapper.findAll('.skill-source__row').map((r) => r.text());
    expect(rowsGit.some((t) => t.includes('安装方式') && t.includes('Git 仓库'))).toBe(true);

    // 内置模块：没有 install 字段
    row = wrapper.findAll('.caps-skill-item').find((r) => r.text().includes('内置工具集'))!;
    await row.trigger('click');
    await wrapper.vm.$nextTick();
    infoTitle = wrapper
      .findAll('.detail-section__title')
      .find((t) => t.text().includes('技术信息'))!;
    if (!wrapper.find('.skill-source').exists()) await infoTitle.trigger('click');
    const rowsBuiltin = wrapper.findAll('.skill-source__row').map((r) => r.text());
    expect(rowsBuiltin.some((t) => t.includes('安装方式') && t.includes('内置模块'))).toBe(true);
    expect(wrapper.find('.module-install-meta').text()).toContain('内置模块');
  });

  it.each([
    ['dir', '本地文件夹'], ['package', '二进制包'], ['upload', '上传的二进制包'],
  ])('面板管理：%s 显示来源且可卸载', async (kind, label) => {
    state.modules[0].install = { kind, detail: '/pkg', installed_at: 0 };
    const wrapper = await openModules();
    const row = wrapper.findAll('.caps-skill-item').find((r) => r.text().includes('任务清单'))!;
    expect(row.text()).toContain('面板管理');
    await row.trigger('click');
    expect(wrapper.find('.module-install-meta').text()).toContain(`${label} · /pkg`);
    expect(wrapper.find('.detail-actions').text()).toContain('卸载');
  });

  it.each([
    ['framework_binary', '框架二进制发行', 0],
    ['framework_source', '框架源码安装', 1700000000],
  ] as const)('%s：框架维护，显示程序路径和有效时间，只允许就绪时重启', async (kind, label, installed_at) => {
    state.modules[0].install = { kind, detail: '/opt/bin/tool', installed_at };
    const wrapper = await openModules();
    const row = wrapper.findAll('.caps-skill-item').find((r) => r.text().includes('任务清单'))!;
    expect(row.text()).toContain('框架管理');
    await row.trigger('click');
    const summary = `框架管理 · ${label} · 程序路径：/opt/bin/tool`;
    expect(wrapper.find('.module-install-meta').text()).toContain(summary);
    expect(wrapper.find('.module-impact').text()).toContain('随框架更新，不能从面板卸载或覆盖');
    expect(wrapper.find('.detail-actions').text()).not.toContain('卸载');
    await wrapper.find('.module-info__head').trigger('click');
    expect(wrapper.find('.skill-source').text()).toContain(summary);
    expect(wrapper.find('.skill-source').text().includes('安装时间')).toBe(Boolean(installed_at));
    await wrapper.findAll('.detail-actions button').find(b => b.text().includes('重启'))!.trigger('click');
    expect(sentCommands()).toContainEqual({ RestartModule: { id: 'echo-agent.checklist' } });
    state.modules[0].state = 'stopped';
    await wrapper.vm.$nextTick();
    expect(row.find('.module-restart-btn').exists()).toBe(false);
    expect(wrapper.text()).toContain('检查框架安装');
  });

  it.each([undefined, null, 'future'])('来源不明 %s：不推断手写或面板管理', async (kind) => {
    state.modules[0].install = kind == null ? kind : { kind, detail: '/example', installed_at: 0 };
    const wrapper = await openModules();
    const row = wrapper.findAll('.caps-skill-item').find((r) => r.text().includes('任务清单'))!;
    expect(row.text()).toContain('未知来源');
    await row.trigger('click');
    await wrapper.find('.module-info__head').trigger('click');
    expect(wrapper.text()).not.toContain('手写');
    expect(wrapper.find('.skill-source').text()).toContain('未知来源');
    if (kind) expect(wrapper.find('.module-install-meta').text()).toContain('future · /example');
    expect(wrapper.find('.detail-actions').text()).not.toContain('卸载');
  });

  it('面板安装的进程内外置模块：保留安装信息，就绪也不授予独立重启或卸载权限', async () => {
    state.modules[0].runtime = 'in_process';
    const wrapper = await openModules();
    const row = wrapper.findAll('.caps-skill-item').find((r) => r.text().includes('任务清单'))!;
    expect(row.text()).toContain('面板管理');
    expect(row.find('.module-restart-btn').exists()).toBe(false);
    await row.trigger('click');
    expect(wrapper.find('.module-install-meta').text()).toContain('面板管理 · Git 仓库');
    expect(wrapper.find('.module-impact').text()).toContain('单独卸载');
    const actions = wrapper.find('.detail-actions');
    expect(actions.text()).not.toContain('卸载');
    const restart = actions.findAll('button').find((b) => b.text().includes('重启'))!;
    expect(restart.attributes('disabled')).toBeDefined();
    await restart.trigger('click');
    expect(sentCommands()).not.toContainEqual({ RestartModule: { id: 'echo-agent.checklist' } });
  });

  it('确认卸载期间同一模块变为进程内外置模块，不再发 UninstallModule', async () => {
    const wrapper = await openModules();
    await wrapper.findAll('.caps-skill-item').find(r => r.text().includes('任务清单'))!.trigger('click');
    vi.mocked(confirmDialog).mockImplementationOnce(async () => {
      state.modulesByCore[''] = [{ ...state.modules[0], runtime: 'in_process' }];
      return true;
    });
    await wrapper.findAll('.detail-actions button').find(b => b.text().includes('卸载'))!.trigger('click');
    await flushPromises();
    expect(sentCommands()).not.toContainEqual({ UninstallModule: { id: 'echo-agent.checklist' } });
  });

  it('确认卸载时清单变为框架管理，不发送旧命令', async () => {
    const wrapper = await openModules();
    await wrapper.findAll('.caps-skill-item').find(r => r.text().includes('任务清单'))!.trigger('click');
    vi.mocked(confirmDialog).mockImplementationOnce(async () => {
      state.modulesByCore[''] = [{ ...state.modules[0], install: { kind: 'framework_binary', detail: '/bin/tool', installed_at: 0 } }];
      return true;
    });
    await wrapper.findAll('.detail-actions button').find(b => b.text().includes('卸载'))!.trigger('click');
    await flushPromises();
    expect(sentCommands()).not.toContainEqual({ UninstallModule: { id: 'echo-agent.checklist' } });
  });
});

describe('模块登记表与管理节点隔离', () => {
  function entry(name: string, extra: Partial<ModuleInfo> = {}) {
    return mod({
      id: 'pkg', name, builtin: false, runtime: 'subprocess', state: 'ready',
      manager: 'panel', registration: 'active', enabled: true, can_uninstall: true,
      install: { kind: 'git', detail: 'repo', installed_at: 0 }, ...extra,
    });
  }

  function list(core: string | null, modules: ModuleInfo[]) {
    dispatch({ ModulesList: { modules } }, core);
  }

  const progress = (core: string | null, task_id: string, done = false) => dispatch({
    ModuleInstallProgress: {
      task_id, source: '/src', stage: 'build', message: `进度-${core}`, done, ok: true, module_id: 'pkg',
    },
  }, core);
  const reload = (w: ReturnType<typeof mount>) => w.findAll('.caps-chip').find(c => c.text() === '重载模块配置')!;
  const select = (w: ReturnType<typeof mount>, core: string) =>
    w.findComponent({ name: 'NeumorphismSelect' }).vm.$emit('update:modelValue', core);
  const installButton = () => document.body.querySelector<HTMLButtonElement>('.module-add__actions button:last-child')!;
  async function typeDir(w: ReturnType<typeof mount>) {
    const input = document.body.querySelector<HTMLInputElement>('.module-add__body input')!;
    input.value = '/src';
    input.dispatchEvent(new Event('input'));
    await w.vm.$nextTick();
  }

  beforeEach(() => {
    state.connected = true;
    state.activeRegion = 'A';
    state.knownCores = new Set(['A', 'B']);
    state.upstreams = ['A', 'B'].map(name => ({ name, connectivity: 'online', auth: 'ok' })) as typeof state.upstreams;
    state.teams = [];
    state.modules = [];
    state.modulesByCore = {};
    state.moduleInstallByCore = {};
    state.moduleInstall = null;
    state.toolsByCore = {};
    vi.mocked(sendCommand).mockClear();
    vi.mocked(confirmDialog).mockReset().mockResolvedValue(true);
  });

  it.each(['A', '', null])('选 B，不得用唯一归档 %s 或单值兼容视图，空清单与未收到有别', async source => {
    state.activeRegion = 'B';
    state.modules = [entry('错误兼容视图')];
    if (source !== null) list(source, [entry('错误归档')]);
    const w = await openModules();
    expect(w.findAll('.caps-skill-item')).toHaveLength(0);
    expect(addBtn(w)!.attributes('disabled')).toBeDefined();
    expect(reload(w).attributes('disabled')).toBeDefined();
    await reload(w).trigger('click');
    expect(sentCommands()).not.toContain('ReloadModules');
    list('B', []);
    await w.vm.$nextTick();
    expect(addBtn(w)!.attributes('disabled')).toBeUndefined();
    await reload(w).trigger('click');
    expect(sendCommand).toHaveBeenCalledWith('ReloadModules', 'B');
  });

  it('只有一个具名上游时可读匿名归档与进度；已知第二个节点后立即失效', async () => {
    state.upstreams = state.upstreams.slice(0, 1);
    state.knownCores = new Set(['A']);
    list(null, [entry('匿名清单')]);
    progress(null, 'anon');
    const w = await openModules();
    expect(w.text()).toContain('匿名清单');
    await addBtn(w)!.trigger('click');
    expect(document.body.querySelector('.module-add__progress')!.textContent).toContain('anon');
    state.knownCores.add('B');
    await w.vm.$nextTick();
    expect(w.text()).not.toContain('匿名清单');
    expect(document.body.querySelector('.module-add')).toBeNull();
    expect(reload(w).attributes('disabled')).toBeDefined();
  });

  it('切到已有旧清单的 B 时只读；A 或匿名响应不能解锁，B 新清单才能操作 B', async () => {
    list('A', [entry('甲模块')]);
    list('B', [entry('乙模块')]);
    const w = await openModules();
    await w.get('.caps-skill-item').trigger('click');
    const oldRestart = w.get('.module-restart-btn').element as HTMLButtonElement;
    const oldReload = reload(w).element as HTMLButtonElement;
    select(w, 'B');
    oldRestart.click();
    oldReload.click();
    await w.vm.$nextTick();
    expect(w.find('.module-install-meta').exists()).toBe(false);
    expect(w.text()).not.toContain('甲模块');
    expect(w.text()).toContain('乙模块');
    expect(w.find('.module-restart-btn').exists()).toBe(false);
    list('A', [entry('甲模块')]);
    list(null, [entry('错误归档')]);
    await w.vm.$nextTick();
    expect(reload(w).attributes('disabled')).toBeDefined();
    expect(sendCommand).not.toHaveBeenCalledWith('ReloadModules', 'B');
    expect(sentCommands()).not.toContainEqual({ RestartModule: { id: 'pkg' } });
    list('B', [entry('乙模块新版')]);
    await w.vm.$nextTick();
    await w.get('.module-restart-btn').trigger('click');
    expect(sendCommand).toHaveBeenCalledWith({ RestartModule: { id: 'pkg' } }, 'B');
    await w.get('.caps-skill-item').trigger('click');
    await w.get('.detail-actions .caps-delete-btn').trigger('click');
    await flushPromises();
    expect(sendCommand).toHaveBeenCalledWith({ UninstallModule: { id: 'pkg' } }, 'B');
  });

  it.each(['offline', 'connecting', 'auth', 'disconnect', 'missing'])('弹层开启后 %s：同步阻断提交，详情和重载不可操作', async reason => {
    list('A', [entry('甲模块')]);
    const w = await openModules();
    await w.get('.caps-skill-item').trigger('click');
    await addBtn(w)!.trigger('click');
    await typeDir(w);
    const old = installButton();
    if (reason === 'missing') delete state.modulesByCore.A;
    else if (reason === 'auth') state.upstreams[0].auth = 'failed';
    else if (reason === 'disconnect') state.connected = false;
    else state.upstreams[0].connectivity = reason === 'offline' ? 'offline' : 'connecting';
    old.click();
    await w.vm.$nextTick();
    expect(document.body.querySelector('.module-add')).toBeNull();
    expect(reload(w).attributes('disabled')).toBeDefined();
    expect(addBtn(w)!.attributes('disabled')).toBeDefined();
    expect(w.findAll('.detail-actions button:not(:disabled)')).toHaveLength(0);
    expect(sentCommands()).not.toContainEqual(expect.objectContaining({ InstallModule: expect.anything() }));
  });

  it('弹层切节点同一帧拦截旧提交，重开不带入表单；只看本节点任务和 busy', async () => {
    list('A', [entry('甲模块')]);
    progress('B', 'B-task');
    progress(null, 'wrong');
    const w = await openModules();
    await addBtn(w)!.trigger('click');
    expect(document.body.querySelector('.module-add__target')!.textContent).toContain('A');
    expect(document.body.querySelector('.module-add__progress')).toBeNull();
    await typeDir(w);
    const old = installButton();
    expect(old.disabled).toBe(false);
    select(w, 'B');
    old.click();
    await w.vm.$nextTick();
    expect(document.body.querySelector('.module-add')).toBeNull();
    list('B', []);
    await w.vm.$nextTick();
    await addBtn(w)!.trigger('click');
    const body = document.body.querySelector('.module-add')!;
    expect(body.querySelector('.module-add__target')!.textContent).toContain('B');
    expect(body.querySelector<HTMLInputElement>('input')!.value).toBe('');
    expect(body.textContent).toContain('B-task');
    expect(body.textContent).toContain('pkg');
    progress('A', 'B-task', true);
    await w.vm.$nextTick();
    expect(body.textContent).not.toContain('进度-A');
    expect(installButton().disabled).toBe(true);
    progress('B', 'B-task', true);
    await w.vm.$nextTick();
    await typeDir(w);
    installButton().click();
    const installs = vi.mocked(sendCommand).mock.calls.filter(([cmd]) => typeof cmd === 'object' && 'InstallModule' in cmd);
    expect(installs).toEqual([[{ InstallModule: { source: { kind: 'dir', path: '/src' } } }, 'B']]);
  });

  it('独立弹层固定打开时的目标，props 切走再切回不沿用原授权', async () => {
    list('A', []);
    list('B', []);
    const w = mount(ModuleInstallDialog, { props: { modelValue: true, core: 'A' } });
    mounted.push(w);
    await typeDir(w);
    await w.setProps({ core: 'B' });
    expect(document.body.querySelector('.module-add__target')!.textContent).toContain('A');
    expect(installButton().disabled).toBe(true);
    await w.setProps({ core: 'A' });
    expect(installButton().disabled).toBe(true);
    installButton().click();
    expect(sendCommand).not.toHaveBeenCalled();
  });

  it.each(['offline', 'switch-back', 'permission', 'replace', 'missing', 'unmount'])('确认卸载后重新检查 %s', async reason => {
    list('A', [entry('甲模块')]);
    list('B', [entry('乙模块')]);
    const w = await openModules();
    await w.get('.caps-skill-item').trigger('click');
    vi.mocked(confirmDialog).mockImplementationOnce(async () => {
      if (reason === 'switch-back') {
        state.activeRegion = 'B';
        state.activeRegion = 'A';
        list('A', [entry('甲模块')]);
      } else if (reason === 'permission') state.modulesByCore.A[0].can_uninstall = false;
      else if (reason === 'replace') list('A', [entry('同名新包')]);
      else if (reason === 'missing') delete state.modulesByCore.A;
      else if (reason === 'unmount') w.unmount();
      else state.upstreams[0].connectivity = 'offline';
      return true;
    });
    await w.get('.detail-actions .caps-delete-btn').trigger('click');
    await flushPromises();
    expect(vi.mocked(confirmDialog).mock.calls[0][0]).toContain('节点「A」');
    expect(sentCommands()).not.toContainEqual({ UninstallModule: { id: 'pkg' } });
  });

  it('完整登记与启用集分开，登记状态不能当运行态，待恢复不显示启动失败', async () => {
    const registrations = ['active', 'disabled', 'unconfigured', 'pending', 'conflict'];
    list('A', registrations.map(registration => entry(registration, {
      id: registration, registration, enabled: registration === 'active',
      state: registration === 'active' ? '' : 'ready', can_uninstall: false,
      error: registration === 'pending' ? '等待恢复记录' : undefined,
    })));
    expect(state.modules.map(m => m.id)).toEqual(['active']);
    const w = await openModules();
    expect(w.findAll('.caps-skill-item')).toHaveLength(5);
    for (const label of ['已停用', '未配置', '待恢复', '登记冲突']) expect(w.text()).toContain(label);
    expect(w.find('.module-restart-btn').exists()).toBe(false);
    expect(w.find('.caps-skill-item__dot--on').exists()).toBe(false);
    await w.findAll('.caps-skill-item').find(r => r.text().includes('待恢复'))!.trigger('click');
    expect(w.get('.module-mount-error').text()).toContain('等待恢复记录');
    expect(w.text()).not.toContain('启动失败');
    expect(w.get('.detail-actions button').attributes('disabled')).toBeDefined();
    await w.findAll('.caps-chip').find(c => c.text().includes('非启用登记'))!.trigger('click');
    expect(w.findAll('.caps-skill-item')).toHaveLength(4);
  });

  it.each([
    ['panel', false, '面板管理'], ['panel', undefined, '面板管理'],
    ['framework', true, '框架管理'], ['unknown', true, '归属未知'],
    ['unmanaged', true, '未托管'], [undefined, true, '归属未知'],
  ] as const)('管理归属 %s 与安装方式独立，can_uninstall=%s 不足以单方面授权', async (manager, can_uninstall, label) => {
    list('A', [entry('甲模块', { manager, can_uninstall })]);
    const w = await openModules();
    await w.get('.caps-skill-item').trigger('click');
    expect(w.get('.module-install-meta').text()).toContain(label);
    expect(w.get('.module-install-meta').text()).toContain('Git 仓库');
    expect(w.get('.detail-actions').text()).not.toContain('卸载');
  });

  it('安装来源未记录不等于管理归属未知；停用入口不重启，明确授权才可卸载', async () => {
    list('A', [entry('甲模块', { install: null, enabled: false, registration: 'disabled' })]);
    const w = await openModules();
    await w.get('.caps-skill-item').trigger('click');
    expect(w.get('.module-install-meta').text()).toContain('面板管理 · 安装来源未记录');
    expect(w.get('.detail-actions').text()).toContain('卸载');
    expect(w.find('.module-restart-btn').exists()).toBe(false);
  });
});
