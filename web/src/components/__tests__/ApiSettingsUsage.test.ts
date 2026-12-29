//! OpenCode Go 用量窗口在 API 设置卡片上的显示契约。
//!
//! - 能力来自 Core 的通道表（`balance: 'usage'`）——组件不按 provider 名分支；
//! - 进设置页自动查一次（不必先点「查用量」），可见期间每 60 秒自动重查；
//! - 查询结果带 `usage_windows` 时，卡片显示三窗：标签 + 进度条 + 百分比，
//!   百分比后跟 day/h/min 紧凑倒计时（`4day 2h 37min`）；
//! - 倒计时按 `reset_at` 现算、常驻显示（不靠 tooltip），随时间自己走。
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

/** 模拟页面可见性（与 connection-retry.test.ts 同一手法）；用完要恢复 'visible'。 */
function setVisibility(value: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => value });
}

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
    const wrapper = mount(ApiSettings);
    const queried = sendCommand.mock.calls
      .filter((call) => {
        const cmd = call[0] as { QueryApiBalance?: { name?: string } } | string;
        return typeof cmd === 'object' && cmd !== null && 'QueryApiBalance' in cmd;
      })
      .map((call) => (call[0] as { QueryApiBalance: { name: string } }).QueryApiBalance.name);
    expect(queried).toEqual(['opencode go']);
    expect(queried).not.toContain('deepseek');
    wrapper.unmount();
  });
  it('未查询时显示「用量未查询」与「查用量」按钮', () => {
    const wrapper = mount(ApiSettings);
    const card = cardOf(wrapper, 'opencode-go /');
    expect(card.text()).toContain('用量未查询');
    expect(card.text()).toContain('查用量');
    // 其他通道（金额类）不受影响
    expect(cardOf(wrapper, 'deepseek /').text()).toContain('查余额');
    wrapper.unmount();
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
    // 行内常驻的是 day/h/min 紧凑写法（排在百分比后；`reset_after_seconds` 兜底分支）
    expect(rows[0].find('.profile-card__usage-window-reset').text()).toBe('4h 58min');
    // 进度条走 ui-frame 的 NeumorphismProgress（role=progressbar）
    expect(rows[0].find('.nm-progress').exists()).toBe(true);
    expect(rows[2].find('.nm-progress--error').exists()).toBe(true);
    wrapper.unmount();
  });

  it('重置倒计时按 reset_at 现算、排在百分比后（day/h/min 紧凑写法），并随时间走', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-21T00:00:00Z'));
      const wrapper = mount(ApiSettings);
      const nowSec = Math.floor(Date.now() / 1000);
      reduce(state, {
        ApiBalanceResult: {
          name: 'opencode go',
          ok: true,
          available: true,
          total: '',
          granted: '',
          topped_up: '',
          currency: '',
          message: 'OpenCode Go 用量：5 小时 12% · 本周 14% · 本月 32%',
          quota: null,
          usage_windows: [
            {
              id: 'rolling',
              used_percent: 12,
              reached: false,
              reset_at: nowSec + 3 * 3600 + 12 * 60,
              reset_after_seconds: 99999,
            },
            {
              id: 'weekly',
              used_percent: 14,
              reached: false,
              reset_at: nowSec + 4 * 24 * 3600 + 30 * 60,
              reset_after_seconds: 99999,
            },
            {
              id: 'monthly',
              used_percent: 32,
              reached: false,
              reset_at: nowSec + 6 * 24 * 3600 + 20 * 3600 + 35 * 60,
              reset_after_seconds: 99999,
            },
          ],
        },
      } as unknown as BackendEvent);
      await nextTick();

      const card = cardOf(wrapper, 'opencode-go /');
      const rows = card.findAll('.profile-card__usage-window');
      const resetText = (i: number) => rows[i].find('.profile-card__usage-window-reset').text();
      // 行内常驻（元素在、不靠 title/tooltip）；紧跟在百分比后面（同一行最后一个子元素）
      expect(resetText(0)).toBe('3h 12min');
      expect(rows[0].element.lastElementChild?.className).toContain(
        'profile-card__usage-window-reset',
      );
      expect(resetText(1)).toBe('4day 30min');
      expect(resetText(2)).toBe('6day 20h 35min');

      // 30 秒一格的定时器：60 秒后倒计时按当前时刻重算（不靠重新查询）
      await vi.advanceTimersByTimeAsync(60_000);
      await nextTick();
      expect(resetText(0)).toBe('3h 11min');

      wrapper.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('紧凑倒计时：不足 1 小时只给 min，整小时省掉 min，过期时间点显示「即将重置」', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-21T00:00:00Z'));
      const wrapper = mount(ApiSettings);
      const nowSec = Math.floor(Date.now() / 1000);
      reduce(state, {
        ApiBalanceResult: {
          name: 'opencode go',
          ok: true,
          available: true,
          total: '',
          granted: '',
          topped_up: '',
          currency: '',
          message: 'OpenCode Go 用量：5 小时 12% · 本周 14% · 本月 32%',
          quota: null,
          usage_windows: [
            { id: 'rolling', used_percent: 12, reached: false, reset_at: nowSec + 47 * 60, reset_after_seconds: 0 },
            { id: 'weekly', used_percent: 14, reached: false, reset_at: nowSec, reset_after_seconds: 0 },
            { id: 'monthly', used_percent: 32, reached: false, reset_at: nowSec + 3600, reset_after_seconds: 0 },
          ],
        },
      } as unknown as BackendEvent);
      await nextTick();

      const rows = cardOf(wrapper, 'opencode-go /').findAll('.profile-card__usage-window');
      expect(rows[0].find('.profile-card__usage-window-reset').text()).toBe('47min');
      expect(rows[1].find('.profile-card__usage-window-reset').text()).toBe('即将重置');
      expect(rows[2].find('.profile-card__usage-window-reset').text()).toBe('1h');
      wrapper.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('不点「查用量」也会自动查：挂载首查一次，可见期间每 60 秒重查一次（只查 usage 通道）', async () => {
    vi.useFakeTimers();
    try {
      const wrapper = mount(ApiSettings);
      const queriedNames = () =>
        sendCommand.mock.calls
          .filter((call) => {
            const cmd = call[0] as { QueryApiBalance?: { name?: string } } | string;
            return typeof cmd === 'object' && cmd !== null && 'QueryApiBalance' in cmd;
          })
          .map((call) => (call[0] as { QueryApiBalance: { name: string } }).QueryApiBalance.name);

      expect(queriedNames()).toEqual(['opencode go']);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(queriedNames()).toEqual(['opencode go', 'opencode go']);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(queriedNames()).toEqual(['opencode go', 'opencode go', 'opencode go']);

      // 金额类通道（deepseek）不参与周期重查
      expect(queriedNames().every((name) => name === 'opencode go')).toBe(true);
      wrapper.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('页面不可见时跳过周期重查，回到前台立刻补一次', async () => {
    vi.useFakeTimers();
    try {
      const wrapper = mount(ApiSettings);
      const usageQueries = () =>
        sendCommand.mock.calls.filter((call) => {
          const cmd = call[0] as { QueryApiBalance?: { name?: string } } | string;
          return typeof cmd === 'object' && cmd !== null && 'QueryApiBalance' in cmd;
        });

      expect(usageQueries()).toHaveLength(1); // 挂载首查

      setVisibility('hidden');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(usageQueries()).toHaveLength(1); // 后台不打网络

      setVisibility('visible');
      document.dispatchEvent(new Event('visibilitychange'));
      expect(usageQueries()).toHaveLength(2); // 回前台立即补一次

      wrapper.unmount();
    } finally {
      setVisibility('visible');
      vi.useRealTimers();
    }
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
    wrapper.unmount();
  });
});
