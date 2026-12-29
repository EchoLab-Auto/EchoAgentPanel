//! MCP 服务器管理（设置 → 工具 → 「MCP 服务器」区的数据层）。
//!
//! ## 三条通道
//!
//! | 动作 | 通道 |
//! |---|---|
//! | 读清单 + 状态 | `InvokeModuleOp` → `echo-agent.mcp` 的 `mcp.servers` |
//! | 写 / 清覆盖层 | `InvokeModuleOp` → `mcp.servers.set` / `mcp.servers.reset`（模块经宿主 `config` 服务落盘） |
//! | 生效 | `ReloadModules` 命令（宿主重读配置 → 热替换 mcp 模块 → 刷新人格工具表） |
//!
//! ## 保存后的编排（`applyServers`）
//!
//! 1. 发 `ReloadModules`，轮询 `mcp.servers` 直到模块重新答话（重载窗口里模块
//!    未就绪，`InvokeModuleOp` 会回「未挂载/未声明方法」——重试即可）。
//! 2. 如果还有启用的 server 停在「正在连接」，继续轮询到它落定（ready / failed）
//!    或超时：新加的 server（没有缓存）第一次握手常来不及在预算内连上，它的
//!    工具此刻**还不在**宿主那份工具表快照里。
//! 3. 若等待期间有 server 变成 ready（比刚重载时多）→ **再发一次** `ReloadModules`
//!    把新工具带进 persona；否则到此为止。
//!
//! 调用方拿到最终清单后应再向 Core 要一次 `RequestToolsList`（工具列表变了）。

import { sendCommand } from './connection';
import { invokeModuleOp } from './module-ops';

/** 模块 id（`module.toml` / 模块清单同一口径）。 */
export const MCP_MODULE_ID = 'echo-agent.mcp';
/** 方法名（模块侧 `admin.rs` 的常量，两边必须一字不差）。 */
export const MCP_LIST_METHOD = 'mcp.servers';
export const MCP_SET_METHOD = 'mcp.servers.set';
export const MCP_RESET_METHOD = 'mcp.servers.reset';

/** 传输方式（与 `config.rs` 的 `TransportKind` 线格式一致）。 */
export type McpTransport = 'stdio' | 'http';

/** 一个 MCP server 的配置（与模块侧 `ServerSpec` 的线格式一一对应）。 */
export interface McpServerConfig {
  name: string;
  /**
   * 归属模块 id（`modules.toml` 里 server 配的 `module`）：有值 = 它的工具随
   * 该模块在智能体里的勾选生效（面板不给独立开关）。面板表单不改它，只原样
   * 保留。
   */
  module?: string | null;
  transport: McpTransport;
  command: string | null;
  args: string[];
  env: Record<string, string>;
  cwd: string | null;
  url: string | null;
  headers: Record<string, string>;
  call_timeout_secs: number;
  enabled: boolean;
}

/** 一个 server 的实时连接状态（模块侧 `ServerStatus` 的投影）。 */
export interface McpServerStatus {
  state: 'idle' | 'connecting' | 'ready' | 'failed';
  tools?: number;
  note?: string | null;
  error?: string | null;
}

/** 清单条目 = 配置 + 状态（停用的 server 没有状态 → `null`）。 */
export interface McpServer extends McpServerConfig {
  status?: McpServerStatus | null;
}

/** `mcp.servers` 的回执形状。`override`：覆盖层里有没有 `servers` 键（无法确认时 `null`）。 */
export interface McpServerList {
  servers: McpServer[];
  override: boolean | null;
}

/** 重载后等「模块重新答话」的轮询窗口。 */
export const MCP_RELOAD_TIMEOUT_MS = 20_000;
/** 等「正在连接」的 server 落定的窗口。 */
export const MCP_SETTLE_TIMEOUT_MS = 20_000;
/** 轮询间隔。 */
export const MCP_POLL_INTERVAL_MS = 500;

export type McpProgress = (message: string) => void;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function stringRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (typeof item === 'string') out[key] = item;
  }
  return out;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function normalizeStatus(value: unknown): McpServerStatus | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const state = raw.state;
  if (state !== 'idle' && state !== 'connecting' && state !== 'ready' && state !== 'failed') {
    return null;
  }
  const status: McpServerStatus = { state };
  if (typeof raw.tools === 'number') status.tools = raw.tools;
  if (typeof raw.note === 'string') status.note = raw.note;
  if (typeof raw.error === 'string') status.error = raw.error;
  return status;
}

/** 模块回执 → 内部形状（缺字段的按缺省补齐：旧版模块 / 手写覆盖层都可能省字段）。 */
export function normalizeServer(value: unknown): McpServer {
  const raw =
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const transport: McpTransport = raw.transport === 'http' ? 'http' : 'stdio';
  return {
    name: typeof raw.name === 'string' ? raw.name : '',
    module: typeof raw.module === 'string' && raw.module.trim() ? raw.module.trim() : null,
    transport,
    command: typeof raw.command === 'string' ? raw.command : null,
    args: stringArray(raw.args),
    env: stringRecord(raw.env),
    cwd: typeof raw.cwd === 'string' ? raw.cwd : null,
    url: typeof raw.url === 'string' ? raw.url : null,
    headers: stringRecord(raw.headers),
    call_timeout_secs:
      typeof raw.call_timeout_secs === 'number' && Number.isFinite(raw.call_timeout_secs)
        ? raw.call_timeout_secs
        : 120,
    enabled: raw.enabled !== false,
    status: normalizeStatus(raw.status),
  };
}

/**
 * 面板形状 → 上线形状（`mcp.servers.set` 的 `servers` 数组元素）。
 *
 * 丢掉 `status`（`ServerSpec` 有 `deny_unknown_fields`，多带一个键整份被拒），
 * 并按传输方式把无关字段清干净：stdio 不带 url/headers，http 不带
 * command/args/env/cwd——模块的 `validate()` 会把「http 配了 command」当成
 * 配置错误（不是警告），面板不该把表单里的残留字段送过去。
 */
export function toWireServer(server: McpServerConfig): McpServerConfig {
  const name = server.name.trim();
  const rawTimeout = Number(server.call_timeout_secs);
  const timeout =
    Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.max(1, Math.round(rawTimeout)) : 120;
  // `module` 只在有值时带上：空/缺省 = 不归属任何模块（ServerSpec 有
  // deny_unknown_fields，`null` 会被当成未知形状拒掉与否取决于 serde —— 省掉最稳）。
  const owner = typeof server.module === 'string' ? server.module.trim() : '';
  const ownerField = owner ? { module: owner } : {};
  if (server.transport === 'http') {
    return {
      name,
      ...ownerField,
      transport: 'http',
      command: null,
      args: [],
      env: {},
      cwd: null,
      url: (server.url ?? '').trim(),
      headers: { ...server.headers },
      call_timeout_secs: timeout,
      enabled: server.enabled,
    };
  }
  const cwd = server.cwd?.trim();
  return {
    name,
    ...ownerField,
    transport: 'stdio',
    command: (server.command ?? '').trim(),
    args: [...server.args],
    env: { ...server.env },
    cwd: cwd ? cwd : null,
    url: null,
    headers: {},
    call_timeout_secs: timeout,
    enabled: server.enabled,
  };
}

/** 读清单与状态。 */
export async function fetchMcpServers(core?: string | null): Promise<McpServerList> {
  const raw = await invokeModuleOp<unknown>(MCP_MODULE_ID, MCP_LIST_METHOD, {}, core);
  const data =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const servers = Array.isArray(data.servers) ? data.servers.map(normalizeServer) : [];
  return {
    servers,
    override: typeof data.override === 'boolean' ? data.override : null,
  };
}

/** 轮询到有一次成功读取为止；整个窗口都没有 → `null`。 */
async function pollList(
  core: string | null | undefined,
  timeoutMs: number,
): Promise<McpServerList | null> {
  const attempts = Math.max(1, Math.ceil(timeoutMs / MCP_POLL_INTERVAL_MS));
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await fetchMcpServers(core);
    } catch {
      // 重载窗口里模块未就绪（或还没声明方法）——等下一拍再问。
    }
    await sleep(MCP_POLL_INTERVAL_MS);
  }
  return null;
}

function isUnsettled(server: McpServer): boolean {
  if (!server.enabled) return false;
  if (!server.status) return true;
  return server.status.state === 'connecting' || server.status.state === 'idle';
}

function readyCount(list: McpServerList): number {
  return list.servers.filter((server) => server.enabled && server.status?.state === 'ready')
    .length;
}

/**
 * 保存（`mcp.servers.set`）后走一遍重载编排，返回最终清单。
 */
export async function saveMcpServers(
  core: string | null | undefined,
  servers: McpServerConfig[],
  onProgress?: McpProgress,
): Promise<McpServerList> {
  onProgress?.('正在保存配置…');
  await invokeModuleOp<unknown>(
    MCP_MODULE_ID,
    MCP_SET_METHOD,
    { servers: servers.map(toWireServer) },
    core,
  );
  return applyServers(core, onProgress);
}

/** 清除用户覆盖层（`mcp.servers.reset`）后走一遍重载编排。 */
export async function resetMcpServers(
  core: string | null | undefined,
  onProgress?: McpProgress,
): Promise<McpServerList> {
  onProgress?.('正在清除面板保存的配置…');
  await invokeModuleOp<unknown>(MCP_MODULE_ID, MCP_RESET_METHOD, {}, core);
  return applyServers(core, onProgress);
}

/** 只重载（手动「重载」按钮）：读 `modules.toml` + 覆盖层后重建。 */
export async function reloadMcpServers(
  core: string | null | undefined,
  onProgress?: McpProgress,
): Promise<McpServerList> {
  onProgress?.('正在重载 MCP 模块…');
  sendCommand('ReloadModules', core ?? undefined);
  const list = await pollList(core, MCP_RELOAD_TIMEOUT_MS);
  if (!list) {
    throw new Error('重载后等不到 MCP 模块就绪（见设置 → 模块 / 日志里的重载回执）');
  }
  return list;
}

/**
 * 写配置之后的生效编排：重载 → 等模块答话 → 等「正在连接」的 server 落定 →
 * 如果期间新增了就绪的 server 再重载一次（把新工具带进宿主工具表）。
 */
async function applyServers(
  core: string | null | undefined,
  onProgress?: McpProgress,
): Promise<McpServerList> {
  onProgress?.('正在重载 MCP 模块…');
  sendCommand('ReloadModules', core ?? undefined);
  let latest = await pollList(core, MCP_RELOAD_TIMEOUT_MS);
  if (!latest) {
    throw new Error(
      '已写入配置，但重载后等不到 MCP 模块就绪（见设置 → 模块 / 日志里的重载回执）',
    );
  }
  if (!latest.servers.some(isUnsettled)) return latest;
  const firstReady = readyCount(latest);

  onProgress?.('等待 MCP 服务器连接…');
  const attempts = Math.max(1, Math.ceil(MCP_SETTLE_TIMEOUT_MS / MCP_POLL_INTERVAL_MS));
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    await sleep(MCP_POLL_INTERVAL_MS);
    try {
      latest = await fetchMcpServers(core);
    } catch {
      continue;
    }
    if (!latest.servers.some(isUnsettled)) break;
  }

  // 等待期间有新 server 变成 ready：它的工具是重载**之后**才进模块工具表的
  //（新 server 没有缓存，第一次握手常见来不及在预算内连上），宿主那份快照
  // 还是旧的 → 再重载一次带上。没有新增就绪的就不必再折腾（避免无谓重启）。
  if (readyCount(latest) > firstReady) {
    onProgress?.('正在刷新工具表…');
    sendCommand('ReloadModules', core ?? undefined);
    const again = await pollList(core, MCP_RELOAD_TIMEOUT_MS);
    if (again) latest = again;
  }
  return latest;
}
