<script setup lang="ts">
import NeumorphismButton from '@echolab-auto/ui-frame/components/NeumorphismButton';
import NeumorphismInput from '@echolab-auto/ui-frame/components/NeumorphismInput';
import NeumorphismSwitch from '@echolab-auto/ui-frame/components/NeumorphismSwitch';
import NeumorphismTextarea from '@echolab-auto/ui-frame/components/NeumorphismTextarea';

defineProps<{ editing: boolean; dirty: boolean }>();
const emit = defineEmits<{ save: []; cancel: [] }>();

// 草稿由父页持有，切换选择和返回时统一使用父页的快照判脏。
const formName = defineModel<string>('name', { required: true });
const formDescription = defineModel<string>('description', { required: true });
const formKeywords = defineModel<string>('keywords', { required: true });
const formCategory = defineModel<string>('category', { required: true });
const formAlways = defineModel<boolean>('always', { required: true });
const formSystem = defineModel<boolean>('system', { required: true });
const formContent = defineModel<string>('content', { required: true });
</script>

<template>
  <div class="caps-form">
    <label>名称（目录名 key）</label>
    <NeumorphismInput
      v-model="formName"
      :disabled="editing"
      placeholder="my-skill"
    />
    <label>描述</label>
    <NeumorphismInput v-model="formDescription" placeholder="技能功能描述" />
    <label>触发词（逗号分隔）</label>
    <NeumorphismInput v-model="formKeywords" placeholder="搜索, 查一下" />
    <label>分类</label>
    <NeumorphismInput v-model="formCategory" placeholder="信息检索" />
    <div class="detail-field">
      <span>常驻（总是注入）</span>
      <NeumorphismSwitch v-model="formAlways" :size="24" />
    </div>
    <div class="detail-field">
      <span>系统提示词（注入 base 区，可插拔身份/规则层）</span>
      <NeumorphismSwitch v-model="formSystem" :size="24" />
    </div>
    <label>内容（Markdown 正文）</label>
    <NeumorphismTextarea
      v-model="formContent"
      rows="12"
      auto-resize
      placeholder="# 技能说明…"
    />
    <!-- 吸底操作条：保存状态可见（未保存改动 / 已同步） -->
    <div class="form-actions form-actions--sticky">
      <span class="form-actions__state" :class="{ 'form-actions__state--dirty': dirty }">
        {{ dirty ? '● 有未保存的更改' : '○ 无更改' }}
      </span>
      <NeumorphismButton :size="32" variant="glass" @click="emit('cancel')">放弃更改</NeumorphismButton>
      <NeumorphismButton :size="32" variant="primary" :disabled="!formName.trim()" @click="emit('save')">
        保存
      </NeumorphismButton>
    </div>
  </div>
</template>

<style scoped>
/* 字段组节奏：label 与自己的控件贴 4px（容器的 gap），字段与字段之间再由 label
   的 margin-top 补 8px —— 于是"控件 → 下一个 label"是 12px，
   一眼能看出"这几个控件属于上面那个标签"。原先统一 gap:8px，
   label 与控件同距，8 个字段读成 16 个等距行，没有组的边界。 */
.caps-form {
  display: flex;
  flex-direction: column;
  gap: var(--panel-space-4);
}
.caps-form > label {
  margin-top: var(--panel-space-8);
}
.caps-form > label:first-child {
  margin-top: 0;
}
.caps-form label {
  font-size: 12px;
  opacity: 0.85;
}
.detail-field {
  display: flex;
  align-items: center;
  gap: 12px;
}
/* 编辑表单吸底操作条（脏状态可见） */
.form-actions--sticky {
  display: flex;
  gap: var(--panel-space-8);
  position: sticky;
  bottom: calc(-1 * var(--pane-pad-y, 14px));
  align-items: center;
  justify-content: flex-end;
  padding: 8px 0;
  margin-top: 8px;
  border-top: 1px solid var(--nm-border-color, rgba(255, 255, 255, 0.06));
}
.form-actions__state {
  margin-right: auto;
  font-size: 12px;
  color: var(--nm-text-placeholder, #888);
}
.form-actions__state--dirty {
  color: var(--panel-warn);
}

@media (max-width: 767.98px), (pointer: coarse) and (max-height: 520px) {
  .form-actions {
    flex-wrap: wrap;
    row-gap: 6px;
  }
}
</style>
