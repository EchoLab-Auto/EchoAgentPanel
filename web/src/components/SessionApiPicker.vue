<script setup lang="ts">
//! 会话级 API 选择器（2026-11）。
//!
//! ## 为什么从「会话」面板搬到这里
//!
//! 会话级 API 覆盖是"**这个会话**的请求走哪个 provider"——它是当前会话的属性，
//! 而不是"挑一个会话"的动作。原来它挂在「会话」覆盖面板的每一行上（每个会话
//! 一个下拉），导致三个问题：
//! 1. 切会话时看不到自己现在用的是哪个 API（要打开面板才知道）；
//! 2. 行内下拉把行高撑起来，且点击要 `@click.stop` 才不会触发行选中——两套
//!    交互挤在同一行；
//! 3. 多个会话各配一次，改完不知道有没有生效。
//!
//! 现在挂在输入区状态行的 API 徽标上：**显示的就是当前会话生效的那个**，
//! 点开即可改，改完立刻回显。
//!
//! ## 持久化的真实边界（必须在界面上说清）
//!
//! Core 的 `SetSessionApi` 对任意会话都生效（运行期内存覆盖），但**只有工作区
//! 通道**（`local:workspace:`）会把覆盖写进工作区对话的 JSON——其余会话重启
//! 后回到 persona 配置。组件据此在提示里区分，不承诺做不到的事。

import { computed, ref } from 'vue';
import NeumorphismPopover from '@echolab-auto/ui-frame/components/NeumorphismPopover';
import PanelIcon from './PanelIcon.vue';
import { sendCommand } from '../connection';
import { state } from '../store';
import {
  effectiveSessionApi,
  parseApiRef,
  profileMissing,
  sessionApiPersistent,
  sessionOverrideOf,
  setSessionOverrideOptimistic,
} from '../session-api';

const props = defineProps<{
  /** 目标会话（当前正在看的那个）。 */
  sessionId: string;
  /** 会话归属人格（命令必须显式带 team_id：没有默认人格）。 */
  teamId: string | null;
  /** 会话归属 core（多上游时定向，否则命令可能落到别的节点）。 */
  core: string | null;
}>();

/**
 * 生效 API 由本组件自己解析（`../session-api` 是唯一口径）。
 *
 * 为什么不用 props 传：状态行与侧栏卡片都要显示同一件事，各自持有一份"已解析
 * 好"的值就会分叉（2026-10 就是这么出现"卡片说 deepseek、徽标说 kimi"的）。
 */
const effective = computed(() =>
  effectiveSessionApi(state, props.sessionId, props.teamId, props.core),
);

/**
 * 浮层开合状态。
 *
 * `NeumorphismPopover` **没有受控的 `visible` prop**（只有 `visible-change`
 * 事件与 `show/hide/toggle/isOpen` 暴露方法），所以这里不能 `v-model`——只
 * 跟踪它报上来的状态，供触发器画展开态与无障碍属性。
 */
const open = ref(false);

/**
 * 浮层组件句柄。
 *
 * `NeumorphismPopover` 的可见性由**它自己**持有（没有受控 prop），所以
 * "选完就收起"必须调它暴露的 `hide()`——只改本地 `open` 只是改了我们自己的
 * 图标，面板会留在屏幕上（实测：选完仍开着，看着像没生效）。
 */
const popRef = ref<{ hide: () => void } | null>(null);

/** 收起浮层（选完 / 无需改动时统一走这里）。 */
function close() {
  popRef.value?.hide();
  open.value = false;
}

/** `local:workspace:` 通道才有持久化载体（Core 侧同判据）。 */
const persistent = computed(() => sessionApiPersistent(props.sessionId));

/**
 * 当前会话的覆盖值（空 = 跟随 agent 默认）。
 *
 * 区分"键不存在"（从未设过）与"键存在但为空"（用户明确选择跟随）：
 * `current` 两者都是空串，`explicitInherit` 才能分开——选项高亮与提示文案
 * 靠它，否则用户点完「跟随」看不出自己点过。
 *
 * 读的是**该会话所属 core** 的桶（见 `sessionOverrideOf`）：多台上游时每台
 * 各有一张覆盖表，读错桶会显示另一台机器的（或什么都读不到）。
 */
const current = computed(() => sessionOverrideOf(state, props.sessionId, props.core) ?? '');
const explicitInherit = computed(
  () => current.value === '' && sessionOverrideOf(state, props.sessionId, props.core) === '',
);

/**
 * 覆盖项里的**供应商名**（去掉可能的 `:模型` 段）。
 *
 * 覆盖值允许写成 `供应商:模型`（Core 的会话覆盖原样存这个字符串）。高亮与
 * "已选中"判定都只能按供应商比——否则 `kimi:k3` 会让 `kimi` 那一行看起来
 * 没被选中，用户以为自己的选择没生效。
 */
const currentSupplier = computed(() => parseApiRef(current.value).name);

/** 选项：首项 = 清除覆盖。 */
const options = computed(() => [
  {
    value: '',
    name: '跟随 agent 默认',
    detail: '清除本会话的 API 选择，交给 agent 自己的配置',
  },
  ...(state.api?.profiles ?? []).map((profile) => ({
    value: profile.name,
    name: profile.name,
    detail: [profile.provider, profile.model].filter(Boolean).join(' / '),
  })),
]);

/** 提交：空值 = 清除覆盖（`ClearSessionApi`），否则 `SetSessionApi`。 */
function choose(value: string) {
  if (!props.teamId) {
    close();
    return;
  }
  // 同一个决定重复点没有意义（含"已是跟随"再点跟随）。显式继承也算已表过态，
  // 所以这里只在"目标和现状都是同一个值"时短路。
  if (value === current.value) {
    close();
    return;
  }
  // 乐观更新：Core 若拒绝（profile 解析失败）会 emit Error，届时以回推为准。
  //
  // 清除时写**空串而不是删键**：空串 = "用户明确选择跟随"，Core 会把它存成
  // 显式继承（`profile: None`）。删键在本地看不出差别，但下一次工作区变更
  // 就会让 Core 把文档里的旧 `api_profile` 迁回来——那正是要消灭的行为。
  setSessionOverrideOptimistic(state, props.sessionId, props.core, value);
  const target = props.core ?? undefined;
  if (value) {
    sendCommand(
      { SetSessionApi: { team_id: props.teamId, session_id: props.sessionId, profile: value } },
      target,
    );
  } else {
    sendCommand(
      { ClearSessionApi: { team_id: props.teamId, session_id: props.sessionId } },
      target,
    );
  }
  // 不写任何本地存储：覆盖由 Core 持久化（`session_api_store`），随
  // `SessionApiOverrides` 事件回推。Panel 记第二份会在多浏览器场景下互相覆盖
  // ——A 设 deepseek、B 拿旧缓存回放 kimi，而 Core 的路由只可能是其中一个。
  close();
}

/**
 * 徽标悬停说明：生效层级 + profile 名 + 持久化边界。
 *
 * 为什么会带 profile 名：provider/model 是**解析结果**，而排障时要知道它
 * 出自哪个 profile（同一 provider 常有多个 profile 指向不同端点/key）。
 */
const triggerTitle = computed(() => {
  const { name, scope, label } = effective.value;
  const profile = name ? ` · profile「${name}」` : '';
  const missing = profileMissing(state, name, props.core)
    ? '（这台 Core 的供应商池里没有该 profile，实际回落顶层默认）'
    : '';
  const head = `当前会话 API：${label || '未知'}\n来源：${scope}${profile}${missing}`;
  // 两条路径现在都是"Core 持久化"——差别只在存哪：工作区对话写进对话文档
  // （模块的领域数据，Panel 的 ProDoc/工作区视图要读），其余通道写进
  // `echo-session-api-{persona}.json`。对用户是同一件事：重启后仍生效。
  return persistent.value
    ? `${head}\n点开可改为其它供应商（会写入该工作区对话）`
    : `${head}\n点开可改为其它供应商（由 Core 持久化，重启后仍生效）`;
});
</script>

<template>
  <!-- `position="auto"`：浮层内建 flips + 视口夹边。写死 `top` 时，只要
       内容比触发点上方的空间高，浮层就被顶到视口外（实测 1440×900 下
       y=-40，最上面两个选项点不到）。内容高度这边也做了收缩上限（见
       `.api-picker__list`），两条一起保证"永远整块在视口内"。 -->
  <NeumorphismPopover
    ref="popRef"
    position="auto"
    trigger="click"
    :width="280"
    class="api-picker"
    @visible-change="(visible: boolean) => (open = visible)"
  >
    <!-- 触发器：卡片里的一行（左标签 / 中当前值 / 右展开箭头），与
         「会话名称」「上下文容量」同一视觉节奏。 -->
    <button type="button" class="api-picker__trigger" :title="triggerTitle" :aria-expanded="open">
      <span class="api-picker__caption">API 配置</span>
      <span class="api-picker__value">
        <span class="api-picker__label">{{ effective.label || '未知' }}</span>
        <span v-if="effective.name" class="api-picker__source">{{ effective.scope }}</span>
      </span>
      <PanelIcon :name="open ? 'chevron-down' : 'chevron-right'" size="xs" tone="muted" />
    </button>

    <template #content>
      <div class="api-picker__panel" role="listbox" aria-label="会话 API">
        <div class="api-picker__head">
          <span class="api-picker__title">本会话 API</span>
          <span class="api-picker__scope">{{ effective.scope }}</span>
        </div>
        <!-- 选项区独立滚动：供应商池可能十几个 profile，全部铺开会让浮层
             高过视口（那就是"点不到"的直接原因）。头部与脚注留在滚动区外，
             滚到哪儿都看得见"这是改哪个会话的 API"。 -->
        <div class="api-picker__list">
          <button
            v-for="option in options"
            :key="option.value || '__persona__'"
            type="button"
            role="option"
            class="api-picker__option"
            :class="{ 'api-picker__option--active': option.value === currentSupplier }"
            :aria-selected="option.value === currentSupplier"
            @click="choose(option.value)"
          >
            <span class="api-picker__check" aria-hidden="true">
              <PanelIcon v-if="option.value === currentSupplier" name="check" size="xs" tone="accent" />
            </span>
            <span class="api-picker__text">
              <span class="api-picker__name">{{ option.name }}</span>
              <span v-if="option.detail" class="api-picker__detail">{{ option.detail }}</span>
            </span>
          </button>
        </div>
        <div class="api-picker__hint">
          <template v-if="explicitInherit">
            你已选择<b>跟随 agent 默认</b>；即使对话里留有旧的 API 记录也不会被采用。
          </template>
          <template v-else-if="effective.explicit">
            本会话已固定使用<b>{{ effective.name }}</b>；改设置页只影响没有会话级选择的会话。
          </template>
          <template v-else>
            当前用的是 agent / 全局配置（本会话未单独设置）。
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
/* 触发器：卡片里的一行（与「会话名称」「上下文容量」同节奏）。
   常态不画边框（卡片里已经有分隔线），悬停才浮现可点区域。 */
.api-picker__trigger {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-width: 0;
  padding: 3px 4px;
  margin: 0 -4px;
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
/* 来源层级（会话覆盖 / agent / 全局）：同名 provider/model 出自不同层级时
   唯一的区分线索，常驻但压低对比度。 */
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
  gap: 2px;
  min-width: 0;
}
.api-picker__head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  padding: 2px 6px 6px;
  border-bottom: 1px solid var(--nm-border-subtle, rgba(128, 128, 128, 0.2));
  margin-bottom: 4px;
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

/* 选项区滚动上限。
 *
 * 依据是**可用高度**而不是"多少个 profile"：浮层要整块落进视口，能给的
 * 高度 = 视口 −（头部 + 脚注 + 浮层内边距 + 触发点附近的余量）。
 * 320 是"再多也懒得滚"的舒适上限；120 是下限（再矮也要能看到两三项，
 * 否则滚动条本身成了主要交互）。用 dvh 兼顾移动端地址栏收起/展开。
 *
 * 实测过的反例：只写 `100dvh - 240px` 时，520px 高的窗口里浮层仍有
 * 390px 高、下沿溢出 13px（`bottom:533 > vh:520`）——这正是用户报的
 * "超出边界、按不到"。 */
.api-picker__list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  max-height: clamp(120px, calc(100dvh - 320px), 320px);
  overflow-y: auto;
  overscroll-behavior: contain;
}

.api-picker__option {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--nm-text-primary);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.api-picker__option:hover {
  background: var(--panel-hover);
}
.api-picker__option--active {
  background: color-mix(in srgb, var(--panel-accent) 14%, transparent);
}
.api-picker__check {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  flex: none;
}
.api-picker__text {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}
.api-picker__name {
  font-size: 12px;
}
.api-picker__detail {
  overflow: hidden;
  font-size: 11px;
  color: var(--nm-text-secondary);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.api-picker__hint {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 6px 6px 2px;
  border-top: 1px solid var(--nm-border-subtle, rgba(128, 128, 128, 0.2));
  margin-top: 4px;
  color: var(--nm-text-secondary);
  font-size: 10px;
  line-height: 1.5;
}
/* 第二行（持久化边界）单独降一档：它是"存在哪"的技术细节，不该和
   "这条会话现在听谁的"抢同一层的注意力。

   降档只能用 opacity，不能靠"更浅的文字色"：ui-frame 没有三级文字令牌，
   此前写的 `--nm-text-tertiary` 是**幻影令牌**（`lint-styles.mjs` 的历史
   缺陷名单里有它），始终走 fallback 到 secondary——两行颜色其实一模一样，
   注释里"降一档"只由 opacity 兑现。写回真实令牌，别再让那句注释骗人。 */
.api-picker__hint-note {
  color: var(--nm-text-secondary);
  opacity: 0.85;
}
</style>
