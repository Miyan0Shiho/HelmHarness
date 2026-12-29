export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatTokens(tokens: number | null | undefined): string {
  if (tokens === null || tokens === undefined || !Number.isFinite(tokens)) return '—';
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2).replace(/\.00$/, '')}M`;
  if (tokens >= 10_000) return `${(tokens / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  return tokens.toLocaleString('en-US');
}

export function formatTokenWindowHint(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '';
  if (tokens >= 1_000_000) {
    const m = tokens / 1_048_576;
    if (Math.abs(m - Math.round(m)) < 0.05) return `约 ${Math.round(m)}M`;
    return `约 ${(tokens / 1_000_000).toFixed(1)}M`;
  }
  if (tokens >= 1024) {
    return `约 ${Math.round(tokens / 1024)}K`;
  }
  return `${tokens}`;
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1).replace(/\.0$/, '')}s`;
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 3600) {
    const m = Math.floor(totalSec / 60);
    const s = totalSec % 60;
    return s > 0 ? `${m}m ${s}s` : `${m}m`;
  }
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
}

/** Calm whole-second ticking format for live waiting timers (zero fractional jitter) */
export function formatElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  if (totalSec < 3600) {
    const m = Math.floor(totalSec / 60);
    const s = totalSec % 60;
    return `${m}m ${String(s).padStart(2, '0')}s`;
  }
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  return `${h}h ${String(m).padStart(2, '0')}m ${String(s).padStart(2, '0')}s`;
}

export function formatClockTime(timestamp: number): string {
  const date = new Date(timestamp);
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) {
    return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  }
  return date.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

export function formatRelativeTime(timestamp: number): string {
  const diff = Math.max(0, Date.now() - timestamp);
  const sec = Math.floor(diff / 1000);
  if (sec < 45) return '刚刚';
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分钟前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} 小时前`;
  const day = Math.floor(hr / 24);
  if (day < 7) return `${day} 天前`;
  return new Date(timestamp).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
}

export function formatDateTime(timestamp: number): string {
  return new Date(timestamp).toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

export function pathBasename(path: string): string {
  const cleaned = path.replace(/[/\\]+$/, '');
  const parts = cleaned.split(/[/\\]/);
  return parts.at(-1) || path;
}

export function relativeToRoot(fullPath: string, root?: string | null): string {
  if (!root) return fullPath;
  const normRoot = root.replace(/[/\\]+$/, '');
  if (fullPath === normRoot) return '.';
  if (fullPath.startsWith(normRoot + '/')) {
    return './' + fullPath.slice(normRoot.length + 1);
  }
  return fullPath;
}

export function formatRunStatus(status: string): { label: string; tone: 'ok' | 'err' | 'warn' | 'neutral' } {
  switch (status) {
    case 'completed':
      return { label: '已完成', tone: 'ok' };
    case 'failed':
      return { label: '执行失败', tone: 'err' };
    case 'cancelled':
      return { label: '已停止', tone: 'neutral' };
    case 'awaiting_approval':
      return { label: '等待确认', tone: 'warn' };
    case 'running':
      return { label: '运行中', tone: 'neutral' };
    default:
      return { label: status, tone: 'neutral' };
  }
}

export function formatMemoryKind(kind: string): { label: string; tone: 'accent' | 'warn' | 'neutral' } {
  if (kind === 'remember') return { label: '记住', tone: 'accent' };
  if (kind === 'correct') return { label: '纠正', tone: 'neutral' };
  if (kind === 'forget') return { label: '遗忘', tone: 'warn' };
  return { label: kind, tone: 'neutral' };
}

export function formatHookOutcome(outcome: string): { label: string; tone: 'ok' | 'warn' | 'err' | 'neutral' } {
  switch (outcome) {
    case 'ok':
    case 'passed':
    case 'allowed':
      return { label: '通过', tone: 'ok' };
    case 'blocked':
      return { label: '已拦截', tone: 'err' };
    case 'error':
      return { label: '错误', tone: 'err' };
    case 'timeout':
      return { label: '超时', tone: 'err' };
    case 'untrusted_skipped':
      return { label: '未信任已跳过', tone: 'warn' };
    case 'skipped':
      return { label: '已跳过', tone: 'neutral' };
    default:
      return { label: outcome, tone: 'neutral' };
  }
}

const HOOK_EVENT_LABELS: Readonly<Record<string, string>> = {
  SessionStart: '会话开始',
  SessionEnd: '会话结束',
  UserPromptSubmit: '提交消息前',
  PreToolUse: '工具执行前',
  PostToolUse: '工具执行后',
  PostToolUseFailure: '工具失败后',
  PreCompact: '压缩上下文前',
  PostCompact: '压缩上下文后',
  Stop: '回合结束',
  SubagentStop: '子任务结束',
  Notification: '系统通知',
};

export function formatHookEvent(event: string): string {
  return HOOK_EVENT_LABELS[event] ?? event;
}

export function formatSkillSource(source: string): string {
  if (source === 'project') return '项目';
  if (source === 'user') return '用户';
  if (source === 'builtin') return '内置';
  return source;
}

export function formatAgentsScope(scope: string): string {
  if (!scope || scope === '.' || scope === 'workspace' || scope === 'project') return '工作区';
  if (scope === 'root' || scope === 'repo') return '项目根';
  if (scope === 'user' || scope === 'global') return '全局';
  return scope;
}

export function formatMcpState(state: string, toolCount?: number): { label: string; tone: 'ok' | 'err' | 'neutral' } {
  if (state === 'ready') {
    return { label: toolCount !== undefined ? `已连接 · ${toolCount} 项工具` : '已连接', tone: 'ok' };
  }
  if (state === 'connecting') return { label: '连接中', tone: 'neutral' };
  if (state === 'failed') return { label: '连接失败', tone: 'err' };
  if (state === 'disconnected' || state === 'idle') return { label: '未连接', tone: 'neutral' };
  return { label: state, tone: 'neutral' };
}

export function formatDesktopMode(mode: string): { label: string; tone: 'ok' | 'warn' | 'neutral' } {
  if (mode === 'human') return { label: '人工接管', tone: 'warn' };
  if (mode === 'agent') return { label: 'Agent 可控', tone: 'ok' };
  return { label: '切换中', tone: 'neutral' };
}

const TOOL_LABELS: Readonly<Record<string, string>> = {
  read_file: '读取',
  write_file: '写入',
  edit: '编辑',
  edit_file: '编辑',
  delete_file: '删除文件',
  move_file: '移动文件',
  apply_patch: '应用补丁',
  list: '浏览目录',
  list_dir: '浏览目录',
  glob: '查找文件',
  search_files: '查找文件',
  grep: '检索文本',
  grep_search: '检索文本',
  run_shell: '运行命令',
  shell: '运行命令',
  task_start: '启动后台任务',
  task_read: '查看任务输出',
  task_input: '发送任务输入',
  task_wait: '等待任务完成',
  task_stop: '停止后台任务',
  task_list: '查看后台任务',
  task_status: '查看进程状态',
  task_resize: '调整终端尺寸',
  run_code: '执行代码编排',
  skill: '启用技能',
  read_image: '查看图片',
  list_session_files: '查看会话附件',
  web_search: '搜索网页',
  web_fetch: '读取网页',
  lsp_definition: '跳转定义',
  lsp_references: '查找引用',
  lsp_implementation: '查找实现',
  lsp_hover: '查看类型',
  lsp_diagnostics: '代码诊断',
  lsp_document_symbols: '文档符号',
  lsp_workspace_symbols: '工作区符号',
  create_goal: '创建目标',
  update_goal: '更新目标',
  complete_goal: '完成目标',
  memory_read: '读取记忆',
  memory_search: '检索记忆',
  memory_note: '记录记忆',
  doc_inspect: '检查文档',
  doc_read: '读取文档',
  doc_generate: '生成文档',
  doc_edit: '修订文档',
  latex_compile: '编译 LaTeX',
  artifact_publish: '发布成果',
  ask_user: '向你询问',
};

/** Reliable IME guard across macOS Safari/Chrome/WebKit (handles keyCode === 229). */
export function isImeComposing(event: { nativeEvent?: KeyboardEvent; isComposing?: boolean; keyCode?: number }): boolean {
  const native = event.nativeEvent ?? event;
  return Boolean(native.isComposing || (native as KeyboardEvent).keyCode === 229);
}

/** Global prompt shortcuts must yield to editing, focused controls and modal dialogs. */
export function canHandlePromptShortcut(event: KeyboardEvent, scope: string): boolean {
  if (event.defaultPrevented || event.repeat || isImeComposing(event)) return false;
  const target = event.target;
  if (!(target instanceof Element)) return false;
  if (target !== document.body && !target.closest(scope)) return false;
  if (target.closest('input, textarea, select, [contenteditable], [role="textbox"], [role="combobox"]')) return false;
  return !document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"]');
}

export function formatUsd(usd: number | null | undefined): string {
  if (usd == null || !Number.isFinite(usd)) return '—';
  if (usd === 0) return '$0.00';
  if (usd < 0.001) return `$${usd.toFixed(5)}`;
  if (usd < 0.1) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(3)}`;
}

export function formatCny(cny: number | null | undefined): string {
  if (cny == null || !Number.isFinite(cny)) return '—';
  if (cny === 0) return '¥0.00';
  if (cny < 0.01) return `¥${cny.toFixed(4)}`;
  return `¥${cny.toFixed(3)}`;
}

export function friendlyToolName(name: string): string {
  if (Object.hasOwn(TOOL_LABELS, name)) return TOOL_LABELS[name]!;
  if (name.startsWith('mcp__')) {
    const parts = name.slice(5).split('__');
    if (parts.length >= 2) return `${parts[0]} · ${parts.slice(1).join('_')}`;
  }
  if (name.startsWith('browser_')) return `浏览器 · ${name.slice(8)}`;
  if (name.startsWith('desktop_')) return `桌面 · ${name.slice(8)}`;
  return name;
}

export interface SemanticToolDisplay {
  readonly verb: string;
  readonly target: string;
  readonly filePath: string | null;
  readonly command: string | null;
  readonly contentPreview: string | null;
  readonly previewKind: 'code' | 'terminal' | 'patch' | 'none';
}

function asRecord(input: unknown): Record<string, unknown> | null {
  if (typeof input === 'string') {
    try {
      const parsed: unknown = JSON.parse(input);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
    return null;
  }
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    return input as Record<string, unknown>;
  }
  return null;
}

function firstString(rec: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const val = rec[key];
    if (typeof val === 'string' && val.trim() !== '') return val;
  }
  return null;
}

export function describeToolCall(name: string, input: unknown): SemanticToolDisplay {
  const verb = friendlyToolName(name);
  const rec = asRecord(input);
  if (!rec) {
    const raw = typeof input === 'string' ? input.trim() : '';
    return {
      verb,
      target: raw.slice(0, 90) + (raw.length > 90 ? '…' : ''),
      filePath: null,
      command: null,
      contentPreview: null,
      previewKind: 'none',
    };
  }

  const filePath = firstString(rec, ['path', 'filePath', 'relPath']);
  const command = firstString(rec, ['command', 'cmd']);

  if (name === 'write_file') {
    const content = typeof rec.content === 'string' ? rec.content : null;
    return {
      verb,
      target: filePath ?? '',
      filePath,
      command: null,
      contentPreview: content,
      previewKind: content !== null ? 'code' : 'none',
    };
  }

  if (name === 'edit' || name === 'edit_file') {
    const oldStr = typeof rec.oldText === 'string' ? rec.oldText : typeof rec.old_text === 'string' ? rec.old_text : typeof rec.target === 'string' ? rec.target : null;
    const newStr = typeof rec.newText === 'string' ? rec.newText : typeof rec.new_text === 'string' ? rec.new_text : typeof rec.replacement === 'string' ? rec.replacement : null;
    const preview = oldStr !== null || newStr !== null
      ? [
          ...(oldStr ? oldStr.split('\n').map(l => `- ${l}`) : []),
          ...(newStr ? newStr.split('\n').map(l => `+ ${l}`) : []),
        ].join('\n')
      : null;
    return {
      verb,
      target: filePath ?? '',
      filePath,
      command: null,
      contentPreview: preview,
      previewKind: preview ? 'patch' : 'none',
    };
  }

  if (name === 'apply_patch') {
    const patch = firstString(rec, ['patch', 'diff', 'input']);
    return {
      verb,
      target: filePath ?? '工作区文件',
      filePath,
      command: null,
      contentPreview: patch,
      previewKind: patch ? 'patch' : 'none',
    };
  }

  if (name === 'run_shell' || name === 'shell' || name === 'task_start') {
    const cmd = command ?? '';
    return {
      verb,
      target: cmd.length > 90 ? cmd.slice(0, 90) + '…' : cmd,
      filePath: null,
      command: cmd || null,
      contentPreview: cmd || null,
      previewKind: cmd ? 'terminal' : 'none',
    };
  }

  if (name === 'run_code') {
    const code = typeof rec.code === 'string' ? rec.code : null;
    const firstLine = code ? (code.split('\n').find(l => l.trim() !== '') ?? '') : '';
    return {
      verb,
      target: firstLine.slice(0, 72) + (code && code.includes('\n') ? ' …' : ''),
      filePath: null,
      command: null,
      contentPreview: code,
      previewKind: code ? 'code' : 'none',
    };
  }

  const target = firstString(rec, ['path', 'filePath', 'relPath', 'command', 'cmd', 'url', 'query', 'pattern', 'name', 'title', 'objective']) ?? '';
  return {
    verb,
    target: target.length > 90 ? target.slice(0, 90) + '…' : target,
    filePath: ['read_file', 'read_image', 'doc_inspect', 'doc_read'].includes(name) ? filePath : null,
    command,
    contentPreview: null,
    previewKind: 'none',
  };
}

export function summarizeToolInput(name: string, input: unknown): string {
  return describeToolCall(name, input).target;
}

export function prettyJson(value: unknown): string {
  if (typeof value === 'string') {
    try {
      return JSON.stringify(JSON.parse(value), null, 2);
    } catch {
      return value;
    }
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const idx = result.indexOf(',');
      resolve(idx >= 0 ? result.slice(idx + 1) : result);
    };
    reader.onerror = () => reject(new Error('读取文件失败'));
    reader.readAsDataURL(file);
  });
}
