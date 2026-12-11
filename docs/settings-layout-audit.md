# 设置页排版审计清单

审计范围：设置页家族 8 个组件（`SettingsView.vue` 5565 行 + 7 个子页，合计约 12400 行）。
方法：逐行读源码 + 与 `@echolab-auto/ui-frame` 的 `tokens.css` / `controlScales` / 各组件的 `.d.ts`
和构建产物比对 + 实跑 `lint-styles.mjs` 与 `settings-visual-contract.test.ts`。
所有行号基于当前 HEAD（`bfa5c4b`）。

审计日期：2026-12。

---

## 执行状态（2026-12 收尾）

**已修**：M1 M2 M4 / S1 S1b S1c S2 S3 S4 S6 S7 S8 / A1–A11 / B1 B3–B9 / C1–C8 /
F1 F2 F3 F4 F6 F7 / U1 U2 U3 U4 U5 U6 / D2 D3 D5 D6 D7 D8 D9 D10 D12 D13。

**未做，原因**：
- **M3**（无头 Chrome 几何断言）：本机无 Chrome，脚本会静默跳过，写了也验证不了。
  改为在 `settings-visual-contract.test.ts` 里加四条**源码级**结构断言
  （卡片必须 no-padding / 圆角不许字面 px / Tag 不许 :type / 按钮必须显式 :size），
  这四条能在 CI 直接跑，且恰好覆盖本轮最容易复发的四类回归。几何断言留给有 Chrome 的机器。
- **S5**（表单双轨制：19 处 FormItem vs 42 处手写 label）：把 SubPage 全部迁到
  `NeumorphismFormItem` 是一次跨 7 文件的重写，收益是"节奏统一"，风险是改坏表单行为。
  本轮改为先把两侧的**度量**对齐（label 4px / 字段 12px / 说明 12px÷1.5–1.6），
  结构迁移另开一轮。
- **F8**（联邦页 4 层嵌套边框）：属观感取舍，删边框会让 5–10 个 peer 的行边界更难扫读。
  本轮只去掉了一半成因 —— `.fed-btn` 不再给 NeumorphismButton 叠 1px 描边
  （原先玻璃档按钮 = 描边 + 库投影 = 双重轮廓）。
- **D1 / D11**：已随 S1（no-padding）与"卡片内边距"解决；D4 复查后确认
  **不存在**（那 14/10/5 处 hex 全部是 `var(--token, fallback)` 的 fallback，
  这是正确写法，不是硬编码）。

**验证**：`lint-styles.mjs` 通过（含新增的规则 7 裸变量检测）、
`settings-visual-contract.test.ts` 12 项通过（原 6 项）、全量 `vitest` 145 文件 / 1373 项通过、
`vue-tsc -b` 无错、`vite build` 通过。

---

## 〇、一句话结论

字号这一层基本收敛（全族 129 处用 12px）。**问题集中在四处：

1. **守卫扫不到真子页** → 陈旧缺陷不但没被拦住，还在继续堆积（4 条已漏网）；
2. **ui-frame 的两个隐式行为被系统性误用** → Card 的 `.nm-card__body`（内边距叠加 +
   根上的 `gap` 全部失效，共 17 张卡受影响）、`:where(button)` 的 44px 触控规则；
3. **几何尺度没有体系** → 五种控件高度、十二种圆角、五个间距离群档，且 Panel 自己的
   令牌全是颜色，没有一条间距/圆角令牌；
4. **两个功能 bug 伪装成排版问题** → `Tag` 的 `:type` 应为 `:variant`（状态色全丢）、
   `.fed-btn` 把 `:size` 打掉一半。**

---

## 一、机制性缺口（先修这四条，否则下面所有条目都会重新长回来）

### M1 · 字号守卫实际只扫 4 个文件，9 个真实子页漏检

`web/src/components/__tests__/settings-visual-contract.test.ts:29` 的 `settingsFamily()`
只抓静态 `from './X.vue'`。但设置子页全是懒加载：

```
SettingsView.vue:66  const ApiSettings = lazy(() => import('./ApiSettings.vue'), 'ApiSettings')
```

实跑展开结果——守卫覆盖：`SettingsView` / `PanelIcon` / `LoadHint` / `PanelUiExtensions`；
漏检：`ApiSettings` / `LogView` / `FederationSettings` / `UpstreamsSettings` / `SelfUpdateSettings` /
`ProxySettings` / `PanelSecuritySettings` / `PanelDeploymentInfo` / `PanelAppearanceSettings`。

**已经漏进去的违规**（都是这份守卫声称要防的）：

| 文件:行 | 声明 | 违反的规则 |
| --- | --- | --- |
| `ApiSettings.vue:1638` | `font-size: 11px` | 不小于 12px |
| `UpstreamsSettings.vue:537` | `font-size: 13.5px` | 不得半像素 |
| `UpstreamsSettings.vue:597` | `font-size: 11px` | 不小于 12px |

修法：`settingsFamily()` 改用 `/(?:from|import\()\s*'\.\/([A-Za-z0-9_-]+\.vue)'/g`，
一次匹配静态与动态两种写法。

### M2 · 三个幻影令牌让暗色主题失效

`SettingsView.vue:5551 / 5556 / 5561` 的 `.caps-toggle-row`：

```css
background: var(--surface-2, #eceef3);
color: var(--text-1, #2f3545);
color: var(--text-3, #7b8394);
```

`--surface-2` / `--text-1` / `--text-3` 在 `src/` 全量与 ui-frame 的 `tokens.css`（415 个令牌）
里都没有定义——已 grep 确认为零。fallback 恒定生效，所以：

- 亮色主题恰好正常 → 长期无人发现；
- 暗色主题（`styles.css:101` 的 `[data-theme='dark']`）下，Core 连接页顶部出现一块
  `#eceef3` 亮灰卡片 + 深色字，周围全是 `--nm-*` 暗色阶。

修法：换成 `color-mix(in srgb, var(--nm-text-primary) 5%, transparent)` +
`var(--nm-text-primary)` / `var(--nm-text-secondary)`，与 `.module-restart-blocked`
（`SettingsView.vue:4929`）同一配方。

同时 `scripts/lint-styles.mjs` 只查 `--nf-*`、名单内 `--nm-*`、`--panel-error` 拼写，
**裸变量的未定义检测缺失**——建议加一条：任何 `var(--x, <fallback>)` 的 `--x`
若既不在 tokens.css 也不在 styles.css 的 `:root` 里，报错。

### M3 · 没有任何几何级断言，破版只能靠肉眼

`scripts/mobile-layout-check.mjs` 全文没有 `caps` / `settings` 选择器，只覆盖主界面；
且本机找不到 Chrome 时**跳过并退出 0**（`:16` 注释明说）。

结果：下面 A1、A2、B1、F2、F3 这些"窄屏下正文消失 / 横向滚动"的问题全部逃过 CI。
历史上至少修过三轮（`c6dcef4`、`f71d5f8`、`b918bc9`）。

### M4 · 字号守卫按 `px` 字面量扫，`em` 是后门

`settings-visual-contract.test.ts:93` 的断言是 `rule.decls.match(/font-size:\s*([\d.]+)px/)`
—— 只认 `px`。于是 `PanelSecuritySettings.vue:590` 的：

```css
code { font-family: var(--nm-font-mono, …); font-size: 0.95em; }
```

落在 12px 的 `.sec-hint`（`:556`）里，实际渲染 **11.4px**，而守卫全绿。
`code` 在该文件模板的 `:256` `:305` `:368` `:395` 四处都出现。

修法：守卫补一条 —— 任何 `font-size` 的 `em` / `rem` / `%` 声明都列出人工确认，
或直接禁掉非 px 的相对字号。

---

## 二、系统性缺陷（一次改完能消掉多条）

### S1 · NeumorphismCard 内边距：13 张卡翻倍，另 2 张是对的

ui-frame 的 Card 在**没传 `no-padding`** 时，`.nm-card__body` 自带
`padding: var(--nm-spacing-lg)` = **24px**。若把 `padding` 写在卡片**根**上，两者叠加。

| 文件 | 卡片数 | 传 no-padding | 声明 | 实际内边距 |
| --- | --- | --- | --- | --- |
| `ProxySettings.vue` | 4 | 0 | `16px 18px` (`:886`) | **40 / 42px** |
| `PanelSecuritySettings.vue` | 6 | 0 | `14px 16px` (`:442`) | **38 / 40px** |
| `SelfUpdateSettings.vue` | 2 | 0 | `12px` (`:232`) | **36 / 36px** |
| `PanelDeploymentInfo.vue` | 1 | 0 | `14px 16px` (`:197`) | **38 / 40px** |
| `UpstreamsSettings.vue` `.up-item` | 3 | 1（`.up-item` 有） | `10px 12px` (`:517`) | 10 / 12px ✓ |
| `SettingsView.vue` | 1 | 1 | — | 正确 ✓ |
| `ApiSettings.vue` | 1 | 1 | — | 正确 ✓ |

同一类"设置卡片"实际内边距是 **10 / 36 / 38 / 40 / 42** 五种。窄屏影响尤其大：
375px 下 `.caps-detail-pane` 两侧已各扣 16px，卡片再吃 42px，可用宽只剩
`375 − 32 − 84 = 259px`（`ProxySettings` 的 `dl` 标签列还要再吃 92px）。

修法：四张卡补 `no-padding`，内边距按 16 / 20 一档。

### S1b · NeumorphismCard 根上的 `gap` 全部失效（4 处，纵向节奏归零）

同一个根因的另一半：Card 把默认插槽包进**唯一**子节点 `.nm-card__body`
（`NeumorphismCard-D5NmwYTE.js` 渲染 `[header?, div.nm-card__body, footer?]`），
所以写在根上的 `display:flex; flex-direction:column; gap:X` 只对一个孩子生效
—— 等于没有 gap。而 body 内的各块自身都没有 margin。

| 位置 | 声明 | 后果 |
| --- | --- | --- |
| `UpstreamsSettings.vue:512` `.up-item` | `gap:6px` | 身份/运行态/错误三行零间距贴合 |
| `PanelSecuritySettings.vue:441` `.sec-card` | `gap:10px` | 三张卡的标题/字段/hint/按钮**全部首尾相贴** |
| `PanelSecuritySettings.vue:572` `.sec-card--note` | `gap:8px` | 同上 |
| `PanelDeploymentInfo.vue:196` `.dep-card` | `gap:10px` | 同上 |

其中 `.sec-card` 与 `.dep-card` 同时中了 S1 与 S1b —— 内边距翻倍 + 行间距归零，
安全页那张「访问令牌」卡因此看起来像"没排版的表单堆"。

修法：`.xx-card :deep(.nm-card__body){display:flex;flex-direction:column;gap:Npx}`，
或给根加 `no-padding` 并在插槽内自带容器（`ApiSettings` 的 `.profile-card` +
`.profile-card__body`、`SettingsView` 的 `team-hero` + `.team-hero__body` 就是这样写的，两处都对）。

### S1c · 三个同级子页的左缘落在三个位置

三者都挂在 `.caps-detail-pane`（`padding:14px 16px`）里，但各自根节点的 padding 不同：

| 子页 | 根 padding | 内容左缘（含 pane 的 16） |
| --- | --- | --- |
| `PanelSecuritySettings.vue:413` | `4px 2px 24px` | **18px** |
| `PanelAppearanceSettings.vue:330` | 无（行自带 `12px 14px`） | **30px** |
| `SelfUpdateSettings.vue:228` | `16px` | **32px** |

同一二级菜单下切页，标题与卡片左缘横向跳 12–14px。gap 也四档：
`.panel-appearance{gap:4px}` / `.sec-page{gap:12px}` / `.caps-detail{gap:12px}` / `.su-page{gap:14px}`。

### S2 · 控件高度五档并存，同一行里就能撞上三种

`:size` 值 `N` 会**直接设成 `min-height: N px`**（`controlScales-CRMtcvWZ.js`），
不传则落默认档。实测默认值：Button 44、Input/Select 48、Tag 28（`tokens.css`）。

设置家族里 `:size` 的分布：`32`（64 次）、`36`（19）、`24`（10）、`26`（9）、`28`（1）。

同一行内的实际错位：

| 位置 | 组合 | 落差 |
| --- | --- | --- |
| `ApiSettings.vue:1148` vs `:1154` | Input 默认 48 + Button 32 | **16px**（上下各 8） |
| `ApiSettings.vue:1537` vs `:1541` | Select 36 + Button 32 | 4px |
| `SettingsView.vue:2644` vs `:2656` | 输入框 36 + 按钮 32 | 4px |
| `PanelSecuritySettings.vue:348` vs `:354` | Input 默认 48 + Button 32 | **16px** |
| `FederationSettings.vue:853` | `.fed-btn` 覆盖掉 `:size` 字号/padding，只留 min-height | 见 F4 |

### S3 · 圆角 12 档，同类元素互不一致

主力档 `10px`(12 次)、`8px`(11)、`6px`(9)、`999px`(4)，离群值各一次：
`4 / 5 / 7 / 9 / 12 / 14px`。同类却不同档的例子：

- `.caps-body` 12px（`:4382`）vs `.api-active-row` 14px（`ApiSettings:1626`）——都是整块容器
- `.caps-count` 9px（`:4360`）vs `.caps-mark` 5px（`:4874`）——都是小徽标
- `.caps-list-item` 8px vs `.fed-peer` 8px vs `.fed-core` 10px——嵌套容器却不同档

### S4 · 间距无体系，离群值约 30 处

padding 主力 `4/6/8/10/12/16`，离群 `1/2/3/5/9/14px`；gap 主力 `4/6/8/10/12`，
离群 `1/2/3/5/14px`；margin-top 主力 `2/4/6/8/10`，离群 `3/12/14px`。

同时 ui-frame 备好了完整刻度却几乎没人用：`--nm-spacing-*` 15 档、`--nm-font-*` 12 档、
`--nm-heading-*` 14 档，8 个文件合计只引用 **11 次**。

根因：Panel 自己的 `--panel-*` 令牌（`styles.css:38-119`）**全是颜色，没有一条间距/圆角**。
于是每个组件只能自己写字面 px，也就没法收敛。

### S5 · 表单双轨制：两套字段节奏

`SettingsView` 用 `NeumorphismFormItem` **19 次**（间距字号由框架令牌定）；
其余 7 个子页 **0 次**，手写 `<label>` **42 处**，其中 `ApiSettings` 还依赖全局
`.settings-form label { margin: 8px 0 4px }`（`styles.css:570`）。

后果：同一个设置页里，切到「智能体」是框架节奏，切到「API」是手写节奏。

### S6 · 断点三套，5 个子页零媒体查询

现存断点：`767.98px`（`SettingsView:5385`）、`768px`（`PanelAppearanceSettings:449`）、
`520px`（`UpstreamsSettings:611`）。前两个在 768 宽度下归属歧义。

**完全没有 `@media` 的子页**（已 grep 确认为 0）：

- `ApiSettings.vue`、`ProxySettings.vue`、`FederationSettings.vue`（1701 行）、
  `PanelSecuritySettings.vue`、`SelfUpdateSettings.vue`

### S7 · 触控目标规则挂在"宽度"维度上，且部分元素挂错层

`styles.css:1048` 与 ui-frame 的 `base.css` 各有一条 `@media (pointer: coarse)` 规则，
后者给 `:is(.nm-root,…) :where(button)` 设 `min-height: 44px`
（ThemeProvider 渲染的根节点确实带 `nm-root`，已确认）。

但设置页的实际状态是三种：

| 元素 | 类型 | 触屏实际高度 | 说明 |
| --- | --- | --- | --- |
| `.caps-nav-item` | `<button>` | 36px | Panel 自己的 `min-height: 36px`（特异性 0,2,0）压过框架的 `:where(button)`（0,1,0） |
| `.caps-list-item` | `<div>`（`:2868` 已确认） | 30px | 不是 button，框架规则挂不上；44px 只写在 ≤767.98px 段里 |
| `.module-restart-btn` | `<button>` | 18 宽 × 44 高 | 声明了 `height:18px` 没声明 `min-height` → 被撑成一根竖条 |

`.caps-list-item` 是"点进去编辑"的主操作目标，iPad 横屏（1024×768，coarse）下仍是 30px。
`SettingsView.vue:4336` 的注释写"触摸端由文件末的 pointer: coarse 段抬到 44"——**该段不存在**。

### S8 · 长内容缺换行保护，且无 tooltip

设置页里有 8 处 `<code class="module-def-path">`（`:4083` 起），`.module-def-path`
声明了 `word-break: break-all`（`:4962`）并注释"长路径允许折行"，
但外层 `.skill-source__row code`（`:5133`）写了 `white-space: nowrap` ——
**`nowrap` 存在时 `word-break` 完全不生效**。这些 60+ 字符的路径永远被截断成 `…`，
且**没有 `title`**（已 grep 确认 0 处），用户既看不到完整值也无法复制。

同类缺失：`.fed-peer-name`（`FederationSettings:1635`）、`.fed-core__name`（`:1448`）
只声明了 `font-weight: 600`，无 `overflow-wrap` 无截断。

---

## 三、单点缺陷

### SettingsView.vue

| # | 行号 | 现象 | 影响 | 修法 |
| --- | --- | --- | --- | --- |
| A1 | `:609` `:2850` `:616` | 列表宽钳制 `Math.min(560, Math.max(220,…))`，写成内联 `width`，并存入 localStorage | 拖到 560px 后再把窗口缩到 768 → `32+176+16+560+5=789 > 768`，详情栏被压成 **0px**。768–1100px 无任何兜底 | 钳制改为视口相对，或补 `@media (max-width:1023.98px)` |
| A2 | `:4520` `:4525` | `.detail-head` 只有 `space-between`，`flex-wrap` 只在小屏段加；`h3` 无 `min-width:0`/省略号 | 长智能体名（如 `customer-support-agent-v2`）撑出横向滚动条，右侧三个操作按钮被推出可视区 | `flex-wrap:wrap` + `h3{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}` |
| A3 | `:4513` `:4595` `:5208` `:5522` | `.caps-detail-pane{padding:14px 16px}`，两个吸底条靠 `bottom:-14px` 抵销；小屏把 padding 改成 `10px 12px`，`bottom` 没跟着改 | 窄屏下吸底操作条与滚动容器底部错位 4px | 引入 `--pane-pad-y` 变量，三处共用 |
| A4 | `:4566` `:4574` | `.caps-form{gap:8px}` 让 label 与控件同距；`.form-actions{margin-top:4px}` 比字段间距还小 | 8 个字段读成 16 个等距行，保存条反而贴更近 | label 与控件 4px、字段之间 12px、actions `margin-top:16px` |
| A5 | `:3628` | `<NeumorphismForm direction="vertical" label-width="96px">` | ui-frame 的 `.nm-form-item__label` 恒定 `display:block`，从不读 `labelWidth` —— 96px 是假承诺 | 删掉 `label-width` |
| A6 | `:5069` | `.detail-section__title` 12px/700 + `--nm-text-placeholder`（最淡档） | 比正文 `.skill-detail__desc`（13px + `--nm-text-secondary`）更淡 —— 层级倒挂；`uppercase`/`letter-spacing:.4px` 对中文无意义 | 13px/600 + `--nm-text-primary`，删 uppercase 与字距 |
| A7 | `:4404` vs `:4525` | 页面标题 17px（不在 ui-frame 字阶 `11/12/13/14/15/16/18` 上）；详情标题不写字号，落 UA 默认 ≈15.2px | 同页两个 `<h3>` 差 2px 且都属"正文加大"级 | 页面标题收到 18px（`--nm-font-2xl`），详情标题 15/16px |
| A8 | `:5507` | 窄屏把 `.caps-toolbar-title h3` 压到 12px，比正文 13px 还小 | 层级倒挂：标题比正文小 | 收窄工具栏别动字号，改 padding |
| A9 | `:5010` | `.caps-resizer{width:5px}` | 拖拽命中区 5px，鼠标易错失 | 视觉 5px + 伪元素扩到 12px |
| A10 | `:4906` | `.module-restart-btn{width:18px;height:18px}`，无 `min-height` | 低于 28px 点击下限；触屏被框架撑成 18×44 竖条 | 补 `min-height` 与命中区扩展 |
| A11 | `:4518` vs `:4608` vs `:5023` | `.caps-detail{gap:12px}` 被 `.team-editor{gap:10px}` 与 `.skill-detail{gap:10px}` 覆盖（同元素并用） | 切分类时同层级区块纵向呼吸从 12 变 10 | 删掉两处覆盖，只留 12 |

### ApiSettings.vue（2009 行，零 `@media`）

| # | 行号 | 现象 | 影响 | 修法 |
| --- | --- | --- | --- | --- |
| B1 | `:1957` `:1963` | `.api-remote-entry` 单行 flex、无 `flex-wrap`；`.api-remote-entry__name` 只有 `font-weight:600` | 远端 profile 名稍长整行超宽 → `.caps-detail-pane` 转横向滚动，导入按钮被推出 | `flex-wrap:wrap` + name `flex:1 1 auto;min-width:0` + 省略号 |
| B2 | `:1148` vs `:1154` | `manual-row` 里 Input（默认 48）配 Button `:size="32"` | 按钮上下各空 8px，像浮在行中间 | 两者统一 36 或 44 |
| B3 | `:1295` | `<hr />` 在 `formMode` 判断之外，是概览态首个子元素 | 默认视图顶部先出现 14px 空白 + 一条贯穿全宽的分割线，上面没内容 | `v-if="formMode !== 'none'"` |
| B4 | `:1089` | `.chatgpt-login` 无 margin，紧跟 Select | 两个带边框方块**边贴边 0px**，比任何相邻字段都紧 | `margin-top:8px`；去掉自身 border 改单层表达 |
| B5 | `:1254` `:1262` `:1269` `:1578` | 表单底部四按钮不传 size → 44px，同页其余 14 个按钮全 `:size="32"` | 一页两档按钮高度 | 统一一档 |
| B6 | `:1243` | `.form-row > div{flex:1}`（`styles.css:577`）单字段时占满整行 | 同类下拉两种宽度（50% / 100%） | 单字段场景限宽或用 grid |
| B7 | `:1270` | `renameError` 渲染在 `form-actions` 之后，距触发字段 10 个字段 | 用户改完名字看不到红框，只看到底部一条"改名失败" | 复用名称字段下方 `.field-hint` |
| B8 | `:1551` | `remotePool.error` 用 `.muted`（灰）呈现 | 错误与说明同色，用户不会注意查询失败 | 改 `--panel-err` |
| B9 | `:1638` | `font-size: 11px` | 低于 12px（守卫漏检，见 M1） | 12px |

### ProxySettings.vue（1168 行，零 `@media`）

| # | 行号 | 现象 | 影响 | 修法 |
| --- | --- | --- | --- | --- |
| C1 | `:658` `:696` | `<NeumorphismTag :type="…">` —— Tag 的 prop 是 **`variant`**（`.d.ts` 里只有 `closable/variant/size/disabled/rounded/closeLabel`），`type` 落成无效 HTML 属性 | 「运行状态」卡与任务进度**恒为中性色**：运行中/已停止/失败、完成/失败视觉上完全一样。这是本页最主要的状态指示失效 | 改 `:variant` |
| C2 | `:158` `:180` | 上面两个 computed 返回 `'danger'`，而 `TagVariant` 合法值是 `default/primary/success/warning/error/info` | 即使改成 `:variant` 也会落空 | `'danger'` → `'error'` |
| C3 | `:886` | `.proxy-settings__card{padding:16px 18px}` + 卡片无 `no-padding` | 实际内边距 40/42px（见 S1），375px 下可用宽只剩 259px | 补 `no-padding` |
| C4 | `:769` | 「保存设置」`v-if="dirty"`，卡片头无 `min-height` | 头部从 17px 跳到 44px，整表下移 27px；四张卡头高度是 17/28/28/44 四种 | 头部定 `min-height` 或按钮定尺寸 |
| C5 | `:809` | 三个端口字段 `flex:1 1 0` 排一行，无断点 | 375px 下每个约 78px，number spinner 再吃一半 | `@media (max-width:640px)` 改单列 |
| C6 | `:1037` | 节点行 `padding:6px 8px;font-size:12px`，无 `min-height`，但整行 `cursor:pointer` | 行高约 26px，手机上点选极易错 | `min-height:32`；coarse 下 44 |
| C7 | `:924` | `.proxy-settings__error` 只有颜色，无断行保护；而同文件 `.proxy-settings__message` 有 `word-break` | systemd/curl 原文无空格时撑破卡片 | `overflow-wrap:anywhere` + 统一错误样式 |
| C8 | `:607` vs `:717` `:740` | 顶部错误是带底色横幅（12% 底 + padding + radius），任务/节点错误是裸红字 | 同严重度两种形态 | 只留一种 |

### FederationSettings.vue（1701 行，零 `@media`）

| # | 行号 | 现象 | 影响 | 修法 |
| --- | --- | --- | --- | --- |
| F1 | `:1611` | `.fed-peer{align-items:center}`，而该行有 4 个兄弟块，主列里还有诊断行/漂移提示/权限勾选 | 带诊断或漂移时行高 70–120px，8px 状态点落在整行中点，**离名称 30–50px** | 改 `flex-start` + 各块 `margin-top:2px` |
| F2 | `:1694` `:1698` | `.fed-peer-meta` 与 `.fed-peer-actions` 都 `flex-shrink:0`，`.fed-peer` 无 `flex-wrap` | 固定宽 ≈365px，可用宽 < ~390px 即溢出（列表拖到 560 时桌面 1000px 窗口就触发），右侧按钮被推出 | meta 加 `min-width:0` + 省略号；或 `flex-wrap` + actions `margin-left:auto` |
| F3 | 全段 `:1323-1701` | 无任何 `@media` | 375px 时 `.fed-core__head` 名称列只剩 ~79px（320px 时 ~24px，按字竖排）；`.fed-migrate` 说明被压到 30–40px；topo 虚线压成几像素 | 补 `max-width:640px` 段：head/actions 换行、migrate wrap、节点 `overflow-wrap` |
| F4 | `:1518` `:1534` | `.fed-btn{padding:5px 12px;font-size:12px;border-radius:6px}` 与 `.nm-button--sized` **特异性相同**（都 0,2,0）但在构建产物里更靠后（`style-BLg-a-AK.css`：`.fed-btn`@523898 vs `.nm-button--sized`@199215） | 20 处带 `:size` 的按钮字号/padding 被覆盖，只剩 min-height 生效；`.fed-btn--small` 只改 padding，高度仍 32px → 行内「编辑/删除」和核心操作按钮一样高 | `.fed-btn` 只留颜色类，尺寸交给 `:size` |
| F5 | `:1635` `:1448` `:1638` | `.fed-peer-name` / `.fed-core__name` 只有 `font-weight:600`；`.fed-peer-url` 无 mono | 长主机名（`gpu-workstation-01.lan` 这类无空格串）画出盒子顶到刷新按钮；同页 URL 是 sans 而同行的"宣告地址"是 mono | 名称 `overflow-wrap:anywhere`；ID/URL 统一 mono + 省略号 |
| F6 | `:1221` `:1668` | 「改用此地址」是裸 `<button>`，`padding:0 6px`，无 `min-height`/`inline-flex` | 高度 ≈16px（同排按钮 32px），点击目标仅 2 字宽 | 换 `NeumorphismButton :size="24"` |
| F7 | `:1353` `:1370` vs `:1506` | `.fed-wizard__meta{margin-top:0}` 与 `.fed-wizard__detail{margin-top:0}` 被更靠后的 `.fed-sub{margin-top:2px}` 覆盖（模板 `:891` `:952` 都带 `fed-sub`） | 两处"归零"永远无效，后续维护者会误以为已归零 | 提高特异性或把 margin 限定到实际位置 |
| F8 | `:1431` `:1611` `:1672` `:1537` | 单个 peer 上叠 4 层盒子边框（core 1px → peer 1px → grant dashed → form 1px） | 一屏 5–10 个 peer 时"棋盘感"很重 | peer 行去边框改 `border-bottom` 或底色 |

### UpstreamsSettings.vue（615 行）

| # | 行号 | 现象 | 影响 | 修法 |
| --- | --- | --- | --- | --- |
| U1 | `:514` | `.up-item{display:flex;flex-direction:column;gap:6px}` 写在 `NeumorphismCard` **根**上，而卡片把默认插槽包进 `.nm-card__body`（`NeumorphismCard-D5NmwYTE.js` 已确认） | 根只有一个子元素，**gap 完全失效**；三行（身份/运行态/错误）零间距贴合，只靠 `min-height:24px`/`20px` 撑开 | `.up-item :deep(.nm-card__body){display:flex;flex-direction:column;gap:6px}` |
| U2 | `:537` | `font-size:13.5px` | 半像素（守卫漏检，见 M1） | 13px |
| U3 | `:597` | `font-size:11px` | 低于 12px | 12px |
| U4 | `:565` | 注释写"运行态行：11.5px"，实际 `:569` 是 12px | 注释过期，误导后续维护 | 删注释里的字号 |
| U5 | `:565` vs `:462` | `.up-item__meta{min-height:20px}` 注释称"固定行高免得随标签抖"，但 `NeumorphismTag :size="11"` 是 **22px**（`controlScales` sm=22） | 有认证徽标的卡比没有的高 2px，同 grid 行底边差 2px | `min-height:22px` |
| U6 | `:601` | `.up-item__err{white-space:nowrap}` + 只有 `:title` | 错误信息被压成单行省略号，触屏无法读到（无 hover） | 允许两行 `-webkit-line-clamp:2` |

### PanelSecuritySettings.vue / PanelAppearanceSettings.vue / SelfUpdateSettings.vue

| # | 行号 | 现象 | 影响 | 修法 |
| --- | --- | --- | --- | --- |
| D1 | `PanelSecurity:442` `PanelDeployment:197` `SelfUpdate:232` | 卡片 padding 叠加 body 的 24px（见 S1） | 实际 36–40px | 补 `no-padding` |
| D2 | `SelfUpdate:228` `Federation` 全段 | 这两个文件的 `line-height` 声明数为 **0** | 多行说明的行距交给浏览器默认 | 补 1.5 |
| D3 | `SelfUpdate:235` `:236` `:281` `:283` `:284` | 用 `opacity:.6/.7/.8/.5` 做次级文字共 5 处（全族 14 处） | 家族其它页用 `--nm-text-secondary`，同层级文字深浅不一；opacity 会连带把图标/边框一起变淡 | 改用文本色令牌 |
| D4 | `PanelSecurity` 14 处 / `Upstreams` 10 处 / `Federation` 5 处 | 硬编码 hex 残留 | 主题切换时这几处不跟随 | 换令牌 |
| D5 | `PanelSecurity:544` + 模板 `:348` vs `:354` `:357` | `.sec-field__inline` 里 Input 不传 `:size` → **48px**，同排两个 Button `:size="32"` → 32px | 落差 16px，按钮上下各空 8px，悬在输入框中线 | Input 传 `:size="32"`，或整排统一 36/40 |
| D6 | `PanelSecurity:448` `:460` `:497` | `.sec-row__label{flex:0 0 96px}` 不收缩、`.sec-row` 无 `flex-wrap`、`.sec-mono` 无 `min-width:0`/`overflow-wrap`，而 `.nm-card` 是 `overflow:hidden` | ≤640px 卡内仅约 252px 可用，值列只剩 ~118px；IPv6/长主机名被**直接裁掉且无省略号无提示** | `.sec-row{flex-wrap:wrap}`；`.sec-mono,.sec-muted{min-width:0;overflow-wrap:anywhere}` |
| D7 | `PanelSecurity:590` | `code{font-size:0.95em}`，落在 12px 的 `.sec-hint` 里 → 实际 **11.4px** | 行内代码比说明文字更小更糊；**用 em 绕过了 px 字号守卫**（见 M4） | 改 `font-size:inherit` |
| D8 | `SelfUpdate:235` `:236` + 模板 `:180` | `.su-field` 是块级 + `.su-field span{display:inline-block;width:40px}` | 「进度」值超过一行时第二行**回到 x=0**（顶到标签左侧，不是挂在右边的缩进块）；message 含路径/哈希时无 `overflow-wrap` 被卡片剪掉 | 改 `display:flex;align-items:baseline` + label `flex:0 0 40px` + value `flex:1;min-width:0;overflow-wrap:anywhere` |
| D9 | `SelfUpdate:231` | `.su-sub` 不声明 `font-size`/`line-height` → 继承 13px + normal(≈1.2)；对照 `.sec-sub`（`Security:428`）是 12px/1.6、`.hint`（`Appearance:358`）是 12px/1.5 | 同一家族的"说明文字"三档：13/12/12，行距 1.2/1.6/1.5。这段 3–4 行说明既比别页大又比别页挤 | `.su-sub{font-size:12px;line-height:1.6}`（两处 `max-width:560px` 本来就一致，说明作者意图相同） |
| D10 | `SelfUpdate:230` `:191` | 二级标题「节点调度」复用 `.su-title`（15px，本用于页主标题），并靠内联 `style="margin-top:8px"` 加间距 | 家族里"分区标题"四档：15（`su-title`）/13（`sec-section-title`、`panel-appearance__label`）/12（`sec-note-title`）/无。内联 style 让间距无法统一调 | 抽 `.section-title{13px/600;margin-top:12px}`，主标题与分区标题分两档 |
| D11 | `SelfUpdate:160` `:214`（`size="11"`→22px）vs `Security:272` `:279` `:284`（不传→md 28px） | 同一个 Tag 组件两页两档高度 | 并排看状态胶囊一高一矮（22 vs 28），且 11px 文字低于家族正文档 | 家族统一一档 Tag |
| D12 | `Appearance:349` `:449` | `.panel-appearance__text{flex:1;min-width:0}`（= `flex:1 1 0%`）+ 窄屏只加 `flex-wrap:wrap` | **换行条件永远不成立**：basis 为 0 的项永远不溢出，收缩全落在文本上。≤640px 说明列被压到 ~116px，三条 hint 各折 6–8 行；media 注释说的"块头两行化"对 `.panel-appearance__row` 实际无效 | 文本块改 `flex:1 1 200px`，开关 `flex-shrink:0`；或改 `grid-template-columns:1fr auto` + 窄屏单列 |
| D13 | `styles.css:615` `:639` | `.template-item--active` / `.api-category-tab--active` 选中态只有 `border-color` + `background` + `color` 三个颜色维度（基础态已固定 `font-weight:600`，选中不变化） | 低对比主题或色觉障碍下"哪个被选中"几乎不可辨；而库的 `NeumorphismSegmented` 选中态是背景+阴影+字重三维度，两套语言并存 | 补 `box-shadow:inset 0 0 0 1px var(--panel-accent)` 或字重变化，或直接换 `NeumorphismSegmented` |

---

## 四、建议执行顺序

### 第一批：止血 + 真 bug（约 1 小时，收益最大）

| 序 | 条目 | 动作 | 为什么排第一 |
| --- | --- | --- | --- |
| 1 | **C1 + C2** | `:type` → `:variant`，`'danger'` → `'error'` | 纯功能 bug，10 分钟，修完状态色立刻回来 |
| 2 | **M1** | 守卫正则加 `import\(` | 改一行，之后所有字号/半像素改动才拦得住 |
| 3 | **M2** | 三个幻影令牌换成 `--nm-*` | 修一个"暗色主题下才看得见"的真 bug |
| 4 | **S1 + S1b** | 4 处补 `no-padding`、4 处 `gap` 移到 `:deep(.nm-card__body)` | 一次改完，13 张卡内边距从 5 种变 2 种，4 处行间距从 0 恢复 |

### 第二批：尺度体系（约 1 天）

5. **S4**：先在 `styles.css` 立 `--panel-space-*` / `--panel-radius-*`（对齐 `--nm-spacing-*` 与 8px 网格），再逐文件替换。**这条做完 S2 / S3 / S1c 会跟着自然收敛**，所以必须排在单点修补之前。
6. **S2**：把 4 处同行错位（B2 / D5 / 两处 4px）统一高度；按钮收敛到 32 / 36 两档。

### 第三批：真破版（约 1 天）

7. **A1 + A2 + F2 + F3 + B1 + D6**：六处会产生"横向滚动 / 正文消失 / 值被裁无提示"。
8. **S7**：触控规则从"宽度维度"搬到 `pointer: coarse`，并给 `<div>` 类目标补 `::after` 命中区。

### 第四批：防回归 + 打磨

9. **M3 + M4**：给 `mobile-layout-check.mjs` 加设置页断言（≥3 视口 × 每个分类，断"无横向滚动" + "正文宽 ≥ 200px"）；字号守卫补禁 `em/rem/%`。
10. **S5 / S6 / S8 / D1–D13 / 其余单点**按表逐个清。

---

## 五、核对方法说明

- 所有"实际内边距 / 控件高度"数字来自 `node_modules/@echolab-auto/ui-frame/dist/tokens.css`
  与 `chunks/controlScales-CRMtcvWZ.js` 的实测值，非估算。
- F4 的覆盖关系用构建产物字节偏移验证（`grep -bo`），不是靠读源码顺序推断。
- U1 / S1b 的插槽包装看了 `NeumorphismCard-D5NmwYTE.js` 的渲染函数
  （`[header?, div.nm-card__body, footer?]` 里的 `g(e.$slots,"default")`）——
  这是"根上的 `gap` 失效"的唯一依据，也解释了为什么 `no-padding` 只解决内边距、解决不了 gap。
- C1 的 prop 名单来自 `components/NeumorphismTag/NeumorphismTag.d.ts`（只有
  `closable / variant / size / disabled / rounded / closeLabel`，无 `type`）。
- 控件默认高度来自 `tokens.css`：Button 44 / 45 档 `sm=32,md=44,lg=56`、
  Field(Input/Select) 48 / `sm=36,md=48,lg=60`、Tag `sm=22,md=28,lg=34`（字号 `sm=11`）。
- M1 / M2 / S1b / S6 的"零"与"全部"结论均为全量 grep 结果。
- D9 的 13px / normal(≈1.2) 来自 `.su-page{font-size:13px}`（`:228`）的继承，未在浏览器实测，
  但对齐目标是明确的（`.sec-sub` 12px/1.6、`.hint` 12px/1.5）。
- D12 的"换行条件永不成立"是 CSS 规范推论（`flex-basis:0` 的项假设主尺寸为 0，
  不受 available space 约束），实际列宽像素标待确认。
