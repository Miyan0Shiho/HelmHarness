import { createRequire } from 'node:module';
import { chmodSync, existsSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
const require = createRequire(new URL('../apps/server/package.json', import.meta.url));
if (process.platform === 'darwin') {
  const root = dirname(require.resolve('node-pty/package.json'));
  for (const relative of ['prebuilds/darwin-' + process.arch + '/spawn-helper', 'build/Release/spawn-helper']) {
    const helper = join(root, relative);
    if (existsSync(helper)) chmodSync(helper, statSync(helper).mode | 0o100);
  }
}
