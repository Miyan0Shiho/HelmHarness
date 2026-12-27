import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

// Keep gates independent. For example, a missing office renderer must not
// hide a type error, prevent script tests or turn the final result green.
const gates = ['test', 'test:scripts', 'typecheck', 'check:architecture', 'check:docs'];

export function checkAll(run) {
  return runChecks(gates, run);
}

export function runChecks(names, run) {
  const failures = [];
  for (const gate of names) {
    const { status, error, signal } = run(gate);
    if (status !== 0 || error || signal) failures.push(gate);
    if (signal || error || status === 130 || status === 143 || status === 0xc000013a) break;
  }
  return failures;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const failures = checkAll(gate => {
    // Commands are fixed above. Use the same shell resolution as package
    // scripts, including pnpm.cmd on Windows. Do not interpolate CLI input.
    const result = spawnSync('pnpm run ' + gate, { shell: true, stdio: 'inherit', windowsHide: true });
    if (result.error) console.error(result.error.message);
    return result;
  });
  if (failures.length) {
    console.error('Incomplete or failed checks — ' + failures.join(', '));
    process.exitCode = 1;
  }
}
