//! 供应商通道的**渲染派生层**（2026-12 二次修订：表已上移到 Core）。
//!
//! ## 这里曾经有一份完整的通道清单
//!
//! 第一版（同日）把这 9 个通道的大类、默认值、字段有效性、余额能力写在这个
//! 文件里。它解决了用户报障（"订阅时查余额用不了、字段里有无效值"），但只是
//! 把知识从组件里搬到 Panel 的另一个文件——**同一份事实仍在两个仓各存一份**：
//!
//! | 事实 | 真值 | Panel 的第一版 |
//! |---|---|---|
//! | 哪些通道存在 | `create_provider` 的 match 分支 | 手抄 9 条 |
//! | 每条通道读哪些字段 | 同一处 match | 手抄一遍 |
//! | 余额能力 | `balance::fetch_balance` | 手抄一遍 |
//!
//! Core 加一条通道 / 改一个分支，Panel 不会知道。所以表**上移**到
//! `agent-module-provider-llm::channels`，经 `BackendEvent::ApiChannels` 下发；
//! 本文件只剩"从表里查"和"表还没到时怎么退化"。
//!
//! ## 本文件现在负责什么
//!
//! 1. 查找（provider 名 / 别名，Core 侧同一口径）；
//! 2. 分组（按大类 id，保持 Core 给的顺序）；
//! 3. 余额判定（**复刻 Core 的规则**，因为它依赖调用时的 `base_url`）；
//! 4. 老 Core 兜底（没有 `ApiChannels` 事件时字段全显示，绝不因此锁死用户）。
//!
//! 第 3 条是唯一还写着"判定规则"的地方，理由写在 [`balanceKindOf`] 上。

import type {
  ApiBalanceCapability,
  ApiChannelCategory,
  ApiChannelInfo,
} from './protocol';

/** Core 下发的通道能力表（`state.apiChannels` 的形状）。 */
export interface ApiChannelTable {
  categories: ApiChannelCategory[];
  channels: ApiChannelInfo[];
}

/** 余额能力的字面量类型（与 Core 的 `ApiBalanceCapability` 同词汇）。 */
export type BalanceKind = ApiBalanceCapability;

/**
 * 老 Core 兜底：**什么都不假设**。
 *
 * 没有能力表时（旧版 Core、或事件还没到），面板不知道哪条通道读哪些字段。
 * 此时按"全都有效"渲染——宁可多显示一个字段（用户填了没生效，能自己看出来），
 * 也不能少显示（用户根本改不到自己原有配置）。余额同理：只按 `base_url` 认
 * DeepSeek 域名，这与加表之前的行为完全一致。
 */
const FALLBACK_CHANNEL: ApiChannelInfo = {
  provider: '',
  label: '未知供应商',
  category: 'gateway',
  aliases: [],
  hint: '',
  defaults: {
    model: '',
    base_url: '',
    thinking: 'enabled',
    reasoning_effort: 'max',
  },
  base_url: { used: true, note: '' },
  api_key: { used: true, note: '' },
  thinking: { used: true, note: '' },
  reasoning: { used: true, note: '' },
  // 老 Core 不下发档位清单：空数组 = 让消费方回落旧的固定三档。
  reasoning_options: [],
  balance: 'none',
  balance_domains: ['deepseek.com'],
  login: null,
  model_placeholder: '',
  base_url_placeholder: '',
  // 老 Core 兜底：按"支持"处理（与 Core 侧 `#[serde(default)]` 同口径）。
  // 宁可多给一个按钮（点了会拿到一句原因），也不少给——少给会让用户在
  // 老 Core 上完全没入口。
  supports_model_list: true,
};

/** 表里的通道（没收表 = 空数组，调用方无需判空）。 */
export function channelsOf(table: ApiChannelTable | null | undefined): ApiChannelInfo[] {
  return table?.channels ?? [];
}

/** 表里的大类（没收表 = 空数组）。 */
export function categoriesOf(table: ApiChannelTable | null | undefined): ApiChannelCategory[] {
  return table?.categories ?? [];
}

/**
 * 按 provider 名（含别名）找通道；找不到返回 `null`。
 *
 * 别名口径与 Core 的 `ApiChannelInfo::matches` 一致：`claude` → anthropic、
 * `moonshot-coding` → kimi、`chatgpt` → openai-chatgpt。旧配置里存的就是这些
 * 写法，按主名硬比会让它们"没有规格"。
 */
export function specFor(
  table: ApiChannelTable | null | undefined,
  provider: string | undefined | null,
): ApiChannelInfo | null {
  const key = (provider ?? '').trim();
  if (!key) return null;
  return (
    channelsOf(table).find(
      (channel) => channel.provider === key || channel.aliases.includes(key),
    ) ?? null
  );
}

/**
 * 同 [`specFor`]，但永不返回 `null`（未识别走兜底）。
 *
 * 表单渲染用它：表外 provider（用户手改过 `core.toml`、或新 Core 的通道）不该
 * 变成"一个字段都改不了"。
 */
export function specForOrFallback(
  table: ApiChannelTable | null | undefined,
  provider: string | undefined | null,
): ApiChannelInfo {
  return specFor(table, provider) ?? FALLBACK_CHANNEL;
}

/** 某大类下的通道（保持 Core 给的顺序）。 */
export function specsInCategory(
  table: ApiChannelTable | null | undefined,
  category: string,
): ApiChannelInfo[] {
  return channelsOf(table).filter((channel) => channel.category === category);
}

/**
 * 余额能力：**复刻 Core 的判定规则**。
 *
 * 规则本身是 Core 的事实（`balance::fetch_balance`），但它的输入包含运行时才
 * 知道的 `base_url`（用户可以把 DeepSeek 端点填进中转站），所以无法在事件里
 * 预先给每条通道算好一个答案。这里按 Core 的同一条顺序判定：
 *
 * 1. provider（含别名）命中某条通道且它自带能力（`money` / `quota`）→ 用它；
 * 2. 否则 `base_url` 命中**任一**通道登记的 `balance_domains` → 金额；
 * 3. 其余 → 无。
 *
 * 「第 2 步是全表判定」这件事也是复刻 Core：域名是全局事实，不限于本通道。
 *
 * **两边一致性由测试守**：`api-providers.test.ts` 的用例与 Core
 * `channels::tests::balance_capability_matches_implementation` 逐条对应。
 */
export function balanceKindOf(
  table: ApiChannelTable | null | undefined,
  provider: string | undefined | null,
  baseUrl: string | undefined | null,
): BalanceKind {
  const channels = channelsOf(table);
  const spec = specFor(table, provider);
  if (spec && spec.balance !== 'none') return spec.balance;
  // 没有表（老 Core）：退回加表之前的行为——只认 DeepSeek 域名。
  if (!channels.length) return fallbackBalance(baseUrl ?? '');
  const hitsDomain = channels.some((channel) =>
    (channel.balance_domains ?? []).some(
      (domain) => domain.length > 0 && (baseUrl ?? '').includes(domain),
    ),
  );
  return hitsDomain ? 'money' : 'none';
}

/**
 * 老 Core 兜底的余额判定：**只认 Domain，不认 provider 名**。
 *
 * 域名取自 [`FALLBACK_CHANNEL.balance_domains`]——把它留在数据结构里而不是写成
 * 行内的 `includes('…')`，是为了让"这是一份退化数据"和"这是一段能力判定"在
 * 代码里长得不一样（后者会被 `panel-renders-only.test.ts` 拦下）。
 */
function fallbackBalance(baseUrl: string): BalanceKind {
  const domains = FALLBACK_CHANNEL.balance_domains ?? [];
  return domains.some((domain) => domain.length > 0 && baseUrl.includes(domain))
    ? 'money'
    : 'none';
}
