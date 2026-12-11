//! 图标门禁：壳里不许再亲手画 `<path>`。
//!
//! ## 为什么需要它
//!
//! 规范早就在了（`document/panel/icons.md` 自称"唯一实现规范"），几何也确实
//! 收归了 ui-frame 注册表——`PanelIcon.vue` 只剩 82 行、0 条 path。但**门禁
//! 只存在于 ui-frame 自己那一侧**（`ui-frame:scripts/check-icons.mjs` 扫的是
//! 它自己的 `src/`），Panel 这边只有样式令牌的 lint，一条都不管图标。
//!
//! 结果是可预测的：任何一个新组件想加图标，最省事的写法就是在模板里贴一段
//! `<svg><path d="…"/></svg>`——构建通过、测试通过、评审也未必看得出来。于是
//! 数字只涨不跌，而文档里那句"仍有 4 个组件共 33 处内联 path"就必然在某次
//! 改动后过期（实测此刻是 5 个文件 37 处，其中一个是文档里根本没提到的）。
//!
//! 一条规范如果没有任何东西会因为它被违反而失败，它就只是注释。
//!
//! ## 判据
//!
//! 扫 `src/**/*.{vue,ts,tsx}`，命中 `<path` / `<polyline` / `<line` /
//! `<circle` / `<rect` / `<ellipse` / `<polygon` 即算违例——它们只能在
//! `PanelIcon`（也就是 ui-frame `NeumorphismIcon`）背后出现。
//!
//! 白名单只有一处，且必须写清理由（见 `ALLOWED`）。加白名单比加图标贵——
//! 这是刻意的：**往注册表加一个语义只要 1 行，往白名单加一个文件要解释一段**。
//!
//! 用法：`node scripts/lint-icons.mjs`（退出码 1 = 有违例）

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const root = resolve(new URL('..', import.meta.url).pathname);
const srcDir = resolve(root, 'src');

/**
 * 豁免文件 → 理由（理由必填：空字符串视为未填，脚本会单独报一条）。
 *
 * 判据只有一条：**这个图标需要"给单个子元素挂 class 做动画"**。注册表的
 * `IconDefinition` 只描述整条 path 的 `d`，没有具名子元素这一层，所以这类
 * 图标没法用 `NeumorphismIcon` 表达。仅仅是"图形不一样"不构成豁免——那就该
 * 往注册表加一个语义。
 */
const ALLOWED = new Map([
  [
    'components/ToolIcon.vue',
    '12 种工具图标各自靠子元素 class 做 loading 动画（ti-bash__cursor / ti-calc__dot--N …），注册表没有具名子元素这一层；换过去动画会全静默失效',
  ],
]);

/** 只在 SVG 内出现的图元标签。 */
const SHAPE_TAGS = ['path', 'polyline', 'polygon', 'line', 'circle', 'rect', 'ellipse'];
const SHAPE_RE = new RegExp(`<(${SHAPE_TAGS.join('|')})(?=[\\s/>])`, 'g');

/** 递归收集源文件（跳过测试与 locales）。 */
function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === 'locales' || name === 'node_modules') continue;
      walk(full, out);
      continue;
    }
    if (!/\.(vue|ts|tsx)$/.test(name)) continue;
    // 测试里写内联几何是合理的（夹具 / 断言），不约束。
    if (/\.(test|spec)\.(ts|tsx)$/.test(name)) continue;
    out.push(full);
  }
  return out;
}

const findings = [];
let scanned = 0;

for (const file of walk(srcDir)) {
  const rel = relative(srcDir, file).replaceAll('\\', '/');
  scanned += 1;
  if (ALLOWED.has(rel)) continue;

  const text = readFileSync(file, 'utf8');
  // 去掉注释再判：说明文字里提到 `<path>` 不该算违例。
  const stripped = text
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/!.*$/gm, '')
    .replace(/^\s*\/\/.*$/gm, '');

  const hits = [...stripped.matchAll(SHAPE_RE)];
  if (hits.length === 0) continue;
  findings.push(
    `${rel}  内联 <${hits[0][1]}> ×${hits.length}（改用 <PanelIcon name="…" />，几何加进 ui-frame 注册表）`,
  );
}

// 白名单也要能失败：理由空着、或者文件已不存在（豁免过期）都属于缺陷。
for (const [rel, reason] of ALLOWED) {
  if (!reason || !reason.trim()) {
    findings.push(`${rel}  豁免没有写理由——白名单不是"免死金牌"，得说清为什么不能收归`);
    continue;
  }
  try {
    statSync(join(srcDir, rel));
  } catch {
    findings.push(`${rel}  列在白名单里但文件已不存在——过期豁免要删掉`);
  }
}

if (findings.length > 0) {
  console.error('✗ lint:icons — 壳里出现内联 SVG 图元：\n');
  for (const line of findings) console.error(`  ${line}`);
  console.error(
    `\n规范：document/panel/icons.md（图标几何的唯一事实源是 ui-frame 注册表）。` +
      `\n缺语义就往注册表加一条（1 行）；确实不能收归的，在 scripts/lint-icons.mjs 的 ALLOWED 里写清理由。\n`,
  );
  process.exit(1);
}

console.log(
  `✓ lint:icons — 扫描 ${scanned} 个文件，无内联 SVG 图元；豁免 ${ALLOWED.size} 处（均有理由）`,
);
