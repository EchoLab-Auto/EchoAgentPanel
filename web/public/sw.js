// EchoAgent Panel service worker（2026-12）。
//
// 为什么需要它：`index.html` 早已声明 manifest 与图标，可以「添加到主屏幕」，
// 但此前**没有任何离线能力** —— 断网时打开独立窗口就是浏览器的离线页
// （"网络连不上"），一个像素都看不到。
//
// 策略（与 `echo-web-server` 的静态缓存策略配套，见 static_files.rs）：
//   - 导航请求（HTML 外壳）：**网络优先**，失败才回落到上次缓存的壳。
//     HTML 本身是 no-store，在线永远拿最新的（部署新版本不必等 SW 更新）。
//   - 内容哈希资源（`assets/*-<hash>.<ext>`）：**缓存优先**。文件名带哈希
//     = 内容不变，永久可缓存；已访问过的页面离线时仍可打开。
//   - 固定名共享入口（`assets/panel-*.js`、`assets/ui-frame/*.js`）与
//     `panel-extensions/*` **不缓存**：它们的名字不变、内容随每次构建变，
//     缓存它们会让升级后的扩展拿到旧壳（见 static_files.rs 的两次事故）。
//   - 其余（`/api/*`、`/ws`、`/media/*` 等）：完全不碰，交给浏览器。

const CACHE_PREFIX = 'echo-agent-panel-';
const CACHE_NAME = `${CACHE_PREFIX}shell-v1`;

/** 内容哈希文件名：`name-<8 位 base64url>.<ext>`（vite 的产物命名）。 */
const HASHED_ASSET = /-[A-Za-z0-9_-]{8}\.[A-Za-z0-9]+$/;

function shellKey() {
  return new URL('index.html', self.registration.scope).href;
}

/** 路径属于动态端点 / 扩展资源：SW 不参与。 */
function isDynamicPath(pathname) {
  return (
    pathname.startsWith('api/') ||
    pathname.startsWith('ws') ||
    pathname.startsWith('media/') ||
    pathname.startsWith('panel-extensions/') ||
    pathname.includes('/panel-extensions/')
  );
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      // 预缓存外壳：装完 SW 就有离线可开的页面，不必等用户先在线导航一次。
      try {
        const cache = await caches.open(CACHE_NAME);
        const response = await fetch(shellKey(), { cache: 'reload' });
        if (response && response.ok) await cache.put(shellKey(), response);
      } catch {
        // 安装时离线：跳过预热，等下次在线导航时再写缓存。
      }
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
          .map((key) => caches.delete(key)),
      );
      await self.clients.claim();
    })(),
  );
});

async function handleNavigate(request) {
  try {
    const response = await fetch(request);
    if (response && response.ok) {
      const cache = await caches.open(CACHE_NAME);
      cache.put(shellKey(), response.clone()).catch(() => {});
    }
    return response;
  } catch {
    const cached = await caches.match(shellKey());
    if (cached) return cached;
    return new Response('离线：EchoAgent Panel 的页面外壳还没有缓存过，请联网打开一次后再试。', {
      status: 504,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }
}

async function handleHashedAsset(request) {
  const cache = await caches.open(CACHE_NAME);
  const hit = await cache.match(request);
  if (hit) return hit;
  const response = await fetch(request);
  if (response && response.ok) cache.put(request, response.clone()).catch(() => {});
  return response;
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  const scopePath = new URL(self.registration.scope).pathname;
  if (!url.pathname.startsWith(scopePath)) return;
  const relative = url.pathname.slice(scopePath.length);
  if (isDynamicPath(relative)) return;

  if (request.mode === 'navigate') {
    event.respondWith(handleNavigate(request));
    return;
  }
  if (relative.startsWith('assets/') && !relative.endsWith('.html') && HASHED_ASSET.test(relative)) {
    event.respondWith(handleHashedAsset(request));
  }
});
