/**
 * Single source of truth for canonical built-in tool names, classifications,
 * concurrency safety, and UI display metadata across Runtime, Server, and Web.
 */

export const TOOL_NAMES = {
  // Filesystem read / search
  READ_FILE: 'read_file',
  LIST: 'list',
  GLOB: 'glob',
  GREP: 'grep',
  READ_IMAGE: 'read_image',
  // Filesystem mutate
  WRITE_FILE: 'write_file',
  EDIT: 'edit',
  APPLY_PATCH: 'apply_patch',
  DELETE_FILE: 'delete_file',
  MOVE_FILE: 'move_file',
  // Shell & background tasks
  SHELL: 'shell',
  TASK_START: 'task_start',
  TASK_STATUS: 'task_status',
  TASK_READ: 'task_read',
  TASK_INPUT: 'task_input',
  TASK_WAIT: 'task_wait',
  TASK_STOP: 'task_stop',
  TASK_RESIZE: 'task_resize',
  // Code Mode
  RUN_CODE: 'run_code',
  // LSP
  LSP_DEFINITION: 'lsp_definition',
  LSP_REFERENCES: 'lsp_references',
  LSP_HOVER: 'lsp_hover',
  LSP_IMPLEMENTATION: 'lsp_implementation',
  LSP_DIAGNOSTICS: 'lsp_diagnostics',
  LSP_DOCUMENT_SYMBOLS: 'lsp_document_symbols',
  LSP_WORKSPACE_SYMBOLS: 'lsp_workspace_symbols',
  // Web (DeepSeek official Search / Fetch)
  WEB_SEARCH: 'web_search',
  WEB_FETCH: 'web_fetch',
  // Documents & Files
  LIST_SESSION_FILES: 'list_session_files',
  DOC_INSPECT: 'doc_inspect',
  DOC_READ: 'doc_read',
  DOC_GENERATE: 'doc_generate',
  DOC_EDIT: 'doc_edit',
  LATEX_COMPILE: 'latex_compile',
  ARTIFACT_PUBLISH: 'artifact_publish',
  // Skills
  SKILL: 'skill',
  // Memory
  MEMORY_SEARCH: 'memory_search',
  MEMORY_READ: 'memory_read',
  MEMORY_NOTE: 'memory_note',
  // Goals
  CREATE_GOAL: 'create_goal',
  GET_GOAL: 'get_goal',
  UPDATE_GOAL: 'update_goal',
  // Interactive Questions
  ASK_USER: 'ask_user',
  // MCP resource/prompt helpers
  LIST_MCP_RESOURCES: 'list_mcp_resources',
  LIST_MCP_RESOURCE_TEMPLATES: 'list_mcp_resource_templates',
  READ_MCP_RESOURCE: 'read_mcp_resource',
  LIST_MCP_PROMPTS: 'list_mcp_prompts',
  GET_MCP_PROMPT: 'get_mcp_prompt',
} as const;

export type BuiltinToolName = (typeof TOOL_NAMES)[keyof typeof TOOL_NAMES];

export type ToolCategory =
  | 'read'
  | 'write'
  | 'execute'
  | 'code'
  | 'web'
  | 'browser'
  | 'desktop'
  | 'memory'
  | 'goal'
  | 'skill'
  | 'question'
  | 'mcp'
  | 'other';

export type ToolConcurrency = 'read_only_parallel' | 'exclusive';

export interface ToolDisplayMeta {
  readonly label: string;
  readonly verb: string;
  readonly category: ToolCategory;
  readonly readOnly: boolean;
  readonly concurrency: ToolConcurrency;
}

export const BUILTIN_TOOL_META: Readonly<Record<string, ToolDisplayMeta>> = {
  [TOOL_NAMES.READ_FILE]: { label: '读取文件', verb: '读取', category: 'read', readOnly: true, concurrency: 'read_only_parallel' },
  [TOOL_NAMES.LIST]: { label: '列出目录', verb: '浏览目录', category: 'read', readOnly: true, concurrency: 'read_only_parallel' },
  [TOOL_NAMES.GLOB]: { label: '查找文件', verb: '查找文件', category: 'read', readOnly: true, concurrency: 'read_only_parallel' },
  [TOOL_NAMES.GREP]: { label: '搜索代码', verb: '搜索', category: 'read', readOnly: true, concurrency: 'read_only_parallel' },
  [TOOL_NAMES.READ_IMAGE]: { label: '查看图片', verb: '查看图片', category: 'read', readOnly: true, concurrency: 'read_only_parallel' },
  [TOOL_NAMES.WRITE_FILE]: { label: '写入文件', verb: '写入', category: 'write', readOnly: false, concurrency: 'exclusive' },
  [TOOL_NAMES.EDIT]: { label: '编辑文件', verb: '编辑', category: 'write', readOnly: false, concurrency: 'exclusive' },
  [TOOL_NAMES.APPLY_PATCH]: { label: '应用补丁', verb: '应用补丁', category: 'write', readOnly: false, concurrency: 'exclusive' },
  [TOOL_NAMES.DELETE_FILE]: { label: '删除文件', verb: '删除', category: 'write', readOnly: false, concurrency: 'exclusive' },
  [TOOL_NAMES.MOVE_FILE]: { label: '移动文件', verb: '移动', category: 'write', readOnly: false, concurrency: 'exclusive' },
  [TOOL_NAMES.SHELL]: { label: '运行命令', verb: '运行', category: 'execute', readOnly: false, concurrency: 'exclusive' },
  [TOOL_NAMES.TASK_START]: { label: '启动后台进程', verb: '启动进程', category: 'execute', readOnly: false, concurrency: 'exclusive' },
  [TOOL_NAMES.TASK_STATUS]: { label: '查看进程状态', verb: '查看状态', category: 'read', readOnly: true, concurrency: 'read_only_parallel' },
  [TOOL_NAMES.TASK_READ]: { label: '读取进程输出', verb: '读取日志', category: 'read', readOnly: true, concurrency: 'read_only_parallel' },
  [TOOL_NAMES.TASK_INPUT]: { label: '向进程输入', verb: '发送输入', category: 'execute', readOnly: false, concurrency: 'exclusive' },
  [TOOL_NAMES.TASK_WAIT]: { label: '等待进程', verb: '等待进程', category: 'read', readOnly: true, concurrency: 'read_only_parallel' },
  [TOOL_NAMES.TASK_STOP]: { label: '停止后台进程', verb: '停止进程', category: 'execute', readOnly: false, concurrency: 'exclusive' },
  [TOOL_NAMES.TASK_RESIZE]: { label: '调整终端尺寸', verb: '调整终端', category: 'execute', readOnly: false, concurrency: 'exclusive' },
  [TOOL_NAMES.RUN_CODE]: { label: '脚本编排', verb: '执行脚本', category: 'code', readOnly: false, concurrency: 'exclusive' },
  [TOOL_NAMES.LSP_DEFINITION]: { label: '跳转定义', verb: '跳转定义', category: 'read', readOnly: true, concurrency: 'read_only_parallel' },
  [TOOL_NAMES.LSP_REFERENCES]: { label: '查找引用', verb: '查找引用', category: 'read', readOnly: true, concurrency: 'read_only_parallel' },
  [TOOL_NAMES.LSP_HOVER]: { label: '查看符号信息', verb: '查看符号', category: 'read', readOnly: true, concurrency: 'read_only_parallel' },
  [TOOL_NAMES.LSP_IMPLEMENTATION]: { label: '查找实现', verb: '查找实现', category: 'read', readOnly: true, concurrency: 'read_only_parallel' },
  [TOOL_NAMES.LSP_DIAGNOSTICS]: { label: '代码诊断', verb: '检查诊断', category: 'read', readOnly: true, concurrency: 'read_only_parallel' },
  [TOOL_NAMES.LSP_DOCUMENT_SYMBOLS]: { label: '文档符号', verb: '查看大纲', category: 'read', readOnly: true, concurrency: 'read_only_parallel' },
  [TOOL_NAMES.LSP_WORKSPACE_SYMBOLS]: { label: '工作区符号', verb: '搜索符号', category: 'read', readOnly: true, concurrency: 'read_only_parallel' },
  [TOOL_NAMES.WEB_SEARCH]: { label: '网络搜索', verb: '搜索', category: 'web', readOnly: true, concurrency: 'read_only_parallel' },
  [TOOL_NAMES.WEB_FETCH]: { label: '抓取网页', verb: '抓取', category: 'web', readOnly: true, concurrency: 'read_only_parallel' },
  [TOOL_NAMES.LIST_SESSION_FILES]: { label: '列出会话附件', verb: '查看附件', category: 'read', readOnly: true, concurrency: 'read_only_parallel' },
  [TOOL_NAMES.DOC_INSPECT]: { label: '检视文档', verb: '检视文档', category: 'read', readOnly: true, concurrency: 'read_only_parallel' },
  [TOOL_NAMES.DOC_READ]: { label: '读取文档', verb: '读取文档', category: 'read', readOnly: true, concurrency: 'read_only_parallel' },
  [TOOL_NAMES.DOC_GENERATE]: { label: '生成文档', verb: '生成文档', category: 'write', readOnly: false, concurrency: 'exclusive' },
  [TOOL_NAMES.DOC_EDIT]: { label: '修订文档', verb: '修订文档', category: 'write', readOnly: false, concurrency: 'exclusive' },
  [TOOL_NAMES.LATEX_COMPILE]: { label: '编译 LaTeX', verb: '编译 LaTeX', category: 'write', readOnly: false, concurrency: 'exclusive' },
  [TOOL_NAMES.ARTIFACT_PUBLISH]: { label: '发布成果', verb: '发布成果', category: 'write', readOnly: false, concurrency: 'exclusive' },
  [TOOL_NAMES.SKILL]: { label: '激活技能', verb: '激活技能', category: 'skill', readOnly: true, concurrency: 'exclusive' },
  [TOOL_NAMES.MEMORY_SEARCH]: { label: '检索记忆', verb: '检索记忆', category: 'memory', readOnly: true, concurrency: 'read_only_parallel' },
  [TOOL_NAMES.MEMORY_READ]: { label: '读取记忆', verb: '读取记忆', category: 'memory', readOnly: true, concurrency: 'read_only_parallel' },
  [TOOL_NAMES.MEMORY_NOTE]: { label: '记录笔记', verb: '记录笔记', category: 'memory', readOnly: false, concurrency: 'exclusive' },
  [TOOL_NAMES.CREATE_GOAL]: { label: '创建持续目标', verb: '创建目标', category: 'goal', readOnly: false, concurrency: 'exclusive' },
  [TOOL_NAMES.GET_GOAL]: { label: '读取目标状态', verb: '查看目标', category: 'goal', readOnly: true, concurrency: 'read_only_parallel' },
  [TOOL_NAMES.UPDATE_GOAL]: { label: '更新目标进度', verb: '更新目标', category: 'goal', readOnly: false, concurrency: 'exclusive' },
  [TOOL_NAMES.ASK_USER]: { label: '向你询问', verb: '向你询问', category: 'question', readOnly: true, concurrency: 'exclusive' },
  [TOOL_NAMES.LIST_MCP_RESOURCES]: { label: '列出 MCP 资源', verb: '列出资源', category: 'mcp', readOnly: true, concurrency: 'read_only_parallel' },
  [TOOL_NAMES.LIST_MCP_RESOURCE_TEMPLATES]: { label: '列出 MCP 资源模板', verb: '列出模板', category: 'mcp', readOnly: true, concurrency: 'read_only_parallel' },
  [TOOL_NAMES.READ_MCP_RESOURCE]: { label: '读取 MCP 资源', verb: '读取资源', category: 'mcp', readOnly: true, concurrency: 'read_only_parallel' },
  [TOOL_NAMES.LIST_MCP_PROMPTS]: { label: '列出 MCP 提示词', verb: '列出提示词', category: 'mcp', readOnly: true, concurrency: 'read_only_parallel' },
  [TOOL_NAMES.GET_MCP_PROMPT]: { label: '获取 MCP 提示词', verb: '获取提示词', category: 'mcp', readOnly: true, concurrency: 'read_only_parallel' },
};

export function classifyToolName(toolName: string): ToolDisplayMeta {
  const exact = BUILTIN_TOOL_META[toolName];
  if (exact) return exact;
  if (toolName.startsWith('browser_')) {
    const readOnly = toolName === 'browser_observe' || toolName === 'browser_tabs'
      || toolName === 'browser_locate' || toolName === 'browser_screenshot'
      || toolName === 'browser_console' || toolName === 'browser_frames';
    return { label: `浏览器 · ${toolName.slice(8)}`, verb: '浏览器操作', category: 'browser', readOnly, concurrency: 'exclusive' };
  }
  if (toolName.startsWith('desktop_')) {
    const readOnly = toolName === 'desktop_observe' || toolName === 'desktop_screenshot'
      || toolName === 'desktop_windows' || toolName === 'desktop_apps';
    return { label: `桌面 · ${toolName.slice(8)}`, verb: '桌面操作', category: 'desktop', readOnly, concurrency: 'exclusive' };
  }
  if (toolName.startsWith('mcp__')) {
    const parts = toolName.split('__');
    const short = parts.length >= 3 ? `${parts[1]}/${parts.slice(2).join('__')}` : toolName;
    return { label: `MCP · ${short}`, verb: short, category: 'mcp', readOnly: false, concurrency: 'exclusive' };
  }
  return { label: toolName, verb: toolName, category: 'other', readOnly: false, concurrency: 'exclusive' };
}
