import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkArchitecture } from './check-architecture.mjs';

test('architecture gate enforces full 4-package DAG and rejects boundary bypasses', () => {
  const root = mkdtempSync(join(tmpdir(), 'helmharness-boundary-'));
  const contracts = join(root, 'packages/contracts/src');
  const runtime = join(root, 'packages/runtime/src');
  const server = join(root, 'apps/server/src');
  const web = join(root, 'apps/web/src');
  mkdirSync(contracts, { recursive: true });
  mkdirSync(runtime, { recursive: true });
  mkdirSync(server, { recursive: true });
  mkdirSync(web, { recursive: true });
  const contractsFile = join(contracts, 'index.ts');
  const runtimeFile = join(runtime, 'index.ts');
  const serverFile = join(server, 'index.ts');
  const webFile = join(web, 'index.ts');
  try {
    writeFileSync(contractsFile, "export { z } from 'zod';");
    writeFileSync(runtimeFile, "import { randomUUID } from 'node:crypto';\nimport '@helmharness/contracts';\nexport { z } from 'zod';");
    writeFileSync(serverFile, "import { createRuntime } from '@helmharness/runtime';\nimport '@helmharness/contracts';");
    writeFileSync(webFile, "import '@helmharness/contracts';\nexport const ok = true;");
    assert.deepEqual(checkArchitecture(root), { files: 4 });

    // Contracts must not import node builtins or runtime
    writeFileSync(contractsFile, "import { readFileSync } from 'node:fs';");
    assert.throws(() => checkArchitecture(root));
    writeFileSync(contractsFile, "export { z } from 'zod';");

    // Runtime boundary checks
    for (const mutation of [
      "import '@deepseek-ai/dsh-agent';",
      "export * from '../../../apps/server/src/service.ts';",
      "const module = import('react');",
      "const module = require('fastify');",
      "const module = import(variable);",
      "const fs = process.getBuiltinModule('fs');",
    ]) {
      writeFileSync(runtimeFile, mutation);
      assert.throws(() => checkArchitecture(root));
    }
    writeFileSync(runtimeFile, 'export {};');

    // Server must not import apps/web or fixtures
    for (const mutation of [
      "import '../../web/server/fixture-backend.ts';",
      "const fake = import('../../web/server/fake-host.ts');",
      "import '../../web/shared/mcp-contract.ts';",
    ]) {
      writeFileSync(serverFile, mutation);
      assert.throws(() => checkArchitecture(root));
    }
    writeFileSync(serverFile, 'export {};');

    // Web must not import node builtins, server, or runtime
    for (const mutation of [
      "import { readFileSync } from 'node:fs';",
      "import '@helmharness/runtime';",
      "import '../../server/src/http.ts';",
    ]) {
      writeFileSync(webFile, mutation);
      assert.throws(() => checkArchitecture(root));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
