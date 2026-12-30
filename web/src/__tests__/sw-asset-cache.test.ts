// @vitest-environment node
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';
import manifest from '../../panel-shared.entries.json';
import cases from './asset-cache-cases.json';

const source = readFileSync(new URL('../../public/sw.js', import.meta.url), 'utf8');
const origin = 'https://panel.test';

type FetchEvent = {
  request: { url: string; method: string; mode: string };
  respondWith: (response: Promise<Response>) => void;
};

function worker(base: string) {
  let listener: (event: FetchEvent) => void;
  const stored = new Map<string, Response>();
  const key = (req: string | Request) => typeof req === 'string' ? req : req.url;
  const match = async (req: string | Request) => stored.get(key(req))?.clone();
  const put = async (req: string | Request, value: Response) => { stored.set(key(req), value); };
  const network = vi.fn(async () => new Response('online'));
  runInNewContext(source, {
    URL, Response, fetch: network,
    caches: { match, open: async () => ({ match, put }) },
    self: {
      registration: { scope: origin + base }, location: { origin },
      addEventListener(type: string, fn: typeof listener) {
        if (type === 'fetch') listener = fn;
      },
    },
  });
  function dispatch(path: string, mode = 'cors', method = 'GET') {
    let result: Promise<Response> | undefined;
    listener({
      request: { url: new URL(path, origin).href, mode, method },
      respondWith(response) { result = response; },
    });
    return result;
  }
  return { dispatch, network, stored };
}

it.each(cases)('scope %s, %s → %s', async (base, path, policy) => {
  const { dispatch, network, stored } = worker(base);
  if (policy.includes('immutable')) {
    expect(await (await dispatch(path))?.text()).toBe('online');
    expect(await (await dispatch(path))?.text()).toBe('online');
    expect(network).toHaveBeenCalledTimes(1);
    expect(stored.has(origin + path)).toBe(true);
  } else {
    expect(dispatch(path)).toBeUndefined();
    expect(network).not.toHaveBeenCalled();
  }
});

it('所有 Vite 固定入口交给浏览器再验证', () => {
  const { dispatch } = worker('/panel/');
  for (const { output } of manifest.entries) {
    expect(dispatch(`/panel/assets/${output}?v=build`), output).toBeUndefined();
  }
});

it('动态端点、扩展、跨域和非 GET 不接管', () => {
  const { dispatch } = worker('/panel/');
  for (const path of ['api/a', 'ws', 'media/a', 'panel-extensions/a/index.js']) {
    expect(dispatch(`/panel/${path}`, 'navigate')).toBeUndefined();
  }
  expect(dispatch('https://other.test/panel/assets/a-12345678.js')).toBeUndefined();
  expect(dispatch('/panel/assets/a-12345678.js', 'cors', 'POST')).toBeUndefined();
});

it('子基址导航网络优先，断网才回落到同 scope 外壳', async () => {
  const { dispatch, network, stored } = worker('/panel/');
  expect(await (await dispatch('/panel/a', 'navigate'))?.text()).toBe('online');
  expect(stored.has(`${origin}/panel/index.html`)).toBe(true);
  network.mockRejectedValueOnce(new Error('offline'));
  expect(await (await dispatch('/panel/b', 'navigate'))?.text()).toBe('online');
  expect(network).toHaveBeenCalledTimes(2);
});
