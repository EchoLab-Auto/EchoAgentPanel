//! PWA 离线外壳（2026-12）：注册 service worker（`public/sw.js`）。
//!
//! - 只在生产构建里注册（dev 下 vite 的模块没哈希，SW 的缓存策略不适用，
//!   还会妨碍热更新）；
//! - 浏览器不支持就跳过 —— 面板的所有功能都不依赖 SW，它只是断网时
//!   还能打开外壳的增量能力；
//! - `updateViaCache: 'none'`：SW 脚本本身每次导航都重新拉，不读 HTTP 缓存
//!   （静态服务给根目录文件的是 `max-age=300`，等 5 分钟才升级 SW 没必要）。
//! - 注册失败只打日志，不弹错（部分内网 http 源不允许 SW，不该因此惊扰用户）。

import { BASE, withBase } from './base';

export function installServiceWorker(): void {
  if (!import.meta.env.PROD) return;
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return;
  if (typeof window.addEventListener !== 'function') return;
  window.addEventListener(
    'load',
    () => {
      navigator.serviceWorker
        .register(withBase('/sw.js'), { scope: BASE, updateViaCache: 'none' })
        .catch((error) => {
          console.warn('[panel] service worker 注册失败（离线缓存不可用）', error);
        });
    },
    { once: true },
  );
}
