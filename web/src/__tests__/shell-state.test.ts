import { beforeEach, describe, expect, it } from 'vitest';
import { sessionKey } from '../keys';
import type { BackendEvent } from '../protocol';
import { reduce } from '../state';
import { dispatch, state } from '../store';

const session_id = 'sh-1';
const command = { session_id, seq: 1 };
const session = { session_id, workdir: '/', created_at_ms: 1, last_active_ms: 1, exec_count: 0, running: true };
const a = sessionKey('a', session_id);
const b = sessionKey('b', session_id);

function start(core: string | null) {
  dispatch({ ShellSessionStarted: { session: { ...session } } }, core);
  dispatch({ ShellExecStarted: { ...command, command: 'pwd' } }, core);
}

describe('Shell 服务端事件', () => {
  beforeEach(() => {
    state.shellSessions = [];
    state.shellTerminals = {};
  });

  it('同名会话与序号按 core 隔离，重发启动不清空输出', () => {
    start('a');
    start('b');
    dispatch({ ShellExecOutput: { ...command, chunk: 'timeout after 1s' } }, 'a');
    dispatch({ ShellSessionStarted: { session: { ...session, workdir: '/new' } } }, 'a');
    dispatch({ ShellExecDone: { ...command, success: false, elapsed_ms: 1000 } }, 'a');
    expect(state.shellSessions.map(s => s.workdir)).toEqual(['/new', '/']);
    expect(state.shellTerminals[a][0]).toMatchObject({ status: 'timeout', elapsed_ms: 1000 });
    expect(state.shellTerminals[b][0]).toMatchObject({ status: 'running', output: '' });
  });

  it('快照只替换来源 core，空列表清理该 core，保留无信封会话', () => {
    start('a');
    start('b');
    start(null);
    const entries = state.shellTerminals[a];
    dispatch({ ShellSessionsList: { sessions: [{ ...session, workdir: '/snapshot' }] } }, 'a');
    expect(state.shellSessions.find(s => s.core === 'a')?.workdir).toBe('/snapshot');
    expect(state.shellTerminals[a]).toBe(entries);
    dispatch({ ShellSessionsList: { sessions: [] } }, 'b');
    expect(state.shellSessions.map(s => s.core)).toEqual([undefined, 'a']);
    expect(Object.keys(state.shellTerminals)).toEqual([a, session_id]);
  });

  it('关闭后的迟到输出和完成事件不重建终端', () => {
    start('a');
    start('b');
    dispatch({ ShellSessionClosed: { session_id, reason: 'exit' } }, 'a');
    dispatch({ ShellExecOutput: { ...command, chunk: 'late' } }, 'a');
    dispatch({ ShellExecDone: { ...command, success: true, elapsed_ms: 1 } }, 'a');
    expect(state.shellSessions.map(s => s.core)).toEqual(['b']);
    expect(Object.keys(state.shellTerminals)).toEqual([b]);
    expect(state.shellTerminals[b][0]).toMatchObject({ status: 'running', output: '' });
  });

  it('未知首键不消费后续已知字段，保持状态引用', () => {
    const event = { ShellFuture: {}, ShellExecStarted: { ...command, command: 'pwd' } };
    expect(reduce(state, event as BackendEvent)).toBe(state);
    expect(state.shellTerminals).toEqual({});
  });
});
