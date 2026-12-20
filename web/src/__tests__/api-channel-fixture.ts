//! Panel 侧测试用的**通道能力表 fixture**。
//!
//! ## 为什么测试里还要写一份表
//!
//! 生产真值已经在 Core（`agent-module-provider-llm::channels`），Panel 只渲染。
//! 但渲染逻辑（查找 / 分组 / 余额判定 / 老 Core 兜底）仍需一份**形状正确**的
//! 输入才能测——这份 fixture 就是"Core 下发的数据长什么样"。
//!
//! ## 它与 Core 的表的对应关系
//!
//! 字段规则逐条抄自 Core 的实现分支（ChatGPT 忽略 base_url / api_key / thinking，
//! Ollama 忽略 api_key / thinking / reasoning，其余全读），余额能力同理。
//! **表本身**的正确性由 Core 的 `channels::tests` 守（那里能直接调
//! `create_provider` 与余额实现）；这里只保证 Panel 的派生在正确输入上给出正确
//! 结果。两边不必同步到"文案一字不差"，但**字段有效性与余额能力必须一致**，
//! 否则就是测试在测一个不存在的世界。
//!
//! 若 Core 改了表而这里没改：Panel 的单元测试仍会绿（输入自洽），但真实事件
//! 会让界面行为与断言不同——这类漂移由「表在 Core、Panel 不认名字」的架构本身
//! 兜住：Panel 代码里没有任何地方按 provider 名分支。

import type { ApiChannelCategory, ApiChannelInfo } from '../protocol';
import type { ApiChannelTable } from '../api-providers';

/** 造一条通道（只写关心的字段，其余给中性默认）。 */
export function channel(partial: Partial<ApiChannelInfo> & { provider: string }): ApiChannelInfo {
  return {
    label: partial.provider,
    category: 'official',
    aliases: [],
    hint: '',
    defaults: { model: 'm', base_url: '', thinking: 'enabled', reasoning_effort: 'max' },
    base_url: { used: true, note: '' },
    api_key: { used: true, note: '' },
    thinking: { used: true, note: '' },
    reasoning: { used: true, note: '' },
    // 缺省空数组（= 让消费方回落旧三档）；要断言档位清单的用例自己写。
    reasoning_options: [],
    balance: 'none',
    balance_domains: [],
    login: null,
    model_placeholder: '',
    base_url_placeholder: '',
    // 缺省与 Core 侧 `#[serde(default = ...)]` 同口径：能列模型。
    // 需要"不能列"的用例自己在 partial 里写 `supports_model_list: false`。
    supports_model_list: true,
    ...partial,
  } as ApiChannelInfo;
}

/** Core 的四个大类（顺序即展示顺序）。 */
export const CATEGORIES: ApiChannelCategory[] = [
  { id: 'official', label: '官方按量', hint: '按 token 计费：需要端点与 API Key。' },
  { id: 'subscription', label: '订阅额度', hint: '用月费 / 订阅额度。' },
  { id: 'gateway', label: '中转网关', hint: '第三方兼容网关。' },
  { id: 'local', label: '本地部署', hint: '本机推理服务。' },
];

/** Core 下发的 9 条通道（顺序与 Core 的 `channels()` 一致）。 */
export const CHANNELS: ApiChannelInfo[] = [
  channel({
    provider: 'deepseek',
    label: 'DeepSeek',
    category: 'official',
    hint: 'Anthropic 端点（思考模式）',
    defaults: {
      model: 'deepseek-v4-flash',
      base_url: 'https://api.deepseek.com/anthropic',
      thinking: 'enabled',
      reasoning_effort: 'max',
    },
    reasoning_options: ['low', 'high', 'max'],
    balance: 'money',
    balance_domains: ['deepseek.com'],
  }),
  channel({
    provider: 'openai',
    label: 'OpenAI',
    category: 'official',
    hint: 'OpenAI 官方 API',
    defaults: {
      model: 'gpt-4o',
      base_url: 'https://api.openai.com/v1',
      thinking: 'disabled',
      reasoning_effort: 'low',
    },
    thinking: { used: true, note: '仅作推理强度总开关（不发 thinking 字段）' },
    reasoning_options: ['none', 'minimal', 'low', 'medium', 'high', 'max'],
  }),
  channel({
    provider: 'anthropic',
    label: 'Anthropic',
    category: 'official',
    aliases: ['claude'],
    hint: '原生 Messages API',
    defaults: {
      model: 'claude-sonnet-4-20250514',
      base_url: 'https://api.anthropic.com',
      thinking: 'enabled',
      reasoning_effort: 'max',
    },
    reasoning_options: ['low', 'medium', 'high', 'max'],
  }),
  channel({
    provider: 'kimi',
    label: 'Kimi For Coding',
    category: 'subscription',
    aliases: ['moonshot-coding'],
    hint: 'Kimi Code 订阅',
    defaults: {
      model: 'k3',
      base_url: 'https://api.kimi.com/coding',
      thinking: 'enabled',
      reasoning_effort: 'high',
    },
    reasoning_options: ['low', 'medium', 'high', 'max'],
  }),
  channel({
    provider: 'opencode-go',
    label: 'OpenCode Go（订阅）',
    category: 'subscription',
    hint: 'Go 订阅',
    defaults: {
      model: 'kimi-k3',
      base_url: 'https://opencode.ai/inference/go/openai/v1',
      thinking: 'enabled',
      reasoning_effort: 'max',
    },
    reasoning_options: ['none', 'minimal', 'low', 'medium', 'high', 'max'],
    // 多窗口用量（5 小时 / 周 / 月）：与 Core 的 `channels` 同口径。
    balance: 'usage',
  }),
  channel({
    provider: 'openai-chatgpt',
    label: 'ChatGPT 订阅',
    category: 'subscription',
    aliases: ['chatgpt'],
    hint: '用 Plus/Pro 订阅额度',
    defaults: {
      model: 'gpt-5-codex',
      base_url: '',
      thinking: 'enabled',
      reasoning_effort: 'max',
    },
    base_url: { used: false, note: '这条通道只有 chatgpt.com 一个入口，地址由 Core 固定。' },
    api_key: { used: false, note: '凭据是 OAuth 登录态，不需要 API Key（留空即可）。' },
    // 模型由订阅档位决定，上游不提供列表接口（与 Core 的 `supports_listing` 同口径）。
    supports_model_list: false,
    thinking: { used: false, note: '这条通道只用推理强度，没有思考模式开关。' },
    balance: 'quota',
    login: 'chatgpt',
    reasoning_options: ['none', 'minimal', 'low', 'medium', 'high', 'max'],
  }),
  channel({
    provider: 'third-party',
    label: '中转站（OpenAI 兼容）',
    category: 'gateway',
    hint: '填中转站 /v1 地址与模型名',
    // 中转站没有默认值：Core 的表里 model / base_url 都是空串，待用户填。
    defaults: { model: '', base_url: '', thinking: 'enabled', reasoning_effort: 'max' },
    thinking: { used: true, note: '仅作推理强度总开关（/anthropic 端点则作为思考开��）' },
    model_placeholder: '中转站模型名（如 gpt-4o / claude-sonnet-4）',
    base_url_placeholder: 'https://你的网关/v1（OpenAI 兼容，如 one-api / new-api）',
    reasoning_options: ['none', 'minimal', 'low', 'medium', 'high', 'max'],
  }),
  channel({
    provider: 'opencode',
    label: 'OpenCode Zen（按量）',
    category: 'gateway',
    hint: 'Zen 按量付费',
    defaults: {
      model: 'kimi-k3',
      base_url: 'https://opencode.ai/inference/openai/v1',
      thinking: 'enabled',
      reasoning_effort: 'max',
    },
    reasoning_options: ['none', 'minimal', 'low', 'medium', 'high', 'max'],
  }),
  channel({
    provider: 'ollama',
    label: 'Ollama（本地）',
    category: 'local',
    hint: '本地模型，无需 API Key',
    defaults: {
      model: 'llama3.1',
      base_url: 'http://localhost:11434/v1',
      thinking: 'disabled',
      reasoning_effort: 'low',
    },
    api_key: { used: false, note: '本地服务不需要密钥（Core 不读该字段）。' },
    thinking: { used: false, note: 'Ollama 通道不接受思考模式参数。' },
    reasoning: { used: false, note: 'Ollama 通道不接受推理强度参数。' },
  }),
];

/** `ApiChannels` 事件的完整载荷。 */
export const TABLE: ApiChannelTable = { categories: CATEGORIES, channels: CHANNELS };

/** 深拷贝一份表（用例里可自由改，不污染其它用例）。 */
export function cloneTable(): ApiChannelTable {
  return {
    categories: CATEGORIES.map((c) => ({ ...c })),
    channels: CHANNELS.map((c) => ({
      ...c,
      aliases: [...c.aliases],
      balance_domains: [...c.balance_domains],
      defaults: { ...c.defaults },
      base_url: { ...c.base_url },
      api_key: { ...c.api_key },
      thinking: { ...c.thinking },
      reasoning: { ...c.reasoning },
    })),
  };
}
