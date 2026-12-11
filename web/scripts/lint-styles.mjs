#!/usr/bin/env node
//! 样式守卫（2026-10 审计配套）：禁止"幻影令牌"类缺陷回流。
//!
//! 背景：Panel 曾出现 37 处引用了**不存在**的 CSS 变量（--nf-* 假命名空间、
//! --nm-bg / --nm-text-tertiary 等错名、--panel-error 拼写错）——由于 `var()`
//! 有 fallback，缺陷静默生效：主题切换失效（暗底白、亮底灰）、两种错误色同屏。
//!
//! 本脚本扫描 src/**/*.{vue,css}：
//!   1) `var(--nf-*)`：禁用命名空间（从未定义过）；
//!   2) 历史幻影 `--nm-*` 名单（精确 token 匹配，不误伤 --nm-primary-color）；
//!   3) `--panel-error` 拼写错（正确为 --panel-err）；
//!   4) 可选強校验：若能找到 ui-frame 的 tokens.scss（环境变量 UI_FRAME_TOKENS
//!      或本机默认路径），把 Panel 引用的全部 --nm-* 逐一对照真实令牌定义。
//!   5) 图标尺寸/线宽档（2026-10 图标统一）：SVG 的 width/height 属性和
//!      图标类宽高须落在 ui-frame §8 的枚举档 {12,14,16,18,20,24,32}，
//!      stroke-width 须 ∈ {0.5,1,1.5,2,2.5,3}——防止自造档位（15/17/10px、
//!      1.3/1.8 线宽）再次混入。
//!   6) emoji / 符号字符当控件图标：模板里的 emoji（🔒🏠📁⛓☑ 等）禁止
//!      直接作为图标出现（内容表达除外），须改用 PanelIcon。
//!   7) 裸变量未定义：任何 `var(--x)` 的 `--x` 若既不在 ui-frame 令牌表、
//!      也不在本仓任何 `--x:` 声明、也不是运行期 `setProperty()` 注入的，
//!      即为幻影引用。有 fallback 时它**静默生效**，所以最难发现——
//!      `--surface-2` / `--text-1` / `--text-3` / `--panel-accent-border`
//!      四个就是活下来的例子（暗色主题下一块浅灰卡、一条蓝边配黄绿底）。
//!
//! 用法：node scripts/lint-styles.mjs   （退出码 1 = 有违例）

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SRC_DIR = join(WEB_DIR, 'src');

/** 历史幻影（精确 token；改名前均曾引发主题失效）。 */
const PHANTOM_NM_TOKENS = new Set([
  '--nm-bg',
  '--nm-bg-soft',
  '--nm-bg-raised',
  '--nm-border',
  '--nm-error',
  '--nm-primary',
  '--nm-surface',
  '--nm-surface-inset',
  '--nm-text-tertiary',
]);

/** ui-frame 真实令牌表（可选加载，用于全量对照）。 */
function loadUiFrameTokens() {
  const candidates = [
    process.env.UI_FRAME_TOKENS,
    join(process.env.HOME ?? '', 'code_file/gitlab/echo-tech/ui-frame/src/styles/tokens.scss'),
    join(WEB_DIR, 'node_modules/@echolab-auto/ui-frame/dist/tokens.css'),
  ].filter(Boolean);
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    const tokens = new Set();
    // 整份文本扫一遍，不按行：ui-frame 产出的 `tokens.css` 是**压缩过的单行**
    // （`:root{--nm-a: …;--nm-b: …}`），按行匹配只能拿到 0 个令牌，于是这道
    // 全量对照会静默退化成名单检查——「守卫看起来在跑，其实没比对」。
    for (const match of readFileSync(file, 'utf-8').matchAll(/(--nm-[a-z0-9-]+)\s*:/g)) {
      tokens.add(match[1]);
    }
    if (tokens.size > 0) return { file, tokens };
  }
  return null;
}

/** 运行期注入的自定义属性：`el.style.setProperty('--x', …)` 属于"后定义"，不是幻影。 */
function loadInjectedVars() {
  const injected = new Set();
  // 必须带上 .ts：`panel-background.ts` 在运行期注入 --panel-bg-image / -size / -dim / -blur，
  // 而 walk 的默认模式只收 .vue / .css，漏掉 .ts 会把它们全报成幻影。
  for (const file of walk(SRC_DIR, [], /\.(vue|ts)$/)) {
    const text = readFileSync(file, 'utf-8');
    for (const m of text.matchAll(/setProperty\(\s*['"`](--[a-zA-Z0-9_-]+)/g)) injected.add(m[1]);
  }
  return injected;
}

/** 本仓自己声明的变量（`styles.css` 的 :root + 各组件的局部声明 + 内联 `:style` 对象键）。 */
function loadLocalVars() {
  const local = new Set();
  for (const file of walk(SRC_DIR)) {
    const text = readFileSync(file, 'utf-8');
    // 允许 `--x:`（CSS）与 `'--x':`（Vue 内联 style 对象）两种写法
    for (const m of text.matchAll(/(--[a-zA-Z0-9_-]+)'?\s*:/g)) local.add(m[1]);
  }
  return local;
}

/** ui-frame §8 图标尺寸枚举档（--nm-icon-size-* 值域）。 */
const ICON_SIZE_ALLOWED = new Set([12, 14, 16, 18, 20, 24, 32]);
/** ui-frame §8 描边线宽六档（2 标准 / 2.5 ≤12px 补偿 / 3 勾选 / 1.5 ≥24px / 1 / 0.5 图表）。 */
const STROKE_ALLOWED = new Set([0.5, 1, 1.5, 2, 2.5, 3]);
/** 允许的 emoji（内容表达 / 文案里的箭头说明不在此列，仅拦"当图标用"的）。 */
/**
 * 判据：emoji 与**符号字符**都算（它们同样不属于任何一套图标几何）。
 *
 * 2026-12 补了三段——原来只覆盖 emoji 与杂项符号，于是 `▸` `▾` `⇤` `⇥`
 * `⠿` `⇧` 这些"用符号当折叠箭头"的写法一路过关，规范里那条「禁用符号字符
 * 充当控件图标」实际上**没有执行者**（文档自己记录了这件事：5 处残留存在
 * 时 lint 仍 exit 0）。现在补齐：
 * - `2190-21FF` 箭头（`⇤` `⇥` `⇧`）
 * - `25A0-25FF` 几何图形（`▸` `▾` `◀` `▶`）
 * - `2800-28FF` 盲文点（`⠿` 拖拽柄）
 */
const EMOJI_ICON_RE =
  /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{2700}-\u{27BF}\u{2190}-\u{21FF}\u{25A0}-\u{25FF}\u{2800}-\u{28FF}]/u;

function walk(dir, out = [], pattern = /\.(vue|css)$/) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) walk(full, out, pattern);
    else if (pattern.test(entry)) out.push(full);
  }
  return out;
}

const uiFrame = loadUiFrameTokens();
if (uiFrame) {
  console.log(`令牌对照源: ${uiFrame.file}（${uiFrame.tokens.size} 个令牌）`);
} else {
  console.log('令牌对照源未找到（跳过全量对照，仅做名单检查）');
}

/** 已知变量全集：ui-frame 令牌 + 本仓声明 + 运行期注入。规则 7 用。 */
const KNOWN_VARS = new Set([
  ...(uiFrame ? uiFrame.tokens : []),
  ...loadLocalVars(),
  ...loadInjectedVars(),
]);

const violations = [];
const files = walk(SRC_DIR);
for (const file of files) {
  const text = readFileSync(file, 'utf-8');
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const where = `${file.slice(WEB_DIR.length + 1)}:${i + 1}`;

    if (/var\(--nf-/.test(line)) {
      violations.push(`${where}  禁用命名空间 var(--nf-*)`);
    }
    if (/--panel-error\b/.test(line)) {
      violations.push(`${where}  拼写错：--panel-error（应为 --panel-err）`);
    }
    for (const match of line.matchAll(/var\((--nm-[a-z0-9-]+)/g)) {
      const token = match[1];
      if (PHANTOM_NM_TOKENS.has(token)) {
        violations.push(`${where}  幻影令牌 ${token}（历史缺陷名单）`);
      } else if (uiFrame && !uiFrame.tokens.has(token)) {
        violations.push(`${where}  令牌 ${token} 在 ui-frame 中不存在`);
      }
    }
    // 规则 7：非 --nm-* 的裸变量（--panel-* / --nf-* / 任意名字）也要存在
    for (const match of line.matchAll(/var\((--[a-zA-Z0-9_-]+)/g)) {
      const token = match[1];
      // --nm-* 已由上一段用 tokens.css 全量对照；--nf-* 已单独报过
      if (token.startsWith('--nm-') || token.startsWith('--nf-')) continue;
      if (KNOWN_VARS.has(token)) continue;
      violations.push(`${where}  未定义变量 ${token}（既非 ui-frame 令牌、本仓未声明、也非 setProperty 注入）`);
    }
  }
}

// ── 规则 5/6：图标尺寸/线宽档 + emoji 当图标 ─────────────────────────
for (const file of files) {
  if (!file.endsWith('.vue')) continue;
  const text = readFileSync(file, 'utf-8');
  const lines = text.split('\n');
  let inTemplate = false;
  let svgOpen = false;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const where = `${file.slice(WEB_DIR.length + 1)}:${i + 1}`;
    if (/<template[^>]*>/.test(raw)) inTemplate = true;
    if (/<\/template>/.test(raw)) inTemplate = false;

    // 线宽档（模板与样式皆可出现；CSS stroke-width 同样适用）
    const sw = raw.match(/stroke-width\s*[:=]\s*["']?([\d.]+)/);
    if (sw && !STROKE_ALLOWED.has(Number(sw[1]))) {
      violations.push(`${where}  图标线宽 ${sw[1]} 不在档位 {0.5,1,1.5,2,2.5,3}`);
    }

    if (!inTemplate) continue;
    const stripped = raw.trim();

    // <svg> 开标签内的 width/height 数字（多行开标签状态机）
    if (/^<svg(\s|>|$)/.test(stripped)) {
      svgOpen = !stripped.endsWith('>');
      // 负向后视排除 stroke-width="2" 里的 width（'w' 前是 '-'）
      for (const m of stripped.matchAll(/(?<![-\w])(width|height)="(\d+)"/g)) {
        if (!ICON_SIZE_ALLOWED.has(Number(m[2]))) {
          violations.push(`${where}  图标尺寸 ${m[2]}px 不在档位 {12,14,16,18,20,24,32}`);
        }
      }
    } else if (svgOpen && /^(>|\/>)$/.test(stripped)) {
      svgOpen = false;
    } else if (svgOpen) {
      const m = stripped.match(/^(width|height)="(\d+)"/);
      if (m && !ICON_SIZE_ALLOWED.has(Number(m[2]))) {
        violations.push(`${where}  图标尺寸 ${m[2]}px 不在档位 {12,14,16,18,20,24,32}`);
      }
    }

    // emoji / 符号当图标（去注释行后判断）
    if (stripped.startsWith('//') || stripped.startsWith('*') || stripped.startsWith('<!--')) continue;
    //
    // 判据分两步，缺一步都会漏：
    // ① 元素带 icon 语义 class（icon / caret / grip …）——限定"这处是图标位"；
    // ② 它的**内联内容**里出现 emoji 或符号字符。
    //
    // 内容长度上限原来写的是 1-3 个字符，本意是"别把整段文案算进来"。但真实
    // 写法是 `{{ open ? '▾' : '▸' }}`——一个 Vue 表达式，二十多个字符，于是
    // 规范里那条「禁用符号字符充当控件图标」从来抓不到任何东西（文档自己记过
    // 这件事：5 处残留存在时 lint 仍 exit 0）。改成"取到闭合标签之前、且不跨
    // 标签"，Vue 表达式自然被包含进来。
    const iconTag = raw.match(
      /<[^>]*class="[^"]*(icon|ico|mark|caret|grip|badge|dot)[^"]*"[^>]*>([^<]*)/,
    );
    if (iconTag && EMOJI_ICON_RE.test(iconTag[2])) {
      violations.push(
        `${where}  emoji/符号充当控件图标（改用 PanelIcon）：${iconTag[2].trim()}`,
      );
    }
  }
}

console.log(`扫描 ${files.length} 个文件`);
if (violations.length > 0) {
  console.error('\n发现 ' + violations.length + ' 处样式令牌违例：');
  for (const v of violations) console.error('  ✗ ' + v);
  process.exit(1);
}
console.log('样式令牌检查通过 ✓');
