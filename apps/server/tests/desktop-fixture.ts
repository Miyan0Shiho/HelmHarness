import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Unix helpers append a 64-byte hash and ".sock", so use a short path there.
// Windows creates the private runtime directory atomically at first connect.
export function desktopRuntimePath(): string {
  return process.platform === 'win32' ? join(tmpdir(), 'hhr-' + randomUUID()) : mkdtempSync('/tmp/hhr-');
}

export function desktopTestDirectory(): string {
  return mkdtempSync(join(tmpdir(), 'helmharness-desktop-'));
}
