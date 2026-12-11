//! 工具图标（`ToolIcon`）的契约守护。
//!
//! ## 这个组件现在只剩两件事
//!
//! 1. 工具名 → ui-frame 语义名的映射；
//! 2. 每种工具的加载动画，靠 `[data-part]` 定位单个子元素。
//!
//! 几何一行都不在这里。这个文件守的就是"这两件事都没被改坏"：
//!
//! - **映射完整**：12 个分类每个都指向注册表里真实存在的语义（拼错一个，
//!   组件会静默回退到 `close`——一个工具行显示一把叉，没人会立刻发现）；
//! - **动画能落地**：CSS 里每个 `[data-part='x']` 都必须在该分类对应的图标里
//!   真的存在。part 名写错的表现是"动画不动了"，不报错、不空白。
//!
//! 第二条尤其重要：`part` 是跨仓契约（ui-frame 注册表 ↔ Panel 动画），两边
//! 各改各的不会有任何编译期报错。上一版正是栽在这类地方——12 套动画靠
//! 自绘 svg 的 class，几何一换就得连动画一起重画。

import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { ICON_REGISTRY } from '@echolab-auto/ui-frame/icons';
import ToolIcon from '../ToolIcon.vue';

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, '..', 'ToolIcon.vue'), 'utf-8');

/** 从源码里取出 `ICONS` 映射（`{ kind: 'icon-name' }`）。 */
function iconMap(): Record<string, string> {
  const block = source.match(/const ICONS: Record<IconKind, IconName> = \{([\s\S]*?)\n\};/);
  expect(block, '找不到 ICONS 映射').not.toBeNull();
  const map: Record<string, string> = {};
  for (const m of (block as RegExpMatchArray)[1].matchAll(/(\w+):\s*'([a-z0-9-]+)'/g)) {
    map[m[1]] = m[2];
  }
  return map;
}

/** 某个语义里声明过的 part 名。 */
function partsOf(name: string): string[] {
  const def = ICON_REGISTRY[name as keyof typeof ICON_REGISTRY];
  expect(def, `注册表里没有 ${name}`).toBeTruthy();
  return def.paths
    .filter((item): item is { d: string; part: string } => typeof item !== 'string' && !!item.part)
    .map((item) => item.part);
}

describe('ToolIcon：几何全部来自 ui-frame', () => {
  it('组件里不出现任何 SVG 图元（几何只在注册表）', () => {
    for (const tag of ['path', 'circle', 'rect', 'line', 'polyline', 'polygon']) {
      expect(source, `ToolIcon 里还有内联 <${tag}>`).not.toMatch(
        new RegExp(`<${tag}(?=[\\s/>])`),
      );
    }
    expect(source).toContain('<PanelIcon');
  });

  it('12 个分类都映射到注册表里真实存在的语义', () => {
    const map = iconMap();
    expect(Object.keys(map).sort()).toEqual(
      [
        'bash',
        'calc',
        'code',
        'files',
        'message',
        'orchestration',
        'search',
        'settings',
        'subagent',
        'todo',
        'tool',
        'workspace',
      ].sort(),
    );
    for (const [kind, name] of Object.entries(map)) {
      expect(ICON_REGISTRY, `${kind} → ${name} 不在注册表`).toHaveProperty(name);
    }
  });
});

describe('ToolIcon：运行时接线', () => {
  it('动画 class 落到 svg 根上（隔着 PanelIcon / NeumorphismIcon 两层）', () => {
    // `class` 要穿过两个组件才到 svg；哪一层吃掉了它，动画就不会跑，而且
    // 完全没有任何报错——只有用户觉得"图标好像不动了"。
    const wrapper = mount(ToolIcon, { props: { name: 'bash', loading: true } });
    const svg = wrapper.find('svg');
    expect(svg.exists()).toBe(true);
    expect(svg.classes()).toContain('tool-icon--anim-bash');
  });

  it('不在跑的时候不带 anim class', () => {
    const wrapper = mount(ToolIcon, { props: { name: 'bash' } });
    expect(wrapper.find('svg').classes().some((c) => c.startsWith('tool-icon--anim-'))).toBe(
      false,
    );
  });

  it('具名子元素真的渲染成了 data-part（动画的定位依据）', () => {
    const wrapper = mount(ToolIcon, { props: { name: 'bash' } });
    expect(wrapper.find('path[data-part="cursor"]').exists()).toBe(true);
  });

  it('外部模块的工具走扩展映射，映射不到落到扳手', () => {
    const wrapper = mount(ToolIcon, { props: { name: '完全不认识的工具' } });
    // 不认识的名字 → 'tool' → `wrench`。这里只断言渲染成功且是 14 档。
    const svg = wrapper.find('svg');
    expect(svg.attributes('width')).toBe('14');
    expect(svg.attributes('height')).toBe('14');
  });
});

describe('ToolIcon：动画能落到真实的子元素上', () => {
  it('CSS 里每个 [data-part] 都存在于该分类的图标中', () => {
    const map = iconMap();
    const anims = [
      ...source.matchAll(/\.tool-icon--anim-(\w+)\s+:deep\(\[data-part\^?='([\w-]+)'\]\)/g),
    ];
    expect(anims.length, '一条动画都没解析到').toBeGreaterThan(0);

    for (const [, kind, part] of anims) {
      const icon = map[kind];
      expect(icon, `动画 ${kind} 没有对应的图标映射`).toBeTruthy();
      const declared = partsOf(icon);
      // `^=` 是前缀匹配（dot1..dot6 / q1..q4）。
      const matches = declared.filter((name) => name === part || name.startsWith(part));
      expect(
        matches.length,
        `${kind} 的动画指向 [data-part='${part}']，但 ${icon} 只声明了 ${declared.join('/') || '（无）'}`,
      ).toBeGreaterThan(0);
    }
  });

  it('只动整图标的动画，其分类不需要 part', () => {
    // 这四条动的是根元素（整个图标就是那个图形），写死在这里防止有人给它们
    // 补一个用不上的 part。
    for (const kind of ['search', 'message', 'settings', 'workspace']) {
      const hasPartRule = new RegExp(`\\.tool-icon--anim-${kind}\\s+:deep\\(`).test(source);
      expect(hasPartRule, `${kind} 不该用 :deep（它动整个图标）`).toBe(false);
    }
  });
});
