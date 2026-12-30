<script setup lang="ts">
import NeumorphismCheckbox from '@echolab-auto/ui-frame/components/NeumorphismCheckbox';
import { failoverEnabled, setFailoverEnabled } from '../../failover';
</script>

<template>
  <div class="caps-detail-pane">
    <!-- 失效转移（P3）：主节点连续离线时是否自动切到在线候选节点。
         语义是**换节点、换会话**——旧节点上的会话不可达（它恢复后仍在，
         不会自动切回）。 -->
    <div class="caps-toggle-row">
      <div>
        <div class="caps-toggle-row__label">主节点失联时自动切换到在线节点</div>
        <div class="caps-toggle-row__desc">连续离线约 24s 后切换；旧节点上的会话暂不可达（恢复后仍在，不自动切回）</div>
      </div>
      <NeumorphismCheckbox
        :model-value="failoverEnabled()"
        @update:model-value="setFailoverEnabled($event)"
      />
    </div>
    <slot name="upstreams" />
    <slot name="divider" />
    <slot name="federation" />
  </div>
</template>

<style scoped>
/* 失效转移开关行（P3）：与上游列表同宽的设置行，不占视觉层级。
   配色一律走 --nm-* 语义令牌。原先引的是 `--surface-2` / `--text-1` /
   `--text-3` 三个**全库从未定义**的名字（tokens.css 415 个令牌里没有它们），
   于是 fallback 恒定生效：亮色主题恰好正常，暗色主题下这块变成浅灰底
   (#eceef3) + 深色字，而周围全是 --nm-* 暗色阶 —— 全页最扎眼的一处主题失效。 */
.caps-toggle-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--panel-space-12);
  padding: var(--panel-space-10) var(--panel-space-16);
  margin-bottom: var(--panel-space-12);
  border-radius: var(--panel-radius-lg);
  background: color-mix(in srgb, var(--nm-text-primary) 5%, transparent);
}
.caps-toggle-row__label {
  font-size: 13px;
  font-weight: 600;
  color: var(--nm-text-primary);
}
.caps-toggle-row__desc {
  margin-top: var(--panel-space-2);
  font-size: 12px;
  color: var(--nm-text-secondary);
}
</style>
