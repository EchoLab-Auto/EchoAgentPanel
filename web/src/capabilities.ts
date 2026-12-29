//! 当前 agent 能力推导（前端只读，与后端 persona 名单语义一致）。
//! 后端权威：enabled_* 非空 = 仅列出的可用（空白名单 = 全部可用）；工具/技能
//! 另有 disabled_tools/disabled_skills 黑名单细化。模块维度自 2026-09-11 起
//! 只有白名单（黑名单已移除）：包维度模块（tools.builtin/skills.dir/
//! workspace/management.panel）不在白名单即其注册表整体不可见。这里复刻同一
//! 语义供 UI 入口显隐。
//! 模块的市场化形态（2026-11）：外部模块可以只在运行时存在（`modules.toml`
//! 配一行），因此"人格允许吗"（配置）与"这台部署有吗"（运行时）是两个问题，
//! 分别由 [`teamModuleEnabled`] 与 [`moduleMounted`] 回答。

import type { TeamInfo } from './protocol';
import { activeTeam, type AppState } from './state';
import { federatedPeerLabel } from './federation-names';

/**
 * 包维度门控模块 id（单一来源）——「启用模块」勾选区中除 kind 类
 * （instance / management / interaction）之外的补充成员。
 *
 * 这些模块的 kind 多为 `tool`，但它们是**整类能力开关**（禁用 = 其包内全部
 * 工具/技能对 LLM 不可见），因此必须出现在智能体配置弹层（⚙ 配置）与设置
 * 视图智能体编辑器的「启用模块」勾选区里。
 *
 * **实例不在本清单内**——与 Core 一致，按 kind 运行期推导：
 * Core `gated_module_ids()` 遍历模块注册表，`kind == "instance"` 即纳入，
 * 因此框架里没有任何平台名；本文件的对应实现就是 `isModuleCheckboxVisible`
 * 的 kind 判定。这样新增平台（`echo-agent.instance.<platform>`）两侧都自动
 * 生效、无需改清单（2026-10 实例解耦后 QQ 已从两侧清单移除，本清单与 Core
 * `GATED_MODULE_IDS` 的 5 项逐项镜像 + session/transcript 两项**待 Core 侧接线**）。
 * 外部模块（`kind = tool` 且不随 Core 发布）不进任何前端清单：它们由
 * Core 的 gating 字段决定是否出现在勾选区。
 *
 * 维护规则（对应 Core 端 `echo-agent/src/modules.rs::GATED_MODULE_IDS`）：
 * **新增包维度门控模块时，同步：
 *   1. Core `GATED_MODULE_IDS` / `BUILTIN_MODULE_IDS`；
 *   2. `scripts/update.sh` 模块校验清单；
 *   3. 本常量（Panel 两处勾选区共用）。**
 * **新增模块 type（Core `ModuleKind`）时，同步：
 *   1. 本文件 `MODULE_KIND_LABELS`（中文显示名；
 *      测试覆盖 Core 全部 wire 名）；
 *   2. 若新类型属于「整类能力开关」（instance/management/interaction 同层），
 *      加入 `isModuleCheckboxVisible` 的 kind 类判定。**
 * 回归测试见 `src/__tests__/capabilities.test.ts`。
 */
/**
 * **已删除**：这里曾有一份 `PACKAGE_GATED_MODULE_IDS` 模块清单（最多长到 18 项），
 * 用来决定「哪些模块出现在启用勾选区」。
 *
 * 它删掉的原因是它**必然漂移**：Core 侧 `GATED_MODULE_IDS` 与本清单是同一件事
 * 的两份手写真相，跨仓库改一处忘另一处就出错。实测错过两轮——
 *
 * - `echo-agent.shell` 从 `tools.builtin` 拆出后 Core 补了、这里没补
 *   → 面板上**没有 shell 开关**，用户无法通过 UI 给任何 persona 启用 `bash-*`；
 * - `session` / `transcript` 这里加了、Core 没加
 *   → 两个**勾了不生效**的假开关。
 *
 * 现在判据只有一处：Core 按 manifest 的 `kind` 算作用域（
 * `echo_agent::modules::scope::KIND_SCOPE`），随 `ModuleInfo.gating` 下发。
 * Panel 只读不算——新增模块不可能再造成跨仓漂移。
 */

/**
 * 包 id 的显示名。
 *
 * ## 数据来源是 Core，不是这张表
 *
 * 包 id 通常就是某个模块的 id（工具/技能用 `package:` 声明归属，见
 * `ToolInfo.package`）。显示名应该来自那个模块自己的 `ModuleInfo.name`——
 * 模块已经声明了人读名（"QQ 实例包"之类不该由 Panel 再抄一遍）。
 *
 * 此前这里是一张 12 项的手写表：新增模块必须改 Panel 才显示得好看，模块改名
 * 时 Panel 会继续显示旧名，两个方向都不报错。
 *
 * 现在的判据：
 * 1. `modules` 里有同 id 的模块 → 用 `ModuleInfo.name`；
 * 2. 没有（包 id 不是模块 id，或 modules 还没到）→ 原样显示 id。
 *
 * 保留 `moduleName` 可选参数而不是直接读全局 state：调用点已持有模块列表时
 * 不必再取一次，测试也能直接传。
 */
export function packageLabel(
  pkg: string | null | undefined,
  modules: readonly { id: string; name: string }[],
  standalone = '独立技能',
): string {
  if (!pkg) return standalone;
  const wanted = canonicalModuleId(pkg);
  const module = modules.find((item) => canonicalModuleId(item.id) === wanted);
  return module?.name || pkg;
}

/**
 * 旧实例前缀归一（`echo-agent.adapter.<p>` → `echo-agent.instance.<p>`）。
 *
 * ## 为什么 Panel 也要有这条规则
 *
 * 包 id 与模块 id 都可能是**旧形态**：旧 Core 发 `echo-agent.adapter.qq`，而
 * 新模块的 `package:` 写的是 `echo-agent.instance.qq`。不归一就会出现"包能
 * 匹配上模块、显示名匹配不上"（或反之），表现是界面上冒出一个原始 id。
 *
 * Core 侧有同一套规则（`echo_defs::module_id::canonical_module_id`），这里是
 * 它的**线格式镜像**——归一的对象是协议里的字符串，不是 Core 的内部决策。
 * 旧 Core 淘汰后可以连同它一起删。
 */
function canonicalModuleId(id: string): string {
  const LEGACY = 'echo-agent.adapter.';
  const CURRENT = 'echo-agent.instance.';
  return id.startsWith(LEGACY) ? CURRENT + id.slice(LEGACY.length) : id;
}

/**
 * 实例类模块的 kind 取值（新 `instance` + 旧 `adapter` 双认）。
 *
 * 2026-10 去适配器化把 wire 名改成 `instance`；旧 Core 仍发 `adapter`。
 * 前端同时接受两者，避免「升级 Panel 就看不到平台通道」或反之。
 */
export const INSTANCE_MODULE_KINDS = ['instance', 'adapter'] as const;

/** 该 kind 是否属于「实例类」（平台通道）模块。 */
export function isInstanceModuleKind(kind: string): boolean {
  return (INSTANCE_MODULE_KINDS as readonly string[]).includes(kind);
}

/**
 * 勾选区里一个模块的三态。
 *
 * - `enabled`：可勾可取消。勾选写 `enabled_modules` 白名单，取消即真的关掉
 *   该包的工具/技能/实例（= Core 判定 `gating === 'persona'`）；
 * - `readonly`：**显示但不可改**。进程级能力（管理面 WS、显示/交互面）对
 *   每个人格都始终生效，把它藏起来会让用户以为"这模块不存在"——所以显示成
 *   勾住且置灰，并注明"进程级"；
 * - `hidden`：完全不显示（循环模式由分段控件管理、provider 由 API 设置管理
 *   ——它们的开关在别处）。
 */
export type ModuleCheckboxState = 'enabled' | 'readonly' | 'hidden';

/**
 * 「进程级但值得显示」的 kind：管理面与交互面。
 *
 * 判据是**能力类别**（用户心智里"这个人格有没有管理/交互能力"），不是
 * "能不能关"——它们关不掉，但看得见。
 */
const READONLY_MODULE_KINDS = ['management', 'panel', 'interaction'] as const;

/**
 * 模块在勾选区里的三态。**只读 Core 的判定**（`ModuleInfo.gating`）。
 *
 * 不自己按 id/kind 猜：跨仓库各写一份判据必然漂移——见上面那段
 * `PACKAGE_GATED_MODULE_IDS` 的墓志铭。
 *
 * 旧 Core 不带 `gating` 字段时退回 2026-11 之前的 kind 类判定（且一律可勾）：
 * 宁可多显示一个可能无效的开关，也不要让老 Core 的模块在 UI 里凭空消失。
 */
export function moduleCheckboxState(module: {
  id: string;
  kind: string;
  gating?: string;
}): ModuleCheckboxState {
  if (module.gating === 'persona') return 'enabled';
  if (module.gating === 'process') {
    return (READONLY_MODULE_KINDS as readonly string[]).includes(module.kind)
      ? 'readonly'
      : 'hidden';
  }
  // ── 旧 Core 兼容（无 gating 字段）──
  if (
    isInstanceModuleKind(module.kind) ||
    module.kind === 'management' ||
    module.kind === 'interaction' ||
    module.kind === 'panel'
  ) {
    return 'enabled';
  }
  return 'hidden';
}

/** 模块是否出现在勾选区（含只读项）。 */
export function isModuleCheckboxVisible(module: {
  id: string;
  kind: string;
  gating?: string;
}): boolean {
  return moduleCheckboxState(module) !== 'hidden';
}

/** 模块 kind 的中文显示名（设置视图模块列表 / 勾选区标签共用，单一来源）。 */
export const MODULE_KIND_LABELS: Record<string, string> = {
  skill: '技能',
  tool: '工具',
  provider: 'LLM Provider',
  loop: '循环驱动',
  instance: '平台实例',
  /** 旧 wire 名（2026-10 去适配器化前的 `adapter`）。 */
  adapter: '平台实例',
  orchestration: '编排',
  session: '会话',
  management: '管理面',
  panel: '内嵌 Panel',
  interaction: '交互',
  /** Core↔Core 对等链路（2026-11 之前就漏了这个标签——`modules.md` 早就
   *  提醒过「新增 kind 时要记得同步它」，实测漏了两轮）。 */
  federation: '联邦',
  /** 安全能力（脱敏）：人格关不掉的进程级不变量。 */
  security: '安全',
  /** 运行地基（2026-11 取消「中间层 / 模块」二分）：词汇 / 线契约 /
   *  注册表 / 事件日志 / 配置存储 / 循环驱动。**不可禁用**——Core 侧写
   *  `enabled = false` 会让启动失败并点名。 */
  kernel: '运行地基',
  /** 网络地基：出口代理（订阅 / 节点 / 进程托管）。进程级——它回答的是
   *  "Core 怎么出去"，不是某个人格的能力。 */
  networking: '网络',
};
/**
 * 内置工具集模块的 id（包级门控的判据源）。
 *
 * 工具按"所属包"聚合门控：包对应的模块被禁 → 包内工具全部不可用。包 id 由
 * 工具提供方声明（`ToolInfo.package`），内置工具集的包 id 就是这个模块 id。
 */
export const TOOLS_BUILTIN_MODULE_ID = 'echo-agent.tools.builtin';

/**
 * 某工具对当前 agent 是否可用（决定工具行折叠箭头、清单面板等处显隐）。
 *
 * ## 判据全部来自 Core 的**结论字段**
 *
 * 此前这里自己解释 `enabled_tools` / `disabled_tools` 的白黑名单语义，并且
 * 硬编码包 id 判包级禁用。两处都出过问题：
 *
 * | 问题 | 后果 |
 * |---|---|
 * | 名单写旧实例前缀（`echo-agent.adapter.<p>`） | Core 归一后认，这里字面量比较不认——同一模块两边判断相反，都不报错 |
 * | 包 id 硬编码在**两个**文件里（此处 + SettingsView） | 包改名时两处同时错，也都不报错 |
 *
 * 现在：名单形态由 Core 归一（`TeamInfo.available_tools`），包级门控走
 * [`teamModuleEnabled`]（同一个判据源），本函数只做查表。
 *
 * 保留的语义只有两条，都是**协议契约**而不是 Core 内部规则：
 * - 空名单 = 未限制（字段文档里写明）；
 * - `disabled_tools` 命中即拒绝（字段名自解释）。
 */
export function teamToolAvailable(team: TeamInfo | null | undefined, toolName: string): boolean {
  if (!team) return true;
  // 包级门控优先：内置工具集这个包被禁 → 包内工具全部不可用。
  if (!teamModuleEnabled(team, TOOLS_BUILTIN_MODULE_ID)) return false;
  if (team.disabled_tools?.includes(toolName)) return false;
  const tools = team.available_tools;
  if (tools === undefined) {
    // 旧 Core 不发结论字段：退回配置名单。**这是兼容窗口，不是第二套判据**
    // ——字段缺失时两者语义等价（旧 Core 同样没有归一逻辑）。
    return allowedByLegacyList(team.enabled_tools, toolName);
  }
  return tools.length === 0 || tools.includes(toolName);
}

/**
 * 旧 Core 的名单语义：空 = 未限制，否则精确匹配。
 *
 * 只在结论字段缺失时使用（见调用点）。删掉它的时机：`TeamInfo.available_*`
 * 的引入版本足够老、没有在跑的旧 Core 时——那时这两个分支会一起消失。
 */
function allowedByLegacyList(list: string[] | undefined, name: string): boolean {
  return !list || list.length === 0 || list.includes(name);
}

/**
 * 某模块对当前 agent 是否启用（决定实例面板、管理面入口、subagent 入口的显隐）。
 *
 * 判据是 Core 下发的 [`TeamInfo.available_modules`]——**已归一的结论**，不是
 * 用户配置。空 = 该人格未限制模块（协议契约）。
 *
 * 传参要用**现役** id（`echo-agent.instance.qq`，不是 `echo-agent.adapter.qq`）：
 * 归一的结果里只有现役形态。
 */
export function teamModuleEnabled(team: TeamInfo | null | undefined, moduleId: string): boolean {
  if (!team) return true;
  const modules = team.available_modules;
  if (modules === undefined) {
    // 旧 Core：退回配置名单（见 `allowedByLegacyList` 的说明）。
    return allowedByLegacyList(team.enabled_modules, moduleId);
  }
  return modules.length === 0 || modules.includes(moduleId);
}

/**
 * 某个模块**当前是否真的挂载**（Core 的 `ModulesList` 里有它）。
 *
 * 与 [`teamModuleEnabled`] 的分工，两者回答的是不同问题：
 *
 * | 函数 | 问题 | 数据来源 |
 * | --- | --- | --- |
 * | `teamModuleEnabled` | "这个人格**允许**用吗" | 人格配置（白名单） |
 * | `moduleMounted` | "这台部署**有**吗" | Core 运行时的模块清单 |
 *
 * 为什么需要后者：外部模块是宿主不认识的独立产物——不写 `modules.toml`
 * 就没有这个模块，它的工具也不存在。而 `teamToolAvailable` 读的是配置
 * 白名单（"允许"），空名单等于"不限制"，于是**没有模块时它仍然返回 true**，
 * UI 会显示一个点不动的死入口。
 *
 * Core 的 `ModulesList` 只含已挂载模块（`emit_modules_list` 里
 * `filter(|d| d.enabled)`），所以"在清单里"就等于"能用"——不需要再看别的
 * 字段（`ModuleInfo` 也没有 `enabled`）。
 */
export function moduleMounted(state: AppState, moduleId: string): boolean {
  return state.modules.some((m) => m.id === moduleId);
}

/**
 * 模块附带接入的 MCP 工具（`ToolInfo.module`）的**归属模块 id**；普通工具返回 null。
 *
 * 这类工具**没有独立开关**：随归属模块在智能体里的勾选（`enabled_modules`）生效。
 * 面板把它们从「包 / 工具」的勾选清单里摘出来，折叠显示在模块名下（用模块名）。
 */
export function toolOwnerModule(tool: { module?: string | null }): string | null {
  const moduleId = tool.module;
  return typeof moduleId === 'string' && moduleId.trim() ? moduleId.trim() : null;
}

/** 当前 agent 的 team（去主智能体：无 id 时回退列表首个；(core, id) 精确匹配）。 */
export function currentTeam(state: AppState): TeamInfo | null | undefined {
  return activeTeam(state);
}

/**
 * 联邦代理工具的包名前缀（Core 侧 `federation_rt::peer_package` 的镜像）。
 *
 * Core 给每个 peer 的代理工具打一个包标签 `echo-agent.federation.<peer 配置名>`，
 * 于是它们能和本机工具**同处一个清单**（面板一张表看全）又**各自可整包启停**。
 * Panel 只镜像这个字符串判据，不参与决定谁能被代理。
 */
export const FEDERATION_PACKAGE_PREFIX = 'echo-agent.federation.';

/**
 * 从工具包名里取出「这个工具来自哪个联邦 peer」；本机工具返回 `null`。
 *
 * 为什么按**包名**判而不是按工具名：工具名里的 `__` 前缀是 Core 的命名约定
 * （`<peer>__<tool>`），而包名是 Core 明确声明给人读/门控用的归属键；工具
 * 改名不该让分类失效。
 *
 * 边界：`echo-agent.federation` 本身（模块 id，不带 peer 后缀）不算 peer 包——
 * 那是框架的联邦模块，不是某个节点的代理工具。
 */
export function federationPeerOf(pkg: string | null | undefined): string | null {
  if (!pkg || !pkg.startsWith(FEDERATION_PACKAGE_PREFIX)) return null;
  const peer = pkg.slice(FEDERATION_PACKAGE_PREFIX.length).trim();
  return peer ? peer : null;
}

/** 该工具是否来自联邦节点（跨机代理工具）。 */
export function isFederatedToolPkg(pkg: string | null | undefined): boolean {
  return federationPeerOf(pkg) != null;
}

/**
 * 联邦代理工具名的分隔符（Core `remote_tool_name`：`<alias>__<tool>`）。
 *
 * `alias` 是 peer 的调用别名（人工配置名，或对端宣告的 node_name），工具名
 * 因此带上了一个**对整组工具都相同**的前缀。9 个工具排下来，前缀重复 9 遍，
 * 真正区分彼此的那段被挤到末尾。
 */
const FEDERATION_TOOL_SEP = '__';

/**
 * 工具在清单里显示的**短名**：联邦工具剥掉别名前缀，本机工具原样返回。
 *
 * 判据用**包名**而不是工具名里的 `__`：包名是 Core 声明给人读/门控的归属键，
 * 而本机工具名里的 `__` 与这个约定无关（不能被误剥）；反过来，改名也不该
 * 让"这是远程工具"这件事失效。
 *
 * 前缀本身不丢弃——UI 把它降级成行内小徽标（见 [`toolAliasPrefix`]），
 * 因为别名可能有两个（`<node_name>__bash` 与 `<配置名>__bash` 同时存在），
 * 短名相同时用户仍需要一个能对上的真实调用名。
 */
export function toolDisplayName(name: string, pkg: string | null | undefined): string {
  if (!isFederatedToolPkg(pkg)) return name;
  const cut = name.indexOf(FEDERATION_TOOL_SEP);
  // 没有前缀、前缀在开头（`__tool`）、或以分隔符结尾 → 不是这个约定，原样返回。
  if (cut <= 0 || cut + FEDERATION_TOOL_SEP.length >= name.length) return name;
  return name.slice(cut + FEDERATION_TOOL_SEP.length);
}

/** 联邦工具名的别名前缀（`node-01m7sp2m__bash` → `node-01m7sp2m`）；本机工具 `null`。 */
export function toolAliasPrefix(name: string, pkg: string | null | undefined): string | null {
  if (!isFederatedToolPkg(pkg)) return null;
  const cut = name.indexOf(FEDERATION_TOOL_SEP);
  if (cut <= 0 || cut + FEDERATION_TOOL_SEP.length >= name.length) return null;
  return name.slice(0, cut);
}

/**
 * 工具描述的**正文**：剥掉 Core 加的 `【远程·<alias>】` 前缀。
 *
 * Core 用这个前缀让模型知道"这个工具在别的机器上执行"（协议语义，不能删），
 * 但在清单里它是重复噪音：来源已经由分组标题与行内徽标说清，而介绍列是
 * 唯一的信息位，空格留给真正的说明。
 */
export function toolDescriptionText(description: string): string {
  return description.replace(/^【远程·[^】]*】\s*/, '');
}

/**
 * 工具分组的显示名：联邦包 → `节点 <友好名>（联邦）`；其余退回 [`packageLabel`]。
 *
 * 直接 `packageLabel` 会原样回显 `echo-agent.federation.node-01m7sp2m`（27 字符
 * 占满一行）——包 id 不是模块 id，`modules` 里查不到就没有人读名。先按联邦
 * 前缀拆出 peer，再用节点友好名（人工接入点名优先，其次 node_name）拼标题。
 */
export function toolGroupLabel(
  pkg: string | null | undefined,
  modules: readonly { id: string; name: string }[],
  standalone = '独立工具',
): string {
  const peer = federationPeerOf(pkg);
  if (peer) return `节点 ${federatedPeerLabel(peer)}（联邦）`;
  return packageLabel(pkg, modules, standalone);
}
