import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { executionEnvironment } from '../src/execution/policy.ts';
import { FileArtifactManager, FileProcessingError } from '../src/files/index.ts';
import { runDocWorker } from '../src/files/worker.ts';
import { cleanupTestWorkspaces, createTestWorkspace } from './tool-harness.ts';

afterEach(cleanupTestWorkspaces);

test('document worker reads a Unicode path and UTF-8 content across pipe chunks without Office dependencies', async () => {
  const { workspace, protectedDir } = createTestWorkspace();
  mkdirSync(join(workspace, '中文 目录'));
  const path = '中文 目录/报告.txt';
  const text = '你🌏'.repeat(15_000);
  writeFileSync(join(workspace, path), text);
  const manager = new FileArtifactManager({ dataDir: protectedDir });
  try {
    const read = await manager.readDocument({ sessionId: 'worker', cwd: workspace, path });
    assert.equal(read.target, path);
    assert.equal(read.text, text);
    assert.equal(read.lineCount, 1);
    await assert.rejects(manager.generateDocument({
      sessionId: 'worker', cwd: workspace, format: 'pdf', outputPath: '报告.pdf',
      spec: { title: '报告' }, workerOptions: { disableDeps: ['reportlab'] },
    }), (err: unknown) => err instanceof FileProcessingError && err.code === 'MISSING_DEPENDENCY'
      && err.detail?.dependency === 'reportlab');
  } finally { manager.close(); }
});

test('document worker rejects relative and workspace Python overrides before process startup', () => {
  const { workspace } = createTestWorkspace();
  const local = join(workspace, 'python.exe');
  writeFileSync(local, 'not an interpreter');
  const moduleUrl = new URL('../src/files/worker.ts', import.meta.url).href;
  const source = [
    'import { documentPythonCommand } from ' + JSON.stringify(moduleUrl) + ';',
    'import assert from "node:assert/strict";',
    'assert.throws(() => documentPythonCommand(process.argv[1]), {code:"MISSING_DEPENDENCY"});',
  ].join('\n');
  for (const candidate of ['./python.exe', local]) {
    execFileSync(process.execPath, ['--input-type=module', '-e', source, workspace], {
      windowsHide: true, timeout: 10_000,
      env: { ...executionEnvironment(process.env), HELMHARNESS_PYTHON: candidate },
    });
  }
});

test('a cancellation before launching the document worker returns a cancellation error', async () => {
  await assert.rejects(runDocWorker({ op: 'probe' }, { signal: AbortSignal.abort() }),
    (err: unknown) => err instanceof FileProcessingError && err.code === 'CANCELLED');
});
