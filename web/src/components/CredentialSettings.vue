<script setup lang="ts">
//! 凭证管理（设置 → 面板 → 凭证）。
//!
//! ## 这一页只做两件事
//!
//! 1. **列已存凭证**——只有目标名、键名、更新时间。值永远不显示，Core 也没有
//!    "读回明文"的命令：这是刻意留的空缺，想改就重填一次。
//! 2. **发起索取 / 撤销**——发 `RequestCredential` / `DeleteCredential`。
//!
//! 填写界面不在这里，在根部的 `CredentialDialog`：索取可能由任意功能触发
//! （将来工具也能发起），弹层绑到某个页面上会让"不在那个页面就看不到"成为
//! 新的静默失败。
//!
//! ## 为什么"添加"是一个动作而不是一个表单
//!
//! 要哪些字段由 Core 的**目标表**决定（小红书要 `web_session`，微博要另外几个）
//! 并且会随站点改版而变。面板不该内置这份知识——它只发一个语义目标名
//! （`xiaohongshu`），拿回一份带分步指引的请求再渲染。

import { computed, onMounted } from 'vue';
import NeumorphismButton from '@echolab-auto/ui-frame/components/NeumorphismButton';
import NeumorphismCard from '@echolab-auto/ui-frame/components/NeumorphismCard';
import NeumorphismIcon from '@echolab-auto/ui-frame/components/NeumorphismIcon';
import { sendCommand } from '../connection';
import { state } from '../store';
import { confirmDialog } from '../confirm';

/** 可供索取的目标。Core 侧是唯一真值（`credential_store::BUILTIN_TARGETS`），
 *  面板这里只维护"要不要在界面上露出"以及显示名——加一个站点要两边都动，
 *  但漏了这边只是"界面上看不到"，不会让功能坏掉（命令仍可发）。
 */
const TARGET_LABELS: Record<string, string> = {
  xiaohongshu: '小红书',
};

const stored = computed(() => state.credentials);

function labelOf(target: string): string {
  return TARGET_LABELS[target] ?? target;
}

/** 相对时间：凭证过期与否是用户最关心的事，绝对时间戳反而难读。 */
function ago(ms: number): string {
  if (!ms) return '未知';
  const diff = Date.now() - ms;
  if (diff < 0) return '刚刚';
  const minutes = Math.floor(diff / 60000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.floor(hours / 24)} 天前`;
}

function request(target: string) {
  sendCommand({ RequestCredential: { target } });
}

async function remove(target: string) {
  const ok = await confirmDialog(
    `确定撤销「${labelOf(target)}」的凭证？\n\n` +
      '本地存储会立刻删除。已经出现在会话历史或日志里的旧值不会因此变得安全——' +
      '脱敏表仍会继续打码它。',
    { title: '撤销凭证', confirmText: '撤销', danger: true }
  );
  if (!ok) return;
  sendCommand({ DeleteCredential: { target } });
}

onMounted(() => {
  // 进页面拉一次：清单是 Core 的真值，不在前端缓存（也没有"上次的快照"
  // 可用——凭证可能在这一页打开之前被别的入口改过）。
  sendCommand('RequestCredentialList');
});
</script>

<template>
  <div class="cred-settings">
    <NeumorphismCard :elevation="1" no-padding class="cred-card">
      <div class="cred-card__head">
        <h3 class="cred-card__title">第三方凭证</h3>
        <p class="cred-card__desc">
          面板上有些功能要按<strong>你自己的账号身份</strong>去访问第三方站点。
          凭证只存在本机（<code>credentials.json</code>，权限 600），提交即进入脱敏表：
          此后它出现在工具结果、模型请求、对外消息里都会被替换成占位符。
        </p>
      </div>

      <div v-if="stored.length === 0" class="cred-empty">
        <NeumorphismIcon name="lock" size="md" />
        <span>还没有配置任何凭证</span>
      </div>

      <ul v-else class="cred-list">
        <li v-for="item in stored" :key="item.target" class="cred-item">
          <div class="cred-item__main">
            <span class="cred-item__name">{{ labelOf(item.target) }}</span>
            <span class="cred-item__meta">
              {{ item.fields.length }} 个字段 · 更新于 {{ ago(item.updated_at_ms) }}
            </span>
            <!-- 键名可以露：它是"存了什么"，不是"值是什么"。用户靠它判断
                 自己当初填的是整串 cookie 还是只填了 web_session。 -->
            <code class="cred-item__fields">{{ item.fields.join(' · ') }}</code>
          </div>
          <div class="cred-item__actions">
            <NeumorphismButton :size="32" variant="glass" @click="request(item.target)">
              重新填写
            </NeumorphismButton>
            <NeumorphismButton :size="32" variant="glass" @click="remove(item.target)">
              撤销
            </NeumorphismButton>
          </div>
        </li>
      </ul>

      <div class="cred-add">
        <span class="cred-add__label">添加：</span>
        <NeumorphismButton
          v-for="(label, target) in TARGET_LABELS"
          :key="target"
          :size="32"
          variant="glass"
          @click="request(target)"
        >
          {{ label }}
        </NeumorphismButton>
      </div>
    </NeumorphismCard>
  </div>
</template>

<style scoped>
.cred-settings {
  display: flex;
  flex-direction: column;
  gap: var(--panel-space-16);
}

.cred-card__head {
  display: flex;
  flex-direction: column;
  gap: var(--panel-space-8);
}

.cred-card__title {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
  color: var(--nm-text-primary);
}

.cred-card__desc {
  margin: 0;
  font-size: 12px;
  line-height: 1.7;
  color: var(--nm-text-secondary);
}

.cred-card__desc code {
  font-size: 12px;
  padding: 0 3px;
  border-radius: var(--panel-radius-sm);
  background: var(--nm-surface-raised);
}

.cred-empty {
  display: flex;
  align-items: center;
  gap: var(--panel-space-8);
  padding: var(--panel-space-16) 0;
  font-size: 12px;
  color: var(--nm-text-placeholder);
}

.cred-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--panel-space-8);
}

.cred-item {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--panel-space-12);
  padding: var(--panel-space-12);
  border-radius: var(--panel-radius-md);
  background: var(--nm-surface-raised);
  /* 窄屏下按钮组换行而不是被压成竖条 */
  flex-wrap: wrap;
}

.cred-item__main {
  display: flex;
  flex-direction: column;
  gap: 3px;
  /* 允许收缩：长目标名不该把按钮组顶出可视区 */
  min-width: 0;
  flex: 1 1 220px;
}

.cred-item__name {
  font-size: 12px;
  font-weight: 600;
  color: var(--nm-text-primary);
}

.cred-item__meta {
  font-size: 12px;
  color: var(--nm-text-secondary);
}

.cred-item__fields {
  font-size: 12px;
  color: var(--nm-text-placeholder);
  /* 键名可能很长（整串 cookie 会被拆成几个键），允许折行 */
  word-break: break-word;
}

.cred-item__actions {
  display: flex;
  gap: var(--panel-space-8);
  flex-shrink: 0;
}

.cred-add {
  display: flex;
  align-items: center;
  gap: var(--panel-space-8);
  padding-top: var(--panel-space-12);
  border-top: 1px solid var(--nm-border-subtle);
  flex-wrap: wrap;
}

.cred-add__label {
  font-size: 12px;
  color: var(--nm-text-secondary);
}
</style>
