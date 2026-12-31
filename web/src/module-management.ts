import type { ModuleInfo } from './protocol';
import type { AppState } from './state';

/** 归档数不等于上游数：B 还没回清单，甚至还没回 TeamsList，就可能已知是多上游。 */
export function moduleCoreOptions(state: AppState): string[] {
  const names = new Set(state.knownCores);
  for (const u of state.upstreams) names.add(u.name);
  for (const team of state.teams) if (team.core) names.add(team.core);
  for (const archive of [state.modulesByCore, state.toolsByCore, state.moduleInstallByCore]) {
    for (const core of Object.keys(archive)) names.add(core);
  }
  if (state.activeRegion) names.add(state.activeRegion);
  names.delete('');
  return [...names].sort((a, b) => a.localeCompare(b, 'en'));
}

/** null = 目标未定；空串 = 仅有一个匿名上游。空清单 [] 也是该节点的有效响应。 */
export function moduleTarget(state: AppState, selected?: string | null) {
  const options = moduleCoreOptions(state);
  const core = selected || state.activeRegion || (options.length > 1 ? null : options[0] ?? '');
  const anonymous = options.length === 0 || (options.length === 1 && options[0] === core);
  function fromCore<T>(archive: Record<string, T>): T | undefined {
    if (core !== null && Object.prototype.hasOwnProperty.call(archive, core)) return archive[core];
    return anonymous ? archive[''] : undefined;
  }
  const upstream = state.upstreams.find(u => u.name === core);
  let unavailable = '';
  if (core === null) unavailable = '请先选择管理节点';
  else if (!state.connected) unavailable = '面板连接已断开';
  else if (upstream) {
    if (upstream.auth === 'failed') unavailable = '目标节点认证失败';
    else if (upstream.connectivity !== 'online' || upstream.online === false) unavailable = '目标节点离线或正在连接';
  } else if (state.upstreams.length || !anonymous) {
    unavailable = '无法确认目标节点在线';
  }
  return {
    core, options, anonymous, unavailable,
    catalog: fromCore(state.modulesByCore),
    tools: fromCore(state.toolsByCore) ?? (anonymous ? state.tools : []),
    progress: fromCore(state.moduleInstallByCore)?.[0] ?? (anonymous ? state.moduleInstall : null),
    matches: (source?: string | null) => source ? source === core : anonymous,
  };
}

/** 旧 Core 只列启用项。登记与运行态是两个维度，不能从 active 推出 ready。 */
export function registrationOf(p: ModuleInfo) {
  switch (p.registration) {
    case 'disabled': case 'unconfigured': case 'pending': case 'conflict': return p.registration;
    case undefined: case 'active': return p.enabled === false ? 'disabled' : 'active';
    default: return 'unknown';
  }
}

export const registrationLabels = {
  active: '登记启用', disabled: '已停用', unconfigured: '未配置', pending: '待恢复',
  conflict: '登记冲突', unknown: '登记状态未知',
};

export function legacyModule(p: ModuleInfo): boolean {
  return p.manager === undefined && p.can_uninstall === undefined &&
    p.registration === undefined && p.enabled === undefined;
}

const panelSources = new Map([
  ['dir', '本地文件夹'], ['git', 'Git 仓库'], ['package', '二进制包'], ['upload', '上传的二进制包'],
]);
const frameworkSources = new Map([
  ['framework_binary', '框架二进制发行'], ['framework_source', '框架源码安装'],
]);

/** 只有旧协议才从已知安装方式推断管理方；新协议缺字段、明确 unknown 均不能授予权限。 */
export function managerOf(p: ModuleInfo) {
  if (p.builtin) return 'builtin';
  if (legacyModule(p)) {
    const kind = p.install?.kind ?? '';
    if (frameworkSources.has(kind)) return 'framework';
    if (panelSources.has(kind)) return 'panel';
  }
  switch (p.manager) {
    case 'builtin': case 'framework': case 'panel': case 'unmanaged': return p.manager;
    default: return 'unknown';
  }
}

const managerLabels = {
  builtin: '内置', framework: '框架管理', panel: '面板管理', unmanaged: '未托管（仅外部配置）', unknown: '归属未知',
};

export function moduleManager(p: ModuleInfo): string {
  if (legacyModule(p) && managerOf(p) === 'unknown') return '未知来源';
  return managerLabels[managerOf(p)];
}

export function moduleInstallSummary(p: ModuleInfo): string {
  if (managerOf(p) === 'builtin') return '内置模块';
  const { kind = '', detail = '', branch } = p.install ?? {};
  const label = frameworkSources.get(kind) ?? panelSources.get(kind) ?? (kind || '安装来源未记录');
  const path = frameworkSources.has(kind) && detail ? `程序路径：${detail}` : detail;
  const summary = [moduleManager(p), label, path].filter(Boolean).join(' · ');
  return kind === 'git' && branch?.trim() ? `${summary}（分支 ${branch.trim()}）` : summary;
}

export function uninstallConfirmed(p: ModuleInfo): boolean {
  if (managerOf(p) !== 'panel' || frameworkSources.has(p.install?.kind ?? '')) return false;
  if (legacyModule(p)) return true;
  const registration = registrationOf(p);
  return p.can_uninstall === true && (registration === 'active' || registration === 'disabled');
}
