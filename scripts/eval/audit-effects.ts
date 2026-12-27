/** Offline controlled termination inside an isolated Node Worker, with real files and SQLite. */
import { effects, faultModes } from '../../apps/server/tests/fixtures/trace-effects.ts';
import { saveTrace } from './trace-fixtures.ts';

const rows = [];
for (const mode of [...faultModes, 'throw_and_restore'] as const) {
  const { bundle, control } = await effects(mode);
  saveTrace('effect-' + mode, bundle, control);
  rows.push({ mode, control });
}
console.log(JSON.stringify(rows));
