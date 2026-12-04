//! 开发准则的机械守护：**Panel 只渲染，能力归 Core**
//! （准则正文见 `document/dev/frontend-boundary.md`）。
//!
//! ## 为什么需要它
//!
//! 这条准则的第一版只写在文档里，第二次改动就又被违反了：设置页把「网关也可以
//! 提供 /anthropic 端点」这句能力知识按 `provider === 'third-party'` 写死在前端，
//! 顺带在新增表单里写死默认通道名。文档能说服人，但拦不住"顺手加个 if"——所以
//! 把判据变成会失败的测试。
//!
//! ## 拦什么（以及为什么不拦更多）
//!
//! 只拦**能力判定**这一种形状，不拦文案与数据结构：
//!
//! 1. `provider === '…'` / `.provider === '…'`——按名字分支，这是把能力知识抄进前端的
//!    典型写法（原来的 `isDeepSeekTarget`、`v-if="provider === 'third-party'"`）；
//! 2. `baseUrl.includes('…​.com')`——按域名猜能力（余额就是这类）；
//! 3. `api-providers.ts` 里出现具名通道条目（`provider: 'deepseek'`）——即"Panel
//!    又攒了一份自己的通道清单"。
//!
//! 不拦：帮助文案里的举例（`provider 名（如 deepseek / openai …）`）、测试夹具、
//! `protocol.generated.ts`。这些不是判定，是叙述与数据。

import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const SRC = join(__dirname, '..');
const GUIDE = 'document/dev/frontend-boundary.md';

/** 参与扫描的源文件（排除测试、生成物）。 */
function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === '__tests__' || name === 'node_modules') continue;
      out.push(...sourceFiles(full));
      continue;
    }
    if (!/\.(ts|vue)$/.test(name)) continue;
    if (name.endsWith('.test.ts') || name === 'protocol.generated.ts') continue;
    out.push(full);
  }
  return out;
}

/** 注释行不参与判定（文档、示例、历史说明里出现这些形状是正常的）。 */
function isComment(line: string): boolean {
  const t = line.trim();
  return (
    t.startsWith('*') ||
    t.startsWith('//') ||
    t.startsWith('/*') ||
    t.startsWith('<!--')
  );
}

/** 一段代码里所有命中 `pattern` 的 `文件:行: 内容`。 */
function scan(pattern: RegExp): string[] {
  const hits: string[] = [];
  for (const file of sourceFiles(SRC)) {
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, index) => {
      if (isComment(line)) return;
      if (pattern.test(line)) {
        hits.push(`${relative(SRC, file)}:${index + 1}: ${line.trim()}`);
      }
    });
  }
  return hits;
}

describe('Panel 只渲染（开发准则的机械守护）', () => {
  it('不按 provider 名分支（能力判定应读 Core 下发的 used / balance 字段）', () => {
    const hits = scan(/(?:\bprovider\s*|\.provider\s*)===?\s*['"]/);
    expect(
      hits,
      `发现按 provider 名硬判定的代码。这类"哪条通道支持什么"的知识属于 Core，` +
        `经 ApiChannels 事件下发（见 ${GUIDE}）：\n${hits.join('\n')}`,
    ).toEqual([]);
  });

  it('不按域名猜能力（余额域名由 Core 的 balance_domains 下发）', () => {
    const hits = scan(/\.includes\(\s*['"][^'"]*\.(?:com|ai|io|net|cn)['"]/);
    expect(
      hits,
      `发现按域名猜能力的代码。域名表在 Core 的能力表里（见 ${GUIDE}）：\n${hits.join('\n')}`,
    ).toEqual([]);
  });

  it('api-providers.ts 不攒自己的通道清单（只做查找与派生）', () => {
    const file = join(SRC, 'api-providers.ts');
    const hits = readFileSync(file, 'utf8')
      .split('\n')
      .map((line, index) => ({ line, index: index + 1 }))
      .filter(({ line }) => !isComment(line) && /^\s*provider:\s*'[a-z][a-z-]*'/.test(line))
      .map(({ line, index }) => `api-providers.ts:${index + 1}: ${line.trim()}`);
    expect(
      hits,
      `发现具名通道条目——Panel 又攒了一份通道清单。` +
        `清单的真值是 Core 的 agent-module-provider-llm::channels（见 ${GUIDE}）：\n${hits.join('\n')}`,
    ).toEqual([]);
  });
});

// ── 模板里"掉出标签"的属性行（2026-12）──────────────────────────────────
//
// 两次真实事故，同一个形状：编辑模板时把一段属性复制到了 `/>` **之后**，
// Vue 把那些行当普通文本编译（`createTextVNode(":model-value=\"x\"")`），
// 于是界面上出现一串源码字面量：
//
//   - `ChatView.vue`：AgentSwitcher 后多一行裸 `/>`，卡片右边显示 `/` 和 `>`；
//   - `ApiSettings.vue`：下拉后多五行属性，界面显示
//     `:model-value="activeProfile" :options="…" @update:model-value="…" />`。
//
/** 取一个 SFC 的 template 段（含行号偏移，便于报错定位）。 */
function templateLines(file: string): Array<{ line: string; index: number }> {
  const all = readFileSync(file, 'utf8').split('\n');
  const start = all.findIndex((l) => l.trim().startsWith('<template'));
  if (start < 0) return [];
  const end = all.map((l) => l.trim()).lastIndexOf('</template>');
  const body = all.slice(start + 1, end > start ? end : all.length);
  return body.map((line, i) => ({ line, index: start + 2 + i }));
}

/** 模板里"这一行开头是否处在某个未闭合的开标签内部"。 */
interface MarkedLine {
  line: string;
  index: number;
  /** 行首是否在 `<tag ...` 内部（= 这一行是属性行，合法）。 */
  inTag: boolean;
}

/**
 * 逐行扫描模板，标出每行行首是否在开标签内部。
 *
 * 为什么需要状态机而不是"这行含不含 `<`"：多行属性是**正常写法**——
 *
 * ```vue
 * <Foo
 *   :a="1"      ← 不含 `<`，但合法
 * />
 * ```
 *
 * 用"不含 `<`"当判据会把全仓的多行属性全判成残留（实测 200+ 命中，全是误报）。
 * 只有跟踪 `<`/`>` 的配对状态，「`/>` 之后又出现的属性行」才被识别出来。
 *
 * 引号内的 `>`（`:title="a > b"`）、`{{ }}` 插值里的 `<`、`<!-- -->` 注释都要
 * 跳过，否则状态会跑偏。
 */
function markedTemplate(file: string): MarkedLine[] {
  const lines = templateLines(file);
  const marks: MarkedLine[] = [];
  let inTag = false;
  let quote: '"' | "'" | null = null;
  let inComment = false;
  let inMustache = false;
  for (const { line, index } of lines) {
    marks.push({ line, index, inTag });
    for (let j = 0; j < line.length; j += 1) {
      const c = line[j];
      const next = line[j + 1];
      if (inComment) {
        if (c === '-' && next === '-' && line[j + 2] === '>') {
          inComment = false;
          j += 2;
        }
        continue;
      }
      if (inMustache) {
        if (c === '}' && next === '}') {
          inMustache = false;
          j += 1;
        }
        continue;
      }
      if (quote) {
        if (c === quote) quote = null;
        continue;
      }
      if (!inTag) {
        if (c === '<' && line.slice(j, j + 4) === '<!--') {
          inComment = true;
          j += 3;
          continue;
        }
        if (c === '{' && next === '{') {
          inMustache = true;
          j += 1;
          continue;
        }
        if (c === '<') inTag = true;
        continue;
      }
      if (c === '"' || c === "'") {
        quote = c;
        continue;
      }
      if (c === '>') inTag = false;
    }
  }
  return marks;
}

/** 所有 `.vue` 源文件（排除测试与 node_modules）。 */
function vueFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === '__tests__' || name === 'node_modules') continue;
      out.push(...vueFiles(full));
      continue;
    }
    if (name.endsWith('.vue')) out.push(full);
  }
  return out;
}

describe('模板不渲染源码字面量（掉出标签的属性行）', () => {
  it('没有掉在标签外的属性行（`:x=` / `@x=` / `v-x=`）', () => {
    const hits: string[] = [];
    for (const file of vueFiles(SRC)) {
      for (const { line, index, inTag } of markedTemplate(file)) {
        if (inTag) continue;
        const t = line.trim();
        if (!t || t.startsWith('<!--') || t.startsWith('//')) continue;
        if (/^[:@][a-zA-Z][\w:.-]*\s*=/.test(t) || /^v-[a-z][\w:.-]*\s*=/.test(t)) {
          hits.push(`${relative(SRC, file)}:${index}: ${t}`);
        }
      }
    }
    expect(
      hits,
      `这些行不在任何开标签内，会被 Vue 当成纯文本渲染到界面上（不是属性）。` +
        `通常是编辑模板时把属性复制到了标签闭合之后：\n${hits.join('\n')}`,
    ).toEqual([]);
  });

  it('没有掉在标签外的孤立 `/>`', () => {
    const hits: string[] = [];
    for (const file of vueFiles(SRC)) {
      for (const { line, index, inTag } of markedTemplate(file)) {
        if (!inTag && line.trim() === '/>') {
          hits.push(`${relative(SRC, file)}:${index}: ${line.trim()}`);
        }
      }
    }
    expect(
      hits,
      `标签已闭合后又写了一次自闭合符号，会被 Vue 当文本渲染（界面上多出 "/>"）：\n${hits.join('\n')}`,
    ).toEqual([]);
  });
});
