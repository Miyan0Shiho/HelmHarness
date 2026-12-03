import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkArchitecture } from './check-architecture.mjs';

test('architecture gate accepts port dependencies and rejects bypasses including side-effect imports', () => {
  const root = mkdtempSync(join(tmpdir(), 'helmharness-boundary-'));
  const runtime = join(root, 'packages/runtime/src');
  const server = join(root, 'apps/server/src');
  mkdirSync(runtime, { recursive: true }); mkdirSync(server, { recursive: true });
  const runtimeFile = join(runtime, 'index.ts');
  const serverFile = join(server, 'index.ts');
  try {
    writeFileSync(runtimeFile, "import { randomUUID } from 'node:crypto';\nexport { z } from 'zod';");
    writeFileSync(serverFile, "import { createRuntime } from '@helmharness/runtime';");
    assert.deepEqual(checkArchitecture(root), { files: 2 });
    for (const mutation of [
      "import '@deepseek-ai/dsh-agent';", "export * from '../../../apps/server/src/service.ts';",
      "const module = import('react');", "const module = require('fastify');", "const module = import(variable);",
    ]) {
      writeFileSync(runtimeFile, mutation);
      assert.throws(() => checkArchitecture(root));
    }
    writeFileSync(runtimeFile, 'export {};');
    for (const mutation of ["import '../../web/server/fixture-backend.ts';", "const fake = import('../../web/server/fake-host.ts');"]) {
      writeFileSync(serverFile, mutation); assert.throws(() => checkArchitecture(root));
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
