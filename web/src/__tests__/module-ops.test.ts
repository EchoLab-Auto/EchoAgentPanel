//! 模块调用（module-ops.ts）契约：按 `(module, method)` FIFO 配对、拒发即失败、
//! 超时兜底、重置时全部 reject。
//!
//! 为什么值得写：`ModuleInvokeResult` **没有 request_id**，配对只能靠回显的
//! module/method——同一对上两笔并发调用排错顺序就会把 A 的回执发给 B。这条
//! 队列语义（先发先回）正是模块侧「一次一个 `InvokeModuleOp`」的线上前提。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sent: unknown[] = [];

/** 替身：只记录发出去的命令，`sendSucceeds` 控制"是否发得出去"。 */
let sendSucceeds = true;
vi.mock('../connection', () => ({
  sendCommand: (command: unknown) => {
    sent.push(command);
    return sendSucceeds;
  },
}));

import {
  MODULE_OP_TIMEOUT_MS,
  consumeModuleInvokeResult,
  invokeModuleOp,
  pendingModuleOps,
  resetModuleOps,
} from '../module-ops';

function lastCommand(): { InvokeModuleOp: { module: string; method: string; payload: unknown } } {
  return sent[sent.length - 1] as {
    InvokeModuleOp: { module: string; method: string; payload: unknown };
  };
}

function result(
  module: string,
  method: string,
  ok: boolean,
  data: unknown,
  error?: string,
): unknown {
  return { ModuleInvokeResult: { module, method, ok, data, error: error ?? null } };
}

describe('module-ops：调用与配对', () => {
  beforeEach(() => {
    sent.length = 0;
    sendSucceeds = true;
    vi.useFakeTimers();
    resetModuleOps('测试重置');
  });
  afterEach(() => {
    resetModuleOps('测试清理');
    vi.useRealTimers();
  });

  it('发命令时带 module / method / payload', () => {
    void invokeModuleOp('echo-agent.mcp', 'mcp.servers').catch(() => {});
    const command = lastCommand();
    expect(command.InvokeModuleOp.module).toBe('echo-agent.mcp');
    expect(command.InvokeModuleOp.method).toBe('mcp.servers');
    expect(command.InvokeModuleOp.payload).toEqual({});
    expect(pendingModuleOps()).toBe(1);
  });

  it('成功回执按 (module, method) 配对：resolve 并销账', async () => {
    const promise = invokeModuleOp('echo-agent.mcp', 'mcp.servers');
    expect(
      consumeModuleInvokeResult(
        result('echo-agent.mcp', 'mcp.servers', true, { servers: [{ name: 'a' }] }),
      ),
    ).toBe(true);
    await expect(promise).resolves.toEqual({ servers: [{ name: 'a' }] });
    expect(pendingModuleOps()).toBe(0);
  });

  it('失败回执：当场 reject，原因是 Core / 模块给的原文', async () => {
    const promise = invokeModuleOp('echo-agent.mcp', 'mcp.servers.set', { servers: [] });
    expect(
      consumeModuleInvokeResult(
        result('echo-agent.mcp', 'mcp.servers.set', false, null, 'mcp_bad_config: 重复'),
      ),
    ).toBe(true);
    await expect(promise).rejects.toThrow('mcp_bad_config: 重复');
    expect(pendingModuleOps()).toBe(0);
  });

  it('同一 (module, method) 的并发调用按 FIFO 配对（先发先回）', async () => {
    const first = invokeModuleOp('echo-agent.mcp', 'mcp.servers');
    const second = invokeModuleOp('echo-agent.mcp', 'mcp.servers');
    expect(pendingModuleOps()).toBe(2);

    // 第一笔回执必须先销掉第一笔。
    consumeModuleInvokeResult(result('echo-agent.mcp', 'mcp.servers', true, { tag: 'first' }));
    await expect(first).resolves.toEqual({ tag: 'first' });
    expect(pendingModuleOps()).toBe(1);

    consumeModuleInvokeResult(result('echo-agent.mcp', 'mcp.servers', true, { tag: 'second' }));
    await expect(second).resolves.toEqual({ tag: 'second' });
    expect(pendingModuleOps()).toBe(0);
  });

  it('不同 method 的调用互不干扰', async () => {
    const list = invokeModuleOp('echo-agent.mcp', 'mcp.servers');
    const save = invokeModuleOp('echo-agent.mcp', 'mcp.servers.set', { servers: [] });
    // 后发的先回：只该 resolve 它那一条。
    expect(
      consumeModuleInvokeResult(result('echo-agent.mcp', 'mcp.servers.set', true, { saved: true })),
    ).toBe(true);
    await expect(save).resolves.toEqual({ saved: true });
    expect(pendingModuleOps()).toBe(1);

    consumeModuleInvokeResult(result('echo-agent.mcp', 'mcp.servers', true, { servers: [] }));
    await expect(list).resolves.toEqual({ servers: [] });
  });

  it('陌生回执不被认领（别的窗口 / 已超时放弃的调用）', () => {
    void invokeModuleOp('echo-agent.mcp', 'mcp.servers').catch(() => {});
    expect(consumeModuleInvokeResult(result('echo-agent.other', 'mcp.servers', true, {}))).toBe(
      false,
    );
    expect(consumeModuleInvokeResult(result('echo-agent.mcp', 'mcp.other', true, {}))).toBe(false);
    expect(consumeModuleInvokeResult(result('echo-agent.mcp', 'mcp.servers', true, {}))).toBe(true);
  });

  it('非模块回执原样放过（返回 false，交给通用 reducer）', () => {
    expect(consumeModuleInvokeResult({ SessionUpdated: { session: { id: 'a' } } })).toBe(false);
    expect(consumeModuleInvokeResult(null)).toBe(false);
    expect(consumeModuleInvokeResult('nope')).toBe(false);
  });

  it('命令发不出去时立即 reject，不登记等待', async () => {
    sendSucceeds = false;
    await expect(invokeModuleOp('echo-agent.mcp', 'mcp.servers')).rejects.toThrow('未发出');
    expect(pendingModuleOps()).toBe(0);
  });

  it('超时兜底：到点 reject 并销账', async () => {
    const promise = invokeModuleOp('echo-agent.mcp', 'mcp.servers');
    const assertion = expect(promise).rejects.toThrow('超时');
    await vi.advanceTimersByTimeAsync(MODULE_OP_TIMEOUT_MS + 1);
    await assertion;
    expect(pendingModuleOps()).toBe(0);
  });

  it('超时之后到达的迟到回执不被认领', async () => {
    const promise = invokeModuleOp('echo-agent.mcp', 'mcp.servers');
    const assertion = expect(promise).rejects.toThrow('超时');
    await vi.advanceTimersByTimeAsync(MODULE_OP_TIMEOUT_MS + 1);
    await assertion;
    expect(consumeModuleInvokeResult(result('echo-agent.mcp', 'mcp.servers', true, {}))).toBe(
      false,
    );
  });

  it('重置把在飞调用全部 reject（断连时视图挂住 loading 的同款形状）', async () => {
    const first = invokeModuleOp('echo-agent.mcp', 'mcp.servers');
    const second = invokeModuleOp('echo-agent.mcp', 'mcp.servers.set', { servers: [] });
    const a = expect(first).rejects.toThrow('与后端断开');
    const b = expect(second).rejects.toThrow('与后端断开');
    resetModuleOps('与后端断开');
    await a;
    await b;
    expect(pendingModuleOps()).toBe(0);
  });
});
