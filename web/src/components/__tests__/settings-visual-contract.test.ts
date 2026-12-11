//! 设置页的视觉契约：字号台阶 + 图标钮/分类项的可操作性。
//!
//! 为什么要拿源码当契约：这三件事都**不会让任何测试变红**——字号写成 11.5px
//! 渲染照样正常，把分类从 `<button>` 改回 `<div>` 也只是少了个 tab stop。
//! 而它们恰恰是最容易被"顺手微调"蚕食的东西：本轮改动前，设置页家族 9 个
//! 组件里有 10 / 10.5 / 11 / 11.5 / 12 / 12.5 / 13 / 14 / 15 / 18 共 10 档字号，
//! 其中 5 处是半像素值（`prettier` 拦不住，`lint-styles.mjs` 也不管字号），
//! 一级菜单 10 个分类全是 `div + @click`，键盘用户一个都按不到。
//!
//! 判据取自实测（headless Chromium，1440×1000）：
//!   · `< 12px` 的中文在正常缩放下已经要凑近看；
//!   · 分类项 36 / chip 23 / 列表项 28 —— 其中只有 chip 与列表项是 `<button>`。
//!
//! @vitest-environment node

import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const DIR = resolve(__dirname, '..')

/**
 * 设置页家族：`SettingsView` 自己 + 它 import 的所有同级 `.vue` 子页。
 *
 * 不硬编码文件清单——新增子页（如未来的「外观 2.0」）应当自动被守卫覆盖，
 * 否则这份契约会在第一次加子页时静默失效。
 *
 * 两种 import 写法都要认：静态 `import X from './X.vue'` 与懒加载
 * `lazy(() => import('./X.vue'), 'X')`。**只认前者曾让 9 个真实子页全部漏网**
 * （Api / Proxy / Federation / Upstreams / SelfUpdate / Security / Appearance /
 * Deployment / LogView 都是懒加载挂进来的），于是 11px、13.5px 这些早就存在的
 * 违规一直绿着——守卫"看起来在跑"，实际只扫了 shell 自己。
 */
function settingsFamily(): string[] {
  const view = readFileSync(resolve(DIR, 'SettingsView.vue'), 'utf8')
  const imported = [
    ...view.matchAll(/(?:from|import\()\s*'\.\/([A-Za-z0-9_-]+\.vue)'/g),
  ].map(m => m[1])
  return ['SettingsView.vue', ...new Set(imported)]
}

/** 取一个 SFC 的 `<style>` 正文（scoped / 普通都认） */
function styleOf(file: string): string {
  const src = readFileSync(resolve(DIR, file), 'utf8')
  const at = src.indexOf('<style')
  if (at < 0) return ''
  const open = src.indexOf('>', at)
  const close = src.indexOf('</style>', open)
  return close < 0 ? '' : src.slice(open + 1, close)
}

/**
 * 把样式正文切成 `{ selector, decls }` 序列。
 *
 * 用选择器栈而不是"只在 depth===1 时记录"：后者对 `@media { .a { … } }`
 * 会产出 `{ selector: '@media …', decls: '' }`——**里面的声明整段丢失**，
 * 等于给 @media 里的字号开了个后门（`SettingsView` 的窄屏段、`Upstreams` 的
 * 520px 段都写在 @media 里）。判据是"块的头部带不带 `@`"：
 * at-rule 的块里放规则，规则块里放声明。
 *
 * 选择器取最近一个 `{` 之前的整段（含逗号分隔的多选择器），这样 `A, B { }`
 * 里两个类名都能被判为同一个声明的归属。
 */
function rules(css: string): { selector: string; decls: string }[] {
  const out: { selector: string; decls: string }[] = []
  const stack: string[] = []
  let buf = ''
  for (const ch of css) {
    if (ch === '{') {
      stack.push(buf.trim())
      buf = ''
    } else if (ch === '}') {
      const selector = stack.pop() ?? ''
      if (!selector.startsWith('@')) out.push({ selector, decls: buf })
      buf = ''
    } else {
      buf += ch
    }
  }
  return out
}

/** 装饰性字号白名单：折叠三角（`▸` / `▾`）是符号不是文字，跟 12px 会撑宽分组头 */
const DECORATIVE = /\.caret\b/

describe('设置页字号台阶', () => {
  const family = settingsFamily()

  it('被扫描的文件集合非空（守卫自身不空转）', () => {
    expect(family.length).toBeGreaterThan(1)
    // 每个文件都得有样式段，否则下面的断言会"扫了个寂寞"
    for (const file of family) {
      expect(styleOf(file).length, `${file} 没有 <style> 段`).toBeGreaterThan(100)
    }
  })

  it('每一个懒加载子页都在扫描范围内', () => {
    // 这条守卫的守卫：`settingsFamily()` 的匹配式一旦退回"只认静态 import"，
    // 下面几条字号断言会静默地只扫 SettingsView 一个文件，全绿但毫无意义
    // （本轮修的就是这个：9 个懒加载子页漏扫，11px / 13.5px 长期存活）。
    const view = readFileSync(resolve(DIR, 'SettingsView.vue'), 'utf8')
    const lazy = [...view.matchAll(/import\('\.\/([A-Za-z0-9_-]+\.vue)'\)/g)].map(m => m[1])
    expect(lazy.length, 'SettingsView 里应当有懒加载子页').toBeGreaterThan(0)
    const missing = [...new Set(lazy)].filter(f => !family.includes(f))
    expect(missing, `懒加载子页漏扫：\n${missing.join('\n')}`).toEqual([])
  })

  it('不出现小于 12px 正文字号（装饰符号除外）', () => {
    const bad: string[] = []
    for (const file of family) {
      for (const rule of rules(styleOf(file))) {
        const m = rule.decls.match(/font-size:\s*([\d.]+)px/)
        if (!m) continue
        const px = Number(m[1])
        if (px >= 12) continue
        if (DECORATIVE.test(rule.selector)) continue
        bad.push(`${file}  ${rule.selector}  ${px}px`)
      }
    }
    expect(bad, `小于 12px 的字号：\n${bad.join('\n')}`).toEqual([])
  })

  it('不出现半像素字号（11.5 / 12.5 这类随手微调）', () => {
    const bad: string[] = []
    for (const file of family) {
      for (const rule of rules(styleOf(file))) {
        const m = rule.decls.match(/font-size:\s*(\d+\.\d+)px/)
        if (m) bad.push(`${file}  ${rule.selector}  ${m[1]}px`)
      }
    }
    expect(bad, `半像素字号：\n${bad.join('\n')}`).toEqual([])
  })

  it('不出现 em / rem / % 字号（相对单位会绕过上面两条 px 断言）', () => {
    // 后门实例：`PanelSecuritySettings` 的 `code { font-size: 0.95em }` 落在
    // 12px 的 `.sec-hint` 里实际渲染 11.4px —— 前两条断言只看 `\d+px`，全绿。
    const bad: string[] = []
    for (const file of family) {
      for (const rule of rules(styleOf(file))) {
        const m = rule.decls.match(/font-size:\s*([\d.]+)(em|rem|%)/)
        if (m) bad.push(`${file}  ${rule.selector}  ${m[1]}${m[2]}`)
      }
    }
    expect(bad, `非 px 字号：\n${bad.join('\n')}`).toEqual([])
  })
})

describe('设置页一级菜单的可操作性', () => {
  const template = readFileSync(resolve(DIR, 'SettingsView.vue'), 'utf8')

  it('分类项是 <button>，不是 div + @click', () => {
    // 判据：`.caps-nav-item` 出现在一个 <button 开标签里
    const buttonWithClass = /<button[^>]*?class="caps-nav-item"/s.test(template)
    expect(buttonWithClass, '一级菜单项必须是 <button>（键盘可达）').toBe(true)
    const divWithClass = /<div[^>]*?class="caps-nav-item"/s.test(template)
    expect(divWithClass, '一级菜单项不能回退成 div').toBe(false)
  })

  it('分类项声明了 aria-current 与 type="button"', () => {
    expect(template).toMatch(/class="caps-nav-item"[\s\S]{0,400}?aria-current=/)
    // 表单里的 <button> 默认 type=submit，设置页在 <form> 外但保持显式更安全
    expect(template).toMatch(/type="button"[\s\S]{0,200}?class="caps-nav-item"/)
  })

  it('分类项 / chip / 列表项都有显式最小高度（点击目标）', () => {
    const style = styleOf('SettingsView.vue')
    const minHeights: Record<string, number> = {}
    for (const rule of rules(style)) {
      for (const cls of ['.caps-nav-item', '.caps-chip', '.caps-list-item']) {
        if (!rule.selector.split(',').some(s => s.trim() === cls)) continue
        const m = rule.decls.match(/min-height:\s*(\d+)px/)
        if (m) minHeights[cls] = Number(m[1])
      }
    }
    for (const cls of ['.caps-nav-item', '.caps-chip', '.caps-list-item']) {
      expect(minHeights[cls], `${cls} 缺少 min-height`).toBeGreaterThanOrEqual(28)
    }
  })
})

/**
 * 设置页家族的结构契约（2026-12 排版审计配套）。
 *
 * 这四条都**不会**让渲染变红，只会让页面悄悄变难看，所以只能靠源码断言：
 * 它们各自对应一次真实回归（详见 `docs/settings-layout-audit.md`）。
 */
describe('设置页的组件用法契约', () => {
  const family = settingsFamily()

  /** 取某个标签开标签的结尾下标（跳过引号里的 `>`）。 */
  function openTagEnd(src: string, start: number, tag: string): number {
    let i = start + tag.length
    let quote: string | null = null
    while (i < src.length) {
      const ch = src[i]
      if (quote) {
        if (ch === quote) quote = null
      } else if (ch === '"' || ch === "'") {
        quote = ch
      } else if (ch === '>') {
        return i
      }
      i += 1
    }
    return -1
  }

  function openTags(file: string, tag: string): { text: string; line: number }[] {
    const src = readFileSync(resolve(DIR, file), 'utf8')
    const out: { text: string; line: number }[] = []
    const re = new RegExp(`<${tag}\\b`, 'g')
    let m: RegExpExecArray | null
    while ((m = re.exec(src))) {
      const end = openTagEnd(src, m.index, `<${tag}`)
      if (end < 0) break
      out.push({ text: src.slice(m.index, end), line: src.slice(0, m.index).split('\n').length })
    }
    return out
  }

  it('NeumorphismCard 一律带 no-padding', () => {
    // 库给 `.nm-card__body` 固定 24px 内边距。若把 padding 写在卡片**根**上，
    // 两者叠加 → 实际 36–42px（窄屏直接吃掉卡片四分之一宽度）；而且根上的
    // `gap` 只对唯一子节点生效，等于失效（安全页那张「访问令牌」卡因此整块零间距）。
    const bad: string[] = []
    for (const file of family) {
      for (const tag of openTags(file, 'NeumorphismCard')) {
        if (!/\bno-padding\b/.test(tag.text)) {
          bad.push(`${file}:${tag.line}  ${tag.text.replace(/\s+/g, ' ').slice(0, 80)}`)
        }
      }
    }
    expect(bad, `卡片缺 no-padding（body 24px 会叠加）：\n${bad.join('\n')}`).toEqual([])
  })

  it('圆角只用 --panel-radius-* 令牌，不写字面 px', () => {
    // 收敛前这里出现过 12 个档位（2/4/5/6/7/8/9/10/12/14/999/50%），
    // 同类元素互不一致（`.caps-count` 9px vs `.caps-mark` 5px，都是小徽标）。
    const bad: string[] = []
    for (const file of family) {
      for (const rule of rules(styleOf(file))) {
        const m = rule.decls.match(/border-radius:\s*\d+(?:\.\d+)?px/)
        if (m) bad.push(`${file}  ${rule.selector}  ${m[0]}`)
      }
    }
    expect(bad, `圆角写了字面 px：\n${bad.join('\n')}`).toEqual([])
  })

  it('NeumorphismTag 用 variant，不用 type', () => {
    // 组件的 prop 名单是 closable / variant / size / disabled / rounded / closeLabel
    // —— 传 `:type` 会落成一个无效 HTML 属性，状态色**完全丢失**：
    // 代理页的「运行中 / 已停止 / 失败」曾经三态同色。
    const bad: string[] = []
    for (const file of family) {
      for (const tag of openTags(file, 'NeumorphismTag')) {
        if (/:type=/.test(tag.text)) {
          bad.push(`${file}:${tag.line}  ${tag.text.replace(/\s+/g, ' ').slice(0, 80)}`)
        }
      }
    }
    expect(bad, `Tag 用了 :type（应为 :variant）：\n${bad.join('\n')}`).toEqual([])
  })

  it('NeumorphismButton 一律显式传 :size', () => {
    // 不传时落默认 44px —— 与家族里主流的 32px 混在一页里，同一表单出现两档按钮高度。
    // 触屏不受影响：ui-frame 在 `pointer: coarse` 下把 `.nm-button--sized` 抬到 44×44。
    const bad: string[] = []
    for (const file of family) {
      for (const tag of openTags(file, 'NeumorphismButton')) {
        if (!/:size=/.test(tag.text)) {
          bad.push(`${file}:${tag.line}  ${tag.text.replace(/\s+/g, ' ').slice(0, 80)}`)
        }
      }
    }
    expect(bad, `按钮没传 :size（会落默认 44px）：\n${bad.join('\n')}`).toEqual([])
  })
})
