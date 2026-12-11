//! 消息正文链接 → 扩展动作（`linkAction`）的契约守护。
//!
//! ## 为什么需要这组测试
//!
//! 这条链路跨四个文件、三处转发，任何一处断了症状都一样：**点了没反应，且
//! 不报错**。修复前的链路就是这样——`MarkdownRenderer` 拦下相对链接并 emit
//! `docLink`，而 `MarkdownLazy` 没转发、`MessageItem` 没声明、`ChatView` 没
//! 监听，于是事件在中间静默消失。
//!
//! 这种断裂没有运行时痕迹（`preventDefault` 已经执行，浏览器连默认行为都
//! 不做），所以只能用**源码断言**把它钉住：每一段转发都要在，缺哪一段都能
//! 指出是哪一段。
//!
//! 行为测试（真的点一下）需要挂载 `MarkdownRenderer` + async chunk，那是
//! e2e 的活；这里守的是"接线没被删掉/改坏"。

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const src = (...parts: string[]) => readFileSync(join(here, '..', ...parts), 'utf-8');

const registry = src('extensions', 'registry.ts');
const extensionApi = src('extension-api.ts');
const markdownLazy = src('components', 'MarkdownLazy.vue');
const messageItem = src('components', 'MessageItem.vue');
const chatView = src('components', 'ChatView.vue');

describe('linkAction：扩展点本身', () => {
  it('钩子声明在 `PanelExtensionHooks` 上，且同步返回布尔', () => {
    // 同步是硬约束：壳在 click 里调用它，异步处理时 `preventDefault` 的时机
    // 已经没有意义（浏览器已经开始导航）。
    expect(registry).toContain('linkAction?(href: string, context: PanelSlotContext): boolean');
  });

  it('查询函数逐个问、第一个认领即停，异常算"不认领"', () => {
    expect(registry).toContain('export function panelLinkAction');
    // 一个扩展在 click 里抛错不该把用户的点击吞掉。
    expect(registry).toContain('linkAction failed');
  });

  it('从公开 SDK 导出（扩展只能依赖 `@echo-agent/panel`）', () => {
    expect(extensionApi).toContain('panelLinkAction');
  });
});

describe('linkAction：消息区接线（四段都要在）', () => {
  it('① MarkdownLazy 把 docLink 转发出来', () => {
    expect(markdownLazy).toMatch(/\(event: 'docLink', href: string\): void/);
    expect(markdownLazy).toContain('@doc-link=');
  });

  it('② MessageItem 声明并上抛 doc-link', () => {
    expect(messageItem).toMatch(/\(event: 'doc-link', href: string\): void/);
    expect(messageItem).toContain("@doc-link=");
  });

  it('③ ChatView 用真实身份上下文调 panelLinkAction', () => {
    expect(chatView).toContain('panelLinkAction(href');
    // 上下文三件套：扩展按人格/上游干活，缺一项就会定位到"当前这个"而不是
    // "消息所属的这个"。
    expect(chatView).toMatch(/teamId: props\.activeTeamId \?\? null/);
    expect(chatView).toMatch(/sessionId: props\.sessionId/);
    expect(chatView).toMatch(/core: state\.activeRegion \?\? null/);
  });

  it('④ 模板上真的绑到了（声明了不绑定 = 死代码）', () => {
    expect(chatView).toContain('@doc-link="handleDocLink"');
  });
});
