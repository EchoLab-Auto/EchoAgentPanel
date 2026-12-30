//! 通用模块调用（`InvokeModuleOp`）：按 `(module, method)` 配对回执。
//!
//! ## 为什么另起一份配对表（不复用 `panel-services.ts`）
//!
//! 那条通道靠 `request_id` 配对（前端生成、Core 原样回显）——两个并发调用
//! 互不干扰。`InvokeModuleOp` 的回执 `ModuleInvokeResult` **没有 request_id**：
//! 只有 `module` + `method` 回显（模块自己不知道谁在问）。所以配对键只能是
//! `(module, method)`，同一对上的并发调用排 **FIFO 队列**、按回执到达顺序销账。
//!
//! 为什么不把上行 Core 名也放进键：中继只在**多上游**时给事件加壳（单上游
//! 原样透传），而 `sendCommand` 在单上游下也可能解析出一个 Core 名并加壳——
//! 同一个 Core 的「发送侧键」与「回执侧键」对不上。宁可键里不带 Core：
//! 同一对 `(module, method)` 同时只有本窗口在调（设置页同一时刻只管理一个
//! 目标节点），FIFO 足够；多窗口各自配对，别家的回执落不到我的队列里。
//!
//! ## 失败即失败
//!
//! Core 对每条 `InvokeModuleOp` 都必回一条 `ModuleInvokeResult`（模块未挂载 /
//! 未声明方法 / 执行失败都带 `error`）。超时只覆盖「命令根本没发出去」与
//! 「连接断了」两种；发送被拒（多上游下解析不出目标）当场失败，不登记等待
//! ——否则调用方要白等一整个超时窗口（`panel-services.ts` 的同一条教训）。

import { sendCommand } from './connection';
import type { BackendEvent } from './protocol';

type ModuleResultPayload = Extract<BackendEvent, { ModuleInvokeResult: unknown }>['ModuleInvokeResult'];

export interface ModuleInvokeResult {
  ModuleInvokeResult: ModuleResultPayload;
}

/** 等待中的调用。 */
interface PendingCall {
  resolve: (data: unknown) => void;
  reject: (error: Error) => void;
  timer: number;
}

/**
 * 超时窗口。
 *
 * 比面板服务那条（15s）长：模块方法里可能有宿主回呼（`mcp.servers` 要调一次
 * `config.get`，模块侧给它 10 秒上限），给一整轮留足余量。
 */
export const MODULE_OP_TIMEOUT_MS = 30_000;

/** `(module, method)` → 等待回执的 FIFO 队列。 */
const queues = new Map<string, PendingCall[]>();

function queueKey(module: string, method: string): string {
  return `${module}\u0000${method}`;
}

/** 在飞调用总数（诊断 / 测试用）。 */
export function pendingModuleOps(): number {
  let total = 0;
  for (const queue of queues.values()) total += queue.length;
  return total;
}

function dequeue(key: string, call: PendingCall): void {
  const queue = queues.get(key);
  if (!queue) return;
  const index = queue.indexOf(call);
  if (index >= 0) queue.splice(index, 1);
  if (queue.length === 0) queues.delete(key);
}

/**
 * 调用一个模块方法（`InvokeModuleOp`）。
 *
 * 返回值是回执的 `data`（形状由模块约定）；失败（`ok: false`）抛 `Error`，
 * `message` 就是 Core / 模块给的可读原因。
 */
export function invokeModuleOp<T = unknown>(
  module: string,
  method: string,
  payload: Record<string, unknown> = {},
  targetCore?: string | null,
): Promise<T> {
  const key = queueKey(module, method);
  return new Promise<T>((resolve, reject) => {
    const call: PendingCall = {
      resolve: (data) => {
        window.clearTimeout(call.timer);
        resolve(data as T);
      },
      reject: (error) => {
        window.clearTimeout(call.timer);
        reject(error);
      },
      timer: 0,
    };
    call.timer = window.setTimeout(() => {
      dequeue(key, call);
      reject(
        new Error(
          `模块调用 ${module}.${method} 超时（${MODULE_OP_TIMEOUT_MS / 1000}s 未收到回执；` +
            `Core 对每条调用都必回，超时通常意味着命令没发出去或连接已断）`,
        ),
      );
    }, MODULE_OP_TIMEOUT_MS);
    const queue = queues.get(key) ?? [];
    queue.push(call);
    queues.set(key, queue);

    const sent = sendCommand(
      { InvokeModuleOp: { module, method, payload } },
      targetCore ?? undefined,
    );
    if (!sent) {
      // 拒发（多上游下解析不出目标 core / 未连接）：当场失败，不登记等待。
      dequeue(key, call);
      call.reject(
        new Error(`模块调用 ${module}.${method} 未发出（连接未就绪或目标 Core 无法解析）`),
      );
    }
  });
}

/**
 * 认领一帧模块调用回执。
 *
 * 返回 `true` = 本帧是**本窗口某一笔等待**的回执并已消化（调用方不要继续
 * 送进通用 reducer）；`false` = 不是（别的窗口的、或已经超时放弃的调用）。
 */
export function consumeModuleInvokeResult(event: unknown): boolean {
  const frame = event as ModuleInvokeResult | undefined;
  const result = frame?.ModuleInvokeResult;
  if (!result || typeof result.module !== 'string' || typeof result.method !== 'string') {
    return false;
  }
  const key = queueKey(result.module, result.method);
  const queue = queues.get(key);
  if (!queue || queue.length === 0) return false;
  const call = queue.shift()!;
  if (queue.length === 0) queues.delete(key);
  if (result.ok) {
    call.resolve(result.data);
  } else {
    call.reject(
      new Error(
        result.error ??
          `模块调用 ${result.module}.${result.method} 失败（Core 未给出原因）`,
      ),
    );
  }
  return true;
}

/**
 * 丢弃全部在飞调用（断连时调用）。
 *
 * 全部 reject 而不是静默清空：调用方的 `await` 会挂住，视图的 loading 就永远
 * 收不掉。
 */
export function resetModuleOps(reason = '连接已重置'): void {
  for (const [key, queue] of queues) {
    for (const call of queue) {
      window.clearTimeout(call.timer);
      call.reject(new Error(`模块调用已取消（${reason}）`));
    }
    queues.delete(key);
  }
}
