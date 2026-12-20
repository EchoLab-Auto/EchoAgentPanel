//! 供应商通道的**渲染派生层**契约（`src/api-providers.ts`）。
//!
//! 2026-12 二次修订后，Panel 不再持有通道清单——表由 Core 经 `ApiChannels`
//! 事件下发。本文件锁的是派生逻辑本身：
//!
//! - 查找：provider 名 + 别名（与 Core 同口径），未知走兜底；
//! - 分组：按大类 id，保持 Core 给的顺序；
//! - 余额：复刻 Core 的判定顺序（provider 自带能力 → 全表域名 → 无）；
//! - 老 Core 兜底：没有表时字段全显示，余额只认 DeepSeek 域名。
//!
//! 表数据用 `api-channel-fixture.ts`（形状与 Core 的下发一致）。表本身的正确性
//! 由 Core 的 `channels::tests` 守——那里能直接调 `create_provider`。

import { describe, it, expect } from 'vitest';
import {
  balanceKindOf,
  categoriesOf,
  channelsOf,
  specFor,
  specForOrFallback,
  specsInCategory,
} from '../api-providers';
import { TABLE, cloneTable } from './api-channel-fixture';

describe('api-providers · 查找', () => {
  it('provider 名 → 规格', () => {
    expect(specFor(TABLE, 'deepseek')?.label).toBe('DeepSeek');
    expect(specFor(TABLE, '  deepseek  ')?.provider).toBe('deepseek');
  });

  it('别名与主名同规格（旧配置里存的是别名）', () => {
    expect(specFor(TABLE, 'claude')?.provider).toBe('anthropic');
    expect(specFor(TABLE, 'moonshot-coding')?.provider).toBe('kimi');
    expect(specFor(TABLE, 'chatgpt')?.provider).toBe('openai-chatgpt');
  });

  it('未知 / 空名字：specFor 返回 null，specForOrFallback 给全有效兜底', () => {
    for (const name of ['', '   ', undefined, null, 'some-old-provider']) {
      expect(specFor(TABLE, name)).toBeNull();
      const spec = specForOrFallback(TABLE, name);
      expect(spec.base_url.used).toBe(true);
      expect(spec.api_key.used).toBe(true);
      expect(spec.thinking.used).toBe(true);
      expect(spec.reasoning.used).toBe(true);
      expect(spec.balance).toBe('none');
      // 兜底仍认 DeepSeek 域名（与加表之前的余额判定一致）
      expect(spec.balance_domains).toContain('deepseek.com');
    }
  });
});

describe('api-providers · 分组', () => {
  it('大类与通道按 Core 的顺序给出', () => {
    expect(categoriesOf(TABLE).map((c) => c.id)).toEqual([
      'official',
      'subscription',
      'gateway',
      'local',
    ]);
    expect(channelsOf(TABLE).map((c) => c.provider)).toEqual([
      'deepseek',
      'openai',
      'anthropic',
      'kimi',
      'opencode-go',
      'openai-chatgpt',
      'third-party',
      'opencode',
      'ollama',
    ]);
  });

  it('按大类过滤，且不返回别类的通道', () => {
    expect(specsInCategory(TABLE, 'local').map((c) => c.provider)).toEqual(['ollama']);
    expect(specsInCategory(TABLE, 'subscription').map((c) => c.provider)).toEqual([
      'kimi',
      'opencode-go',
      'openai-chatgpt',
    ]);
    expect(specsInCategory(TABLE, 'nope')).toEqual([]);
  });

  it('表缺失时所有访问都是空集合，不抛错', () => {
    for (const table of [null, undefined, { categories: [], channels: [] }]) {
      expect(channelsOf(table)).toEqual([]);
      expect(categoriesOf(table)).toEqual([]);
      expect(specsInCategory(table, 'official')).toEqual([]);
    }
  });
});

describe('api-providers · 余额能力（复刻 Core 判定）', () => {
  it('DeepSeek 官方 → 金额', () => {
    expect(balanceKindOf(TABLE, 'deepseek', 'https://api.deepseek.com/anthropic')).toBe('money');
  });

  it('ChatGPT 订阅 → 配额（含别名）', () => {
    expect(balanceKindOf(TABLE, 'openai-chatgpt', '')).toBe('quota');
    expect(balanceKindOf(TABLE, 'chatgpt', '')).toBe('quota');
  });

  it('OpenCode Go 订阅 → 多窗口用量（只有这一条通道有）', () => {
    expect(
      balanceKindOf(TABLE, 'opencode-go', 'https://opencode.ai/inference/go/openai/v1'),
    ).toBe('usage');
    expect(balanceKindOf(TABLE, 'opencode', 'https://opencode.ai/inference/openai/v1')).toBe('none');
  });

  it('OpenAI / Kimi / Ollama → 无查询接口', () => {
    expect(balanceKindOf(TABLE, 'openai', 'https://api.openai.com/v1')).toBe('none');
    expect(balanceKindOf(TABLE, 'kimi', 'https://api.kimi.com/coding')).toBe('none');
    expect(balanceKindOf(TABLE, 'ollama', 'http://localhost:11434/v1')).toBe('none');
  });

  it('域名特例是**全表**判定：中转站填 DeepSeek 官方端点也能查', () => {
    expect(balanceKindOf(TABLE, 'third-party', 'https://api.deepseek.com/v1')).toBe('money');
    expect(balanceKindOf(TABLE, 'third-party', 'https://one-api.example.com/v1')).toBe('none');
  });

  it('空域名条目不得匹配任何地址（否则处处能查余额）', () => {
    const table = cloneTable();
    const ollama = table.channels.find((c) => c.provider === 'ollama')!;
    ollama.balance_domains = [''];
    expect(balanceKindOf(table, 'ollama', 'https://api.openai.com/v1')).toBe('none');
  });

  it('老 Core（无表）：退回加表之前的行为——只认 DeepSeek 域名', () => {
    expect(balanceKindOf(null, 'deepseek', 'https://api.deepseek.com/anthropic')).toBe('money');
    expect(balanceKindOf(null, 'openai-chatgpt', '')).toBe('none');
    expect(balanceKindOf(null, 'third-party', 'https://api.deepseek.com/v1')).toBe('money');
    expect(balanceKindOf(null, 'openai', 'https://api.openai.com/v1')).toBe('none');
  });
});

describe('api-providers · 字段有效性来自 Core 表', () => {
  it('ChatGPT 订阅：地址 / 密钥 / 思考模式都标为不读，且各有解释', () => {
    const spec = specFor(TABLE, 'openai-chatgpt')!;
    expect(spec.base_url.used).toBe(false);
    expect(spec.api_key.used).toBe(false);
    expect(spec.thinking.used).toBe(false);
    expect(spec.reasoning.used).toBe(true);
    expect(spec.base_url.note).toBeTruthy();
    expect(spec.api_key.note).toBeTruthy();
    expect(spec.thinking.note).toBeTruthy();
    expect(spec.login).toBe('chatgpt');
  });

  it('Ollama：只用 base_url / model', () => {
    const spec = specFor(TABLE, 'ollama')!;
    expect(spec.base_url.used).toBe(true);
    expect(spec.api_key.used).toBe(false);
    expect(spec.thinking.used).toBe(false);
    expect(spec.reasoning.used).toBe(false);
  });

  it('派生层不按 provider 名分支：把任何一条通道的规则改成"不读"，渲染就跟着变', () => {
    const table = cloneTable();
    const deepseek = table.channels.find((c) => c.provider === 'deepseek')!;
    deepseek.api_key = { used: false, note: '假想的规则' };
    expect(specFor(table, 'deepseek')!.api_key.used).toBe(false);
  });
});
