import { expect, expectTypeOf, it, vi } from 'vitest';
import type { BackendEvent } from '../protocol.generated';
import { consumeServiceResult, invokeService, type ServiceInvokeResult } from '../panel-services';
import { consumeModuleInvokeResult, invokeModuleOp, type ModuleInvokeResult } from '../module-ops';

const send = vi.hoisted(() => vi.fn((_command: { InvokeService: { request_id: string } }) => true));
vi.mock('../connection', () => ({ sendCommand: send }));

type Service = Extract<BackendEvent, { ServiceInvokeResult: unknown }>['ServiceInvokeResult'];
type Module = Extract<BackendEvent, { ModuleInvokeResult: unknown }>['ModuleInvokeResult'];

it('服务回执只增加可选 core，缺省 error 时仍按 request_id 返回兜底错误', async () => {
  expectTypeOf<ServiceInvokeResult['ServiceInvokeResult']>()
    .toEqualTypeOf<Service & { core?: string | null }>();
  const pending = invokeService('sessions', 'list');
  const [{ InvokeService: { request_id } }] = send.mock.lastCall!;
  const frame: ServiceInvokeResult = {
    ServiceInvokeResult: {
      service: 'sessions', method: 'list', request_id, ok: false, data: null, core: 'remote',
    },
  };
  expect(consumeServiceResult(frame)).toBe(true);
  await expect(pending).rejects.toThrow('面板服务 sessions.list 失败（Core 未给出原因）');
});

it('模块回执沿用生成载荷，error 为 null 时仍返回兜底错误', async () => {
  expectTypeOf<ModuleInvokeResult['ModuleInvokeResult']>().toEqualTypeOf<Module>();
  const pending = invokeModuleOp('mcp', 'servers');
  const frame: ModuleInvokeResult = {
    ModuleInvokeResult: { module: 'mcp', method: 'servers', ok: false, data: null, error: null },
  };
  expect(consumeModuleInvokeResult(frame)).toBe(true);
  await expect(pending).rejects.toThrow('模块调用 mcp.servers 失败（Core 未给出原因）');
});
