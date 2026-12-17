// ── helpers ────────────────────────────────────────────────────────────────

export function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function truncate(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max) + '…';
}

/** 工具入参进时间线的字符上限（与 Core `timeline_text.rs` 的 `TOOL_INPUT_MAX_CHARS` 对齐）。 */
export const TOOL_INPUT_MAX_CHARS = 2000;
/** 工具出参进时间线的字符上限（与 Core `TOOL_OUTPUT_MAX_CHARS` 对齐）。 */
export const TOOL_OUTPUT_MAX_CHARS = 4000;

/** 按码点截断、保留换行（`truncate` 按 UTF-16 单元且不保换行）。 */
export function truncateKeepLines(text: string, max: number): string {
  const normalized = text.replace(/\r\n/g, '\n').replace(/\s+$/, '');
  const chars = Array.from(normalized);
  return chars.length <= max ? normalized : chars.slice(0, max).join('') + '…';
}

/** 折叠空白 + 按码点截断（等价于 Core 的 `truncate_one_line`）。 */
function truncateOneLine(text: string, max: number): string {
  const collapsed = oneLine(text);
  const chars = Array.from(collapsed);
  return chars.length <= max ? collapsed : chars.slice(0, max).join('') + '…';
}

/** 敏感键（与 Core `is_sensitive_timeline_key` 同口径）：这些键的值不显示。 */
const SENSITIVE_TIMELINE_KEYS = [
  'api_key',
  'apikey',
  'token',
  'password',
  'secret',
  'authorization',
  'access_key',
  'private_key',
];

function isSensitiveTimelineKey(key: string): boolean {
  const lowered = key.toLowerCase();
  return SENSITIVE_TIMELINE_KEYS.some((needle) => lowered.includes(needle));
}

/** JSON 叶子值的显示文本（与 Core `summarize_json_leaf` 同口径）。 */
function summarizeJsonLeaf(value: unknown): string {
  if (typeof value === 'string') return truncateOneLine(value, 80);
  if (value === null) return 'null';
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  if (Array.isArray(value)) return `[${value.length} 项]`;
  if (typeof value === 'object') return `{${Object.keys(value as object).length} 项}`;
  return String(value);
}

/** 对象入参的摘要：`{k=v · k=v}`（最多 8 个字段，与 Core 同口径）。 */
function summarizeToolObject(entries: [string, unknown][], max: number): string {
  const body = entries
    .slice(0, 8)
    .map(([key, value]) => `${key}=${isSensitiveTimelineKey(key) ? '[已隐藏]' : summarizeJsonLeaf(value)}`)
    .join(' · ');
  const compact = `{${body}}`;
  const chars = Array.from(compact);
  return chars.length <= max ? compact : chars.slice(0, max).join('') + '…';
}

/**
 * 工具入参摘要（与 Core 的 `summarize_tool_input` 同口径——实时事件与历史
 * 回放必须长得一样，否则刷新一下同一次调用就换了措辞）。
 *
 * - 带字符串 `command` 字段（bash / bash-exec 等 shell 命令）：直接给命令
 *   原文、保留换行——`{command=…}` 摘要会把多行命令压成一行、截到 120 字，
 *   展开卡里读不出命令长什么样；
 * - 其余对象：`{k=v · k=v}` 短摘要；
 * - 不是 JSON：保留换行的原文。
 */
export function summarizeArguments(argumentsJson: string): string {
  try {
    const value = JSON.parse(argumentsJson) as unknown;
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      const record = value as Record<string, unknown>;
      if (typeof record['command'] === 'string') {
        return truncateKeepLines(record['command'], TOOL_INPUT_MAX_CHARS);
      }
      return summarizeToolObject(Object.entries(record), TOOL_INPUT_MAX_CHARS);
    }
    return truncateKeepLines(argumentsJson, TOOL_INPUT_MAX_CHARS);
  } catch {
    return truncateKeepLines(argumentsJson, TOOL_INPUT_MAX_CHARS);
  }
}

/**
 * 定时消息（`<timer_event>` hook）的展示行。
 *
 * ## 必须与 Core 逐字一致
 *
 * 同一条定时消息有**两条渲染路径**：
 * - 实时：Core 发原始 `MessageReceived`，本函数投影成 system 行；
 * - 历史/刷新：Core 的 `agent-module-transcript` 投影后随快照下发。
 *
 * 两边文案不一致的后果是「刷新一下，同一句话换了措辞」——这条曾经真实发生
 * （本函数写 `⏰ 定时器触发 · 截 160`，Core 写 `定时任务触发 · 截 120`）。
 * 以 Core 为准，因为它同时决定持久化形状；这里只是实时路径的等价投影。
 *
 * 对齐的四个细节（每一条都曾是差异点）：
 * | 细节 | Core（`timeline_text.rs`） | 本函数 |
 * |---|---|---|
 * | 文案 | `定时任务触发` | 同 |
 * | 截断宽度 | 120 | 同 |
 * | `task` 缺失/非字符串 | 纯文案（`Option` 分流） | 纯文案（不是 `定时任务触发 · `） |
 * | 截断单位 | `chars()` 码点 | `Array.from` 码点（不是 `.length` 的 UTF-16 单元） |
 */
export function summarizeTimerEvent(content: string): string {
  const match = content.match(/<timer_event>([\s\S]*?)<\/timer_event>/);
  const task = (() => {
    if (!match) return null;
    try {
      const value = JSON.parse(match[1]) as Record<string, unknown>;
      const raw = value['task'];
      return typeof raw === 'string' ? raw : null;
    } catch {
      return null;
    }
  })();
  if (task === null) return '定时任务触发';
  return `定时任务触发 · ${truncateChars(oneLine(task), 120)}`;
}

/** 折叠空白后按**码点**截断（等价于 Core 的 `truncate_one_line`）。 */
function truncateChars(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : chars.slice(0, max).join('') + '…';
}

export function bounded(value: string, max: number): string {
  return value.length <= max ? value : value.slice(0, max) + '…';
}
