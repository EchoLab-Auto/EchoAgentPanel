import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, ref } from 'vue';
import {
  __resetPanelExtensionsForTest,
  beforeSessionPick,
  overlayId,
  ownsInstanceUi,
  panelEntryActions,
  panelInlineTool,
  panelOverlays,
  panelRailCardIds,
  panelRailCards,
  registerPanelExtension,
  setupPanelExtensions,
  teamLanding,
} from '../extensions/registry';

const component = defineComponent({ template: '<div />' });

describe('Panel UI 扩展注册表', () => {
  beforeEach(() => __resetPanelExtensionsForTest());
  afterEach(() => __resetPanelExtensionsForTest());

  it('默认没有业务入口、覆盖层卡片或会话落点', () => {
    expect(panelEntryActions({ teamId: 'alix', sessionId: 'local:tui::local_user', core: null })).toEqual([]);
    expect(panelRailCards('alix')).toEqual([]);
    expect(teamLanding('alix')).toBeNull();
  });

  it('独立实例入口按平台接管，不影响其它模块或未加载的扩展', () => {
    const id = 'echo-agent.instance.demo';
    expect(ownsInstanceUi(id)).toBe(false);
    registerPanelExtension({
      id, instancePlatform: 'demo',
      entries: [{ id: 'manage', label: '示例', icon: 'message', when: () => true }],
      overlays: [{ id: 'manage', label: '示例', component }],
    });
    expect(ownsInstanceUi(id)).toBe(true);
    expect(ownsInstanceUi('echo-agent.instance.other')).toBe(false);
    expect(panelEntryActions({ teamId: 'a', sessionId: 's', core: null })).toHaveLength(1);
  });

  it('扩展使用隔离 id 注入入口、卡片和应用钩子', () => {
    const beforePick = vi.fn();
    registerPanelExtension({
      id: 'example.module',
      railCardSlots: ['summary'],
      entries: [{ id: 'manage', label: '示例', icon: 'folder', when: ({ teamId }) => teamId === 'alix' }],
      railCards: () => [{ id: 'summary', title: '摘要', component }],
      hooks: {
        beforeSessionPick: beforePick,
        teamLanding: (teamId) => teamId === 'alix' ? 'example:session' : null,
      },
    });
    const context = { teamId: 'alix', sessionId: 'local:tui::local_user', core: null };
    expect(panelEntryActions(context)[0].overlayId).toBe('extension:example.module:manage');
    expect(panelEntryActions({ ...context, teamId: 'other' })).toEqual([]);
    expect(panelRailCards('alix')[0].id).toBe('extension:example.module:summary');
    expect(panelRailCardIds()).toEqual(['extension:example.module:summary']);
    expect(teamLanding('alix')).toBe('example:session');

    setupPanelExtensions({
      teamId: ref('alix'), sessionId: ref('local:tui::local_user'), core: ref(null),
      selectSession: vi.fn(), setSession: vi.fn(), syncTeamCore: vi.fn(),
    });
    beforeSessionPick('example:session');
    expect(beforePick).toHaveBeenCalledOnce();
  });

  it('覆盖面板可声明 padded: false（自带标题栏 + 滚动区的内容要贴边）', () => {
    registerPanelExtension({
      id: 'example.module',
      // 只有 overlay，没有 entry：覆盖面板允许"没有入口行按钮"（由卡片等
      // 业务位置打开，例如提交图必须知道看哪个仓库）。
      overlays: [
        { id: 'list', label: '列表面板', component },
        { id: 'canvas', label: '画布面板', component, padded: false },
      ],
    });
    const overlays = panelOverlays();
    expect(overlays.map((item) => item.overlayId)).toEqual([
      overlayId('example.module', 'list'),
      overlayId('example.module', 'canvas'),
    ]);
    // 缺省 = 由壳加 18px（未声明时 undefined，渲染侧按 `!== false` 取值）
    expect(overlays[0].overlay.padded).toBeUndefined();
    expect(overlays[1].overlay.padded).toBe(false);
  });

  it('入口按钮与覆盖面板是两个独立注册面（有 overlay 不必有 entry）', () => {
    registerPanelExtension({
      id: 'example.module',
      overlays: [{ id: 'hidden', label: '隐藏面板', component }],
    });
    const context = { teamId: 'alix', sessionId: 'local:tui::local_user', core: null };
    expect(panelEntryActions(context)).toEqual([]);
    expect(panelOverlays()).toHaveLength(1);
  });

  it('对话内嵌卡片：inlineTools 认领工具调用（第一个认领的赢）', () => {
    registerPanelExtension({
      id: 'example.ask',
      inlineTools: [
        {
          id: 'broken',
          matches: () => {
            throw new Error('boom');
          },
          component,
        },
        { id: 'ask', matches: (tool) => tool.name === 'ask_me', component },
      ],
    });
    expect(panelInlineTool({ name: 'other_tool' })).toBeNull();
    const hit = panelInlineTool({ name: 'ask_me', status: 'running', input: '{}' });
    expect(hit?.extensionId).toBe('example.ask');
    expect(hit?.renderer.id).toBe('ask');
    expect(hit?.renderer.component).toBe(component);
    // 第一个扩展认领后不再问后面的
    registerPanelExtension({
      id: 'example.ask2',
      inlineTools: [{ id: 'ask', matches: () => true, component }],
    });
    expect(panelInlineTool({ name: 'ask_me' })?.extensionId).toBe('example.ask');
    expect(panelInlineTool({ name: 'something_else' })?.extensionId).toBe('example.ask2');
  });

  it('拒绝重复或非法扩展 id', () => {
    registerPanelExtension({ id: 'example.module' });
    expect(() => registerPanelExtension({ id: 'example.module' })).toThrow('duplicate');
    expect(() => registerPanelExtension({ id: 'bad id' })).toThrow('invalid');
  });
});
