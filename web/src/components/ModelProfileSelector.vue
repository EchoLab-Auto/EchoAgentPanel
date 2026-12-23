<script setup lang="ts">
//! 「跟随默认 / 指定供应商:模型」统一选择器。
//!
//! Agent 默认模型与会话级模型共用同一套供应商 / 模型两级选择逻辑；外层只负责
//! 把最终的引用字符串存到 Agent 或发送 `SetSessionApi`。避免两个入口各自维护
//! 一套选项推导，进而出现「选了 kimi 保存后丢掉 :k3」「多 Core 读错池」等漂移。

import { computed } from 'vue';
import NeumorphismSelect from '@echolab-auto/ui-frame/components/NeumorphismSelect';
import type { ApiProfileInfo } from '../protocol';
import { parseApiRef } from '../session-api';

const props = withDefaults(
  defineProps<{
    /** 空串 = 跟随默认；`供应商` 或 `供应商:模型` = 独立指定。 */
    modelValue?: string | null;
    profiles: ApiProfileInfo[];
    inheritLabel?: string;
    disabled?: boolean;
  }>(),
  {
    modelValue: '',
    inheritLabel: '跟随默认配置',
    disabled: false,
  },
);

const emit = defineEmits<{ 'update:modelValue': [value: string] }>();

const parsed = computed(() => parseApiRef(props.modelValue ?? ''));
const selectedProfile = computed(() =>
  props.profiles.find((profile) => profile.name === parsed.value.name),
);

const profileOptions = computed(() => {
  const options: Array<{ label: string; value: string }> = [
    { label: props.inheritLabel, value: '' },
  ];
  for (const profile of props.profiles) {
    const key = profile.api_key_set === false ? ' · 无 key' : '';
    options.push({
      label: `${profile.name}（${profile.provider}${key}）`,
      value: profile.name,
    });
  }
  // 悬空引用（被删 / 改名）仍要能显示出来，不能被渲染成空选择。
  if (parsed.value.name && !selectedProfile.value) {
    options.push({
      label: `${parsed.value.name}（当前供应商池中不可用）`,
      value: parsed.value.name,
    });
  }
  return options;
});

const modelOptions = computed(() => {
  const profile = selectedProfile.value;
  if (!profile) return [];
  const models = [...new Set([profile.model, ...(profile.models ?? [])].filter(Boolean))];
  return [
    {
      label: `跟随供应商默认${profile.model ? `（${profile.model}）` : ''}`,
      value: '',
    },
    ...models.map((model) => ({ label: model, value: model })),
  ];
});

function onProfileChange(value: unknown) {
  const next = String(value ?? '');
  // 重选当前供应商不丢 `:模型`（选项高亮按供应商名，值却是完整引用）。
  if (next === parsed.value.name) return;
  emit('update:modelValue', next);
}

function onModelChange(value: unknown) {
  const name = parsed.value.name;
  if (!name) return;
  const model = String(value ?? '');
  emit('update:modelValue', model ? `${name}:${model}` : name);
}
</script>

<template>
  <div class="model-profile-selector">
    <NeumorphismSelect
      :model-value="parsed.name"
      :options="profileOptions"
      :size="36"
      :disabled="disabled"
      @update:model-value="onProfileChange"
    />
    <NeumorphismSelect
      v-if="selectedProfile"
      class="model-profile-selector__model"
      :model-value="parsed.model"
      :options="modelOptions"
      :size="36"
      :disabled="disabled"
      @update:model-value="onModelChange"
    />
  </div>
</template>

<style scoped>
.model-profile-selector {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
</style>
