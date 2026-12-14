export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

export function formatTokens(tokens: number | null | undefined): string {
  if (tokens === null || tokens === undefined || !Number.isFinite(tokens)) return '—';
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 10_000) return `${(tokens / 1000).toFixed(1)}k`;
  return tokens.toLocaleString('en-US');
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return `${m}m ${s}s`;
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
    second: '2-digit',
    hour12: false,
  });
}

export function pathBasename(path: string): string {
  const cleaned = path.replace(/[/\\]+$/, '');
  const parts = cleaned.split(/[/\\]/);
  return parts.at(-1) || path;
}

const TOOL_LABELS: Readonly<Record<string, string>> = {
  read_file: '读取文件',
  write_file: '写入文件',
  edit_file: '编辑文件',
  apply_patch: '应用补丁',
  list_dir: '列出目录',
  search_files: '搜索文件',
  grep_search: '文本检索',
  run_shell: '执行命令',
  shell: '执行命令',
  task_start: '启动后台任务',
  task_read: '读取任务输出',
  task_input: '发送任务输入',
  task_wait: '等待后台任务',
  task_stop: '停止后台任务',
  task_list: '列出后台任务',
  run_code: '运行代码编排',
  skill: '激活技能',
  read_image: '读取图片',
  web_search: '网络搜索',
  web_fetch: '抓取网页',
  lsp_definition: '跳转定义',
  lsp_references: '查找引用',
  lsp_implementation: '查找实现',
  lsp_hover: '类型悬停信息',
  create_goal: '创建持续目标',
  update_goal: '更新目标进度',
  complete_goal: '完成持续目标',
  memory_read: '读取长期记忆',
  memory_search: '检索长期记忆',
  memory_note: '记录长期记忆',
  doc_inspect: '检查文档结构',
  doc_read: '读取文档内容',
  doc_generate: '生成文档成果',
  doc_edit: '编辑文档修订',
  latex_compile: '编译 LaTeX',
  artifact_publish: '发布交付成果',
};

export function friendlyToolName(name: string): string {
  if (TOOL_LABELS[name]) return TOOL_LABELS[name];
  if (name.startsWith('mcp__')) {
    const parts = name.slice(5).split('__');
    if (parts.length >= 2) return `MCP · ${parts[0]}/${parts.slice(1).join('__')}`;
  }
  if (name.startsWith('browser_')) return `浏览器 · ${name.slice(8)}`;
  if (name.startsWith('desktop_')) return `桌面 · ${name.slice(8)}`;
  return name;
}

export function summarizeToolInput(name: string, input: unknown): string {
  if (typeof input === 'string') {
    try {
      const parsed: unknown = JSON.parse(input);
      return summarizeToolInput(name, parsed);
    } catch {
      return input.slice(0, 120);
    }
  }
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    const rec = input as Record<string, unknown>;
    for (const key of ['path', 'filePath', 'relPath', 'command', 'cmd', 'url', 'query', 'pattern', 'name', 'title', 'objective']) {
      const val = rec[key];
      if (typeof val === 'string' && val.trim() !== '') {
        return val.length > 90 ? val.slice(0, 90) + '…' : val;
      }
    }
    if (typeof rec.code === 'string') {
      const firstLine = rec.code.split('\n').find(l => l.trim() !== '') ?? '';
      return firstLine.slice(0, 80) + (rec.code.includes('\n') ? ' …' : '');
    }
  }
  return '';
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
