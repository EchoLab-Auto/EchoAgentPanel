//! ToolTextBlock 契约测试（2026-12 可读性）：换行保留、折叠/展开、复制、
//! 按需高亮。

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount } from '@vue/test-utils';
import ToolTextBlock from '../ToolTextBlock.vue';

function lines(n: number): string {
  return Array.from({ length: n }, (_, i) => `line-${i + 1}`).join('\n');
}

describe('ToolTextBlock', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('保留换行与缩进（不把文本压成一行）', () => {
    const wrapper = mount(ToolTextBlock, {
      props: { text: 'if true; then\n  echo ok\nfi', variant: 'input' },
    });
    const pre = wrapper.find('.tool-text-block__pre');
    expect(pre.text()).toBe('if true; then\n  echo ok\nfi');
    expect(pre.find('code').element.textContent).toContain('\n  echo ok\n');
  });

  it('超过 maxLines 折叠成前 N 行 +「展开全部（共 M 行）」，点开可收起', async () => {
    const wrapper = mount(ToolTextBlock, {
      props: { text: lines(30), maxLines: 5 },
    });
    expect(wrapper.find('.tool-text-block__pre').text()).toBe(lines(5));
    const more = wrapper.find('.tool-text-block__more');
    expect(more.text()).toContain('展开全部（共 30 行）');

    await more.trigger('click');
    expect(wrapper.find('.tool-text-block__pre').text()).toBe(lines(30));
    expect(wrapper.find('.tool-text-block__more').text()).toBe('收起');

    await wrapper.find('.tool-text-block__more').trigger('click');
    expect(wrapper.find('.tool-text-block__pre').text()).toBe(lines(5));
  });

  it('未超过阈值时不出现折叠按钮', () => {
    const wrapper = mount(ToolTextBlock, { props: { text: lines(3), maxLines: 5 } });
    expect(wrapper.find('.tool-text-block__more').exists()).toBe(false);
  });

  it('复制按钮复制的是整段原文（不是折叠后的可见部分）', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const wrapper = mount(ToolTextBlock, { props: { text: lines(30), maxLines: 5 } });
    await wrapper.find('.tool-text-block__copy').trigger('click');
    expect(writeText).toHaveBeenCalledWith(lines(30));
  });

  it('失败态挂 failed 样式类', () => {
    const wrapper = mount(ToolTextBlock, { props: { text: 'error: boom', failed: true } });
    expect(wrapper.classes()).toContain('tool-text-block--failed');
  });

  it('lang=bash 时按需加载 ui-frame 的高亮并给 token 着色', async () => {
    const wrapper = mount(ToolTextBlock, {
      props: { text: '# 注释\ncd /tmp', lang: 'bash' },
    });
    await vi.waitFor(
      () => expect(wrapper.find('.token-comment').exists()).toBe(true),
      { timeout: 15000 },
    );
    expect(wrapper.find('.tool-text-block__pre').text()).toContain('# 注释');
  });
});
