//! 移动端布局 v2 契约守护（2026-10 重设计）。
//!
//! 背景：v1 的移动端是「把桌面收窄」——顶栏硬塞「聊天 / 设置」两个视图按钮
//! （375px 上品牌被压成省略号），**Shell 视图没有顶栏入口**（只能走「卡片抽屉
//! → Shell 卡 → 详情」三级路径），入口行横滚但无任何「右边还有」的提示。
//!
//! v2 重新设计（详见 Core 文档 `document/panel/panel-mobile-layout.md`）：
//!
//! 1. 视图切换收进 `☰` 打开的底部 Sheet（三项：聊天 / 设置 / Shell），顶栏改为
//!    「`☰` + 当前视图标题 + 卡片 + 主题」——品牌让位给「当前在哪」。
//! 2. 入口行补「还有更多」提示（`›`，sticky 贴右缘，滚到底消失）。
//! 3. 卡片抽屉与视图菜单**互斥**（共用 `mobileSheet` 单值），不再叠层。
//! 4. Shell 视图在无目标会话时自动落到第一个；一个都没有则显式空态（原为空白）。
//!
//! 本测试锁定这四条契约。样式与模板的条件渲染在 jsdom 下不可靠（`isMobile`
//! 来自 `matchMedia`），沿用 `mobile-shell-layout.test.ts` 的源码断言风格。

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const src = (...parts: string[]) => readFileSync(join(here, '..', ...parts), 'utf-8');

const appVue = src('App.vue');
const chatVue = src('components', 'ChatView.vue');
const css = src('styles.css');
const sheets = src('mobile-sheets.ts');
const viewSheet = src('components', 'MobileViewSheet.vue');

describe('移动端布局 v2：顶栏与视图菜单', () => {
  it('顶栏在移动端渲染 ☰ 入口，且仅移动端渲染', () => {
    expect(appVue, 'App.vue 应有 mobile-view-btn 按钮').toContain('class="mobile-view-btn"');
    // ☰ 必须带 v-if="isMobile"（桌面顶栏已有常驻视图按钮，重复入口会误导）
    const idx = appVue.indexOf('class="mobile-view-btn"');
    const before = appVue.slice(Math.max(0, idx - 300), idx);
    expect(before, '☰ 按钮必须限定在移动端').toMatch(/v-if="isMobile"/);
  });

  it('顶栏标题随视图变化（聊天 = Agent 名）', () => {
    expect(appVue).toContain('mobileTitle');
    expect(appVue, '标题应区分设置/Shell 与聊天').toMatch(/view\.value === 'settings'\) return '设置'/);
    expect(appVue).toMatch(/view\.value === 'shell'\) return 'Shell'/);
    expect(appVue, '聊天视图取当前 Agent 名').toMatch(/currentTeam\(state\)\?\.name/);
  });

  it('桌面视图按钮在移动端隐藏（v-if="!isMobile"）', () => {
    const idx = appVue.indexOf('桌面：视图按钮直接可见');
    expect(idx, '桌面视图按钮段应有说明注释').toBeGreaterThan(0);
    const seg = appVue.slice(idx, idx + 900);
    expect(seg, '桌面视图按钮必须包在 v-if="!isMobile" 内').toContain('v-if="!isMobile"');
  });

  it('视图菜单含三个视图（含 Shell），且顺序固定', () => {
    for (const id of ["id: 'chat'", "id: 'settings'", "id: 'shell'"]) {
      expect(viewSheet, `视图菜单缺 ${id}`).toContain(id);
    }
    // 顺序：chat 必须在 settings 之前，settings 在 shell 之前
    expect(viewSheet.indexOf("id: 'chat'")).toBeLessThan(viewSheet.indexOf("id: 'settings'"));
    expect(viewSheet.indexOf("id: 'settings'")).toBeLessThan(viewSheet.indexOf("id: 'shell'"));
  });

  it('视图菜单只在移动端挂载', () => {
    expect(appVue).toContain('<MobileViewSheet v-if="isMobile"');
  });

  it('Sheet 项触控高度 ≥ 44px', () => {
    const m = viewSheet.match(/\.view-sheet__item\s*\{([\s\S]*?)\}/);
    expect(m, '缺 .view-sheet__item 规则').toBeTruthy();
    const h = /min-height:\s*(\d+)px/.exec(m![1]);
    expect(h, '缺 min-height').toBeTruthy();
    expect(Number(h![1])).toBeGreaterThanOrEqual(44);
  });
});

describe('移动端布局 v2：Sheet 互斥', () => {
  it('卡片抽屉与视图菜单共用同一个 sheet 单值（互斥，不叠层）', () => {
    expect(sheets, 'mobile-sheets.ts 应导出 mobileSheet').toMatch(/export const mobileSheet = ref<MobileSheet>/);
    expect(sheets, '卡片抽屉是 mobileSheet 的视图').toMatch(/mobileSheet\.value === 'cards'/);
    expect(sheets, '视图菜单是 mobileSheet 的视图').toMatch(/mobileSheet\.value === 'view'/);
  });

  it('mobile-cards.ts 只是兼容转发（不再是独立 ref）', () => {
    const legacy = src('mobile-cards.ts');
    expect(legacy, 'mobile-cards 应 re-export mobile-sheets').toContain("from './mobile-sheets'");
    expect(legacy, 'mobile-cards 不应再持有自己的 ref').not.toMatch(/export const mobileCardsDrawerOpen = ref/);
  });
});

describe('移动端布局 v2：入口行横滚提示', () => {
  it('入口行滚动容器挂了 ref 与 scroll 监听', () => {
    // 多行写法（2026-10 加预热监听后属性增多）：ref / class / scroll 必须同在
    // 同一个 `.entry-row` 容器上——它是横向滚动与「还有更多」提示的宿主。
    const tag = chatVue.match(/<div[^>]*ref="entryRowRef"[^>]*>/);
    expect(tag, '应存在 ref="entryRowRef" 的元素').toBeTruthy();
    expect(tag![0]).toContain('class="entry-row"');
    expect(tag![0]).toContain('@scroll.passive="syncEntryScroll"');
  });

  it('入口行按「用户意图」预热覆盖面板 chunk（hover / focus / touch）', () => {
    // 覆盖面板是 v-if，chunk 若不预热会有数百毫秒到数秒的空玻璃壳
    // （实测 3G 871ms / 弱网 2104ms，与"卡死"无法区分）。
    const tag = chatVue.match(/<div[^>]*ref="entryRowRef"[^>]*>/);
    expect(tag![0]).toContain('@pointerover="warmFromEvent"');
    expect(tag![0]).toContain('@focusin="warmFromEvent"');
    expect(chatVue).toContain('preloadLazy');
    // 每个**壳内置**覆盖面板按钮都带 data-overlay，预热才能识别目标。
    // 扩展提供的面板（清单 / 任务 / 工作区…）走 `PanelExtensionEntries`，
    // 预热由扩展的 `prefetch` 钩子负责，壳不列它们。
    for (const id of ['config', 'context', 'sessions', 'instance']) {
      expect(chatVue, `${id} 按钮缺 data-overlay`).toContain(`data-overlay="${id}"`);
    }
  });

  it('提示只在「可滚且未到底」时渲染', () => {
    const m = chatVue.match(/v-if="([^"]*)"\s*\n\s*class="entry-row__more"/);
    // 允许 v-if 在 class 之��或之后
    const alt = chatVue.match(/v-if="(entryScrollable && !entryAtEnd)"/);
    expect(alt || m, '提示必须有 entryScrollable && !entryAtEnd 守卫').toBeTruthy();
  });

  it('可滚性在能力开关变化时重算（按钮 v-if 会增减）', () => {
    // 壳体按钮随能力开关增减；扩展按钮由注册表驱动（`PanelExtensionEntries`
    // 自己 watch `actions`），所以这里只盯壳自己的那两个。
    const idx = chatVue.indexOf('watch(\n  [sessionSwitcherAvailable, instanceAvailable]');
    expect(idx, '缺能力开关变化的 watch').toBeGreaterThan(0);
  });

  it('提示不拦截指针事件（否则挡住最后一个按钮）', () => {
    const m = chatVue.match(/\.entry-row__more\s*\{([\s\S]*?)\}/);
    expect(m, '缺 .entry-row__more 规则').toBeTruthy();
    expect(m![1]).toMatch(/pointer-events:\s*none/);
  });

  it('样式只写在移动段内（桌面零回归）', () => {
    const mobileStart = css.indexOf('@media (max-width: 767.98px)');
    expect(mobileStart).toBeGreaterThanOrEqual(0);
    // .entry-row__more 定���在 ChatView 的 scoped 移动段里，不在全局 css
    const chatMobileStart = chatVue.indexOf('@media (max-width: 767.98px)');
    expect(chatMobileVueHas(chatMobileStart)).toBe(true);

    function chatMobileVueHas(start: number): boolean {
      if (start < 0) return false;
      const seg = chatVue.slice(start);
      return seg.includes('.entry-row__more');
    }
  });
});

describe('移动端布局 v2：Shell 视图可达', () => {
  it('进入 Shell 视图时无目标会话则自动落到第一个', () => {
    expect(appVue, '缺 shellFallbackId 兜底').toContain('shellFallbackId');
    expect(appVue, '渲染用 shellViewId（详情优先，其次兜底）').toMatch(/shellDetailId\.value \?\? \(view\.value === 'shell'/);
  });

  it('无任何 shell 会话时渲染显式空态（不是空白）', () => {
    expect(appVue).toContain('class="shell-empty"');
    expect(appVue, '空态应给回聊天的出口').toMatch(/回到聊天/);
    expect(css, '缺 .shell-empty 样式').toContain('.shell-empty {');
  });
});

describe('移动端 2026-12：横屏手机 / 设置页分类条 / 详情返回键 / 离线外壳', () => {
  const settingsVue = src('components', 'SettingsView.vue');
  const useMobile = src('use-mobile.ts');
  const pwa = src('pwa.ts');
  const mainTs = src('main.ts');
  const sw = readFileSync(join(here, '..', '..', 'public', 'sw.js'), 'utf-8');
  const LANDSCAPE = '(pointer: coarse) and (max-height: 520px)';

  it('横屏手机（粗指针 + 矮视口）按移动端渲染：JS 与 CSS 判据同源', () => {
    expect(useMobile).toContain(LANDSCAPE);
    expect(useMobile).toContain("export function useIsMobile");
    for (const [name, text] of [
      ['App.vue', appVue],
      ['ChatView.vue', chatVue],
      ['SettingsView.vue', settingsVue],
    ] as const) {
      expect(text, `${name} 应改用 useIsMobile（而不是只按宽度判定的 useTouchDevice）`).toContain(
        'useIsMobile',
      );
    }
    expect(css, 'styles.css 窄屏主段应包含横屏条件').toContain(
      `@media (max-width: 767.98px), ${LANDSCAPE} {`,
    );
    expect(chatVue, 'ChatView 窄屏段应包含横屏条件').toContain(
      `@media (max-width: 767.98px), ${LANDSCAPE} {`,
    );
  });

  it('设置页分类 tab 不再继承桌面竖排的 width:100%', () => {
    // 窄屏段的 .caps-nav-item 必须写 width:auto（否则每个分类占满整条，10 个分类横滑十屏）
    const idx = settingsVue.indexOf('@media (max-width: 767.98px), (pointer: coarse) and (max-height: 520px) {');
    expect(idx).toBeGreaterThan(0);
    const seg = settingsVue.slice(idx);
    const navItem = seg.match(/\.caps-nav-item\s*\{([\s\S]*?)\}/);
    expect(navItem, '缺窄屏 .caps-nav-item 规则').toBeTruthy();
    expect(navItem![1]).toMatch(/width:\s*auto/);
  });

  it('Core 连接页分隔线清掉 width:100% + margin 的 32px 溢出', () => {
    expect(settingsVue).toMatch(/\.caps-detail-pane \.cores-merged__sep\s*\{[\s\S]*?width:\s*auto/);
  });

  it('设置页移动端详情态接入返回键层栈（系统返回退详情、不退出应用）', () => {
    expect(settingsVue).toContain("from '../back-layer'");
    expect(settingsVue).toContain("'settings-detail'");
    expect(settingsVue).toContain('pushBackLayer(SETTINGS_DETAIL_BACK_LAYER');
    expect(settingsVue).toContain('popBackLayer(SETTINGS_DETAIL_BACK_LAYER');
  });

  it('PWA 离线外壳：生产构建注册 service worker，且有对应 sw.js', () => {
    expect(mainTs).toContain('installServiceWorker');
    expect(pwa).toContain("withBase('/sw.js')");
    expect(pwa).toContain("updateViaCache: 'none'");
    expect(sw).toContain("request.mode === 'navigate'");
    expect(sw, '固定名共享入口不能被缓存（会拿到旧壳）').toContain('HASHED_ASSET');
  });
});
