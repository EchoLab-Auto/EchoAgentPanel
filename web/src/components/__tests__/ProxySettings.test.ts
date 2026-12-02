//! 「下载二进制」的进度呈现（2026-12）：
//! `proxy.install` 只负责"开始"（阻塞到装完必然撞上 15s 服务超时），进度经
//! `proxy.status.install` 查询。本用例钉住面板侧的呈现契约：
//!   ① 从未装过（idle）不渲染进度块；
//!   ② 下载中显示百分比 / 已传-总量 / 速率 / 阶段；
//!   ③ 服务端没给 Content-Length 时转不确定态，而不是假装 0%；
//!   ④ 失败显示原因、不显示进度条；
//!   ⑤ 完成后显示安装路径；
//!   ⑥ 点按钮只发 proxy.install，不 await 到装完（回执即结束）。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';

const mocks = vi.hoisted(() => ({ invokeService: vi.fn() }));
vi.mock('../../panel-services', () => ({ invokeService: mocks.invokeService }));

import ProxySettings from '../ProxySettings.vue';
import NeumorphismProgress from '@echolab-auto/ui-frame/components/NeumorphismProgress';

const SETTINGS = {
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
};

/** idle 快照：与 Core 的 `InstallSnapshot::to_json` 同形。 */
function idleInstall() {
  return {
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
  };
}

function statusWith(install: Record<string, unknown>) {
  return {
    module: 'echo-agent.proxy',
    unit: {
      name: 'echo-agent-proxy',
      active_state: 'inactive',
      sub_state: 'dead',
      main_pid: 0,
      exec_main_status: 0,
      running: false,
    },
    binary: { path: '/tmp/bin/mihomo', present: false, pinned_version: 'v1.19.33' },
    install,
    proxy_url: null,
    group: 'GLOBAL',
    member_count: 0,
    current_node: '',
    subscription_configured: false,
    last_pick: null,
    last_error: null,
    settings: SETTINGS,
  };
}

async function mountWith(install: Record<string, unknown>) {
  mocks.invokeService.mockImplementation(async (_service: string, method: string) => {
    if (method === 'proxy.status') return statusWith(install);
    if (method === 'proxy.install') return { started: true, poll: 'proxy.status' };
    return {};
  });
  const wrapper = mount(ProxySettings);
  await flushPromises();
  await vi.waitFor(() => expect(wrapper.find('.proxy-settings__facts').exists()).toBe(true));
  return wrapper;
}

describe('ProxySettings · 二进制下载进度（2026-12）', () => {
  let wrapper: ReturnType<typeof mount> | null = null;

  beforeEach(() => {
    mocks.invokeService.mockReset();
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
  });

  it('从未装过时不渲染进度块', async () => {
    wrapper = await mountWith(idleInstall());
    expect(wrapper.find('.proxy-settings__install').exists()).toBe(false);
  });

  it('下载中显示百分比 / 已传-总量 / 速率 / 阶段', async () => {
    wrapper = await mountWith({
      ...idleInstall(),
      state: 'running',
      running: true,
      step: 'download',
      label: '下载二进制',
      downloaded: 5 * 1024 * 1024,
      total: 10 * 1024 * 1024,
      percent: 50,
      bytes_per_sec: 1024 * 1024,
      started_ms: 1,
      elapsed_ms: 5000,
    });

    const block = wrapper.find('.proxy-settings__install');
    expect(block.exists()).toBe(true);
    const meta = block.find('.proxy-settings__install-meta').text();
    expect(meta).toContain('下载二进制');
    expect(meta).toContain('5.0 MB / 10.0 MB');
    expect(meta).toContain('1.0 MB/s');
    expect(meta).toContain('用时 5 秒');

    const progress = wrapper.findComponent(NeumorphismProgress);
    expect(progress.exists()).toBe(true);
    expect(progress.props('modelValue')).toBe(50);
    expect(progress.props('indeterminate')).toBe(false);
  });

  it('没有 Content-Length 时转不确定态，而不是假装 0%', async () => {
    wrapper = await mountWith({
      ...idleInstall(),
      state: 'running',
      running: true,
      step: 'download',
      label: '下载二进制',
      downloaded: 123456,
      total: null,
      percent: null,
      bytes_per_sec: 2048,
      started_ms: 1,
      elapsed_ms: 1000,
    });

    const progress = wrapper.findComponent(NeumorphismProgress);
    expect(progress.props('indeterminate')).toBe(true);
    // 不知道总量就不该显示分母
    const meta = wrapper.find('.proxy-settings__install-meta').text();
    expect(meta).toContain('120.6 KB');
    // "已传 / 总量" 的分母分隔符不该出现（`2.0 KB/s` 里的斜杠是速率单位，不算）
    expect(meta).not.toContain(' / ');
  });

  it('校验阶段仍报出来（否则 100% 之后像卡死）', async () => {
    wrapper = await mountWith({
      ...idleInstall(),
      state: 'running',
      running: true,
      step: 'verify-archive',
      label: '校验下载包',
      downloaded: 10 * 1024 * 1024,
      total: 10 * 1024 * 1024,
      percent: 100,
      bytes_per_sec: null,
      started_ms: 1,
      elapsed_ms: 8000,
    });

    const meta = wrapper.find('.proxy-settings__install-meta').text();
    expect(meta).toContain('校验下载包');
    expect(wrapper.findComponent(NeumorphismProgress).props('modelValue')).toBe(100);
  });

  it('失败时显示原因且不显示进度条', async () => {
    wrapper = await mountWith({
      ...idleInstall(),
      state: 'failed',
      step: 'failed',
      label: '失败',
      error: '下载包的 sha256 不符',
      started_ms: 1,
      finished_ms: 2,
      elapsed_ms: 1,
    });

    expect(wrapper.findComponent(NeumorphismProgress).exists()).toBe(false);
    expect(wrapper.find('.proxy-settings__install .proxy-settings__error').text()).toContain(
      'sha256 不符',
    );
  });

  it('完成后显示安装路径', async () => {
    wrapper = await mountWith({
      ...idleInstall(),
      state: 'done',
      step: 'done',
      label: '已安装',
      downloaded: 10,
      total: 10,
      percent: 100,
      started_ms: 1,
      finished_ms: 9000,
      elapsed_ms: 9000,
      path: '/root/.local/share/echo-agent-core/proxy/bin/mihomo',
    });

    const block = wrapper.find('.proxy-settings__install');
    expect(block.text()).toContain('已安装');
    expect(block.find('.proxy-settings__path').text()).toContain('bin/mihomo');
  });

  it('点「下载二进制」只发 install，不等装完', async () => {
    wrapper = await mountWith(idleInstall());
    const button = wrapper
      .findAll('button')
      .find((node) => node.text().includes('下载二进制'));
    expect(button).toBeTruthy();

    await button!.trigger('click');
    await flushPromises();

    const methods = mocks.invokeService.mock.calls.map((call) => call[1]);
    expect(methods).toContain('proxy.install');
    // 回执即结束：没有第二次 install（重复点击会被 installRunning 挡住，
    // 这里验证的是"不被 await 到装完"的语义——调用次数为 1 即证）。
    expect(methods.filter((method) => method === 'proxy.install')).toHaveLength(1);
    expect(wrapper.find('.proxy-settings__message').text()).toContain('已开始下载');
  });
});
