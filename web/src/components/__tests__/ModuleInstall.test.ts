// 设置 → 模块：「添加模块」弹层与「卸载」入口的交互契约。
//
// - 「添加模块」按钮打开弹层（三种来源页签：本地文件夹 / Git 仓库 / 二进制包）；
// - 提交后发 `InstallModule`（source 的 kind 跟页签走）；
// - 进行中的安装进度（state.moduleInstall）在弹层里显示；
// - 外部条目（subprocess + 非内置）详情有「卸载」，确认后发 `UninstallModule`；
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

  it('外部条目详情有「卸载」：确认后发 UninstallModule', async () => {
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
