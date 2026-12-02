//! 「代理」设置页从安装到使用的闭环（2026-12）：
//!
//! ① **进度可查询**：所有长操作（装二进制 / 启动 / 同步订阅 / 挑节点）都超过
//!    面板 15 秒的服务超时，所以写方法只负责"开始"，进度经 `proxy.status.task`
//!    查询。
//! ② **顺序可视化**：装 → 配 → 启 → 挑 → 验 的先后是硬约束，平铺按钮不表达它。
//!
//! 本用例钉住这两件事的呈现契约。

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
  download_mirror: '',
  service_scope: 'auto',
  unit_name: 'echo-agent-proxy',
  allowed_countries: 'US,JP,SG',
  exclude_keywords: [],
  auto_start: true,
  pick_after_refresh: true,
  auto_heal: true,
};

/** idle 快照：与 Core 的 `TaskSnapshot::to_json` 同形。 */
function idleTask() {
  return {
    kind: '',
    state: 'idle',
    running: false,
    step: '',
    label: '',
    detail: null,
    downloaded: 0,
    total: null,
    percent: null,
    bytes_per_sec: null,
    started_ms: 0,
    finished_ms: null,
    elapsed_ms: 0,
    error: null,
    result: null,
  };
}

/** 一份可控的整页状态。 */
function statusOf(overrides: {
  task?: Record<string, unknown>;
  present?: boolean;
  subscription?: string;
  running?: boolean;
  current_node?: string;
  last_pick?: Record<string, unknown> | null;
}) {
  return {
    module: 'echo-agent.proxy',
    unit: {
      name: 'echo-agent-proxy',
      active_state: overrides.running ? 'active' : 'inactive',
      sub_state: overrides.running ? 'running' : 'dead',
      main_pid: overrides.running ? 1234 : 0,
      exec_main_status: 0,
      running: overrides.running ?? false,
    },
    binary: {
      path: '/tmp/bin/mihomo',
      present: overrides.present ?? false,
      pinned_version: 'v1.19.33',
    },
    task: { ...idleTask(), ...(overrides.task ?? {}) },
    proxy_url: overrides.running ? 'http://127.0.0.1:17897' : null,
    group: 'GLOBAL',
    member_count: 0,
    current_node: overrides.current_node ?? '',
    subscription_configured: (overrides.subscription ?? '').trim().length > 0,
    last_pick: overrides.last_pick ?? null,
    last_error: null,
    settings: { ...SETTINGS, subscription_url: overrides.subscription ?? '' },
  };
}

async function mountWith(status: Record<string, unknown>) {
  mocks.invokeService.mockImplementation(async (_service: string, method: string) => {
    if (method === 'proxy.status') return status;
    return { started: true, poll: 'proxy.status' };
  });
  const wrapper = mount(ProxySettings);
  await flushPromises();
  await vi.waitFor(() => expect(wrapper.find('.proxy-settings__facts').exists()).toBe(true));
  return wrapper;
}

describe('ProxySettings · 安装到使用的闭环（2026-12）', () => {
  let wrapper: ReturnType<typeof mount> | null = null;

  beforeEach(() => {
    mocks.invokeService.mockReset();
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
  });

  // ── 一、使用流程向导 ─────────────────────────────────────────────

  it('全新环境：第一步是「装二进制」，后续步骤标为被卡住', async () => {
    wrapper = await mountWith(statusOf({}));
    const steps = wrapper.findAll('.proxy-settings__step');
    expect(steps).toHaveLength(4);

    expect(steps[0].classes()).toContain('proxy-settings__step--current');
    expect(steps[0].text()).toContain('装二进制');
    expect(steps[0].text()).toContain('下一步');
    // 后续三步都不是 current，而是 blocked（说明"为什么点不了"）
    for (const index of [1, 2, 3]) {
      expect(steps[index].classes()).toContain('proxy-settings__step--blocked');
      expect(steps[index].text()).toContain('需先完成上一步');
    }
    // 只有当前步给按钮
    expect(steps[0].find('button').exists()).toBe(true);
    expect(steps[1].find('button').exists()).toBe(false);
  });

  it('装完二进制：第一步打勾，当前步变成「填订阅并保存」', async () => {
    wrapper = await mountWith(statusOf({ present: true }));
    const steps = wrapper.findAll('.proxy-settings__step');

    expect(steps[0].classes()).toContain('proxy-settings__step--done');
    expect(steps[0].find('.proxy-settings__step-index').text()).toBe('✓');
    expect(steps[1].classes()).toContain('proxy-settings__step--current');
    // 「填订阅并保存」不是按钮操作——它要求用户改下面的设置表单。
    expect(steps[1].find('button').exists()).toBe(false);
    expect(wrapper.find('.proxy-settings__flow').text()).toContain('1 / 4 步完成');
  });

  it('二进制 + 订阅都就绪：当前步是「启动代理」，给启动按钮', async () => {
    wrapper = await mountWith(
      statusOf({ present: true, subscription: 'https://example.com/sub?token=x' }),
    );
    const steps = wrapper.findAll('.proxy-settings__step');
    expect(steps[2].classes()).toContain('proxy-settings__step--current');
    expect(steps[2].find('button').text()).toContain('启动');
  });

  it('代理运行中：当前步是最后一个「挑节点」', async () => {
    wrapper = await mountWith(
      statusOf({
        present: true,
        subscription: 'https://example.com/sub',
        running: true,
      }),
    );
    const steps = wrapper.findAll('.proxy-settings__step');
    expect(steps[3].classes()).toContain('proxy-settings__step--current');
    expect(steps[3].find('button').text()).toContain('挑节点');
    // 最后一步不该再挂"需先完成上一步"
    expect(steps[3].text()).not.toContain('需先完成上一步');
  });

  it('四步走完给一句"已就绪"，点明只服务 ChatGPT 通道并给出当前出口', async () => {
    wrapper = await mountWith(
      statusOf({
        present: true,
        subscription: 'https://example.com/sub',
        running: true,
        current_node: '香港 01',
        last_pick: { node: '香港 01', location: 'HK', exit_ip: '1.2.3.4', probed: 3, elapsed_ms: 900 },
      }),
    );
    const done = wrapper.find('.proxy-settings__flow-done');
    expect(done.text()).toContain('代理已就绪');
    expect(done.text()).toContain('其余 provider 仍然直连');
    // 出口信息作为挑节点的结果展示（不占独立步骤）
    expect(done.text()).toContain('香港 01');
    expect(done.text()).toContain('落地 HK');
    expect(done.text()).toContain('出口 1.2.3.4');
    expect(wrapper.find('.proxy-settings__flow').text()).toContain('4 / 4 步完成');
  });

  // ── 二、任务进度 ─────────────────────────────────────────────────

  it('没有任务时不渲染进度块', async () => {
    wrapper = await mountWith(statusOf({}));
    expect(wrapper.find('.proxy-settings__task').exists()).toBe(false);
  });

  it('下载中显示百分比 / 已传-总量 / 速率 / 阶段', async () => {
    wrapper = await mountWith(
      statusOf({
        task: {
          kind: 'install',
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
        },
      }),
    );

    const block = wrapper.find('.proxy-settings__task');
    expect(block.exists()).toBe(true);
    expect(block.text()).toContain('二进制安装');
    const meta = block.find('.proxy-settings__task-meta').text();
    expect(meta).toContain('下载二进制');
    expect(meta).toContain('5.0 MB / 10.0 MB');
    expect(meta).toContain('1.0 MB/s');
    expect(meta).toContain('用时 5 秒');

    const progress = wrapper.findComponent(NeumorphismProgress);
    expect(progress.props('modelValue')).toBe(50);
    expect(progress.props('indeterminate')).toBe(false);
  });

  it('没有 Content-Length 时转不确定态，而不是假装 0%', async () => {
    wrapper = await mountWith(
      statusOf({
        task: {
          kind: 'install',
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
        },
      }),
    );

    expect(wrapper.findComponent(NeumorphismProgress).props('indeterminate')).toBe(true);
    const meta = wrapper.find('.proxy-settings__task-meta').text();
    expect(meta).toContain('120.6 KB');
    // "已传 / 总量" 的分母分隔符不该出现（`2.0 KB/s` 里的斜杠是速率单位，不算）
    expect(meta).not.toContain(' / ');
  });

  it('挑节点显示「已试 3/7 个节点」与对应百分比', async () => {
    wrapper = await mountWith(
      statusOf({
        task: {
          kind: 'pick',
          state: 'running',
          running: true,
          step: 'picking',
          label: '挑节点',
          detail: '已试 3/7 个节点（当前 日本 02）',
          percent: (3 / 7) * 100,
          started_ms: 1,
          elapsed_ms: 21000,
        },
      }),
    );

    expect(wrapper.find('.proxy-settings__task').text()).toContain('挑节点');
    const meta = wrapper.find('.proxy-settings__task-meta').text();
    expect(meta).toContain('已试 3/7 个节点');
    expect(meta).toContain('用时 21 秒');
    // 有百分比时进度条是确定的
    expect(wrapper.findComponent(NeumorphismProgress).props('indeterminate')).toBe(false);
  });

  it('启动只有阶段没有百分比：进度条转不确定态', async () => {
    wrapper = await mountWith(
      statusOf({
        task: {
          kind: 'start',
          state: 'running',
          running: true,
          step: 'waiting-controller',
          label: '等待控制口就绪',
          percent: null,
          started_ms: 1,
          elapsed_ms: 3000,
        },
      }),
    );

    expect(wrapper.find('.proxy-settings__task').text()).toContain('启动代理');
    expect(wrapper.find('.proxy-settings__task-meta').text()).toContain('等待控制口就绪');
    expect(wrapper.findComponent(NeumorphismProgress).props('indeterminate')).toBe(true);
  });

  it('校验阶段仍报出来（否则 100% 之后像卡死）', async () => {
    wrapper = await mountWith(
      statusOf({
        task: {
          kind: 'install',
          state: 'running',
          running: true,
          step: 'verify-archive',
          label: '校验下载包',
          downloaded: 10 * 1024 * 1024,
          total: 10 * 1024 * 1024,
          percent: 100,
          started_ms: 1,
          elapsed_ms: 8000,
        },
      }),
    );

    expect(wrapper.find('.proxy-settings__task-meta').text()).toContain('校验下载包');
    expect(wrapper.findComponent(NeumorphismProgress).props('modelValue')).toBe(100);
  });

  it('失败时显示原因且不显示进度条', async () => {
    wrapper = await mountWith(
      statusOf({
        task: {
          kind: 'install',
          state: 'failed',
          step: 'failed',
          label: '失败',
          error: '下载包的 sha256 不符',
          started_ms: 1,
          finished_ms: 2,
          elapsed_ms: 1,
        },
      }),
    );

    expect(wrapper.findComponent(NeumorphismProgress).exists()).toBe(false);
    expect(wrapper.find('.proxy-settings__task .proxy-settings__error').text()).toContain(
      'sha256 不符',
    );
  });

  it('安装完成显示路径（结果里带 path）', async () => {
    wrapper = await mountWith(
      statusOf({
        present: true,
        task: {
          kind: 'install',
          state: 'done',
          step: 'done',
          label: '已安装',
          percent: 100,
          started_ms: 1,
          finished_ms: 9000,
          elapsed_ms: 9000,
          result: { path: '/root/.local/share/echo-agent-core/proxy/bin/mihomo' },
        },
      }),
    );

    const block = wrapper.find('.proxy-settings__task');
    expect(block.text()).toContain('已安装');
    expect(block.find('.proxy-settings__path').text()).toContain('bin/mihomo');
  });

  // ── 三、调用语义 ─────────────────────────────────────────────────

  it('点「下载二进制」只发 install，不等做完', async () => {
    wrapper = await mountWith(statusOf({}));
    const button = wrapper
      .findAll('button')
      .find((node) => node.text().includes('下载二进制'));
    expect(button).toBeTruthy();

    await button!.trigger('click');
    await flushPromises();

    const methods = mocks.invokeService.mock.calls.map((call) => call[1]);
    expect(methods.filter((method) => method === 'proxy.install')).toHaveLength(1);
    expect(wrapper.find('.proxy-settings__message').text()).toContain('已开始');
  });

  it('未填订阅时「同步订阅」按钮不可点（前置条件直接表达在按钮上）', async () => {
    wrapper = await mountWith(statusOf({ present: true }));
    const button = wrapper
      .findAll('button')
      .find((node) => node.text().includes('同步订阅'));
    expect(button?.attributes('disabled')).toBeDefined();
  });

  it('已有任务在跑时提示"已有任务"，不让用户以为新操作生效了', async () => {
    mocks.invokeService.mockImplementation(async (_service: string, method: string) => {
      if (method === 'proxy.status') return statusOf({});
      return { started: false, already_running: true, note: '已有任务在跑，等它结束或先停止代理' };
    });
    wrapper = mount(ProxySettings);
    await flushPromises();

    const button = wrapper
      .findAll('button')
      .find((node) => node.text().includes('下载二进制'));
    await button!.trigger('click');
    await flushPromises();

    const message = wrapper.find('.proxy-settings__message');
    expect(message.classes()).toContain('proxy-settings__message--error');
    expect(message.text()).toContain('已有任务在跑');
  });
});
