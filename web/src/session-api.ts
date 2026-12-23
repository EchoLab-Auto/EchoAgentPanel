//! **当前会话真正生效的** API profile（单一解析口径）。
//!
//! 解析顺序与 Core 完全一致（会话级覆盖 → persona 引用 → 全局激活 → 顶层默认）：
//!
//!   ① 会话级覆盖 `sessionOverrideOf(state, sessionId, core)`
//!      （按来源 Core 分桶，见 `AppState.sessionApiOverridesByCore`；Core 侧
//!      `set_session_provider`）
//!   ② 目标 agent 的 `[agent.teams.*].api_profile`
//!      （Core `apply_named_profile`：把该 profile 的 provider/model **合入**
//!      这个 persona 自己的顶层字段，只影响该 agent 的会话）
//!   ③ 全局 `active_api`（`[agent].active_api`，`apply_active_profile`）
//!   ④ 都没有 → 顶层默认配置（`[agent].provider` / `[agent].model`）
//!
//! ## 为什么必须只有一处实现
//!
//! 这个解析曾经在徽标里漏了第 ② 层（2026-10 用户报障）：切到 `api_profile`
//! 与全局 `active_api` 不同的 agent 时，**入口行卡片写着 `deepseek-flash`、
//! 徽标却仍显示 `kimi / k3.1-pro`**——同一个界面对"这条回答用哪个 API"给了
//! 两个互相矛盾的答案。现在状态行与侧栏卡片共用本模块，不可能再打架。

import type { AppState } from './state';

export interface EffectiveSessionApi {
  /** profile 名（空 = 没有任何 profile 生效，走顶层默认配置）。 */
  name: string;
  /** 来源说明（"本会话覆盖" / "本会话（跟随 agent 默认）" / "agent「X」" / "全局激活" / "顶层默认配置"）。 */
  scope: string;
  /** 展示文本 `provider / model`（取不到时为空串）。 */
  label: string;
  /**
   * 生效的 provider / model 单值。
   *
   * `label` 是给"能放下斜杠"的徽标用的（状态行、会话卡片）；需要单独显示
   * 模型名时用这两个字段，不要去解析 `label` 的分隔符——provider 里本身
   * 可能含斜杠（`third-party/openai`），切分会切歪。
   */
  provider: string;
  model: string;
  /**
   * 该会话是否有**显式**的会话级决定（覆盖某 profile，或明确要求跟随默认）。
   *
   * 与 `name` 的区别：`name` 是"最终生效的 profile"，`explicit` 是"用户在
   * 这一层表过态"。后者用于两件事：选择器高亮当前层级、以及说明"你改了
   * 全局/agent 设置但这条会话不跟随"。
   */
  explicit: boolean;
  /**
   * 是否存在**实际生效的独立指定**（会话级 profile 非空）。
   *
   * 与 `explicit` 区分：用户点过「跟随」时 `explicit=true` 但 `hasOverride=false`。
   * 列表徽标只能看这个字段，否则「已取消覆盖」仍会显示成「固定使用某模型」。
   */
  hasOverride: boolean;
}

/**
 * 某台 Core 的会话级覆盖表（`session_id → profile`）。没有该 core 的数据 = 空表。
 *
 * ## 为什么按 core 分桶
 *
 * Core 下发的 `SessionApiOverrides` 是**进程级快照**（`team_id: null`），语义是
 * "我这台 Core 上的全部覆盖"。面板同时连着多台上游时每台各发一份，而这条事件
 * 在 reducer 里是"整体替换"——用一张扁平表就变成"后到的那台把先到的抹掉"。
 *
 * 实测（2026-12）：`core` 发 2 条、`docker-bin` 发 0 条且稳定晚约 45ms，于是
 * 面板每次刷新都落到"没有任何会话级覆盖"，状态行回落成 persona 值，而 Core
 * 仍在按覆盖路由（用户报障原话：「我 panel 上看到的和实际使用的 api 不同」）。
 *
 * ## key 的约定
 *
 * 外层 key 是 Core 名；**单上游无信封时为空串**。调用方传 `null` 即命中空串桶，
 * 与分桶之前的行为等价（那时全局只有一张表）。
 */
export function overridesForCore(
  state: AppState,
  core: string | null | undefined,
): Record<string, string> {
  return state.sessionApiOverridesByCore?.[core ?? ''] ?? {};
}

/**
 * 某台 Core 的供应商池（`active_api` + `profiles`）。没有该 core 的数据 = `null`。
 *
 * `state.api` 只是**管理面 core**（activeRegion）那一台的单值视图——设置页编辑
 * 的就是它。而解析"这条会话用哪个 provider/model"要用**会话所属那台**的池：
 * 多上游下两台的池不同（实测 `core` 有 `opencode go`/`deepseek`/`openai`，
 * `docker-bin` 只有 `deepseek`），拿错池的后果是 profile 名解析不到、静默回落
 * 成另一台的顶层 provider/model——显示出来的 API 与实际路由不符。
 */
export function poolForCore(
  state: AppState,
  core: string | null | undefined,
) {
  return state.apiPoolByCore?.[core ?? ''] ?? null;
}

/** 会话所属 Core 的供应商池；该 Core 池还没到时才回落管理面视图。 */
export function profilesForCore(
  state: AppState,
  core: string | null | undefined,
) {
  return poolForCore(state, core)?.profiles ?? state.api?.profiles ?? [];
}

/**
 * 解析 `供应商[:模型]` 引用（与 Core 的 `echo_defs::api_profile::parse_ref`
 * **同一套规则**，逐条对齐）：
 *
 * ```text
 * "kimi"        → { name: "kimi", model: ""  }   用这条配置当前选中的模型
 * "kimi:k3"     → { name: "kimi", model: "k3" }  临时指定模型，不改配置
 * "kimi:"       → { name: "kimi", model: ""  }   尾部空段等于没写
 * ```
 *
 * **只在第一个冒号处切**：模型名里可能带冒号（`llama3:8b` 这类 Ollama 标签），
 * 而配置名里不会。两侧空白照旧忽略。
 *
 * 为什么要在这里复刻一遍：Core 的 `active_api` / `teams[].api_profile` /
 * 会话覆盖都可能带 `:模型` 段，面板要把它们解析成"哪条配置 + 哪个模型"才能
 * 显示。两边规则不一致的后果是"面板显示 kimi:k3、实际路由 kimi"。
 */
export function parseApiRef(reference: string | null | undefined): { name: string; model: string } {
  const text = (reference ?? '').trim();
  const at = text.indexOf(':');
  if (at < 0) return { name: text, model: '' };
  return {
    name: text.slice(0, at).trim(),
    model: text.slice(at + 1).trim(),
  };
}

/**
 * 某会话在某台 Core 上的覆盖条目。
 *
 * 返回 `undefined` = 从未设过；`''` = 用户明确选择「跟随 agent 默认」；
 * 其它 = 覆盖的 profile 名。三者语义不同，调用方不得把前两者合并。
 */
export function sessionOverrideOf(
  state: AppState,
  sessionId: string | null | undefined,
  core: string | null | undefined,
): string | undefined {
  if (!sessionId) return undefined;
  return overridesForCore(state, core)[sessionId];
}

/**
 * 乐观写入一条覆盖（点选后立刻回显，不等 Core 回推）。
 *
 * 写的是**该 core 的那一桶**，不碰其它 core 的表。Core 的 `SessionApiOverrides`
 * 随后到达时整桶替换，乐观值被权威值覆盖——这正是收敛方向。
 */
export function setSessionOverrideOptimistic(
  state: AppState,
  sessionId: string,
  core: string | null | undefined,
  profile: string,
): void {
  const key = core ?? '';
  const bucket = { ...(state.sessionApiOverridesByCore[key] ?? {}), [sessionId]: profile };
  state.sessionApiOverridesByCore = { ...state.sessionApiOverridesByCore, [key]: bucket };
}

/**
 * 某会话所属的 Core（`null` = 单上游无标注）。
 *
 * 覆盖表、供应商池都按 Core 分，调用方拿它去解析。查不到会话时返回 `null`——
 * 那与"单上游"同义（空串桶），不会读到别人的数据。
 */
export function coreOfSession(state: AppState, sessionId: string | null | undefined): string | null {
  if (!sessionId) return null;
  const matches = state.sessions.filter((item) => item.id === sessionId);
  return (matches.find((item) => item.core === state.activeRegion) ?? matches[0])?.core ?? null;
}

/** 输入区、入口卡片和配置弹层按同一组 (Core, Agent) 定位。 */
export function sessionTeam(state: AppState, teamId: string | null | undefined, core?: string | null) {
  const id = teamId ?? state.activeTeamId ?? state.teams[0]?.id;
  const region = core ?? state.activeRegion ?? null;
  return state.teams.find(t => t.id === id && (t.core ?? null) === region)
    ?? state.teams.find(t => t.id === id) ?? null;
}

/**
 * 解析某会话实际生效的 API。
 *
 * `teamId` 必须由调用方显式给出：它是"这条会话属于哪个 persona"的事实来源。
 * 缺省（null）时才退回 `state.activeTeamId` / 首个 agent——那只是给"还没解析
 * 出归属"的早期渲染兜底，不应作为常规路径。
 *
 * `core` 同样必须显式给出，理由见 [`overridesForCore`]：会话级覆盖表是按
 * 来源 Core 分桶的，传错 core 就会读到另一台机器的覆盖（或读不到）。单上游
 * 部署传 `null` 即可（对应空串桶，与分桶之前行为一致）。
 */
export function effectiveSessionApi(
  state: AppState,
  sessionId: string | null | undefined,
  teamId: string | null | undefined,
  core: string | null | undefined,
): EffectiveSessionApi {
  const api = state.api;
  const team = sessionTeam(state, teamId, core);

  // 会话级条目的三态（2026-12）：键不存在 = 从未设过；
  // `Some('')` = 用户明确选择跟随 agent 默认（显式继承）；`Some(p)` = 覆盖 p。
  // 展示上"从未设过"与"显式继承"落到同一层，但来源文案要能区分——否则用户
  // 点了「跟随」之后看不出自己点过，会以为按钮没生效。
  const entry = sessionOverrideOf(state, sessionId, core);
  const explicit = entry !== undefined;

  // 全局激活项取**该会话所属 core** 的（`poolForCore`），不是管理面那台的：
  // 两台的 `[agent].active_api` 不同（实测 core=openai、docker-bin=deepseek），
  // 用错会显示"本会话走 openai"而实际走 deepseek，或者反过来。
  const globalActive = poolForCore(state, core)?.active_api ?? state.api?.active_api ?? '';

  const resolve = (): { name: string; scope: string } => {
    if (entry) return { name: entry, scope: '本会话覆盖' };
    const persona = team?.api_profile ?? '';
    const personaScope = `agent「${team?.name || team?.id || ''}」`;
    if (explicit) {
      // 显式跟随：最终值还是 agent/全局那层，但来源要说清"你点过跟随"。
      if (persona) return { name: persona, scope: `本会话（跟随 ${personaScope}）` };
      if (globalActive) return { name: globalActive, scope: '本会话（跟随全局激活）' };
      return { name: '', scope: '本会话（跟随顶层默认）' };
    }
    if (persona) return { name: persona, scope: personaScope };
    if (globalActive) return { name: globalActive, scope: '全局激活' };
    return { name: '', scope: '顶层默认配置' };
  };

  const { name, scope } = resolve();
  // profiles 用**该会话所属 core** 的那一份（见 `poolForCore`）：多上游下两台的
  // 池不同，用管理面那台会解析不到 profile 名、静默回落成错台的 provider/model。
  // 该 core 的池还没到时才回落 `state.api`（单上游与首屏是这条路径）。
  const profiles = poolForCore(state, core)?.profiles ?? api?.profiles;
  // 引用可能带 `:模型`（`kimi:k3`）——按**供应商名**找配置，模型单独解析。
  const picked = parseApiRef(name);
  const profile = picked.name ? profiles?.find((item) => item.name === picked.name) : undefined;
  if (!api && !profile) {
    return { name, scope, label: '', provider: '', model: '', explicit, hasOverride: !!entry };
  }
  // profile 命中 → 它自己的 provider/model。没命中分两种情况，都取顶层配置：
  //  · `name` 为空 = 本来就跟随顶层默认；
  //  · `name` 非空但池里没有 = 引用悬空（profile 被删/改名）。Core 的
  //    `apply_named_profile` 失败后同样回落顶层，所以显示顶层就是实际路由的。
  //    悬空这件事由 `profileMissing` 单独用文案点出来。
  const provider = profile?.provider || api?.provider || '';
  // 模型优先级与 Core 一致：引用里的 `:模型` > 该配置的当前模型 > 顶层默认。
  const model = picked.model || profile?.model || api?.model || '';
  const label = !provider && !model ? '' : !provider ? model : !model ? provider : `${provider} / ${model}`;
  return { name, scope, label, provider, model, explicit, hasOverride: !!entry };
}
/**
 * profile 引用是否悬空（被删/改名）。
 *
 * Core 的 `apply_named_profile` 会保留顶层值，所以徽标会回落——但必须能说明
 * 白，否则用户会以为徽标在骗人。
 */
export function profileMissing(state: AppState, name: string, core?: string | null): boolean {
  if (!name) return false;
  // 引用可能带 `:模型`；悬空判定只看**供应商那一段**（模型名对不上不算悬空：
  // 上游可能刚上线一个新模型，而配置里的清单还没刷新）。
  const supplier = parseApiRef(name).name;
  if (!supplier) return false;
  // 有该 core 的池就以它为准（多上游下两台的 profile 列表不同，用管理面那台
  // 的池会把"在别台存在"的 profile 误判成悬空，或反过来）。
  const pool = poolForCore(state, core ?? null);
  if (pool) return !pool.profiles?.some((item) => item.name === supplier);
  return !!state.api && !state.api.profiles?.some((item) => item.name === supplier);
}

/** 会话级覆盖是否有持久化载体（Core 侧同判据：只有工作区通道）。 */
export function sessionApiPersistent(sessionId: string): boolean {
  return sessionId.startsWith('local:workspace:');
}

// ── 非工作区会话的覆盖：Core 持久化，Panel 只读 ────────────────────────────
//
// ## 历史：这里曾经有一套 localStorage 缓存 + 重连重放
//
// 曾经的缺口是真的：Core 只给**工作区通道**持久化会话级覆盖
// （`persist_session_api_profile` 解析不出 `local:workspace:` 就直接返回，把
// 覆盖留在 `session_providers` 内存表里）。于是本地 TUI / QQ / shell 这些通道：
//
// - 页面刷新后没有任何事件能读到 Core 内存里的那份覆盖 → 徽标回落成 persona 值，
//   而 Core 仍在按覆盖路由。界面与实际路由打架。
// - Core 重启后内存表清空，覆盖真的没了。
//
// Panel 当时的补偿是"自己记一份、连上时重放"。它解决了第一个缺口，但引入了
// 第二份真相：两个浏览器同时开，A 设 deepseek、B 拿旧缓存回放 kimi，谁也没错，
// 而 Core 的路由只可能是其中一个——而且 B 的这次重放会**覆盖** A 的选择。
//
// ## 现在
//
// Core 持久化**全部通道**的覆盖（`session_api_store`，旁路文件
// `echo-session-api-{persona}.json`）并随 `SessionApiOverrides` 事件下发，
// 与路由依据同源。Panel 删掉了缓存与重放，只消费事件：
//
// - `state.sessionApiOverridesByCore[core]` 由该 core 的 `SessionApiOverrides`
//   事件**整桶替换**（别 core 的桶不动，见 `overridesForCore`）；
// - 选择器只发命令，不再写本地存储。
//
// 这样"界面显示的"与"Core 实际路由的"是同一个值的两种呈现。
