<script setup lang="ts">
//! Agent 切换器：悬浮在输入框左侧的 Agent 卡片（头像 + 名字 + 下拉三角），
//! 点击卡片向上拉出 Agent 列表，点击可切换当前对话的 Agent（team）。
//! 数据来自 state.teams（Core TeamsList 事件）；activeTeamId 为空时
//! 显示第一个 team（Core 的 default_id = 配置的第一个 team）。

import { computed, ref } from 'vue';
import NeumorphismStatusDot from '@echolab-auto/ui-frame/components/NeumorphismStatusDot';
import PanelPopover from './PanelPopover.vue';
import { state } from '../store';
import { coreDisplay } from '../state';
import {
  parseApiRef, effectiveSessionApi } from '../session-api';

const props = defineProps<{
  activeTeamId: string | null;
  /**
   * 当前正在看的会话 id（可空）。
   *
   * **为什么卡片需要它**：卡片显示的是"这个对话的请求实际会发给谁"。会话级
   * 覆盖（`state.sessionApiOverrides[sessionId]`）压过人格配置，只看
   * `team.api_profile` 会在"设了覆盖的会话"里显示错的模型——同一个界面里
   * 状态行徽标（`ChatView` 的 `apiEffective`）说 gpt、Agent 卡片说 deepseek
   * （2026-11 报障：用户以为"切到 gpt 后被自动换回 deepseek"，实际是新开
   * 的对话没有覆盖、回落 persona，而卡片从始至终没反映过覆盖）。
   *
   * 解析口径一律走 `../session-api` 的 `effectiveSessionApi`，不在本组件
   * 重新实现一遍。
   */
  sessionId?: string | null;
}>();
const emit = defineEmits<{ select: [id: string | null, core: string | null] }>();

const open = ref(false);
/** 卡片按钮 = 弹层锚点（PanelPopover 按它的 rect 定位，移动端则贴底全宽）。 */
const cardRef = ref<HTMLButtonElement | null>(null);

// 当前展示的 Agent：优先 (activeTeamId, activeRegion) 匹配；为空时取
// 第一个 team（默认）。同名 team 跨 core 时用 core 消歧。
const current = computed(() => {
  const teams = state.teams;
  if (!teams.length) return null;
  const active = props.activeTeamId
    ? teams.find(
        (t) =>
          t.id === props.activeTeamId &&
          (state.activeRegion == null || (t.core ?? null) === state.activeRegion),
      ) ?? teams.find((t) => t.id === props.activeTeamId)
    : undefined;
  return active ?? teams[0];
});

/** 选中高亮：同名 team 跨 core 时只高亮 activeRegion 那一条。 */
function isActive(team: { id: string; core?: string | null }): boolean {
  const activeId = props.activeTeamId ?? state.teams[0]?.id ?? null;
  if (team.id !== activeId) return false;
  if (state.activeRegion == null) return true;
  return (team.core ?? null) === state.activeRegion;
}

/** 多区域时才展示「运行区域」徽标（单区域零变化）。 */
function showRegion(core: string | null | undefined): boolean {
  return state.knownCores.size > 0 && !!core;
}

// 头像颜色：按名字 hash 从色板选色
const PALETTE = ['#5b8def', '#8b5cf6', '#ec4899', '#f59e0b', '#10b981', '#06b6d4', '#ef4444'];
function avatarColor(name: string): string {
  let h = 0;
  for (const ch of name) h = (h * 31 + (ch.codePointAt(0) ?? 0)) >>> 0;
  return PALETTE[h % PALETTE.length];
}

const avatarText = (name: string) => (name.trim()[0] ?? 'A').toUpperCase();

/**
 * 某个 team 的**人格级**默认模型（'' = 跟随全局默认）。
 *
 * 只用于菜单里列出各人格自己的配置：那些 team 没有"当前会话"上下文，拿
 * 会话覆盖去套它们是错的（会把本会话的覆盖显示到别人头上）。
 * **卡片**不用这个 —— 见下方 `currentModel`。
 */
function resolveModel(team: { api_profile?: string | null }): string {
  const ref = team.api_profile;
  if (!ref) return state.api?.model ?? '';
  // 引用可以写成 `供应商:模型`：`:模型` 段优先（与 Core 的 `apply_named_profile`
  // 同口径），否则用那条配置当前选中的模型。
  const parsed = parseApiRef(ref);
  const p = state.api?.profiles?.find((x) => x.name === parsed.name);
  return parsed.model || p?.model || '';
}
function teamModel(team: NonNullable<typeof state.teams>[number]): string {
  return resolveModel(team);
}

/**
 * 当前对话**实际生效**的模型（卡片主文本）。
 *
 * 走 `effectiveSessionApi` 的唯一口径（会话覆盖 → persona → 全局 → 顶层），
 * 与状态行徽标（`ChatView` 的 `apiEffective`）、侧栏会话卡片同源。
 *
 * 此前这里只读 `team.api_profile`，于是"设了会话级覆盖的对话"里卡片与徽标
 * 各说一套：徽标说 gpt、卡片说 deepseek（2026-11 报障，用户理解成"用了 gpt
 * 又被自动换回 deepseek"，实际是新开对话没有覆盖、回落 persona）。
 */
const currentApi = computed(() =>
  effectiveSessionApi(
    state,
    props.sessionId ?? null,
    props.activeTeamId ?? current.value?.id ?? null,
    // 这张卡片显示的是"切到这个人格后，当前会话会用哪个 API"。目标人格的
    // core 才是覆盖表的归属——用 activeRegion 会在"人格属于 A、选中项还是
    // B 的旧值"这一瞬间读到 B 的表。
    current.value?.core ?? null,
  ),
);

/** 卡片主文本：模型名；解析不到时回落人格级，避免卡片空一块。 */
const currentModel = computed(() =>
  currentApi.value.model || (current.value ? resolveModel(current.value) : ''),
);

/** 卡片悬停说明：这个模型从哪一层来（"为什么切了 agent 模型没变"的答案）。 */
const currentModelTitle = computed(() => {
  const { name, scope, label } = currentApi.value;
  const profile = name ? ` · profile「${name}」` : '';
  return `当前会话模型：${label || '未知'}\n来源：${scope}${profile}`;
});

function select(id: string, core: string | null) {
  open.value = false;
  emit('select', id, core);
}

// 外部点击 / Escape 的关闭统一交给 PanelPopover（pointerdown 捕获 + keydown），
// 不再自挂 document 监听：两套监听会互相抢先，表现为"点外面关不掉"或"选项点不动"。
</script>

<template>
  <div class="agent-switcher">
    <!-- Agent 卡片：头像 + 名字 + 下拉三角 -->
    <button
      ref="cardRef"
      class="agent-card"
      :disabled="!current"
      :title="current ? current.description || '切换 Agent' : '未配置 Agent'"
      @click="open = !open"
    >
      <span
        v-if="current"
        class="agent-card__avatar"
        :class="{ 'agent-card__avatar--off': !current.enabled }"
        :style="{ background: avatarColor(current.name) }"
      >
        {{ avatarText(current.name) }}
      </span>
      <span v-else class="agent-card__avatar agent-card__avatar--off">?</span>
      <span class="agent-card__name">{{ current?.name ?? '未配置' }}</span>
      <!-- 统一口径：主名 = 上游**配置名**（与设置页 / 会话徽标 / 命令路由键
           一致），区域名作 title 副注——卡片徽标只有 10px 字号，塞不下第二
           个名字（见 `state.ts::coreDisplay`）。 -->
      <span
        v-if="showRegion(current?.core)"
        class="agent-card__region"
        :title="coreDisplay(state, current?.core).title"
      >
        {{ coreDisplay(state, current?.core).name }}
      </span>
      <span v-if="currentModel" class="agent-card__model" :title="currentModelTitle">
        {{ currentModel }}
      </span>
      <!-- 默认朝上（提示菜单向上弹出），打开时旋转 180° 朝下。
           线宽 2（§8：14px 显示档的标准线宽；2.5 仅用于 ≤12px 微图标补偿）；
           几何来自注册表 `chevron-up`。 -->
      <PanelIcon
        class="agent-card__caret"
        :class="{ 'agent-card__caret--rot': open }"
        name="chevron-up"
        :size="14"
      />
    </button>

    <!-- Agent 列表：交给 PanelPopover（Teleport 到 body + 固定定位）。
         为什么不用就地 absolute 弹层（2026-10 修复）：入口行在窄屏是横向滚动
         容器（`overflow-x: auto`），CSS 规定此时 `overflow-y` 由 visible 计算为
         auto —— 向上弹出的菜单整个落在容器裁剪区外，移动端点了卡片**什么都看
         不到**（实测 375×812：菜单 y=466..632、entry-row top=640，elementFromPoint
         命中消息区）。Teleport 出去后不再受任何祖先裁剪，桌面/移动同一套。 -->
    <PanelPopover
      v-model="open"
      :anchor="cardRef"
      width="360px"
      max-height="52vh"
    >
      <div class="agent-menu">
        <div v-if="state.teams.length === 0" class="agent-menu__empty">（未配置 Team 成员）</div>
        <div
          v-for="team in state.teams"
          :key="`${team.core ?? ''}:${team.id}`"
          class="agent-menu__item"
          :class="{ 'agent-menu__item--active': isActive(team) }"
          @click="select(team.id, team.core ?? null)"
        >
          <span
            class="agent-card__avatar agent-menu__avatar"
            :class="{ 'agent-card__avatar--off': !team.enabled }"
            :style="{ background: avatarColor(team.name) }"
          >
            {{ avatarText(team.name) }}
          </span>
          <span class="agent-menu__name">{{ team.name }}</span>
          <span
            v-if="showRegion(team.core)"
            class="agent-menu__core"
            :title="coreDisplay(state, team.core).title"
          >
            {{ coreDisplay(state, team.core).name }}
          </span>
          <span v-if="teamModel(team)" class="agent-menu__model" :title="teamModel(team)!">
            {{ teamModel(team) }}
          </span>
          <NeumorphismStatusDot
            :status="team.enabled ? 'online' : 'offline'"
            :size="8"
          />
        </div>
      </div>
    </PanelPopover>
  </div>
</template>

<style scoped>
.agent-switcher {
  position: relative;
  flex: 0 0 auto;
}

/* Agent 卡片：玻璃质感 pill */
.agent-card {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  height: 34px;
  padding: 0 10px 0 4px;
  border: 1px solid var(--panel-glass-border);
  border-radius: 999px;
  background: color-mix(in srgb, var(--nm-surface-raised) 42%, transparent);
  /* 玻璃档位（2026-11）：过去这里硬编码 20px + saturate(1.6)，与浮层各自
     一套值。统一到 `--panel-glass-filter` 后，Retina 折半与系统「降低
     透明度」降级对它一并生效。 */
  backdrop-filter: var(--panel-glass-filter);
  -webkit-backdrop-filter: var(--panel-glass-filter);
  color: var(--nm-text-primary);
  font-size: 12px;
  cursor: pointer;
  box-shadow: 0 8px 20px rgba(0, 0, 0, 0.35);
  transition: background 0.15s ease, transform 0.15s ease;
}
.agent-card:hover {
  background: color-mix(in srgb, var(--nm-surface-raised) 65%, transparent);
  transform: translateY(-1px);
}
.agent-card:disabled {
  cursor: default;
  opacity: 0.7;
  transform: none;
}

.agent-card__avatar {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border-radius: 50%;
  color: #fff;
  font-size: 13px;
  font-weight: 600;
  flex: 0 0 auto;
  user-select: none;
}
.agent-card__avatar--off {
  background: color-mix(in srgb, var(--nm-text-placeholder) 60%, transparent) !important;
  color: var(--nm-text-secondary, #bbb);
}

.agent-card__name {
  max-width: 120px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.agent-card__model {
  max-width: 150px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  /* 12px：与消息元信息、设置页同一档（2026-12 手机端体检）。 */
  font-size: 12px;
  color: var(--nm-text-secondary);
}

/* 尺寸由 `:size="14"` 给，这里只管排版与旋转。 */
.agent-card__caret {
  flex: 0 0 auto;
  opacity: 0.7;
  transition: transform 0.15s ease;
}
.agent-card__caret--rot {
  transform: rotate(180deg);
}

/* 上拉菜单：毛玻璃面板，位于卡片上方（卡片贴屏幕底部，向下会溢出视口） */
/* 列表本体只负责排布：背景/边框/阴影/定位/滚动全部由 PanelPopover 承担
   （Teleport 到 body，不再被入口行这个横向滚动容器裁剪）。 */
.agent-menu {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.agent-menu__empty {
  padding: 10px 12px;
  font-size: 12px;
  color: var(--nm-text-secondary, #999);
}

.agent-menu__item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 10px;
  border-radius: 10px;
  cursor: pointer;
  transition: background 0.15s ease;
}
.agent-menu__item:hover {
  background: rgba(255, 255, 255, 0.06);
}
.agent-menu__item--active {
  background: color-mix(in srgb, var(--nm-primary-color, #5b8def) 18%, transparent);
  outline: 1px solid color-mix(in srgb, var(--nm-primary-color, #5b8def) 40%, transparent);
}

.agent-menu__avatar {
  width: 24px;
  height: 24px;
  font-size: 12px;
}
.agent-card__region {
  margin-left: 6px;
  padding: 0 5px;
  border-radius: 6px;
  /* 10 → 12：与全局最小字号同档（2026-12 手机端体检）。窄屏隐藏，桌面仍显示。 */
  font-size: 12px;
  line-height: 15px;
  opacity: 0.7;
  background: rgba(127, 127, 127, 0.18);
  white-space: nowrap;
}
.agent-menu__core {
  margin-left: 6px;
  padding: 0 5px;
  border-radius: 6px;
  font-size: 12px;
  line-height: 16px;
  opacity: 0.7;
  background: rgba(127, 127, 127, 0.18);
  white-space: nowrap;
}
.agent-menu__name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
}

.agent-menu__model {
  margin-left: auto;
  max-width: 160px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  color: var(--nm-text-secondary);
}

/* 窄屏收敛（2026-10 修复）：卡片曾是 213.9px / 359px 入口行（60%），
   把「会话 / 任务 / 模型」等按钮全挤进横滚。区域徽标信息冗余（菜单里每条
   仍带），移动端隐藏；名字与模型名收紧后卡片 ≈120px，入口行一屏能露出
   前 3 个按钮。 */
@media (max-width: 767.98px) {
  .agent-card {
    gap: 6px;
    padding: 0 8px 0 3px;
  }
  .agent-card__name {
    max-width: 84px;
  }
  /* 2026-12：模型名从 64 收到 46 —— 实测卡片 147px，超出「不吃掉入口行」
     的 140 上限（5 个视口全部断言失败），而入口行是 375 屏上一屏能露出
     几个按钮的唯一预算。完整的 provider/model 另有两处常驻：输入区上方的
     状态行、以及本卡片向上弹出的菜单（带 title）。 */
  .agent-card__model {
    max-width: 46px;
  }
  .agent-card__region {
    display: none;
  }
}
</style>
