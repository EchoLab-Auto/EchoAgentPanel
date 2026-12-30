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
import { state } from '../../store';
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
    state.modulesByCore = {};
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
    state.modulesByCore = {};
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
    state.modulesByCore = {};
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
      state.modules = [{ ...state.modules[0], runtime: 'in_process' }];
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
      state.modules = [{ ...state.modules[0], install: { kind: 'framework_binary', detail: '/bin/tool', installed_at: 0 } }];
      return true;
    });
    await wrapper.findAll('.detail-actions button').find(b => b.text().includes('卸载'))!.trigger('click');
    await flushPromises();
    expect(sentCommands()).not.toContainEqual({ UninstallModule: { id: 'echo-agent.checklist' } });
  });
});
