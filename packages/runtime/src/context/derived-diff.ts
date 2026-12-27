/** Deterministic comparison for independent drafts. No provider, prompt or trace access. */
export type ArtifactFormat = 'csv' | 'json';
export type DifferenceLocation =
  | { readonly record: number; readonly column: number }
  | { readonly pointer: string };

export interface DraftComparison {
  readonly status: 'revoked' | 'incomplete' | 'insufficient' | 'invalid' | 'invalid_target' | 'incompatible' | 'same' | 'different';
  readonly differences: number;
  /** First 128 differences. JSON pointers may contain private field names. */
  readonly locations: readonly DifferenceLocation[];
}

export const failed = (status: Exclude<DraftComparison['status'], 'same' | 'different'>): DraftComparison =>
  ({ status, differences: 0, locations: [] });

function bad(): never { throw new TypeError('Invalid structured material'); }

// Strict rectangular CSV. A quoted newline belongs to the current logical record.
// Preserve spaces and leading zeroes. Do not order, coerce or execute any cells.
function csv(text: string): Map<string, string> {
  const out = new Map<string, string>();
  let row = 1, column = 1, width = 0, at = 0;
  for (;;) {
    if (row > 4096 || column > 1024 || out.size >= 65_536) bad();
    let value = '';
    if (text[at] === '"') {
      at++;
      for (;;) {
        const next = text.indexOf('"', at);
        if (next < 0) bad();
        value += text.slice(at, next);
        at = next + 1;
        if (text[at] !== '"') break;
        value += '"'; at++;
      }
    } else {
      const start = at;
      while (at < text.length && text[at] !== ',' && text[at] !== '\n') {
        if (text[at] === '"') bad();
        at++;
      }
      value = text.slice(start, at);
    }
    out.set(row + ',' + column, value);
    const separator = text[at++];
    if (separator === ',') { column++; continue; }
    if (separator !== undefined && separator !== '\n') bad();
    if (width && column !== width) bad();
    width = column;
    if (at >= text.length) return out;
    row++; column = 1;
  }
}

// Validate the grammar once, then walk tokens to retain numeric literals and
// reject duplicate keys (including escaped aliases). Object order is immaterial.
function json(text: string): Map<string, string> {
  JSON.parse(text);
  const tokens = text.match(/"(?:[^"\\]|\\.)*"|[{}[\],:]|[^\s{}[\],:"]+/gu);
  if (!tokens) bad();
  const out = new Map<string, string>();
  let at = 0, chars = 0;
  function visit(path: string, depth: number) {
    chars += path.length;
    if (depth > 48 || chars > 2_000_000 || out.size >= 65_536 || out.has(path)) bad();
    const t = tokens![at++]!;
    out.set(path, t[0] === '"' ? JSON.stringify(JSON.parse(t)) : t);
    if (t !== '{' && t !== '[') return;
    const close = t === '{' ? '}' : ']';
    let index = 0;
    while (tokens![at] !== close) {
      if (index && tokens![at++] !== ',') bad();
      let key = String(index++);
      if (t === '{') {
        key = JSON.parse(tokens![at++]!);
        if (tokens![at++] !== ':') bad();
      }
      visit(path + '/' + key.replaceAll('~', '~0').replaceAll('/', '~1'), depth + 1);
    }
    at++;
  }
  visit('', 0);
  if (at !== tokens.length) bad();
  return out;
}

function cells(text: string, format: ArtifactFormat) {
  if (typeof text !== 'string' || !text || text.length > 65_536 || !text.trim()
      || /\0|\r(?!\n)/.test(text) || Buffer.from(text).toString() !== text) return null;
  try {
    const input = text.replaceAll('\r\n', '\n');
    return format === 'csv' ? csv(input) : json(input);
  } catch { return null; }
}

export function compareDraft(target: string, draft: string, format: ArtifactFormat): DraftComparison {
  const a = cells(target, format);
  if (!a) return failed('invalid_target');
  const b = cells(draft, format);
  if (!b) return failed('invalid');
  let differences = 0;
  const locations: DifferenceLocation[] = [];
  for (const key of new Set([...a.keys(), ...b.keys()])) {
    if (a.get(key) === b.get(key)) continue;
    if (++differences > 128) continue;
    if (format === 'json') locations.push({ pointer: key });
    else {
      const [record, column] = key.split(',');
      locations.push({ record: Number(record), column: Number(column) });
    }
  }
  return { status: differences ? 'different' : 'same', differences, locations };
}
