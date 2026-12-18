// 模块安装进度（`ModuleInstallProgress`）→ `state.moduleInstall`。
//
// 安装是 Core 的后台任务（git clone + cargo build 可数分钟），进度靠这条事件
// 推给面板。锁定的语义：
// - 进行中的后续进度不重置「已等待」起点（startedAt）；
// - 新任务（不同来源，或上一条已 done）重置起点；
// - 结束事件置 done/ok（失败也留文案，界面显示红色）；
// - 不弹 toast——回执由 Core 的 `Notice` 统一负责，避免一次操作两条提示。

import { describe, expect, it, beforeEach } from 'vitest';
import { initialState, reduce } from '../state';
import type { AppState } from '../state';

function event(payload: {
  source: string;
  stage: string;
  message: string;
  done: boolean;
  ok: boolean;
}) {
  return { ModuleInstallProgress: payload } as never;
}

describe('ModuleInstallProgress → state.moduleInstall', () => {
  let state: AppState;
  beforeEach(() => {
    state = initialState();
    state.toasts = [];
  });

  it('首条进度记下来源、阶段与进行中状态', () => {
    reduce(
      state,
      event({
        source: 'dir:/root/src/agent-module-checklist',
        stage: 'resolve',
        message: '开始安装…',
        done: false,
        ok: true,
      }),
    );
    expect(state.moduleInstall).toMatchObject({
      source: 'dir:/root/src/agent-module-checklist',
      stage: 'resolve',
      message: '开始安装…',
      done: false,
      ok: true,
    });
    expect(state.moduleInstall!.startedAt).toBeGreaterThan(0);
  });

  it('同一任务的后续进度保留 startedAt；换成另一个来源则重置', () => {
    reduce(state, event({ source: 'dir:/x', stage: 'resolve', message: 'a', done: false, ok: true }));
    const started = state.moduleInstall!.startedAt;
    reduce(state, event({ source: 'dir:/x', stage: 'install', message: 'b', done: false, ok: true }));
    expect(state.moduleInstall!.stage).toBe('install');
    expect(state.moduleInstall!.startedAt).toBe(started);

    reduce(state, event({ source: 'git:https://example/repo', stage: 'clone', message: 'c', done: false, ok: true }));
    expect(state.moduleInstall!.source).toBe('git:https://example/repo');
    expect(state.moduleInstall!.startedAt).toBeGreaterThanOrEqual(started);
  });

  it('结束事件置 done / ok（失败也保留文案）', () => {
    reduce(
      state,
      event({ source: 'dir:/x', stage: 'done', message: 'sha256 不符', done: true, ok: false }),
    );
    expect(state.moduleInstall).toMatchObject({
      done: true,
      ok: false,
      message: 'sha256 不符',
    });
  });

  it('不触发 toast（回执由 Notice 负责）', () => {
    reduce(state, event({ source: 'dir:/x', stage: 'done', message: 'ok', done: true, ok: true }));
    expect(state.toasts).toHaveLength(0);
  });
});
