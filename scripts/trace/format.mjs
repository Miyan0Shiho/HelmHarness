/** Read only the portable v1 export. No application, SQLite, HTTP or tool dependencies. */
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';

export const sha = bytes => createHash('sha256').update(bytes).digest('hex');

// The CLI and the offline browser share parsing and structural checks. Each
// host supplies its native SHA-256 of the same canonical UTF-8 byte sequence.
export function portableFormat() {
  const maxSize = 84 * 1024 * 1024;
  function requireThat(condition, code) {
    if (!condition) throw new Error(code);
  }

  function decode(bytes, lines) {
    requireThat(bytes.byteLength > 0 && bytes.byteLength <= maxSize, 'UNSUPPORTED_FILE');
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return lines ? parseLines(text) : JSON.parse(text);
  }

  function parseLines(text) {
    const lines = text.trimEnd().split(/\r?\n/);
    const records = { events: [], evidence: [] };
    for (const [i, line] of lines.entries()) {
      const { type, value } = JSON.parse(line);
      if (i === 0 && type === 'manifest') records.manifest = value;
      else if (i === 1 && type === 'overview') records.overview = value;
      else if (i >= 2 && type === 'event' && !records.evidence.length) records.events.push(value);
      else if (i >= 2 && type === 'evidence') records.evidence.push(value);
      else throw new Error('INVALID_JSONL_ORDER');
    }
    return records;
  }

  function checkTags(item) {
    const id = /^h_[a-f0-9]{32}$/;
    const name = /^[A-Za-z0-9_.-]{1,64}$/;
    requireThat(id.test(item.version) && (item.contentVersion == null || id.test(item.contentVersion))
      && Array.isArray(item.tags) && item.tags.length <= 256, 'BAD_DETAIL');
    for (const tag of item.tags) requireThat(name.test(tag.label) && Number.isSafeInteger(tag.start)
      && Number.isSafeInteger(tag.end) && tag.start >= 0 && tag.end > tag.start, 'BAD_TAG');
    if (item.markers) {
      requireThat(Array.isArray(item.markers) && item.markers.length <= 256, 'BAD_CATALOG');
      const labels = new Set();
      for (const marker of item.markers) {
        requireThat(name.test(marker.label) && !labels.has(marker.label) && id.test(marker.literalId)
          && Number.isSafeInteger(marker.chars) && marker.chars >= 3 && marker.chars <= 128, 'BAD_MARKER');
        labels.add(marker.label);
      }
    }
    requireThat(item.publicText == null || typeof item.publicText === 'string' && item.publicText.length <= 4096, 'BAD_EXCERPT');
  }

  function bodyOf({ manifest, overview, events, evidence }) {
    requireThat(manifest?.format === 'helmharness-trace' && manifest.schemaVersion === 1
      && manifest.includesRawProtocol === false && manifest.untrustedData === true
      && Array.isArray(events) && Array.isArray(evidence) && overview?.schemaVersion === 1, 'UNSUPPORTED_BUNDLE');
    return new TextEncoder().encode(JSON.stringify({ overview, events, evidence }));
  }

  function check({ manifest, overview, events, evidence }, size, digest) {
    requireThat(size === manifest.size && digest === manifest.sha256, 'INTEGRITY_MISMATCH');
    requireThat(manifest.through === overview.through && Array.isArray(overview.gaps)
      && Number.isSafeInteger(manifest.through) && manifest.through >= 0, 'BAD_WATERLINE');
    requireThat(overview.rows === events.length || overview.gaps.includes('corrupt'), 'ROW_COUNT_MISMATCH');
    const ids = new Set(), versions = new Set();
    let last = 0;
    for (const row of events) {
      requireThat(row.schemaVersion === 1 && row.traceId === overview.traceId
        && (!overview.runId || overview.runId === row.runId), 'SCOPE_MISMATCH');
      requireThat(Number.isSafeInteger(row.traceSeq) && row.traceSeq > last && row.traceSeq <= overview.through
        && typeof row.eventId === 'string' && !ids.has(row.eventId) && typeof row.kind === 'string'
        && row.fields && typeof row.fields === 'object', 'DUPLICATE_OR_UNORDERED');
      ids.add(row.eventId);
      last = row.traceSeq;
    }
    for (const entry of evidence) {
      checkTags(entry);
      requireThat(!versions.has(entry.version), 'DUPLICATE_DETAIL');
      versions.add(entry.version);
    }
    return true;
  }

  return { decode, bodyOf, check, maxSize };
}

const format = portableFormat();

// A v1 dictionary can reuse a content version across review leases. A
// prefix with only marker permission must not embed another row's text.
export function referencedEvidence(rows, evidence) {
  const byId = new Map(evidence.map(x => [x.version, x]));
  const used = new Set(), text = new Set();
  const pending = rows.map(r => r.fields);
  while (pending.length) {
    const v = pending.pop();
    if (!v || typeof v !== 'object') continue;
    if (v.catalog && byId.get(v.catalog)?.markers) used.add(v.catalog);
    if (v.version && ['positions', 'reviewed', 'truncated'].includes(v.state)) {
      const item = byId.get(v.detail ?? v.version);
      if (item && !item.markers && (!v.detail || item.contentVersion === v.version)) {
        used.add(item.version);
        if (v.state === 'reviewed' || v.detail && v.state === 'truncated') text.add(item.version);
      }
    }
    for (const child of Object.values(v)) if (child && typeof child === 'object') pending.push(child);
  }
  return evidence.filter(item => used.has(item.version)).map(item => {
    if (item.publicText == null || text.has(item.version)) return item;
    const { publicText, ...positions } = item;
    return positions;
  });
}

export function asLines({ manifest, overview, events, evidence }) {
  const row = (type, value) => JSON.stringify({ type, value });
  return [row('manifest', manifest), row('overview', overview),
    ...events.map(event => row('event', event)), ...evidence.map(item => row('evidence', item))].join('\n') + '\n';
}

export function verify(bundle) {
  const bytes = format.bodyOf(bundle);
  return format.check(bundle, bytes.length, sha(bytes));
}

export function readExport(path) {
  const file = lstatSync(path);
  if (!file.isFile() || file.size > format.maxSize) throw new Error('UNSUPPORTED_FILE');
  const source = readFileSync(path);
  const bundle = format.decode(source, /\.jsonl$/i.test(path));
  verify(bundle);
  return { bundle, sourceHash: sha(source) };
}
