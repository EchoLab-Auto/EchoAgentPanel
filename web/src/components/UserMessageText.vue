<script setup lang="ts">
import { computed } from 'vue';

const props = defineProps<{ content: string }>();

// 仅解释消息中已有的占位，不依赖在线状态，也不推断令牌是否已写入。
const parts = computed(() => props.content.split(/【已隐藏:([^【】\r\n]+)】/u).map((part, index) => {
  if (index % 2 === 0) return { text: part, badge: false };
  const release = /^github-release:[0-9a-f]{32}$/.test(part);
  return { text: release ? 'GitHub 发布令牌·已脱敏' : '已脱敏', badge: true };
}));
</script>

<template>
  <template v-for="(part, index) in parts" :key="index">
    <span v-if="part.badge" class="redaction" role="note" :aria-label="part.text">{{ part.text }}</span>
    <template v-else>{{ part.text }}</template>
  </template>
</template>

<style scoped>
.redaction {
  display: inline-block;
  max-width: 100%;
  box-sizing: border-box;
  padding-inline: 0.45em;
  border: 1px solid currentColor;
  border-radius: 0.5em;
  font-size: 0.875em;
  line-height: 1.5;
}
</style>
