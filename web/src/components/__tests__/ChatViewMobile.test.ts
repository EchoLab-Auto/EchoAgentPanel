//! ChatView 竖屏移动端契约（2026-10）。
//!
//! 锁定移动端（< 768px，与库 useTouchDevice.isMobile 同源）的关键行为：
//! - 双侧边栏 chat-rail 不渲染（卡片改经顶栏「卡片」抽屉访问）；
//! - 消息区留白归零（无 rail 时不预留 324px）；
//! - 移动端样式段存在（输入区安全区 / 入口行横滚）——防止桌面默认值回归。

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mount } from '@vue/test-utils';
import { defineComponent, h, nextTick } from 'vue';
import ChatView from '../ChatView.vue';
import { state } from '../../store';

// ── 库组件 stub（不渲染真实 ui-frame/chat；2026-10-13 起无 ChatTray） ──
const MessageItemStub = defineComponent({
  name: 'MessageItem',
  setup: () => () => h('div'),
});
const ChatComposerStub = defineComponent({
  name: 'ChatComposer',
  props: {
    // 声明以读取父组件传入的占位文本（测试断言用）
    placeholder: { type: String, default: '' },
  },
  setup: () => () => h('div', { class: 'stub-composer' }),
});
const DrawerStub = defineComponent({
  name: 'NeumorphismDrawer',
  props: ['modelValue'],
  setup(props, { slots }) {
    return () => (props.modelValue ? h('div', { class: 'stub-drawer' }, slots.default?.()) : null);
  },
});

function setViewportWidth(width: number) {
  Object.defineProperty(window, 'innerWidth', {
    value: width,
    configurable: true,
    writable: true,
  });
}

function mountChatView() {
  return mount(ChatView, {
    props: { sessionId: 'local:tui::local_user' },
    global: {
      stubs: {
        MessageItem: MessageItemStub,
        ChatComposer: ChatComposerStub,
        NeumorphismDrawer: DrawerStub,
      },
    },
  });
}

describe('ChatView 竖屏移动端', () => {
  const originalWidth = window.innerWidth;

  beforeEach(() => {
    // 连接状态卡（rail）门控依赖 instance 状态；清空即可（status 卡常驻）。
    state.teams = [{ id: 'alix', name: 'Alix', enabled: true, sessions: 0 } as never];
    state.instances = [];
  });

  afterEach(() => {
    setViewportWidth(originalWidth);
  });

  it('桌面（>=768px）：rail 列渲染（有常驻卡片）', async () => {
    setViewportWidth(1280);
    const wrapper = mountChatView();
    // useTouchDevice 在 mounted 中读取 innerWidth 并更新响应式值，
    // 需等一次 nextTick 让依赖 isMobile 的 computed 重算。
    await nextTick();
    expect(wrapper.find('.chat-rail').exists()).toBe(true);
  });

  it('移动端（<768px）：rail 列不渲染、抽屉按需渲染', async () => {
    setViewportWidth(400);
    const wrapper = mountChatView();
    await nextTick();
    expect(wrapper.find('.chat-rail').exists()).toBe(false);
    // 抽屉（stub）仅在打开时渲染；关闭状态不存在
    expect(wrapper.find('.stub-drawer').exists()).toBe(false);
    // 打开模块级开关后抽屉出现（顶栏按钮的实际行为路径）
    const { mobileCardsDrawerOpen } = await import('../../mobile-cards');
    mobileCardsDrawerOpen.value = true;
    await wrapper.vm.$nextTick();
    expect(wrapper.find('.stub-drawer').exists()).toBe(true);
    mobileCardsDrawerOpen.value = false;
  });

  it('移动端样式段：输入区安全区/键盘偏移 + 入口行横向滚动契约', () => {
    // scoped 样式在 jsdom 中不生效，读源码锁定契约（与 ChatView.test.ts 同法）。
    const raw = require('fs').readFileSync(
      require('path').resolve(__dirname, '../ChatView.vue'),
      'utf-8',
    );
    const styleBlock = raw.match(/<style[^>]*>([\s\S]*?)<\/style>/)?.[1] ?? '';
    // 移动段存在且断点与库一致（767.98px = innerWidth < 768 的边界写法）
    expect(styleBlock).toMatch(/@media \(max-width: 767\.98px\)/);
    // 入口行：横向滚动 + 双边界（右界不可缺——否则右侧按钮超出屏外不可达）。
    // 注意 .entry-row 在样式里有多个块（令牌段 / 定位段），合并断言。
    const entryRules = [...styleBlock.matchAll(/\.entry-row \{([\s\S]*?)\}/g)]
      .map((m) => m[1])
      .join('\n');
    expect(entryRules).toMatch(/overflow-x:\s*auto/);
    // 右界与输入区同一条竖线（2026-11 观感：入口行原本钉 8px，而输入区是
    // `--composer-inset`（3% 屏宽 = 11~14px），两个并列浮动件差 3~6px 读作
    // "没对齐"）。两边都取 max(--composer-inset, safe-area)。
    expect(entryRules).toMatch(
      /right:\s*max\(var\(--composer-inset,\s*12px\),\s*env\(safe-area-inset-right/,
    );
    expect(entryRules).toMatch(
      /left:\s*max\(var\(--composer-inset,\s*12px\),\s*env\(safe-area-inset-left/,
    );
    expect(entryRules).toMatch(/v-bind\(keyboardInsetPx\)/);
    // 输入区贴底后不再叠加 safe-area（safe-area 已不参与纵向布局）
    expect(entryRules, '入口行纵向只跟 entryBottom + 键盘').toMatch(
      /bottom: calc\(v-bind\(entryBottom\) \+ v-bind\(keyboardInsetPx\)\)/,
    );
    // 输入区：安全区 + 键盘偏移 + 16px 防 iOS 聚焦缩放
    // （.chat-composer-float 同样有桌面/移动多个块，合并断言）
    const composerRules = [...styleBlock.matchAll(/\.chat-composer-float \{([\s\S]*?)\}/g)]
      .map((m) => m[1])
      .join('\n');
    // 等间隙：左右与底部共用同一个 --composer-inset（这是"角部间隙恒定"的前提）
    // 2026-10 四次修订（用户："上下圆角不相等" → "那你可以调整一下输入区的高度"
    // → "间距＝屏幕宽度的 3%"）：三个量闭环，且**不能互相循环**。
    //   ① 留白 d = 屏宽 3%（`calc(0.03 * 100vw)`）—— 不依赖屏角、更不依赖输入
    //      行高度（依赖后者会与 ③ 形成 CSS 变量循环，浏览器会把两边都判无效）；
    //   ② 跨度 = 屏角 − 留白，上下两角共用（上角是下角的镜像）；
    //   ③ 卡片静止高 H = 3P + 输入行 + 状态行 必须 ≥ 2×跨度，于是
    //         P = max(10px, (2×跨度 − 输入行 − 状态行) / 3)
    //      多出来的高度给 padding 而不是输入行 —— 胶囊卡片里塞 78px 高的输入条
    //      和 78px 的圆按钮不符合触控规范（基准 45.6 ≈ iOS 44）。
    expect(composerRules, '留白 = 屏宽 3%').toMatch(
      /--composer-inset:\s*calc\(\s*0\.03\s*\*\s*100vw\s*\)/,
    );
    expect(composerRules, '跨度 = 屏角 − 留白，供上下两角共用').toMatch(
      /--composer-span:\s*calc\(\s*var\(--panel-display-radius\)\s*-\s*var\(--composer-inset\)\s*\)/,
    );
    // 取**最后一处** --composer-padding：第一处是桌面基类的 12px
    const padRules = [...composerRules.matchAll(/--composer-padding:([^;]+);/g)];
    const padRule = padRules[padRules.length - 1]?.[1] ?? '';
    expect(padRule, 'padding 取 max(基准, 让两角放得下)').toMatch(/^\s*max\(/);
    expect(padRule, 'padding 由跨度反推').toMatch(
      /2\s*\*\s*var\(--composer-span\)/,
    );
    expect(padRule, 'padding 反推时扣掉输入行与状态行').toMatch(
      /--chat-control-h[\s\S]*--chat-status-h/,
    );
    // 输入行回到纯基准式（不再吃跨度，否则按钮会长到 78px）
    const controlHRules = [...composerRules.matchAll(/--chat-control-h:([^;]+);/g)];
    const controlHRule = controlHRules[controlHRules.length - 1]?.[1] ?? '';
    expect(controlHRule, '输入行只由字号派生').not.toMatch(/--composer-span/);
    expect(composerRules, '留白不得再引用 --composer-rest-h（循环）').not.toMatch(
      /--composer-rest-h/,
    );
    expect(composerRules).toMatch(/left: max\(var\(--composer-inset\)/);
    expect(composerRules).toMatch(/right: max\(var\(--composer-inset\)/);
    // 底部间隙单独一个变量（2026-10-29）：默认 = --composer-inset（等间隙），
    // 键盘抬起时 `.chat-composer-float--keyboard` 把它归零 —— 否则卡片下沿停在
    // 键盘上沿之上 3vw，中间那条露底色带就是用户报的「输入区下方一片灰色」。
    // 键盘态的 bottom 由 JS 写入绝对值 `--composer-bottom-px`（2026-11 第三版）：
    // 一次算准、与容器高度无关、可为负数。非键盘态退回「等间隙 + 键盘偏移」。
    // 内层 0px fallback 必须有：变量缺失时整条 calc 会判非法（IACVT），
    // bottom 退回 auto，绝对定位的输入区会落到容器顶部。
    expect(composerRules, '键盘态优先绝对值').toMatch(
      /bottom:\s*var\(\s*--composer-bottom-px,/,
    );
    expect(composerRules, '非键盘态退回公式（带 0px fallback）').toMatch(
      /calc\(var\(--composer-bottom-gap,\s*0px\) \+ v-bind\(keyboardInsetPx\)\)/,
    );
    expect(composerRules, '底部间隙默认等于左右留白').toMatch(
      /--composer-bottom-gap:\s*var\(--composer-inset\)/,
    );
    expect(styleBlock, '键盘态底部间隙归零').toMatch(
      /\.chat-composer-float--keyboard\s*\{[^}]*--composer-bottom-gap:\s*0px/,
    );
    // 打字面字号 = 单一事实来源变量（2026-10-29 起不再硬编码 16px，
    // 否则改字号要改两处，漏一处就出现「打字面 16 / controlH 按 14 算」的错位）
    expect(styleBlock, '打字面字号取 --chat-field-font').toMatch(
      /font-size:\s*var\(--chat-field-font\)/,
    );
    // 圆角同心（移动口径，2026-10 二次修订）：同心关系只有一条——
    //   内层圆角 = 外框圆角 − padding − border
    // 由根变量 --composer-inner-radius 派生，内外各自不再写死数值。
    // （外框半径本身是「设备圆角 − 留白」再按半高封顶，那属于视觉上限，
    //   不是同心关系；详见 ChatView.vue 内注释里的两处几何硬约束。）
    const mobileStyle = styleBlock.slice(styleBlock.indexOf('@media (max-width: 767.98px)'));
    // 外框形状：移动端不再用 border-radius（圆弧贴不住超椭圆屏角，实测波动
    // 2.3px），改由 JS 算 clip-path；四层（发光/描边/玻璃）共用同一条轮廓。
    expect(mobileStyle, '移动端轮廓改由 clip-path 提供').not.toMatch(
      /--composer-radius: clamp\(/,
    );
    // 2026-10：外壳是 ui-frame NeumorphismCard，**轮廓也交给库**——
    //   移动端走 `:clip-path`（设备屏角偏移曲线），桌面走 `:squircle`（等半径超椭圆）。
    //   面板侧不再自己写 clip-path（卡片会读 border-radius 生成超椭圆）。
    expect(raw, '输入区外壳必须是 NeumorphismCard').toMatch(
      /<NeumorphismCard[\s\S]{0,200}class="chat-composer-float__card"[\s\S]{0,200}glass="float"/,
    );
    expect(raw, '移动端：轮廓以 clip-path prop 交给库卡片').toMatch(
      /:clip-path="composerClip === 'none' \? undefined : composerClip"/,
    );
    expect(raw, '桌面/直角屏：走库的 squircle prop').toMatch(
      /:squircle="composerClip === 'none' \? 2\.5 : false"/,
    );
    expect(styleBlock, '卡片样式不再自带 clip-path（归库）').not.toMatch(
      /\.chat-composer-float \.chat-composer-float__card \{[^}]*clip-path:/,
    );
    expect(styleBlock, '卡片不得再手写毛玻璃背景').not.toMatch(
      /\.chat-composer-float__glass \{/,
    );
    // halo（投影补层）仍需要同一条轮廓，走 CSS 变量（它不是卡片）
    // 2026-10 起是**两层**（::before 环境层 + ::after 落地层），两者共用同一条
    // 轮廓；见下方"上下对称"那组断言
    expect(styleBlock, '投影补层复用同一轮廓变量').toMatch(
      /\.chat-composer-float__halo::(?:before|after) \{[^}]*clip-path: var\(--composer-clip, none\)/,
    );
    // 悬浮（2026-10 用户要求「输入区换成悬浮」）：外壳走库的 float 档 ——
    // 向外环境投影（0 4px 16px + 0 2px 4px）由 `nm-card--glass-float` 提供，
    // 面板侧不写 box-shadow。
    expect(raw, '卡片必须声明 glass="float"（库的悬浮档）').toMatch(
      /<NeumorphismCard[\s\S]{0,220}glass="float"/,
    );
    expect(raw, '输入器必须声明 focus-effect="glow"（库的聚焦内辉光）').toMatch(
      /<ChatComposer[\s\S]{0,300}focus-effect="glow"/,
    );
    const cardRules2 =
      styleBlock.match(
        /\.chat-composer-float \.chat-composer-float__card \{[\s\S]*?\n\}/,
      )?.[0] ?? '';
    expect(cardRules2, '面板侧不得手写卡片 box-shadow（悬浮投影归库）').not.toMatch(
      /box-shadow:/,
    );
    // 投影补层（移动端 clip 会裁掉卡片自身的外阴影，只能由未裁剪的兄弟层补）
    const haloRules2 =
      styleBlock.match(/\.chat-composer-float__halo \{[\s\S]*?\n\}/)?.[0] ?? '';
    expect(haloRules2, '补层必须用 blur 做柔化').toMatch(/filter:\s*blur\(/);
    expect(haloRules2, '补层默认隐藏（桌面不叠影）').toMatch(/display:\s*none/);
    expect(haloRules2, '补层不得挂 backdrop-filter（会破坏卡片毛玻璃）').not.toMatch(
      /backdrop-filter/,
    );
    expect(styleBlock, 'clip 生效时才显示补层').toMatch(
      /\.chat-composer-float--clipped \.chat-composer-float__halo \{[^}]*display:\s*block/,
    );
    /**
     * 上下观感必须对称（2026-10 用户报「输入区边框有点下宽上窄」）。
     *
     * 几何是无辜的（折线镜像偏差 0.00px）—— 元凶是投影补层的单向大位移：
     * 原来 `translateY(12px) + blur(16px)`，而底部只有 12px 可用（间距 3%），
     * 影子被视口硬切、底边挂一条浓暗带，且透过 65% 半透明玻璃把卡片内部
     * 下半区也压暗。实测（中线灰度、相对"无投影"对照的暗化）：
     *   顶峰值 13 / 底峰值 29（2.2×）、积分 83 : 300（3.6×）、内部 8 : 13。
     *
     * 改成「环境层（四周均匀）+ 落地层（小幅下移）」后：
     *   顶 18 / 底 21（1.17×）、积分 117 : 163（1.39×）、内部 11 : 12。
     * 下面三条把结构钉住，防止有人再把位移调回去。
     */
    expect(styleBlock, '补层必须是两层（环境 + 落地）').toMatch(
      /\.chat-composer-float__halo::before,\s*\n?\.chat-composer-float__halo::after \{/,
    );
    expect(haloRules2, '补层本体不得再有大位移（模糊与位移都在层内）').not.toMatch(
      /transform:\s*translateY\(\s*(?:[1-9]\d|\d{3,})/,
    );
    // 取**最后一处**：第一处是 `::before, ::after` 的共用块（只放共性与 clip），
    // 独立块在后面才有 translateY
    const afterRules = [...styleBlock.matchAll(/\.chat-composer-float__halo::after \{[\s\S]*?\n\}/g)];
    const haloAfter = afterRules[afterRules.length - 1]?.[0] ?? '';
    // 落地层位移必须 ≤ 6px：底部可用余量 = 间距（屏宽 3% ≈ 12px），
    // 位移 + 模糊超出就会被视口硬切出一条浓暗带 —— 那正是「下宽」的来源
    const shift = Number(haloAfter.match(/translateY\((\d+(?:\.\d+)?)px\)/)?.[1] ?? NaN);
    expect(Number.isFinite(shift), '落地层应有 translateY').toBe(true);
    expect(shift, '落地层位移必须 ≤ 6px（否则被视口截断）').toBeLessThanOrEqual(6);
    expect(haloRules2, '模糊半径 ≤ 12px（与位移一起装进底部余量）').toMatch(
      /filter:\s*blur\((?:\d|1[0-2])(?:\.\d+)?px\)/,
    );
    // 环境层与落地层浓度都要有独立变量（深色主题各自可调）
    expect(styleBlock, '环境层与落地层用各自的变量').toMatch(
      /--composer-halo-ambient:/,
    );
    expect(styleBlock).toMatch(/--composer-halo:/);
    // 内层一律消费派生变量（含 border 补偿）
    expect(styleBlock, '同心派生量必须减掉 padding 与 border').toMatch(
      /--composer-inner-radius: max\(\s*0px,\s*calc\(var\(--composer-corner-r\) - var\(--composer-padding\) - var\(--composer-border\)\)\s*\)/,
    );
    // 贴角半径：JS 写成「屏角 − 留白」；桌面兜底等于外框半径
    expect(styleBlock, '贴角半径默认回落外框半径').toMatch(
      /--composer-corner-r: var\(--composer-radius\)/,
    );
    // 源码里必须真的调用了轮廓计算（否则 clip 变量永远 none）
    expect(raw, '移动端必须调用 composerOutline').toMatch(/composerOutline\(/);
    // 四角等大（2026-10 用户报上下角不等）：跨度以「静止态半高」封顶，
    // 内层圆角读实际跨度而不是 R − inset
    expect(raw, '上下角尺寸按静止半高封顶').toMatch(/cornerMax:\s*restHalfHeight\(\)/);
    expect(raw, '内层圆角读实际生效的跨度').toMatch(/composerCornerSpan\(/);
    expect(raw, '静止半高由「卡片高 − 输入框长出来的高度」反推').toMatch(
      /const restH = cardH - Math\.max\(0, grew\)/,
    );
    // 单层卡片：不再写内轮廓变量（否则 JS 白算一份）
    expect(raw).not.toMatch(/--composer-clip-inner/);
    expect(raw, '读屏角/留白变量作为输入').toMatch(/'--panel-display-radius'/);
    expect(raw).toMatch(/'--composer-inset'/);
    expect(mobileStyle, '内框/按钮 = 外框 − padding − border（同心）').toMatch(
      /\.nm-textarea\.nm-textarea\) \{\s*border-radius: var\(--composer-inner-radius\)/,
    );
    expect(mobileStyle).toMatch(
      /\.chat-view__send\) \{\s*border-radius: var\(--composer-inner-radius\) !important/,
    );
    // 桌面口径：卡片圆角 24px / padding 12px / border 0（卡片无独立描边层，
    // 1px 边由 NeumorphismCard 的内高光承担）→ 内层 12px
    expect(styleBlock).toMatch(/--composer-radius: 24px/);
    expect(styleBlock).toMatch(/--composer-padding: 12px/);
    expect(styleBlock).toMatch(/--composer-border: 0px/);
    // 输入行控件高度跟随字号：字号一变，取消/附件/发送同步重算（不写死 42px）。
    // 2026-10-29：移动端字号 16px → 14px（用户要求「手机上输入框字小一点」）。
    // 这个断言守着「控件高度是派生量」这条契约，具体的值会随设计调整。
    expect(mobileStyle).toMatch(/--chat-field-font: 14px/);
    // 2026-11 移动端体检修复：**iOS（WebKit）必须回到 16px** —— Safari 对
    // <16px 的输入控件聚焦时会整页放大一档，把上面这组「输入区贴屏角」
    // 几何（实测间隙波动 < 0.3px）一次性冲掉，用户还得手动点「AA」缩回。
    // 判据 `-webkit-touch-callout` 只有 Apple WebKit 实现：Android Chrome /
    // 桌面 Chromium 的 @supports 为 false，照旧 14px。
    expect(raw, 'iOS 触屏要回 16px，否则聚焦即整页缩放').toMatch(
      /@supports \(-webkit-touch-callout: none\) \{\s*@media \(pointer: coarse\) \{\s*\.chat-composer-float \{ --chat-field-font: 16px; \}/,
    );
  });

  /**
   * 键盘判据的回归防线（2026-11，真机 iPhone / iOS 18.7 / Safari 26.6.2）。
   *
   * 曾经写成 `vv.height < innerHeight − 80`，而 iOS Safari 键盘弹出时
   * **两个值一起变小**（714→376 / 714→376），于是 376 < 296 恒假，
   * 键盘永远检测不到。这组断言把「必须与页面加载基准比」钉死，
   * 顺带把真机三帧数据留在注释里，避免以后又被"看起来更直接"的写法改回去。
   */
  it('键盘判据必须用页面加载基准，不能与当前 innerHeight 比', () => {
    const raw = require('fs').readFileSync(
      require('path').resolve(__dirname, '../ChatView.vue'),
      'utf-8',
    );
    // 必须有「按屏幕方向分组、取见过的最大高度」的基准
    expect(raw, '按方向分组记录基准').toMatch(/baseByOrientation\s*:\s*Record<string, number>/);
    expect(raw, '基准取见过的最大 innerHeight').toMatch(
      /if\s*\(\s*!known\s*\|\|\s*h\s*>\s*known\s*\)\s*baseByOrientation\[key\]\s*=\s*h/,
    );
    // 判据必须引用基准，且同时覆盖两个口径
    expect(raw, '用基准算缩小量（innerHeight 口径）').toMatch(/base\s*-\s*window\.innerHeight/);
    expect(raw, '同时覆盖 visualViewport 口径').toMatch(
      /base\s*-\s*visualViewport\.height/,
    );
    // 禁止退回到「与当前 innerHeight 直接比」的写法
    expect(
      raw,
      '不得用 vv.height < innerHeight − 80（iOS Safari 两个值同步缩小，恒为假）',
    ).not.toMatch(/visualViewport\.height\s*<\s*window\.innerHeight\s*-/);
  });

  /**
   * 可视区下沿的坐标口径：布局视口被压缩时不加 offsetTop。
   * 真机键盘态：innerHeight=376、vv.height=376、vv.offsetTop=338，
   * 此时可视区下沿 = 376；加成 714 会落到键盘背后。
   */
  it('布局视口已压缩时，可视区下沿取 vv.height（不加 offsetTop）', () => {
    const raw = require('fs').readFileSync(
      require('path').resolve(__dirname, '../ChatView.vue'),
      'utf-8',
    );
    expect(raw, '按 innerHeight 与 vv.height 的关系区分模型').toMatch(
      /layoutShrunk\s*=\s*window\.innerHeight\s*<=\s*vv\.height\s*\+\s*1/,
    );
    expect(raw, '压缩时不加 offsetTop').toMatch(/layoutShrunk\s*\?\s*vv\.height/);
  });

  it('软键盘适配：visualViewport 监听在源码中挂载/清理', () => {
    const raw = require('fs').readFileSync(
      require('path').resolve(__dirname, '../ChatView.vue'),
      'utf-8',
    );
    expect(raw).toMatch(/visualViewport\.addEventListener\('resize'/);
    expect(raw).toMatch(/visualViewport\.removeEventListener\('resize'/);
  });

  it('占位文本：移动端用短占位（防窄框折行截断）；桌面保持空串（库 locale 长占位）', async () => {
    // 移动端 + 已连接 → '输入消息…'
    setViewportWidth(400);
    state.connected = true;
    const wrapper = mountChatView();
    await nextTick();
    const composer = wrapper.findComponent({ name: 'ChatComposer' });
    expect(composer.exists()).toBe(true);
    expect(composer.props('placeholder')).toBe('输入消息…');
    wrapper.unmount();

    // 移动端 + 未连接 → 短断连文案
    state.connected = false;
    const wrapper2 = mountChatView();
    await nextTick();
    expect(wrapper2.findComponent({ name: 'ChatComposer' }).props('placeholder')).toBe(
      '未连接到 Core…',
    );
    wrapper2.unmount();

    // 桌面 + 已连接 → 空串（ChatComposer 回退到库 locale 默认长占位）
    state.connected = true;
    setViewportWidth(1280);
    const wrapper3 = mountChatView();
    await nextTick();
    expect(wrapper3.findComponent({ name: 'ChatComposer' }).props('placeholder')).toBe('');
    wrapper3.unmount();
  });
});
