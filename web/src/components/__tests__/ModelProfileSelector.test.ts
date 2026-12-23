//! 统一「供应商 + 模型」选择器契约。

import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import ModelProfileSelector from '../ModelProfileSelector.vue';

const profiles = [
  {
    name: 'kimi',
    provider: 'moonshot',
    model: 'k3',
    models: ['k3', 'k3.1-pro'],
    base_url: '',
    api_key_set: true,
    thinking: 'disabled',
    reasoning_effort: 'max',
    proxy: 'auto',
  },
  {
    name: 'deepseek',
    provider: 'deepseek',
    model: 'deepseek-v4-flash',
    models: [],
    base_url: '',
    api_key_set: true,
    thinking: 'disabled',
    reasoning_effort: 'max',
    proxy: 'auto',
  },
] as never;

function mountSelector(value: string) {
  return mount(ModelProfileSelector, {
    props: { modelValue: value, profiles, inheritLabel: '跟随默认' },
  });
}

function selects(wrapper: ReturnType<typeof mountSelector>) {
  return wrapper.findAllComponents({ name: 'NeumorphismSelect' });
}

function lastEmitted(wrapper: ReturnType<typeof mountSelector>): string | undefined {
  const events = wrapper.emitted('update:modelValue') as string[][] | undefined;
  return events?.[events.length - 1]?.[0];
}

describe('ModelProfileSelector', () => {
  it('供应商与模型两级选择；指定型号生成 供应商:模型 引用', async () => {
    const wrapper = mountSelector('kimi');
    const [profileSelect, modelSelect] = selects(wrapper);
    expect(profileSelect!.props('modelValue')).toBe('kimi');
    expect(modelSelect!.props('modelValue')).toBe('');
    await modelSelect!.vm.$emit('update:modelValue', 'k3.1-pro');
    expect(lastEmitted(wrapper)).toBe('kimi:k3.1-pro');
  });

  it('回显已有 供应商:模型 引用，并保留型号', () => {
    const wrapper = mountSelector('kimi:k3.1-pro');
    const [profileSelect, modelSelect] = selects(wrapper);
    expect(profileSelect!.props('modelValue')).toBe('kimi');
    expect(modelSelect!.props('modelValue')).toBe('k3.1-pro');
  });

  it('重选当前供应商不丢型号（不能发出裸供应商覆盖掉 :模型）', async () => {
    const wrapper = mountSelector('kimi:k3.1-pro');
    const [profileSelect] = selects(wrapper);
    await profileSelect!.vm.$emit('update:modelValue', 'kimi');
    expect(wrapper.emitted('update:modelValue')).toBeUndefined();
  });

  it('切换供应商丢掉旧型号（旧型号对新供应商无意义）', async () => {
    const wrapper = mountSelector('kimi:k3.1-pro');
    const [profileSelect] = selects(wrapper);
    await profileSelect!.vm.$emit('update:modelValue', 'deepseek');
    expect(lastEmitted(wrapper)).toBe('deepseek');
  });

  it('选择跟随默认 → 空串', async () => {
    const wrapper = mountSelector('kimi:k3.1-pro');
    const [profileSelect] = selects(wrapper);
    await profileSelect!.vm.$emit('update:modelValue', '');
    expect(lastEmitted(wrapper)).toBe('');
  });
});
