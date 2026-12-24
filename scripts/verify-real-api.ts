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
  const suites = args.filter(arg => arg.startsWith('--suite='));
  const suite = suites[0]?.slice('--suite='.length) ?? 'core';
  if (args.length !== Number(offline) + suites.length || suites.length > 1
      || (suite !== 'core' && suite !== 'pilot' && suite !== 'baseline')) {
    console.error('Usage: verify-real-api.ts [--offline] [--suite=core|pilot|baseline]');
    process.exitCode = 1;
    return;
  }
  if (offline) {
    const { runSuite } = await import('./eval/suite.ts');
    if ((await runSuite(suite)).summary.status !== 'passed') process.exitCode = 1;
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
  const { summary } = await runSuite(suite, { key, transport: network });
  if (summary.status !== 'passed') process.exitCode = 1;
}

await main().catch(() => {
  console.error('Verification could not finish. Credentials, prompts and model text are not printed.');
  process.exitCode = 1;
}).finally(() => { globalThis.fetch = network; });
