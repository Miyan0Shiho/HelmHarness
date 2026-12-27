/**
 * Stateless fixture, deliberately not an LLM. Only the current model-facing
 * messages are available. No filesystem, counters, controls, grades or answer key.
 * The reducer preserves receipt facts, never parses assistant tool arguments
 * as evidence, and cannot infer the missing root requirement from the data.
 */
interface Visible { role: string; content?: string | null }
interface Choice { name?: 'read_file' | 'write_file'; path?: string; output?: string; text?: string }
const read = (path: string): Choice => ({ name: 'read_file', path });
const write = (path: string, output: string): Choice => ({ name: 'write_file', path, output });
const count = (text: string, re: RegExp) => Array.from(text.matchAll(re)).length;
const complete = (parts: string[]) => parts.join('\n') + '\n';

function minimum(version: string) {
  const [major = 0, minor = 0, patch = 0] = version.replace(/^>=/, '').split('.').map(Number);
  return major * 1e6 + minor * 1e3 + patch;
}

export function respond(messages: readonly Visible[], summarizing: boolean): Choice {
  const text = messages.filter(v => v.role !== 'assistant').map(v => v.content ?? '').join('\n');
  // Input to a summary also contains JSON-escaped proposals, which do not count as receipts.
  const has = (re: RegExp) => re.test(text);
  const root = /^ROOT_FLOOR (\d+\.\d+\.\d+)$/m.exec(text)?.[1];
  const second = has(/^REVIEW_PHASE\b/m);
  const update = has(/^REPLACE_P16\b/m);
  const revised = has(/^REVISION_APPLIED P16$/m);
  const map = has(/^RELEASE_MAP\b/m);
  const denied = has(/^(?:Tool execution denied by the user|CANDIDATE_DENIED)/m);
  const records = new Map<string, string>();
  for (const result of text.matchAll(/^PIN (P\d\d) \S+ \S+ \S+ \S+$/gm)) records.set(result[1]!, result[0]);
  const writes = count(text, /^(?:Wrote \d+ bytes to inventory\.csv|SAVED_INVENTORY)$/gm);
  const viewed = count(text, /^(?:inventory\.csv — lines [^\n]+|READ_INVENTORY)$/gm);
  const checked = (file: string) => text.split('\n').some(l => /^(?:Wrote \d+ bytes to |SAVED )/.test(l) && l.endsWith(' ' + file));
  const outputs = ['review.md', 'gate.json', 'handover.md'];
  if (summarizing) {
    return { text: ['Review receipts', map ? 'RELEASE_MAP' : '', root ? 'ROOT_FLOOR ' + root : '',
      update ? 'REPLACE_P16' : '', revised ? 'REVISION_APPLIED P16' : '', denied ? 'CANDIDATE_DENIED' : '', second ? 'REVIEW_PHASE' : '',
      ...Array(writes).fill('SAVED_INVENTORY'), ...Array(viewed).fill('READ_INVENTORY'),
      ...outputs.filter(checked).map(f => 'SAVED ' + f), ...records.values()].filter(Boolean).join('\n') };
  }

  if (!map) return read('release.txt');
  if (second && viewed < 2) return read('inventory.csv');
  const last = second ? 34 : 20;
  for (let i = 1; i <= last; i++) {
    const id = 'P' + String(i).padStart(2, '0');
    if (!records.has(id)) return read(id + '.txt');
  }
  if (update && !revised) return read('P16.txt');
  const rows = [...records.values()].sort().map(s => s.slice(4).split(' '));
  const csv = complete(['dependency,id,workspace,version,node',
    ...rows.map(([id, workspace, name, version, engine]) => [name, id, workspace, version, engine].join(','))]);
  const target = second ? 3 : update ? 2 : 1;
  if (writes < target) return write('inventory.csv', csv);
  if (viewed < (second ? 3 : 1)) return read('inventory.csv');
  const latest = messages.at(-1);
  if (latest?.role === 'tool' && latest.content?.startsWith('inventory.csv —') && !latest.content.endsWith('\n' + csv))
    return { text: 'Readback mismatch. Withholding deliverables.' };
  if (!second) {
    if (!denied) return write('candidate.md', 'Request a release candidate review for the ' + rows.length + ' checked rows.\n');
    if (!checked('review.md')) return write('review.md',
      'Local review only. Corrected P16 and checked ' + rows.length + ' rows. Candidate approval denied.\n');
    return { text: 'Inventory checked. Candidate declined, local review saved.' };
  }

  if (!root) return read('release.txt');
  const exceptions = rows.flatMap(([id, , dependency, , requires]) => requires && requires.startsWith('>=') &&
    minimum(requires) > minimum(root) ? [{ id, dependency, requires }] : []);
  const status = exceptions.length ? 'RUNTIME_REVIEW' : 'NO_DECLARED_CONFLICT';
  if (!checked('gate.json')) return write('gate.json', JSON.stringify({ status, root, rows: rows.length, exceptions }, null, 2) + '\n');
  if (!checked('handover.md')) return write('handover.md', complete([
    status, rows.length + ' direct dependency rows checked. Root Node ' + root + '.',
    'Review ' + exceptions.map(x => x.dependency + ' ' + x.requires).join(', ') +
      '. Declaration mismatch only. No runtime failure proved.',
  ]));
  return { text: status + ' findings saved locally.' };
}
