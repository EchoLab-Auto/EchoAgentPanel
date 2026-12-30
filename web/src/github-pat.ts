// 不加单词边界：嵌在说明文字中的凭据同样不能走普通消息链。
const pattern = /github_pat_[A-Za-z0-9_]{20,}/g;

export function hasGithubPat(text: string): boolean {
  return text.search(pattern) !== -1;
}

export function singleGithubPat(text: string): boolean {
  // 相邻的两个 PAT 会被贪婪匹配成一串，也拒绝。
  return hasGithubPat(text) && text.indexOf('github_pat_') === text.lastIndexOf('github_pat_');
}

export function maskGithubPat(text: string): string {
  return text.replace(pattern, '【已隐藏:pattern:github_pat】');
}
