//! ApiSettings 快捷模板契约测试（2026-09）：
//! - 模板数固定 5 个；
//! - DeepSeek 合并为单一预设（Anthropic 端点），不再有 OpenAI 变体；
//! - 新增「中转站（OpenAI 兼容）」预设：provider=third-party，base_url/model 留空待填。

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';

vi.mock('../../connection', () => {
  const sendCommand = vi.fn();
  return {
    sendCommand,
    // sendPending = 登记加载跟踪 + 发命令（生产语义）：测试等价转发。
    sendPending: vi.fn((command: unknown) => sendCommand(command as never)),
  };
});

/**
 * 命令名。
 *
 * `sendCommand` 同时接受两种形态：对象命令（`{ UpdateApiConfig: {...} }`）
 * 与**裸字符串**（无载荷变体，如 `'RequestState'`）。所以断言"发过某条命令"
 * 不能直接用 `'X' in cmd`——字符串上做 `in` 会抛 TypeError。
 */
function commandName(command: unknown): string {
  if (typeof command === 'string') return command;
  if (command && typeof command === 'object') return Object.keys(command)[0] ?? '';
  return '';
}

import ApiSettings from '../ApiSettings.vue';
import { state } from '../../store';
import { sendCommand } from '../../connection';
import { TABLE } from '../../__tests__/api-channel-fixture';

function seedApi() {
  state.api = {
    provider: 'deepseek',
    model: 'deepseek-v4-flash',
    models: [],
    base_url: 'https://api.deepseek.com/anthropic',
    api_key_set: true,
    thinking: 'enabled',
    reasoning_effort: 'max',
    system_prompt: '',
    active_api: '',
    profiles: [],
  };
  state.apiBalances = {};
  state.apiTests = {};
  // 通道能力表（Core 的 `ApiChannels` 事件）：设置页的大类、模板、字段显隐、
  // 余额入口都从它派生。不塞就走"老 Core 兜底"分支（另有专门用例）。
  state.apiChannels = TABLE;
}

function seedProfiles() {
  state.api!.profiles = [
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
    {
      name: 'openai',
      provider: 'openai',
      model: 'gpt-5.6-sol',
      models: [],
      base_url: 'https://uuapi.io/v1',
      api_key_set: false,
      thinking: 'enabled',
      reasoning_effort: 'max',
      proxy: 'auto',
    },
  ];
}

/**
 * 按模板名点击。
/**
 * 按模板名点击。
 *
 * **不用索引**：模板按供应商大类分组（2026-12），分组顺序变了索引就全错——
 * 早前三个用例正是靠 `findAll(...)[1]` 这种位置断言，一改分类就同时失效。
 */
async function clickTemplate(wrapper: ReturnType<typeof mount>, label: string) {
  const item = wrapper
    .findAll('.template-item')
    .find((i) => i.find('.template-name').text() === label);
  expect(item, `模板里应有「${label}」`).toBeTruthy();
  await item!.trigger('click');
}

/** 表单里的输入框（顺序：Profile 名称 / Model / Base URL / API Key）。 */
function formInputs(wrapper: ReturnType<typeof mount>) {
  const inputs = wrapper.findAll('.api-form-section input');
  return inputs.map((i) => i.element as HTMLInputElement);
}

describe('ApiSettings 快捷模板', () => {
  beforeEach(seedApi);

  it('模板列表按供应商大类分组：官方按量 / 订阅额度 / 中转网关 / 本地部署', async () => {
    const wrapper = mount(ApiSettings);
    // 概览态 → 打开「添加 API 服务商」表单
    await wrapper.find('.profile-add-row button').trigger('click');

    // 分组标题 = 四个大类（顺序即展示顺序）
    const groupTitles = wrapper
      .findAll('.template-group__title')
      .map((t) => t.text());
    expect(groupTitles).toEqual(['官方按量', '订阅额度', '中转网关', '本地部署']);

    // 组内顺序来自能力表，跨组平铺后仍能看到全部 9 个通道
    const labels = wrapper.findAll('.template-item').map((i) => i.find('.template-name').text());
    expect(labels).toEqual([
      'DeepSeek',
      'OpenAI',
      'Anthropic',
      'Kimi For Coding',
      'OpenCode Go（订阅）',
      // ChatGPT 订阅（2026-11）：凭据是 OAuth 登录态，不是 api_key。
      'ChatGPT 订阅',
      '中转站（OpenAI 兼容）',
      'OpenCode Zen（按量）',
      'Ollama（本地）',
    ]);
  });

  it('大类 tab：默认「中转网关」，点击「本地部署」即落到 Ollama', async () => {
    const wrapper = mount(ApiSettings);
    await wrapper.find('.profile-add-row button').trigger('click');

    const tabs = wrapper.findAll('.api-category-tab');
    expect(tabs.map((t) => t.text())).toEqual([
      '官方按量',
      '订阅额度',
      '中转网关',
      '本地部署',
    ]);
    // openAdd 默认第三方（中转网关）
    expect(tabs[2].classes()).toContain('api-category-tab--active');

    await tabs[3].trigger('click');
    await nextTick();
    expect(wrapper.findAll('.api-category-tab')[3].classes()).toContain(
      'api-category-tab--active',
    );
    // Provider 下拉此刻只剩本地部署的通道
    const model = formInputs(wrapper)[1];
    expect(model.value).toBe('llama3.1');
  });

  it('点击 OpenCode Go 预设：Go 端点 + kimi-k3', async () => {
    const wrapper = mount(ApiSettings);
    await wrapper.find('.profile-add-row button').trigger('click');
    await clickTemplate(wrapper, 'OpenCode Go（订阅）');

    const inputs = formInputs(wrapper);
    expect(inputs[1].value).toBe('kimi-k3');
    expect(inputs[2].value).toBe('https://opencode.ai/inference/go/openai/v1');
  });

  it('点击 Kimi 预设：Anthropic 兼容端点 + k3 + high 档位', async () => {
    const wrapper = mount(ApiSettings);
    await wrapper.find('.profile-add-row button').trigger('click');
    await clickTemplate(wrapper, 'Kimi For Coding');

    const inputs = formInputs(wrapper);
    expect(inputs[1].value).toBe('k3');
    expect(inputs[2].value).toBe('https://api.kimi.com/coding');
  });

  it('点击 DeepSeek 预设：填充官方 Anthropic 端点', async () => {
    const wrapper = mount(ApiSettings);
    await wrapper.find('.profile-add-row button').trigger('click');
    await clickTemplate(wrapper, 'DeepSeek');

    // 表单顺序：Profile 名称 / Model / Base URL / API Key
    const inputs = formInputs(wrapper);
    expect(inputs[1].value).toBe('deepseek-v4-flash');
    expect(inputs[2].value).toBe('https://api.deepseek.com/anthropic');
  });

  /**
   * 「全局默认激活」那个下拉。
   *
   * 按 `id` 定位而不是按位置：本页表单展开时还有别的 `NeumorphismSelect`
   * （思考模式 / 推理强度），位置断言会随表单增删而错。
   */
  function activeSelect(wrapper: ReturnType<typeof mount>) {
    const found = wrapper
      .findAllComponents({ name: 'NeumorphismSelect' })
      .find((c) => c.props('id') === 'api-active-profile');
    expect(found, '缺少「全局默认激活」下拉').toBeTruthy();
    return found!;
  }

  it('全局默认激活：下拉回显当前激活项，选项 = 不指定 + 全部 profile', () => {
    seedProfiles();
    state.api!.active_api = 'deepseek';
    const wrapper = mount(ApiSettings);

    const select = activeSelect(wrapper);
    expect(select.props('modelValue')).toBe('deepseek');
    const options = select.props('options') as Array<{ label: string; value: string }>;
    expect(options.map((o) => o.value)).toEqual(['', 'deepseek', 'openai']);
    // 首项是"不指定"：空串 = 回落顶层默认配置（不是"没有可用配置"）
    expect(options[0]!.label).toContain('顶层默认配置');
    expect(wrapper.text()).toContain('全局默认激活');
  });

  /** 最近一次 `sendCommand` 的命令对象（mock 调用记录的最后一个）。 */
  function lastCommand(): unknown {
    const calls = (sendCommand as unknown as { mock: { calls: unknown[][] } }).mock.calls;
    return calls[calls.length - 1]![0];
  }

  it('切换全局默认激活项 → 发 SwitchApi（选「不指定」= 空名回落顶层默认）', async () => {
    seedProfiles();
    (sendCommand as unknown as { mockClear: () => void }).mockClear();
    state.api!.active_api = 'deepseek';
    const wrapper = mount(ApiSettings);

    await activeSelect(wrapper).vm.$emit('update:model-value', 'openai');
    const cmd = lastCommand();
    expect(commandName(cmd)).toBe('SwitchApi');
    expect(cmd).toMatchObject({ SwitchApi: { name: 'openai' } });

    await activeSelect(wrapper).vm.$emit('update:model-value', '');
    expect(lastCommand()).toMatchObject({ SwitchApi: { name: '' } });
  });

  it('选完立刻回显（不等 Core 回推），回推吻合后清掉乐观值', async () => {
    seedProfiles();
    state.api!.active_api = 'deepseek';
    const wrapper = mount(ApiSettings);
    expect(activeSelect(wrapper).props('modelValue')).toBe('deepseek');

    await activeSelect(wrapper).vm.$emit('update:model-value', 'openai');
    // Core 还没回推（state.api.active_api 仍是 deepseek），控件必须已经显示 openai
    expect(state.api!.active_api).toBe('deepseek');
    expect(activeSelect(wrapper).props('modelValue')).toBe('openai');

    // Core 回推吻合 → 乐观值清掉，仍显示 openai
    state.api!.active_api = 'openai';
    await nextTick();
    expect(activeSelect(wrapper).props('modelValue')).toBe('openai');
  });

  it('active_api 指向不存在的 profile → 退回「不指定」，不显示选项外的值', () => {
    seedProfiles();
    state.api!.active_api = 'ghost';
    const wrapper = mount(ApiSettings);
    // select 会渲染成空白，用户看不到"当前是什么"
    expect(activeSelect(wrapper).props('modelValue')).toBe('');
  });

  it('没有 profile 时不渲染全局默认激活下拉（无处可切）', () => {
    const wrapper = mount(ApiSettings);
    expect(wrapper.find('.api-active-row').exists()).toBe(false);
  });

  it('Profiles 以卡片展示：deepseek 卡带查余额，非 deepseek 卡不带', async () => {
    seedProfiles();
    const wrapper = mount(ApiSettings);

    const cards = wrapper.findAll('.profile-card');
    expect(cards.length).toBe(2);
    // 卡片内容含 provider/model 与 base_url
    expect(cards[0].text()).toContain('deepseek / deepseek-v4-flash');
    expect(cards[0].text()).toContain('api.deepseek.com');
    // deepseek 卡：余额按钮存在
    expect(cards[0].text()).toContain('查余额');
    // openai（中转站）卡：无余额按钮
    expect(cards[1].text()).not.toContain('查余额');
    // 操作按钮齐备
    expect(cards[0].text()).toContain('测试');
    expect(cards[0].text()).toContain('编辑');
    expect(cards[0].text()).toContain('删除');
  });

  it('余额结果渲染为 ¥110.00（CNY 符号）', async () => {
    seedProfiles();
    state.apiBalances['deepseek'] = {
      ok: true,
      available: true,
      total: '110.00',
      currency: 'CNY',
      message: '余额已更新',
      granted: '0.00',
      topped_up: '110.00',
    };
    const wrapper = mount(ApiSettings);
    const amount = wrapper.find('.profile-card__balance-amount');
    expect(amount.exists()).toBe(true);
    expect(amount.text()).toBe('¥110.00');
    expect(amount.classes()).toContain('ok');
  });

  it('余额查询失败展示错误文本', async () => {
    seedProfiles();
    state.apiBalances['deepseek'] = {
      ok: false,
      available: false,
      total: '',
      currency: '',
      message: '请求失败: 连接超时',
      granted: '',
      topped_up: '',
    };
    const wrapper = mount(ApiSettings);
    const amount = wrapper.find('.profile-card__balance-amount');
    expect(amount.text()).toContain('连接超时');
    expect(amount.classes()).toContain('fail');
  });

  it('测试失败：结果行附带复制按钮（复制错误内容）', async () => {
    seedProfiles();
    state.apiTests['deepseek'] = {
      ok: false,
      message: '请求失败: HTTP 请求失败: error sending request for url (https://uuapi.net/v1/chat/completions)',
      latencyMs: 10001,
    };
    const wrapper = mount(ApiSettings);

    const testRow = wrapper.find('.profile-test');
    expect(testRow.exists()).toBe(true);
    expect(testRow.classes()).toContain('fail');
    // ui-frame 复制按钮（nm-chat-copy），且携带完整错误文本
    const copyBtn = wrapper.find('.profile-test-copy');
    expect(copyBtn.exists()).toBe(true);
    expect(copyBtn.classes()).toContain('nm-chat-copy');
    expect(copyBtn.attributes('title') ?? '').toBeTruthy();
  });

  it('测试成功：不显示复制按钮', async () => {
    seedProfiles();
    state.apiTests['deepseek'] = {
      ok: true,
      message: 'OK (deepseek-v4-flash) — 响应: pong',
      latencyMs: 1200,
    };
    const wrapper = mount(ApiSettings);
    expect(wrapper.find('.profile-test').classes()).toContain('ok');
    expect(wrapper.find('.profile-test-copy').exists()).toBe(false);
  });

  it('点击中转站预设：provider 切第三方、base_url/model 清空待填', async () => {
    const wrapper = mount(ApiSettings);
    await wrapper.find('.profile-add-row button').trigger('click');
    await clickTemplate(wrapper, '中转站（OpenAI 兼容）');

    const inputs = formInputs(wrapper);
    expect(inputs[1].value).toBe('');
    expect(inputs[2].value).toBe('');
    // third-party 占位提示文案
    expect(inputs[2].placeholder).toContain('你的网关/v1');
    expect(inputs[1].placeholder).toContain('中转站模型名');
  });

  // ── 字段显隐（2026-12 用户报障：配置字段里有无效字段）──
  //
  // Core 按通道分流读取字段：ChatGPT 订阅忽略 base_url / api_key / thinking，
  // Ollama 忽略 api_key / thinking / reasoning。表单此前恒定渲染全部 7 个字段，
  // 用户填进去的值永远不生效。

  it('ChatGPT 订阅：不渲染 Base URL / API Key / 思考模式，只留推理强度', async () => {
    const wrapper = mount(ApiSettings);
    await wrapper.find('.profile-add-row button').trigger('click');
    await clickTemplate(wrapper, 'ChatGPT 订阅');

    const labels = wrapper.findAll('.api-form-section label').map((l) => l.text());
    expect(labels.some((t) => t.startsWith('API Key'))).toBe(false);
    expect(labels.some((t) => t.includes('Base URL'))).toBe(false);
    expect(labels.some((t) => t.includes('思考模式'))).toBe(false);
    expect(labels.some((t) => t.includes('推理强度'))).toBe(true);
    // 输入框只剩 Profile 名称 + Model
    expect(formInputs(wrapper).length).toBe(2);
    // 不再渲染的字段要给出原因，否则用户只看到"少了几项"
    expect(wrapper.find('.api-form-section').text()).toContain('chatgpt.com');
  });

  it('Ollama：不渲染 API Key / 思考模式 / 推理强度', async () => {
    const wrapper = mount(ApiSettings);
    await wrapper.find('.profile-add-row button').trigger('click');
    await clickTemplate(wrapper, 'Ollama（本地）');

    const labels = wrapper.findAll('.api-form-section label').map((l) => l.text());
    expect(labels.some((t) => t.startsWith('API Key'))).toBe(false);
    expect(labels.some((t) => t.includes('思考模式'))).toBe(false);
    expect(labels.some((t) => t.includes('推理强度'))).toBe(false);
    // Base URL 仍然有效（本地端口可配）
    expect(labels.some((t) => t.includes('Base URL'))).toBe(true);
  });

  it('DeepSeek：四个字段全在（对照上两条，确认不是"一律隐藏"）', async () => {
    const wrapper = mount(ApiSettings);
    await wrapper.find('.profile-add-row button').trigger('click');
    await clickTemplate(wrapper, 'DeepSeek');

    const labels = wrapper.findAll('.api-form-section label').map((l) => l.text());
    expect(labels.some((t) => t.startsWith('API Key'))).toBe(true);
    expect(labels.some((t) => t.includes('Base URL'))).toBe(true);
    expect(labels.some((t) => t.includes('思考模式'))).toBe(true);
    expect(labels.some((t) => t.includes('推理强度'))).toBe(true);
  });

  // ── 推理强度档位来自 Core 的通道能力表（2026-12：GPT 要完整六档）──

  /** 表单里的「推理强度」下拉（按选项值含 'max' 认，不按位置）。 */
  function reasoningSelect(wrapper: ReturnType<typeof mount>) {
    const found = wrapper
      .findAllComponents({ name: 'NeumorphismSelect' })
      .find((c) => (c.props('options') as Array<{ value: string }>).some((o) => o.value === 'max'));
    expect(found, '缺少「推理强度」下拉').toBeTruthy();
    return found!;
  }

  it('推理强度选项按通道给：GPT 系完整六档、DeepSeek 只有三档', async () => {
    const wrapper = mount(ApiSettings);
    await wrapper.find('.profile-add-row button').trigger('click');

    await clickTemplate(wrapper, 'ChatGPT 订阅');
    expect(
      (reasoningSelect(wrapper).props('options') as Array<{ value: string }>).map((o) => o.value),
    ).toEqual(['none', 'minimal', 'low', 'medium', 'high', 'max']);

    await clickTemplate(wrapper, 'DeepSeek');
    expect(
      (reasoningSelect(wrapper).props('options') as Array<{ value: string }>).map((o) => o.value),
    ).toEqual(['low', 'high', 'max']);

    await clickTemplate(wrapper, 'Anthropic');
    expect(
      (reasoningSelect(wrapper).props('options') as Array<{ value: string }>).map((o) => o.value),
    ).toEqual(['low', 'medium', 'high', 'max']);
  });

  it('旧配置的档位不在该通道清单里 → 补一项「（当前）」，不被静默改掉', async () => {
    seedProfiles();
    // 旧配置里写了个 DeepSeek 三档之外的档位（如手工改过 core.toml）
    state.api!.profiles[0]!.reasoning_effort = 'medium';
    const wrapper = mount(ApiSettings);
    await openFirstEdit(wrapper);

    const sel = reasoningSelect(wrapper);
    const options = sel.props('options') as Array<{ value: string; label: string }>;
    const current = options.find((o) => o.value === 'medium');
    expect(current, '未知档位必须还在选项里').toBeTruthy();
    expect(current!.label).toContain('当前');
    expect(sel.props('modelValue')).toBe('medium');
    wrapper.unmount();
  });

  // ── 余额入口按能力出现（用户报障的另一半：订阅时查余额用不了）──

  it('ChatGPT 订阅卡：显示「查额度」而不是没有入口', async () => {
    seedProfiles();
    state.api!.profiles.push({
      name: 'chatgpt-sub',
      provider: 'openai-chatgpt',
      model: 'gpt-5-codex',
      models: [],
      base_url: '',
      api_key_set: false,
      thinking: 'enabled',
      reasoning_effort: 'max',
      proxy: 'auto',
      });
    const wrapper = mount(ApiSettings);

    const card = wrapper.findAll('.profile-card')[2];
    expect(card.text()).toContain('查额度');
    expect(card.text()).not.toContain('查余额');
    // 卡片摘要不打印这条通道并不读的「思考」
    expect(card.text()).not.toContain('思考');
  });

  // ── 表来源与降级（2026-12 二次修订：表上移到 Core）──

  it('设置页一打开就向 Core 取通道表（QueryApiChannels 是裸字符串命令）', () => {
    mount(ApiSettings);
    const names = vi.mocked(sendCommand).mock.calls.map((c) => c[0] as unknown);
    expect(names).toContain('QueryApiChannels');
  });

  it('收下 ApiChannels 事件后，模板与字段按 Core 的表渲染（面板不自带清单）', async () => {
    // 只保留两条通道、一个新大类：面板必须照它渲染，而不是照自己的旧清单。
    state.apiChannels = {
      categories: [{ id: 'official', label: '核心通道', hint: '只有两条' }],
      channels: [TABLE.channels[0], TABLE.channels[1]],
    };
    const wrapper = mount(ApiSettings);
    await wrapper.find('.profile-add-row button').trigger('click');

    const labels = wrapper
      .findAll('.template-item')
      .map((i) => i.find('.template-name').text());
    expect(labels).toEqual(['DeepSeek', 'OpenAI']);
    expect(wrapper.findAll('.api-category-tab').map((t) => t.text())).toEqual(['核心通道']);
  });

  it('老 Core（没有通道表）：降级为手填 provider + 字段全显示，并说明原因', async () => {
    state.apiChannels = null;
    const wrapper = mount(ApiSettings);
    await wrapper.find('.profile-add-row button').trigger('click');

    // 没有大类 tab、没有模板卡片
    expect(wrapper.find('.api-category-tab').exists()).toBe(false);
    expect(wrapper.find('.template-item').exists()).toBe(false);
    // 明确解释为什么（而不是给一个空区块）
    expect(wrapper.find('.api-form-section').text()).toContain('未下发供应商通道表');
    // Provider 退回自由文本输入（下拉无从生成）
    expect(wrapper.find('.api-form-section input[placeholder="provider 名（如 deepseek / openai / third-party）"]').exists()).toBe(true);
    // 字段按"全都有效"渲染：宁可多显示，也不能让用户改不到旧配置
    const labels = wrapper.findAll('.api-form-section label').map((l) => l.text());
    expect(labels.some((t) => t.startsWith('API Key'))).toBe(true);
    expect(labels.some((t) => t.includes('Base URL'))).toBe(true);
    expect(labels.some((t) => t.includes('思考模式'))).toBe(true);
    expect(labels.some((t) => t.includes('推理强度'))).toBe(true);
  });
});

// ── API profile 改名（2026-10）：两步提交（RenameApi → 确认后按新名保存） ──

/** 打开第一张卡（deepseek）的编辑表单。 */
async function openFirstEdit(wrapper: ReturnType<typeof mount>) {
  const card = wrapper.findAll('.profile-card')[0];
  const editBtn = card.findAll('button').find((b) => b.text().includes('编辑'))!;
  expect(editBtn, 'profile card must expose an edit button').toBeTruthy();
  await editBtn.trigger('click');
  await nextTick();
}

/** 取出「保存到 …」按钮。 */
function saveButton(wrapper: ReturnType<typeof mount>) {
  const btn = wrapper.findAll('button').find((b) => b.text().includes('保存到'));
  expect(btn, 'save button must exist').toBeTruthy();
  return btn!;
}

describe('ApiSettings 改名（两步提交）', () => {
  beforeEach(() => {
    vi.mocked(sendCommand).mockClear();
    seedApi();
    seedProfiles();
  });

  it('编辑模式名称输入框可编辑：原名预填、不再禁用', async () => {
    const wrapper = mount(ApiSettings);
    await openFirstEdit(wrapper);
    const nameInput = wrapper.findAll('input')[0].element as HTMLInputElement;
    expect(nameInput.disabled).toBe(false);
    expect(nameInput.value).toBe('deepseek');
    wrapper.unmount();
  });

  it('未改名：单步 UpdateApiConfig（不发 RenameApi）', async () => {
    const wrapper = mount(ApiSettings);
    await openFirstEdit(wrapper);
    await saveButton(wrapper).trigger('click');

    const calls = vi.mocked(sendCommand).mock.calls.map((c) => c[0] as unknown);
    expect(calls.some((c) => commandName(c) === 'RenameApi')).toBe(false);
    const upd = calls.find((c) => commandName(c) === 'UpdateApiConfig') as {
      UpdateApiConfig: { name: string };
    };
    expect(upd.UpdateApiConfig.name).toBe('deepseek');
    wrapper.unmount();
  });

  it('改名保存：先发 RenameApi；确认前不发 UpdateApiConfig 且按钮锁定', async () => {
    const wrapper = mount(ApiSettings);
    await openFirstEdit(wrapper);
    await wrapper.findAll('input')[0].setValue('k3');
    await saveButton(wrapper).trigger('click');

    let calls = vi.mocked(sendCommand).mock.calls.map((c) => c[0] as unknown);
    const rename = calls.find((c) => commandName(c) === 'RenameApi') as {
      RenameApi: { from: string; to: string };
    };
    expect(rename.RenameApi).toEqual({ from: 'deepseek', to: 'k3' });
    expect(
      calls.some((c) => commandName(c) === 'UpdateApiConfig'),
      'must not upsert under the new name before rename confirmation',
    ).toBe(false);
    expect(saveButton(wrapper).attributes('disabled')).toBeDefined();
    wrapper.unmount();
  });

  it('改名确认 + 无字段改动 → 收起表单、不补发 UpdateApiConfig', async () => {
    const wrapper = mount(ApiSettings);
    await openFirstEdit(wrapper);
    await wrapper.findAll('input')[0].setValue('k3');
    await saveButton(wrapper).trigger('click');

    // Core 确认：profiles 出现新名（引用替换后的数组）。
    state.api = {
      ...state.api!,
      profiles: state.api!.profiles.map((p) =>
        p.name === 'deepseek' ? { ...p, name: 'k3' } : p,
      ),
    };
    await nextTick();
    await nextTick();

    expect(wrapper.find('.api-form-section').exists()).toBe(false);
    const calls = vi.mocked(sendCommand).mock.calls.map((c) => c[0] as unknown);
    expect(
      calls.some((c) => commandName(c) === 'UpdateApiConfig'),
      'pure rename must not re-save (would re-activate the profile)',
    ).toBe(false);
    wrapper.unmount();
  });

  it('改名确认 + 有字段改动 → 按新名补发 UpdateApiConfig（一次操作完成改名+保存）', async () => {
    const wrapper = mount(ApiSettings);
    await openFirstEdit(wrapper);
    await wrapper.findAll('input')[1].setValue('ds-v9'); // Model 字段
    await wrapper.findAll('input')[0].setValue('k3');
    await saveButton(wrapper).trigger('click');

    state.api = {
      ...state.api!,
      profiles: state.api!.profiles.map((p) =>
        p.name === 'deepseek' ? { ...p, name: 'k3' } : p,
      ),
    };
    await nextTick();
    await nextTick();

    const calls = vi.mocked(sendCommand).mock.calls.map((c) => c[0] as unknown);
    const upd = calls.find((c) => commandName(c) === 'UpdateApiConfig') as {
      UpdateApiConfig: { name: string; model: string };
    };
    expect(upd, 'post-rename field save must be sent').toBeTruthy();
    expect(upd.UpdateApiConfig.name).toBe('k3');
    expect(upd.UpdateApiConfig.model).toBe('ds-v9');
    wrapper.unmount();
  });

  it('改名超时未确认 → 提示错误、表单保留、永不复制 profile', async () => {
    vi.useFakeTimers();
    try {
      const wrapper = mount(ApiSettings);
      await openFirstEdit(wrapper);
      await wrapper.findAll('input')[0].setValue('k3');
      await saveButton(wrapper).trigger('click');

      await vi.advanceTimersByTimeAsync(10_000);
      await nextTick();

      expect(wrapper.text()).toContain('改名未确认');
      expect(wrapper.find('.api-form-section').exists()).toBe(true);
      const calls = vi.mocked(sendCommand).mock.calls.map((c) => c[0] as unknown);
      expect(calls.some((c) => commandName(c) === 'UpdateApiConfig')).toBe(false);
      wrapper.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('撞名 / 空白名：保存按钮禁用并提示', async () => {
    const wrapper = mount(ApiSettings);
    await openFirstEdit(wrapper);
    const nameInput = wrapper.findAll('input')[0];
    // 撞名（openai 已存在）
    await nameInput.setValue('openai');
    expect(saveButton(wrapper).attributes('disabled')).toBeDefined();
    expect(wrapper.text()).toContain('已存在');
    // 空白名
    await nameInput.setValue('   ');
    expect(saveButton(wrapper).attributes('disabled')).toBeDefined();
    expect(wrapper.text()).toContain('名称不能为空');
    wrapper.unmount();
  });
});

// ── 模型清单（2026-12：一条配置 = 一个供应商，模型是它下面的维度）──────
//
// 这一组守的是本次重构的用户可见承诺：
//  · 有清单 → 下拉；当前值不在清单里也要显示出来（不能让配置看起来是空的）；
//  · 没清单 → 文本框（还没拉过 / 这家不提供列表接口，不是错误）；
//  · 「刷新模型列表」只发 RefreshApiModels，不碰当前模型、不碰密钥。

describe('ApiSettings 模型清单', () => {
  beforeEach(() => {
    vi.mocked(sendCommand).mockClear();
    seedApi();
    seedProfiles();
    state.apiModelRefreshes = {};
  });

  /** 模型那一格的输入控件（下拉或文本框）。 */
  function modelControl(wrapper: ReturnType<typeof mount>) {
    return wrapper.find('.api-form-section select, .api-form-section input');
  }

  it('清单非空 → 模型那格从文本框变成下拉', async () => {
    // 先量一遍"没清单"时的下拉数量：表单里恒有三个（思考 / 推理 / 代理）。
    state.api!.profiles[0]!.models = [];
    const bare = mount(ApiSettings);
    await nextTick();
    await openFirstEdit(bare);
    await nextTick();
    const selectsWithoutList = bare.findAll('.api-form-section .nm-select').length;
    bare.unmount();

    // 有清单：多出**恰好一个**下拉——就是模型那一格。
    state.api!.profiles[0]!.models = ['deepseek-v4-flash', 'deepseek-v4-pro'];
    const wrapper = mount(ApiSettings);
    await nextTick();
    await openFirstEdit(wrapper);
    await nextTick();

    expect(wrapper.text()).toContain('可用 2 个模型');
    expect(wrapper.findAll('.api-form-section .nm-select').length).toBe(selectsWithoutList + 1);
    wrapper.unmount();
  });

  it('当前值不在清单里 → 补一项显示它（不能让配置看起来是空的）', async () => {
    state.api!.profiles[0]!.models = ['deepseek-v4-pro', 'deepseek-v4-mini'];
    // 当前模型是 deepseek-v4-flash，不在上面的清单里（上游刚下线 / 手填的）。
    const wrapper = mount(ApiSettings);
    await nextTick();
    await openFirstEdit(wrapper);
    await nextTick();

    // 下拉控件本身仍显示当前值（不是空），提示行也照常。
    expect(wrapper.text()).toContain('可用 2 个模型');
    // 表单里的下拉顺序：Provider → **Model** → 思考 → 推理 → 代理。
    const modelBox = wrapper.findAll('.api-form-section .nm-select')[1]!;
    expect(modelBox.text()).toContain('deepseek-v4-flash');
    wrapper.unmount();
  });

  it('清单为空 → 保持文本框（不是错误状态）', async () => {
    state.api!.profiles[0]!.models = [];
    const wrapper = mount(ApiSettings);
    await nextTick();
    await openFirstEdit(wrapper);
    await nextTick();

    expect(wrapper.text()).not.toContain('可用 0 个模型');
    // 文本框仍在（placeholder 来自通道表）
    expect(modelControl(wrapper).exists()).toBe(true);
    wrapper.unmount();
  });

  it('刷新模型列表 → 发 RefreshApiModels，且不改动当前模型', async () => {
    const wrapper = mount(ApiSettings);
    await nextTick();
    await openFirstEdit(wrapper);
    await nextTick();

    const refresh = wrapper.findAll('button').find((b) => b.text().includes('刷新模型列表'));
    expect(refresh, '刷新按钮必须存在').toBeTruthy();
    await refresh!.trigger('click');

    const calls = vi.mocked(sendCommand).mock.calls.map((c) => c[0] as never);
    const refreshCall = calls.find((c) => commandName(c) === 'RefreshApiModels') as
      | { RefreshApiModels: { name: string } }
      | undefined;
    expect(refreshCall?.RefreshApiModels.name).toBe('deepseek');
    // 刷新 ≠ 换模型：不允许顺手发一条 UpdateApiConfig。
    expect(calls.some((c) => commandName(c) === 'UpdateApiConfig')).toBe(false);
    wrapper.unmount();
  });

  it('刷新失败 → 表单里原位显示原因（不弹 toast、不清空清单）', async () => {
    state.api!.profiles[0]!.models = ['deepseek-v4-flash'];
    state.apiModelRefreshes = {
      deepseek: { models: [], error: '还没配置 API Key——先填密钥再刷新模型列表', at: Date.now() },
    };
    const wrapper = mount(ApiSettings);
    await nextTick();
    await openFirstEdit(wrapper);
    await nextTick();

    expect(wrapper.text()).toContain('还没配置 API Key');
    wrapper.unmount();
  });

  it('通道不提供模型列表（ChatGPT 订阅）→ 不给刷新按钮', async () => {
    seedProfiles();
    state.api!.profiles.push({
      name: 'chatgpt-sub',
      provider: 'openai-chatgpt',
      model: 'gpt-5-codex',
      models: [],
      base_url: '',
      api_key_set: false,
      thinking: 'enabled',
      reasoning_effort: 'high',
      proxy: 'auto',
    });
    const wrapper = mount(ApiSettings);
    await nextTick();
    // 打开 chatgpt-sub 那张卡（它是第三张）。
    const card = wrapper.findAll('.profile-card')[2]!;
    const editBtn = card.findAll('button').find((b) => b.text().includes('编辑'))!;
    await editBtn.trigger('click');
    await nextTick();

    const refresh = wrapper.findAll('button').find((b) => b.text().includes('刷新模型列表'));
    expect(refresh, '订阅通道没有列表接口：不该出现一个点了必报错的按钮').toBeFalsy();
    wrapper.unmount();
  });

  it('手动输入：切换后回到文本框，切回来仍能从清单选', async () => {
    state.api!.profiles[0]!.models = ['deepseek-v4-flash', 'deepseek-v4-pro'];
    const wrapper = mount(ApiSettings);
    await nextTick();
    await openFirstEdit(wrapper);
    await nextTick();

    const manual = wrapper.findAll('button').find((b) => b.text() === '手动输入');
    expect(manual, '有清单时必须提供手动输入出口').toBeTruthy();
    await manual!.trigger('click');
    await nextTick();
    expect(wrapper.text()).toContain('从清单选');

    const back = wrapper.findAll('button').find((b) => b.text() === '从清单选');
    await back!.trigger('click');
    await nextTick();
    expect(wrapper.text()).toContain('可用 2 个模型');
    wrapper.unmount();
  });

  it('进设置页自动拉一次：有密钥的 profile 各发一条 RefreshApiModels', async () => {
    const wrapper = mount(ApiSettings);
    await nextTick();
    const names = vi
      .mocked(sendCommand)
      .mock.calls.map((c) => c[0] as unknown)
      .filter((c) => commandName(c) === 'RefreshApiModels')
      .map((c) => (c as { RefreshApiModels: { name: string } }).RefreshApiModels.name);
    expect(names).toContain('deepseek');
    // openai 那条 api_key_set=false → 不发（发了只会拿到「还没配置 API Key」）
    expect(names).not.toContain('openai');
    wrapper.unmount();
  });

  it('保存配置后自动拉一次模型清单（等 ApiConfigUpdated 回播后再发）', async () => {
    const wrapper = mount(ApiSettings);
    await nextTick();
    vi.mocked(sendCommand).mockClear();

    await openFirstEdit(wrapper);
    await saveButton(wrapper).trigger('click');

    // 还没回播：刷新不能抢在 Core 落盘之前发
    const before = vi.mocked(sendCommand).mock.calls.map((c) => commandName(c[0]));
    expect(before).toContain('UpdateApiConfig');
    expect(before).not.toContain('RefreshApiModels');

    // Core 回播 ApiConfigUpdated（测试里等价于替换 state.api 引用）
    state.api = { ...state.api! };
    await nextTick();
    await nextTick();

    const refresh = vi
      .mocked(sendCommand)
      .mock.calls.map((c) => c[0] as unknown)
      .find((c) => commandName(c) === 'RefreshApiModels') as
      | { RefreshApiModels: { name: string } }
      | undefined;
    expect(refresh?.RefreshApiModels.name).toBe('deepseek');
    wrapper.unmount();
  });
});
