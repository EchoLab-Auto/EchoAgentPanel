import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import NeumorphismSwitch from '@echolab-auto/ui-frame/components/NeumorphismSwitch';
import SkillEditorForm from '../SkillEditorForm.vue';

function render(editing = false) {
  return mount(SkillEditorForm, {
    props: {
      editing, dirty: false, name: editing ? 'coding' : '  ', description: '',
      keywords: '', category: '', always: false, system: false, content: '',
    },
  });
}

describe('SkillEditorForm', () => {
  it('新建时名称可填，空白名称不可保存，保存只通知父页', async () => {
    const wrapper = render();
    const name = wrapper.get('input');
    const save = wrapper.findAll('.form-actions button')[1];
    expect(name.attributes('disabled')).toBeUndefined();
    expect(save.attributes('disabled')).toBeDefined();
    await name.setValue(' demo ');
    expect(wrapper.emitted('update:name')).toEqual([[' demo ']]);
    await wrapper.setProps({ name: ' demo ' });
    expect(save.attributes('disabled')).toBeUndefined();
    await save.trigger('click');
    expect(wrapper.emitted('save')).toEqual([[]]);
  });

  it('编辑锁定名称，其他字段原样上报，触发词和正文不预处理', async () => {
    const wrapper = render(true);
    const inputs = wrapper.findAll('input');
    expect(inputs[0].attributes('disabled')).toBeDefined();
    await inputs[1].setValue(' 描述 ');
    await inputs[2].setValue('甲，乙, ');
    await inputs[3].setValue('分类');
    await wrapper.get('textarea').setValue('# 示例\n');
    const switches = wrapper.findAllComponents(NeumorphismSwitch);
    switches[0].vm.$emit('update:modelValue', true);
    expect(wrapper.emitted('update:system')).toBeUndefined();
    switches[1].vm.$emit('update:modelValue', true);
    expect(wrapper.emitted('update:description')).toEqual([[' 描述 ']]);
    expect(wrapper.emitted('update:keywords')).toEqual([['甲，乙, ']]);
    expect(wrapper.emitted('update:category')).toEqual([['分类']]);
    expect(wrapper.emitted('update:content')).toEqual([['# 示例\n']]);
    expect(wrapper.emitted('update:always')).toEqual([[true]]);
    expect(wrapper.emitted('update:system')).toEqual([[true]]);
  });

  it('跟随父页草稿与脏状态，放弃不触发保存', async () => {
    const wrapper = render(true);
    expect(wrapper.text()).toContain('无更改');
    await wrapper.setProps({ dirty: true, content: '草稿' });
    expect(wrapper.get('.form-actions__state--dirty').text()).toContain('未保存');
    expect(wrapper.get('textarea').element.value).toBe('草稿');
    await wrapper.get('.form-actions button').trigger('click');
    expect(wrapper.emitted('cancel')).toEqual([[]]);
    expect(wrapper.emitted('save')).toBeUndefined();
  });
});
