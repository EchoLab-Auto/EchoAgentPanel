import { mount } from '@vue/test-utils';
import { beforeEach, expect, it, vi } from 'vitest';
import { state } from '../../store';
import { cannotDisableAll } from '../../capability-selection';
import SettingsView from '../SettingsView.vue';
import AgentConfigModal from '../AgentConfigModal.vue';

const sendCommand = vi.hoisted(() => vi.fn((_cmd: unknown) => true));
vi.mock('../../connection', () => ({
  sendCommand,
  sendPending: vi.fn(),
  panelFetch: vi.fn(async () => ({ ok: false, json: async () => [] })),
}));
vi.mock('@echolab-auto/ui-frame/composables/useToast', () => ({
  useToast: () => ({ addToast: vi.fn() }),
}));

beforeEach(() => {
  sendCommand.mockClear();
  state.activeRegion = '';
  state.modules = [];
  state.teams = [{
    id: 'worker', name: 'worker', enabled: true, description: '', system_prompt: '',
    enabled_modules: [], enabled_tools: ['a'], enabled_skills: [], disabled_tools: ['old'],
    disabled_skills: [], system_skills: [], available_modules: [], available_tools: [],
  }] as never;
  state.tools = ['a', 'b'].map((name) => ({ name, description: '', package: name, enabled: true })) as never;
  state.skills = [{ name: 'x', package: 'a', description: '' }, { name: 'y', description: '' }] as never;
});

const original = { enabled_tools: ['a'], enabled_skills: [], disabled_tools: ['old'] };

it('弹层拒绝取消最后一个工具组，复选框复位且保存不放宽', async () => {
  const wrapper = mount(AgentConfigModal, { props: { team: state.teams[0] } });
  const input = () => wrapper.get('.agent-config__pkg-head input[type="checkbox"]');
  await input().setValue(false);
  expect(wrapper.text()).toContain(cannotDisableAll);
  expect((input().element as HTMLInputElement).checked).toBe(true);
  await wrapper.findAll('button').find((b) => b.text().trim() === '保存')!.trigger('click');
  expect(sendCommand.mock.calls[0][0]).toMatchObject({ SaveTeam: original });
  wrapper.unmount();
});

it('设置页拒绝会清空工具名单的包操作，技能也不改变', async () => {
  const wrapper = mount(SettingsView);
  await wrapper.findAll('.caps-nav-item').find((n) => n.text().includes('智能体'))!.trigger('click');
  await wrapper.findAll('.caps-list-item').find((n) => n.text().includes('worker'))!.trigger('click');
  await wrapper.findAll('.nm-collapse__trigger')[2].trigger('click');
  const input = () => wrapper.findAll('.nm-collapse__panel')[2].get('.caps-tool-group__head input');
  await input().setValue(false);
  expect(wrapper.text()).toContain(cannotDisableAll);
  expect((input().element as HTMLInputElement).checked).toBe(true);
  await wrapper.findAll('button').find((b) => b.text().trim() === '保存')!.trigger('click');
  expect(sendCommand.mock.calls[0][0]).toMatchObject({ SaveTeam: original });
  wrapper.unmount();
});
