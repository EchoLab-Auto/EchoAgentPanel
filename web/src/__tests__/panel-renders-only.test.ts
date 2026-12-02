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
