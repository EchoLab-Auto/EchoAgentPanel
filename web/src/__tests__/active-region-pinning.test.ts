// 会话标签跟着 activeRegion 漂到别的 core（2026-11 用户报障）。
//
// 症状：刷新后「属于 core 的标签」全部变成「docker-bin 的」。
//
// 成因链（三处"用别的 core 的条目覆盖当前 core"）：
//   1. App.vue 的 TeamsList watcher 在**当前 core 的条目暂时缺席**（离线 /
//      尚未上报）时，回退到"首个带明确 core 的条目"——那是另一个 Core 上的
//      同名人格（不同实体），并把结果写进 activeRegion + localStorage；
//   2. ChatView 的 syncActiveTab 随即拿新的 activeRegion 建标签：同 session
//      跨 core → id 不同 → 新建标签并激活，用户看到"标签换了 core"；
//   3. 因为第 1 步**持久化**了，刷新后继续错，A 恢复也不自动切回。
//
// 本文件锁死第 1 步的决策规则（`pickTeamEntry`）与两处同类兜底：
// 已钉住的区域缺席时不动；未选定时优先**在线**节点；归属不唯一时不猜。
import { describe, it, expect, beforeEach } from 'vitest';
import { state } from '../store';
import { coreForTeam, currentRegion, pickSessionCore, pickTeamEntry } from '../state';
import type { TeamInfo } from '../protocol';
import type { UpstreamStatus } from '../state';
import { chatTabId, loadChatTabs, chatTabs } from '../chat-tabs';

function team(id: string, core: string | null): TeamInfo {
  return {
    id,
    node_id: null,
    region_name: null,
    name: id,
    description: '',
    enabled: true,
    running: true,
    system_skills: [],
    sessions: 0,
    system_prompt: '',
    disabled_tools: [],
    disabled_skills: [],
    enabled_modules: [],
    enabled_tools: [],
    enabled_skills: [],
    memory_limit_tokens: null,
    context_window_tokens: null,
    api_profile: null,
    available_modules: [],
    available_tools: [],
    core,
  };
}

function upstream(name: string, connectivity: 'online' | 'offline'): UpstreamStatus {
  return {
    name,
    url: `ws://${name}:3132`,
    token_set: true,
    access: 'direct',
    ssh: null,
    online: connectivity === 'online',
    connectivity,
    auth: 'ok',
    last_error: null,
    last_checked: 0,
    source: 'manual',
  };
}

describe('已钉住的区域不因条目缺席而漂移', () => {
  beforeEach(() => {
    state.teams = [];
    state.sessions = [];
    state.upstreams = [];
    state.activeTeamId = 'base';
    state.activeRegion = 'core';
    state.knownCores = new Set(['core', 'docker-bin']);
  });

  it('当前 core 离线、只剩别人的同名人格：保持不动（不返回别人的条目）', () => {
    // 快照里只有 docker-bin 上的 base —— core 的 TeamsList 还没到 / 已离线。
    const matches = [team('base', 'docker-bin')];
    expect(pickTeamEntry(state, matches, 'core')).toBeNull();
  });

  it('当前 core 的条目到达后照旧钉回它（不因先到的别人而改变）', () => {
    const matches = [team('base', 'docker-bin'), team('base', 'core')];
    state.upstreams = [upstream('core', 'online'), upstream('docker-bin', 'online')];
    expect(pickTeamEntry(state, matches, 'core')?.core).toBe('core');
  });

  it('未选定区域时优先在线节点，即使离线条目排在前', () => {
    // 合并列表可能把离线节点的条目排在前面。
    const matches = [team('base', 'docker-bin'), team('base', 'core')];
    state.upstreams = [upstream('docker-bin', 'offline'), upstream('core', 'online')];
    expect(pickTeamEntry(state, matches, null)?.core).toBe('core');
  });

  it('没有 upstreams 快照（单上游/未轮询）时退回首个带归属的条目', () => {
    const matches = [team('base', 'core')];
    expect(pickTeamEntry(state, matches, null)?.core).toBe('core');
  });

  it('没有任何同名条目时返回 null（不猜一个不存在的目标）', () => {
    expect(pickTeamEntry(state, [], 'core')).toBeNull();
  });
});

describe('同类的"取首个带 core 的条目"兜底不再跨 core 猜', () => {
  beforeEach(() => {
    state.teams = [];
    state.sessions = [];
    state.upstreams = [];
    state.activeTeamId = 'base';
    state.activeRegion = 'core';
    state.knownCores = new Set(['core', 'docker-bin']);
  });

  it('coreForTeam：指定 core 上没有人格时，优先在线节点而不是首个条目', () => {
    state.teams = [team('other', 'docker-bin'), team('other', 'core')];
    state.upstreams = [upstream('docker-bin', 'offline'), upstream('core', 'online')];
    expect(coreForTeam(state, 'other', null)).toBe('core');
  });

  it('coreForTeam：preferCore 命中时原样返回（用户显式选择优先）', () => {
    state.teams = [team('other', 'core'), team('other', 'docker-bin')];
    state.upstreams = [upstream('core', 'offline'), upstream('docker-bin', 'online')];
    expect(coreForTeam(state, 'other', 'core')).toBe('core');
  });

  it('currentRegion：activeRegion 未定时不落回离线节点', () => {
    state.activeRegion = null;
    state.teams = [team('base', 'docker-bin'), team('base', 'core')];
    state.upstreams = [upstream('docker-bin', 'offline'), upstream('core', 'online')];
    expect(currentRegion(state)).toBe('core');
  });

  it('currentRegion：activeRegion 已定时原样返回（哪怕该节点离线）', () => {
    state.teams = [team('base', 'docker-bin'), team('base', 'core')];
    state.upstreams = [upstream('core', 'offline'), upstream('docker-bin', 'online')];
    expect(currentRegion(state)).toBe('core');
  });
});

describe('会话归属解析：不猜跨 core 的同名会话', () => {
  beforeEach(() => {
    state.teams = [];
    state.sessions = [];
    state.upstreams = [];
    state.activeTeamId = 'base';
    state.activeRegion = 'core';
  });

  it('钉住当前区域那一份（即使别人的排在前面）', () => {
    const candidates = [{ core: 'docker-bin' }, { core: 'core' }];
    expect(pickSessionCore(state, candidates)).toBe('core');
  });

  it('没有 activeRegion 且候选跨 core：不猜（undefined）', () => {
    state.activeRegion = null;
    const candidates = [{ core: 'docker-bin' }, { core: 'core' }];
    expect(pickSessionCore(state, candidates)).toBeUndefined();
  });

  it('没有 activeRegion 但归属唯一：采用它', () => {
    state.activeRegion = null;
    const candidates = [{ core: null }, { core: 'core' }];
    expect(pickSessionCore(state, candidates)).toBe('core');
  });

  it('当前区域没有同名会话、别的 core 只有一份：采用那一份（用户确实点的是它）', () => {
    const candidates = [{ core: 'docker-bin' }];
    expect(pickSessionCore(state, candidates)).toBe('docker-bin');
  });
});

describe('标签身份：core 变了就是另一个目标（正是漂移会被看见的原因）', () => {
  beforeEach(() => {
    chatTabs.value = [];
    sessionStorage.clear();
  });

  it('同一会话在两个 core 上是两个不同的标签身份', () => {
    expect(chatTabId('core', 'base', 'local:tui::local_user')).not.toBe(
      chatTabId('docker-bin', 'base', 'local:tui::local_user'),
    );
  });

  it('还原后标签保持存储里的 core（不会因为当前 activeRegion 改写）', () => {
    sessionStorage.setItem(
      'echo-panel-chat-tabs',
      JSON.stringify([
        { id: chatTabId('core', 'base', 'local:tui::local_user'), core: 'core', teamId: 'base', sessionId: 'local:tui::local_user' },
      ]),
    );
    // 让 loaded 标志失效：测试里直接重建模块代价大，改为断言 loadChatTabs 的行为
    // （幂等标志只影响 ensureChatTabsLoaded）。
    loadChatTabs();
    expect(chatTabs.value[0]?.core).toBe('core');
  });
});
