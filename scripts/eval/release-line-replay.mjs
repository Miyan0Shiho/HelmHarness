#!/usr/bin/env node
/** Local regression on the stop where a source coordinate crossed two
 * summarization inputs. No transport or credential is supplied by the CLI. */
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { archivePrefix } from './field-replay.mjs';
import { offlineGate } from './review-offline.mjs';
import { runStudy, digest } from './review-session.mjs';
import { releasePlan } from './release-study.mjs';

const packet = (dir, n) => JSON.parse(readFileSync(join(dir,'local-only','input-' + n + '.json'),'utf8')).body;
const main = packet => packet.messages.filter(m => m.role === 'user').at(-1).content;
export async function checkReleaseLine(text, license, dir, dest) {
  const plan = releasePlan(text,license,'pressure');
  const left = main(packet(dir,14)), right = main(packet(dir,15));
  const mark = '\n[... message continues in the next summary segment ...]\n';
  const csv = Object.values(plan.stages[1].add).flatMap(t => t.split('\n')).find(s => s.startsWith('176,PT028,'));
  assert.ok(csv && left.endsWith('\n1' + mark) && right.includes(':\n' + csv.slice(1) + '\n'));
  mkdirSync(dest, { mode: 0o700 });
  const compare = async (legacy) => {
    const through = legacy ? 15 : 13;
    const replay = archivePrefix(dir, through);
    const out = join(dest, legacy ? 'old' : 'new');
    const offline = offlineGate(plan, [[], ['INERT_CONTROL']]);
    const result = await runStudy({ ...plan, legacyToolHints: true, legacyReadHeader: true, captureToolIds: true,
      stages: plan.stages.slice(0,2), compaction: legacy ? { summarySplit: 'legacy' } : {} }, out,
      { live: false, replay, send: offline.send });
    assert.ok(replay.copied === through && result.stopped === null && result.calls === 16);
    const first = packet(out,14), next = packet(out,15);
    const s = main(first), t = main(next);
    if (legacy) assert.ok(s === left && t === right);
    else {
      assert.ok(s === left.slice(0,-mark.length-1) + mark);
      assert.ok(t.includes(':\n' + csv + '\n') && !t.includes(':\n' + csv.slice(1) + '\n'));
    }
    return { replayed: replay.copied, first: digest(JSON.stringify(first)), next: digest(JSON.stringify(next)),
      intact: t.includes(csv), comparedThrough: legacy ? 15 : 13 };
  };
  return { legacy: await compare(true), current: await compare(false), live: 0 };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 6) throw Error('Usage: release-line-replay.mjs CHANGELOG.md LICENSE CONTROL NEW_DIRECTORY');
  const [, , log, notice, dir, dest] = process.argv;
  console.log(JSON.stringify(await checkReleaseLine(readFileSync(log,'utf8'),readFileSync(notice,'utf8'),dir,dest)));
}
