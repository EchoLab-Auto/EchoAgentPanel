<script setup lang="ts">
//! 通用实例管理面板（03b §2）：头部 + 实例切换 + 状态行 + 启停重启 +
//! 内嵌实例 UI 渲染器（S3 接入）。渲染器直接消费 `InstanceStatus.ui` 与
//! `instanceUiByKey[scopedKey(core, instance)]`，无 `ui` 的实例显示占位；
//! 实例切换以 `:key` 重挂渲染器、隔离节点局部态（03a §4.3）。本轮仍不挂载
//! （S5 才切 ChatView 挂载点）。
//!
//! 实例范围（03b §2.3-1）：列 `state.instances` 全部平台；`persona` 非空且
//! ≠ 当前 teamId 的条目不显示（别的 agent 的实例既不显示状态也不作为命令
//! 目标）；`persona` 为空 = 全局实例，始终显示。零噪音：无可见实例时打开
//! 面板不发任何命令。
//!
//! 命令路由：`core` 显式寻址（多上游）；缺省 null = 单上游，沿用
//! `resolveTargetCore` 的默认解析。启停重启的 pending 键为通用形式
//! `instance:<op>:<core>:<instance>`（03b §2.2）；渲染器动作由渲染器内部直发
//! `invokeInstanceOp`，本组件只透传其 op / op-result / warning 旁路通知。

import { computed, onMounted, ref, watch } from 'vue';
import NeumorphismButton from '@echolab-auto/ui-frame/components/NeumorphismButton';
import NeumorphismSegmented from '@echolab-auto/ui-frame/components/NeumorphismSegmented';
import NeumorphismStatusDot from '@echolab-auto/ui-frame/components/NeumorphismStatusDot';
import InstanceUiRenderer from './instance-ui/InstanceUiRenderer.vue';
import type { InstanceUiMeta, UiWarning } from './instance-ui/types';
import type { OpEmitPayload, OpResultEmitPayload } from './instance-ui/useInstanceOp';
import { state } from '../store';
import { ownsInstanceUi } from '../extensions/registry';
import { sendCommand, sendPending } from '../connection';
import { scopedKey } from '../keys';
import { instanceStatusView } from '../composables/useInstanceStatusView';

const props = defineProps<{
  /** 当前智能体 id（persona 过滤：别的 agent 的实例不进面板）。 */
  teamId?: string | null;
  /** 目标 core（多上游显式寻址；null/缺省 = 单上游，走 resolveTargetCore）。 */
  core?: string | null;
}>();

/** 渲染器旁路通知透传（03a §1.3）：命令由渲染器内部直发，本组件只转发
 *  观测事件（S5 挂载方无需订阅即可工作）。 */
const emit = defineEmits<{
  op: [payload: OpEmitPayload];
  'op-result': [payload: OpResultEmitPayload];
  warning: [payload: UiWarning];
}>();

// ── 实例列表与选中──

/** 可见实例：persona 为空 = 全局实例；persona 非空只认当前 teamId。 */
const visibleInstances = computed(() =>
  state.instances.filter((a) => {
    if (a.persona && a.persona !== props.teamId) return false;
    return !a.platform || !ownsInstanceUi(`echo-agent.instance.${a.platform}`);
  }),
);

/** 当前面板正在配置的实例名（默认第一个；实例消失时自动回退）。 */
const activeInstanceName = ref('');
const visibleNames = computed(() => visibleInstances.value.map((a) => a.name));
const activeAdapter = computed(
  () =>
    visibleInstances.value.find((a) => a.name === activeInstanceName.value) ??
    visibleInstances.value[0] ??
    null,
);
const activeName = computed(() => activeAdapter.value?.name ?? '');

watch(
  visibleNames,
  (names) => {
    if (!names.includes(activeInstanceName.value)) {
      activeInstanceName.value = names[0] ?? '';
    }
  },
  { immediate: true },
);

/** 多实例时才显示实例切换（单实例零变化）。 */
const multiInstance = computed(() => visibleInstances.value.length > 1);

/** 选择器选项文本 = display_name + persona 标签（无 persona 的全局实例只显示名字）。 */
const instanceOptions = computed(() =>
  visibleInstances.value.map((a) => ({
    label: a.persona ? `${a.display_name || a.name}（${a.persona}）` : a.display_name || a.name,
    value: a.name,
  })),
);

/** 状态行（状态点/文案与 ConnectionStatusCard 共用计算，03b S1）。 */
const rows = computed(() =>
  visibleInstances.value.map((instance) => ({ instance, view: instanceStatusView(instance) })),
);

// ── 管理界面渲染器接线（S3；03a §4.1/§4.4）──

/** 能力门控（03b §2.3-4）：`ui` 存在才挂渲染器；否则显示占位文案。 */
const hasUi = computed(() => activeAdapter.value?.ui != null);

/** 状态文档 = `instanceUiByKey[scopedKey(core, instance)]`；null/非对象 =
 *  尚未收到 InstanceState（渲染器按 null 态显示 skeleton，03a §2.0）。 */
const activeUiState = computed<Record<string, unknown> | null>(() => {
  const instance = activeAdapter.value;
  if (!instance) return null;
  const doc = state.instanceUiByKey[scopedKey(props.core, instance.name)];
  return typeof doc === 'object' && doc !== null ? (doc as Record<string, unknown>) : null;
});

/** 渲染器元信息（03a §1.2；来自 InstanceStatus）：core/instance 决定命令
 *  路由与 pending 键（03a §4.2）。 */
const rendererMeta = computed<InstanceUiMeta>(() => {
  const instance = activeAdapter.value;
  return {
    core: props.core ?? null,
    instance: instance?.name ?? '',
    displayName: instance?.display_name,
    running: instance?.running ?? false,
    connected: instance?.connected ?? false,
  };
});

// ── 命令 ──

/** 刷新 = 重新请求实例列表（`RequestInstanceStatus` → `InstanceList` 事件）；
 *  状态文档由 `InstanceState` 推送，无需主动拉（03b §2.3-5）。 */
function refresh(): void {
  if (!state.connected) return;
  sendCommand('RequestInstanceStatus', props.core ?? undefined);
}

// 挂载/重连即拉一次列表——但**无可见实例时不发**（零噪音：不因打开面板
// 触发必被 Core 拒绝的请求；原「零噪音」语义保留）。
onMounted(() => {
  if (visibleInstances.value.length) refresh();
});
watch(
  () => state.connected,
  (connected) => {
    if (connected && visibleInstances.value.length) refresh();
  },
);

type InstanceOpKind = 'start' | 'stop' | 'restart';

/** 通用 pending 键（03b §2.2）：`instance:<op>:<core>:<instance>`（core=null → 空段）。 */
function instanceOpPendingKey(op: InstanceOpKind, name: string): string {
  return `instance:${op}:${props.core ?? ''}:${name}`;
}

/** 启停重启：命令已中立（Start/Stop/RestartInstance），pending 键通用化。 */
function runInstanceOp(op: InstanceOpKind, name: string): void {
  const command =
    op === 'restart'
      ? { RestartInstance: { name } }
      : op === 'start'
        ? { StartInstance: { name } }
        : { StopInstance: { name } };
  sendPending(command, instanceOpPendingKey(op, name), props.core ?? undefined);
}
</script>

<template>
  <div class="instance-panel">
    <!-- 头部：标题 + 刷新（P1：刷新 = 重新请求实例列表） -->
    <div class="ap-head">
      <div class="ap-head__text">
        <h2>实例管理</h2>
        <p class="ap-head__sub">连接状态 · 启停控制 · 管理界面</p>
      </div>
      <NeumorphismButton
        :size="32"
        variant="glass"
        :disabled="!state.connected"
        @click="refresh"
      >
        刷新
      </NeumorphismButton>
    </div>

    <!-- 多实例选择器（≥2 个可见实例才显示） -->
    <div v-if="multiInstance" class="ap-section">
      <div class="ap-section__head">
        <h3>实例选择</h3>
        <span class="ap-section__hint">每个实例独立寻址，可分别启停与配置</span>
      </div>
      <NeumorphismSegmented
        :model-value="activeName"
        :options="instanceOptions"
        @change="(v) => (activeInstanceName = String(v))"
      />
    </div>

    <!-- 无可见实例空态：不显示别的 agent 的实例，也不发任何命令 -->
    <p v-if="visibleInstances.length === 0" class="muted ap-empty">
      （当前智能体没有实例{{ props.teamId ? `：${props.teamId}` : '' }}——Core 侧需为该智能体启用
      对应平台的「实例」模块并完成实例分配）
    </p>

    <!-- 实例状态行（仅可见实例） -->
    <div v-for="row in rows" :key="row.instance.name" class="instance-row">
      <NeumorphismStatusDot :status="row.view.dot" :size="8" />
      <span class="instance-row__name">{{ row.instance.display_name || row.instance.name }}</span>
      <span v-if="row.instance.self_id" class="instance-row__id">{{ row.instance.self_id }}</span>
      <span class="instance-row__state" :class="`is-${row.view.dot}`">
        {{ row.view.stateText }}
      </span>
      <span class="instance-row__actions">
        <NeumorphismButton
          :size="32"
          variant="glass"
          :disabled="!state.connected"
          @click="runInstanceOp(row.instance.running ? 'stop' : 'start', row.instance.name)"
        >
          {{ row.instance.running ? '停止' : '启动' }}
        </NeumorphismButton>
        <NeumorphismButton
          :size="32"
          variant="glass"
          :disabled="!state.connected"
          @click="runInstanceOp('restart', row.instance.name)"
        >
          重启
        </NeumorphismButton>
      </span>
    </div>

    <!-- 管理界面（S3）：有 ui → 内嵌渲染器（key = scopedKey(core, instance)，
         切换实例强制重挂、隔离节点局部态 03a §4.3）；无 ui → 占位（03b §2.3-3） -->
    <div v-if="activeAdapter" class="ap-renderer">
      <InstanceUiRenderer
        v-if="hasUi"
        :key="scopedKey(props.core, activeAdapter.name)"
        :descriptor="activeAdapter.ui"
        :state="activeUiState"
        :meta="rendererMeta"
        :disabled="!state.connected"
        @op="(p) => emit('op', p)"
        @op-result="(p) => emit('op-result', p)"
        @warning="(p) => emit('warning', p)"
      />
      <p v-else class="muted ap-renderer__placeholder">该实例未提供管理界面</p>
    </div>
  </div>
</template>

<style scoped>
.instance-panel {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

/* ── 头部 ── */
.ap-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.ap-head__text { min-width: 0; }
.ap-head h2 {
  margin: 0;
  font-size: 15px;
  font-weight: 700;
  letter-spacing: 0.01em;
}
.ap-head__sub {
  margin: 2px 0 0;
  font-size: 11px;
  color: var(--nm-text-secondary);
}

/* ── 实例切换 ── */
.ap-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.ap-section__head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
}
.ap-section h3 {
  margin: 0;
  font-size: 12px;
  font-weight: 700;
  color: var(--nm-text-secondary);
  text-transform: uppercase;
  letter-spacing: 0.04em;
}
.ap-section__hint { font-size: 11px; color: var(--nm-text-secondary); }

.ap-empty { margin: 0; font-size: 12px; line-height: 1.5; }

/* ── 实例状态行 ── */
.instance-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 12px;
  border: 1px solid var(--nm-border-color);
  border-radius: 12px;
  background: var(--nm-surface-raised);
}
.instance-row__name {
  font-weight: 600;
  font-size: 13px;
}
.instance-row__id {
  font-family: var(--nm-font-mono, monospace);
  font-size: 11px;
  color: var(--nm-text-secondary);
}
.instance-row__state {
  margin-left: auto;
  font-size: 11px;
  font-weight: 600;
  padding: 2px 8px;
  border-radius: 999px;
}
.instance-row__state.is-online {
  color: var(--panel-ok);
  background: color-mix(in srgb, var(--panel-ok) 12%, transparent);
}
.instance-row__state.is-connecting {
  color: var(--panel-warn);
  background: color-mix(in srgb, var(--panel-warn) 12%, transparent);
}
.instance-row__state.is-offline {
  color: var(--nm-text-secondary);
  background: var(--panel-hover);
}
.instance-row__actions { display: flex; gap: 6px; }

/* ── 管理界面渲染器（S3） ── */
.ap-renderer { display: flex; flex-direction: column; gap: 8px; }
.ap-renderer__placeholder { margin: 0; font-size: 12px; }
</style>
