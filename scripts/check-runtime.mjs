import { readFileSync } from 'node:fs';

const expected = readFileSync(new URL('../.node-version', import.meta.url), 'utf8').trim();
const [major, minor] = process.versions.node.split('.').map(Number);
const [expectedMajor, expectedMinor] = expected.split('.').map(Number);
if (major !== expectedMajor || minor < expectedMinor) {
  process.stderr.write(`HelmHarness requires Node ${expected} or a newer Node ${expectedMajor} minor; current ${process.versions.node}.\n`);
  process.exitCode = 1;
}
