// Phase 1（2026-10）：管理面（设置/QQ/联邦）绑定"管理目标 core"。
// - 无 team/session 的管理事件也注入来源 core；
// - 单值管理面（api/skills/tools/modules/systemPrompt/instance/federation）只
//   接受 activeRegion 的响应，避免被广播响应里其他 core 的配置覆盖；
// - 实例名跨 core 可重复，状态文档按 (core, instance) 存放（instanceUiByKey）。
import { describe, it, expect, beforeEach } from 'vitest';
import { state, dispatch } from '../store';
import { resetManagementState } from '../state';
import { scopedKey } from '../keys';
import type { BackendEvent } from '../protocol';

const apiEvent = (model: string): BackendEvent =>
  ({
    ApiConfigUpdated: {
      provider: 'deepseek',
      model,
      base_url: '',
      api_key_set: false,
      thinking: 'enabled',
      reasoning_effort: 'max',
      system_prompt: '',
      active_api: '',
      profiles: [],
    },
  }) as unknown as BackendEvent;

const skillsEvent = (names: string[]): BackendEvent =>
  ({ SkillsList: { skills: names.map((name) => ({ name })) } }) as unknown as BackendEvent;

describe('Phase 1：管理面绑定 activeRegion', () => {
  beforeEach(() => {
    resetManagementState(state);
    state.knownCores = new Set(['core-a', 'core-b']);
    state.activeRegion = 'core-b';
    state.instanceUiByKey = {};
  });

  it('非 activeRegion 的 ApiConfigUpdated 被忽略；activeRegion 的生效', () => {
    dispatch(apiEvent('from-a'), 'core-a');
    expect(state.api).toBeNull();
    dispatch(apiEvent('from-b'), 'core-b');
    expect(state.api?.model).toBe('from-b');
  });

  it('非 activeRegion 的 SkillsList 被忽略', () => {
    dispatch(skillsEvent(['a-skill']), 'core-a');
    expect(state.skills).toHaveLength(0);
    dispatch(skillsEvent(['b-skill']), 'core-b');
    expect(state.skills.map((s) => s.name)).toEqual(['b-skill']);
  });

  it('单上游（core=null）不过滤', () => {
    state.activeRegion = null;
    dispatch(apiEvent('local'), null);
    expect(state.api?.model).toBe('local');
  });

  // 2026-12 用户报障守护：刷新后设置页"当前"变成另一台 Core 的默认配置。
  //
  // 现场：面板连两台上游（`core` 有用户选的 openai、`docker-bin` 只有一个
  // deepseek）。`RequestState` 广播给两台，各回一份 `ApiConfigUpdated`；旧实现
  // 在 activeRegion 未定时对两者都放行，于是**后到的 docker-bin 覆盖了先到的
  // core**（实测稳定晚约 45ms）。用户看到的：刷新 → 当前变成 deepseek /
  // deepseek-flash，且供应商下拉里连 openai 都没有了。
  it('多上游 + 区域未定：不落单值视图（避免后到的上游覆盖先到的）', () => {
    state.activeRegion = null;
    state.knownCores = new Set(['core', 'docker-bin']);

    dispatch(apiEvent('from-core'), 'core');
    expect(state.api).toBeNull();
    dispatch(apiEvent('from-docker'), 'docker-bin');
    expect(state.api).toBeNull();

    // 区域确定后（App.vue 解析 teams → reset + 定向重拉）才落值。
    state.activeRegion = 'core';
    dispatch(apiEvent('from-core'), 'core');
    expect(state.api?.model).toBe('from-core');
  });

  // 池**不**受上面那条限制：会话级 API 的解析要用会话所属那台的池
  // （`session-api.ts::poolForCore`），拦掉会让另一台的 profile 名解析不到、
  // 静默回落成错台的 provider/model。
  it('多上游 + 区域未定：供应商池仍按来源 core 分桶收下', () => {
    state.activeRegion = null;
    state.knownCores = new Set(['core', 'docker-bin']);
    dispatch(apiEvent('pool-of-docker'), 'docker-bin');
    expect(state.apiPoolByCore['docker-bin']?.profiles).toEqual([]);
    expect(state.api).toBeNull();
  });

  it('实例状态文档按 (core, instance) 存放，同名实例不互相覆盖', () => {
    dispatch(
      { InstanceState: { instance: 'qq', state: { owner: 111 } } } as unknown as BackendEvent,
      'core-a',
    );
    dispatch(
      { InstanceState: { instance: 'qq', state: { owner: 222 } } } as unknown as BackendEvent,
      'core-b',
    );
    expect(state.instanceUiByKey[scopedKey('core-a', 'qq')]).toEqual({ owner: 111 });
    expect(state.instanceUiByKey[scopedKey('core-b', 'qq')]).toEqual({ owner: 222 });
  });

  it('resetManagementState 清空单值管理面缓存', () => {
    dispatch(apiEvent('x'), 'core-b');
    expect(state.api).not.toBeNull();
    resetManagementState(state);
    expect(state.api).toBeNull();
    expect(state.skills).toHaveLength(0);
    expect(state.instances).toHaveLength(0);
  });
});
