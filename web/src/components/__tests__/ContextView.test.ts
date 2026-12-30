//! 当前会话的工作上下文与历史操作：目标必须明确，确认后不能跨会话发送。

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';

vi.mock('../../connection', () => {
  const sendCommand = vi.fn();
  return {
    sendCommand,
    // 与生产语义一致，快照请求也记入发送序列。
    sendPending: vi.fn((command: unknown) => sendCommand(command)),
  };
});
vi.mock('../../confirm', () => ({ confirmDialog: vi.fn() }));

import ContextView from '../ContextView.vue';
import { sendCommand } from '../../connection';
import { confirmDialog } from '../../confirm';
import { dispatch, state } from '../../store';

const target = { teamId: 'alix', sessionId: 'local:workspace:proj/win-a:local_user', core: 'core-a' };
const ids = { team_id: target.teamId, session_id: target.sessionId };

beforeEach(() => {
  vi.mocked(sendCommand).mockReset().mockReturnValue(true);
  vi.mocked(confirmDialog).mockReset().mockResolvedValue(true);
  state.connected = true;
  state.contexts = {};
  state.compactions = {};
  state.toasts = [];
});

function actionButton(wrapper: VueWrapper, label: string) {
  const button = wrapper.findAll('button').find((b) => b.text() === label);
  expect(button, `「${label}」按钮`).toBeDefined();
  return button!;
}

async function clickAction(wrapper: VueWrapper, label: string) {
  await actionButton(wrapper, label).trigger('click');
  await flushPromises();
}

describe('ContextView 归档和旧版压缩进度', () => {
  const key = 'core-a\u0000alix\u0000s1';
  beforeEach(() => {
    dispatch({ ContextSnapshot: {
      team_id: 'alix', session_id: 's1', messages: [], blocks: [], total_tokens: 0, limit_tokens: 1000,
    } }, 'core-a');
  });

  function seed(phase: string, done = 0, total = 0) {
    state.compactions[key] = {
      phase: phase as never,
      done,
      total,
      sessions: total,
      message: `阶段 ${phase}`,
      at: Date.now(),
    };
  }

  it('进行中：显示阶段、3/7 组与百分比', async () => {
    seed('summarize', 3, 7);
    const wrapper = mount(ContextView, {
      props: { teamId: 'alix', sessionId: 's1', core: 'core-a' },
    });
    const box = wrapper.find('.ctx-compaction');
    expect(box.exists(), '应渲染压缩进度块').toBe(true);
    expect(box.text()).toContain('生成摘要');
    expect(box.text()).toContain('3/7 组');
    expect(box.text()).toContain('43%');
    wrapper.unmount();
  });

  it('旧版摘要进行中也禁用「归档并清空」与「精简上下文」', () => {
    seed('summarize', 1, 4);
    const wrapper = mount(ContextView, {
      props: { teamId: 'alix', sessionId: 's1', core: 'core-a' },
    });
    expect(actionButton(wrapper, '归档并清空').attributes('disabled')).toBeDefined();
    expect(actionButton(wrapper, '精简上下文').attributes('disabled')).toBeDefined();
    wrapper.unmount();
  });

  it('终态：显示结果且不再禁用按钮', () => {
    seed('done', 5, 5);
    const wrapper = mount(ContextView, {
      props: { teamId: 'alix', sessionId: 's1', core: 'core-a' },
    });
    const box = wrapper.find('.ctx-compaction');
    expect(box.exists()).toBe(true);
    expect(box.classes()).toContain('ctx-compaction--done');
    expect(actionButton(wrapper, '归档并清空').attributes('disabled')).toBeUndefined();
    expect(actionButton(wrapper, '精简上下文').attributes('disabled')).toBeUndefined();
    wrapper.unmount();
  });

  it('进度停更超过阈值：转成失败提示（不让进度条永远转）', async () => {
    // 5 分钟前的一条"生成摘要中"，之后再无事件（断线/丢帧）。
    state.compactions[key] = {
      phase: 'summarize',
      done: 2,
      total: 9,
      sessions: 9,
      message: '正在生成摘要 2/9…',
      at: Date.now() - 6 * 60_000,
    };
    const wrapper = mount(ContextView, {
      props: { teamId: 'alix', sessionId: 's1', core: 'core-a' },
    });
    const box = wrapper.find('.ctx-compaction');
    expect(box.classes()).toContain('ctx-compaction--failed');
    expect(box.text()).toContain('进度已停止更新');
    wrapper.unmount();
  });

  it('长度不确定的阶段不显示百分比（不写"0%"误导）', async () => {
    // `total === 0` = 该阶段长度未知（预览/写快照），进度条画不确定态；
    // 此时写"0%"会让人以为"一点都没动"。
    seed('preview', 0, 0);
    const wrapper = mount(ContextView, {
      props: { teamId: 'alix', sessionId: 's1', core: 'core-a' },
    });
    const box = wrapper.find('.ctx-compaction');
    expect(box.text()).toContain('准备');
    expect(box.text()).not.toContain('%');
    wrapper.unmount();
  });

  it('别的 agent 的进度不会串显到本面板', async () => {
    state.compactions['core-a\u0000someone-else'] = {
      phase: 'summarize',
      done: 1,
      total: 2,
      sessions: 2,
      message: '别人的压缩',
      at: Date.now(),
    };
    const wrapper = mount(ContextView, {
      props: { teamId: 'alix', sessionId: 's1', core: 'core-a' },
    });
    expect(wrapper.find('.ctx-compaction').exists()).toBe(false);
    wrapper.unmount();
  });

  it('无快照时进度照常显示（进度与快照是两个独立事实）', async () => {
    // 归档期间快照可能短暂缺失，不能因此隐藏进度。
    state.contexts = {};
    seed('archive', 2, 5);
    const wrapper = mount(ContextView, {
      props: { teamId: 'alix', sessionId: 's1', core: 'core-a' },
    });

    // 快照缺失的另一面确实发生了（否则这条测试测不到目标分支）
    expect(wrapper.find('.ctx-summary').exists()).toBe(false);

    const box = wrapper.find('.ctx-compaction');
    expect(box.exists(), '无快照时也必须画出进度块').toBe(true);
    expect(box.text()).toContain('归档快照');
    expect(box.text()).toContain('2/5 组');
    wrapper.unmount();
  });
});

describe('ContextView 清理历史记忆（会话范围契约）', () => {
  it('两步确认后只清当前会话', async () => {
    const wrapper = mount(ContextView, { props: target });
    const btn = wrapper.get('.ctx-clear');
    vi.mocked(sendCommand).mockClear();
    await btn.trigger('click');
    expect(sendCommand).not.toHaveBeenCalled();
    expect(btn.text()).toContain('确认');
    await btn.trigger('click');
    expect(vi.mocked(sendCommand).mock.calls).toStrictEqual([[{ ClearHistory: ids }]]);
    wrapper.unmount();
  });
});

describe('ContextView 归档并清空', () => {
  it('明确提示清空且不可恢复，确认后只发当前会话的 ArchiveHistory', async () => {
    const wrapper = mount(ContextView, { props: target });
    vi.mocked(sendCommand).mockClear();
    await clickAction(wrapper, '归档并清空');
    expect(confirmDialog).toHaveBeenCalledWith(
      expect.stringMatching(/清空当前会话的历史.*不可恢复/),
      expect.objectContaining({ danger: true, confirmText: '归档并清空' }),
    );
    expect(vi.mocked(sendCommand).mock.calls).toStrictEqual([[{ ArchiveHistory: ids }]]);
    dispatch({ CompactionProgress: {
      ...ids, phase: 'archive', done: 0, total: 0, sessions: 1, message: '正在归档',
    } }, target.core);
    await flushPromises();
    expect(wrapper.get('.ctx-compaction').text()).toContain('归档快照');
    expect(actionButton(wrapper, '归档并清空').attributes('disabled')).toBeDefined();
    expect(actionButton(wrapper, '精简上下文').attributes('disabled')).toBeDefined();
    wrapper.unmount();
  });
});

describe('ContextView 精简上下文', () => {
  it('只发送一次 TrimContext，确认框明确作用范围、时机和历史记录的保留方式', async () => {
    const wrapper = mount(ContextView, { props: target });
    vi.mocked(sendCommand).mockClear(); // 去掉挂载时的 RequestContext。
    await clickAction(wrapper, '精简上下文');
    expect(confirmDialog).toHaveBeenCalledTimes(1);
    const [message, options] = vi.mocked(confirmDialog).mock.calls[0];
    expect(options).toMatchObject({ title: '精简上下文', confirmText: '精简上下文' });
    expect(options?.danger).not.toBe(true);
    for (const text of [
      '只影响当前会话的工作上下文', '下一轮起生效', '不生成摘要', '不删除记录',
      '不影响正在执行的请求', '重启后可根据对话记录重新计算',
    ]) expect(message).toContain(text);
    expect(message).not.toMatch(/最近 40 条|数分钟|LLM/);
    expect(wrapper.findAll('button').some((b) => b.text() === '压缩')).toBe(false);
    // 严格检查整个命令序列：无 keep_recent、旧命令、清空、归档或额外快照请求。
    expect(vi.mocked(sendCommand).mock.calls).toStrictEqual([[{ TrimContext: ids }]]);
    expect(wrapper.find('.ctx-compaction').exists()).toBe(false);

    dispatch({ Notice: { ...ids, ok: true, message: '已精简工作上下文' } }, target.core);
    dispatch({ ContextSnapshot: {
      ...ids, messages: [], blocks: [], total_tokens: 123, limit_tokens: 1000,
    } }, target.core);
    await flushPromises();
    expect(state.toasts).toContainEqual(expect.objectContaining({ kind: 'success', text: '已精简工作上下文' }));
    expect(wrapper.get('.ctx-modal-subtitle').text()).toContain('123/1000');
    expect(state.compactions).toEqual({});
    expect(wrapper.find('.ctx-compaction').exists()).toBe(false);
    expect(actionButton(wrapper, '精简上下文').attributes('disabled')).toBeUndefined();
    expect(sendCommand).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });

  it('拒发或旧 Core 不支持时绝不回退 CompactHistory', async () => {
    const wrapper = mount(ContextView, { props: target });
    vi.mocked(sendCommand).mockClear().mockReturnValueOnce(false);
    await clickAction(wrapper, '精简上下文');
    expect(vi.mocked(sendCommand).mock.calls).toStrictEqual([[{ TrimContext: ids }]]);
    vi.mocked(sendCommand).mockClear().mockReturnValueOnce(true);
    await clickAction(wrapper, '精简上下文');
    dispatch({ Notice: { ...ids, ok: false, message: '不支持此命令' } }, target.core);
    await flushPromises();
    expect(vi.mocked(sendCommand).mock.calls).toStrictEqual([[{ TrimContext: ids }]]);
    expect(wrapper.find('.ctx-compaction').exists()).toBe(false);
    wrapper.unmount();
  });
});

describe('会话操作的确认边界', () => {
  it.each([
    { teamId: null }, { teamId: '' }, { teamId: '   ' },
    { sessionId: null }, { sessionId: '' }, { sessionId: '   ' },
  ])('缺少有效目标时不确认、不发送也不暂存：%o', async (missing) => {
    const wrapper = mount(ContextView, { props: { ...target, ...missing } });
    vi.mocked(sendCommand).mockClear();
    await clickAction(wrapper, '精简上下文');
    await clickAction(wrapper, '归档并清空');
    await wrapper.get('.ctx-clear').trigger('click');
    await wrapper.get('.ctx-clear').trigger('click');
    expect(confirmDialog).not.toHaveBeenCalled();
    expect(sendCommand).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it.each(['精简上下文', '归档并清空'])('%s：用户取消时不发任何命令', async (label) => {
    const wrapper = mount(ContextView, { props: target });
    vi.mocked(sendCommand).mockClear();
    vi.mocked(confirmDialog).mockResolvedValueOnce(false);
    await clickAction(wrapper, label);
    expect(confirmDialog).toHaveBeenCalledTimes(1);
    expect(sendCommand).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  describe.each(['精简上下文', '归档并清空'])('%s 的确认框', (label) => {
    it.each(['sessionId', 'teamId', 'core', '切走又切回', '卸载'])('确认期间%s 变化，原确认失效', async (change) => {
      const wrapper = mount(ContextView, { props: target });
      let accept!: (ok: boolean) => void;
      vi.mocked(confirmDialog).mockReturnValueOnce(new Promise((resolve) => { accept = resolve; }));
      await clickAction(wrapper, label);
      expect(confirmDialog).toHaveBeenCalledTimes(1);
      if (change === '卸载') {
        wrapper.unmount();
      } else if (change === '切走又切回') {
        await wrapper.setProps({ sessionId: 'another' });
        await wrapper.setProps(target);
      } else {
        await wrapper.setProps({ [change]: 'another' });
      }
      vi.mocked(sendCommand).mockClear(); // 切换本身会拉快照。
      accept(true);
      await flushPromises();
      expect(sendCommand).not.toHaveBeenCalled();
      if (change !== '卸载') wrapper.unmount();
    });
  });

  it('清理的第二次点击不能沿用上个会话的确认', async () => {
    const wrapper = mount(ContextView, { props: target });
    await wrapper.get('.ctx-clear').trigger('click');
    await wrapper.setProps({ sessionId: 'another' });
    expect(wrapper.get('.ctx-clear').text()).not.toContain('确认');
    vi.mocked(sendCommand).mockClear();
    await wrapper.get('.ctx-clear').trigger('click');
    expect(sendCommand).not.toHaveBeenCalled();
    wrapper.unmount();
  });
});
