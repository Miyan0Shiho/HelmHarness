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

function extractPatchPaths(patch: string): string[] {
  const paths = new Set<string>();
  for (const line of patch.split('\n')) {
    if (line.startsWith('--- a/')) paths.add(line.slice(6).trim());
    else if (line.startsWith('+++ b/')) paths.add(line.slice(6).trim());
  }
  return [...paths].filter(p => p !== '' && p !== '/dev/null');
}

function targetPathsForTool(toolName: string, input: JsonValue): string[] | null {
  if (!isRecord(input)) return null;
  if (toolName === 'write_file' || toolName === 'edit') {
    return typeof input['path'] === 'string' ? [input['path']] : null;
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

function nonRecoverableSummary(toolName: string, input: JsonValue): string | null {
  if (toolName === 'shell' || toolName === 'task_start') {
    const cmd = isRecord(input) && typeof input['command'] === 'string' ? input['command'].slice(0, 120) : '';
    return `Shell/进程命令（${cmd}）可能产生外部副作用，不在文件恢复范围内。`;
  }
  if (toolName.startsWith('browser_') || toolName.startsWith('desktop_') || toolName.startsWith('mcp__') || toolName.startsWith('web_')) {
    return `外部操作工具（${toolName}）的网页、桌面或远程副作用无法通过文件恢复撤销。`;
  }
  return null;
}

/**
 * Wraps a session's ToolRegistry so every trackable workspace file mutation
 * captures pre/post snapshots automatically, while irreversible side-effect
 * tools are recorded explicitly on the stage checkpoint.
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

      const result = await inner.execute(prepared, context);

      if (!result.isError) {
        if (snapshots.length > 0) {
          manager.recordAfter({
            sessionId: options.sessionId,
            runId: context.runId,
            toolCallId: context.toolCallId,
            toolName: prepared.call.name,
            snapshots,
          });
        } else {
          const summary = nonRecoverableSummary(prepared.call.name, prepared.input);
          if (summary !== null) {
            manager.recordNonRecoverable({
              sessionId: options.sessionId,
              runId: context.runId,
              toolCallId: context.toolCallId,
              toolName: prepared.call.name,
              summary,
            });
          }
        }
      }

      return result;
    },
  };
}
