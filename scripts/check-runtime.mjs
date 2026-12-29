import { pathToFileURL } from 'node:url';

// Match the workspace engines before installing dependencies. The pinned
// TypeScript language server sets the 22.x floor and Vitest excludes 23.x.
export const supportedNodeRange = '^22.22.2 || >=24.0.0';

export function supportsNode(version) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) return false;
  const [major, minor, patch] = version.split('.').map(Number);
  return major >= 24 || (major === 22 && (minor > 22 || (minor === 22 && patch >= 2)));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url && !supportsNode(process.versions.node)) {
  process.stderr.write(`HelmHarness requires Node ${supportedNodeRange}. Current Node ${process.versions.node}.\n`);
  process.exitCode = 1;
}
