<script setup lang="ts">
//! 设置 → 工具 的「MCP 服务器」管理区（2026-12）。
//!
//! ## 它管什么
//!
//! MCP 客户端模块（`echo-agent.mcp`，进程外的 stdio 模块）从 `modules.toml`
//! 的 `[[module.config.servers]]` 读服务器清单。这块面板把那份清单搬进设置页：
//! 看每个 server 的连接状态 / 工具数，新增、编辑、启停、删除，一键「恢复默认」
//! 清掉面板保存的覆盖层。
//!
//! ## 写在哪、怎么生效
//!
//! 读走模块方法 `mcp.servers`；写走 `mcp.servers.set`（模块经宿主 `config`
//! 服务落在**用户覆盖层** `<data>/modules/echo-agent.mcp/config.json`——**不
//! 改 modules.toml**）；生效靠保存后自动发 `ReloadModules`（宿主重读配置 →
//! 热替换 mcp 模块 → 刷新人格工具表）。编排细节在 `mcp-admin.ts`。
//!
//! ## 为什么是独立组件
//!
//! `SettingsView.vue` 已经很大；这块自带数据（模块调用 + 表单弹层）与它的
//! 工具/模块工作台没有共享状态，只对外发 `changed`（让工具列表重新拉一遍）。

import { computed, onMounted, ref, watch } from 'vue';
import NeumorphismButton from '@echolab-auto/ui-frame/components/NeumorphismButton';
import NeumorphismInput from '@echolab-auto/ui-frame/components/NeumorphismInput';
import NeumorphismModal from '@echolab-auto/ui-frame/components/NeumorphismModal';
import NeumorphismSelect from '@echolab-auto/ui-frame/components/NeumorphismSelect';
import NeumorphismSwitch from '@echolab-auto/ui-frame/components/NeumorphismSwitch';
import NeumorphismTextarea from '@echolab-auto/ui-frame/components/NeumorphismTextarea';
import { useToast } from '@echolab-auto/ui-frame/composables/useToast';
import PanelIcon from './PanelIcon.vue';
import { confirmDialog } from '../confirm';
import {
  fetchMcpServers,
  reloadMcpServers,
  resetMcpServers,
  saveMcpServers,
  type McpServer,
  type McpServerConfig,
  type McpServerList,
  type McpTransport,
} from '../mcp-admin';

const props = defineProps<{
  /** 管理目标（上游 Core 名；null = 随当前运行区域解析）。 */
  core?: string | null;
}>();

const emit = defineEmits<{ (e: 'changed'): void }>();

const { addToast } = useToast();

const servers = ref<McpServer[]>([]);
const overrideActive = ref<boolean | null>(null);
const loading = ref(false);
const loaded = ref(false);
const loadError = ref('');
const collapsed = ref(false);
/** 非空 = 正在保存 / 重载（值即进度文案，显示在区底部）。 */
const busy = ref('');

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function applyList(list: McpServerList): void {
  servers.value = list.servers;
  overrideActive.value = list.override;
}

async function load(): Promise<void> {
  if (busy.value) return;
  loading.value = true;
  loadError.value = '';
  try {
    applyList(await fetchMcpServers(props.core ?? null));
  } catch (error) {
    loadError.value = errorText(error);
  } finally {
    loading.value = false;
    loaded.value = true;
  }
}

onMounted(() => {
  void load();
});

watch(
  () => props.core,
  () => {
    void load();
  },
);

/**
 * 跑一次「写配置 + 重载」：进度文案进 `busy`，成功刷新清单并通知父级重新拉
 * 工具列表。失败走 toast（表单提交另有一条：错误留在弹层里）。
 */
async function runChange(
  progress: (onProgress: (message: string) => void) => Promise<McpServerList>,
): Promise<McpServerList | null> {
  if (busy.value) return null;
  busy.value = '正在保存…';
  try {
    const list = await progress((message) => {
      busy.value = message;
    });
    applyList(list);
    loadError.value = '';
    emit('changed');
    return list;
  } catch (error) {
    addToast({ message: `MCP 服务器：${errorText(error)}`, type: 'error', duration: 6000 });
    return null;
  } finally {
    busy.value = '';
  }
}

// ── 行操作 ─────────────────────────────────────────────────────────

function toConfig(server: McpServer): McpServerConfig {
  return {
    name: server.name,
    module: server.module ?? null,
    transport: server.transport,
    command: server.command,
    args: [...server.args],
    env: { ...server.env },
    cwd: server.cwd,
    url: server.url,
    headers: { ...server.headers },
    call_timeout_secs: server.call_timeout_secs,
    enabled: server.enabled,
  };
}

function toggleServer(server: McpServer, enabled: boolean): void {
  const index = servers.value.findIndex((item) => item.name === server.name);
  if (index < 0) return;
  const next = servers.value.map((item) => toConfig(item));
  next[index] = { ...next[index], enabled };
  void runChange((onProgress) => saveMcpServers(props.core ?? null, next, onProgress));
}

async function removeServer(server: McpServer): Promise<void> {
  if (busy.value) return;
  const ok = await confirmDialog(
    `删除 MCP 服务器「${server.name}」？\n\n保存后会自动重载 MCP 模块，它的工具会从工具表里消失。`,
    { title: '删除 MCP 服务器', danger: true, confirmText: '删除' },
  );
  if (!ok) return;
  const next = servers.value
    .filter((item) => item.name !== server.name)
    .map((item) => toConfig(item));
  void runChange((onProgress) => saveMcpServers(props.core ?? null, next, onProgress));
}

function reloadModule(): void {
  void runChange((onProgress) => reloadMcpServers(props.core ?? null, onProgress));
}

async function resetOverride(): Promise<void> {
  if (busy.value) return;
  const ok = await confirmDialog(
    '恢复为 modules.toml 的配置？\n\n会清除 MCP 模块在用户覆盖层里的全部配置（面板保存的服务器清单 + 其它覆盖项），之后按 modules.toml 的写法重载。',
    { title: '恢复默认', danger: true, confirmText: '恢复默认' },
  );
  if (!ok) return;
  void runChange((onProgress) => resetMcpServers(props.core ?? null, onProgress));
}

// ── 行内呈现 ───────────────────────────────────────────────────────

type StatusTone = 'ok' | 'warn' | 'err' | 'idle' | 'off';

function statusTone(server: McpServer): StatusTone {
  if (!server.enabled) return 'off';
  const state = server.status?.state;
  if (state === 'ready') return 'ok';
  if (state === 'connecting') return 'warn';
  if (state === 'failed') return 'err';
  return 'idle';
}

function statusLabel(server: McpServer): string {
  if (!server.enabled) return '已停用';
  const status = server.status;
  if (!status) return '未连接';
  switch (status.state) {
    case 'ready': {
      const count = status.tools ?? 0;
      const note = status.note ? `（${status.note}）` : '';
      return `已连接 · ${count} 个工具${note}`;
    }
    case 'connecting':
      return '正在连接…';
    case 'failed':
      return status.error ? `连接失败：${status.error}` : '连接失败';
    default:
      return '尚未连接';
  }
}

function transportLabel(server: McpServer): string {
  if (server.transport === 'http') {
    return server.url ? `http · ${server.url}` : 'http';
  }
  const command = server.command?.trim() || '（未填命令）';
  return `stdio · ${command}`;
}

function statusTitle(server: McpServer): string {
  return `${server.name}：${statusLabel(server)}`;
}

function rowTitle(server: McpServer): string {
  const extra = server.transport === 'http' ? server.url ?? '' : (server.command ?? '');
  return `${statusLabel(server)} · ${extra}`.trim();
}

// ── 新增 / 编辑弹层 ────────────────────────────────────────────────

interface FormModel {
  name: string;
  transport: McpTransport;
  command: string;
  argsText: string;
  envText: string;
  cwd: string;
  url: string;
  headersText: string;
  timeoutText: string;
  enabled: boolean;
}

const TRANSPORT_OPTIONS = [
  { label: 'stdio（本地子进程）', value: 'stdio' },
  { label: 'http（远程端点）', value: 'http' },
];

const dialogOpen = ref(false);
/** 正在编辑的原名（null = 新增）。改名时用来定位并做重名校验。 */
const editingName = ref<string | null>(null);
const form = ref<FormModel>(emptyForm());
const formError = ref('');

function emptyForm(): FormModel {
  return {
    name: '',
    transport: 'stdio',
    command: '',
    argsText: '',
    envText: '',
    cwd: '',
    url: '',
    headersText: '',
    timeoutText: '120',
    enabled: true,
  };
}

function pairsToText(map: Record<string, string>, separator: '=' | ': '): string {
  return Object.entries(map)
    .map(([key, value]) => `${key}${separator}${value}`)
    .join('\n');
}

function formFromServer(server: McpServer): FormModel {
  return {
    name: server.name,
    transport: server.transport,
    command: server.command ?? '',
    argsText: server.args.join('\n'),
    envText: pairsToText(server.env, '='),
    cwd: server.cwd ?? '',
    url: server.url ?? '',
    headersText: pairsToText(server.headers, ': '),
    timeoutText: String(server.call_timeout_secs),
    enabled: server.enabled,
  };
}

const dialogTitle = computed(() =>
  editingName.value ? `编辑 MCP 服务器「${editingName.value}」` : '新增 MCP 服务器',
);

function openCreate(): void {
  if (busy.value) return;
  editingName.value = null;
  form.value = emptyForm();
  formError.value = '';
  dialogOpen.value = true;
}

function openEdit(server: McpServer): void {
  if (busy.value) return;
  editingName.value = server.name;
  form.value = formFromServer(server);
  formError.value = '';
  dialogOpen.value = true;
}

function closeDialog(): void {
  dialogOpen.value = false;
  formError.value = '';
}

function onDialogVisible(open: boolean): void {
  if (!open) closeDialog();
}

function onTransportChange(value: unknown): void {
  form.value.transport = value === 'http' ? 'http' : 'stdio';
}

function parsePairs(text: string, separator: '=' | ':', label: string): Record<string, string> {
  const out: Record<string, string> = {};
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (!line) continue;
    const at = line.indexOf(separator);
    if (at <= 0) {
      const sample = separator === '=' ? 'KEY=VALUE' : 'Key: Value';
      throw new Error(`${label}第 ${index + 1} 行需要写成 ${sample}`);
    }
    const key = line.slice(0, at).trim();
    const value = line.slice(at + 1).trim();
    if (!key) {
      const sample = separator === '=' ? 'KEY=VALUE' : 'Key: Value';
      throw new Error(`${label}第 ${index + 1} 行需要写成 ${sample}`);
    }
    out[key] = value;
  }
  return out;
}

/** 表单 → 配置（客户端先做一遍明显错误检查；权威校验在模块侧）。 */
function parseForm(): McpServerConfig {
  const name = form.value.name.trim();
  if (!name) throw new Error('名称不能为空');
  const clash = servers.value.some(
    (server) => server.name === name && server.name !== editingName.value,
  );
  if (clash) throw new Error(`已有名为「${name}」的 server（名称必须唯一）`);

  const timeout = Number(form.value.timeoutText.trim());
  if (!Number.isFinite(timeout) || !Number.isInteger(timeout) || timeout <= 0) {
    throw new Error('单次调用超时必须是正整数（秒）');
  }

  if (form.value.transport === 'http') {
    const url = form.value.url.trim();
    if (!url) throw new Error('http 传输需要填写地址（URL）');
    if (!/^https?:\/\//.test(url)) throw new Error('URL 必须以 http:// 或 https:// 开头');
    return {
      name,
      transport: 'http',
      command: null,
      args: [],
      env: {},
      cwd: null,
      url,
      headers: parsePairs(form.value.headersText, ':', '请求头'),
      call_timeout_secs: timeout,
      enabled: form.value.enabled,
    };
  }

  const command = form.value.command.trim();
  if (!command) throw new Error('stdio 传输需要填写启动命令');
  const cwd = form.value.cwd.trim();
  return {
    name,
    transport: 'stdio',
    command,
    args: form.value.argsText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean),
    env: parsePairs(form.value.envText, '=', '环境变量'),
    cwd: cwd ? cwd : null,
    url: null,
    headers: {},
    call_timeout_secs: timeout,
    enabled: form.value.enabled,
  };
}

async function submitForm(): Promise<void> {
  if (busy.value) return;
  formError.value = '';
  let config: McpServerConfig;
  try {
    config = parseForm();
  } catch (error) {
    formError.value = errorText(error);
    return;
  }
  // `module`（归属模块）不在表单里：编辑已有 server 时原样保留（表单重建的
  // config 只有表单字段，丢了它这个 server 就不再跟随模块了）。
  if (editingName.value !== null) {
    const existing = servers.value.find((item) => item.name === editingName.value);
    if (existing?.module) config = { ...config, module: existing.module };
  }

  const next = servers.value.map((item) => toConfig(item));
  const original = editingName.value;
  if (original === null) {
    next.push(config);
  } else {
    const index = servers.value.findIndex((item) => item.name === original);
    if (index >= 0) next[index] = config;
    else next.push(config);
  }

  busy.value = '正在保存…';
  try {
    const list = await saveMcpServers(props.core ?? null, next, (message) => {
      busy.value = message;
    });
    applyList(list);
    loadError.value = '';
    dialogOpen.value = false;
    emit('changed');
  } catch (error) {
    formError.value = errorText(error);
  } finally {
    busy.value = '';
  }
}
</script>

<template>
  <section class="mcp-servers">
    <div class="mcp-servers__head">
      <button
        type="button"
        class="mcp-servers__toggle"
        :aria-expanded="!collapsed"
        @click="collapsed = !collapsed"
      >
        <PanelIcon :name="collapsed ? 'chevron-right' : 'chevron-down'" size="xs" />
        <span class="mcp-servers__title">MCP 服务器</span>
        <span class="mcp-servers__count">{{ servers.length }}</span>
      </button>
      <span class="mcp-servers__head-actions">
        <button
          type="button"
          class="mcp-servers__icon-btn"
          title="刷新 MCP 服务器清单"
          aria-label="刷新 MCP 服务器清单"
          :disabled="loading || !!busy"
          @click="load()"
        >
          <PanelIcon name="refresh" size="xs" />
        </button>
        <button
          type="button"
          class="mcp-servers__icon-btn"
          title="新增 MCP 服务器"
          aria-label="新增 MCP 服务器"
          :disabled="!!busy"
          @click="openCreate()"
        >
          <PanelIcon name="plus" size="xs" />
        </button>
      </span>
    </div>

    <template v-if="!collapsed">
      <div v-if="loading && !loaded" class="mcp-servers__note">正在读取 MCP 服务器…</div>
      <div v-else-if="loadError" class="mcp-servers__note mcp-servers__note--error" role="alert">
        <span class="mcp-servers__error-text">MCP 客户端模块不可用：{{ loadError }}</span>
        <button type="button" class="mcp-servers__link" :disabled="loading" @click="load()">
          重试
        </button>
      </div>
      <template v-else>
        <div v-if="servers.length === 0" class="mcp-servers__note">
          还没有配置 MCP 服务器。点右上角「＋」添加，或直接写 modules.toml。
        </div>
        <div
          v-for="s in servers"
          :key="s.name"
          class="mcp-row"
          :class="{ 'mcp-row--off': !s.enabled }"
        >
          <div class="mcp-row__main">
            <span
              class="mcp-row__dot"
              :class="`mcp-row__dot--${statusTone(s)}`"
              :title="statusTitle(s)"
            />
            <button
              type="button"
              class="mcp-row__name"
              :title="`编辑「${s.name}」`"
              @click="openEdit(s)"
            >
              {{ s.name }}
            </button>
            <span class="mcp-row__quick">
              <button
                type="button"
                class="mcp-row__icon"
                :title="`删除「${s.name}」`"
                :aria-label="`删除 ${s.name}`"
                :disabled="!!busy"
                @click="removeServer(s)"
              >
                <PanelIcon name="trash" size="xs" />
              </button>
              <button
                type="button"
                class="mcp-row__icon"
                :title="`编辑「${s.name}」`"
                :aria-label="`编辑 ${s.name}`"
                :disabled="!!busy"
                @click="openEdit(s)"
              >
                <PanelIcon name="pencil" size="xs" />
              </button>
              <NeumorphismSwitch
                :model-value="s.enabled"
                :size="24"
                @change="toggleServer(s, $event)"
              />
            </span>
          </div>
          <div class="mcp-row__sub" :title="rowTitle(s)">
            <span class="mcp-row__status">{{ statusLabel(s) }}</span>
            <span class="mcp-row__transport">{{ transportLabel(s) }}</span>
            <span
              v-if="s.module"
              class="mcp-row__module"
              :title="`归属模块 ${s.module}：它的工具随该模块在智能体里的勾选生效（没有独立开关）`"
              >跟随模块 {{ s.module }}</span
            >
          </div>
        </div>

        <div v-if="overrideActive" class="mcp-servers__hint">
          清单来自面板保存的覆盖（modules.toml 的 servers 段被覆盖）。
        </div>
        <div class="mcp-servers__actions">
          <button
            type="button"
            class="mcp-servers__link"
            :disabled="!!busy"
            title="重读 modules.toml 与用户覆盖层，重启 MCP 模块并刷新工具表"
            @click="reloadModule()"
          >
            重载
          </button>
          <button
            v-if="overrideActive"
            type="button"
            class="mcp-servers__link mcp-servers__link--danger"
            :disabled="!!busy"
            title="清除 MCP 模块的用户覆盖层，回到 modules.toml 的配置"
            @click="resetOverride()"
          >
            恢复默认
          </button>
        </div>
      </template>
      <div v-if="busy" class="mcp-servers__progress" role="status">{{ busy }}</div>
    </template>

    <NeumorphismModal
      :model-value="dialogOpen"
      :title="dialogTitle"
      :size="520"
      :footer="false"
      @update:model-value="onDialogVisible"
    >
      <div class="mcp-form">
        <label class="mcp-form__field">
          <span class="mcp-form__label">名称（工具名前缀 mcp__&lt;名称&gt;__，须唯一）</span>
          <NeumorphismInput v-model="form.name" :size="36" placeholder="playwright" />
        </label>
        <label class="mcp-form__field">
          <span class="mcp-form__label">传输方式</span>
          <NeumorphismSelect
            :model-value="form.transport"
            :options="TRANSPORT_OPTIONS"
            :size="36"
            aria-label="传输方式"
            @update:model-value="onTransportChange"
          />
        </label>

        <template v-if="form.transport === 'http'">
          <label class="mcp-form__field">
            <span class="mcp-form__label">地址 URL</span>
            <NeumorphismInput
              v-model="form.url"
              :size="36"
              placeholder="https://mcp.example.com/mcp"
            />
          </label>
          <label class="mcp-form__field">
            <span class="mcp-form__label">请求头（每行 Key: Value，可选）</span>
            <NeumorphismTextarea
              v-model="form.headersText"
              :size="36"
              :rows="3"
              placeholder="Authorization: Bearer …"
            />
          </label>
        </template>
        <template v-else>
          <label class="mcp-form__field">
            <span class="mcp-form__label">命令</span>
            <NeumorphismInput v-model="form.command" :size="36" placeholder="npx" />
          </label>
          <label class="mcp-form__field">
            <span class="mcp-form__label">参数（每行一个）</span>
            <NeumorphismTextarea
              v-model="form.argsText"
              :size="36"
              :rows="3"
              placeholder="-y&#10;@playwright/mcp@latest"
            />
          </label>
          <label class="mcp-form__field">
            <span class="mcp-form__label">环境变量（每行 KEY=VALUE，可选）</span>
            <NeumorphismTextarea
              v-model="form.envText"
              :size="36"
              :rows="2"
              placeholder="HTTPS_PROXY=http://127.0.0.1:7890"
            />
          </label>
          <label class="mcp-form__field">
            <span class="mcp-form__label">工作目录（可选）</span>
            <NeumorphismInput
              v-model="form.cwd"
              :size="36"
              placeholder="留空 = 模块进程当前目录"
            />
          </label>
        </template>

        <label class="mcp-form__field">
          <span class="mcp-form__label">单次调用超时（秒）</span>
          <NeumorphismInput v-model="form.timeoutText" :size="36" placeholder="120" />
        </label>
        <label class="mcp-form__switch">
          <NeumorphismSwitch
            :model-value="form.enabled"
            :size="24"
            @change="form.enabled = $event"
          />
          <span>启用这个 server</span>
        </label>

        <p v-if="formError" class="mcp-form__error" role="alert">{{ formError }}</p>
        <p class="mcp-form__note">
          保存后写入 MCP 模块的用户覆盖层并自动重载（不改 modules.toml）；可在列表底部「恢复默认」清除。
        </p>
      </div>
      <div class="mcp-form__actions">
        <NeumorphismButton :size="32" variant="glass" :disabled="!!busy" @click="closeDialog()">
          取消
        </NeumorphismButton>
        <NeumorphismButton :size="32" variant="primary" :disabled="!!busy" @click="submitForm()">
          {{ busy ? '保存中…' : '保存' }}
        </NeumorphismButton>
      </div>
    </NeumorphismModal>
  </section>
</template>

<style scoped>
/* 本区挂在设置 → 工具的列表列（宽 ~320px）最上方；行样式沿用列表的双行卡
   语义（主行：状态点 + 名称 + 动作；次行：状态 + 传输），但自带样式，不依赖
   SettingsView 的 scoped 类。 */
.mcp-servers {
  margin: 0 0 10px;
  padding: 8px 8px 6px;
  border-radius: var(--panel-radius-xl);
  background: var(--nm-surface-raised);
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.mcp-servers__head {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
}
.mcp-servers__toggle {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 6px;
  border: none;
  background: transparent;
  color: var(--nm-text-primary);
  cursor: pointer;
  padding: 2px 2px;
  font: inherit;
  text-align: left;
}
.mcp-servers__title {
  font-size: 13px;
  font-weight: 700;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.mcp-servers__count {
  font-size: 12px;
  color: var(--nm-text-secondary);
  flex: 0 0 auto;
}
.mcp-servers__head-actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex: 0 0 auto;
}
.mcp-servers__icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: none;
  border-radius: var(--panel-radius-sm);
  background: transparent;
  color: var(--nm-text-secondary);
  cursor: pointer;
}
.mcp-servers__icon-btn:hover:not(:disabled) {
  background: var(--panel-hover);
  color: var(--nm-text-primary);
}
.mcp-servers__icon-btn:disabled {
  opacity: 0.45;
  cursor: default;
}
.mcp-servers__note {
  font-size: 12px;
  color: var(--nm-text-secondary);
  line-height: 1.5;
}
.mcp-servers__note--error {
  color: var(--panel-err);
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.mcp-servers__error-text {
  word-break: break-word;
}
.mcp-servers__hint {
  font-size: 12px;
  color: var(--nm-text-secondary);
  line-height: 1.5;
}
.mcp-servers__actions {
  display: flex;
  align-items: center;
  gap: 10px;
  padding-top: 2px;
}
.mcp-servers__link {
  border: none;
  background: transparent;
  padding: 0;
  font: inherit;
  font-size: 12px;
  color: var(--panel-accent);
  cursor: pointer;
}
.mcp-servers__link--danger {
  color: var(--panel-err);
}
.mcp-servers__link:disabled {
  opacity: 0.45;
  cursor: default;
}
.mcp-servers__progress {
  font-size: 12px;
  color: var(--nm-text-secondary);
}

.mcp-row {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 6px 6px 6px 8px;
  border-radius: var(--panel-radius-lg);
  min-width: 0;
}
.mcp-row:hover {
  background: var(--panel-hover);
}
.mcp-row--off .mcp-row__main,
.mcp-row--off .mcp-row__sub {
  opacity: 0.55;
}
.mcp-row__main {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.mcp-row__dot {
  width: 7px;
  height: 7px;
  border-radius: var(--panel-radius-pill);
  flex-shrink: 0;
  background: var(--nm-text-placeholder);
}
.mcp-row__dot--ok {
  background: var(--panel-ok);
}
.mcp-row__dot--warn {
  background: var(--panel-warn);
}
.mcp-row__dot--err {
  background: var(--panel-err);
}
.mcp-row__dot--idle,
.mcp-row__dot--off {
  background: transparent;
  border: 1.5px solid var(--nm-text-placeholder);
}
.mcp-row__name {
  flex: 1;
  min-width: 0;
  border: none;
  background: transparent;
  padding: 0;
  font: inherit;
  font-size: 13px;
  font-weight: 600;
  color: var(--nm-text-primary);
  text-align: left;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  cursor: pointer;
}
.mcp-row__quick {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex: 0 0 auto;
}
.mcp-row__icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border: none;
  border-radius: var(--panel-radius-sm);
  background: transparent;
  color: var(--nm-text-secondary);
  cursor: pointer;
  opacity: 0.7;
}
.mcp-row__icon:hover:not(:disabled) {
  background: var(--panel-accent-soft);
  color: var(--nm-text-primary);
  opacity: 1;
}
.mcp-row__icon:disabled {
  opacity: 0.35;
  cursor: default;
}
.mcp-row__sub {
  display: flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
  font-size: 12px;
  color: var(--nm-text-secondary);
}
.mcp-row__status {
  flex: 0 0 auto;
  max-width: 62%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.mcp-row__transport {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  opacity: 0.8;
}

/* 表单弹层：中间可滚、动作条贴在弹层底部（与 CredentialDialog 同一条教训：
   长表单在小屏上滚不到按钮）。 */
.mcp-form {
  display: flex;
  flex-direction: column;
  gap: 10px;
  max-height: 56vh;
  overflow-y: auto;
  padding-right: 4px;
}
.mcp-form__field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.mcp-form__label {
  font-size: 12px;
  color: var(--nm-text-secondary);
}
.mcp-form__switch {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  color: var(--nm-text-primary);
}
.mcp-form__error {
  margin: 0;
  font-size: 12px;
  color: var(--panel-err);
  word-break: break-word;
}
.mcp-form__note {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--nm-text-secondary);
}
.mcp-form__actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding-top: 10px;
}
</style>
