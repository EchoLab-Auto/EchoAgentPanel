// 模块安装进度（`ModuleInstallProgress`）→ `state.moduleInstall`。
//
// 安装是 Core 的后台任务（git clone + cargo build 可数分钟），进度靠这条事件
// 推给面板。锁定的语义：
// - 进行中的后续进度不重置「已等待」起点（startedAt）；
// - 新任务（不同来源，或上一条已 done）重置起点；
// - 结束事件置 done/ok（失败也留文案，界面显示红色）；
// - 不弹 toast——回执由 Core 的 `Notice` 统一负责，避免一次操作两条提示。

import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { dispatch, state as store } from '../store';
import { initialState, reduce } from '../state';
import type { AppState } from '../state';

function event(payload: {
  core?: string;
  task_id?: string;
  module_id?: string;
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

describe('安装进度按信封节点和任务号隔离', () => {
  const frame = { source: 'git:repo', stage: 'build', message: '构建', done: false, ok: true };
  afterEach(() => vi.restoreAllMocks());

  it('非当前区域也归档；两台同任务号不会共享状态，匿名兼容槽不接收具名进度', () => {
    store.activeRegion = 'A';
    store.moduleInstallByCore = {};
    store.moduleInstall = null;
    dispatch(event({ ...frame, task_id: '1' }), 'A');
    dispatch(event({ ...frame, task_id: '1', done: true, message: 'B 结束' }), 'B');
    expect(store.moduleInstallByCore.A[0]).toMatchObject({ task_id: '1', done: false });
    expect(store.moduleInstallByCore.B[0]).toMatchObject({ message: 'B 结束', done: true });
    expect(store.moduleInstall).toBeNull();
  });

  it('同任务变来源保留起点和模块；同来源新任务重置，迟到的旧任务不能覆盖或解锁', () => {
    const state = initialState();
    const now = vi.spyOn(Date, 'now').mockReturnValue(100);
    const progress = { ...frame, core: 'A', task_id: 'old' };
    reduce(state, event(progress));
    now.mockReturnValue(200);
    reduce(state, event({ ...progress, source: 'dir:/x', module_id: 'pkg' }));
    reduce(state, event(progress));
    expect(state.moduleInstallByCore.A[0]).toMatchObject({ startedAt: 100, module_id: 'pkg' });
    reduce(state, event({ ...progress, task_id: 'new' }));
    reduce(state, event({ ...progress, done: true }));
    reduce(state, event({ ...progress, task_id: 'unseen', done: true }));
    reduce(state, event({ ...progress, message: '迟到' }));
    const tasks = state.moduleInstallByCore.A;
    expect(tasks[0]).toMatchObject({ task_id: 'new', startedAt: 200, done: false });
    expect(tasks[0].module_id).toBeUndefined();
    expect(tasks.find(t => t.task_id === 'old')).toMatchObject({ done: true, startedAt: 100 });
    reduce(state, event({ ...progress, task_id: 'new', done: true }));
    reduce(state, event({ ...progress, task_id: 'new' }));
    expect(state.moduleInstallByCore.A[0].done).toBe(true);
  });

  it('旧 Core 同来源按节点计时，不共享 busy；完成后再次安装重新计时', () => {
    const state = initialState();
    const now = vi.spyOn(Date, 'now').mockReturnValue(100);
    reduce(state, event({ ...frame, core: 'A' }));
    now.mockReturnValue(200);
    reduce(state, event({ ...frame, core: 'B' }));
    reduce(state, event({ ...frame, core: 'A', done: true }));
    expect(state.moduleInstallByCore.A[0]).toMatchObject({ done: true, startedAt: 100 });
    expect(state.moduleInstallByCore.B[0]).toMatchObject({ done: false, startedAt: 200 });
    now.mockReturnValue(300);
    reduce(state, event({ ...frame, core: 'A' }));
    expect(state.moduleInstallByCore.A[0]).toMatchObject({ done: false, startedAt: 300 });
  });
});
