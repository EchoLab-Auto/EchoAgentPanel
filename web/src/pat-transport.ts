import { BASE } from './base';

// 只有本浏览器对当前面板明确保存的 off 才允许 HTTP。
const key = `echo-panel:${BASE}:github-pat-require-https`;

export function requirePatHttps(): boolean {
  try {
    return window.localStorage.getItem(key) !== 'off';
  } catch {
    return true;
  }
}

export function setPatHttps(required: boolean): boolean {
  try {
    if (required) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, 'off');
    return requirePatHttps() === required;
  } catch {
    return false;
  }
}

export function insecurePanel(location: Pick<Location, 'protocol' | 'hostname'>): boolean {
  return location.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
}
