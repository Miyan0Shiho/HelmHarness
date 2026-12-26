// Offline integrity check. Only reads the public index and the explicitly supplied trace.json files.
import assert from 'node:assert/strict';
import { readFileSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readExport } from '../trace/format.mjs';

const version = /^[0-9a-f]{7}$/;
const states = new Set(['待解决', '已定位', '部分缓解', '已修复']);
const positive = n => Number.isSafeInteger(n) && n > 0;
const group = name => name.startsWith('short/') ? 'short' : 'field';

export function validateIndex(index, roots) {
  const { schema, archives, endpoints, findings } = index;
  assert.equal(schema, 1);
  const used = new Set(), ids = new Set(), hashes = new Set();
  const counts = { short: 0, field: 0 };
  const totals = { short: 0, field: 0 };
  const summaries = { short: 0, field: 0 };
  const byArchive = new Map();
  for (const f of findings) {
    assert.match(f.id, /^[A-Z]\d{2}$/);
    assert(!ids.has(f.id) && states.has(f.status), 'invalid finding');
    ids.add(f.id);
    for (const k of ['title', 'owner', 'fact', 'impact', 'inference', 'limit', 'reproduce', 'experiment', 'verification']) {
      assert(typeof f[k] === 'string' && f[k].trim(), f.id + ' missing ' + k);
    }
    assert(Array.isArray(f.changes) && f.changes.length && f.changes.every(v => version.test(v)), f.id);
    assert(Array.isArray(f.evidence) && f.evidence.length === new Set(f.evidence).size && f.evidence.length, f.id);
    for (const key of f.evidence) {
      assert(Object.hasOwn(endpoints, key), f.id + ' missing anchor');
      used.add(key);
    }
  }
  assert.equal(ids.size, 20);
  assert.equal(used.size, Object.keys(endpoints).length);
  for (const [name, a] of Object.entries(archives)) {
    assert.match(name, /^(?:short\/)?[a-z][a-z0-9-]*$/);
    assert.match(a.version, version);
    assert.match(a.sha256, /^[a-f0-9]{64}$/);
    assert(!hashes.has(a.sha256), 'duplicate archive');
    hashes.add(a.sha256);
    const g = group(name);
    assert([a.through, a.firstQ, a.firstNo, a.sent].every(positive), name);
    assert.equal(a.firstNo, counts[g] + 1, 'order or gap in ' + name);
    counts[g] += a.sent;
    byArchive.set(name, new Map());
  }
  assert.deepEqual(counts, { short: 60, field: 411 });
  for (const key of used) {
    const [name, num] = key.split(':');
    const q = Number(num), a = archives[name], e = endpoints[key];
    assert(byArchive.has(name) && positive(q) && key === name + ':' + q, 'invalid anchor name');
    assert(q >= a.firstQ && q <= a.firstQ + a.sent && positive(e.seq) && e.seq <= a.through, key);
    assert(['answer', 'summary'].includes(e.purpose), key);
    if (q === a.firstQ + a.sent) {
      assert(e.no === null && e.totalTokens === null && e.finish === null && ['missing', 'notDispatched'].includes(e.usage), key);
    } else {
      assert.equal(e.no, a.firstNo + q - a.firstQ, key);
      assert(['stop', 'length', 'tool_calls'].includes(e.finish) && positive(e.totalTokens), key);
      assert(['settled', 'provisional'].includes(e.usage), key);
    }
    byArchive.get(name).set(q, e);
  }
  if (roots) {
    for (const [name, anchors] of byArchive) {
      const g = group(name), a = archives[name];
      const dir = join(roots[g], name.replace(/^short\//, ''));
      assert(lstatSync(dir).isDirectory(), 'archive directory required');
      const { bundle, sourceHash } = readExport(join(dir, 'trace.json'));
      assert.equal(sourceHash, a.sha256, name);
      assert.equal(bundle.manifest.through, a.through, name);
      const terms = bundle.events.filter(e => e.kind === 'provider.finished');
      const last = a.firstQ + a.sent - 1;
      assert.equal(terms.length, last + Number(anchors.has(last + 1)), name);
      const seen = new Set();
      for (const [i, e] of terms.entries()) {
        const q = i + 1, f = e.fields;
        assert(e.modelCallId && !seen.has(e.modelCallId), name);
        seen.add(e.modelCallId);
        if (q < a.firstQ) continue; // Recorded responses replayed before a fork.
        const no = q > last ? null : a.firstNo + q - a.firstQ;
        const totalTokens = f.usage?.totalTokens ?? null;
        if (no !== null) {
          assert(positive(totalTokens), name);
          totals[g] += totalTokens;
          if (e.purpose === 'summary') summaries[g]++;
        }
        if (anchors.has(q)) assert.deepEqual(anchors.get(q), {
          seq: e.traceSeq, no, purpose: e.purpose, finish: f.finish, usage: f.usageState, totalTokens,
        }, name + ':' + q);
      }
    }
    assert.deepEqual(totals, { short: 236679, field: 2597123 });
    assert.deepEqual(summaries, { short: 8, field: 49 });
  }
  return { findings: ids.size, anchors: used.size, archives: hashes.size, counts,
    verified: roots ? { tokens: totals, summaries } : null };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 3 || args[0] !== '--archives')) {
    throw new Error('Usage: node scripts/eval/check-findings.mjs [--archives SHORT_ROOT FIELD_ROOT]');
  }
  const index = JSON.parse(readFileSync(new URL('../../docs/work/v0.6.0-findings.json', import.meta.url), 'utf8'));
  console.log(JSON.stringify(validateIndex(index, args.length ? { short: args[1], field: args[2] } : undefined)));
}
