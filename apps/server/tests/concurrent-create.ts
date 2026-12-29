import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import type { TestContext } from 'node:test';

/** Create a real competing file after the last stat, immediately before
 * the native publish call. Cover both the rename and exclusive link paths. */
export async function competeAtPublication<T>(
  t: TestContext, target: string, operation: () => Promise<T>,
): Promise<T> {
  let created = false;
  const intercept = (publish: typeof fs.linkSync) => (source: fs.PathLike, destination: fs.PathLike) => {
    if (!created && destination === target) {
      fs.writeFileSync(target, 'concurrent save', { flag: 'wx' });
      created = true;
    }
    publish(source, destination);
  };
  const rename = t.mock.method(fs, 'renameSync', intercept(fs.renameSync));
  const link = t.mock.method(fs, 'linkSync', intercept(fs.linkSync));
  syncBuiltinESMExports();
  try {
    const result = await operation();
    assert.ok(created, 'the competing writer reached the final publish boundary');
    return result;
  } finally {
    rename.mock.restore();
    link.mock.restore();
    syncBuiltinESMExports();
  }
}
