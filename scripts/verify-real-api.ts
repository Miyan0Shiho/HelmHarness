/** Explicit, bounded DeepSeek verification. No network without the external opt-in. */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import { root } from './eval/evidence.ts';

// Only this standalone CLI owns the process. A stale build or an unrelated tool must
// never fall back to ambient fetch, even if a local environment already contains a key.
const network = globalThis.fetch;
globalThis.fetch = async () => { throw new Error('No ambient network in verification'); };

async function main() {
  const args = process.argv.slice(2);
  const offline = args.includes('--offline');
  const audit = args.includes('--audit');
  const selectors = args.filter(arg => arg !== '--offline' && arg !== '--audit');
  const arg = selectors[0] ?? '--suite=core';
  const babi = /^--babi=([1-5])(?:@([1-9]|1[0-9]|20))?$/.exec(arg);
  const suite = arg.startsWith('--recheck=') ? { recheck: arg.slice('--recheck='.length).split(',') }
    : arg.startsWith('--baseline-from=') ? { baselineFrom: arg.slice('--baseline-from='.length) }
    : babi ? { babi: Number(babi[1]), ...(babi[2] ? { fromTask: Number(babi[2]) } : {}) }
    : arg.startsWith('--suite=') ? arg.slice('--suite='.length) : 'invalid';
  if (args.length !== Number(offline) + Number(audit) + selectors.length || selectors.length > 1
      || (typeof suite === 'string' && suite !== 'core' && suite !== 'pilot' && suite !== 'baseline')) {
    console.error('Usage: verify-real-api.ts [--offline] [--audit] [--suite=core|pilot|baseline | --recheck=id1,id2 | --baseline-from=id | --babi=1..5[@first-category]]');
    process.exitCode = 1;
    return;
  }
  if (offline) {
    const { runSuite } = await import('./eval/suite.ts');
    if ((await runSuite(suite, undefined, audit)).summary.status !== 'passed') process.exitCode = 1;
    return;
  }
  if (process.env.HELMHARNESS_ALLOW_REAL_API !== '1') {
    console.error('Real API disabled. Set HELMHARNESS_ALLOW_REAL_API=1 outside .env only after approval.');
    process.exitCode = 1;
    return;
  }
  const envPath = join(root, '.env');
  const env = existsSync(envPath) ? parseEnv(readFileSync(envPath, 'utf8')) : {};
  // Never follow a key-file path supplied by a checkout. Only the invoking process may opt in.
  const keyFile = process.env.HELMHARNESS_API_KEY_FILE;
  const key = (keyFile ? readFileSync(keyFile, 'utf8') : process.env.HELMHARNESS_API_KEY ?? env.HELMHARNESS_API_KEY)?.trim();
  delete process.env.HELMHARNESS_API_KEY;
  delete process.env.HELMHARNESS_API_KEY_FILE;
  const { origin } = await import('./eval/transport.ts');
  const bases = [process.env.HELMHARNESS_BASE_URL, env.HELMHARNESS_BASE_URL];
  if (!key || !/^[\x21-\x7e]+$/.test(key) || bases.some(base => base !== undefined && ![origin, origin + '/', origin + '/v1', origin + '/v1/'].includes(base))) {
    console.error('Missing or invalid API key or non-official DeepSeek origin. No requests sent.');
    process.exitCode = 1;
    return;
  }
  const { runSuite } = await import('./eval/suite.ts');
  const { summary } = await runSuite(suite, { key, transport: network }, audit);
  if (summary.status !== 'passed') process.exitCode = 1;
}

await main().catch(() => {
  console.error('Verification could not finish. Credentials, prompts and model text are not printed.');
  process.exitCode = 1;
}).finally(() => { globalThis.fetch = network; });
