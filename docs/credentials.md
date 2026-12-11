# 凭证索取（Cookie 不走配置）

> 设置 → 面板 → 凭证。给"需要用户自己的第三方登录态"的功能用（抓小红书 / 微博 / 知乎的内容、访问自建鉴权服务）。
> 真值在 Core：`document/core/credentials.md`。本文只说**面板这一侧**怎么接的、为什么这么接。

## 为什么不能走配置文件

`[agent].api_key` 那种"存明文、读时打码、设置页能看尾号"的做法，对 cookie 不够：

| 差异 | `api_key` | 第三方登录态 |
|---|---|---|
| 回显 | 能看尾号 | **任何路径都不回显** |
| 形状 | 单个字符串 | 一组具名键（`web_session` / `a1` / `webId`…），站点改版就变 |
| 生命周期 | 用户改配置 | 过期 / 轮换 / 撤销都可能随时发生 |

所以 Core 侧是一条独立的"临时索取"通道，面板侧没有第二个实现。

## 面板的三个落点

| 落点 | 文件 | 职责 |
|---|---|---|
| 事件归约 | `state.ts`（`CredentialRequested` / `CredentialResolved` / `CredentialList`） | 三份状态：`credentialRequest`（当前索取）、`credentials`（元信息清单）、`credentialError`（上次失败原因） |
| 填写弹层 | `components/CredentialDialog.vue` | **挂在 App 根**，不在设置页里 |
| 管理页 | `components/CredentialSettings.vue` | 列清单 + 发起索取 + 撤销 |

### 弹层为什么挂在根上

索取可能由任意功能触发（现在是设置页的按钮，将来工具也能发起）。挂到某个页面上会让"不在那个页面就看不到"成为新的静默失败——而这类失败在这个仓里已经付过几次代价。

### 失败为什么不收弹层

`CredentialResolved.ok === false` 时**留着弹层**，把原因写进 `state.credentialError`，显示在表单下方。

反过来（失败就收弹层 + toast）的话，用户看到的是"弹层没了"，原因一闪而过——他只能重新走一遍那五步指引。

### 值不回填

`state.credentials` 里只有目标名、键名、更新时间。Core 也没有"读回明文"的命令——这是**刻意留的空缺**，想改就重填一次。

键名可以露：它是"存了什么"，不是"值是什么"。用户靠它判断自己当初填的是整串 cookie 还是只填了 `web_session`。

## 表单是 Core 给的，不是面板内置的

要哪些字段由 Core 的目标表决定（小红书要 `web_session`，微博要另外几个），并且会随站点改版而变。面板只发一个语义目标名：

```
sendCommand({ RequestCredential: { target: 'xiaohongshu' } })
```

拿回一份 `CredentialRequest`（含 `description` 用途、`hint[]` 分步指引、`fields[]` 字段规格、`login_url`），再渲染。所以加一个站点只改 Core 一处。

`CredentialSettings.vue` 里的 `TARGET_LABELS` 只是显示名映射——漏了只显示成目标名，功能不会坏。

## 线格式的两个坑

1. **无载荷命令发裸字符串**：`sendCommand('RequestCredentialList')`。写成 `{ RequestCredentialList: {} }` 会让 Core 反序列化失败并**静默丢帧**（`StartChatGptLogin` 踩过同一个坑）。
2. **协议是生成物**：`protocol.generated.ts` 由 Core 的 `protocol_contract_ts --features ts-bindings` 产出，`package.json` 的 `protocolCore.commit` / `generatedSha256` 按字节校验。改协议要两头一起动，`npm run sync-protocol` 是唯一正确姿势。

## 视觉契约

新增这两个组件要过两道既有守卫（都被它们拦过一次，说明守卫在工作）：

- `settings-visual-contract.test.ts`：设置页**正文最小 12px**。初版用了 11px 的元信息行，直接红。
- `SettingsViewPanelSections.test.ts`：面板二级菜单的 chip 列表与分节映射。加"凭证"这节要同步断言，否则"点了凭证看到安全面板"这种串节只表现为"少了一块"。
