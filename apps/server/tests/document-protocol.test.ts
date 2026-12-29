import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { executionEnvironment } from '../src/execution/policy.ts';
import { documentPythonCommand } from '../src/files/worker.ts';
import { cleanupTestWorkspaces, createTestWorkspace } from './tool-harness.ts';

const worker = fileURLToPath(new URL('../src/files/doc_worker.py', import.meta.url));
// Exercise the actual worker entry point. The PDF backend can print diagnostics
// and return None instead of throwing, even when opening and reading text work.
const backend = `
import os, runpy, sys
from types import SimpleNamespace
mode = sys.argv[2]
class Page:
    rect = SimpleNamespace(width=10, height=20)
    def get_text(self, kind): return "readable"
    def get_images(self, full): return []
    def find_tables(self, use_layout=True):
        print("private diagnostic", flush=True)
        os.write(1, b'{"ok":true,"data":"private fake result"}')
        if mode == "none": return None
        if mode == "raise": raise ValueError("private backend failure")
        if mode == "empty" or (mode == "grid" and use_layout): return SimpleNamespace(tables=[])
        kind = "layout" if use_layout else "grid"
        return SimpleNamespace(tables=[SimpleNamespace(extract=lambda: [[kind, "42"]])])
if mode == "unsupported": del Page.find_tables
if mode == "legacy": Page.find_tables = lambda self: SimpleNamespace(tables=[])
class Document(list):
    def close(self): pass
sys.modules['pymupdf'] = SimpleNamespace(open=lambda path: Document([Page()]))
runpy.run_path(sys.argv[1], run_name="__main__")
`;

test('a noisy PDF library cannot inject a second reply or turn table failures into empty tables', t => {
  const { workspace } = createTestWorkspace();
  t.after(cleanupTestWorkspaces);
  const path = join(workspace, 'sample.pdf');
  writeFileSync(path, '%PDF-1.4\n');
  const python = documentPythonCommand(workspace);
  function read(mode: string, extractTables?: boolean) {
    const child = spawnSync(python.file, [...python.args, '-c', backend, worker, mode], {
      input: JSON.stringify({ op: 'read', path, extractTables }), encoding: 'utf8',
      env: executionEnvironment(process.env), windowsHide: true, timeout: 30_000,
    });
    assert.equal(child.error, undefined);
    assert.equal(child.status, 0);
    assert.doesNotMatch(child.stdout, /private/);
    return JSON.parse(child.stdout);
  }
  const success = read('table', true);
  assert.equal(success.ok, true);
  assert.deepEqual(success.data.pages[0].tables, [[['layout', '42']]]);
  assert.deepEqual(read('grid', true).data.pages[0].tables, [[['grid', '42']]]);
  assert.deepEqual(read('legacy', true).data.pages[0].tables, []);
  const empty = read('empty', true).data.pages[0];
  assert.deepEqual(empty.tables, []);
  assert.equal(empty.tableError, undefined);

  for (const mode of ['none', 'raise']) {
    const failed = read(mode, true);
    assert.equal(failed.ok, false);
    assert.equal(failed.code, 'TABLE_EXTRACTION_FAILED');
    assert.equal(failed.detail.page, 1);
  }
  assert.equal(read('unsupported', true).code, 'MISSING_DEPENDENCY');
  const partial = read('none').data.pages[0];
  assert.equal(partial.text, 'readable');
  assert.equal(partial.tableError.code, 'TABLE_EXTRACTION_FAILED');
  assert.equal(read('raise', false).data.pages[0].tableError, undefined);
});
