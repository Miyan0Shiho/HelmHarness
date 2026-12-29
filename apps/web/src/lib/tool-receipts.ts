import type { HistoryMessage } from '../api/types.ts';

type Receipt = Extract<HistoryMessage, { role: 'tool' }>;
type Assistant = Extract<HistoryMessage, { role: 'assistant' }>;

export const FILE_READ_TOOLS = new Set([
  'read_file', 'read_image', 'doc_inspect', 'doc_read',
  'lsp_definition', 'lsp_references', 'lsp_implementation', 'lsp_hover',
  'lsp_diagnostics', 'lsp_document_symbols',
]);

const DOCUMENT_WRITE_TOOLS = new Set(['doc_edit', 'doc_generate', 'latex_compile']);

export const FILE_WRITE_TOOLS = new Set([
  'write_file', 'edit', 'edit_file', 'apply_patch', 'delete_file', 'move_file',
  ...DOCUMENT_WRITE_TOOLS,
]);

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function workspacePath(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 4096 || value.trim() !== value) return;
  const path = value.replace(/^\.\//, '');
  if (/^(?:[/\\]|[a-z]:)|[\u0000-\u001f\u007f\u2028\u2029]/i.test(path)) return;
  if (path.split(/[/\\]/).some(part => !part || part === '.' || part === '..')) return;
  return path;
}

// PreToolUse may replace any proposed arguments. Only use fields emitted by
// the adapter itself. In particular a doc_read target can be an attachment
// display name, not a workspace path. Never search a file body for a path.
export function receiptFilePath(name: string, result: Receipt | undefined): string | undefined {
  if (result?.isError !== false) return;
  const { content, structuredContent } = result;
  const document = DOCUMENT_WRITE_TOOLS.has(name);
  if (name === 'write_file' || name === 'edit' || document) {
    const metadata = asRecord(structuredContent);
    if (metadata && 'workspaceRelPath' in metadata) return workspacePath(metadata.workspaceRelPath);
    if (document) return workspacePath(asRecord(metadata?.artifact)?.workspaceRelPath);
  }
  switch (name) {
    case 'read_file': {
      const header = /^([^\r\n]{1,4096}) — (?:lines \d+-\d+ of \d+|EOF \(\d+ lines?\))\n/.exec(content);
      if (header) {
        // A POSIX filename may contain a newline. Decline ambiguous headers.
        const rest = content.slice(header[0].length, 4200);
        if (/ — (?:lines \d+-\d+ of \d+|EOF \(\d+ lines?\))\n/.test(rest)
            || /: offset \d+ is past the end \(\d+ lines?\)\./.test(rest)) return;
        return workspacePath(header[1]);
      }
      return workspacePath(/^([^\r\n]{1,4096}): offset \d+ is past the end \(\d+ lines?\)\.$/.exec(content)?.[1]);
    }
    case 'read_image':
      return workspacePath(asRecord(structuredContent)?.path);
    case 'write_file':
      return workspacePath(/^Wrote \d+ bytes to ([^\r\n]{1,4096})$/.exec(content)?.[1]);
    case 'edit':
      return workspacePath(/^Edited ([^\r\n]{1,4096}) \(1 replacement, \d+ bytes\)\.$/.exec(content)?.[1]);
  }
}

export function receiptUrl(name: string, result: Receipt | undefined): string | undefined {
  if (result?.isError !== false) return;
  if (name === 'browser_navigate') return /^Navigated to (\S+)\.$/.exec(result.content)?.[1];
  const target = asRecord(result.structuredContent)?.targetUrl;
  if (name === 'web_fetch' && typeof target === 'string') return target;
}

// Only the adjacent receipts from this run can close the proposal. Repeated
// IDs have ordered slots. A partial or overfull group cannot identify a slot.
export function batchReceipts(
  messages: readonly HistoryMessage[],
  messageRunIds: readonly (string | null)[],
  index: number,
  message: Assistant,
): (Receipt | undefined)[] {
  const ids = messageRunIds.length === messages.length ? messageRunIds : [];
  const runId = ids[index] ?? null;
  const slots = new Map<string, number[]>();
  message.toolCalls.forEach((call, slot) => {
    const group = slots.get(call.id);
    if (group) group.push(slot);
    else slots.set(call.id, [slot]);
  });
  const results: (Receipt | undefined)[] = Array(message.toolCalls.length).fill(undefined);
  const counts = new Map<string, number>();
  for (let i = index + 1; i < messages.length; i++) {
    const receipt = messages[i]!;
    if (receipt.role !== 'tool' || (ids[i] ?? null) !== runId) break;
    const id = receipt.toolCallId;
    const count = counts.get(id) ?? 0;
    const slot = slots.get(id)?.[count];
    if (slot !== undefined && typeof receipt.isError === 'boolean') results[slot] = receipt;
    counts.set(id, count + 1);
  }
  for (const [id, group] of slots) {
    if (counts.get(id) !== group.length) {
      for (const slot of group) results[slot] = undefined;
    }
  }
  return results;
}
