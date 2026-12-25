<script setup lang="ts">
//! 会话切换面板（入口行「会话」按钮弹出，多会话 2026-09）。
//!
//! 列出当前智能体名下的全部会话（本地 / 各平台私聊、群聊 / 其他），
//! 点击切换；当前会话高亮，运行中会话带忙碌点。每个会话拥有独立的
//! 模型上下文（Core 侧按会话投影，见 TrunkStore::snapshot_for）。
//!
//! 业务通道的展示与绑定由 Panel 扩展钩子提供。
//! 「工作区名 · 对话名」（Core 下发），标签均为「工作区」。点选语义由
//! App 侧双向绑定——选通道 = 激活对应 (工作区, 对话)、选默认会话 =
//! 取消激活（2026-09-14 / 2026-10 多对话扩展）。
//!
//! 通用化（03b §1.3 / §4.3）：非 local 会话按 `platform` 字符串分组
//! （组键 `<platform>-dm / <platform>-group`，行内标签配色类 `.tag-dm /
//! .tag-group`）；分组标题取 `state.instances` 中 platform 匹配条目的
//! `session_labels`——无 labels 回退 `<display_name> 私聊/群聊`、整个
//! platform 无匹配实例回退「私聊/群聊」（session-labels.ts）。

import { computed } from 'vue';
import { state } from '../store';
import { panelSessionPresentation } from '../extensions/registry';
import { sessionScopedKey } from '../keys';
import { sessionLabelsFor } from '../session-labels';
import { effectiveSessionApi } from '../session-api';
import { type SessionInfo } from '../protocol';

const props = defineProps<{
  /** 当前智能体 id（只显示归属该智能体的会话）。 */
  activeTeamId?: string | null;
  /** 当前选中会话 id。 */
  activeSessionId: string;
}>();

const emit = defineEmits<{ select: [id: string, core: string | null] }>();

interface SessionTag {
  group: string;
  label: string;
  tag: string;
  /** 标签配色键（默认同分组；工作区通道独立配色）。 */
  tagKey: string;
  /** 平台分组元信息（local / other 为 null）——分组标题文案与排序用。 */
  platform: string | null;
  kind: 'dm' | 'group' | null;
}

function sessionTag(session: SessionInfo): SessionTag {
  const parts = session.id.split(':');
  const platform = parts[0] ?? '';
  const scope = parts[1] ?? '';
  if (platform === 'local') {
    const presentation = panelSessionPresentation(session);
    if (presentation) {
      return { group: 'local', label: session.nickname || session.id, tag: presentation.tag, tagKey: presentation.tagTone ?? 'local', platform: null, kind: null };
    }
    return { group: 'local', label: session.nickname || session.id, tag: 'Local', tagKey: 'local', platform: null, kind: null };
  }
  if (!platform) {
    return { group: 'other', label: session.nickname || session.id, tag: '其他', tagKey: 'other', platform: null, kind: null };
  }
  // 通用平台分组（03b §1.3）：组键 `<platform>-dm / <platform>-group`；
  // 行内标签只区分私聊/群，平台上下文由分组标题承载。
  if (scope === 'group') {
    return {
      group: `${platform}-group`,
      label: session.group_name || session.id,
      tag: '群',
      tagKey: 'group',
      platform,
      kind: 'group',
    };
  }
  return {
    group: `${platform}-dm`,
    label: session.nickname || session.id,
    tag: '私聊',
    tagKey: 'dm',
    platform,
    kind: 'dm',
  };
}

interface GroupBucket {
  key: string;
  platform: string | null;
  kind: 'dm' | 'group' | null;
  sessions: SessionInfo[];
}

/** 分组排序位次：local 恒最前，other 殿后，平台组居中。 */
function groupRank(bucket: GroupBucket): number {
  if (bucket.key === 'local') return 0;
  if (bucket.key === 'other') return 2;
  return 1;
}

/** 分组标题：内置组固定文案；平台组取 session_labels（03b §4.3，带回退）。 */
function groupLabel(bucket: GroupBucket): string {
  if (bucket.key === 'local') return 'Local';
  if (bucket.key === 'other' || !bucket.platform) return '其他';
  const labels = sessionLabelsFor(bucket.platform);
  return bucket.kind === 'group' ? labels.group : labels.dm;
}

/** 当前智能体的会话（按最近活跃倒序，分组展示）。
 *
 *  分组顺序（03b §4.3 S3，保持稳定）：local 固定最前 → 平台组（qq 优先，
 *  其余按 platform 字典序；同平台 dm 先于 group）→ other 殿后。 */
const groups = computed(() => {
  const active = props.activeTeamId ?? state.teams[0]?.id ?? null;
  const visible = state.sessions.filter((s) => (s.team_id ?? null) === active);
  const buckets = new Map<string, GroupBucket>();
  for (const session of visible) {
    const tag = sessionTag(session);
    let bucket = buckets.get(tag.group);
    if (!bucket) {
      bucket = { key: tag.group, platform: tag.platform, kind: tag.kind, sessions: [] };
      buckets.set(tag.group, bucket);
    }
    bucket.sessions.push(session);
  }
  return [...buckets.values()]
    .sort((a, b) => {
      if (groupRank(a) !== groupRank(b)) return groupRank(a) - groupRank(b);
      // 不再给任何平台排前：平台名由模块声明，Panel 认识具体名字就等于把
      // "哪个平台更重要"写死在这里。按名称字典序，稳定且对所有平台一致。
      if (a.platform !== b.platform) {
        return (a.platform ?? '').localeCompare(b.platform ?? '');
      }
      return (a.kind === 'group' ? 1 : 0) - (b.kind === 'group' ? 1 : 0);
    })
    .map((bucket) => ({
      key: bucket.key,
      label: groupLabel(bucket),
      sessions: bucket.sessions.sort((a, b) => (b.last_active ?? 0) - (a.last_active ?? 0)),
    }));
});

function isBusy(session: SessionInfo & { core?: string | null }): boolean {
  // 活动态键是三元 (core, team, session_id)（2026-11 新 Core 口径）：同名
  // 跨 core、跨人格都不串显"运行中"。session 自带 team_id（Core 会话对象）。
  const activity =
    state.activities[sessionScopedKey(session.core, session.team_id, session.id)];
  return !!activity && activity.phase !== 'completed';
}

function pick(session: SessionInfo & { core?: string | null }) {
  // 把**这一行自己的归属 core** 一起交出去：多上游下两台机器可以有同名会话，
  // 只传 id 会让 App 靠"猜"落到另一台（点 B 台的会话却切到 A 台的同名会话）。
  emit('select', session.id, session.core ?? null);
}

/**
 * 该会话的 API 徽标（2026-12「按会话管理 API」）。
 *
 * 只在**有会话级选择**时显示：那是用户主动为这条会话做的决定，值得在列表里
 * 一眼看见（否则切来切去时"这条到底用哪个模型"只能逐个点开卡片查）。跟随
 * agent/全局的会话不显示——每行都挂一个 provider 名会把列表淹掉，而"跟随"
 * 本身就是默认状态，不需要重复声明。
 */
function apiBadge(session: SessionInfo & { core?: string | null }): string | null {
  // core 用**该会话自己的**归属，不是当前选中的区域：多台上游下同一份会话
  // 列表里混着不同 core 的会话，用 activeRegion 会把"A core 的会话"拿去查
  // "B core 的覆盖表"，徽标要么消失要么显示别人的 profile。
  const effective = effectiveSessionApi(
    state,
    session.id,
    session.team_id ?? props.activeTeamId ?? null,
    session.core ?? null,
  );
  // 只有**非空覆盖**才显示徽标；「显式跟随」也是 explicit，但用户已经
  // 取消独立指定，不能继续在列表里标成固定模型（否则像清除失败）。
  if (!effective.hasOverride) return null;
  return effective.name || null;
}
/** 会话来源 Core（多上游聚合视图；null = 单上游不显示徽标）。 */
function coreBadge(session: SessionInfo & { core?: string | null }): string | null {
  return state.knownCores.size > 0 && session.core ? session.core : null;
}

</script>

<template>
  <div class="session-switcher">
    <div class="sw-head">
      <h2>会话</h2>
      <span class="sw-sub">每个会话独立上下文</span>
    </div>

    <div v-if="!groups.length" class="muted sw-empty">（当前智能体暂无会话）</div>


    <div v-for="group in groups" :key="group.key" class="sw-group">
      <div class="sw-group__title">{{ group.label }}</div>
      <!-- 行用 div[role=button]：工作区行内嵌下拉，button 内不得嵌交互元素 -->
      <div
        v-for="session in group.sessions"
        :key="`${session.core ?? ''}:${session.id}`"
        class="sw-item"
        :class="{ 'is-active': session.id === props.activeSessionId }"
        :title="session.id"
        role="button"
        tabindex="0"
        @click="pick(session)"
        @keydown.enter.self.prevent="pick(session)"
        @keydown.space.self.prevent="pick(session)"
      >
        <span class="sw-tag" :class="`tag-${sessionTag(session).tagKey}`">{{ sessionTag(session).tag }}</span>
        <span class="sw-label">{{ sessionTag(session).label }}</span>
        <span
          v-if="apiBadge(session)"
          class="sw-api"
          :title="`本会话固定使用 ${apiBadge(session)}（会话级 API 覆盖）`"
        >{{ apiBadge(session) }}</span>
        <span v-if="coreBadge(session)" class="sw-core">{{ coreBadge(session) }}</span>
        <span v-if="isBusy(session)" class="sw-busy">●</span>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* 会话级 API 徽标：强调色边框而不是实底——它表达"这条会话有额外约束"，
   不该和运行状态（●）、来源 Core 抢同一档视觉重量。 */
.sw-api {
  max-width: 96px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 10px;
  padding: 0 5px;
  border-radius: 4px;
  border: 1px solid var(--nm-border-subtle, rgba(128, 128, 128, 0.3));
  color: var(--nm-text-secondary);
  flex-shrink: 0;
}
.sw-core {
  font-size: 10px;
  padding: 0 5px;
  border-radius: 4px;
  background: var(--panel-hover);
  color: var(--nm-text-secondary);
  flex-shrink: 0;
}

.session-switcher {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 260px;
}
.sw-head { display: flex; align-items: baseline; gap: 8px; }
.sw-head h2 { margin: 0; font-size: 15px; font-weight: 700; color: var(--nm-text-primary); }
.sw-sub { font-size: 11px; color: var(--nm-text-secondary); }
.sw-empty { margin: 0; font-size: 12px; }

.sw-group { display: flex; flex-direction: column; gap: 4px; }
.sw-group__title {
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--nm-text-secondary);
}
.sw-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 9px;
  border: 1px solid transparent;
  border-radius: 9px;
  background: transparent;
  color: var(--nm-text-primary);
  font-size: 12.5px;
  text-align: left;
  cursor: pointer;
  transition: background 0.15s ease, border-color 0.15s ease;
}
/* 触屏命中高度（2026-11 移动端体检）：`.sw-item` 是 `div[role=button]`，
   **不是** `<button>` —— ui-frame 在 `pointer: coarse` 下给
   `:where(button)` 挂的 `min-height: 44px` 对 div 根本挂不上，于是手机上
   它实测只有 ~30px 高（padding 6 + 12.5px 字行高）。它是移动端会话弹层里的
   **主操作目标**（点一行就切会话），误触代价是切错会话。
   按输入方式判（不是视口宽度）：手机横屏同样需要。 */
@media (pointer: coarse) {
  .sw-item {
    min-height: 44px;
  }
}
.sw-item:hover { background: var(--panel-hover); }
.sw-item.is-active {
  border-color: var(--panel-accent);
  background: var(--panel-accent-soft);
}
.sw-tag {
  flex: 0 0 auto;
  font-size: 10px;
  padding: 1px 7px;
  border-radius: 999px;
  background: var(--panel-hover);
  color: var(--nm-text-secondary);
}
.sw-tag.tag-local { color: #0ea5e9; }
.sw-tag.tag-accent { color: #14b8a6; }
.sw-tag.tag-dm { color: #2ea46e; }
.sw-tag.tag-group { color: #f59e0b; }
.sw-label {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sw-busy { color: var(--panel-ok, #2ea46e); font-size: 10px; }
</style>
