<script setup lang="ts">
//! 会话级模型选择器（「当前会话」卡片入口）。
//!
//! 选择器只维护草稿，点击「应用」后才向 Core 发送 `SetSessionApi` /
//! `ClearSessionApi`；不先改本地权威表。Core 回推 `SessionApiOverrides` 后
//! 各视图才更新——发送失败或 Core 拒绝时不会出现界面先斩后奏的假成功。
//!
//! 供应商池按**会话所属 Core** 读取（`profilesForCore`），多上游时不至于列出
//! 另一台机器的供应商。供应商与模型由统一 `ModelProfileSelector` 选择，
//! `kimi:k3` 这类指定型号不会因为重选供应商而丢失。

import { computed, ref } from 'vue';
import NeumorphismPopover from '@echolab-auto/ui-frame/components/NeumorphismPopover';
import NeumorphismButton from '@echolab-auto/ui-frame/components/NeumorphismButton';
import PanelIcon from './PanelIcon.vue';
import ModelProfileSelector from './ModelProfileSelector.vue';
import { sendCommand } from '../connection';
import { state } from '../store';
import {
  effectiveSessionApi,
  parseApiRef,
  profileMissing,
  profilesForCore,
  sessionApiPersistent,
  sessionOverrideOf,
} from '../session-api';

const props = defineProps<{
  /** 目标会话（当前正在看的那个）。 */
  sessionId: string;
  /** 会话归属人格（命令必须显式带 team_id：没有默认人格）。 */
  teamId: string | null;
  /** 会话归属 core（多上游时定向，否则命令可能落到别的节点）。 */
  core: string | null;
}>();

const effective = computed(() =>
  effectiveSessionApi(state, props.sessionId, props.teamId, props.core),
);

const open = ref(false);
const popRef = ref<{ hide: () => void } | null>(null);
const sendFailed = ref(false);

function close() {
  popRef.value?.hide();
  open.value = false;
}

const persistent = computed(() => sessionApiPersistent(props.sessionId));

const current = computed(() => sessionOverrideOf(state, props.sessionId, props.core) ?? '');
const explicitInherit = computed(
  () => current.value === '' && sessionOverrideOf(state, props.sessionId, props.core) === '',
);

const profiles = computed(() => profilesForCore(state, props.core));
const draft = ref(current.value);
const changed = computed(() => draft.value !== current.value);

function onVisibleChange(visible: boolean) {
  open.value = visible;
  if (visible) {
    draft.value = current.value;
    sendFailed.value = false;
  }
}

/** 提交草稿；清空 = 显式跟随（Core 存 `profile: None`，禁止旧文档值复活）。 */
function apply() {
  if (!props.teamId) {
    close();
    return;
  }
  if (!changed.value) {
    close();
    return;
  }
  const target = props.core ?? undefined;
  const ok = draft.value
    ? sendCommand(
        {
          SetSessionApi: {
            team_id: props.teamId,
            session_id: props.sessionId,
            profile: draft.value,
          },
        },
        target,
      )
    : sendCommand(
        { ClearSessionApi: { team_id: props.teamId, session_id: props.sessionId } },
        target,
      );
  if (!ok) {
    sendFailed.value = true;
    return;
  }
  sendFailed.value = false;
  close();
}

const triggerTitle = computed(() => {
  const { name, scope, label } = effective.value;
  const profile = name ? ` · profile「${name}」` : '';
  const missing = profileMissing(state, name, props.core)
    ? '（这台 Core 的供应商池里没有该 profile，实际回落顶层默认）'
    : '';
  const head = `当前会话模型：${label || '未知'}\n来源：${scope}${profile}${missing}`;
  return persistent.value
    ? `${head}\n点开可修改本会话模型（会写入该工作区对话）`
    : `${head}\n点开可修改本会话模型（由 Core 持久化，重启后仍生效）`;
});
</script>

<template>
  <NeumorphismPopover
    ref="popRef"
    position="auto"
    trigger="click"
    :width="300"
    class="api-picker"
    @visible-change="onVisibleChange"
  >
    <button type="button" class="api-picker__trigger" :title="triggerTitle" :aria-expanded="open">
      <span class="api-picker__caption">会话模型</span>
      <span class="api-picker__value">
        <span class="api-picker__label">{{ effective.label || '未知' }}</span>
        <span v-if="effective.name" class="api-picker__source">{{ effective.scope }}</span>
      </span>
      <PanelIcon :name="open ? 'chevron-down' : 'chevron-right'" size="xs" tone="muted" />
    </button>

    <template #content>
      <div class="api-picker__panel" role="dialog" aria-label="会话模型">
        <div class="api-picker__head">
          <span class="api-picker__title">本会话模型</span>
          <span class="api-picker__scope">{{ effective.scope }}</span>
        </div>

        <ModelProfileSelector
          v-model="draft"
          :profiles="profiles"
          inherit-label="跟随 Agent 默认"
        />

        <p class="api-picker__note">修改从下一轮对话开始生效，不影响正在执行的这一轮。</p>
        <p v-if="sendFailed" class="api-picker__error" role="alert">切换请求未发送，请检查连接后重试。</p>

        <div class="api-picker__actions">
          <NeumorphismButton variant="glass" :size="30" @click="close">取消</NeumorphismButton>
          <NeumorphismButton class="api-picker__apply" variant="primary" :size="30" :disabled="!changed" @click="apply">
            应用
          </NeumorphismButton>
        </div>

        <div class="api-picker__hint">
          <template v-if="explicitInherit">
            你已选择<b>跟随 Agent 默认</b>；即使对话里留有旧的 API 记录也不会被采用。
          </template>
          <template v-else-if="effective.hasOverride">
            本会话已独立指定<b>{{ parseApiRef(effective.name).name }}</b>；改 Agent/全局设置只影响未独立指定的会话。
          </template>
          <template v-else>
            当前用的是 Agent / 全局配置（本会话未单独设置）。
          </template>
          <span class="api-picker__hint-note">
            {{
              persistent
                ? '选择会写入 Core 并同步进该工作区对话，重启后仍生效。'
                : '选择由 Core 持久化（`echo-session-api`），重启后仍生效。'
            }}
          </span>
        </div>
      </div>
    </template>
  </NeumorphismPopover>
</template>

<style scoped>
.api-picker__trigger {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-width: 0;
  padding: 3px 4px;
  margin: 0 -4px;
  border: none;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--nm-text-primary);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.api-picker__trigger:hover {
  background: var(--panel-hover);
}
.api-picker__caption {
  flex: none;
  color: var(--nm-text-secondary);
  font-size: 11px;
}
.api-picker__value {
  display: flex;
  flex-direction: column;
  gap: 1px;
  flex: 1 1 auto;
  min-width: 0;
}
.api-picker__label {
  overflow: hidden;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.api-picker__source {
  overflow: hidden;
  color: var(--nm-text-secondary);
  font-size: 10px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.api-picker__panel {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  padding: 4px;
}
.api-picker__head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  padding: 2px 2px 6px;
  border-bottom: 1px solid var(--nm-border-subtle, rgba(128, 128, 128, 0.2));
}
.api-picker__title {
  font-size: 12px;
  font-weight: 700;
  color: var(--nm-text-primary);
}
.api-picker__scope {
  overflow: hidden;
  font-size: 11px;
  color: var(--nm-text-secondary);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.api-picker__note,
.api-picker__error {
  margin: 0;
  font-size: 10px;
  line-height: 1.5;
  color: var(--nm-text-secondary);
}
.api-picker__error {
  color: var(--nm-danger, #e05d5d);
}
.api-picker__actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
.api-picker__hint {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 6px 2px 2px;
  border-top: 1px solid var(--nm-border-subtle, rgba(128, 128, 128, 0.2));
  color: var(--nm-text-secondary);
  font-size: 10px;
  line-height: 1.5;
}
.api-picker__hint-note {
  color: var(--nm-text-secondary);
  opacity: 0.85;
}
</style>
