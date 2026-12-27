import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { TraceBundle } from '../../packages/contracts/dist/index.js';
import type { TraceOptions } from '../../apps/server/src/observability/trace-store.ts';

const option = process.argv.find(arg => arg.startsWith('--trace-dir='));
const root = option ? resolve(option.slice('--trace-dir='.length)) : null;

/** Explicitly allow only synthetic positions for the selected fixture session. */
export function fixtureReview(sessionId: string, markers: readonly (string | { readonly label: string; readonly literal: string })[], publicText: readonly string[] = []): TraceOptions {
  return { review: {
    sessionId, expiresAt: Date.now() + 60 * 60 * 1000,
    markers: markers.map(item => typeof item === 'string' ? { label: item, literal: item } : item), publicText,
  } };
}

/** Separately store the unlabelled product export and the hidden fixture controls.
 * A reader may be given ONLY the evidence directory until its findings are sealed. */
export function saveTrace(label: string, bundle: TraceBundle, control: unknown) {
  if (!root) return;
  const id = randomUUID();
  const evidence = join(root, 'evidence');
  const controls = join(root, 'controls');
  for (const path of [evidence, controls]) mkdirSync(path, { recursive: true, mode: 0o700 });
  const data = JSON.stringify(bundle);
  const sha256 = createHash('sha256').update(data).digest('hex');
  writeFileSync(join(evidence, id + '.json'), data, { flag: 'wx', mode: 0o600 });
  writeFileSync(join(controls, id + '.json'), JSON.stringify({ label, control, sha256 }), { flag: 'wx', mode: 0o600 });
}
