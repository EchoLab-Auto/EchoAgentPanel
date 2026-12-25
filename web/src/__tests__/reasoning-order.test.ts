//! 推理条目的时序与去重（2026-12 顺序修复后的契约）。
//!
//! ## 顺序不变量（见 echo-session/src/log.rs）
//!
//! Core 的事件日志只追加，同会话的轮次由会话闸门串行 → `SessionHistory`
//! 派生的顺序就是该会话的顺序；实时窗口是同一份日志的投影。面板只做
//! 「快照 ⊕ 窗口新条目」的拼接，**不按 time 重新落位**
//! （`timeInsertIndexFrom` / `reorderLateArrivals` 已删）：
//!
//! - 快照里已有的推理（含线上瘦身后的截断文本）→ 被认领，不重复；
//! - 快照之后的新推理 → 接在末尾（按窗口顺序）；
//! - 水位线内（seq ≤ baseSeq）未命中的推理：快照**完整**时保留豁免（旧版
//!   Core 的快照不含推理）；快照**不完整**时视为已覆盖（否则更早的推理会被
//!   当成「快照之后的新条目」接到会话末尾）。不完整 = 被 limit 截断
//!   （`truncated`），或只含最近一次压缩之后的一段（`hasOlder` /
//!   `olderUnavailable`）。
import { describe, it, expect, beforeEach } from 'vitest';
import { state } from '../store';
import { sessionMessagesFor } from '../state';
import { sessionScopedKey } from '../keys';
import type { DisplayMessage } from '../state';

const SID = 'local:tui::local_user';
const TEAM = 'Alice';

function msg(over: Partial<DisplayMessage>): DisplayMessage {
  return {
    key: over.key ?? 'x',
    role: over.role ?? 'backend',
    content: over.content ?? '',
    time: over.time ?? 0,
    sessionId: SID,
    ...over,
  } as DisplayMessage;
}

const histKey = () => sessionScopedKey(null, TEAM, SID);

function seedHist(messages: DisplayMessage[], baseSeq = 100) {
  state.sessionHistory[histKey()] = {
    messages,
    total: messages.length,
    truncated: false,
    baseSeq,
  };
}

const roles = (list: DisplayMessage[]) => list.map((m) => m.role);

beforeEach(() => {
  state.trunk = [];
  state.teams = [{ id: TEAM, name: TEAM, description: '', enabled: true, sessions: 0 } as never];
  state.activeTeamId = TEAM;
  state.activeRegion = null;
  state.sessionHistory = {};
  state.teamTimelines = {};
  state.trunkTeamId = null;
  state.activities = {};
});

describe('推理的时序位置（快照顺序即权威顺序）', () => {
  it('快照含推理：窗口里的副本被认领，不重复、不改顺序', () => {
    seedHist([
      msg({ key: 'h1', role: 'user', content: '问题', time: 100 }),
      msg({ key: 'h2', role: 'reasoning', content: '思考', time: 105 }),
      msg({ key: 'h3', role: 'backend', content: '回答', time: 110 }),
    ]);
    state.trunk = [
      msg({ key: 'r1', role: 'reasoning', content: '思考', time: 105 }),
      msg({ key: 'r2', role: 'backend', content: '回答', time: 110 }),
    ];

    const out = sessionMessagesFor(state, SID, TEAM);
    expect(roles(out)).toEqual(['user', 'reasoning', 'backend']);
    expect(out.find((m) => m.role === 'reasoning')?.content).toBe('思考');
  });

  it('线上瘦身（240 字 + 标记）与历史全文视为同一条', () => {
    const full = 'A'.repeat(400);
    seedHist([
      msg({ key: 'h1', role: 'user', content: '问题', time: 100 }),
      msg({ key: 'h2', role: 'reasoning', content: full, time: 105 }),
      msg({ key: 'h3', role: 'backend', content: '回答', time: 110 }),
    ]);
    // 线上条目被 elide_reasoning_for_wire 截断
    const elided = `${'A'.repeat(240)}…\n（较早的推理已截断：原文 400 字）`;
    state.trunk = [msg({ key: 'r1', role: 'reasoning', content: elided, time: 105 })];

    const out = sessionMessagesFor(state, SID, TEAM);
    expect(roles(out)).toEqual(['user', 'reasoning', 'backend']);
    // 保留历史里的全文（不被截断版覆盖）
    expect(out.find((m) => m.role === 'reasoning')?.content).toBe(full);
  });

  it('快照之后的新推理按窗口顺序接在末尾', () => {
    seedHist([
      msg({ key: 'h1', role: 'user', content: '问题', time: 100 }),
      msg({ key: 'h2', role: 'backend', content: '回答', time: 110 }),
    ]);
    state.trunk = [
      msg({ key: 'r1', role: 'reasoning', content: '第一段', time: 200 }),
      msg({ key: 'r2', role: 'reasoning', content: '第二段', time: 210 }),
    ];

    const out = sessionMessagesFor(state, SID, TEAM);
    expect(roles(out)).toEqual(['user', 'backend', 'reasoning', 'reasoning']);
  });

  it('推理不按 seq 水位线过滤（旧日志没有 Reasoning 事件）', () => {
    seedHist(
      [
        msg({ key: 'h1', role: 'user', content: '问题', time: 100 }),
        msg({ key: 'h2', role: 'backend', content: '回答', time: 110 }),
      ],
      100,
    );
    // 推理带 seq 且落在水位线内：非推理条目会被当作已覆盖跳过，推理不能。
    state.trunk = [msg({ key: 'r1', role: 'reasoning', content: '思考', time: 105, seq: 40 })];

    const out = sessionMessagesFor(state, SID, TEAM);
    expect(out.some((m) => m.role === 'reasoning' && m.content === '思考')).toBe(true);
    // 快照没有这条推理 → 作为快照之后的新条目接在末尾（不按 time 插队）。
    expect(roles(out)).toEqual(['user', 'backend', 'reasoning']);
  });

  it('快照被 limit 截断时：水位线内未命中的推理视为已覆盖，不接到末尾', () => {
    // 现场（2026-12）：SessionHistory 只带最近 300 条；更早的窗口条目（推理）
    // 不在快照里、seq 又 ≤ baseSeq → 旧逻辑「推理永不按水位线丢」把它们当作
    // 快照之后的新条目接到会话末尾 → 答完之后挂着一排「思考」chip。
    state.sessionHistory[histKey()] = {
      messages: [
        msg({ key: 'h1', role: 'user', content: '问题', time: 100 }),
        msg({ key: 'h2', role: 'backend', content: '回答', time: 300 }),
      ],
      total: 400,
      truncated: true,
      baseSeq: 9000,
    };
    state.trunk = [
      msg({ key: 'r1', role: 'reasoning', content: '快照没覆盖到的旧推理', time: 105, seq: 8000 }),
    ];

    const out = sessionMessagesFor(state, SID, TEAM);
    expect(roles(out)).toEqual(['user', 'backend']);
  });

  it('快照只含压缩边界之后的一段（hasOlder）时：压缩前的旧推理同样不接到末尾', () => {
    // 现场（2026-12-25）：会话 17:48 被压缩过（replaced_count 2220）。
    // SessionHistory 派生只含压缩边界之后的一段（61 条、truncated=false、
    // has_older=true）；窗口里压缩前的 326 条推理 seq 仍在水位线内、又不在
    // 快照里 → 旧条件只看 truncated，把 18:30:36 的回答下面接出一排「思考」，
    // 最末一条是 17:47:59 那段。
    state.sessionHistory[histKey()] = {
      messages: [
        msg({
          key: 'h0',
          role: 'system',
          content: '上下文已压缩 · 替换 2220 条事件',
          time: 0,
          archive: 'echo-sessions-base-precompact.json',
        }),
        msg({ key: 'h1', role: 'reasoning', content: '压缩后的新推理', time: 200 }),
        msg({ key: 'h2', role: 'backend', content: '最新回答', time: 210 }),
      ],
      total: 3,
      truncated: false,
      hasOlder: true,
      baseSeq: 9000,
    };
    state.trunk = [
      msg({ key: 'r1', role: 'reasoning', content: '压缩前的旧推理', time: 105, seq: 8000 }),
      msg({ key: 'b1', role: 'backend', content: '最新回答', time: 210, seq: 9000 }),
    ];

    const out = sessionMessagesFor(state, SID, TEAM);
    expect(out.map((m) => m.content)).toEqual([
      '上下文已压缩 · 替换 2220 条事件',
      '压缩后的新推理',
      '最新回答',
    ]);
  });

  it('归档被轮转清理（olderUnavailable）时：水位线内未命中的旧推理也不接到末尾', () => {
    state.sessionHistory[histKey()] = {
      messages: [msg({ key: 'h1', role: 'backend', content: '回答', time: 300 })],
      total: 1,
      truncated: false,
      hasOlder: false,
      olderUnavailable: true,
      baseSeq: 9000,
    };
    state.trunk = [
      msg({ key: 'r1', role: 'reasoning', content: '压缩前的旧推理', time: 105, seq: 8000 }),
    ];

    const out = sessionMessagesFor(state, SID, TEAM);
    expect(roles(out)).toEqual(['backend']);
  });
});
