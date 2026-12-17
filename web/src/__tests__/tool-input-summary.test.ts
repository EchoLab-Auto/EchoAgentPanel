//! 工具入参摘要（`summarizeArguments`）与 Core 的一致性契约。
//!
//! ## 为什么需要这个测试
//!
//! 同一次工具调用有**两条显示路径**：
//! - 实时：`state.ts` 的 `ToolCall` 分支调 `summarizeArguments(e.arguments)`；
//! - 历史 / 刷新：Core 的 `summarize_tool_input`（摘要）随时间线下发。
//!
//! 两条路径口径不一致的后果是「刷新一下同一次调用换了样子」。2026-12 之前
//! 两边都是 `{key=value}` 摘要：多行命令被压成一行、截到 120/160/200 字，
//! bash 展开卡里读不出命令长什么样。本文件把新口径钉住：
//! - 带字符串 `command` 的入参 → **命令原文**（保留换行）；
//! - 其余对象 → `{k=v · k=v}` 短摘要（敏感键 `[已隐藏]`）；
//! - 截断上限 2000 字符（Core 的 `TOOL_INPUT_MAX_CHARS`）。
//!
//! 改动本节任何一条断言之前，先去改 Core（`timeline_text.rs`）。

import { describe, it, expect } from 'vitest';
import { summarizeArguments, TOOL_INPUT_MAX_CHARS } from '../state_domains/helpers';

describe('summarizeArguments 与 Core 的一致性', () => {
  it('bash 的 command 直接给原文，保留换行（不套 {command=…} 外壳）', () => {
    const command = 'cd /tmp && ls\n\necho done';
    expect(summarizeArguments(JSON.stringify({ command }))).toBe(command);
  });

  it('带 timeout_secs 的 bash 入参同样给命令原文（其余字段略去）', () => {
    const command = 'git log --oneline -6 | cat';
    expect(summarizeArguments(JSON.stringify({ command, timeout_secs: 300 }))).toBe(command);
  });

  it('没有 command 字段的入参走 {k=v · k=v} 摘要', () => {
    expect(
      summarizeArguments(JSON.stringify({ path: '/tmp/x', start_line: 1 })),
    ).toBe('{path=/tmp/x · start_line=1}');
  });

  it('敏感键的值显示为 [已隐藏]（与 Core 的敏感键口径一致）', () => {
    const out = summarizeArguments(JSON.stringify({ api_key: 'sk-secret', path: '/tmp' }));
    expect(out).toContain('[已隐藏]');
    expect(out).not.toContain('sk-secret');
  });

  it('字符串字段折叠空白并截到 80 字；数组/对象只报条目数', () => {
    const long = 'x'.repeat(100);
    const out = summarizeArguments(JSON.stringify({ path: long, items: [1, 2, 3], meta: { a: 1 } }));
    expect(out).toContain(`path=${'x'.repeat(80)}…`);
    expect(out).toContain('items=[3 项]');
    expect(out).toContain('meta={1 项}');
  });

  it('非 JSON 入参保留原文（不再压成一行）', () => {
    expect(summarizeArguments('line1\nline2')).toBe('line1\nline2');
  });

  it('超长命令按字符截断到 2000，保留开头 + 省略号', () => {
    const command = 'a'.repeat(TOOL_INPUT_MAX_CHARS + 10);
    const out = summarizeArguments(JSON.stringify({ command }));
    expect(out).toBe(`${'a'.repeat(TOOL_INPUT_MAX_CHARS)}…`);
    expect(TOOL_INPUT_MAX_CHARS).toBe(2000);
  });

  it('CRLF 统一成 LF，尾部空白去掉', () => {
    expect(summarizeArguments(JSON.stringify({ command: 'a\r\nb  \n' }))).toBe('a\nb');
  });
});
