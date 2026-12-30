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

async function mountWith(status: Record<string, unknown>, nodes?: unknown[]) {
  mocks.invokeService.mockImplementation(async (_service: string, method: string) => {
    if (method === 'proxy.status') return status;
    if (method === 'proxy.nodes') {
      // 不传 = 空列表（多数用例不关心节点）；传了就用它。
      return { group: 'GLOBAL', nodes: nodes ?? [], current: '' };
    }
    if (method === 'proxy.select') {
      return { node: '香港 02', location: 'HK', exit_ip: '9.9.9.9' };
    }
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

  const savedUrl = 'http://127.0.0.1:17897';

  it('已启动但地址未确认：不把保存值当运行地址，也不误报停止或就绪', async () => {
    wrapper = await mountWith({
      ...statusOf({ present: true, subscription: 'https://example.com/sub', running: true, current_node: '香港 01' }),
      proxy_url: null,
      configured_proxy_url: savedUrl,
    });
    const facts = wrapper.get('.proxy-settings__facts').text();
    expect(facts).toContain('运行地址运行中，代理地址尚未确认');
    expect(facts).toContain(`已保存地址${savedUrl}`);
    expect(facts).not.toMatch(/未运行|回落环境变量|待重启/);
    expect(wrapper.text()).not.toContain('代理已就绪');
  });

  it('仍在旧地址运行：只有新保存地址标为待重启', async () => {
    const oldUrl = 'http://127.0.0.1:17896';
    wrapper = await mountWith({
      ...statusOf({ running: true }),
      proxy_url: oldUrl,
      configured_proxy_url: savedUrl,
    });
    const facts = wrapper.get('.proxy-settings__facts').text();
    expect(facts).toContain(`运行地址${oldUrl}已保存地址${savedUrl}`);
    expect(facts).toMatch(/17897\s*（待重启生效）/);
  });

  it.each([
    ['两地址相同', { configured_proxy_url: savedUrl }],
    ['旧 Core 缺少保存地址', {}],
  ] as const)('%s：只显示运行地址', async (_, fields) => {
    wrapper = await mountWith({ ...statusOf({ running: true }), ...fields });
    const facts = wrapper.get('.proxy-settings__facts').text();
    expect(facts).toContain(`运行地址${savedUrl}`);
    expect(facts).not.toMatch(/已保存地址|待重启/);
  });

  it('已停止：保留回落提示，保存地址不标为待重启', async () => {
    wrapper = await mountWith({ ...statusOf({}), configured_proxy_url: savedUrl });
    const facts = wrapper.get('.proxy-settings__facts').text();
    expect(facts).toContain('未运行，provider 回落环境变量');
    expect(facts).toContain(`已保存地址${savedUrl}`);
    expect(facts).not.toContain('待重启');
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

// ── 节点列表（2026-12：像 Clash 一样点选）────────────────────────────
//
// 自动挑选解决"给我一个能用的"，但用户经常有更具体的要求。这几条钉住：
// 列表按组顺序展示、当前节点可辨识、延迟分档、点击只切一次。

const NODE_FIXTURE = [
  { name: '香港 01', type: 'Shadowsocks', delay_ms: 88, current: true },
  { name: '日本 02', type: 'Vmess', delay_ms: 260, current: false },
  { name: '美国 03', type: 'Hysteria2', delay_ms: 900, current: false },
  { name: '备用 04', type: 'Trojan', delay_ms: null, current: false },
];

describe('ProxySettings · 节点列表（2026-12）', () => {
  let wrapper: ReturnType<typeof mount> | null = null;

  beforeEach(() => {
    mocks.invokeService.mockReset();
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
  });

  async function mountRunning(nodes = NODE_FIXTURE) {
    wrapper = await mountWith(
      statusOf({
        present: true,
        subscription: 'https://example.com/sub',
        running: true,
      }),
      nodes,
    );
    await vi.waitFor(() => expect(wrapper!.find('.proxy-settings__node-list').exists()).toBe(true));
    return wrapper!;
  }

  it('代理没在运行时整块不渲染（控制口不通，列了也没用）', async () => {
    wrapper = await mountWith(statusOf({ present: true }));
    expect(wrapper.find('.proxy-settings__nodes').exists()).toBe(false);
  });

  it('按组顺序列出全部节点，当前那个有标记', async () => {
    const view = await mountRunning();
    const items = view.findAll('.proxy-settings__node');
    expect(items).toHaveLength(4);
    expect(items.map((item) => item.find('.proxy-settings__node-name').text())).toEqual([
      '香港 01',
      '日本 02',
      '美国 03',
      '备用 04',
    ]);
    // 只有第一个是当前
    expect(items[0].classes()).toContain('proxy-settings__node--current');
    expect(items[1].classes()).not.toContain('proxy-settings__node--current');
    // 类型与延迟都要显示（选节点的依据）
    expect(items[0].text()).toContain('Shadowsocks');
    expect(items[0].text()).toContain('88 ms');
  });

  it('延迟按档位着色，未测过显示「未测速」而不是 0 ms', async () => {
    const view = await mountRunning();
    const delays = view.findAll('.proxy-settings__node-delay');
    expect(delays[0].classes()).toContain('proxy-settings__node-delay--ok'); // 88
    expect(delays[1].classes()).toContain('proxy-settings__node-delay--warn'); // 260
    expect(delays[2].classes()).toContain('proxy-settings__node-delay--bad'); // 900
    expect(delays[3].classes()).toContain('proxy-settings__node-delay--idle');
    expect(delays[3].text()).toBe('未测速');
  });

  it('点非当前节点发一次 proxy.select 并报落地/出口', async () => {
    const view = await mountRunning();
    await view.findAll('.proxy-settings__node')[1].trigger('click');
    await flushPromises();

    const calls = mocks.invokeService.mock.calls.filter((call) => call[1] === 'proxy.select');
    expect(calls).toHaveLength(1);
    expect(calls[0][2]).toMatchObject({ name: '日本 02' });
    const message = view.find('.proxy-settings__message');
    expect(message.text()).toContain('已切换到');
    expect(message.text()).toContain('落地 HK');
    expect(message.text()).toContain('出口 9.9.9.9');
  });

  it('点当前节点不发命令（不重复 switch 自己）', async () => {
    const view = await mountRunning();
    await view.findAll('.proxy-settings__node')[0].trigger('click');
    await flushPromises();
    const calls = mocks.invokeService.mock.calls.filter((call) => call[1] === 'proxy.select');
    expect(calls).toHaveLength(0);
  });
});
