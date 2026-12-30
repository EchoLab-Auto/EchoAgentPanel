import { expect, expectTypeOf, it } from 'vitest';
import type { BackendEvent, WorkspaceDirectory } from '../protocol.generated';
import { parseEvent, type FederationDirectory, type FederationStatus, type WorkspaceDirectoryEntry } from '../protocol';

type Status = Extract<BackendEvent, { FederationStatus: unknown }>['FederationStatus'];
type Directory = Extract<BackendEvent, { FederationDirectory: unknown }>['FederationDirectory'];

it('联邦快照只放宽旧 Core 可能缺失的字段，保留生成物的键和值类型', () => {
  expectTypeOf<keyof FederationStatus>().toEqualTypeOf<keyof Status>();
  expectTypeOf<keyof FederationDirectory>().toEqualTypeOf<keyof Directory>();
  expectTypeOf<Status>().toExtend<FederationStatus>();
  expectTypeOf<Directory>().toExtend<FederationDirectory>();
  expectTypeOf<FederationStatus & { panel_ready: boolean; panel_access: string }>().toExtend<Status>();
  expectTypeOf<FederationDirectory & { panel_ready: boolean; panel_access: string; listen: string }>().toExtend<Directory>();
  expectTypeOf<Required<FederationStatus>>().toEqualTypeOf<Required<Status>>();
  expectTypeOf<Required<FederationDirectory>>().toEqualTypeOf<Required<Directory>>();
});

it('旧 Core 事件解包后不补字段，也不改变外部标签', () => {
  const status: FederationStatus = { enabled: true, node_id: 'a', listen: 'localhost:9000', peers: [] };
  const directory: FederationDirectory = { node_id: 'a', nodes: [] };
  for (const payload of [{ FederationStatus: status }, { FederationDirectory: directory }]) {
    expect(parseEvent(JSON.stringify({ type: 'event', payload }))).toStrictEqual(payload);
  }
});

it('工作区历史别名与生成类型完全一致', () => {
  expectTypeOf<WorkspaceDirectoryEntry>().toEqualTypeOf<WorkspaceDirectory>();
});
