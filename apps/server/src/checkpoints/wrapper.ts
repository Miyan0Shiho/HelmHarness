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
import { preparedMutation } from '../tools/workspace-mutation.ts';
import { patchTargets } from '../tools/patch-apply.ts';
import { CheckpointError, type NonRecoverableOpEntry } from './types.ts';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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
    return typeof input['patch'] === 'string' ? patchTargets(input['patch']).map(target => target.rel) : null;
  }
  if (toolName === 'doc_generate' || toolName === 'doc_edit') {
    return typeof input['outputPath'] === 'string' ? [input['outputPath']] : null;
  }
  if (toolName === 'latex_compile') {
    if (typeof input['outputPdfPath'] === 'string') return [input['outputPdfPath']];
    if (typeof input['texPath'] === 'string') return [input['texPath'].replace(/\.(?:tex|latex)$/i, '.pdf')];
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
  const used = new WeakSet<PreparedToolCall>();
  return {
    list() {
      return inner.list();
    },
    prepare(call: ToolCall, input: JsonValue): Promise<PreparedToolCall> {
      return inner.prepare(call, input);
    },
    async execute(prepared: PreparedToolCall, context: ToolExecutionContext): Promise<ToolResult> {
      const mutation = preparedMutation(prepared);
      if (mutation) {
        // A reused preparation must never publish stale file receipts twice.
        if (used.has(prepared)) throw new Error('File operation already attempted. Prepare a new operation.');
        used.add(prepared);
      }
      const targetPaths = mutation
        ? mutation.targets.map(target => target.canonical)
        : targetPathsForTool(prepared.call.name, prepared.input);
      let snapshots;
      try {
        snapshots = targetPaths?.length
          ? manager.captureBefore({ cwd: options.cwd, sessionId: options.sessionId, paths: targetPaths,
            ...(mutation ? { targets: mutation.targets } : {}) })
          : [];
      } catch (error) {
        if (mutation && error instanceof CheckpointError && error.code === 'CHECKPOINT_CONFLICT') {
          return { isError: true, content: error.message };
        }
        throw error;
      }
      const useShadow = snapshots.length === 0 && shouldUseShadowGit(prepared.call.name);
      const beforeTree = useShadow
        ? manager.captureShadowBefore(options.sessionId, options.cwd)
        : null;

      const tool = prepared.call.name;
      const scope = { sessionId: options.sessionId, runId: context.runId, toolCallId: context.toolCallId, toolName: tool };
      if (targetPaths !== null || useShadow) {
        manager.captureEvidence(context, tool, snapshots.length || beforeTree ? 'before' : 'uncaptured', snapshots, beforeTree);
      }
      let reservation: NonRecoverableOpEntry | undefined;
      if (snapshots.length || useShadow) {
        try {
          reservation = manager.reserveCapture(scope);
        } catch {
          manager.captureEvidence(context, tool, 'checkpoint_error', snapshots, beforeTree);
          throw new CheckpointError('CHECKPOINT_RESERVATION_FAILED',
            '无法保存文件检查点预留记录。工具未执行，请检查存储空间和数据库写入权限。', 500);
        }
      }
      const checkpoint = (external: string | null) => {
        try {
          let publishedPath: string | undefined;
          if (reservation && useShadow) {
            manager.recordShadowAfter({ ...scope, cwd: options.cwd, beforeTree, reservation, external });
          } else if (reservation) {
            publishedPath = manager.recordAfter({ ...scope, cwd: options.cwd, snapshots, reservation,
              ...(mutation ? { published: mutation.published } : {}) });
          } else if (external !== null) {
            manager.recordNonRecoverable({ ...scope, summary: external });
          }
          return publishedPath;
        } catch {
          manager.captureEvidence(context, tool, 'checkpoint_error', snapshots, beforeTree);
          const summary = '文件检查点记录失败。工具已经执行，部分或全部文件可能已修改。请先核对工作区，不要直接重试。';
          // A failed file transaction leaves its pre-execution warning intact,
          // including when the database can no longer accept another write.
          if (!reservation) {
            try { manager.recordNonRecoverable({ ...scope, summary, captureFailed: true }); }
            catch { throw new CheckpointError('CHECKPOINT_CAPTURE_FAILED', summary + '警示也未能保存。', 500); }
          }
          throw new CheckpointError('CHECKPOINT_CAPTURE_FAILED', summary, 500);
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
      const workspaceRelPath = checkpoint(result.isError ? null : nonRecoverableSummary(tool, prepared.input));
      if (workspaceRelPath === undefined || result.isError !== false) return result;
      // A later edit in the same stage replaces the checkpoint's call ID.
      // Preserve the original text and carry the confirmed spelling with this receipt.
      const metadata = result.structuredContent;
      if ((tool === 'write_file' || tool === 'edit') && metadata === undefined
          && isRecord(prepared.input) && prepared.input['path'] !== workspaceRelPath) {
        return { ...result, structuredContent: { workspaceRelPath } };
      }
      // The artifact names the registered download. Keep its metadata and
      // worker result intact, even when the checkpoint has a different key.
      if ((tool === 'doc_generate' || tool === 'doc_edit' || tool === 'latex_compile')
          && isRecord(metadata) && isRecord(metadata['artifact'])
          && metadata['artifact']['workspaceRelPath'] !== workspaceRelPath) {
        return { ...result, structuredContent: { ...metadata, workspaceRelPath } };
      }
      return result;
    },
  };
}
