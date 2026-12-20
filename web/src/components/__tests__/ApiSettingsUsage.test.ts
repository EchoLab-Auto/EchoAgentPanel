//! OpenCode Go 用量窗口在 API 设置卡片上的显示契约。
//!
//! - 能力来自 Core 的通道表（`balance: 'usage'`）——组件不按 provider 名分支；
//! - 进设置页自动查一次（不必先点「查用量」）；
//! - 查询结果带 `usage_windows` 时，卡片显示三行「标签 + 进度条 + 百分比」。

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';

const sendCommand = vi.fn();
vi.mock('../../connection', () => ({
  sendCommand: (...args: unknown[]) => sendCommand(...args),
  sendPending: vi.fn((command: unknown) => sendCommand(command)),
}));

import ApiSettings from '../ApiSettings.vue';
import { state } from '../../store';
import { reduce } from '../../state';
import { TABLE } from '../../__tests__/api-channel-fixture';
import type { BackendEvent } from '../../protocol';

function seed() {
  state.apiChannels = TABLE;
  state.apiBalances = {};
  state.apiTests = {};
  state.api = {
    provider: 'opencode-go',
    model: 'deepseek-v4.1-flash',
    models: [],
    base_url: 'https://opencode.ai/inference/go/openai/v1',
    api_key_set: true,
    thinking: 'enabled',
    reasoning_effort: 'max',
    system_prompt: '',
    active_api: '',
    profiles: [
      {
        name: 'opencode go',
        provider: 'opencode-go',
        model: 'deepseek-v4.1-flash',
        models: [],
        base_url: 'https://opencode.ai/inference/go/openai/v1',
        api_key_set: true,
        thinking: 'enabled',
        reasoning_effort: 'max',
        proxy: 'auto',
      },
      {
        name: 'deepseek',
        provider: 'deepseek',
        model: 'deepseek-v4-flash',
        models: [],
        base_url: 'https://api.deepseek.com/anthropic',
        api_key_set: true,
        thinking: 'enabled',
        reasoning_effort: 'max',
        proxy: 'auto',
      },
    ],
  };
}

function cardOf(wrapper: ReturnType<typeof mount>, needle: string) {
  return wrapper.findAll('.profile-card').find((c) => c.text().includes(needle))!;
}

describe('ApiSettings · OpenCode Go 用量窗口', () => {
  beforeEach(() => {
    seed();
    sendCommand.mockClear();
  });

  it('进设置页自动查一次用量（只给 usage 能力的通道）', () => {
    mount(ApiSettings);
    const queried = sendCommand.mock.calls
      .filter((call) => {
        const cmd = call[0] as { QueryApiBalance?: { name?: string } } | string;
        return typeof cmd === 'object' && cmd !== null && 'QueryApiBalance' in cmd;
      })
      .map((call) => (call[0] as { QueryApiBalance: { name: string } }).QueryApiBalance.name);
    expect(queried).toEqual(['opencode go']);
    expect(queried).not.toContain('deepseek');
  });

  it('未查询时显示「用量未查询」与「查用量」按钮', () => {
    const wrapper = mount(ApiSettings);
    const card = cardOf(wrapper, 'opencode-go /');
    expect(card.text()).toContain('用量未查询');
    expect(card.text()).toContain('查用量');
    expect(card.text()).not.toContain('查余额');
    // 其他通道（金额类）不受影响
    expect(cardOf(wrapper, 'deepseek /').text()).toContain('查余额');
  });

  it('收到三窗口后渲染标签 / 进度条 / 百分比，并在行 tooltip 里给重置倒计时', async () => {
    const wrapper = mount(ApiSettings);
    reduce(state, {
      ApiBalanceResult: {
        name: 'opencode go',
        ok: true,
        available: true,
        total: '',
        granted: '',
        topped_up: '',
        currency: '',
        message: 'OpenCode Go 用量：5 小时 2%，约 4 小时 58 分后重置 · 本周 10% · 本月 29%',
        quota: null,
        usage_windows: [
          { id: 'rolling', used_percent: 2, reached: false, reset_at: 0, reset_after_seconds: 4 * 3600 + 58 * 60 },
          { id: 'weekly', used_percent: 10, reached: false, reset_at: 0, reset_after_seconds: 0 },
          { id: 'monthly', used_percent: 100, reached: true, reset_at: 0, reset_after_seconds: 0 },
        ],
      },
    } as unknown as BackendEvent);
    await nextTick();

    const card = cardOf(wrapper, 'opencode-go /');
    const rows = card.findAll('.profile-card__usage-window');
    expect(rows).toHaveLength(3);
    expect(card.find('.profile-card__usage-windows').text()).toContain('5 小时');
    expect(card.find('.profile-card__usage-windows').text()).toContain('本周');
    expect(card.find('.profile-card__usage-windows').text()).toContain('本月');
    expect(rows[0].find('.profile-card__usage-window-percent').text()).toBe('2%');
    expect(rows[1].find('.profile-card__usage-window-percent').text()).toBe('10%');
    expect(rows[2].find('.profile-card__usage-window-percent').text()).toBe('100%');
    // 行 tooltip（title）带「已用 x%」与重置倒计时
    expect(rows[0].attributes('title')).toContain('5 小时已用 2%');
    expect(rows[0].attributes('title')).toContain('4 小时 58 分后重置');
    // 进度条走 ui-frame 的 NeumorphismProgress（role=progressbar）
    expect(rows[0].find('.nm-progress').exists()).toBe(true);
    expect(rows[2].find('.nm-progress--error').exists()).toBe(true);
  });

  it('查询失败时走错误文本而不是窗口条', async () => {
    const wrapper = mount(ApiSettings);
    reduce(state, {
      ApiBalanceResult: {
        name: 'opencode go',
        ok: false,
        available: false,
        total: '',
        granted: '',
        topped_up: '',
        currency: '',
        message: 'HTTP 401: invalid key',
        quota: null,
        usage_windows: [],
      },
    } as unknown as BackendEvent);
    await nextTick();

    const card = cardOf(wrapper, 'opencode-go /');
    expect(card.find('.profile-card__usage-windows').exists()).toBe(false);
    const amount = card.find('.profile-card__balance-amount');
    expect(amount.text()).toContain('HTTP 401');
    expect(amount.classes()).toContain('fail');
  });
});
