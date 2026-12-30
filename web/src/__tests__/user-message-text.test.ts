// @vitest-environment happy-dom
import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import UserMessageText from '../components/UserMessageText.vue';

const id = '0123456789abcdef'.repeat(2);
const render = (content: string) => mount(UserMessageText, { props: { content } });

describe('用户消息局部脱敏', () => {
  it('只凭历史文本显示相邻标签，保留前后文和换行', () => {
    const view = render(`前\n【已隐藏:pattern:github_pat】【已隐藏:github-release:${id}】 后`);
    expect(view.get("[role=note]").element.parentNode?.textContent).toBe('前\n已脱敏GitHub 发布令牌·已脱敏 后');
    expect(view.findAll('[role="note"]').map(el => el.attributes('aria-label')))
      .toEqual(['已脱敏', 'GitHub 发布令牌·已脱敏']);
    expect(view.html()).not.toContain(id);
    expect(view.html()).not.toContain('github_pat');
    expect(view.html()).not.toMatch(/成功|写入|保存/);
  });

  it.each([id.toUpperCase(), id.slice(1), id + '0'])('非标准发布占位只作普通脱敏：%s', value => {
    expect(render(`【已隐藏:github-release:${value}】`).text()).toBe('已脱敏');
  });

  it('普通文本与未闭合占位保持纯文本', () => {
    const content = '<b>原文</b>【已隐藏:未闭合';
    const view = render(content);
    expect(view.text()).toBe(content);
    expect(view.find('b').exists()).toBe(false);
  });
});
