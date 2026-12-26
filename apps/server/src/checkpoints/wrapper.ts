import { classifyToolName } from '@helmharness/contracts';
import type {
  JsonValue,
  PreparedToolCall,
  ToolCall,
  ToolExecutionContext,
  ToolRegistry,
  ToolResult,
} from '@helmharness/runtime';
import type { CheckpointManager } from './manager.ts';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Parse standard unified diff headers (stripping optional `\t<timestamp>` and ignoring hunk body lines). */
function extractPatchPaths(patch: string): string[] {
  const paths = new Set<string>();
  let inHunk = false;
  for (const rawLine of patch.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if (line.startsWith('diff --git ')) {
      inHunk = false;
      continue;
    }
    if (line.startsWith('@@ ')) {
      inHunk = true;
      continue;
    }
    if (!inHunk) {
      if (line.startsWith('--- a/')) {
        const cleaned = line.slice(6).split('\t', 1)[0]?.trim() ?? '';
        if (cleaned) paths.add(cleaned);
      } else if (line.startsWith('+++ b/')) {
        const cleaned = line.slice(6).split('\t', 1)[0]?.trim() ?? '';
        if (cleaned) paths.add(cleaned);
      }
    }
  }
  return [...paths].filter(p => p !== '' && p !== '/dev/null');
}

function targetPathsForTool(toolName: string, input: JsonValue): string[] | null {
  if (!isRecord(input)) return null;
  if (toolName === 'write_file' || toolName === 'edit' || toolName === 'delete_file') {
    return typeof input['path'] === 'string' ? [input['path']] : null;
  }
  if (toolName === 'move_file') {
    const out: string[] = [];
    if (typeof input['from'] === 'string') out.push(input['from']);
    if (typeof input['to'] === 'string') out.push(input['to']);
    return out.length > 0 ? out : null;
  }
  if (toolName === 'apply_patch') {
    return typeof input['patch'] === 'string' ? extractPatchPaths(input['patch']) : null;
  }
  if (toolName === 'doc_generate' || toolName === 'doc_edit') {
    return typeof input['outputPath'] === 'string' ? [input['outputPath']] : null;
  }
  if (toolName === 'latex_compile') {
    if (typeof input['outputPdfPath'] === 'string') return [input['outputPdfPath']];
    if (typeof input['texPath'] === 'string') return [input['texPath'].replace(/\.tex$/i, '.pdf')];
  }
  return null;
}

function shouldUseShadowGit(toolName: string): boolean {
  return toolName === 'shell'
    || toolName === 'task_start'
    || toolName === 'task_input'
    || toolName.startsWith('mcp__');
}

function nonRecoverableSummary(toolName: string, input: JsonValue): string | null {
  const meta = classifyToolName(toolName);
  // Pure read-only tools (web_search, web_fetch, browser_screenshot, desktop_screenshot, etc.)
  // never cause irreversible side effects and should not spam non-recoverable warnings.
  if (meta.readOnly) return null;
  if (toolName === 'shell' || toolName === 'task_start' || toolName === 'task_input') {
    const cmd = isRecord(input) && typeof input['command'] === 'string' ? input['command'].slice(0, 120) : toolName;
    return `Shell/进程命令（${cmd}）的外部或进程副作用不在文件恢复范围内。`;
  }
  if (toolName.startsWith('browser_') || toolName.startsWith('desktop_') || toolName.startsWith('mcp__')) {
    return `外部操作工具（${toolName}）的网页、桌面或远程副作用无法通过文件恢复撤销。`;
  }
  return null;
}

/**
 * Wraps a session's ToolRegistry so EVERY workspace file mutation (both direct file tools
 * and arbitrary shell/Python/MCP workspace edits via ShadowGitStore) is checkpointed automatically.
 */
export function wrapToolsWithCheckpoints(
  inner: ToolRegistry,
  manager: CheckpointManager,
  options: { readonly sessionId: string; readonly cwd: string },
): ToolRegistry {
  return {
    list() {
      return inner.list();
    },
    prepare(call: ToolCall, input: JsonValue): Promise<PreparedToolCall> {
      return inner.prepare(call, input);
    },
    async execute(prepared: PreparedToolCall, context: ToolExecutionContext): Promise<ToolResult> {
      const targetPaths = targetPathsForTool(prepared.call.name, prepared.input);
      const snapshots = targetPaths !== null && targetPaths.length > 0
        ? manager.captureBefore({ cwd: options.cwd, paths: targetPaths })
        : [];
      const useShadow = snapshots.length === 0 && shouldUseShadowGit(prepared.call.name);
      const beforeTree = useShadow
        ? manager.captureShadowBefore(options.sessionId, options.cwd)
        : null;

      const tool = prepared.call.name;
      const scope = { sessionId: options.sessionId, runId: context.runId, toolCallId: context.toolCallId, toolName: tool };
      if (targetPaths !== null || useShadow) {
        manager.captureEvidence(context, tool, snapshots.length || beforeTree ? 'before' : 'uncaptured', snapshots, beforeTree);
      }
      let incompleteShadow = useShadow && beforeTree === null;
      const checkpoint = (external: string | null) => {
        try {
          if (snapshots.length) manager.recordAfter({ ...scope, cwd: options.cwd, snapshots });
          else if (beforeTree !== null) {
            incompleteShadow = !manager.recordShadowAfter({ ...scope, cwd: options.cwd, beforeTree });
          }
          if (external !== null || incompleteShadow) {
            const warning = incompleteShadow ? '工作区影子快照不完整。恢复前请单独核对未记录的改动。' : '';
            manager.recordNonRecoverable({ ...scope, summary: (external ?? '') + warning });
          }
        } catch (error) {
          manager.captureEvidence(context, tool, 'checkpoint_error', snapshots, beforeTree);
          throw error;
        }
      };
      let result: ToolResult;
      try {
        result = await inner.execute(prepared, context);
      } catch (error) {
        // A registry may write part of a file and then throw. Preserve both the
        // observed change and the original failure without invoking it again.
        try { checkpoint(null); } catch { /* the original failure has precedence */ }
        throw error;
      }
      checkpoint(result.isError ? null : nonRecoverableSummary(tool, prepared.input));

      return result;
    },
  };
}
