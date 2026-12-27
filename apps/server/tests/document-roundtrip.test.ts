import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { FileArtifactManager } from '../src/files/index.ts';
import { documentRequirements } from '../src/files/requirements.ts';
import type { DependencyProbe } from '../src/files/types.ts';

function workspace(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'hh-office-data-'));
  const cwd = join(root, 'workspace');
  mkdirSync(cwd);
  const dataDir = join(root, 'data');
  const open = () => new FileArtifactManager({ dataDir, workerOptions: { disableDeps: ['soffice'] } });
  let files = open();
  t.after(() => { files.close(); rmSync(root, { recursive: true, force: true }); });
  return { files, base: { cwd, sessionId: 'local', renderPreview: false } as const,
    reopen: () => { files.close(); files = open(); return files; } };
}

test('every required M3 dependency blocks its own capability, while alternatives stay optional', () => {
  const ready: DependencyProbe = {
    python: '3.12',
    commands: { soffice: true, pdftoppm: true, pdftotext: false, pandoc: true, tesseract: true, pdflatex: true, xelatex: false },
    pythonPackages: { docx: true, lxml: true, pymupdf: true, pypdf: false, pptx: true, pillow: true, reportlab: true },
  };
  assert.ok(documentRequirements(ready).ready);
  for (const key of ['commands', 'pythonPackages'] as const) {
    for (const [name, required] of Object.entries(ready[key])) {
      if (!required) continue;
      const result = documentRequirements({ ...ready, [key]: { ...ready[key], [name]: false } });
      assert.equal(result.ready, false, name);
      assert.deepEqual(result.missing, [name]);
      assert.ok(result.checks.some(row => row.missing.length > 0));
    }
  }
});

test('Word revision text, source bytes and table structure survive edit and restart without Office rendering', async t => {
  const { files, base, reopen } = workspace(t);
  const deps = (await files.probeDependencies()).pythonPackages;
  const source = files.generateDocument({
    ...base, format: 'docx', outputPath: '原文.docx',
    spec: { title: '本地测试', sections: [{ heading: '记录', paragraphs: ['The sample has three items.'],
      table: [['类别', '数量'], ['本地', '3']] }] },
  });
  if (!deps.docx || !deps.lxml) {
    await assert.rejects(source, { code: 'MISSING_DEPENDENCY' });
    return;
  }
  const initial = await source;
  const original = readFileSync(join(base.cwd, '原文.docx'));
  const edited = await files.editDocument({ ...base, format: 'docx', sourcePath: '原文.docx', outputPath: '修订.docx',
    spec: { author: 'Local review', revisions: [{ oldText: 'three', newText: 'four' }] } });
  assert.notEqual(edited.artifact.sha256, initial.artifact.sha256);
  assert.deepEqual(edited.artifact.previewPages, []);
  const restarted = reopen();
  const view = await restarted.readDocument({ sessionId: base.sessionId, cwd: base.cwd, path: '修订.docx' });
  const revisions = view['revisions'] as Array<{ type: string; text: string }>;
  assert.ok(revisions.some(row => row.type === 'delete' && row.text === 'three'));
  assert.ok(revisions.some(row => row.type === 'insert' && row.text === 'four'));
  assert.deepEqual((view['tables'] as string[][][])[0]?.[1], ['本地', '3']);
  assert.deepEqual(readFileSync(join(base.cwd, '原文.docx')), original);
});

test('workbook formulas and chart metadata survive a manager restart without a renderer', async t => {
  const { files, base, reopen } = workspace(t);
  const deps = (await files.probeDependencies()).pythonPackages;
  const result = await files.generateDocument({
    ...base, format: 'xlsx', outputPath: '统计.xlsx',
    spec: {
      sheets: [{ name: 'Metrics', rows: [['Quarter', 'Revenue'], ['Q1', 5], ['Q2', 7], ['Total', '=SUM(B2:B3)']] }],
      chart: { title: 'Quarterly Revenue', seriesName: 'Revenue',
        categoriesRange: 'Metrics!$A$2:$A$3', valuesRange: 'Metrics!$B$2:$B$3' },
    },
  });
  assert.deepEqual(result.artifact.previewPages, []);
  const read = reopen().readDocument({ sessionId: base.sessionId, cwd: base.cwd, path: '统计.xlsx' });
  if (!deps.lxml) {
    await assert.rejects(read, { code: 'MISSING_DEPENDENCY' });
    return;
  }
  const view = await read;
  const sheets = view['sheets'] as Array<{
    formulas: Array<{ cell: string; formula: string }>; numericStats: Record<string, { sum: number }>;
  }>;
  assert.equal(view['chartCount'], 1);
  assert.equal(sheets[0]?.formulas[0]?.cell, 'B4');
  assert.equal(sheets[0]?.formulas[0]?.formula, '=SUM(B2:B3)');
  assert.equal(sheets[0]?.numericStats['Revenue']?.sum, 12);
});
