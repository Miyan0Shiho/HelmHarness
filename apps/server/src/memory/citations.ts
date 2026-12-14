import type { MemoryStore } from './store.ts';
import type { MemoryCitation, MemoryCitationEntry, MemoryScope } from './types.ts';

const CITATION_BLOCK_RE = /<helm-mem-citation>([\s\S]*?)<\/helm-mem-citation>/g;

/**
 * Parse `<helm-mem-citation>` blocks emitted by the assistant (adapted from
 * codex-rs/memories/read/src/citations.rs). Only blocks outside fenced code
 * blocks are considered.
 */
export function parseMemoryCitations(text: string): MemoryCitation | null {
  const cleaned = stripFencedCodeBlocks(text);
  const blocks: string[] = [];
  for (const match of cleaned.matchAll(CITATION_BLOCK_RE)) {
    if (match[1] !== undefined) blocks.push(match[1]);
  }
  if (blocks.length === 0) return null;

  const entries: MemoryCitationEntry[] = [];
  const rolloutIds: string[] = [];
  const seenRolloutIds = new Set<string>();

  for (const block of blocks) {
    const entriesBlock = extractTag(block, 'citation_entries');
    if (entriesBlock !== null) {
      for (const line of entriesBlock.split('\n')) {
        const parsed = parseCitationEntry(line);
        if (parsed !== null) entries.push(parsed);
      }
    }
    const idsBlock = extractTag(block, 'rollout_ids') ?? extractTag(block, 'thread_ids');
    if (idsBlock !== null) {
      for (const line of idsBlock.split('\n')) {
        const id = line.trim();
        if (id !== '' && !seenRolloutIds.has(id)) {
          seenRolloutIds.add(id);
          rolloutIds.push(id);
        }
      }
    }
  }

  if (entries.length === 0 && rolloutIds.length === 0) return null;
  return { entries, rolloutIds };
}

/**
 * Record usage and observable citation audit entries for every cited source
 * that genuinely belongs to the caller's `(userId, agentId, projectScope)`.
 * Unknown or out-of-scope IDs are ignored so a model cannot fabricate or probe
 * usage across projects/identities.
 */
export function applyMemoryCitations(input: {
  readonly store: MemoryStore;
  readonly sessionId: string;
  readonly runId: string | null;
  readonly scope: MemoryScope;
  readonly assistantText: string;
}): MemoryCitation | null {
  const citation = parseMemoryCitations(input.assistantText);
  if (citation === null) return null;

  const creditedSessions = new Set<string>();
  for (const entry of citation.entries) {
    const output = input.store.outputByFileName(entry.fileName, input.scope);
    if (output === null) continue;
    creditedSessions.add(output.sessionId);
    input.store.recordAudit({
      sessionId: input.sessionId,
      runId: input.runId,
      scope: input.scope,
      kind: 'cited',
      targetId: output.sessionId,
      detail: {
        fileName: output.fileName,
        path: entry.path,
        note: entry.note,
        ...(entry.lineStart === null ? {} : { lineStart: entry.lineStart, lineEnd: entry.lineEnd }),
      },
    });
  }

  for (const rolloutId of citation.rolloutIds) {
    const output = input.store.outputBySessionId(rolloutId, input.scope);
    if (output === null) continue;
    if (!creditedSessions.has(output.sessionId)) {
      creditedSessions.add(output.sessionId);
      input.store.recordAudit({
        sessionId: input.sessionId,
        runId: input.runId,
        scope: input.scope,
        kind: 'cited',
        targetId: output.sessionId,
        detail: { fileName: output.fileName, note: 'cited by rollout_id' },
      });
    }
  }

  for (const citedSessionId of creditedSessions) {
    input.store.recordUsage(citedSessionId, input.scope);
  }
  return citation;
}

function parseCitationEntry(raw: string): MemoryCitationEntry | null {
  const line = raw.trim();
  if (line === '') return null;
  const splitIdx = line.lastIndexOf('|note=[');
  if (splitIdx === -1 || !line.endsWith(']')) return null;
  const location = line.slice(0, splitIdx).trim();
  const note = line.slice(splitIdx + '|note=['.length, -1).trim();
  if (location === '') return null;

  let path = location;
  let lineStart: number | null = null;
  let lineEnd: number | null = null;
  const rangeMatch = /:(\d+)-(\d+)$/.exec(location);
  if (rangeMatch !== null) {
    path = location.slice(0, rangeMatch.index).trim();
    lineStart = Number(rangeMatch[1]);
    lineEnd = Number(rangeMatch[2]);
  }
  if (path === '') return null;
  const fileName = path.replace(/^rollout_summaries\//, '');
  return { path, fileName, lineStart, lineEnd, note };
}

function extractTag(text: string, tag: string): string | null {
  const open = '<' + tag + '>';
  const close = '</' + tag + '>';
  const start = text.indexOf(open);
  if (start === -1) return null;
  const end = text.indexOf(close, start + open.length);
  if (end === -1) return null;
  return text.slice(start + open.length, end);
}

function stripFencedCodeBlocks(text: string): string {
  return text.replace(/```[\s\S]*?```/g, '');
}
