//! WorkRunGroup 契约测试：工具与思考统一的小圆角矩形 chip 行（折叠态）
//! 与详情卡（展开态）、自动开合策略。

import { describe, it, expect, vi, afterEach } from 'vitest';
import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import WorkRunGroup, {
  type ToolWorkItem,
  type ReasoningWorkItem,
  type SubagentWorkItem,
} from '../WorkRunGroup.vue';

const here = dirname(fileURLToPath(import.meta.url));

function tool(over: Partial<ToolWorkItem> = {}): ToolWorkItem {
  return {
    kind: 'tool',
    key: 'k1',
    name: 'bash',
    input: '{"command":"ls"}',
    output: 'ok',
    status: 'succeeded',
    ...over,
  };
}

function reasoning(over: Partial<ReasoningWorkItem> = {}): ReasoningWorkItem {
  return {
    kind: 'reasoning',
    key: 'r1',
    text: '一段思考内容',
    animate: false,
    ...over,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('WorkRunGroup', () => {
  it('通用排布：工具与思考 chip 同排；不同工具分派不同 SVG', () => {
    const wrapper = mount(WorkRunGroup, {
      props: {
        items: [
          tool({ key: 'a', name: 'bash' }),
          reasoning({ key: 'r' }),
          tool({ key: 'b', name: 'read_file' }),
        ],
      },
    });
    const chips = wrapper.findAll('.work-run-group__chip');
    expect(chips.length).toBe(3);
    expect(chips[0].classes()).toContain('work-run-group__chip--tool');
    expect(chips[1].classes()).toContain('work-run-group__chip--reasoning');
    expect(chips[2].classes()).toContain('work-run-group__chip--tool');
    // 不同工具分派不同 SVG；思考 chip 也是 SVG 图标（双闪星）
    const svgs = [chips[0], chips[2]].map((c) => c.find('svg').html());
    expect(new Set(svgs).size).toBe(2);
    expect(chips[1].find('svg').exists()).toBe(true);
    // 全静止 → 折叠为 chip 行（无详情卡）
    expect(wrapper.find('.work-run-group__detail').exists()).toBe(false);
  });

  it('工具运行中默认折叠且带运行指示；点击 chip 浮现内容卡片', async () => {
    const wrapper = mount(WorkRunGroup, {
      props: {
        items: [
          tool({ key: 'a', name: 'bash', status: 'succeeded' }),
          tool({ key: 'b', name: 'bash', status: 'running', output: null }),
        ],
      },
    });
    // 运行中 → 默认折叠；运行指示为工具专属 SVG 动画（loading 类），无状态点环
    expect(wrapper.find('.work-run-group__detail').exists()).toBe(false);
    expect(wrapper.findAll('[class*="tool-icon--anim-"]').length).toBe(1);
    expect(wrapper.findAll('.work-run-group__dot').length).toBe(0);

    // 点击第二个 chip → 展开其详情
    await wrapper.findAll('.work-run-group__chip')[1].trigger('click');
    const detail = wrapper.find('.work-run-group__detail');
    expect(detail.exists()).toBe(true);
    expect(detail.text()).toContain('bash');
    expect(detail.text()).toContain('运行中');
  });

  it('label：悬停提示与展开详情头部显示任务摘要（spawn_subagent）', async () => {
    const wrapper = mount(WorkRunGroup, {
      props: {
        items: [
          tool({
            key: 's1',
            name: 'spawn_subagent',
            label: '审计 Panel 文档',
            input: '{"task":"审计 Panel 文档"}',
            output: '子任务已受理',
            status: 'succeeded',
          }),
        ],
      },
    });
    // 悬停提示（title）= label + 状态
    const chip = wrapper.find('.work-run-group__chip');
    expect(chip.attributes('title')).toContain('审计 Panel 文档');
    expect(chip.attributes('title')).toContain('成功');
    // 展开详情头部同样显示 label 而非工具名
    await chip.trigger('click');
    const name = wrapper.find('.work-run-group__detail-name');
    expect(name.text()).toBe('审计 Panel 文档');
  });

  it('全部结束但存在失败 → 自动展开首个失败项', () => {
    const wrapper = mount(WorkRunGroup, {
      props: {
        items: [
          tool({ key: 'a', status: 'succeeded' }),
          tool({ key: 'b', name: 'read_file', status: 'failed', output: 'error: boom' }),
        ],
      },
    });
    const detail = wrapper.find('.work-run-group__detail');
    expect(detail.exists()).toBe(true);
    expect(detail.text()).toContain('read_file');
    expect(detail.text()).toContain('error: boom');
    // 失败 chip 带红色标记
    expect(wrapper.findAll('.work-run-group__chip--failed').length).toBe(1);
  });

  it('耗时：毫秒级精度（<1s 显示 ms，秒级 3 位小数），运行中角标实时计时', async () => {
    const started = Date.now() - 4200;
    const wrapper = mount(WorkRunGroup, {
      props: {
        items: [
          tool({ key: 'a', name: 'bash', status: 'succeeded', elapsedMs: 39 }),
          tool({ key: 'b', name: 'bash', status: 'succeeded', elapsedMs: 12345 }),
          tool({ key: 'c', name: 'bash', status: 'succeeded', elapsedMs: 90500 }),
          tool({ key: 'd', name: 'bash', status: 'running', output: null, startedAtMs: started }),
        ],
      },
    });
    // 运行中：chip 内部右侧的实时角标（仅 1 个；已完成项不显示）
    const badges = wrapper.findAll('.work-run-group__badge');
    expect(badges.length).toBe(1);
    expect(badges[0].text()).toMatch(/^\d+(\.\d+)?(ms|s)$/);

    // 毫秒段：39ms（旧格式会缩成 0.0s）
    await wrapper.findAll('.work-run-group__chip')[0].trigger('click');
    expect(wrapper.find('.work-run-group__detail').text()).toContain('耗时 39ms');

    // 秒级：3 位小数 = 毫秒精度
    await wrapper.findAll('.work-run-group__chip')[1].trigger('click');
    expect(wrapper.find('.work-run-group__detail').text()).toContain('耗时 12.345s');

    // 分钟段：Xm SS.mmm s
    await wrapper.findAll('.work-run-group__chip')[2].trigger('click');
    expect(wrapper.find('.work-run-group__detail').text()).toContain('耗时 1m 30.500s');

    // 运行项详情头显示「运行中 X」实时文案
    await wrapper.findAll('.work-run-group__chip')[3].trigger('click');
    expect(wrapper.find('.work-run-group__detail').text()).toContain('运行中');

    wrapper.unmount();
  });

  it('思考：点击 chip 展开正文（历史回放全量显示），再点收起', async () => {
    const text = '这是一段历史思考'.repeat(5);
    const wrapper = mount(WorkRunGroup, {
      props: { items: [reasoning({ key: 'r1', text })] },
    });
    // 静止态：折叠为 chip（无详情卡）
    expect(wrapper.find('.work-run-group__detail').exists()).toBe(false);
    await wrapper.find('.work-run-group__chip--reasoning').trigger('click');
    const detail = wrapper.find('.work-run-group__detail');
    expect(detail.exists()).toBe(true);
    expect(detail.text()).toContain('思考');
    expect(detail.find('.reasoning-text__content').text()).toBe(text);
    // 字数元信息（40 字）
    expect(detail.text()).toContain(`${text.length} 字`);
    await wrapper.find('.work-run-group__chip--reasoning').trigger('click');
    expect(wrapper.find('.work-run-group__detail').exists()).toBe(false);
  });

  it('思考真流式：自动展开、全量跟随并钉底、流结束自动收起', async () => {
    const wrapper = mount(WorkRunGroup, {
      props: { items: [reasoning({ key: 'r1', streaming: true, text: '第一段' })] },
    });
    await nextTick();
    expect(wrapper.find('.work-run-group__detail').exists()).toBe(true);

    const el = wrapper.find('.reasoning-text').element as HTMLElement;
    Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => 600 });
    await wrapper.setProps({
      items: [reasoning({ key: 'r1', streaming: true, text: '第一段，继续第二段' })],
    });
    await nextTick();
    await nextTick();
    expect(wrapper.find('.reasoning-text__content').text()).toBe('第一段，继续第二段');
    expect(el.scrollTop).toBe(600);

    // 流结束 → 回到静止 chip（自动收起）
    await wrapper.setProps({
      items: [reasoning({ key: 'r1', streaming: false, text: '第一段，继续第二段' })],
    });
    await nextTick();
    expect(wrapper.find('.work-run-group__detail').exists()).toBe(false);
  });

  it('思考打字机：播放中自动展开、播完自动收起；重开全量显示不重播', async () => {
    vi.useFakeTimers();
    const text = '实时思考'.repeat(300);
    const wrapper = mount(WorkRunGroup, {
      props: { items: [reasoning({ key: 'r1', text, animate: true })] },
    });
    await nextTick();
    // 自动展开 + 打字中
    expect(wrapper.find('.work-run-group__detail').exists()).toBe(true);
    expect(wrapper.find('.reasoning-text--typing').exists()).toBe(true);
    expect(wrapper.find('.work-run-group__detail-status').text()).toContain('正在推演');

    // 播完：自动收起（回到静止 chip）
    await vi.advanceTimersByTimeAsync(8000);
    await nextTick();
    expect(wrapper.find('.work-run-group__detail').exists()).toBe(false);

    // 手动重开：全量显示、不重播打字机
    await wrapper.find('.work-run-group__chip--reasoning').trigger('click');
    expect(wrapper.find('.reasoning-text--typing').exists()).toBe(false);
    expect(wrapper.find('.reasoning-text__content').text()).toBe(text);
    wrapper.unmount();
  });

  it('思考播放中手动收起后，自动开合不再覆盖（手动优先）', async () => {
    vi.useFakeTimers();
    const text = '实时思考'.repeat(300);
    const wrapper = mount(WorkRunGroup, {
      props: { items: [reasoning({ key: 'r1', text, animate: true })] },
    });
    await nextTick();
    expect(wrapper.find('.work-run-group__detail').exists()).toBe(true);

    // 用户手动收起
    await wrapper.find('.work-run-group__chip--reasoning').trigger('click');
    expect(wrapper.find('.work-run-group__detail').exists()).toBe(false);

    // 推进直到（假想的）播放结束：保持收起
    await vi.advanceTimersByTimeAsync(9000);
    await nextTick();
    expect(wrapper.find('.work-run-group__detail').exists()).toBe(false);
    wrapper.unmount();
  });

  it('用户已展开的详情不被新到达的流式思考自动覆盖', async () => {
    const t = tool({ key: 't1', status: 'succeeded' });
    const wrapper = mount(WorkRunGroup, { props: { items: [t] } });
    await wrapper.find('.work-run-group__chip').trigger('click');
    expect(wrapper.find('.work-run-group__detail').text()).toContain('bash');

    // 流式思考到达：用户选中的工具详情保持
    await wrapper.setProps({
      items: [t, reasoning({ key: 'r1', streaming: true, text: '流式思考' })],
    });
    await nextTick();
    expect(wrapper.find('.work-run-group__detail').text()).toContain('bash');
  });

  it('播放中的思考优先于失败项自动展开；思考结束后失败项接续展开', async () => {
    const failedTool = tool({
      key: 't1',
      name: 'read_file',
      status: 'failed',
      output: 'error: boom',
    });
    const wrapper = mount(WorkRunGroup, {
      props: { items: [failedTool, reasoning({ key: 'r1', streaming: true, text: '流式思考' })] },
    });
    await nextTick();
    // 思考优先
    expect(wrapper.find('.reasoning-text').exists()).toBe(true);

    // 流结束 → 失败项接续自动展开
    await wrapper.setProps({
      items: [failedTool, reasoning({ key: 'r1', streaming: false, text: '流式思考' })],
    });
    await nextTick();
    const detail = wrapper.find('.work-run-group__detail');
    expect(detail.exists()).toBe(true);
    expect(detail.text()).toContain('read_file');
    expect(detail.text()).toContain('error: boom');
  });

  // ── 子代理完成（<subagent_event>）：并入工作 chip 行 ──────────────────

  function subagent(over: Partial<SubagentWorkItem> = {}): SubagentWorkItem {
    return {
      kind: 'subagent',
      key: 'sa1',
      task: '审计 Panel 文档',
      result: '结论正文',
      success: true,
      ...over,
    };
  }

  it('子代理完成：与工具/思考同排同规格 chip（悬停提示状态+任务），点击展开结论', async () => {
    const wrapper = mount(WorkRunGroup, {
      props: { items: [tool({ key: 't1' }), subagent({ key: 'sa' }), reasoning({ key: 'r1' })] },
    });
    const chips = wrapper.findAll('.work-run-group__chip');
    expect(chips.length).toBe(3);
    expect(chips[1].classes()).toContain('work-run-group__chip--subagent');
    // 悬停提示：状态 + 任务摘要
    expect(chips[1].attributes('title')).toContain('子代理完成');
    expect(chips[1].attributes('title')).toContain('审计 Panel 文档');
    // 静止 → 折叠（无详情卡）
    expect(wrapper.find('.work-run-group__detail').exists()).toBe(false);
    // 点击 → 浮现结论正文（头部为任务摘要 + 状态胶囊）
    await chips[1].trigger('click');
    const detail = wrapper.find('.work-run-group__detail');
    expect(detail.exists()).toBe(true);
    expect(detail.text()).toContain('审计 Panel 文档');
    expect(detail.text()).toContain('成功');
    expect(detail.text()).toContain('结论正文');
    // 再点收起
    await chips[1].trigger('click');
    expect(wrapper.find('.work-run-group__detail').exists()).toBe(false);
  });

  it('子代理运行中：呼吸态 + 转圈点；详情提示「结果未到」', async () => {
    const wrapper = mount(WorkRunGroup, {
      props: { items: [subagent({ running: true, result: '' })] },
    });
    const chip = wrapper.find('.work-run-group__chip--subagent');
    expect(chip.classes()).toContain('work-run-group__chip--active');
    expect(wrapper.find('.work-run-group__dot--live').exists()).toBe(true);
    expect(chip.attributes('title')).toContain('子代理运行中');
    await chip.trigger('click');
    expect(wrapper.find('.work-run-group__detail').text()).toContain('结果未到');
  });

  it('子代理失败：自动展开首个失败项（与工具失败同策略）+ 失败样式', () => {
    const wrapper = mount(WorkRunGroup, {
      props: {
        items: [
          subagent({ key: 'ok' }),
          subagent({ key: 'bad', success: false, result: '出错了' }),
        ],
      },
    });
    const failedChip = wrapper.findAll('.work-run-group__chip')[1];
    expect(failedChip.classes()).toContain('work-run-group__chip--failed');
    const detail = wrapper.find('.work-run-group__detail');
    expect(detail.exists()).toBe(true);
    expect(detail.text()).toContain('失败');
    expect(detail.text()).toContain('出错了');
  });

  it('子代理空结果：详情显示占位「（无结果内容）」', async () => {
    const wrapper = mount(WorkRunGroup, {
      props: { items: [subagent({ result: '   ' })] },
    });
    await wrapper.find('.work-run-group__chip').trigger('click');
    expect(wrapper.find('.work-run-group__detail').text()).toContain('（无结果内容）');
  });

  // ── 样式契约（2026-10 回归）────────────────────────────────────────────
  it('样式契约：详情图标显式尺寸 + 修饰符为顶层规则（大图标事故回归）', () => {
    const raw = readFileSync(join(here, '..', 'WorkRunGroup.vue'), 'utf-8');
    const style = raw.match(/<style[^>]*>([\s\S]*?)<\/style>/)?.[1] ?? '';

    // 1) 详情图标必须有显式尺寸约束。2026-10 事故：尺寸声明被误删，SVG 失去
    //    14px 约束、回退默认替换元素尺寸——展开详情浮现巨图标。
    //
    //    这个类同时挂在**两种**图标上，尺寸来源不同，两处都要守住：
    //    - `PanelIcon`（思考 / 子代理）：模板上的 `:size="14"`；
    //    - `ToolIcon`（工具行）：它没有 size prop，只能靠这个类的 CSS。
    //    少任何一处，右半边那些行就会重新变成巨图标。
    const detailIcons = raw.match(/<PanelIcon[\s\S]*?\/>/g) ?? [];
    const detailIconTags = detailIcons.filter((tag) => tag.includes('work-run-group__detail-icon'));
    expect(detailIconTags.length, '详情图标应有 2 处（思考 / 子代理）').toBe(2);
    for (const tag of detailIconTags) {
      expect(tag, '详情图标必须显式给 :size="14"').toContain(':size="14"');
    }
    const iconRule = style.match(/\.work-run-group__detail-icon\s*\{([\s\S]*?)\}/)?.[1] ?? '';
    expect(iconRule).toMatch(/flex:\s*0 0 auto/);
    // ToolIcon 那一半靠这里（14 也是 §8 的枚举档）。
    expect(iconRule, 'ToolIcon 没有 size prop，这个类必须给尺寸').toMatch(/width:\s*14px/);
    expect(iconRule).toMatch(/height:\s*14px/);

    // 2) 配色走 `tone`（PanelIcon 把 reasoning / subagent 两个产品语义映射到
    //    --panel-* 令牌），不再是两个 CSS 修饰符。
    for (const tag of detailIconTags) {
      expect(tag, '详情图标必须显式给 tone').toMatch(/tone="(reasoning|subagent)"/);
    }
    expect(style).not.toMatch(/^\.work-run-group__detail-icon--reasoning\s*\{/m);
    expect(style).not.toMatch(/^\.work-run-group__detail-icon--subagent\s*\{/m);

    // 3) 同类坏块的结构特征：`}` 后直接跟声明行（孤儿声明）、规则重复。
    expect(style).not.toMatch(/\}\s*\n\s*(color|font-family|font-size|width|height|flex):/);
    const reasoningNameRules =
      style.match(/^\.work-run-group__detail-name--reasoning\s*\{/gm) ?? [];
    expect(reasoningNameRules.length).toBe(1);
    expect(reasoningNameRules.length).toBe(1);
  });

  // ── 角标布局契约（2026-10-26 用户报「角标显示有问题」）───────────────────
  it('角标在 chip 内部右侧：chip 宽度自适应，角标不再绝对定位压住图标', () => {
    const raw = readFileSync(join(here, '..', 'WorkRunGroup.vue'), 'utf-8');
    const style = (raw.match(/<style[^>]*>([\s\S]*?)<\/style>/)?.[1] ?? '').replace(
      /\/\*[\s\S]*?\*\//g,
      '',
    );
    const chipRule = style.match(/\n\.work-run-group__chip\s*\{([\s\S]*?)\}/)?.[1] ?? '';
    const badgeRule = style.match(/\n\.work-run-group__badge\s*\{([\s\S]*?)\}/)?.[1] ?? '';
    expect(chipRule, 'chip rule 必须存在').toBeTruthy();
    expect(badgeRule, 'badge rule 必须存在').toBeTruthy();

    // 1) chip 宽度必须由内容决定：只有 min-width 兜底（图标独在时仍是 30px），
    //    不能有固定 `width: 30px` —— 否则角标无处可去，只能绝对定位压在图标上。
    expect(chipRule).toMatch(/min-width:\s*30px/);
    expect(chipRule, 'chip 不能再写死宽度').not.toMatch(/(^|\n)\s*width:/);
    // 图标与角标并排需要间隙
    expect(chipRule).toMatch(/gap:\s*4px/);

    // 2) 角标必须是 chip 的行内 flex 子项（2026-10-26 前是
    //    `position:absolute; right:1px; bottom:1px`：实测 23~40px 宽的角标
    //    叠在 15px 图标上并溢出 chip 左边缘 7~12px）。
    expect(badgeRule).not.toMatch(/position:\s*absolute/);
    expect(badgeRule).not.toMatch(/(^|\n)\s*(right|bottom|left|top):/);
    expect(badgeRule).toMatch(/flex:\s*0 0 auto/);

    // 3) DOM 上角标是 chip 的直接子节点（不是某个绝对定位包裹层里的东西）
    const wrapper = mount(WorkRunGroup, {
      props: {
        items: [tool({ key: 'a', name: 'bash', status: 'running', output: null, startedAtMs: Date.now() - 1000 })],
      },
    });
    const chip = wrapper.find('.work-run-group__chip');
    const badge = chip.element.children[chip.element.children.length - 1];
    expect(badge.className).toContain('work-run-group__badge');
    expect(wrapper.element.querySelector('.work-run-group__row > .work-run-group__chip > .work-run-group__badge')).not.toBeNull();
    wrapper.unmount();
  });
  // ── 性能契约（2026-10：工作行多了就卡）─────────────────────────────────
  it('chip 材质不含 backdrop-filter（每个 chip 一层合成层的代价）', () => {
    const raw = readFileSync(join(here, '..', 'WorkRunGroup.vue'), 'utf-8');
    // 去掉注释再断言：规则上方的解释性注释会提到 backdrop-filter，不该算命中
    const style = (raw.match(/<style[^>]*>([\s\S]*?)<\/style>/)?.[1] ?? '').replace(
      /\/\*[\s\S]*?\*\//g,
      '',
    );
    const chipRule = style.match(/\n\.work-run-group__chip\s*\{([\s\S]*?)\}/)?.[1] ?? '';
    expect(chipRule, 'chip rule 必须存在').toBeTruthy();
    // chip 坐在实色托盘上，blur 纯色 = 原色（视觉等价），但每个 chip 会因此
    // 获得独立合成层：工作行上百个时滚动/重绘都要回读背景。
    expect(chipRule).not.toMatch(/backdrop-filter/);
    // 等价合成：托盘色 + 40% surface-raised（与原来半透明叠加结果同色）
    expect(chipRule).toMatch(
      /background:\s*color-mix\(in srgb, var\(--nm-surface-raised\) 40%, var\(--nm-chat-tray-bg\)\)/,
    );
  });

  it('呼吸动画不参与 box-shadow 关键帧（每帧重绘 → 改伪元素 opacity）', () => {
    const raw = readFileSync(join(here, '..', 'WorkRunGroup.vue'), 'utf-8');
    const style = raw.match(/<style[^>]*>([\s\S]*?)<\/style>/)?.[1] ?? '';
    // 关键帧内只许改 opacity/transform 这类可合成的属性
    for (const m of style.matchAll(/@keyframes ([\w-]+)\s*\{([\s\S]*?)\n\}/g)) {
      const body = m[2] ?? '';
      expect(body, `关键帧 ${m[1]} 不应改写 box-shadow`).not.toMatch(/box-shadow/);
    }
    // 光晕改由伪元素承载（静态 shadow + opacity 动画）
    expect(style).toMatch(/\.work-run-group__chip::after\s*\{/);
  });

  it('读秒下沉到叶子组件：组内不再有 50ms 定时器（tick 不带整行重渲染）', () => {
    const raw = readFileSync(join(here, '..', 'WorkRunGroup.vue'), 'utf-8');
    // 同样先剔注释（头注里会提到旧的 setInterval 实现）
    const script = (raw.match(/<script setup[^>]*>([\s\S]*?)<\/script>/)?.[1] ?? '').replace(
      /\/\*[\s\S]*?\*\//g,
      '',
    ).replace(/^\s*\/\/.*$/gm, '');
    // 组内不得再持有 now ref / setInterval —— 否则每次 tick 都会重渲染整行 chip
    expect(script).not.toMatch(/setInterval/);
    expect(script).not.toMatch(/const now = ref\(/);
    // 读秒改由 ElapsedText 承担，且角标/详情头都走它
    expect(raw).toMatch(/import ElapsedText from '\.\/ElapsedText\.vue'/);
    expect(raw).toMatch(/<ElapsedText[\s\S]{0,200}compact/);
  });

  // ── chip 折叠（2026-11）：一回合上百个工具时只铺头尾 ──────────────────

  /** n 个工具 chip（key 与 aria-label 都带序号，便于断言"渲染了哪几段"）。 */
  function many(n: number): ToolWorkItem[] {
    return Array.from({ length: n }, (_, i) =>
      tool({ key: `t${i}`, name: `bash-${i}`, output: `out-${i}` }),
    );
  }

  it('超过阈值折叠：只渲染头 3 + 尾 24 + 一枚「…N」', async () => {
    const wrapper = mount(WorkRunGroup, { props: { items: many(270) } });
    const chips = wrapper.findAll('.work-run-group__chip');
    // 3 + 24 + 1 折叠占位（270 个全量时的 1000+ 节点 → 28 个）
    expect(chips.length).toBe(28);
    expect(wrapper.find('.work-run-group__chip--fold').text()).toBe('…243');
    // 头 3 与尾 24 都是真实 chip，中间那段不渲染
    const keys = wrapper.findAll('.work-run-group__chip--tool').map((c) => c.attributes('aria-label'));
    expect(keys.length).toBe(27);
    wrapper.unmount();
  });

  it('未超阈值全量渲染（32 个以内不折叠）', async () => {
    const wrapper = mount(WorkRunGroup, { props: { items: many(32) } });
    expect(wrapper.findAll('.work-run-group__chip').length).toBe(32);
    expect(wrapper.find('.work-run-group__chip--fold').exists()).toBe(false);
    wrapper.unmount();
  });

  it('点「…N」全量展开，末尾出现「收起」；再点收起回到折叠', async () => {
    const wrapper = mount(WorkRunGroup, { props: { items: many(100) } });
    expect(wrapper.findAll('.work-run-group__chip--tool').length).toBe(27);

    await wrapper.find('.work-run-group__chip--fold').trigger('click');
    expect(wrapper.findAll('.work-run-group__chip--tool').length).toBe(100);
    const unfold = wrapper.find('.work-run-group__chip--unfold');
    expect(unfold.exists()).toBe(true);
    expect(unfold.text()).toBe('收起');

    await unfold.trigger('click');
    expect(wrapper.findAll('.work-run-group__chip--tool').length).toBe(27);
    wrapper.unmount();
  });

  it('折叠窗口随新条目滑动：头固定、尾贴着最新', async () => {
    const wrapper = mount(WorkRunGroup, { props: { items: many(100) } });
    const shown = () =>
      wrapper.findAll('.work-run-group__chip--tool').map((c) => c.attributes('aria-label'));
    // 头 3 + 尾 24：[bash-0..2] + [bash-76..99]
    expect(shown()).toEqual([
      'bash-0',
      'bash-1',
      'bash-2',
      ...Array.from({ length: 24 }, (_, i) => `bash-${76 + i}`),
    ]);

    // 追加 5 条：头不动，尾滑动到最新一段（新条目一定在窗口里）
    await wrapper.setProps({ items: many(105) });
    const after = shown();
    expect(after.slice(0, 3)).toEqual(['bash-0', 'bash-1', 'bash-2']);
    expect(after[after.length - 1]).toBe('bash-104');
    expect(after.length).toBe(27);
    wrapper.unmount();
  });

  it('被展开的中间条目不会被折叠吃掉（详情卡与 chip 同生共死）', async () => {
    const items = many(100);
    const wrapper = mount(WorkRunGroup, { props: { items } });
    // 先全量展开，点开中间某一项（第 10 个），再收起
    await wrapper.find('.work-run-group__chip--fold').trigger('click');
    await wrapper.findAll('.work-run-group__chip--tool')[10].trigger('click');
    expect(wrapper.find('.work-run-group__detail').exists()).toBe(true);
    await wrapper.find('.work-run-group__chip--unfold').trigger('click');
    // 折叠态下该项被钉住：chip 仍在（27 + 1 钉住），详情卡仍开
    expect(wrapper.findAll('.work-run-group__chip--tool').length).toBe(28);
    expect(wrapper.find('.work-run-group__detail').exists()).toBe(true);
    expect(wrapper.find('.work-run-group__chip--open').exists()).toBe(true);
    wrapper.unmount();
  });
  // ── 出参里的媒体链接 → 下载项（`share_file`，2026-12）────────────────

  /** 工具出参是 `<pre>`，Markdown 链接不会被渲染；下载项是唯一的点击入口。 */
  it('出参里的媒体链接渲染成下载项，名字取 ?name=', async () => {
    const wrapper = mount(WorkRunGroup, {
      props: {
        items: [
          tool({
            name: 'share_file',
            output:
              '已共享：报告.pdf（1.2 MB）\n[下载 报告.pdf](/media/abc123.pdf?name=%E6%8A%A5%E5%91%8A.pdf)',
          }),
        ],
      },
    });
    // 只有一条工具项：自动展开策略不介入，手动点开。
    await wrapper.find('.work-run-group__chip--tool').trigger('click');
    const links = wrapper.findAll('.work-run-group__download');
    expect(links).toHaveLength(1);
    expect(links[0].text()).toBe('报告.pdf');
    await links[0].trigger('click');
    expect(wrapper.emitted('download')?.[0]).toEqual([
      '/media/abc123.pdf?name=%E6%8A%A5%E5%91%8A.pdf',
    ]);
    wrapper.unmount();
  });

  it('没有媒体链接时不渲染下载区（不制造空行）', async () => {
    const wrapper = mount(WorkRunGroup, {
      props: { items: [tool({ output: '普通输出，没有链接' })] },
    });
    await wrapper.find('.work-run-group__chip--tool').trigger('click');
    expect(wrapper.find('.work-run-group__downloads').exists()).toBe(false);
    wrapper.unmount();
  });

  it('同一条链接重复出现只渲染一次（模型常把链接写两遍）', async () => {
    const href = '/media/abc123.pdf';
    const wrapper = mount(WorkRunGroup, {
      props: { items: [tool({ output: `先看 ${href} ，再看 ${href}` })] },
    });
    await wrapper.find('.work-run-group__chip--tool').trigger('click');
    expect(wrapper.findAll('.work-run-group__download')).toHaveLength(1);
    wrapper.unmount();
  });

  it('坏掉的百分号编码不炸渲染（退回 id）', async () => {
    const wrapper = mount(WorkRunGroup, {
      props: { items: [tool({ output: '[x](/media/abc.md?name=%E0%A4%A)' })] },
    });
    await wrapper.find('.work-run-group__chip--tool').trigger('click');
    expect(wrapper.find('.work-run-group__download').exists()).toBe(true);
    wrapper.unmount();
  });

  // ── 入参 / 出参块（2026-12 可读性）────────────────────────────────────

  it('bash 出参剥掉与入参重复的 $ 命令回显；命令与输出分块、保留换行', async () => {
    const command = 'cd /tmp && ls\n echo done';
    const wrapper = mount(WorkRunGroup, {
      props: {
        items: [
          tool({
            key: 'b1',
            input: command,
            output: `$ ${command}\nfile-a\nfile-b\n`,
          }),
        ],
      },
    });
    await wrapper.find('.work-run-group__chip--tool').trigger('click');
    const blocks = wrapper.findAll('.tool-text-block');
    expect(blocks).toHaveLength(2);
    // 入参块：命令原文（多行，不压成一行）
    expect(blocks[0].text()).toBe(command);
    // 出参块：剥掉回显，只剩真正的输出
    expect(blocks[1].text()).toBe('file-a\nfile-b');
    expect(blocks[1].text()).not.toContain('$ cd /tmp');
    wrapper.unmount();
  });

  it('旧历史的 {command=…} 摘要对不上回显时原样显示（不猜）', async () => {
    const wrapper = mount(WorkRunGroup, {
      props: { items: [tool({ input: '{command=ls}', output: '$ ls\nfile-a' })] },
    });
    await wrapper.find('.work-run-group__chip--tool').trigger('click');
    const blocks = wrapper.findAll('.tool-text-block');
    expect(blocks[1].text()).toContain('$ ls');
    wrapper.unmount();
  });

  it('悬停提示带入参首行（label 缺省时），同一排的 bash chip 分得清', () => {
    const wrapper = mount(WorkRunGroup, {
      props: {
        items: [
          tool({ key: 'a', input: 'git status' }),
          tool({ key: 'b', input: 'git log --oneline -3' }),
        ],
      },
    });
    const chips = wrapper.findAll('.work-run-group__chip');
    expect(chips[0].attributes('title')).toContain('git status');
    expect(chips[1].attributes('title')).toContain('git log --oneline -3');
    wrapper.unmount();
  });

  it('长输出折叠：默认只显示前 20 行，展开后显示全文', async () => {
    const out = Array.from({ length: 30 }, (_, i) => `o-${i + 1}`).join('\n');
    const wrapper = mount(WorkRunGroup, {
      props: { items: [tool({ name: 'read_file', input: '/tmp/x', output: out })] },
    });
    await wrapper.find('.work-run-group__chip--tool').trigger('click');
    const blocks = wrapper.findAll('.tool-text-block');
    const outBlock = blocks[blocks.length - 1];
    expect(outBlock.find('.tool-text-block__pre').text()).toBe(
      Array.from({ length: 20 }, (_, i) => `o-${i + 1}`).join('\n'),
    );
    await outBlock.find('.tool-text-block__more').trigger('click');
    expect(outBlock.find('.tool-text-block__pre').text()).toBe(out);
    wrapper.unmount();
  });
});
