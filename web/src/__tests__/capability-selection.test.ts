import { describe, expect, it } from 'vitest';
import {
  groupState, isAllowed, packageChecked, togglePackageSelection, toggleSelection, writableKeys,
} from '../capability-selection';

const all = { tools: ['a', 'b'], skills: ['x', 'y'] };
const pkg = { tools: ['a'], skills: ['x'] };

describe('能力白名单', () => {
  it('空即不限制，搜索后的组只移除可见成员；补回后仍是显式名单', () => {
    expect(isAllowed([], 'future')).toBe(true);
    const left = toggleSelection([], ['a', 'b', 'c'], ['a', 'b']);
    expect(left).toEqual(['c']);
    expect(toggleSelection(left!, ['a', 'b', 'c'], ['a', 'b'])).toEqual(['c', 'a', 'b']);
  });

  it('只读项不参与判断、初始化或添加，未知旧值保留', () => {
    const keys = writableKeys([{ key: 'a' }, { key: 'process', readonly: true }, { key: 'b' }]);
    expect(groupState(['old'], [])).toEqual({ checked: true, partial: false, readonly: true });
    expect(groupState(['a'], keys).partial).toBe(true);
    expect(toggleSelection([], keys, ['a'])).toEqual(['b']);
    expect(toggleSelection(['old', 'a'], keys, ['process', 'a'])).toEqual(['old']);
    expect(toggleSelection(['old'], keys, ['missing'])).toEqual(['old']);
  });

  it('部分勾选补齐，不重复加入、不丢旧成员', () => {
    expect(toggleSelection(['old', 'a'], all.tools, ['a', 'b', 'b'])).toEqual(['old', 'a', 'b']);
  });

  it('禁止从最后一项或全部项生成不限制', () => {
    expect(toggleSelection(['a'], all.tools, ['a'])).toBeNull();
    expect(toggleSelection([], all.tools, all.tools)).toBeNull();
  });

  it('混合包补齐时不收窄另一维的不限制', () => {
    const list = { tools: [], skills: ['legacy'] };
    expect(packageChecked(list, pkg)).toBe(false);
    const next = togglePackageSelection(list, all, pkg)!;
    expect(next.tools).toBe(list.tools);
    expect(next.skills).toEqual(['legacy', 'x']);
    expect(packageChecked(next, pkg)).toBe(true);
    expect(togglePackageSelection(next, all, pkg)).toEqual({ tools: ['b'], skills: ['legacy'] });
  });

  it('单维包不碰另一维，目录外的附属工具不能被额外加入', () => {
    const list = { tools: ['old'], skills: [] };
    const next = togglePackageSelection(list, all, { tools: ['attached'], skills: ['x'] })!;
    expect(next.tools).toBe(list.tools);
    expect(next.skills).toEqual(['y']);
    expect(togglePackageSelection(list, all, { tools: ['a'], skills: [] })!.skills).toBe(list.skills);
  });

  it('任一维不能表示全关，整个包操作原子拒绝', () => {
    const list = { tools: [], skills: ['x'] };
    expect(togglePackageSelection(list, all, pkg)).toBeNull();
    expect(list).toEqual({ tools: [], skills: ['x'] });
    expect(togglePackageSelection({ tools: ['a'], skills: [] }, all, pkg)).toBeNull();
  });
});
