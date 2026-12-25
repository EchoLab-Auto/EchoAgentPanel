//! 「MCP 服务器」管理区（McpServersPanel.vue）交互契约。
//!
//! 锁的行为：
//! - 打开即按 `core` 读 `mcp.servers`，行里显示状态 / 工具数 / 已停用；
//! - 启停开关、删除、恢复默认都走 `mcp-admin` 的保存/复位入口（自带重载），
//!   成功后发 `changed`（让父级重拉工具列表）；
//! - 新增 / 编辑弹层：表单校验不过时留在弹层里（不发请求）；合法则写覆盖层。

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import NeumorphismButton from '@echolab-auto/ui-frame/components/NeumorphismButton';
import NeumorphismSwitch from '@echolab-auto/ui-frame/components/NeumorphismSwitch';

const { fetchMcpServers, saveMcpServers, resetMcpServers, reloadMcpServers } = vi.hoisted(() => ({
  fetchMcpServers: vi.fn(),
  saveMcpServers: vi.fn(),
  resetMcpServers: vi.fn(),
  reloadMcpServers: vi.fn(),
}));
vi.mock('../../mcp-admin', () => ({
  fetchMcpServers,
  saveMcpServers,
  resetMcpServers,
  reloadMcpServers,
}));

const confirmDialog = vi.hoisted(() => vi.fn());
vi.mock('../../confirm', () => ({ confirmDialog }));

import McpServersPanel from '../McpServersPanel.vue';
import type { McpServer, McpServerList } from '../../mcp-admin';

function server(partial: Partial<McpServer> & { name: string }): McpServer {
  return {
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'pkg'],
    env: {},
    cwd: null,
    url: null,
    headers: {},
    call_timeout_secs: 120,
    enabled: true,
    status: null,
    ...partial,
  };
}

/** 只保留弹层开合与标题的替身：真 Modal 会 teleport 到 body，断言拿不到。 */
const modalStub = {
  props: ['modelValue', 'title'],
  template:
    '<div v-if="modelValue" class="modal-stub"><h3 class="modal-stub__title">{{ title }}</h3><slot /></div>',
};

function mountPanel(core: string | null = null) {
  return mount(McpServersPanel, {
    props: { core },
    global: { stubs: { NeumorphismModal: modalStub } },
  });
}

function saveButton(wrapper: ReturnType<typeof mountPanel>) {
  return wrapper
    .findAllComponents(NeumorphismButton)
    .find((button) => button.text().trim() === '保存')!;
}

beforeEach(() => {
  fetchMcpServers.mockReset();
  saveMcpServers.mockReset();
  resetMcpServers.mockReset();
  reloadMcpServers.mockReset();
  confirmDialog.mockReset();
});

describe('McpServersPanel：清单与状态', () => {
  it('按 core 读列表，行显示名称 / 状态 / 工具数；停用的显示「已停用」', async () => {
    fetchMcpServers.mockResolvedValue({
      servers: [
        server({ name: 'playwright', status: { state: 'ready', tools: 25 } }),
        server({ name: 'github', enabled: false }),
      ],
      override: false,
    } satisfies McpServerList);
    const wrapper = mountPanel('core-a');
    await flushPromises();

    expect(fetchMcpServers).toHaveBeenCalledWith('core-a');
    const rows = wrapper.findAll('.mcp-row');
    expect(rows).toHaveLength(2);
    expect(rows[0].text()).toContain('playwright');
    expect(rows[0].text()).toContain('已连接 · 25 个工具');
    expect(rows[0].text()).toContain('stdio · npx');
    expect(rows[1].text()).toContain('已停用');
    expect(wrapper.find('.mcp-servers__count').text()).toBe('2');
  });

  it('失败 / 连接中 / 未连接 三态各有可读文案', async () => {
    fetchMcpServers.mockResolvedValue({
      servers: [
        server({ name: 'broken', status: { state: 'failed', error: '缺少 token' } }),
        server({ name: 'slow', status: { state: 'connecting' } }),
        server({ name: 'idle', status: { state: 'idle' } }),
        server({ name: 'unknown', status: null }),
      ],
      override: false,
    });
    const wrapper = mountPanel();
    await flushPromises();
    const rows = wrapper.findAll('.mcp-row');
    expect(rows[0].text()).toContain('连接失败：缺少 token');
    expect(rows[1].text()).toContain('正在连接…');
    expect(rows[2].text()).toContain('尚未连接');
    expect(rows[3].text()).toContain('未连接');
  });

  it('模块不可用（读失败）：显示原因 + 重试，不把错误吞掉', async () => {
    fetchMcpServers.mockRejectedValueOnce(new Error('模块 echo-agent.mcp 未挂载'));
    const wrapper = mountPanel();
    await flushPromises();
    expect(wrapper.find('.mcp-servers__note--error').text()).toContain(
      '模块 echo-agent.mcp 未挂载',
    );

    fetchMcpServers.mockResolvedValueOnce({ servers: [], override: false });
    await wrapper.find('.mcp-servers__note--error button').trigger('click');
    await flushPromises();
    expect(wrapper.find('.mcp-servers__note--error').exists()).toBe(false);
    expect(wrapper.find('.mcp-servers__note').text()).toContain('还没有配置 MCP 服务器');
  });

  it('切换节点（core prop 变）重新读清单', async () => {
    fetchMcpServers.mockResolvedValue({ servers: [], override: false });
    const wrapper = mountPanel('core-a');
    await flushPromises();
    fetchMcpServers.mockClear();
    await wrapper.setProps({ core: 'core-b' });
    await flushPromises();
    expect(fetchMcpServers).toHaveBeenCalledWith('core-b');
  });

  it('覆盖层生效时显示提示与「恢复默认」；未覆盖时不显示', async () => {
    fetchMcpServers.mockResolvedValue({ servers: [], override: false });
    const plain = mountPanel();
    await flushPromises();
    expect(plain.find('.mcp-servers__hint').exists()).toBe(false);
    expect(plain.text()).not.toContain('恢复默认');

    fetchMcpServers.mockResolvedValue({ servers: [], override: true });
    const overridden = mountPanel();
    await flushPromises();
    expect(overridden.find('.mcp-servers__hint').text()).toContain('覆盖');
    expect(overridden.text()).toContain('恢复默认');
  });
});

describe('McpServersPanel：启停 / 删除 / 重载 / 恢复默认', () => {
  it('行内开关：把新 enabled 交给 saveMcpServers，成功后发 changed', async () => {
    fetchMcpServers.mockResolvedValue({
      servers: [server({ name: 'playwright', status: { state: 'ready', tools: 25 } })],
      override: false,
    });
    saveMcpServers.mockImplementation(async (_core: string | null, list: McpServer[]) => ({
      servers: list.map((item) => ({ ...item, status: { state: 'ready', tools: 0 } })),
      override: true,
    }));
    const wrapper = mountPanel(null);
    await flushPromises();

    const rowSwitch = wrapper.find('.mcp-row').findComponent(NeumorphismSwitch);
    rowSwitch.vm.$emit('change', false);
    await flushPromises();

    expect(saveMcpServers).toHaveBeenCalledTimes(1);
    const [core, next] = saveMcpServers.mock.calls[0];
    expect(core).toBeNull();
    expect(next).toHaveLength(1);
    expect(next[0]).toMatchObject({ name: 'playwright', enabled: false });
    expect(wrapper.emitted('changed')).toHaveLength(1);
  });

  it('删除：确认后保存「去掉该条」的清单；取消则不发请求', async () => {
    fetchMcpServers.mockResolvedValue({
      servers: [server({ name: 'playwright' }), server({ name: 'memory' })],
      override: false,
    });
    saveMcpServers.mockResolvedValue({ servers: [server({ name: 'memory' })], override: true });
    const wrapper = mountPanel();
    await flushPromises();

    confirmDialog.mockResolvedValueOnce(false);
    await wrapper.find('[aria-label="删除 playwright"]').trigger('click');
    await flushPromises();
    expect(confirmDialog).toHaveBeenCalledTimes(1);
    expect(saveMcpServers).not.toHaveBeenCalled();

    confirmDialog.mockResolvedValueOnce(true);
    await wrapper.find('[aria-label="删除 playwright"]').trigger('click');
    await flushPromises();
    const [, next] = saveMcpServers.mock.calls[0];
    expect(next.map((item: McpServer) => item.name)).toEqual(['memory']);
    expect(wrapper.emitted('changed')).toHaveLength(1);
  });

  it('「重载」走 reloadMcpServers（不写配置）', async () => {
    fetchMcpServers.mockResolvedValue({ servers: [], override: false });
    reloadMcpServers.mockResolvedValue({ servers: [], override: false });
    const wrapper = mountPanel();
    await flushPromises();

    const reload = wrapper.findAll('button').find((b) => b.text().trim() === '重载')!;
    await reload.trigger('click');
    await flushPromises();
    expect(reloadMcpServers).toHaveBeenCalledWith(null, expect.any(Function));
    expect(wrapper.emitted('changed')).toHaveLength(1);
  });

  it('「恢复默认」确认后走 resetMcpServers', async () => {
    fetchMcpServers.mockResolvedValue({
      servers: [server({ name: 'playwright' })],
      override: true,
    });
    resetMcpServers.mockResolvedValue({ servers: [], override: false });
    confirmDialog.mockResolvedValue(true);
    const wrapper = mountPanel();
    await flushPromises();

    const reset = wrapper.findAll('button').find((b) => b.text().trim() === '恢复默认')!;
    await reset.trigger('click');
    await flushPromises();
    expect(confirmDialog).toHaveBeenCalled();
    expect(resetMcpServers).toHaveBeenCalledWith(null, expect.any(Function));
    // 复位后 override=false → 提示与按钮消失
    expect(wrapper.find('.mcp-servers__hint').exists()).toBe(false);
  });
});

describe('McpServersPanel：新增 / 编辑弹层', () => {
  it('新增：点「＋」开弹层，填名称/命令保存 → saveMcpServers 收到追加后的清单', async () => {
    fetchMcpServers.mockResolvedValue({ servers: [], override: false });
    saveMcpServers.mockResolvedValue({
      servers: [server({ name: 'memory' })],
      override: true,
    });
    const wrapper = mountPanel();
    await flushPromises();

    await wrapper.find('[aria-label="新增 MCP 服务器"]').trigger('click');
    expect(wrapper.find('.modal-stub').exists()).toBe(true);
    expect(wrapper.find('.modal-stub__title').text()).toBe('新增 MCP 服务器');

    await wrapper.find('input[placeholder="playwright"]').setValue('memory');
    await wrapper.find('input[placeholder="npx"]').setValue('npx');
    await saveButton(wrapper).trigger('click');
    await flushPromises();

    expect(saveMcpServers).toHaveBeenCalledTimes(1);
    const [, next] = saveMcpServers.mock.calls[0];
    expect(next).toHaveLength(1);
    expect(next[0]).toMatchObject({
      name: 'memory',
      transport: 'stdio',
      command: 'npx',
      args: [],
      env: {},
      headers: {},
      call_timeout_secs: 120,
      enabled: true,
    });
    // 保存成功：弹层关闭 + 通知父级刷新工具
    expect(wrapper.find('.modal-stub').exists()).toBe(false);
    expect(wrapper.emitted('changed')).toHaveLength(1);
  });

  it('客户端校验：空名称 / 重名 / 缺命令 都留在弹层里提示，不发请求', async () => {
    fetchMcpServers.mockResolvedValue({
      servers: [server({ name: 'memory' })],
      override: false,
    });
    saveMcpServers.mockResolvedValue({ servers: [], override: false });
    const wrapper = mountPanel();
    await flushPromises();

    await wrapper.find('[aria-label="新增 MCP 服务器"]').trigger('click');
    await saveButton(wrapper).trigger('click');
    expect(wrapper.find('.mcp-form__error').text()).toContain('名称不能为空');

    await wrapper.find('input[placeholder="playwright"]').setValue('memory');
    await saveButton(wrapper).trigger('click');
    expect(wrapper.find('.mcp-form__error').text()).toContain('已有名为「memory」的 server');

    await wrapper.find('input[placeholder="playwright"]').setValue('fresh');
    await saveButton(wrapper).trigger('click');
    expect(wrapper.find('.mcp-form__error').text()).toContain('需要填写启动命令');
    expect(saveMcpServers).not.toHaveBeenCalled();
    // 弹层还开着
    expect(wrapper.find('.modal-stub').exists()).toBe(true);
  });

  it('编辑：点行名打开，表单带出原值；改名后原地替换（不新增一条）', async () => {
    fetchMcpServers.mockResolvedValue({
      servers: [
        server({
          name: 'memory',
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-memory'],
          env: { MEMORY_FILE_PATH: '/tmp/memory.json' },
        }),
      ],
      override: false,
    });
    saveMcpServers.mockResolvedValue({
      servers: [server({ name: 'mem2' })],
      override: true,
    });
    const wrapper = mountPanel();
    await flushPromises();

    await wrapper.find('.mcp-row__name').trigger('click');
    expect(wrapper.find('.modal-stub__title').text()).toBe('编辑 MCP 服务器「memory」');
    const nameInput = wrapper.find('input[placeholder="playwright"]');
    expect((nameInput.element as HTMLInputElement).value).toBe('memory');
    expect(
      (wrapper.find('input[placeholder="npx"]').element as HTMLInputElement).value,
    ).toBe('npx');

    await nameInput.setValue('mem2');
    await saveButton(wrapper).trigger('click');
    await flushPromises();
    const [, next] = saveMcpServers.mock.calls[0];
    expect(next).toHaveLength(1);
    expect(next[0]).toMatchObject({
      name: 'mem2',
      args: ['-y', '@modelcontextprotocol/server-memory'],
      env: { MEMORY_FILE_PATH: '/tmp/memory.json' },
    });
  });

  it('切到 http：表单换成 URL/请求头，保存出的 server 是 http 形状', async () => {
    fetchMcpServers.mockResolvedValue({ servers: [], override: false });
    saveMcpServers.mockResolvedValue({ servers: [], override: true });
    const wrapper = mountPanel();
    await flushPromises();

    await wrapper.find('[aria-label="新增 MCP 服务器"]').trigger('click');
    await wrapper.find('input[placeholder="playwright"]').setValue('linear');
    // NeumorphismSelect：直接对组件 emit update:model-value
    const select = wrapper.findComponent({ name: 'NeumorphismSelect' });
    select.vm.$emit('update:modelValue', 'http');
    await flushPromises();

    expect(wrapper.find('input[placeholder="npx"]').exists()).toBe(false);
    const urlInput = wrapper.find('input[placeholder="https://mcp.example.com/mcp"]');
    expect(urlInput.exists()).toBe(true);
    await urlInput.setValue('https://mcp.example.com/mcp');
    await saveButton(wrapper).trigger('click');
    await flushPromises();

    const [, next] = saveMcpServers.mock.calls[0];
    expect(next[0]).toMatchObject({
      name: 'linear',
      transport: 'http',
      command: null,
      url: 'https://mcp.example.com/mcp',
      headers: {},
      args: [],
      env: {},
      cwd: null,
    });
  });
});
