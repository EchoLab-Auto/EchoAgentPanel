//! `effectiveSessionApi` 的四层解析口径（唯一实现，见 `../../session-api`）。
//!
//! ## 为什么值得一组独立单测
//!
//! 这个函数决定"界面上写的"和"Core 实际路由的"是不是同一个答案。历史上它被
//! 漏过两次，每次都是用户先发现：
//!
//! 1. 2026-10：徽标只解析 会话覆盖 → 全局 → 顶层，**漏了 persona 的
//!    `api_profile`**（Core 真正生效的那层），于是"卡片说 deepseek、徽标说 kimi"。
//! 2. 2026-11：Agent 卡片只读 `team.api_profile`，**漏了会话级覆盖**，
//!    在设了覆盖的对话里"徽标说 gpt、卡片说 deepseek"，被理解成"用了 gpt
//!    又被自动换回 deepseek"。
//!
//! 两次的共同形状都是"某一个消费方自己重新实现了一遍解析"。本文件把四层
//! 顺序与回落行为钉死，并覆盖新增的 `provider` / `model` 单值字段（卡片用，
//! 不从 `label` 切分——provider 里可能含斜杠）。

import { describe, expect, it } from 'vitest';
import {
  effectiveSessionApi,
  profileMissing,
  sessionApiPersistent,
  setSessionOverrideOptimistic,
} from '../../session-api';
import type { AppState } from '../../state';

const SESSION = 'local:workspace:echo-agent/api:local_user';

/** 构造最小可用 state（只填被解析逻辑读到的字段）。 */
function makeState(over: Partial<AppState> = {}): AppState {
  return {
    api: {
      provider: 'deepseek',
      model: 'top-level-model',
      base_url: '',
      api_key_set: true,
      active_api: '',
      profiles: [],
    },
    teams: [],
    sessionApiOverridesByCore: { '': {} },
    activeTeamId: null,
    activeRegion: null,
    ...over,
  } as unknown as AppState;
}

/** 带 api_profile 的一个 persona。 */
function persona(id: string, apiProfile: string | null = null) {
  return { id, name: id, enabled: true, sessions: 0, api_profile: apiProfile };
}

describe('会话级三态：未设过 / 覆盖 / 显式跟随（2026-12）', () => {
  const base = () =>
    makeState({
      api: {
        provider: 'deepseek',
        model: 'top-level-model',
        active_api: 'global-profile',
        profiles: [
          { name: 'global-profile', provider: 'deepseek', model: 'global-model' },
          { name: 'persona-profile', provider: 'deepseek', model: 'persona-model' },
          { name: 'session-profile', provider: 'openai-chatgpt', model: 'gpt-6.2-sol' },
        ],
      } as never,
      teams: [persona('EchoCode', 'persona-profile')] as never,
    });

  it('键不存在 = 从未设过：来源只说 agent', () => {
    const got = effectiveSessionApi(base(), SESSION, 'EchoCode', null);
    expect(got.explicit).toBe(false);
    expect(got.name).toBe('persona-profile');
    expect(got.scope).toBe('agent「EchoCode」');
  });

  it('键存在且非空 = 覆盖：来源说「本会话覆盖」', () => {
    const state = base();
    setSessionOverrideOptimistic(state, SESSION, null, 'session-profile');
    const got = effectiveSessionApi(state, SESSION, 'EchoCode', null);
    expect(got.explicit).toBe(true);
    expect(got.scope).toBe('本会话覆盖');
    expect(got.name).toBe('session-profile');
  });

  it('键存在但为空 = 显式跟随：值同 agent，但来源要能看出"我点过跟随"', () => {
    // 这条是 2026-12 报障的界面侧：如果空串被当成"没有条目"，用户点完
    // 「跟随 agent 默认」看不到任何痕迹，会以为按钮没生效反复点。
    const state = base();
    setSessionOverrideOptimistic(state, SESSION, null, '');
    const got = effectiveSessionApi(state, SESSION, 'EchoCode', null);
    expect(got.explicit, '显式跟随也是"表过态"').toBe(true);
    expect(got.name).toBe('persona-profile');
    expect(got.scope).toContain('跟随');
    expect(got.scope).toContain('EchoCode');
  });

  it('显式跟随且 agent 无 api_profile → 落到全局激活，来源仍标明跟随', () => {
    const state = base();
    state.teams = [persona('EchoCode', null)] as never;
    setSessionOverrideOptimistic(state, SESSION, null, '');
    const got = effectiveSessionApi(state, SESSION, 'EchoCode', null);
    expect(got.name).toBe('global-profile');
    expect(got.scope).toContain('跟随');
  });
});

describe('effectiveSessionApi 四层优先级', () => {
  it('① 会话级覆盖压过 persona 与全局', () => {
    const state = makeState({
      api: {
        provider: 'deepseek',
        model: 'top-level-model',
        active_api: 'global-profile',
        profiles: [
          { name: 'global-profile', provider: 'deepseek', model: 'global-model' },
          { name: 'persona-profile', provider: 'deepseek', model: 'persona-model' },
          { name: 'session-profile', provider: 'openai-chatgpt', model: 'gpt-6.2-sol' },
        ],
      } as never,
      teams: [persona('EchoCode', 'persona-profile')] as never,
      sessionApiOverridesByCore: { '': { [SESSION]: 'session-profile' } },
    });

    const got = effectiveSessionApi(state, SESSION, 'EchoCode', null);
    expect(got.name).toBe('session-profile');
    expect(got.scope).toBe('本会话覆盖');
    expect(got.model).toBe('gpt-6.2-sol');
    expect(got.provider).toBe('openai-chatgpt');
    expect(got.label).toBe('openai-chatgpt / gpt-6.2-sol');
  });

  it('② 无覆盖时 persona 的 api_profile 压过全局 active_api', () => {
    // 这正是本机 `echo-agent/api` 会话的形态：全局 active_api = openai，
    // 但 EchoCode 有 api_profile = deepseek —— 用户以为在用 gpt，实际 deepseek。
    const state = makeState({
      api: {
        provider: 'deepseek',
        model: 'top-level-model',
        active_api: 'openai',
        profiles: [
          { name: 'openai', provider: 'openai-chatgpt', model: 'gpt-6.2-sol' },
          { name: 'deepseek', provider: 'deepseek', model: 'deepseek-flash' },
        ],
      } as never,
      teams: [persona('EchoCode', 'deepseek')] as never,
    });

    const got = effectiveSessionApi(state, SESSION, 'EchoCode', null);
    expect(got.name).toBe('deepseek');
    expect(got.scope).toContain('EchoCode');
    expect(got.model).toBe('deepseek-flash');
  });

  it('③ persona 没有 api_profile 时跟随全局 active_api', () => {
    const state = makeState({
      api: {
        provider: 'deepseek',
        model: 'top-level-model',
        active_api: 'openai',
        profiles: [{ name: 'openai', provider: 'openai-chatgpt', model: 'gpt-6.2-sol' }],
      } as never,
      teams: [persona('plain')] as never,
    });

    const got = effectiveSessionApi(state, SESSION, 'plain', null);
    expect(got.name).toBe('openai');
    expect(got.scope).toBe('全局激活');
    expect(got.model).toBe('gpt-6.2-sol');
  });

  it('④ 全空 → 顶层默认配置（name 为空串）', () => {
    const state = makeState({ teams: [persona('plain')] as never });

    const got = effectiveSessionApi(state, SESSION, 'plain', null);
    expect(got.name).toBe('');
    expect(got.scope).toBe('顶层默认配置');
    expect(got.model).toBe('top-level-model');
    expect(got.provider).toBe('deepseek');
  });
});

describe('effectiveSessionApi 的边界与回落', () => {
  it('profile 引用悬空时回落顶层值（Core 的 apply_named_profile 保持顶层不变）', () => {
    const state = makeState({
      api: {
        provider: 'deepseek',
        model: 'top-level-model',
        active_api: '',
        profiles: [],
      } as never,
      sessionApiOverridesByCore: { '': { [SESSION]: 'deleted-profile' } },
    });

    const got = effectiveSessionApi(state, SESSION, null, null);
    // 名字仍报出来（好让 UI 说明"引用了不存在的 profile"），模型回落顶层。
    expect(got.name).toBe('deleted-profile');
    expect(got.model).toBe('top-level-model');
    expect(got.provider).toBe('deepseek');
    // 配套的悬空判定必须同意，否则 UI 无法解释回落。
    expect(profileMissing(state, 'deleted-profile')).toBe(true);
    // 空名不算悬空（"没有任何 profile 生效"是正常状态，不是引用失效）。
    expect(profileMissing(state, '')).toBe(false);
  });

  it('profile 存在时 profileMissing 为 false', () => {
    const state = makeState({
      api: {
        provider: 'deepseek',
        model: 'top-level',
        active_api: '',
        profiles: [{ name: 'deepseek', provider: 'deepseek', model: 'deepseek-flash' }],
      } as never,
    });
    expect(profileMissing(state, 'deepseek')).toBe(false);
    expect(profileMissing(state, 'nope')).toBe(true);
  });

  it('sessionId 为空时不崩、不误用别人的覆盖', () => {
    const state = makeState({
      sessionApiOverridesByCore: { '': { [SESSION]: 'session-profile' } },
    });

    expect(() => effectiveSessionApi(state, null, null, null)).not.toThrow();
    expect(effectiveSessionApi(state, null, null, null).name).toBe('');
    expect(effectiveSessionApi(state, undefined, undefined, null).name).toBe('');
  });

  it('api 尚未下发时给出可读的退化值（不返回 undefined 字段）', () => {
    const state = makeState({ api: null });

    const got = effectiveSessionApi(state, SESSION, null, null);
    expect(got.label).toBe('');
    expect(got.provider).toBe('');
    expect(got.model).toBe('');
  });

  it('provider 含斜杠时 model 字段仍正确（不能靠切 label 取模型）', () => {
    const state = makeState({
      api: {
        provider: 'deepseek',
        model: 'top-level',
        active_api: '',
        profiles: [{ name: 'third', provider: 'third-party/openai', model: 'gpt-6.1-sol' }],
      } as never,
      sessionApiOverridesByCore: { '': { [SESSION]: 'third' } },
    });

    const got = effectiveSessionApi(state, SESSION, null, null);
    // label 里出现两个斜杠 —— 按分隔符切分会把 provider 切坏。
    expect(got.label).toBe('third-party/openai / gpt-6.1-sol');
    expect(got.provider).toBe('third-party/openai');
    expect(got.model).toBe('gpt-6.1-sol');
  });
});

describe('sessionApiPersistent', () => {
  it('只有工作区通道有持久化载体（Core 侧同判据）', () => {
    expect(sessionApiPersistent('local:workspace:echo-agent/api:local_user')).toBe(true);
    expect(sessionApiPersistent('local:tui:alix:local_user')).toBe(false);
  });
});

it('同名 Agent 按会话 Core 取指定型号，而非管理面 Core', () => {
  const state = makeState({
    activeRegion: 'a',
    teams: [
      { ...persona('Echo', 'vendor:wrong'), core: 'a' },
      { ...persona('Echo', 'vendor:llama3:8b'), core: 'b' },
    ] as never,
    apiPoolByCore: { b: { active_api: '', profiles: [
      { name: 'vendor', provider: 'remote', model: 'default' },
    ] } } as never,
  });
  expect(effectiveSessionApi(state, SESSION, 'Echo', 'b').label).toBe('remote / llama3:8b');
});
