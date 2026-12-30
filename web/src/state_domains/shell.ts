import { sessionKey } from '../keys';
import type { BackendEvent, ShellSessionInfo, WithCore } from '../protocol';
import type { AppState } from '../state';

type ShellState = Pick<AppState, 'shellSessions' | 'shellTerminals'>;
type ShellPayload<K extends string> = WithCore<Extract<BackendEvent, Record<K, unknown>>[K]>;

/// 每个 shell 会话保留的命令条数上限（FIFO 淘汰最旧）。
export const SHELL_ENTRIES_LIMIT = 200;

/// 单条命令累积输出的**尾部长**上限（超出则丢头部）。
///
/// 为什么按"尾部"截断：终端视图贴底跟随（`ShellPanel` 自动滚到底），用户看的
/// 永远是最后若干屏；`cat 一个大文件` 或长跑构建日志会让 `output` 无界增长
/// （每条 chunk 都 `+=` 进 reactive 图，且整段渲染进 `<pre>`），是"开久了卡"
/// 的一个真实来源。
export const SHELL_OUTPUT_TAIL = 64 * 1024;

/** 追加一段输出，只保留尾部 [`SHELL_OUTPUT_TAIL`] 个字符（超限时加省略标记）。 */
export function appendBoundedOutput(current: string, chunk: string): string {
  const next = current + chunk;
  if (next.length <= SHELL_OUTPUT_TAIL) return next;
  return `…（较早的输出已省略）\n${next.slice(next.length - SHELL_OUTPUT_TAIL)}`;
}

/** tag 为外部标签首键；未识别的事件交还主 reducer。 */
export function reduceShell(state: ShellState, tag: string, event: BackendEvent): boolean {
  switch (tag) {
    case 'ShellSessionsList': {
      const e = (event as {
        ShellSessionsList: {
          sessions: ShellSessionInfo[];
          core?: string | null;
        };
      }).ShellSessionsList;
      // 会话 id 是 per-core 的 `sh-{seq}`（每个 core 都从 sh-1 起）：按
      // core 合并，只替换本 core 的切片，避免清掉其他 core 的 shell。
      const cores = new Set<string | null>();
      for (const s of e.sessions) cores.add(s.core ?? null);
      if (cores.size === 0) cores.add(e.core ?? null);
      const kept = state.shellSessions.filter(
        (s) => !cores.has(s.core ?? null),
      );
      state.shellSessions = [...kept, ...e.sessions];
      const live = new Set(e.sessions.map((s) => sessionKey(s.core, s.session_id)));
      for (const key of Object.keys(state.shellTerminals)) {
        const coreOf = key.includes('\u0000') ? key.slice(0, key.indexOf('\u0000')) : null;
        if (cores.has(coreOf) && !live.has(key)) delete state.shellTerminals[key];
      }
      return true;
    }
    case 'ShellSessionStarted': {
      const e = (event as { ShellSessionStarted: { session: ShellSessionInfo } }).ShellSessionStarted;
      const core = e.session.core ?? null;
      const idx = state.shellSessions.findIndex(
        (s) => s.session_id === e.session.session_id && (s.core ?? null) === core,
      );
      if (idx >= 0) state.shellSessions[idx] = e.session;
      else state.shellSessions.push(e.session);
      state.shellTerminals[sessionKey(core, e.session.session_id)] ??= [];
      return true;
    }
    case 'ShellExecStarted': {
      const e = (event as { ShellExecStarted: ShellPayload<'ShellExecStarted'> }).ShellExecStarted;
      const entries = (state.shellTerminals[sessionKey(e.core, e.session_id)] ??= []);
      entries.push({ seq: e.seq, command: e.command, status: 'running', output: '' });
      // 条数上限（2026-10 内存治理）：一个常驻 shell 会跑成百上千条命令，
      // 每条都留着**完整输出**——终端视图只显示尾部，旧的既占内存又拖慢渲染
      // （`ShellPanel` 对每条 entry 都渲染一个 <pre>）。按 FIFO 只留最近 N 条。
      if (entries.length > SHELL_ENTRIES_LIMIT) {
        entries.splice(0, entries.length - SHELL_ENTRIES_LIMIT);
      }
      return true;
    }
    case 'ShellExecOutput': {
      const e = (event as { ShellExecOutput: ShellPayload<'ShellExecOutput'> }).ShellExecOutput;
      const entries = state.shellTerminals[sessionKey(e.core, e.session_id)];
      if (!entries) return true;
      const entry = entries.find((t) => t.seq === e.seq);
      if (entry) entry.output = appendBoundedOutput(entry.output, e.chunk);
      return true;
    }
    case 'ShellExecDone': {
      const e = (event as { ShellExecDone: ShellPayload<'ShellExecDone'> }).ShellExecDone;
      const entries = state.shellTerminals[sessionKey(e.core, e.session_id)];
      const entry = entries?.find((t) => t.seq === e.seq);
      if (entry) {
        entry.status = entry.output.includes('timeout after') ? 'timeout' : e.success ? 'done' : 'failed';
        entry.elapsed_ms = e.elapsed_ms;
      }
      return true;
    }
    case 'ShellSessionClosed': {
      const e = (event as { ShellSessionClosed: ShellPayload<'ShellSessionClosed'> }).ShellSessionClosed;
      const core = e.core ?? null;
      state.shellSessions = state.shellSessions.filter(
        (s) => !(s.session_id === e.session_id && (s.core ?? null) === core),
      );
      delete state.shellTerminals[sessionKey(core, e.session_id)];
      return true;
    }
    default:
      return false;
  }
}
