import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { probeDocuments } from './check-documents.mjs';

function available() {
  return {
    python: '3.12.16',
    commands: { soffice: true, pdftoppm: true, tesseract: true, pandoc: true, pdflatex: true },
    pythonPackages: { docx: true, pptx: true, lxml: true, pymupdf: true, reportlab: true, pillow: true },
  };
}

test('probe preserves the dependency gate and only suggests a Python change for missing modules', async () => {
  const caps = available();
  const run = async request => {
    assert.deepEqual(request, { op: 'probe' });
    return caps;
  };
  const ready = await probeDocuments(run);
  assert.equal(ready.mode, 'dependency_probe');
  assert.equal(ready.python, caps.python);
  assert.equal(ready.ready, true);
  assert.deepEqual(ready.missing, []);
  assert.equal(ready.hint, undefined);

  caps.commands.soffice = false;
  const office = await probeDocuments(run);
  assert.equal(office.ready, false);
  assert.deepEqual(office.missing, ['soffice']);
  assert.equal(office.hint, undefined);

  caps.pythonPackages.docx = false;
  const partial = await probeDocuments(run);
  assert.equal(partial.ready, false);
  assert.deepEqual(partial.checks.find(row => row.id === 'docx').missing, ['soffice', 'docx']);
  assert.match(partial.hint, /HELMHARNESS_PYTHON/);
  assert.equal(partial.hint.includes('site-packages'), process.platform === 'win32');
});

test('worker failures do not masquerade as missing packages or reveal raw error data', async () => {
  for (const code of ['WORKER_TIMEOUT', 'CANCELLED', 'WORKER_FAILED', 'private-code']) {
    const report = await probeDocuments(async () => {
      throw Object.assign(new Error('private-path'), { code, detail: 'private-detail' });
    });
    assert.equal(report.ready, false);
    assert.equal(report.error.code, code === 'private-code' ? 'WORKER_FAILED' : code);
    assert.equal(report.missing, undefined);
    assert.doesNotMatch(JSON.stringify(report), /private-|HELMHARNESS_PYTHON 应/);
  }
  for (const caps of [
    null, { ...available(), python: 'private-path' }, { python: '3.12.16' },
    { ...available(), commands: {} }, { ...available(), pythonPackages: { docx: 'false' } },
  ]) {
    const report = await probeDocuments(async () => caps);
    assert.equal(report.ready, false);
    assert.equal(report.error.code, 'WORKER_FAILED');
    assert.doesNotMatch(JSON.stringify(report), /private-/);
  }
});

test('a rejected interpreter override emits a structured error on stderr and exits unsuccessfully', () => {
  const script = fileURLToPath(new URL('./check-documents.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [script], {
    env: { ...process.env, HELMHARNESS_PYTHON: './private-override/python' },
    encoding: 'utf8', windowsHide: true, timeout: 30_000,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.doesNotMatch(result.stderr, /private-override/);
  const report = JSON.parse(result.stderr);
  assert.equal(report.ready, false);
  assert.equal(report.pythonSelection, 'HELMHARNESS_PYTHON');
  assert.equal(report.pythonIsolated, process.platform === 'win32');
  assert.equal(report.error.code, 'MISSING_DEPENDENCY');
});
