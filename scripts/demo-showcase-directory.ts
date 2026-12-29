import { mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';

export function createShowcaseDirectory(output: string): string {
  mkdirSync(output, { recursive: true });
  // Each run owns its workspaces and session database, including failed starts.
  return mkdtempSync(join(output, 'demo-v2-showcase-'));
}
