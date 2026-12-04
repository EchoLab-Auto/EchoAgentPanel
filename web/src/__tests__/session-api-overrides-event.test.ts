//! 会话级 API 覆盖：由 Core 下发，Panel 只读。
//!
//! ## 历史（这段测试替换掉了一份 localStorage 缓存测试）
//!
//! 曾经的真实缺口：Core 只给**工作区通道**持久化会话级覆盖，
//! `local:tui:` / QQ / shell 这些通道的覆盖只活在 `session_providers` 内存里。
//! 于是刷新页面后 Panel 读不到它（唯一携带会话覆盖的事件 `WorkspaceSessions`
//! 只描述工作区对话），徽标回落成 persona 值，而 Core 其实仍在按覆盖路由。
//!
//! Panel 当时的补偿是把这类覆盖记进 localStorage、连上 Core 时重放。它解决了
//! 第一个缺口，但引入了**第二份真相**：两个浏览器同时开，A 设 deepseek、B 拿
//! 旧缓存回放 kimi——Core 的路由只可能是其中一个，而 B 的重放会覆盖 A 的选择。
//!
//! 现在 Core 持久化全部通道的覆盖并随 `SessionApiOverrides` 事件下发，与路由
//! 依据同源。本测试锁定 Panel 侧的三条消费契约。

import { beforeEach, describe, expect, it } from 'vitest';

import { initialState, reduce } from '../state';
import type { AppState } from '../state';
import type { BackendEvent } from '../protocol';
import {
  effectiveSessionApi,
  sessionOverrideOf,
  setSessionOverrideOptimistic,
} from '../session-api';

const TUI = 'local:tui::local_user';
const WORKSPACE = 'local:workspace:echo-agent/v:local_user';

/**
 * 造一条 `SessionApiOverrides`。
 *
 * `core` 是**来源上游**（`store.dispatch` 在真实链路里会把它注入到载荷），
 * 覆盖表按它分桶。缺省不传 = 单上游无信封，落到空串桶。
 */
function overridesEvent(
  overrides: { session_id: string; profile: string }[],
  team_id: string | null = 'alice',
  core?: string,
): BackendEvent {
  const body: Record<string, unknown> = { team_id, overrides };
  if (core !== undefined) body.core = core;
  return { SessionApiOverrides: body } as BackendEvent;
}

let state: AppState;

beforeEach(() => {
  state = initialState();
  state.activeTeamId = 'alice';
});

describe('SessionApiOverrides 事件', () => {
  it('覆盖所有通道（不只工作区）：TUI 会话的选择也能显示', () => {
    state = reduce(
      state,
      overridesEvent([
        { session_id: TUI, profile: 'deepseek' },
        { session_id: WORKSPACE, profile: 'kimi' },
      ]),
    );

    expect(sessionOverrideOf(state, TUI, null)).toBe('deepseek');
    expect(sessionOverrideOf(state, WORKSPACE, null)).toBe('kimi');
  });

  it('整体替换而不是合并：某会话不再出现 = 它已经没有覆盖', () => {
    state = reduce(state, overridesEvent([{ session_id: TUI, profile: 'deepseek' }]));
    expect(sessionOverrideOf(state, TUI, null)).toBe('deepseek');

    // 用户在别处清除（或 Core 重启后该条未恢复）：不再出现在快照里
    state = reduce(state, overridesEvent([]));
    expect(
      sessionOverrideOf(state, TUI, null),
      '合并会让已清除的条目永远留在前端',
    ).toBeUndefined();
  });

  it('Core 回推覆盖乐观值（用户刚点的选择以 Core 为准）', () => {
    // 选择器点选后本地先改（避免等一个往返）
    setSessionOverrideOptimistic(state, TUI, null, 'kimi');
    // Core 说实际生效的是 deepseek（例如 profile 构建失败后回落到上一个）
    state = reduce(state, overridesEvent([{ session_id: TUI, profile: 'deepseek' }]));
    expect(sessionOverrideOf(state, TUI, null)).toBe('deepseek');
  });

  // 这条钉住 Core 侧「进程级快照」的契约：`team_id` 缺省 = 这份载荷是**全进程**
  // 的，不是某个 agent 的切片。Core 过去按团队发局部表，而 Panel 这里是整体
  // 替换——于是刷新（RequestState）时那个没有任何覆盖的 agent 一回消息，整张
  // 表就被替成空的，表现为「换完会话模型一刷新就变回去」（2026-11 用户报障）。
  it('team_id 缺省 = 进程级快照，无论当前激活哪个 agent 都整份采纳', () => {
    state.activeTeamId = 'echocode';
    state = reduce(
      state,
      overridesEvent(
        [
          { session_id: TUI, profile: 'deepseek' },
          { session_id: WORKSPACE, profile: 'opencode' },
        ],
        null,
      ),
    );
    expect(sessionOverrideOf(state, TUI, null)).toBe('deepseek');
    expect(sessionOverrideOf(state, WORKSPACE, null)).toBe('opencode');
  });

  it('其他 agent 的覆盖不串显', () => {
    state = reduce(
      state,
      overridesEvent([{ session_id: TUI, profile: 'deepseek' }], '别人'),
    );
    expect(sessionOverrideOf(state, TUI, null)).toBeUndefined();
  });

  it('旧 Core 帧（team_id 缺省）放行', () => {
    state = reduce(state, overridesEvent([{ session_id: TUI, profile: 'deepseek' }], null));
    expect(sessionOverrideOf(state, TUI, null)).toBe('deepseek');
  });

  it('空 profile 的条目要保留（= 显式继承，不是"没有条目"）', () => {
    // 2026-12：Core 用空 profile 表达"用户明确选择跟随 agent 默认"
    // （`profile: None`）。过滤掉它，前端就分不清"我点过跟随"和"没设过"，
    // 而这两种状态在 Core 侧的迁移判定上是相反的。
    state = reduce(state, overridesEvent([{ session_id: TUI, profile: '' }]));
    expect(sessionOverrideOf(state, TUI, null)).toBe('');
  });

  // ── 多上游（2026-12 修复）────────────────────────────────────────────
  //
  // 现场：面板同时连 `core` 与 `docker-bin` 两台。每次 `RequestState` 两台都回
  // 这条事件，`core` 带 2 条覆盖、`docker-bin` 带 0 条且稳定晚约 45ms。此前用
  // 一张扁平表 + 整体替换，于是**后到的空表把先到的整片抹掉**——用户看到状态行
  // 回落成 persona 值、徽标全空，而 Core 仍在按覆盖路由。
  //
  // 用户报障原话：「我 panel 上看到的和实际使用的 api 不同」。
  it('后到的空表不许抹掉别的 Core 的覆盖（本次报障的回归守卫）', () => {
    state = reduce(state, overridesEvent([{ session_id: TUI, profile: 'opencode go' }], null, 'core'));
    expect(state.sessionApiOverridesByCore['core']![TUI]).toBe('opencode go');

    // 另一台 Core 回空表（它确实没有任何覆盖）
    state = reduce(state, overridesEvent([], null, 'docker-bin'));

    expect(
      state.sessionApiOverridesByCore['core']![TUI],
      'docker-bin 的空快照只该清空它自己那一桶',
    ).toBe('opencode go');
    expect(state.sessionApiOverridesByCore['docker-bin']).toEqual({});
  });

  it('两台 Core 各存各的：同名会话互不覆盖', () => {
    // 每台 Core 都有 local:tui::local_user，各自的覆盖指向不同 profile
    state = reduce(state, overridesEvent([{ session_id: TUI, profile: 'opencode go' }], null, 'core'));
    state = reduce(state, overridesEvent([{ session_id: TUI, profile: 'deepseek' }], null, 'docker-bin'));

    expect(state.sessionApiOverridesByCore['core']![TUI]).toBe('opencode go');
    expect(state.sessionApiOverridesByCore['docker-bin']![TUI]).toBe('deepseek');
  });

  it('桶内仍然是整体替换：同一台 Core 自己清掉的条目不许残留', () => {
    state = reduce(state, overridesEvent([{ session_id: TUI, profile: 'deepseek' }], null, 'core'));
    state = reduce(state, overridesEvent([], null, 'core'));
    expect(state.sessionApiOverridesByCore['core']![TUI]).toBeUndefined();
  });

  it('单上游（无 core 信封）落空串桶，与分桶之前等价', () => {
    state = reduce(state, overridesEvent([{ session_id: TUI, profile: 'deepseek' }]));
    expect(state.sessionApiOverridesByCore['']![TUI]).toBe('deepseek');
    // 真实链路里单上游也不会命中别的桶
    expect(state.sessionApiOverridesByCore['core']).toBeUndefined();
  });
});

describe('WorkspaceSessions 不再推导覆盖', () => {
  it('对话文档里的 api_profile 不写进覆盖表（单一作者）', () => {
    // 文档里有 api_profile，但 Core 的路由状态里没有它 → 不应显示
    state = reduce(state, {
      WorkspaceSessions: {
        team_id: 'alice',
        sessions: [
          {
            id: 'ws',
            name: 'ws',
            description: '',
            directories: [],
            conversations: [
              { id: 'main', name: '主对话', legacy: true, api_profile: '陈旧的值' },
            ],
            last_conversation: null,
          },
        ],
        active: 'ws',
        active_conversation: 'main',
      },
    } as BackendEvent);

    expect(
      sessionOverrideOf(state, WORKSPACE, null),
      '两处都写会让同一个键有两个作者：清除覆盖时这里仍从陈旧文档推导出旧值',
    ).toBeUndefined();
  });
});

describe('供应商池按 Core 分桶（2026-12）', () => {
  /**
   * 为什么池也要分桶：`state.api` 只装管理面（activeRegion）那台，而解析
   * "这条会话用哪个 provider/model"要用**会话所属那台**的池。实测两台的池
   * 不同（`core` 有 `opencode go`/`deepseek`/`openai`，`docker-bin` 只有
   * `deepseek`），用错池会让 profile 名解析不到、静默回落成错台的顶层配置。
   */
  function poolEvent(
    core: string,
    active_api: string,
    profiles: { name: string; provider: string; model: string }[],
  ): BackendEvent {
    return {
      ApiProfilesUpdated: { active_api, profiles, core },
    } as unknown as BackendEvent;
  }

  it('两台 Core 的池各存各的，互不覆盖', () => {
    state = reduce(
      state,
      poolEvent('core', 'openai', [
        { name: 'opencode go', provider: 'opencode-go', model: 'deepseek-v4.1-flash' },
        { name: 'openai', provider: 'openai-chatgpt', model: 'gpt-6.2-sol' },
      ]),
    );
    state = reduce(state, poolEvent('docker-bin', 'deepseek', [
      { name: 'deepseek', provider: 'deepseek', model: 'deepseek-flash' },
    ]));

    expect(state.apiPoolByCore['core']!.profiles.map((p) => p.name)).toEqual([
      'opencode go',
      'openai',
    ]);
    expect(state.apiPoolByCore['docker-bin']!.profiles.map((p) => p.name)).toEqual(['deepseek']);
    // 单值槽（管理面视图）不因这两条事件被改写：activeRegion 还是 null，两条
    // 都过不了 `managementCoreCurrent`。
    expect(state.api).toBeNull();
  });

  it('会话解析用自己那台 Core 的池：同名 profile 在两台指向不同 model 也不串', () => {
    state.sessions = [
      { id: TUI, team_id: 'alice', core: 'core' } as never,
      { id: WORKSPACE, team_id: 'alice', core: 'docker-bin' } as never,
    ];
    state = reduce(
      state,
      poolEvent('core', '', [{ name: 'opencode go', provider: 'opencode-go', model: 'deepseek-v4.1-flash' }]),
    );
    state = reduce(
      state,
      poolEvent('docker-bin', '', [{ name: 'opencode go', provider: 'someone-else', model: 'other-model' }]),
    );
    state = reduce(state, overridesEvent([{ session_id: TUI, profile: 'opencode go' }], null, 'core'));
    state = reduce(state, overridesEvent([{ session_id: WORKSPACE, profile: 'opencode go' }], null, 'docker-bin'));

    const onCore = effectiveSessionApi(state, TUI, 'alice', 'core');
    const onDocker = effectiveSessionApi(state, WORKSPACE, 'alice', 'docker-bin');
    expect(onCore.model).toBe('deepseek-v4.1-flash');
    expect(onDocker.model).toBe('other-model');
    expect(onCore.name).toBe(onDocker.name);
  });
});
