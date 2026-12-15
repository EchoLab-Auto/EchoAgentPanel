//! 运行期 UI 扩展加载（`extension-loader.ts` + `panel-ui-status.ts`）的契约。
//!
//! ## 为什么这些测试值得写
//!
//! 这条路径的失败**全是静默的**：manifest 拉不到 → 面板看上去只是"没有模块
//! 入口"；版本不符 → 同上；`import()` 抛错 → 只有浏览器控制台。2026-11 那次
//! 就是这样查了半天（模块在 Core 里挂着、界面上什么都没有、构建与启动都不报错）。
//!
//! 所以这里逐条钉住"哪种情况归到哪个 phase"，以及"失败不拖累别的扩展"。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** `invokeService` 的替身：由每个用例设置返回值 / 抛错。 */
let serviceResult: unknown = null;
/** 多上游：按 core 名给不同清单（单上游用例不设）。 */
let serviceResultByCore: Record<string, unknown> | null = null;
let serviceError: Error | null = null;
const calls: Array<{ service: string; method: string; core: string | null }> = [];

vi.mock('../panel-services', () => ({
  invokeService: (
    service: string,
    method: string,
    _payload?: unknown,
    _team?: unknown,
    core?: string | null,
  ) => {
    calls.push({ service, method, core: core ?? null });
    if (serviceError) return Promise.reject(serviceError);
    // 多上游：按目标 core 给不同清单（`serviceResultByCore` 未设时回落同一份）。
    if (core && serviceResultByCore && core in serviceResultByCore) {
      return Promise.resolve(serviceResultByCore[core]);
    }
    return Promise.resolve(serviceResult);
  },
}));

/** 被"加载"的 URL（走注入的 loader，不碰真实文件系统）。 */
const importedUrls: string[] = [];
/** 哪些 URL 应该加载失败（模拟产物损坏 / 路径 404）。 */
const failingUrls = new Set<string>();

/** 测试用的 loader：记录 URL，按 `failingUrls` 决定成败。 */
const loader = (url: string): Promise<unknown> => {
  importedUrls.push(url);
  if (failingUrls.has(url)) return Promise.reject(new Error(`404 ${url}`));
  return Promise.resolve({ ok: true });
};

import {
  PANEL_UI_SERVICE,
  bundleUrl,
  loadPanelExtensions,
} from '../extension-loader';
import { panelUiStatus, panelUiSummary, setPanelUiStatus } from '../panel-ui-status';
import { state } from '../store';

/** 把本地 SDK 版本注入成期望值（`loadPanelExtensions` 从 meta 标签读）。 */
function setLocalSdk(version: string): void {
  document.head.innerHTML = `<meta name="panel-ui-sdk" content="${version}">`;
}

function contribution(id: string, sdk = '1', bundle?: string) {
  return {
    id,
    name: id,
    bundle: bundle ?? `panel-extensions/${id}/index.js`,
    sdk_version: sdk,
  };
}

describe('extension-loader：清单与版本', () => {
  beforeEach(() => {
    calls.length = 0;
    importedUrls.length = 0;
    failingUrls.clear();
    serviceResult = null;
    serviceError = null;
    setLocalSdk('1');
    setPanelUiStatus({ phase: 'idle', sdk: '1', loaded: [], failed: [], reason: '' });
    vi.resetModules();
  });
  afterEach(() => {
    document.head.innerHTML = '';
  });

  it('走面板服务 echo-agent.panel-ui.list 拉清单', async () => {
    serviceResult = { sdk_version: '1', extensions: [] };
    await loadPanelExtensions({ load: loader });
    // 单上游不带目标 core（无壳直发，行为与多上游之前一致）。
    expect(calls).toEqual([{ service: PANEL_UI_SERVICE, method: 'list', core: null }]);
    expect(PANEL_UI_SERVICE).toBe('echo-agent.panel-ui');
  });

  /**
   * 服务不可用 = 这个部署没有运行期扩展（老 Core / 嵌入式），**不是错误**：
   * 归到 `unavailable`，设置页不报警。
   */
  it('服务不可用归到 unavailable，不抛给调用方', async () => {
    serviceError = new Error('面板服务 echo-agent.panel-ui 不存在');
    const count = await loadPanelExtensions({ load: loader });
    expect(count).toBe(0);
    expect(panelUiStatus.value.phase).toBe('unavailable');
    expect(panelUiStatus.value.reason).toContain('不存在');
    // 文案要给出"本部署没有"的判断，而不是让用户以为坏了。
    expect(panelUiSummary()).toContain('未提供');
  });

  /**
   * 版本不符**整批拒绝**：继续加载只会得到 N 个互不相干的崩溃，而每个崩溃的
   * 位置都与真实原因（版本）无关。
   */
  it('SDK 版本不符时整批拒绝，且一条都不 import', async () => {
    serviceResult = { sdk_version: '2', extensions: [contribution('a'), contribution('b')] };
    const count = await loadPanelExtensions({ load: loader });
    expect(count).toBe(0);
    expect(panelUiStatus.value.phase).toBe('version-mismatch');
    // 文案要说清"谁和谁不匹配"：面板是哪个版本、Core 是哪个版本。
    expect(panelUiStatus.value.reason).toContain('面板是 1');
    expect(panelUiStatus.value.reason).toContain('SDK 是 2');
    expect(importedUrls).toEqual([]);
  });

  /**
   * 多上游下**逐台**握手：一台版本旧，只废那台；另一台照常加载。
   *
   * 此前是整批拒绝（顶层 `sdk_version` 一票否决全部清单）。多上游把两台机器
   * 的模块摆进同一个面板之后，这个策略的代价变成"一台旧 = 两台都用不了"，
   * 而实际情况只需要重装那一台。
   */
  it('多台上游时版本不符只废那一台', async () => {
    state.upstreams = [
      { name: 'old-box', connectivity: 'online' } as never,
      { name: 'new-box', connectivity: 'online' } as never,
    ];
    serviceResultByCore = {
      'old-box': { sdk_version: '2', extensions: [contribution('legacy')] },
      'new-box': { sdk_version: '1', extensions: [contribution('fresh')] },
    };
    const count = await loadPanelExtensions({ load: loader });
    state.upstreams = [];
    serviceResultByCore = null;
    // 新机器的扩展照常加载；旧机器的那条记成失败并带上来源。
    expect(count).toBe(1);
    expect(panelUiStatus.value.loaded).toContain('fresh');
    expect(panelUiStatus.value.loaded).not.toContain('legacy');
    expect(panelUiStatus.value.failed.map((f) => f.id)).toContain('old-box / legacy');
    expect(panelUiStatus.value.phase).toBe('partial');
  });

  /**
   * 离线上游**不问**：定向命令在中继要等 LINK_READY_WAIT（2s）才被丢弃，
   * 前端收不到回执 → invokeService 等满 15s 超时。此前逐台串行问，6 台里
   * 有 1 台离线时，刷新后入口要 15.4s 才出来（实测）。只问在线的。
   */
  it('离线上游不问清单（只问在线的）', async () => {
    state.upstreams = [
      { name: 'live', connectivity: 'online' } as never,
      { name: 'dead', connectivity: 'offline' } as never,
    ];
    serviceResultByCore = { live: { sdk_version: '1', extensions: [contribution('from-live')] } };
    const count = await loadPanelExtensions({ load: loader });
    state.upstreams = [];
    serviceResultByCore = null;
    expect(calls.map((c) => c.core)).toEqual(['live']);
    expect(count).toBe(1);
    expect(panelUiStatus.value.loaded).toContain('from-live');
  });

  /**
   * 多台上游**并行**问：串行的话总耗时是各台之和，一台慢就拖住全部。
   */
  it('多台上游并行问清单（不等前一台回话就发第二条）', async () => {
    state.upstreams = [
      { name: 'a', connectivity: 'online' } as never,
      { name: 'b', connectivity: 'online' } as never,
    ];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    serviceResultByCore = {
      a: gate.then(() => ({ sdk_version: '1', extensions: [] })),
      b: { sdk_version: '1', extensions: [] },
    };
    const pending = loadPanelExtensions({ load: loader });
    // 同步就已发出两条：串行实现里第二条要等 `a` 的回话之后才会发。
    expect(calls.map((c) => c.core).sort()).toEqual(['a', 'b']);
    release();
    await pending;
    state.upstreams = [];
    serviceResultByCore = null;
  });

  /**
   * 单条版本不符只废那一条：一个模块的产物旧了，不该让别的模块 UI 一起消失。
   * 注意此时清单顶层版本是对的（Core 与面板一致），只是这个 bundle 旧了。
   */
  it('单条 bundle 版本不符只影响它自己', async () => {
    // 逐条校验用的是同一次 import；这里用两条都"合法"的清单，
    // 通过让第二条的 sdk_version 不同来验证分流。
    serviceResult = {
      sdk_version: '1',
      extensions: [contribution('good'), contribution('stale', '0')],
    };
    const count = await loadPanelExtensions({ load: loader });
    // `stale` 在版本检查阶段就被拒（不进 import），`good` 尝试导入。
    expect(count).toBe(1);
    expect(panelUiStatus.value.phase).toBe('partial');
    const failed = panelUiStatus.value.failed;
    expect(failed).toHaveLength(1);
    expect(failed[0].id).toBe('stale');
    expect(failed[0].reason).toContain('重新构建');
  });

  it('bundle 路径拼上应用基址（子路径部署）', () => {
    // `import.meta.env.BASE_URL` 在测试里是 `/`；jsdom 里没有入口脚本 →
    // 没有构建标记，URL 不带 `?v=`。
    document.head.innerHTML = '<meta name="panel-ui-sdk" content="1" />';
    expect(bundleUrl('panel-extensions/x/index.js')).toBe('/panel-extensions/x/index.js');
    expect(bundleUrl('/panel-extensions/x/index.js')).toBe('/panel-extensions/x/index.js');
  });

  /**
   * 构建标记：入口脚本带内容哈希时，bundle URL 追加 `?v=<hash>`。
   *
   * 这条守护的是"重装扩展后刷新页面仍是旧界面"（2026-12）：扩展 bundle 是固定
   * 文件名，浏览器里那份旧副本必须靠换 URL 作废。标记缺失时退回纯路径（不是
   * 拼一个空 `?v=`）。
   */
  it('有入口脚本时 bundle URL 带构建标记（作废浏览器里的旧副本）', () => {
    // 保存/还原 head：其它用例靠 head 里的 meta 注入 SDK 版本，清空会连累它们。
    const saved = document.head.innerHTML;
    try {
      document.head.insertAdjacentHTML(
        'beforeend',
        '<script type="module" src="/assets/index-CHecbJNP.js"></script>',
      );
      expect(bundleUrl('panel-extensions/x/index.js')).toBe(
        '/panel-extensions/x/index.js?v=CHecbJNP',
      );
      // 同一页面内多次调用一致（标记被缓存，不会每帧重算）
      expect(bundleUrl('panel-extensions/y/index.js')).toBe(
        '/panel-extensions/y/index.js?v=CHecbJNP',
      );
    } finally {
      document.head.innerHTML = saved;
    }
  });

  /**
   * 幂等：服务回包可能因重连重复到达，同一 id 不该 import 第二次
   * （第二次会让扩展的 `registerPanelExtension` 抛 duplicate）。
   */
  /**
   * 失败要说**为什么**：`import()` 的报错不带状态码，而三种原因的动作完全不同。
   *
   * 这条钉的是 2026-12 的现场：磁盘上少了 index.js，界面上只有一句
   * `Failed to fetch dynamically imported module`——正确、但没有任何一个动作
   * 指向"去服务器上补部署模块产物"。
   */
  it('404 的失败说清是文件缺失，并给出可执行的修法', async () => {
    serviceResult = { sdk_version: '1', extensions: [contribution('gone')] };
    const count = await loadPanelExtensions({
      // 与浏览器一致：文件不存在时 `import()` 只抛这一句，没有状态码。
      load: () => Promise.reject(new Error('Failed to fetch dynamically imported module')),
      probe: async (url) => ({ status: url.includes('gone') ? 404 : 200 }),
    });
    expect(count).toBe(0);
    const reason = panelUiStatus.value.failed[0].reason;
    expect(reason).toContain('文件缺失（HTTP 404）');
    expect(reason).toContain('deploy-extensions.sh');
  });

  it('能下载但执行失败的产物，文案指向"产物/依赖"而不是网络', async () => {
    serviceResult = { sdk_version: '1', extensions: [contribution('bad')] };
    await loadPanelExtensions({
      load: () => Promise.reject(new Error('Unexpected token')),
      probe: async () => ({ status: 200 }),
    });
    const reason = panelUiStatus.value.failed[0].reason;
    expect(reason).toContain('无法作为模块执行');
    expect(reason).not.toContain('文件缺失');
  });

  it('重复调用不会重复加载已成功的扩展', async () => {
    serviceResult = { sdk_version: '1', extensions: [contribution('a')] };
    const first = await loadPanelExtensions({ load: loader });
    const second = await loadPanelExtensions({ load: loader });
    expect(first).toBe(1);
    expect(second).toBe(0);
    expect(panelUiStatus.value.loaded).toEqual(['a']);
  });

  /**
   * 单条 `import()` 失败**不拖累其它**：一个模块的产物坏了（404 / 语法错 /
   * 顶层抛异常），只该失去它自己的界面入口。
   *
   * 这条是注入 `load` 的主要理由——真实环境里没法让浏览器去拉一个坏 URL，
   * 而这条语义恰恰是最需要守住的（坏一个不该全灭）。
   */
  it('单条加载失败不拖累其它扩展', async () => {
    serviceResult = {
      sdk_version: '1',
      extensions: [contribution('good'), contribution('broken')],
    };
    failingUrls.add('/panel-extensions/broken/index.js');
    const count = await loadPanelExtensions({ load: loader });
    expect(count).toBe(1);
    expect(panelUiStatus.value.phase).toBe('partial');
    expect(panelUiStatus.value.loaded).toEqual(['good']);
    expect(panelUiStatus.value.failed.map((f) => f.id)).toEqual(['broken']);
    // 原因里要带 URL：否则"加载失败"这句话没有下一步动作可言。
    expect(panelUiStatus.value.failed[0].reason).toContain('/panel-extensions/broken/index.js');
  });

  it('空清单 = ready（这个部署一个扩展都没装，不是故障）', async () => {
    serviceResult = { sdk_version: '1', extensions: [] };
    await loadPanelExtensions({ load: loader });
    expect(panelUiStatus.value.phase).toBe('ready');
    expect(panelUiSummary()).toBe('');
  });
});

describe('panel-ui-status：文案', () => {
  beforeEach(() => {
    setPanelUiStatus({ phase: 'idle', sdk: '1', loaded: [], failed: [], reason: '' });
  });

  it('idle 说明在等连接', () => {
    expect(panelUiSummary()).toContain('等待');
  });

  it('partial 同时给出成功与失败数量', () => {
    setPanelUiStatus({
      phase: 'partial',
      sdk: '1',
      loaded: ['a', 'b'],
      failed: [{ id: 'c', reason: 'x' }],
      reason: '',
    });
    expect(panelUiSummary()).toBe('2 个已加载，1 个失败（见下）');
  });

  it('failed 说清全部失败', () => {
    setPanelUiStatus({
      phase: 'failed',
      sdk: '1',
      loaded: [],
      failed: [
        { id: 'a', reason: 'x' },
        { id: 'b', reason: 'y' },
      ],
      reason: '',
    });
    expect(panelUiSummary()).toBe('全部 2 个扩展加载失败（见下）');
  });

  it('version-mismatch 原样给出原因（那是唯一有动作指引的文案）', () => {
    const reason = '面板 UI SDK 版本不匹配：面板 1，Core 2。';
    setPanelUiStatus({ phase: 'version-mismatch', sdk: '1', loaded: [], failed: [], reason });
    expect(panelUiSummary()).toBe(reason);
  });
});
