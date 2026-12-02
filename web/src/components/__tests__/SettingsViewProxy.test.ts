//! 设置视图 · 「代理」一级菜单契约（2026-12）：
//! 出口代理（`echo-agent.proxy` 模块的控制面）此前挂在「系统」页里、排在
//! 自更新之上，理由是"自更新要靠网络下载"。但这两件事的读者不同（排障 vs
//! 升级），且模块没挂载时代理页被埋在系统页中间。本用例钉住：
//!   ① 侧栏有一级「代理」分类，且排在「系统」之前；
//!   ② 点开它整页渲染 ProxySettings；
//!   ③ 「系统」页不再渲染代理（只剩自更新）；
//!   ④ 副标题不落到「共 null 项」（count=null 的兜底回归）。

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';

vi.mock('../../connection', () => {
  const sendCommand = vi.fn();
  return {
    sendCommand,
    sendPending: vi.fn((command: unknown) => sendCommand(command as never)),
    panelFetch: vi.fn(() => Promise.resolve({ ok: false, json: () => Promise.resolve([]) })),
  };
});

vi.mock('../../confirm', () => ({
  confirmDialog: vi.fn(() => Promise.resolve(true)),
}));

// 代理模块的控制面回执：给一份"模块已挂载、尚未配置订阅"的快照，让
// ProxySettings 落到真实渲染路径（而不是加载失败的错误态）。
const FAKE_STATUS = {
  module: 'echo-agent.proxy',
  mounted: true,
  unit: { name: 'echo-agent-proxy', active_state: 'inactive', sub_state: 'dead', main_pid: 0, exec_main_status: 0, running: false },
  binary: { path: '', present: false, pinned_version: '' },
  install: {
    state: 'idle',
    running: false,
    step: '',
    label: '',
    downloaded: 0,
    total: null,
    percent: null,
    bytes_per_sec: null,
    started_ms: 0,
    finished_ms: null,
    elapsed_ms: 0,
    error: null,
    path: null,
  },
  node: null,
  last_pick: null,
  last_error: null,
  settings: {
    subscription_url: '',
    subscription_user_agent: 'clash-verge/v2.0.0',
    mixed_port: 17897,
    controller_port: 19097,
    dns_port: 11053,
    binary_path: '',
    unit_name: 'echo-agent-proxy',
    allowed_countries: 'US,JP,SG',
    exclude_keywords: [],
    auto_start: true,
    pick_after_refresh: true,
    auto_heal: true,
  },
};

vi.mock('../../panel-services', () => ({
  invokeService: vi.fn(() => Promise.resolve(FAKE_STATUS)),
}));

import SettingsView from '../SettingsView.vue';

function navItem(wrapper: ReturnType<typeof mount>, label: string) {
  return wrapper.findAll('.caps-nav-item').find((n) => n.text().includes(label));
}

describe('SettingsView · 代理一级菜单（2026-12）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('侧栏有「代理」一级分类，且排在「系统」之前', () => {
    const wrapper = mount(SettingsView);
    const labels = wrapper.findAll('.caps-nav-item').map((n) => n.text());
    const proxyAt = labels.findIndex((t) => t.includes('代理'));
    const systemAt = labels.findIndex((t) => t.includes('系统'));
    expect(proxyAt).toBeGreaterThanOrEqual(0);
    expect(systemAt).toBeGreaterThan(proxyAt);
  });

  it('点开「代理」整页渲染 ProxySettings', async () => {
    const wrapper = mount(SettingsView);
    await navItem(wrapper, '代理')!.trigger('click');
    await nextTick();
    // 子页为 defineAsyncComponent（按需加载）：等 chunk 解析
    await vi.waitFor(() => {
      expect(wrapper.find('.proxy-settings').exists()).toBe(true);
    });
  });

  it('「系统」页只剩自更新，不再渲染代理', async () => {
    const wrapper = mount(SettingsView);
    await navItem(wrapper, '系统')!.trigger('click');
    await nextTick();
    await vi.waitFor(() => {
      expect(wrapper.find('.su-page').exists()).toBe(true);
    });
    expect(wrapper.find('.proxy-settings').exists()).toBe(false);
  });

  it('副标题不落到「共 null 项」（count=null 分类的兜底回归）', async () => {
    const wrapper = mount(SettingsView);
    await navItem(wrapper, '代理')!.trigger('click');
    await nextTick();
    const subtitle = wrapper.find('.caps-toolbar-title').text();
    expect(subtitle).toContain('出口代理');
    expect(subtitle).not.toContain('null');
  });
});
