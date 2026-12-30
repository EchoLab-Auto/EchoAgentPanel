import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import { expect, it, vi } from 'vitest';
import NeumorphismCheckbox from '@echolab-auto/ui-frame/components/NeumorphismCheckbox';
import SettingsView from '../../SettingsView.vue';
import CoreConnectionsSettings from '../CoreConnectionsSettings.vue';
import { state } from '../../../store';

vi.mock('../../../connection', () => ({ sendCommand: vi.fn(), sendPending: vi.fn() }));

it('Core 连接：开关立即保存，切换分类后回显，联邦区接收最新会话', async () => {
  const key = 'echo-failover-enable';
  const stored = localStorage.getItem(key);
  const initial = state.failoverEnabled;
  const wrapper = mount(SettingsView, {
    props: { activeSessionId: 's1', activeTeamId: 't1' },
    global: { stubs: {
      ApiSettings: true,
      UpstreamsSettings: true,
      FederationSettings: {
        props: ['activeSessionId', 'activeTeamId'],
        template: '<div class="fed">{{ activeSessionId }}:{{ activeTeamId }}</div>',
      },
    } },
  });
  const select = (label: string) => wrapper.findAll('.caps-nav-item')
    .find(n => n.text().includes(label))!.trigger('click');
  const toggle = () => wrapper.getComponent(CoreConnectionsSettings).getComponent(NeumorphismCheckbox);
  try {
    await select('Core 连接');
    expect(wrapper.get('.fed').text()).toBe('s1:t1');
    await wrapper.setProps({ activeSessionId: 's2', activeTeamId: 't2' });
    expect(wrapper.get('.fed').text()).toBe('s2:t2');
    toggle().vm.$emit('update:modelValue', !initial);
    await nextTick();
    expect(toggle().props('modelValue')).toBe(!initial);
    expect(localStorage.getItem(key)).toBe(initial ? '0' : '1');
    await select('技能');
    expect(wrapper.findComponent(CoreConnectionsSettings).exists()).toBe(false);
    await select('Core 连接');
    expect(toggle().props('modelValue')).toBe(!initial);
  } finally {
    wrapper.unmount();
    // 默认 API 页的动态导入可能仍在进行；卸载不会取消已发出的 import。
    await vi.dynamicImportSettled();
    state.failoverEnabled = initial;
    if (stored === null) localStorage.removeItem(key);
    else localStorage.setItem(key, stored);
  }
});
