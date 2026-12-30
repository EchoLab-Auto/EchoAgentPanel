//! 「Core 连接」页 · 上游区块（多上游聚合视图的管理面，2026-10）：
//! 部署零配置——在线增删上游 Core 连接，写回 Panel 配置文件
//! （`[[cores]]` 段）持久化，中继动态并入/摘除。
//! 2026-10 末：与联邦区块（FederationSettings）合并进同一「Core 连接」页展示；
//! 同期新增 **SSH 接入**（云服务器只开 SSH 端口时，面板经 SSH 隧道接入
//! Core；隧道由 Panel 后端自动建立/重连，媒体与日志同走该通道）。
//!
//! API（Panel 后端本地，不经 Core）：
//! - `GET    /api/upstreams`        → 列表（含在线状态与 SSH 隧道阶段，凭据脱敏）
//! - `POST   /api/upstreams`        → 新增/更新（`ssh` 段出现即 SSH 接入）
//! - `DELETE /api/upstreams/{name}` → 删除

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import NeumorphismButton from '@echolab-auto/ui-frame/components/NeumorphismButton';
import NeumorphismCard from '@echolab-auto/ui-frame/components/NeumorphismCard';
import NeumorphismEmpty from '@echolab-auto/ui-frame/components/NeumorphismEmpty';
import NeumorphismInput from '@echolab-auto/ui-frame/components/NeumorphismInput';
import NeumorphismSegmented from '@echolab-auto/ui-frame/components/NeumorphismSegmented';
import NeumorphismSpinner from '@echolab-auto/ui-frame/components/NeumorphismSpinner';
import NeumorphismStatusDot from '@echolab-auto/ui-frame/components/NeumorphismStatusDot';
import NeumorphismTag from '@echolab-auto/ui-frame/components/NeumorphismTag';
import { panelFetch } from '../connection';
import { state } from '../store';
import { removeSessionsOfCore, type UpstreamStatus } from '../state';
import { refreshUpstreams, upstreamProtocolVersion } from '../upstreams';
import { panelIsEmbedded } from '../federation-directory';

type AccessMode = 'direct' | 'ssh';

/**
 * 本 Panel 是否内嵌在 Core 进程里（2026-11 内嵌形态）。
 *
 * 只用于**说明归属**：内嵌时面板与 Core 同生共死，"重启面板"等于重启 Core；
 * 独立时两者互不影响。功能一致，所以这里只做一行提示，不隐藏任何操作。
 */
const embedded = ref(false);
onMounted(async () => {
  embedded.value = await panelIsEmbedded();
});

const ACCESS_OPTIONS = [
  { label: '直连', value: 'direct' },
  { label: 'SSH 隧道', value: 'ssh' },
];

/** 连通性文案与状态点映射。 */
function connectivityMeta(u: UpstreamStatus): { status: 'online' | 'offline' | 'busy'; label: string } {
  switch (u.connectivity) {
    case 'online':
      return { status: 'online', label: '已连接' };
    case 'connecting':
      return { status: 'busy', label: '连接中' };
    default:
      return { status: 'offline', label: '离线' };
  }
}

/** SSH 隧道阶段文案（仅 SSH 接入且有状态时展示）。 */
function sshPhaseMeta(u: UpstreamStatus): { status: 'online' | 'offline' | 'busy'; label: string } {
  switch (u.ssh?.phase) {
    case 'online':
      return { status: 'online', label: '隧道已连接' };
    case 'connecting':
      return { status: 'busy', label: '隧道连接中' };
    default:
      return { status: 'offline', label: '隧道离线' };
  }
}

/** 运行态行展示的连通性（SSH 接入读隧道阶段，直连读 WS 连通性）。 */
function healthMeta(u: UpstreamStatus): { status: 'online' | 'offline' | 'busy'; label: string } {
  return u.access === 'ssh' ? sshPhaseMeta(u) : connectivityMeta(u);
}

/**
 * 认证徽标——**只在需要被看见时**返回（通过 = 正常态，返回 null 不占位）。
 *
 * 卡片上「已连接 + 认证通过」是同一件事的两句话：认证过了链路才通。每张卡都
 * 挂一枚「认证通过」标签，等于把唯一该被注意的「认证失败」淹没在一片绿色里，
 * 同时白吃掉运行态行约 68px 的宽度（实测那点宽度正是长地址变省略号的原因）。
 */
function authBadge(u: UpstreamStatus): { variant: 'error' | 'default'; label: string } | null {
  switch (u.auth) {
    case 'ok':
      return null;
    case 'failed':
      return { variant: 'error', label: '认证失败' };
    default:
      return { variant: 'default', label: u.token_set ? '未验证' : '无令牌' };
  }
}

/** 完整探活时间（悬停提示用；含日期精度由浏览器决定）。 */
function formatChecked(unix: number): string {
  if (!unix) return '';
  const d = new Date(unix * 1000);
  return d.toLocaleTimeString();
}

/**
 * 卡片上显示的探活时间：只到分钟、24 小时制。
 *
 * 卡片里这一格是「这条链路多久没动过」的粗粒度参照，秒与 AM/PM 既挤又无用
 * （实测 `3:03:26 AM` 要占 11 个字符，把地址挤成省略号）。
 */
function formatCheckedShort(unix: number): string {
  if (!unix) return '';
  const d = new Date(unix * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * 列表行地址展示：直连 = WS 地址；SSH = user@host:port → 远端 management 端口。
 *
 * SSH 前缀 `ssh://` 已由同一行的 SSH 标签表达，留着只是白占宽度
 * （卡宽 430 时那一行本来就要靠省略号让位）。
 */
function addressOf(u: UpstreamStatus): string {
  if (u.access === 'ssh' && u.ssh) {
    return `${u.ssh.user}@${u.ssh.host}:${u.ssh.port} → 127.0.0.1:${u.ssh.remote_port}`;
  }
  return u.url || '（未配置地址）';
}

/** 上游快照的唯一数据源（与连接状态卡共用）。 */
const list = computed(() => state.upstreams);

/**
 * 首屏加载态——**只**用于「列表还没有数据」时的文案。
 *
 * 历史教训（2026-10 修「Core 连接页一直在闪」）：此前每次 `refresh()` 都把它
 * 翻成 true，模板里 `<div v-if="loading">` 于是每 3s 往列表里插一块
 * spinner、300ms 后再摘掉——实测下方 5 张卡片整体上下跳 46px，观感就是整页
 * 一直在闪。现在只有首屏用它，后台轮询完全静默。
 */
const loading = ref(false);
/** 手动刷新中（按钮自己的 loading 态，不占布局）。 */
const refreshing = ref(false);
const error = ref('');

const showAdd = ref(false);
const editName = ref('');
const formName = ref('');
const formAccess = ref<AccessMode>('direct');
const formUrl = ref('');
const formToken = ref('');
// SSH 段
const formSshHost = ref('');
const formSshPort = ref('22');
const formSshUser = ref('');
const formSshIdentity = ref('');
const formSshPassword = ref('');
const formSshRemotePort = ref('3132');
const formSshMediaDir = ref('');
const formError = ref('');
const saving = ref(false);

/**
 * 拉一次上游快照。
 *
 * @param opts.silent 静默刷新（列表已在屏上时的重新拉取）：**不动任何加载态**。
 *   原则是「结构没变的刷新不该有 DOM 变更」——加载指示只出现在用户主动触发
 *   的动作上（首屏 / 点刷新 / 保存后），否则就是闪烁。
 */
async function refresh(opts: { silent?: boolean } = {}) {
  if (!opts.silent) {
    if (list.value.length === 0) loading.value = true;
    else refreshing.value = true;
  }
  error.value = '';
  try {
    await refreshUpstreams();
    // knownCores 与管理面同步（徽标显示 / 命令路由候选）。
    for (const u of state.upstreams) state.knownCores.add(u.name);
  } catch (e) {
    error.value = `加载失败：${e}`;
  } finally {
    loading.value = false;
    refreshing.value = false;
  }
}

/** 用户点「刷新」：看得见的动作，给按钮自己的 loading 态。 */
function refreshNow() {
  void refresh();
}

function resetForm() {
  formName.value = '';
  formAccess.value = 'direct';
  formUrl.value = '';
  formToken.value = '';
  formSshHost.value = '';
  formSshPort.value = '22';
  formSshUser.value = '';
  formSshIdentity.value = '';
  formSshPassword.value = '';
  formSshRemotePort.value = '3132';
  formSshMediaDir.value = '';
  formError.value = '';
}

function openAdd() {
  editName.value = '';
  resetForm();
  showAdd.value = true;
}

function openEdit(u: UpstreamStatus) {
  editName.value = u.name;
  resetForm();
  formName.value = u.name;
  formAccess.value = u.access === 'ssh' ? 'ssh' : 'direct';
  formUrl.value = u.url;
  if (u.ssh) {
    formSshHost.value = u.ssh.host;
    formSshPort.value = String(u.ssh.port);
    formSshUser.value = u.ssh.user;
    formSshIdentity.value = u.ssh.identity_file;
    formSshRemotePort.value = String(u.ssh.remote_port);
    formSshMediaDir.value = u.ssh.remote_media_dir;
  }
  showAdd.value = true;
}

/** 端口解析（1-65535；非法返回 null）。 */
function parsePort(value: string, fallback: number): number | null {
  const n = Number(value.trim() || String(fallback));
  if (!Number.isInteger(n) || n < 1 || n > 65535) return null;
  return n;
}

async function save() {
  formError.value = '';
  if (!formName.value.trim()) {
    formError.value = '名称不能为空';
    return;
  }
  let sshPayload: Record<string, unknown> | null = null;
  if (formAccess.value === 'ssh') {
    if (!formSshHost.value.trim()) {
      formError.value = 'SSH 主机不能为空';
      return;
    }
    if (!formSshUser.value.trim()) {
      formError.value = 'SSH 用户不能为空';
      return;
    }
    const sshPort = parsePort(formSshPort.value, 22);
    if (sshPort === null) {
      formError.value = 'SSH 端口须为 1-65535';
      return;
    }
    const remotePort = parsePort(formSshRemotePort.value, 3132);
    if (remotePort === null) {
      formError.value = '远端 management 端口须为 1-65535';
      return;
    }
    sshPayload = {
      host: formSshHost.value.trim(),
      port: sshPort,
      user: formSshUser.value.trim(),
      identity_file: formSshIdentity.value.trim(),
      password: formSshPassword.value,
      remote_port: remotePort,
      remote_media_dir: formSshMediaDir.value.trim(),
    };
  }
  saving.value = true;
  try {
    const res = await panelFetch('/api/upstreams', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: formName.value.trim(),
        url: formAccess.value === 'direct' ? formUrl.value.trim() : '',
        access_token: formToken.value.trim(),
        ssh: sshPayload,
      }),
    });
    if (!res.ok) {
      formError.value = await res.text();
      return;
    }
    showAdd.value = false;
    await refresh();
  } finally {
    saving.value = false;
  }
}

async function remove(name: string) {
  const res = await panelFetch(`/api/upstreams/${encodeURIComponent(name)}`, { method: 'DELETE' });
  // 侧栏清理：该上游名下会话/活动/选中态一并移除（🟡 修复死会话残留）。
  removeSessionsOfCore(state, name);
  if (!res.ok && res.status !== 404) {
    error.value = `删除失败：HTTP ${res.status}`;
    return;
  }
  if (state.activeRegion === name) state.activeRegion = null;
  await refresh();
}

onMounted(() => {
  // 首屏：本地还没有快照时给一次性「读取中」文案；已有则静默补一次。
  void refresh({ silent: list.value.length > 0 });
  // **不在这里起第二条轮询**（2026-10 修闪烁）：`main.ts` 的全局 8s 泵
  // （`startUpstreamsPolling`）已经在维护同一份 `state.upstreams`，页面里
  // 再挂一个 3s 定时器等于把请求量翻近三倍，而且每轮都重渲染整张列表。
  // 要更即时的一次，卡头有「刷新」按钮。
});
</script>

<template>
  <div class="up-page">
    <div class="up-header">
      <div>
        <div class="up-title">上游 Core</div>
        <div class="up-sub">
          Panel 同时连接的上游 Core（聚合视图）。配置写回 Panel 配置文件持久化；
          变更即时生效，无需重启。云服务器只开 SSH 端口时选「SSH 隧道」接入。
        </div>
        <div v-if="embedded" class="up-mode">
          当前 Panel <strong>内嵌在 Core 进程内</strong>运行（`echo-module-panel`）：
          它与 Core 同生共死，重启面板等于重启 Core。
        </div>
      </div>
      <div class="up-actions">
        <NeumorphismButton :size="32" :loading="refreshing" @click="refreshNow">刷新</NeumorphismButton>
        <NeumorphismButton :size="32" variant="primary" @click="openAdd">添加 Core</NeumorphismButton>
      </div>
    </div>

    <NeumorphismCard v-if="error" no-padding variant="pressed" class="up-error-card">{{ error }}</NeumorphismCard>

    <!-- 添加/编辑表单 -->
    <NeumorphismCard v-if="showAdd" no-padding class="up-form" :elevation="2">
      <div class="up-form-title">{{ editName ? `编辑「${editName}」` : '添加 Core 连接' }}</div>
      <label class="up-field">
        <span>名称（会话列表徽标 / 命令路由键）</span>
        <NeumorphismInput v-model="formName" :disabled="!!editName" placeholder="workstation" />
      </label>
      <div class="up-field">
        <span>接入方式</span>
        <NeumorphismSegmented v-model="formAccess" :options="ACCESS_OPTIONS" :size="26" />
      </div>

      <template v-if="formAccess === 'direct'">
        <label class="up-field">
          <span>地址（management WS）</span>
          <NeumorphismInput v-model="formUrl" placeholder="ws://192.168.1.10:3132" />
        </label>
      </template>
      <template v-else>
        <div class="up-row">
          <label class="up-field up-row__grow">
            <span>SSH 主机</span>
            <NeumorphismInput v-model="formSshHost" placeholder="203.0.113.7" />
          </label>
          <label class="up-field up-row__port">
            <span>SSH 端口</span>
            <NeumorphismInput v-model="formSshPort" placeholder="22" />
          </label>
        </div>
        <label class="up-field">
          <span>SSH 用户（须为运行 Core 的用户）</span>
          <NeumorphismInput v-model="formSshUser" placeholder="root" />
        </label>
        <label class="up-field">
          <span>私钥文件（可空 = ssh-agent / 默认密钥；支持 ~）</span>
          <NeumorphismInput v-model="formSshIdentity" placeholder="~/.ssh/id_ed25519" />
        </label>
        <label class="up-field">
          <span>私钥口令或密码{{ editName ? '（留空 = 不变）' : '（可空；密钥优先）' }}</span>
          <NeumorphismInput v-model="formSshPassword" type="password" placeholder="可空" />
        </label>
        <div class="up-row">
          <label class="up-field up-row__port">
            <span>远端 management 端口</span>
            <NeumorphismInput v-model="formSshRemotePort" placeholder="3132" />
          </label>
          <label class="up-field up-row__grow">
            <span>远端媒体目录（可空 = 默认）</span>
            <NeumorphismInput v-model="formSshMediaDir" placeholder="~/.local/share/echo-agent-core/media" />
          </label>
        </div>
        <div class="up-hint">
          Panel 经 SSH 隧道接入 Core：隧道自动重连；远端 Core 的聊天图片与日志
          也经该通道读取（需 SSH 用户对 Core 数据可读）。
        </div>
      </template>

      <label class="up-field">
        <span>访问令牌{{ editName ? '（留空 = 不变）' : '（Core management_access_token，可空）' }}</span>
        <NeumorphismInput v-model="formToken" type="password" placeholder="可空" />
      </label>
      <div v-if="formError" class="up-error">{{ formError }}</div>
      <div class="up-form-actions">
        <NeumorphismButton :size="32" @click="showAdd = false">取消</NeumorphismButton>
        <NeumorphismButton :size="32" variant="primary" :loading="saving" @click="save">保存</NeumorphismButton>
      </div>
    </NeumorphismCard>

    <!-- 列表：紧凑网格（2026-10 布局改）——每个上游一格，宽屏 2-3 列。
         此前每张卡片独占一整行且内部三行（名称/地址/健康块外加 32px 固定
         占位）≈100px，5 个上游要 500px+，一屏装不下还全是空白。 -->
    <div v-if="!list.length && !loading" class="up-empty">
      <NeumorphismEmpty
        :size="100"
        description="尚未配置 Core 连接。点「添加 Core」填入对端 management WS 地址或 SSH 信息即可上线。"
      />
    </div>
    <div v-else-if="!list.length" class="up-loading-hint">正在读取 Core 连接…</div>
    <div v-else class="up-grid">
      <NeumorphismCard
        v-for="u in list"
        :key="u.name"
        no-padding
        :radius="12"
        hoverable
        class="up-item"
        :class="`up-item--${connectivityMeta(u).status}`"
      >
        <!-- 第一行（身份层）：状态点 · 名称 · 来源标签 …… 操作 -->
        <div class="up-item__head">
          <NeumorphismStatusDot :status="connectivityMeta(u).status" :size="8" />
          <span class="up-item__name" :title="u.name">{{ u.name }}</span>
          <!-- Core 版本：握手响应头自报（`x-echo-agent-version`）。
               多台上游时用来分辨"谁是哪一版"（滚动升级期间两台可能不同）。
               旧版 Core 不报这个头 → 不显示这一枚，不是错误。 -->
          <NeumorphismTag
            v-if="u.core_version"
            variant="default"
            :size="11"
            :title="`Core 版本 ${u.core_version}（管理 WS 握手时自报）`"
          >v{{ u.core_version }}</NeumorphismTag>
          <NeumorphismTag variant="default" :size="11" title="该节点自报的管理协议版本">
            协议 {{ upstreamProtocolVersion(u.protocol_version) ?? '未知' }}
          </NeumorphismTag>
          <NeumorphismTag v-if="u.access === 'ssh'" variant="default" :size="11">SSH</NeumorphismTag>
          <!-- 自动发现（P2）：由联邦节点目录派生，不是人工配置。
               标签的意义是"我知道它从哪来"——删掉它不影响真实节点，
               下一个巡检周期若它仍在联邦里会被重新发现。 -->
          <NeumorphismTag
            v-if="u.source === 'discovered'"
            variant="success"
            :size="11"
            title="由联邦节点目录自动发现（删除后若仍在联邦中会被重新发现）"
          >自动</NeumorphismTag>
          <span class="up-item__grow" />
          <div class="up-item__actions">
            <NeumorphismButton :size="24" variant="ghost" @click="openEdit(u)">编辑</NeumorphismButton>
            <NeumorphismButton
              :size="24"
              variant="ghost"
              class="up-item__act--danger"
              @click="remove(u.name)"
            >删除</NeumorphismButton>
          </div>
        </div>
        <!-- 第二行（运行态层）：地址 · 连通性 · 认证 · 探活时间（单行，地址让位） -->
        <div class="up-item__meta">
          <span class="up-item__url" :title="addressOf(u)">{{ addressOf(u) }}</span>
          <span
            class="up-item__health"
            :class="`up-item__health--${healthMeta(u).status}`"
            :title="`探活时间 ${formatChecked(u.last_checked) || '—'}`"
          >
            <NeumorphismSpinner v-if="u.connectivity === 'connecting'" :size="12" />
            {{ healthMeta(u).label }}
          </span>
          <NeumorphismTag v-if="authBadge(u)" :variant="authBadge(u)!.variant" :size="11">{{ authBadge(u)!.label }}</NeumorphismTag>
          <span v-if="formatCheckedShort(u.last_checked)" class="up-item__time">{{ formatCheckedShort(u.last_checked) }}</span>
        </div>
        <!-- 错误只在真有的时候占一行（占位式隐藏会让卡片高度在有无错误间跳） -->
        <div v-if="u.last_error" class="up-item__err" :title="u.last_error">{{ u.last_error }}</div>
      </NeumorphismCard>
    </div>
  </div>
</template>

<style scoped>
.up-page { padding: 16px; display: flex; flex-direction: column; gap: 14px; font-size: 13px; }
.up-header { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; }
.up-title { font-size: var(--nm-font-lg); font-weight: 600; }
.up-sub { color: var(--nm-text-secondary, #888); margin-top: 2px; max-width: 520px; }
/* 运行形态提示（内嵌 / 独立）：说明归属，不隐藏任何操作。 */
.up-mode { color: var(--nm-text-secondary, #888); margin-top: 6px; max-width: 520px; font-size: 12px; line-height: 1.5; }
.up-actions { display: flex; gap: 8px; flex-shrink: 0; }
.up-error-card {
  padding: var(--panel-space-10) var(--panel-space-12);
  color: var(--nm-color-error);
  font-size: 12px;
  line-height: 1.55;
  overflow-wrap: anywhere;
}
/* 表单卡带 `no-padding`：否则 .nm-card__body 的 24px 与 14px 叠加成 38px，
   而且根上的 flex+gap 只对唯一子节点生效（等于没有 gap）。 */
.up-form { padding: 14px; display: flex; flex-direction: column; gap: var(--panel-space-12); }
.up-form-title { font-weight: 600; }
.up-field { display: flex; flex-direction: column; gap: 4px; }
.up-field span { font-size: 12px; color: var(--nm-text-secondary, #888); }
.up-row { display: flex; gap: 10px; align-items: flex-end; }
.up-row__grow { flex: 1; min-width: 0; }
.up-row__port { width: 140px; flex-shrink: 0; }
.up-hint { font-size: 12px; color: var(--nm-text-secondary, #888); line-height: 1.5; }
.up-error { color: var(--nm-color-error); font-size: 12px; }
.up-form-actions { display: flex; justify-content: flex-end; gap: 8px; }
/* 紧凑网格（2026-10 布局改）：宽屏一列放 2-3 个上游。
   `minmax(min(100%, 340px), 1fr)` 让窄屏自动退化为单列，不需要媒体查询。
   间距 10px：卡片自身已有 12px 圆角与凸起阴影，8px 时相邻两卡的投影会粘连。 */
.up-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(100%, 340px), 1fr));
  gap: 10px;
  align-items: start;
}
.up-empty { display: flex; justify-content: center; }
.up-loading-hint {
  font-size: 12px;
  color: var(--nm-text-secondary, #888);
  padding: 10px 2px;
}

/* 单个上游：两层信息（身份行 + 运行态行），错误只在有时加一行。
   身份行 = 状态点 · 名称 · 标签 …… 操作（右侧贴边）；
   运行态行 = 地址 …… 连通性 · 认证 · 探活时间（同样右对齐）。
   两行的**左边缘对齐**（运行态行让出状态点宽度），右边缘由两端对齐收齐，
   整张卡片因此有两条可扫读的竖直基线，而不是两行各自漂移。 */
.up-item {
  position: relative;
  padding: 10px 12px;
  min-width: 0;
}
/* 卡片内的三行（身份 / 运行态 / 错误）是插槽内容，而 NeumorphismCard 固定把
   默认插槽包进**唯一**子节点 `.nm-card__body`：写在卡片根上的 `display:flex;
   flex-direction:column; gap:6px` 只对一个孩子生效 —— 等于没有 gap，三行零间距
   贴合，只靠各自 min-height 撑着。节奏必须挂在 body 上。 */
.up-item :deep(.nm-card__body) {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}
/* 离线卡片：极淡的错误底色（3% 混白/混黑都跟随主题），一眼分出「这台不通」。
   特异性 `.up-item.up-item--offline` 高于组件自身的 `.nm-card`。 */
.up-item.up-item--offline {
  background-color: color-mix(in srgb, var(--nm-color-error) 4%, var(--nm-surface-color));
}
.up-item__head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
  min-height: 24px;
}
/* 名称是这一行的主语：不再有 46% 上限，靠 flex 收缩 + 省略号让步，
   空间先给名称，标签与按钮（flex-shrink: 0）不会被挤没。 */
.up-item__name {
  flex: 0 1 auto;
  min-width: 0;
  font-size: 13px;
  font-weight: 600;
  line-height: 1.25;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.up-item__grow { flex: 1 1 auto; min-width: 8px; }
.up-item__actions { display: flex; gap: 2px; flex-shrink: 0; }
/* 操作是卡片里的**第二层**动作：ghost 无阴影，默认不抢名称与状态。
   24px 高（默认 raised 26 档实测 34px，占去卡片近一半高度）。
   只在精确指针（鼠标）上压缩尺寸；触屏保持组件的 44px 可点区。 */
@media (hover: hover) and (pointer: fine) {
  .up-item__actions :deep(.nm-button) {
    min-height: 24px;
    height: 24px;
    padding: 0 8px;
    font-size: 12px;
    box-shadow: none;
  }
}
.up-item__act--danger:hover {
  color: var(--nm-color-error, #d64545);
}

/* 运行态行：12px（身份行是 13px），比身份行低一档；与名称左对齐。 */
.up-item__meta {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  padding-left: 14px; /* = 状态点 8px + 间距 6px：与名称左边缘对齐 */
  font-size: 12px;
  color: var(--nm-text-secondary, #888);
  /* 与 Tag 同档：`NeumorphismTag :size="11"` 落在 sm 锚点 = 22px 高，
     这里写 20px 挡不住 —— 带认证徽标的卡比不带的高 2px，同一 grid 行里底边差 2px。 */
  min-height: 22px;
}
/* 地址是第一让位者：窄了就省略，悬停有全量 */
.up-item__url {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--nm-font-mono, monospace);
  font-size: 12px;
  /* 不再叠 opacity：父级 `.up-item__meta` 已是 --nm-text-secondary，
     再乘 0.75 会变成"次要色×0.75"的双重压暗，与相邻文字深浅不一 */
}
.up-item__health {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: 0 0 auto;
  white-space: nowrap;
}
/* 连通性用色区分（状态点之外的第二重信号）：通了绿、断了红、连接中保持次要色 */
.up-item__health--online { color: var(--nm-color-success, #27ae60); }
.up-item__health--offline { color: var(--nm-color-error, #d64545); }
.up-item__time {
  flex: 0 0 auto;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  /* 原先 opacity:0.6 叠在 secondary 上 → 亮色主题实际约 1.9:1，几乎读不出 */
}
.up-item__err {
  padding-left: 14px; /* 与名称 / 地址同一条左基线 */
  font-size: 12px;
  line-height: 1.55;
  color: var(--nm-color-error, #d64545);
  /* 允许两行：原先 nowrap + 省略号，只有鼠标悬停的 `:title` 能看到全文 ——
     触屏没有 hover，等于永远读不到错误原因。两行 + 省略号是折中。 */
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  overflow-wrap: anywhere;
}

/* 窄屏（手机/窄侧栏）：单列，且运行态行允许换行不挤成一坨 */
/* 断点统一到 767.98（与 SettingsView / useTouchDevice.isMobile 一致）：
   原先这里是孤零零的 520，而卡片在 640–767 之间已经明显拥挤
   （地址 + 连通性 + 认证徽标 + 时间挤一行）。 */
@media (max-width: 767.98px), (pointer: coarse) and (max-height: 520px) {
  .up-item__meta { flex-wrap: wrap; row-gap: var(--panel-space-2); }
  .up-item__url { flex: 1 1 100%; }
}
</style>
