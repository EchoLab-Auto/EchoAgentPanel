<script setup lang="ts">
//! 凭证索取弹层（`CredentialRequested` → 用户填写 → `SubmitCredential`）。
//!
//! ## 这个组件存在的原因
//!
//! 有些功能需要用户**自己的登录态**（抓第三方站点内容、访问自建服务），而这
//! 类凭证不能塞进配置文件：配置会被人看一眼、会被备份带走、会在贴到聊天里
//! 排查问题时泄漏。所以走"临时索取"：Core 发来一份带指引的请求，用户填完
//! 提交，面板**从不回显**任何值。
//!
//! ## 三条刻意的设计
//!
//! 1. **值不回填**：`state.credentials` 只有键名与时间，没有值。Core 也没有
//!    "读回明文"的命令——这是刻意留的空缺，不是没做。想改凭证就重填一次。
//! 2. **指引必须在前**：用户没有理由把登录态交给一个不说明用途的程序，所以
//!    `description`（用途）与 `hint`（怎么取）永远显示在输入框上方。
//! 3. **失败留在弹层里**：提交失败（缺必填项 / 已过期）不走 toast 而是显示在
//!    表单下方——toast 会消失，而用户需要边看错误边改。

import { computed, ref, watch } from 'vue';
import NeumorphismButton from '@echolab-auto/ui-frame/components/NeumorphismButton';
import NeumorphismInput from '@echolab-auto/ui-frame/components/NeumorphismInput';
import NeumorphismModal from '@echolab-auto/ui-frame/components/NeumorphismModal';
import { sendCommand } from '../connection';
import type { AppState } from '../state';
import type { CredentialRequest } from '../protocol';

const props = defineProps<{
  state: AppState;
  // `null` = 不显示。父级只在有请求时传值，避免这里再判一次空。
  request: CredentialRequest | null;
}>();

const emit = defineEmits<{ (e: 'dismiss'): void }>();

/** 表单值：键 → 输入。切换请求时清空。 */
const values = ref<Record<string, string>>({});
/** 提交失败的原因（显示在表单下方，不消失）。 */
const formError = ref('');
const submitting = ref(false);

watch(
  () => props.request?.id,
  () => {
    // 新请求 / 重新发起：清掉上一份的残留。不清的话用户会看到上次填的值挂在
    // 一个"新"表单里，很容易直接点提交——而那是上一次的内容。
    values.value = {};
    formError.value = '';
    submitting.value = false;
  },
  { immediate: true }
);

const hint = computed(() => props.request?.hint ?? []);
const fields = computed(() => props.request?.fields ?? []);
const loginUrl = computed(() => props.request?.login_url ?? '');

/** 必填项是否都填了（空值时提交按钮禁用，比点了再报错好）。 */
const canSubmit = computed(() =>
  fields.value.every(f => !f.required || (values.value[f.key] ?? '').trim().length > 0)
);

function fieldValue(key: string): string {
  return values.value[key] ?? '';
}

function setField(key: string, value: string) {
  values.value = { ...values.value, [key]: value };
}

/** 打开登录页：新标签页，不劫持当前面板（用户回来还要粘值）。 */
function openLogin() {
  if (!loginUrl.value) return;
  window.open(loginUrl.value, '_blank', 'noopener,noreferrer');
}

function submit() {
  const request = props.request;
  if (!request || !canSubmit.value || submitting.value) return;
  submitting.value = true;
  formError.value = '';
  // 只提交声明过的键：Core 也会再筛一遍，但这里先筛能让"未声明的键"
  // 根本不出现在网络流量里。
  const payload: Record<string, string> = {};
  for (const field of fields.value) {
    const value = (values.value[field.key] ?? '').trim();
    if (value) payload[field.key] = value;
  }
  sendCommand({ SubmitCredential: { id: request.id, values: payload } });
  // 不在这里关弹层：等 `CredentialResolved` 回来再收（见 state.ts 的 reduce）。
  // 提前关的话，提交失败时用户看到的是"弹层没了"，而错误原因在 toast 里一闪。
}

function cancel() {
  const request = props.request;
  if (request) sendCommand({ CancelCredential: { id: request.id } });
  emit('dismiss');
}

/** Esc / 遮罩 / 右上关闭都算取消。 */
function onVisibleChange(open: boolean) {
  if (!open) cancel();
}

// 失败原因来自 state（`CredentialResolved.ok === false` 时由 reduce 写入）：
// 弹层被留着，用户对着错误改。提交中标记也在收到结算时复位。
watch(
  () => props.state.credentialError,
  message => {
    formError.value = message ?? '';
    if (message) submitting.value = false;
  },
  { immediate: true }
);
</script>

<template>
  <NeumorphismModal
    :model-value="!!request"
    :title="request?.title ?? '配置凭证'"
    :size="520"
    :footer="false"
    @update:model-value="onVisibleChange"
  >
    <div v-if="request" class="cred-dialog">
      <!-- 滚动区与动作条分离（2026-11 移动端体检）：此前动作条在 `max-height`
           的滚动容器**内部**，iOS 上键盘抬起后按钮落到键盘后面，滚到尽头也
           够不着。现在只有中间这段滚，取消/保存常驻底部。 -->
      <div class="cred-dialog__body">
        <!-- 用途：必须第一位。用户没有理由把登录态交给不说明用途的程序。 -->
        <p class="cred-dialog__purpose">{{ request.description }}</p>

        <ol v-if="hint.length" class="cred-dialog__hint">
          <li v-for="(step, i) in hint" :key="i">{{ step }}</li>
        </ol>

        <div v-if="loginUrl" class="cred-dialog__login">
          <NeumorphismButton :size="32" variant="glass" @click="openLogin">
            打开登录页
          </NeumorphismButton>
          <span class="cred-dialog__login-note">在新标签页登录，回来粘值</span>
        </div>

        <div class="cred-dialog__fields">
          <label v-for="field in fields" :key="field.key" class="cred-dialog__field">
            <span class="cred-dialog__label">
              {{ field.label }}
              <span v-if="field.required" class="cred-dialog__required">必填</span>
              <span v-else class="cred-dialog__optional">可选</span>
            </span>
            <NeumorphismInput
              :model-value="fieldValue(field.key)"
              :type="field.secret ? 'password' : 'text'"
              :placeholder="field.placeholder ?? ''"
              :size="36"
              @update:model-value="setField(field.key, $event)"
            />
          </label>
        </div>

        <!-- 常驻警告：值只会进 Core 的本地凭证库，不进对话、不进日志 -->
        <p class="cred-dialog__note">
          凭证只保存在本机（<code>credentials.json</code>，权限 600），并立刻进入脱敏表——
          此后它出现在工具结果、模型请求、对外消息里都会被替换成占位符。面板不能读回已保存的值。
        </p>

        <p v-if="formError" class="cred-dialog__error" role="alert">{{ formError }}</p>
      </div>

      <div class="cred-dialog__actions">
        <NeumorphismButton :size="32" variant="glass" @click="cancel">取消</NeumorphismButton>
        <NeumorphismButton
          :size="32"
          variant="primary"
          :disabled="!canSubmit || submitting"
          @click="submit"
        >
          {{ submitting ? '提交中…' : '保存' }}
        </NeumorphismButton>
      </div>
    </div>
  </NeumorphismModal>
</template>

<style scoped>
.cred-dialog {
  display: flex;
  flex-direction: column;
  gap: 14px;
  /* 长指引 + 多字段时弹层不能把页面撑破。
     `dvh` 跟随地址栏收展（`vh` 在 iOS 上是大视口，地址栏可见时高一个工具条，
     配合库 modal 的 85dvh 上限就会把动作条顶出屏幕）——两行写法，旧浏览器
     落到 `vh`。 */
  max-height: 70vh;
  max-height: 70dvh;
  /* 面板自身不再滚动：滚动交给 __body，动作条才能常驻底部。 */
  min-height: 0;
}

/* 只有这段滚。`min-height: 0` 是 flex 子项能收缩的前提——少了它，
   内容会把容器顶回自然高度，`max-height` 形同虚设。 */
.cred-dialog__body {
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding-right: 2px;
}
.cred-dialog__purpose {
  margin: 0;
  font-size: 12px;
  line-height: 1.65;
  color: var(--nm-text-secondary);
}

.cred-dialog__hint {
  margin: 0;
  padding-left: 18px;
  font-size: 12px;
  line-height: 1.75;
  color: var(--nm-text-secondary);
}

.cred-dialog__login {
  display: flex;
  align-items: center;
  gap: 10px;
}

.cred-dialog__login-note {
  font-size: 11px;
  color: var(--nm-text-placeholder);
}

.cred-dialog__fields {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.cred-dialog__field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.cred-dialog__label {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--nm-text-primary);
}

.cred-dialog__required,
.cred-dialog__optional {
  font-size: 11px;
  padding: 0 5px;
  border-radius: var(--panel-radius-pill, 999px);
  line-height: 16px;
}

.cred-dialog__required {
  color: var(--panel-err);
  background: color-mix(in srgb, var(--panel-err) 12%, transparent);
}

.cred-dialog__optional {
  color: var(--nm-text-placeholder);
  background: color-mix(in srgb, var(--nm-text-placeholder) 12%, transparent);
}

.cred-dialog__note {
  margin: 0;
  font-size: 11px;
  line-height: 1.7;
  color: var(--nm-text-placeholder);
}

.cred-dialog__note code {
  font-size: 11px;
  padding: 0 3px;
  border-radius: var(--panel-radius-sm, 6px);
  background: var(--nm-surface-raised);
}

.cred-dialog__error {
  margin: 0;
  font-size: 12px;
  line-height: 1.6;
  color: var(--panel-err);
}
.cred-dialog__actions {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
  padding-top: 2px;
  /* 动作条不参与收缩：内容再长也按自己的高度留在容器底部。 */
  flex: 0 0 auto;
}
</style>
