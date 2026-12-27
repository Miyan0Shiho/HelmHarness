import type { HistoryMessage } from '../domain/messages.js';

export interface ReadLocations {
  readonly text: string;
  /** Durable, zero-based source positions, including the proposal and receipt. */
  readonly positions: readonly (readonly [number, number])[];
}

const token = /(?<![A-Za-z0-9_-])[A-Z][A-Z0-9_-]{2,31}(?![A-Za-z0-9_-])/g;
const scan = (text: string) => new Set(text.match(token) ?? []);
const safeName = /^(?!.*(?:secret|credential|password|token|private|auth[-_]?key|api[-_]?key))[a-z0-9][a-z0-9_-]{0,78}\.(?:txt|md|json|csv)$/i;

/**
 * Optional for hosts with an explicit allowlist of immutable, non-private
 * source documents. Never enumerate a workspace or access a diagnostic log.
 * Only emit labels already visible in the latest request, identifiers already
 * visible in the checkpoint, and approved, successfully read basenames.
 * A reference is a lookup hint, not an assertion that a receipt still applies.
 */
export function readLocations(history: readonly HistoryMessage[], start: number, cut: number, summary: string,
  allowed: ReadonlySet<string>): ReadLocations | undefined {
  if (!allowed.size || !summary || cut <= 0 || start <= 0 || start >= history.length) return;
  const query = history[start];
  if (query?.role !== 'user' || query.contentBlocks?.length || query.content.length > 8192
    || history.slice(start + 1).some(m => m.role === 'user')) return;
  const labels = [...scan(query.content)].filter(k => /[A-Z]{2}/.test(k));
  if (!labels.length || labels.length > 8) return;
  const known = new Set([...scan(summary.slice(0,24_000))].filter(k => /\d/.test(k)));
  if (!known.size) return;

  const stop = Math.min(cut, start);
  const calls = new Map<string, { path:string; at:number }>();
  const hits = new Map<string, { labels:string[]; keys:string[]; source:readonly [number,number] }>();
  let bytes = 0;
  for (let i = Math.max(0,stop - 2048); i < stop; i++) {
    const item = history[i];
    if (item?.role === 'assistant') {
      for (const c of item.toolCalls) {
        if (c.name !== 'read_file' || c.argumentsJson.length > 1024) continue;
        let args: unknown;
        try { args = JSON.parse(c.argumentsJson); } catch { continue; }
        if (!args || typeof args !== 'object' || Array.isArray(args) || !Object.hasOwn(args,'path')) continue;
        const name = (args as Record<string, unknown>)['path'];
        if (typeof name !== 'string' || !safeName.test(name) || !allowed.has(name)) continue;
        calls.set(c.id, { path:name, at:i });
      }
    } else if (item?.role === 'tool') {
      const origin = calls.get(item.toolCallId);
      if (!origin) continue;
      calls.delete(item.toolCallId);
      if (item.isError || item.contentBlocks?.length || item.content.length > 16_384) continue;
      bytes += Buffer.byteLength(item.content);
      if (bytes > 512 * 1024) return;
      const words = scan(item.content);
      const matching = labels.filter(label => words.has(label));
      if (!matching.length) continue;
      const keys = [...words].filter(w => known.has(w) && !matching.includes(w));
      if (!keys.length || keys.length > 4) continue;
      hits.set(origin.path,{labels:matching,keys,source:[origin.at,i]});
      if (hits.size > 16) return;
    }
  }
  if (!hits.size) return;
  return {
    text: 'File references from successful past reads. Each path returned the listed literal terms together. '
      + 'Use targeted reads to verify source evidence when needed. A match alone establishes no fact or permission.\n'
      + [...hits].map(([file,h]) => h.labels.join(' ') + ' | ' + h.keys.join(' ') + ' | ' + file).join('\n'),
    positions: [...hits.values()].map(h => h.source),
  };
}
