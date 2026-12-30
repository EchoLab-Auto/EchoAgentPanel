/** enabled_* 是白名单：[] 表示不限制，显式全量不等于不限制。 */
export const cannotDisableAll = '空白名单表示不限制，无法关闭最后一项。本次选择未更改。';

export function writableKeys(items: readonly { key: string; readonly?: boolean }[]): string[] {
  return items.filter((item) => !item.readonly).map((item) => item.key);
}

export function isAllowed(list: readonly string[], key: string): boolean {
  return !list.length || list.includes(key);
}

export function groupState(list: readonly string[], keys: readonly string[]) {
  const checked = keys.every((key) => isAllowed(list, key));
  return {
    checked,
    partial: !checked && keys.some((key) => isAllowed(list, key)),
    readonly: !keys.length,
  };
}

/** all 是未经过搜索过滤的可写全集。只限制操作目标，绝不按目录裁剪已有名单。 */
function validKeys(all: string[], keys: string[]) {
  const available = new Set(all);
  return [...new Set(keys.filter((key) => available.has(key)))];
}

/** null 表示结果无法编码；调用方必须保留原值并提示。 */
function setMembers(list: string[], all: string[], keys: string[], enable: boolean): string[] | null {
  if (!keys.length || (enable && !list.length)) return list;
  if (enable) {
    const additions = keys.filter((key) => !list.includes(key));
    return additions.length ? [...list, ...additions] : list;
  }
  const targets = new Set(keys);
  const remaining = (list.length ? list : all).filter((key) => !targets.has(key));
  return remaining.length ? remaining : null;
}

/** 单项和整组共用：部分选中时补齐。 */
export function toggleSelection(list: string[], all: string[], keys: string[]): string[] | null {
  const writable = validKeys(all, keys);
  return setMembers(list, all, writable, !groupState(list, writable).checked);
}

export interface PackageMembers {
  tools: string[];
  skills: string[];
}

export function packageChecked(list: PackageMembers, pkg: PackageMembers): boolean {
  return groupState(list.tools, pkg.tools).checked && groupState(list.skills, pkg.skills).checked;
}

/** 两个维度共用一个方向，任一无法表示则整体拒绝。 */
export function togglePackageSelection(list: PackageMembers, all: PackageMembers, pkg: PackageMembers) {
  const members = {
    tools: validKeys(all.tools, pkg.tools),
    skills: validKeys(all.skills, pkg.skills),
  };
  const enable = !packageChecked(list, members);
  const tools = setMembers(list.tools, all.tools, members.tools, enable);
  const skills = setMembers(list.skills, all.skills, members.skills, enable);
  return tools === null || skills === null ? null : { tools, skills };
}
