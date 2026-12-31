<script setup lang="ts">
//! 添加模块弹层（`InstallModule`）。
//!
//! ## 三种来源
//!
//! | 页签 | 送出的 `source` | Core 侧怎么做 |
//! |---|---|---|
//! | 本地文件夹 | `{kind:'dir', path}` | 已打包目录直接装；源码仓 `cargo build --release` 后装 |
//! | Git 仓库 | `{kind:'git', url, branch}` | 浅克隆 → 找到 crate → 构建 → 装 |
//! | 二进制包 | `{kind:'package_upload', name, data}` 或 `{kind:'package', path}` | 解包 → 校验 sha256 → 装 |
//!
//! ## 安装是后台任务
//!
//! 构建可能持续数分钟，Core 在后台执行并把进度经 `ModuleInstallProgress`
//! 推到 `state.moduleInstallByCore`（每台 Core 各自串行）。本组件只收集参数、
//! 发命令、显示进度；结果 toast 由 Core 的 `Notice` 驱动（`state.ts` 统一处理）。

import { computed, onUnmounted, ref, watch } from 'vue';
import NeumorphismButton from '@echolab-auto/ui-frame/components/NeumorphismButton';
import NeumorphismInput from '@echolab-auto/ui-frame/components/NeumorphismInput';
import NeumorphismModal from '@echolab-auto/ui-frame/components/NeumorphismModal';
import NeumorphismSegmented from '@echolab-auto/ui-frame/components/NeumorphismSegmented';
import PanelIcon from './PanelIcon.vue';
import { sendCommand } from '../connection';
import { state } from '../store';
import { coreDisplay } from '../state';
import { moduleTarget } from '../module-management';
import type { ModuleSource } from '../protocol';

const props = defineProps<{
  modelValue: boolean;
  /** 目标 Core（多上游时选定的管理节点；未传 = 当前节点）。 */
  core?: string;
  /** 提交前同步复核父页的管理节点，避免更新到达子组件前一帧的旧按钮误投。 */
  canInstallOn?: (core: string) => boolean;
}>();

const emit = defineEmits<{ (e: 'update:modelValue', value: boolean): void }>();

const TABS = [
  { label: '本地文件夹', value: 'dir' },
  { label: 'Git 仓库', value: 'git' },
  { label: '二进制包', value: 'package' },
];

/** 单包上限：与消息附件的 20 MB 上限一致（两侧共用同一条 WS 帧上限）。 */
const MAX_PACKAGE_BYTES = 20 * 1024 * 1024;

const tab = ref<string | number>('dir');
const dirPath = ref('');
const gitUrl = ref('');
const gitBranch = ref('');
const packagePath = ref('');
const uploadName = ref('');
const uploadData = ref('');
const uploadError = ref('');

// 表单属于打开时的目标，不能跟随选择器改变；切走再切回也要重新打开。
const scope = computed(() => moduleTarget(state, props.core));
const target = ref<string | null>(null);
const invalidated = ref(false);
let fileToken = 0;
watch(() => props.modelValue, open => {
  if (open) {
    target.value = scope.value.core;
    invalidated.value = false;
  } else {
    dirPath.value = gitUrl.value = gitBranch.value = packagePath.value = '';
    clearUpload();
  }
}, { immediate: true, flush: 'sync' });
const blocked = computed(() => {
  const core = target.value;
  if (!props.modelValue || invalidated.value || core === null || scope.value.core !== core ||
      (props.canInstallOn && !props.canInstallOn(core))) return '目标已变化，请关闭后重新打开';
  return scope.value.unavailable || (!scope.value.catalog ? '尚未收到目标节点的模块清单' : '');
});
watch(blocked, reason => {
  if (props.modelValue && reason) invalidated.value = true;
}, { flush: 'sync' });
const progress = computed(() => blocked.value ? null : scope.value.progress);
const busy = computed(() => !!progress.value && !progress.value.done);

// 「已等待 Ns」：只在任务进行中走表（500ms 一跳，与 git 安装弹层同一节奏）。
const now = ref(Date.now());
let timer: ReturnType<typeof setInterval> | null = null;
watch(
  busy,
  (on) => {
    if (on && !timer) {
      now.value = Date.now();
      timer = setInterval(() => {
        now.value = Date.now();
      }, 500);
    }
    if (!on && timer) {
      clearInterval(timer);
      timer = null;
    }
  },
  { immediate: true },
);
onUnmounted(() => {
  invalidated.value = true;
  fileToken++;
  if (timer) clearInterval(timer);
});

const elapsed = computed(() => {
  const current = progress.value;
  if (!current) return 0;
  return Math.max(0, Math.round((now.value - current.startedAt) / 1000));
});

function close() {
  emit('update:modelValue', false);
}

/** 当前页签组装的来源；返回 `null` = 还没填完（提交按钮禁用）。 */
function sourcePayload(): ModuleSource | null {
  if (tab.value === 'dir') {
    const path = dirPath.value.trim();
    return path ? ({ kind: 'dir', path } as ModuleSource) : null;
  }
  if (tab.value === 'git') {
    const url = gitUrl.value.trim();
    if (!url) return null;
    return {
      kind: 'git',
      url,
      branch: gitBranch.value.trim() || null,
    } as ModuleSource;
  }
  if (uploadData.value) {
    return {
      kind: 'package_upload',
      name: uploadName.value || 'module.tar.gz',
      data: uploadData.value,
    } as ModuleSource;
  }
  const path = packagePath.value.trim();
  return path ? ({ kind: 'package', path } as ModuleSource) : null;
}

const locked = computed(() => busy.value || !!blocked.value);
const canSubmit = computed(() => !locked.value && sourcePayload() !== null);

/** 读文件成 base64（去掉 `data:...;base64,` 前缀）。 */
function readFileBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('读取文件失败'));
    reader.onload = () => {
      const result = String(reader.result ?? '');
      const marker = ';base64,';
      const at = result.indexOf(marker);
      resolve(at === -1 ? result : result.slice(at + marker.length));
    };
    reader.readAsDataURL(file);
  });
}

async function onFileChange(event: Event) {
  const token = ++fileToken;
  uploadError.value = '';
  uploadName.value = '';
  uploadData.value = '';
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  if (file.size > MAX_PACKAGE_BYTES) {
    uploadError.value = `文件过大（${(file.size / 1024 / 1024).toFixed(1)} MB，上限 20 MB）`;
    input.value = '';
    return;
  }
  try {
    const data = await readFileBase64(file);
    if (token !== fileToken || blocked.value) return;
    uploadData.value = data;
    uploadName.value = file.name;
  } catch {
    if (token !== fileToken || blocked.value) return;
    uploadError.value = '读取文件失败';
    input.value = '';
  }
}

function clearUpload() {
  fileToken++;
  uploadName.value = '';
  uploadData.value = '';
  uploadError.value = '';
}

function submit() {
  const source = sourcePayload();
  if (!source || !canSubmit.value || target.value === null) return;
  sendCommand({ InstallModule: { source } }, target.value || undefined);
}
</script>

<template>
  <NeumorphismModal
    :model-value="modelValue"
    title="添加模块"
    :size="480"
    :footer="false"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <div class="module-add">
      <strong class="module-add__target">目标节点：{{ target === null ? '未选择' : coreDisplay(state, target).title }}</strong>
      <p v-if="blocked" class="module-add__error" role="alert">{{ blocked }}</p>
      <p class="module-add__hint">
        通过此处安装的模块由面板管理。Core 校验后写入 <code>modules.toml</code> 并自动热重载。
        仅管理员可以安装受信模块。框架管理的模块随框架更新，不能从面板卸载或覆盖。
      </p>

      <NeumorphismSegmented
        v-model="tab"
        :options="TABS"
        :size="30"
        :disabled="locked"
        aria-label="模块来源"
      />

      <!-- 本地文件夹 -->
      <div v-if="tab === 'dir'" class="module-add__body">
        <label class="module-add__label">文件夹路径（Core 所在机器）<span class="module-add__req">*</span></label>
        <NeumorphismInput
          v-model="dirPath"
          placeholder="/root/src/agent-module-xxx"
          :size="36"
          :disabled="locked"
        />
        <p class="module-add__hint">
          已经是打包好的模块目录（<code>module.toml</code> 带 <code>[[target]]</code>）会直接安装；
          源码构建默认关闭，root 节点不允许直接构建。建议在低权限环境打包后上传。
        </p>
      </div>

      <!-- Git 仓库 -->
      <div v-else-if="tab === 'git'" class="module-add__body">
        <label class="module-add__label">仓库地址（https / ssh）<span class="module-add__req">*</span></label>
        <NeumorphismInput
          v-model="gitUrl"
          placeholder="https://github.com/EchoLab-Auto/agent-module-xxx.git"
          :size="36"
          :disabled="locked"
        />
        <label class="module-add__label">分支 / 标签（可选）</label>
        <NeumorphismInput v-model="gitBranch" placeholder="main" :size="36" :disabled="locked" />
        <p class="module-add__hint">不要在地址中填写凭证。只允许已开启源码构建的低权限节点使用，带界面的模块还需要 npm。</p>
      </div>

      <!-- 二进制包 -->
      <div v-else class="module-add__body">
        <div class="module-add__upload-row">
          <label class="module-add__label">上传二进制包（.tar.gz）</label>
          <button v-if="uploadName" type="button" class="module-add__link" @click="clearUpload">清除</button>
        </div>
        <input
          class="module-add__file"
          type="file"
          accept=".tar.gz,.tgz,application/gzip"
          :disabled="locked"
          @change="onFileChange"
        />
        <p v-if="uploadName" class="module-add__picked">已选择：{{ uploadName }}</p>
        <p v-if="uploadError" class="module-add__error">{{ uploadError }}</p>
        <label class="module-add__label">……或填 Core 所在机器上的包路径</label>
        <NeumorphismInput
          v-model="packagePath"
          placeholder="/path/echo-agent.checklist-0.1.0-linux-x86_64.tar.gz"
          :size="36"
          :disabled="locked || !!uploadData"
        />
        <p class="module-add__hint">
          用 <code>echo-agent-core module-pack --crate &lt;crate 目录&gt;</code> 或
          <code>echo-module-pack</code> 打包。
        </p>
      </div>

      <!-- 进度：Core 后台任务推来的最后一条 ModuleInstallProgress -->
      <div
        v-if="progress"
        class="module-add__progress"
        :class="{ 'module-add__progress--err': progress.done && !progress.ok }"
        role="status"
      >
        <PanelIcon
          :name="busy ? 'refresh' : progress.ok ? 'check' : 'warning'"
          size="sm"
          :tone="progress.done && !progress.ok ? 'err' : 'accent'"
        />
        <div class="module-add__progress-body">
          <div class="module-add__progress-text">{{ progress.message }}</div>
          <div class="module-add__progress-stage">
            <template v-if="progress.module_id">模块 {{ progress.module_id }} · </template>
            <template v-if="progress.task_id">任务 {{ progress.task_id }} · </template>
            {{ progress.source }} · {{ progress.stage }}<template v-if="busy"> · 已等待 {{ elapsed }}s</template>
          </div>
        </div>
      </div>

      <div class="module-add__actions">
        <NeumorphismButton :size="32" variant="glass" @click="close">关闭</NeumorphismButton>
        <NeumorphismButton :size="32" variant="primary" :disabled="!canSubmit" @click="submit">
          {{ busy ? '安装中…' : '安装' }}
        </NeumorphismButton>
      </div>
    </div>
  </NeumorphismModal>
</template>

<style scoped>
.module-add {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.module-add__hint {
  margin: 0;
  font-size: 12px;
  line-height: 1.6;
  color: var(--nm-text-muted, var(--nm-text-secondary));
}

.module-add__body {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.module-add__label {
  font-size: 12px;
  color: var(--nm-text-primary);
}

.module-add__req {
  color: var(--nm-danger, #d64545);
  margin-left: 2px;
}

.module-add__upload-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.module-add__link {
  border: none;
  background: none;
  padding: 0;
  font-size: 12px;
  color: var(--nm-accent, #4a6cf7);
  cursor: pointer;
}

.module-add__file {
  font-size: 12px;
  color: var(--nm-text-secondary);
}

.module-add__picked {
  margin: 0;
  font-size: 12px;
  color: var(--nm-text-primary);
}

.module-add__error {
  margin: 0;
  font-size: 12px;
  color: var(--nm-danger, #d64545);
}

.module-add__progress {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 10px 12px;
  border-radius: var(--panel-radius-lg);
  background: var(--nm-surface-sunken, rgba(0, 0, 0, 0.04));
}

.module-add__progress--err {
  background: var(--nm-danger-soft, rgba(214, 69, 69, 0.12));
}

.module-add__progress-body {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.module-add__progress-text {
  font-size: 12px;
  line-height: 1.5;
  color: var(--nm-text-primary);
  word-break: break-word;
}

.module-add__progress-stage {
  font-size: 12px;
  color: var(--nm-text-muted, var(--nm-text-secondary));
  word-break: break-all;
}

.module-add__actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 4px;
}
</style>
