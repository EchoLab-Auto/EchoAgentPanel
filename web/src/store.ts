//! 全局响应式单例 store。
//!
//! state.ts 的 reduce 在 ~30 个事件分支里原地深变异状态；Vue 3 的 proxy
//! 响应式原生支持这些变异（含 delete 与索引赋值），因此 reducer 逐字复用，
//! 无需 React 时代的浅拷贝 hack。

import { reactive } from 'vue';
import { initialState, reduce, type AppState } from './state';
import type { BackendEvent } from './protocol';
import { resolvePendingEvent } from './pending';
import { consumeServiceResult } from './panel-services';
import { consumeModuleInvokeResult } from './module-ops';
import type { SessionInfo, TeamInfo } from './protocol';

export const state = reactive(initialState()) as AppState;

/**
 * 学习"上游名 → 运行区域"（载荷内建 node_id/region_name）。
 * 区域 id 用 NodeId（稳定）；展示名缺省回落上游名。这是 Panel 的
 * 区域注册表——agent 的「运行区域」即其 core 对应的区域。
 */
function learnRegion(core: string | null, nodeId: unknown, regionName: unknown): void {
  if (!core) return;
  const prev = state.regions[core];
  const id = typeof nodeId === 'string' && nodeId ? nodeId : (prev?.id ?? core);
  const name =
    typeof regionName === 'string' && regionName ? regionName : (prev?.name ?? core);
  state.regions[core] = { id, name };
}

export function dispatch(event: BackendEvent, core: string | null = null, entry?: string): void {
  // 请求-响应跟踪：响应事件到达即销账（各视图加载态，见 pending.ts）。
  // 带 core 传入，多上游下只销目标 core 相同的登记。
  resolvePendingEvent(event, core);
  // 面板服务回执（`InvokeService` → `ServiceInvokeResult`）：按 `request_id`
  // 配对（见 panel-services.ts）。命中即**消费掉**——返回值归调用方解释，
  // 壳不该把它塞进任何 `state` 字段（那是模块的数据，壳不认识）。
  // 未命中（别的窗口发起的 / 已超时放弃的）也返回 false，继续走下面的注入
  // 与 reducer：那条分支对未知事件是忽略，不会出错。
  if (consumeServiceResult(event)) return;
  // 模块方法回执（`InvokeModuleOp` → `ModuleInvokeResult`）：按 (module, method)
  // 配对（见 module-ops.ts）。与上面那条一样：命中即消费掉，不落进 state。
  if (consumeModuleInvokeResult(event)) return;
  // 多上游聚合视图：会话事件注入来源 core（复合键第三维度，防止
  // A/B 两 Core 上同名会话（如各自的 local:tui）互相覆盖）。
  if (core && 'SessionUpdated' in (event as object)) {
    const e = (event as { SessionUpdated: { session: SessionInfo & { core?: string | null } } })
      .SessionUpdated;
    e.session.core = core;
    learnRegion(core, e.session.node_id, e.session.region_name);
  }
  // 多上游聚合视图：人格（TeamInfo）同样注入来源 core——人格身份是
  // (core, id)，不标注就无法把"选中的 agent"路由回它所属的 core，
  // 会出现把 A core 的 default 发给 B core →「智能体 default 不存在」。
  if (core && 'TeamsList' in (event as object)) {
    const e = (event as { TeamsList: { teams: TeamInfo[] } }).TeamsList;
    for (const t of e.teams) {
      t.core = core;
      learnRegion(core, t.node_id, t.region_name);
    }
  }
  // Shell 事件：会话 id 是 per-core 的 `sh-{seq}`（每个 core 都从 sh-1 起），
  // 必须给会话/列表条目注入 core，否则终端输出会串到另一个 core。
  if (core && 'ShellSessionStarted' in (event as object)) {
    const e = (event as { ShellSessionStarted: { session: { core?: string | null } } })
      .ShellSessionStarted;
    e.session.core = core;
  }
  if (core && 'ShellSessionsList' in (event as object)) {
    const e = (event as { ShellSessionsList: { sessions: Array<{ core?: string | null }> } })
      .ShellSessionsList;
    for (const s of e.sessions) s.core = core;
  }
  // 让 reducer 的 team/session 过滤、复合键与管理面归属都能区分来源 core：
  // 给**任何对象载荷**注入 core（单上游无信封时不注入）。这样 team_id /
  // session_id 事件、以及 ApiConfigUpdated/SkillsList/FederationStatus 等
  // 无 team/session 的管理事件都能带上归属 core。
  if (core) {
    const body = Object.values(event as unknown as Record<string, unknown>)[0];
    if (body && typeof body === 'object') {
      (body as Record<string, unknown>).core = core;
      const b = body as { node_id?: unknown; region_name?: unknown };
      if (typeof b.node_id === 'string' || typeof b.region_name === 'string') {
        learnRegion(core, b.node_id, b.region_name);
      }
    }
  }
  reduce(state, event, entry);
}
