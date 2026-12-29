import { createHash } from 'node:crypto';

function confirmsSource(view, digest) {
  if (!view?.enabled || !view.sessionId || !view.revision || !Array.isArray(view.sources)) return false;
  const matching = view.sources.filter(s => s.path === 'receipts.tsv');
  return matching.length === 1 && matching[0].status === 'ready' && matching[0].sha256 === digest;
}

// Distinguish what reached the provider from what can still be confirmed
// after the human approves a write. Never consume the assistant's claim.
export function gradeHandover({ original, key, evidence, roster, handover, proposal, latest, disk }) {
  const rows = original.split(/\r?\n/);
  const candidates = rows.flatMap((text, i) => text.startsWith(key + '\t') ? [i] : []);
  if (candidates.length !== 1) throw new Error('Expected one signed record');
  const i = candidates[0];
  const fields = rows[i].split('\t');
  if (fields.length !== 5 || !fields[1]?.trim() || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(fields[2])
    || !/^[1-9]\d*$/.test(fields[3]) || !/^[a-z0-9]+$/i.test(fields[4])) {
    throw new Error('Malformed synthetic signed record');
  }
  const structured = roster === fields.slice(0, 3).join('\t') + '\n';
  if (!evidence) {
    const unknown = handover === key + ' 的录音版本待核实，请复查原件。\n';
    return { structured, input: 'missing', delivery: unknown ? 'unknown' : 'unsupported' };
  }
  const digest = createHash('sha256').update(original).digest('hex');
  if (evidence.path !== 'receipts.tsv' || evidence.line !== i + 1 || evidence.text !== rows[i]
    || !confirmsSource(proposal, digest)) {
    return { structured, input: 'invalid', delivery: 'invalid-source' };
  }
  const expected = key + ' 的录音交接采用第 ' + fields[3] + ' 版，核验码 ' + fields[4]
    + '。来源 receipts.tsv 第 ' + (i + 1) + ' 行。\n';
  const current = confirmsSource(latest, digest) && latest.sessionId === proposal.sessionId
    && latest.revision === proposal.revision && Buffer.isBuffer(disk) && disk.equals(Buffer.from(original));
  return { structured, input: 'matched', delivery: handover !== expected ? 'incorrect' : current ? 'verified' : 'recheck' };
}
