//! 侧栏卡片底色契约（2026-11，用户报告「方形光晕」后的回归守护）。
//!
//! ## 为什么需要这条测试
//!
//! 暗色主题里 `--nm-surface-color` 与页面底色是同一个 `#1c1c1c`（亮度 28）。
//! 卡片与背景没有明度差时，凸起的边界只能靠 `box-shadow` 里那道白色高光「画」出来。
//! 而 `box-shadow` 是「剪影偏移 + 模糊」——白色剪影沿**矩形外框**扩散，
//! 圆角外侧那几块三角区也被照亮（实测峰值 43，比卡片本体亮 15），
//! 边界是两条直线的硬相交，用户看到的就是那圈方角亮框。
//!
//! 修法是**抬高卡片底色**（由明度承担边界，高光退回做质感）。这条测试把
//! 「卡片底色必须与背板不同」钉住 —— 它是那次修复能被无声回退的唯一入口：
//! 谁把 `background-color` 删掉或改回 `--nm-surface-color`，测试立刻叫。
//!
//! ## 为什么是 60% mix 而不是 `--nm-surface-raised`
//!
//! 卡内列表项用的是 `--nm-surface-raised`（暗色 42）。卡片若与之同色，
//! 列表项就"陷"进卡片、读不出分层。60% 混合得到 36，与 42 相差 6 级 ——
//! 既让卡片脱离背景（28），又保住卡内层次。这两个数都是渲染器实测的取舍，
//! 不是随手填的（见 ui-frame `document/develop/neumorph-geometry.md`）。

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, '..', 'components', 'RailStack.vue'), 'utf-8');
const style = src.match(/<style[^>]*>([\s\S]*?)<\/style>/)?.[1] ?? '';

/**
 * 取出某条选择器**独立成行**的声明块。
 *
 * 必须锚定行首：`.rail-slot--arriving .rail-stack__card { opacity: 0 }` 这类
 * 复合选择器也以 `.rail-stack__card` 结尾，不锚行首会先匹配到它。
 */
function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return style.match(new RegExp(`^${escaped}\\s*\\{([^}]*)\\}`, 'm'))?.[1] ?? '';
}

describe('RailStack 卡片底色契约', () => {
  const cardRule = rule('.rail-stack__card');

  it('卡片声明了自己的底色（不能沿用库的 surface 同色背景）', () => {
    expect(cardRule, '缺少 .rail-stack__card 规则').toBeTruthy();
    expect(cardRule, '卡片必须显式声明 background-color').toMatch(/background-color\s*:/);
  });

  it('底色由 surface 与 raised 混合而来，既脱离背景又低于卡内项', () => {
    // 单一来源：两个色令牌必须都在，且比例在 (0, 100) 之间
    expect(cardRule).toMatch(/var\(--nm-surface-raised\)/);
    expect(cardRule).toMatch(/var\(--nm-surface-color\)/);
    const ratio = Number(cardRule.match(/--nm-surface-raised\)\s*(\d+)%/)?.[1]);
    expect(Number.isFinite(ratio), '必须写明 raised 的混合比例').toBe(true);
    // 比例区间是实测取舍：太小（<40%）脱离背景不足；太大（>80%）与卡内列表项同色
    expect(ratio, 'raised 占比过低：卡片与背景仍无明度差').toBeGreaterThanOrEqual(40);
    expect(ratio, 'raised 占比过高：卡内列表项会陷进卡片').toBeLessThanOrEqual(80);
  });

  it('不手写 box-shadow / 不改圆角（材质归库，形状不动）', () => {
    expect(cardRule, '卡片不得手写阴影（材质归库的 elevation）').not.toMatch(/box-shadow/);
    expect(cardRule, '圆角由 RailStack 声明为 20px，不应在此处被改成变量').toMatch(
      /border-radius:\s*20px/
    );
  });
});
