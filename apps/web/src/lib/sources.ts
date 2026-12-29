import type { HistoryMessage, SessionFileRecord, StageCheckpointView } from '../api/types.ts';
import {
  asRecord, batchReceipts, FILE_READ_TOOLS, FILE_WRITE_TOOLS, receiptFilePath, receiptUrl, workspacePath,
} from './tool-receipts.ts';

interface WebSource {
  readonly url: string;
  readonly host: string;
  readonly title: string;
  readonly kind: 'search' | 'fetch' | 'browser';
}

interface WorkspaceSource {
  readonly relPath: string;
  readonly actions: Set<'read' | 'write' | 'ref' | 'change'>;
}

export function sourceTag(item: WorkspaceSource) {
  if (item.actions.has('change')) return '有变更记录';
  if (item.actions.has('write')) return '写入请求成功';
  return item.actions.has('ref') ? '已引用' : '读取请求成功';
}

export function extractSources({
  messages, messageRunIds, sessionFiles, checkpoints,
}: {
  readonly messages: readonly HistoryMessage[];
  readonly messageRunIds: readonly (string | null)[];
  readonly sessionFiles: readonly SessionFileRecord[];
  readonly checkpoints: readonly StageCheckpointView[];
}) {
  const webMap = new Map<string, WebSource>();
  const wsMap = new Map<string, WorkspaceSource>();
  let unconfirmedTargets = 0;

  const addWeb = (url: unknown, title: unknown, kind: WebSource['kind']) => {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url) || /[\s\\]/.test(url)) return false;
    if (webMap.has(url)) return true;
    let parsed: URL;
    try { parsed = new URL(url); } catch { return false; }
    if (parsed.username || parsed.password || !parsed.hostname) return false;
    const host = parsed.hostname.replace(/^www\./, '');
    webMap.set(url, { url, kind, host, title: (typeof title === 'string' && title.trim()) || host });
    return true;
  };

  const addWs = (relPath: string, action: 'read' | 'write' | 'ref' | 'change') => {
    const existing = wsMap.get(relPath);
    if (existing) existing.actions.add(action);
    else wsMap.set(relPath, { relPath, actions: new Set([action]) });
  };

  const ids = messageRunIds.length === messages.length ? messageRunIds : [];
  const visibleRuns = new Set(ids);
  // A cancellation or failure can still leave a recorded change, including
  // nested writes and multi-file patches. Keep this distinct from success.
  const changes = new Set<string>();
  for (const stage of checkpoints) {
    if (!visibleRuns.has(stage.runId)) continue;
    for (const file of stage.files) {
      const path = workspacePath(file.relPath);
      if (!path) continue;
      addWs(path, 'change');
      if (file.toolCallId) changes.add(JSON.stringify([stage.runId, file.toolCallId, file.toolName]));
    }
  }

  messages.forEach((msg, index) => {
    if (msg.role !== 'assistant' || !msg.toolCalls.length) return;
    const receipts = batchReceipts(messages, ids, index, msg);
    msg.toolCalls.forEach((call, slot) => {
      const receipt = receipts[slot];
      if (receipt?.isError !== false) return;
      const write = FILE_WRITE_TOOLS.has(call.name);
      if (write || FILE_READ_TOOLS.has(call.name)) {
        if (write && changes.has(JSON.stringify([ids[index], call.id, call.name]))) return;
        const path = receiptFilePath(call.name, receipt);
        if (path) addWs(path, write ? 'write' : 'read');
        else unconfirmedTargets++;
        return;
      }

      // Search text includes request endpoints, snippets and arbitrary links
      // inside external pages. Only the provider's result metadata is a source.
      const metadata = asRecord(receipt.structuredContent);
      if (call.name === 'web_search') {
        const results = metadata?.results;
        if (!Array.isArray(results)) {
          unconfirmedTargets++;
          return;
        }
        let missing = false;
        for (const result of results) {
          const item = asRecord(result);
          if (!addWeb(item?.url, item?.title, 'search')) missing = true;
        }
        if (missing) unconfirmedTargets++;
      } else if (call.name === 'web_fetch' || call.name === 'browser_navigate') {
        const kind = call.name === 'web_fetch' ? 'fetch' : 'browser';
        if (!addWeb(receiptUrl(call.name, receipt), metadata?.title, kind)) unconfirmedTargets++;
      }
    });
  });

  const attachments: SessionFileRecord[] = [];
  for (const file of sessionFiles) {
    if (file.source !== 'workspace_ref') attachments.push(file);
    else {
      const path = workspacePath(file.workspaceRelPath);
      if (path) addWs(path, 'ref');
    }
  }
  return {
    webSources: [...webMap.values()],
    workspaceSources: [...wsMap.values()],
    attachments,
    unconfirmedTargets,
  };
}
