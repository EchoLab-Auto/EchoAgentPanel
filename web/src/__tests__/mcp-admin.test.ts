//! MCP 管理数据层（mcp-admin.ts）契约：线上形状归一、保存/清除后的重载编排。
//!
//! 重点不在"调了哪个函数"，而在几件线上踩过的事：
//! - 发给 `mcp.servers.set` 的每个 server 必须是模块 `deny_unknown_fields`
//!   认得的完整形状（不能带 `status`，http 不能带 command…）；
//! - 保存后必须**发 `ReloadModules`** 才会生效（不自动 = 用户点了保存没反应）；
//! - 新加的 server 第一次握手来不及连上时，工具要等它 ready 后**再重载一次**
//!   才能进宿主工具表。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { invokeModuleOp, sendCommand } = vi.hoisted(() => ({
  invokeModuleOp: vi.fn(),
  sendCommand: vi.fn(),
}));
vi.mock('../module-ops', () => ({ invokeModuleOp }));
vi.mock('../connection', () => ({ sendCommand }));

import {
  MCP_MODULE_ID,
  MCP_POLL_INTERVAL_MS,
  MCP_RESET_METHOD,
  MCP_SET_METHOD,
  fetchMcpServers,
  normalizeServer,
  reloadMcpServers,
  resetMcpServers,
  saveMcpServers,
  toWireServer,
  type McpServer,
  type McpServerConfig,
} from '../mcp-admin';

function config(partial: Partial<McpServerConfig> = {}): McpServerConfig {
  return {
    name: 'fs',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'pkg'],
    env: {},
    cwd: null,
    url: null,
    headers: {},
    call_timeout_secs: 120,
    enabled: true,
    ...partial,
  };
}

function listResponse(servers: Array<Partial<McpServer>>, override: boolean | null) {
  return { servers, override };
}

beforeEach(() => {
  invokeModuleOp.mockReset();
  sendCommand.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('mcp-admin：归一与上线形状', () => {
  it('缺字段的回执按缺省补齐（stdio / 启用 / 超时 120）', () => {
    const server = normalizeServer({ name: 'fs' });
    expect(server.transport).toBe('stdio');
    expect(server.enabled).toBe(true);
    expect(server.call_timeout_secs).toBe(120);
    expect(server.args).toEqual([]);
    expect(server.env).toEqual({});
    expect(server.status).toBeNull();
  });

  it('status 按模块的四种状态投影（未知名丢弃）', () => {
    expect(normalizeServer({ name: 'a', status: { state: 'ready', tools: 25 } }).status).toEqual({
      state: 'ready',
      tools: 25,
    });
    expect(
      normalizeServer({ name: 'a', status: { state: 'failed', error: 'boom' } }).status,
    ).toEqual({ state: 'failed', error: 'boom' });
    expect(normalizeServer({ name: 'a', status: { state: 'weird' } }).status).toBeNull();
  });

  it('toWireServer：http 清掉 command/args/env/cwd，stdio 清掉 url/headers', () => {
    const http = toWireServer(
      config({
        name: '  web ',
        transport: 'http',
        command: 'npx',
        args: ['x'],
        env: { A: '1' },
        cwd: '/tmp',
        url: ' https://mcp.example/mcp ',
        headers: { Authorization: 'Bearer t' },
      }),
    );
    expect(http).toEqual({
      name: 'web',
      transport: 'http',
      command: null,
      args: [],
      env: {},
      cwd: null,
      url: 'https://mcp.example/mcp',
      headers: { Authorization: 'Bearer t' },
      call_timeout_secs: 120,
      enabled: true,
    });

    const stdio = toWireServer(
      config({
        url: 'https://ignored',
        headers: { 'X-Token': 't' },
        cwd: '  ',
        command: '  npx ',
      }),
    );
    expect(stdio.command).toBe('npx');
    expect(stdio.url).toBeNull();
    expect(stdio.headers).toEqual({});
    expect(stdio.cwd).toBeNull();
    expect(stdio.args).toEqual(['-y', 'pkg']);
  });

  it('归属模块 module：有值原样上线、缺省不带该键（ServerSpec 认它）', () => {
    const wire = toWireServer(config({ module: 'echo-agent.prodoc' }));
    expect(wire.module).toBe('echo-agent.prodoc');
    const plain = toWireServer(config());
    expect('module' in plain).toBe(false);
    // 回执字段读得到（normalizeServer 归一成 string | null）
    expect(normalizeServer({ name: 'prodoc', module: ' echo-agent.prodoc ' }).module).toBe(
      'echo-agent.prodoc',
    );
    expect(normalizeServer({ name: 'fs' }).module).toBeNull();
  });

  it('toWireServer 丢掉 status（模块 deny_unknown_fields 会拒）', () => {
    const wire = toWireServer({ ...config(), status: { state: 'ready', tools: 1 } } as McpServerConfig);
    expect('status' in wire).toBe(false);
  });

  it('call_timeout_secs 非法值回落 120（0 / NaN / 负数）', () => {
    expect(toWireServer(config({ call_timeout_secs: 0 })).call_timeout_secs).toBe(120);
    expect(toWireServer(config({ call_timeout_secs: Number.NaN })).call_timeout_secs).toBe(120);
    expect(toWireServer(config({ call_timeout_secs: 30 })).call_timeout_secs).toBe(30);
  });
});

describe('mcp-admin：读清单', () => {
  it('fetchMcpServers 走 mcp.servers 并按线形状解析', async () => {
    invokeModuleOp.mockResolvedValue(
      listResponse([{ name: 'playwright', status: { state: 'ready', tools: 25 } }], true),
    );
    const list = await fetchMcpServers('core-a');
    expect(invokeModuleOp).toHaveBeenCalledWith(MCP_MODULE_ID, 'mcp.servers', {}, 'core-a');
    expect(list.override).toBe(true);
    expect(list.servers).toHaveLength(1);
    expect(list.servers[0].name).toBe('playwright');
    expect(list.servers[0].status).toEqual({ state: 'ready', tools: 25 });
  });

  it('override 非布尔（旧模块 / 宿主回呼不可用）→ null', async () => {
    invokeModuleOp.mockResolvedValue({ servers: [], override: null });
    expect((await fetchMcpServers(null)).override).toBeNull();
    invokeModuleOp.mockResolvedValue({});
    expect((await fetchMcpServers(null)).override).toBeNull();
  });
});

describe('mcp-admin：保存后的重载编排', () => {
  it('保存 → set → ReloadModules → 再读一份清单', async () => {
    invokeModuleOp.mockImplementation(async (_module: string, method: string) => {
      if (method === MCP_SET_METHOD) return { saved: true };
      return listResponse([{ name: 'fs', status: { state: 'ready', tools: 2 } }], true);
    });
    const progress: string[] = [];
    const list = await saveMcpServers(null, [config()], (m) => progress.push(m));
    expect(invokeModuleOp).toHaveBeenCalledWith(
      MCP_MODULE_ID,
      MCP_SET_METHOD,
      { servers: [toWireServer(config())] },
      null,
    );
    expect(sendCommand).toHaveBeenCalledWith('ReloadModules', undefined);
    expect(sendCommand).toHaveBeenCalledTimes(1);
    expect(list.servers[0].status).toEqual({ state: 'ready', tools: 2 });
    expect(progress.some((m) => m.includes('重载'))).toBe(true);
  });

  it('重载窗口里 mcp.servers 报错（模块重启中）→ 继续轮询直到答话', async () => {
    vi.useFakeTimers();
    let listCalls = 0;
    invokeModuleOp.mockImplementation(async (_module: string, method: string) => {
      if (method === MCP_SET_METHOD) return { saved: true };
      listCalls += 1;
      if (listCalls === 1) throw new Error('模块 echo-agent.mcp 未挂载');
      return listResponse([{ name: 'fs', status: { state: 'ready', tools: 2 } }], true);
    });
    const promise = saveMcpServers(null, [config()]);
    await vi.advanceTimersByTimeAsync(MCP_POLL_INTERVAL_MS);
    const list = await promise;
    expect(listCalls).toBe(2);
    expect(list.servers[0].status?.state).toBe('ready');
  });

  it('新 server 握手时还在 connecting：等它 ready 后再重载一次', async () => {
    vi.useFakeTimers();
    let listCalls = 0;
    invokeModuleOp.mockImplementation(async (_module: string, method: string) => {
      if (method === MCP_SET_METHOD) return { saved: true };
      listCalls += 1;
      // ① 重载完立刻读：还是 connecting；② 500ms 后：ready
      const state = listCalls === 1 ? 'connecting' : 'ready';
      return listResponse([{ name: 'pw', status: { state, tools: 25 } }], true);
    });
    const promise = saveMcpServers(null, [config({ name: 'pw' })]);
    await vi.advanceTimersByTimeAsync(MCP_POLL_INTERVAL_MS);
    const list = await promise;
    expect(listCalls).toBeGreaterThanOrEqual(3);
    // 两次 ReloadModules：保存后一次 + 等到 ready 后再补一次
    expect(sendCommand.mock.calls.filter(([cmd]) => cmd === 'ReloadModules')).toHaveLength(2);
    expect(list.servers[0].status?.state).toBe('ready');
  });

  it('一直 connecting 到超时：不再重载（最多一次），返回最后的快照', async () => {
    vi.useFakeTimers();
    invokeModuleOp.mockImplementation(async (_module: string, method: string) => {
      if (method === MCP_SET_METHOD) return { saved: true };
      return listResponse([{ name: 'slow', status: { state: 'connecting' } }], true);
    });
    const promise = saveMcpServers(null, [config({ name: 'slow' })]);
    await vi.advanceTimersByTimeAsync(30_000);
    const list = await promise;
    expect(list.servers[0].status?.state).toBe('connecting');
    expect(sendCommand.mock.calls.filter(([cmd]) => cmd === 'ReloadModules')).toHaveLength(1);
  });

  it('set 失败（模块校验拒）→ 抛错，不发 ReloadModules、不轮询', async () => {
    invokeModuleOp.mockRejectedValue(new Error('mcp_bad_config: 重名'));
    await expect(saveMcpServers(null, [config()])).rejects.toThrow('mcp_bad_config');
    expect(sendCommand).not.toHaveBeenCalled();
  });

  it('重载后一直等不到模块答话 → 抛可读错误', async () => {
    vi.useFakeTimers();
    invokeModuleOp.mockImplementation(async (_module: string, method: string) => {
      if (method === MCP_SET_METHOD) return { saved: true };
      throw new Error('模块未挂载');
    });
    const promise = saveMcpServers(null, [config()]);
    const assertion = expect(promise).rejects.toThrow('等不到 MCP 模块就绪');
    await vi.advanceTimersByTimeAsync(21_000);
    await assertion;
  });
});

describe('mcp-admin：复位与手动重载', () => {
  it('resetMcpServers 走 mcp.servers.reset 后同样重载', async () => {
    invokeModuleOp.mockImplementation(async (_module: string, method: string) => {
      if (method === MCP_RESET_METHOD) return { cleared: true };
      return listResponse([{ name: 'fs', status: { state: 'ready', tools: 2 } }], false);
    });
    const list = await resetMcpServers(null);
    expect(invokeModuleOp).toHaveBeenCalledWith(MCP_MODULE_ID, MCP_RESET_METHOD, {}, null);
    expect(sendCommand).toHaveBeenCalledWith('ReloadModules', undefined);
    expect(list.override).toBe(false);
  });

  it('reloadMcpServers：只发 ReloadModules 再读清单', async () => {
    invokeModuleOp.mockResolvedValue(listResponse([], false));
    const list = await reloadMcpServers('core-a');
    expect(sendCommand).toHaveBeenCalledWith('ReloadModules', 'core-a');
    expect(list.servers).toEqual([]);
  });

  it('reloadMcpServers 等不到就绪 → 抛错', async () => {
    vi.useFakeTimers();
    invokeModuleOp.mockRejectedValue(new Error('模块未挂载'));
    const promise = reloadMcpServers(null);
    const assertion = expect(promise).rejects.toThrow('等不到 MCP 模块就绪');
    await vi.advanceTimersByTimeAsync(21_000);
    await assertion;
  });
});
