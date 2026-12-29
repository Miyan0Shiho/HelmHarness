import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runChecks } from '../check-all.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
// Only controlled local fixtures are eligible. Never discover/launch scripts by glob.
export const browserChecks = Object.freeze([
  'first-run', 'v040', 'v050', 'session', 'sse', 'composer', 'workspace', 'model-settings',
  'web-loading', 'browser', 'tasks', 'compaction', 'goal', 'provider-warning',
  'evidence', 'approval-evidence', 'memory-session', 'trace',
]);

export function browserFile(name) {
  if (!browserChecks.includes(name)) throw new Error('Unknown browser regression');
  return name === 'memory-session'
    ? join(root, 'apps', 'web', 'tests', 'memory-session-ui.mjs')
    : join(root, 'scripts', 'verification', name + '-ui.ts');
}

export function browserEnvironment(source) {
  const env = {};
  for (const [key, value] of Object.entries(source)) {
    if (/^(?:systemroot|windir|comspec|path|pathext|localappdata|appdata|programfiles(?:\(x86\))?|programdata|home|userprofile|temp|tmp|tmpdir|lang|lc_all|display|xdg_runtime_dir|playwright_browsers_path|helmharness_python)$/i.test(key)) {
      env[key] = value;
    }
  }
  return env;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const env = browserEnvironment(process.env);
  const failures = runChecks(browserChecks, name => {
    const args = [browserFile(name)];
    if (name === 'trace') args.push(join(root, 'output', 'trace-ui-' + randomUUID()));
    console.log('Browser check · ' + name);
    const result = spawnSync(process.execPath, args, {
      cwd: root, shell: false, stdio: 'inherit', windowsHide: true, env,
    });
    if (result.error) console.error(result.error.message);
    return result;
  });
  if (failures.length) {
    console.error('Incomplete or failed browser checks — ' + failures.join(', '));
    process.exitCode = 1;
  } else {
    console.log('Browser checks passed (' + browserChecks.length + ').');
  }
}
