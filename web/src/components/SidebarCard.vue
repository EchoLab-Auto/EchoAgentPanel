<script setup lang="ts">
//! 侧边栏通用折叠卡片：标题 + 折叠箭头 + 可选数量徽标 + 内容插槽。
//! 卡片壳用 ui-frame 的 NeumorphismCard（凸起、悬浮于页面背景）。

import NeumorphismCard from '@echolab-auto/ui-frame/components/NeumorphismCard';
import PanelIcon from './PanelIcon.vue';

defineProps<{
  title: string;
  open: boolean;
  count?: number;
  countTitle?: string;
}>();

const emit = defineEmits<{ toggle: [] }>();
</script>

<template>
  <NeumorphismCard :elevation="2" :radius="24" hoverable no-padding class="sidebar-card">
    <template #header>
      <div class="sidebar-card-head" @click="emit('toggle')">
        <span class="sidebar-card-title">
          {{ title }}
          <span v-if="count && count > 0" class="branch-tab-count" :title="countTitle">
            {{ count }}
          </span>
        </span>
        <!-- 折叠指示改用注册表语义（原来用 ▾ / ▸ 两个符号字符）：
             符号不在 §8 的任何一档里，字号跟着容器走，各处的粗细也不一致。 -->
        <PanelIcon
          class="sidebar-card-caret"
          :name="open ? 'chevron-down' : 'chevron-right'"
          :size="12"
        />
      </div>
    </template>
    <div v-show="open" class="sidebar-card-body">
      <slot />
    </div>
  </NeumorphismCard>
</template>
