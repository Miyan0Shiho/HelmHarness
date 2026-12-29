import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { test, type TestContext } from 'node:test';
import { FileArtifactManager } from '../src/files/index.ts';
import { documentRequirements } from '../src/files/requirements.ts';
import type { DependencyProbe, SessionArtifactRecord } from '../src/files/types.ts';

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

async function verifyDownload(files: FileArtifactManager, cwd: string, expected: SessionArtifactRecord) {
  const stored = files.getArtifact(expected.sessionId, expected.artifactId);
  assert.ok(stored);
  assert.deepEqual(stored, expected);
  const download = await files.openArtifactContent(cwd, stored, 'download');
  const bytes = await buffer(download.stream);
  assert.ok(bytes.length > 0);
  assert.equal(download.size, bytes.length);
  assert.equal(bytes.length, expected.sizeBytes);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), expected.sha256);
  assert.ok(expected.workspaceRelPath);
  assert.deepEqual(bytes, readFileSync(join(cwd, expected.workspaceRelPath)));
  return bytes;
}

test('every required M3 dependency blocks its own capability, while alternatives stay optional', () => {
  const ready: DependencyProbe = {
    python: '3.12',
    commands: { soffice: true, pdftoppm: true, pdftotext: false, pandoc: true, tesseract: true, pdflatex: true, xelatex: false },
    pythonPackages: { docx: true, lxml: true, pymupdf: true, pypdf: false, pptx: true, pillow: true, reportlab: true },
  };
  // Check the inverse map, not just the global ready flag. A missing
  // renderer can affect several independent operations.
  const affected: Record<string, string[]> = {
    soffice: ['docx', 'xlsx', 'pptx'],
    pdftoppm: ['docx', 'xlsx', 'pptx', 'pdfPreview', 'pdfReadOcr', 'latex'],
    tesseract: ['pdfReadOcr'], pandoc: ['markdown'], pdflatex: ['latex'],
    docx: ['docx'], lxml: ['docx', 'xlsx'], pptx: ['pptx'],
    reportlab: ['pdfPreview'], pymupdf: ['pdfReadOcr'], pillow: ['image'],
  };
  assert.ok(documentRequirements(ready).ready);
  for (const key of ['commands', 'pythonPackages'] as const) {
    for (const [name, required] of Object.entries(ready[key])) {
      if (!required) continue;
      const result = documentRequirements({ ...ready, [key]: { ...ready[key], [name]: false } });
      assert.equal(result.ready, false, name);
      assert.deepEqual(result.missing, [name]);
      assert.deepEqual(result.checks.filter(row => row.missing.length > 0).map(row => row.id), affected[name], name);
    }
  }
});

test('Word revision text, source bytes and table structure survive edit and restart without Office rendering', async t => {
  const { files, base, reopen } = workspace(t);
  const initial = await files.generateDocument({
    ...base, format: 'docx', outputPath: '原文.docx',
    spec: { title: '本地测试', sections: [{ heading: '记录', paragraphs: ['The sample has three items.'],
      table: [['类别', '数量'], ['本地', '3']] }] },
  });
  const original = readFileSync(join(base.cwd, '原文.docx'));
  const edited = await files.editDocument({ ...base, format: 'docx', sourcePath: '原文.docx', outputPath: '修订.docx',
    spec: { author: 'Local review', revisions: [{ oldText: 'three', newText: 'four' }] } });
  assert.notEqual(edited.artifact.sha256, initial.artifact.sha256);
  assert.deepEqual(edited.artifact.previewPages, []);
  const restarted = reopen();
  assert.deepEqual(await verifyDownload(restarted, base.cwd, initial.artifact), original);
  await verifyDownload(restarted, base.cwd, edited.artifact);
  const view = await restarted.readDocument({ sessionId: base.sessionId, cwd: base.cwd, path: '修订.docx' });
  const revisions = view['revisions'] as Array<{ type: string; text: string }>;
  assert.ok(revisions.some(row => row.type === 'delete' && row.text === 'three'));
  assert.ok(revisions.some(row => row.type === 'insert' && row.text === 'four'));
  assert.deepEqual((view['tables'] as string[][][])[0]?.[1], ['本地', '3']);
  assert.deepEqual(readFileSync(join(base.cwd, '原文.docx')), original);
});

test('workbook formulas and chart metadata survive a manager restart without a renderer', async t => {
  const { files, base, reopen } = workspace(t);
  const result = await files.generateDocument({
    ...base, format: 'xlsx', outputPath: '统计.xlsx',
    spec: {
      sheets: [{ name: 'Metrics', rows: [['Quarter', 'Revenue'], ['Q1', 5], ['Q2', 7], ['Total', '=SUM(B2:B3)']] }],
      chart: { title: 'Quarterly Revenue', seriesName: 'Revenue',
        categoriesRange: 'Metrics!$A$2:$A$3', valuesRange: 'Metrics!$B$2:$B$3' },
    },
  });
  assert.deepEqual(result.artifact.previewPages, []);
  const restarted = reopen();
  await verifyDownload(restarted, base.cwd, result.artifact);
  const view = await restarted.readDocument({ sessionId: base.sessionId, cwd: base.cwd, path: '统计.xlsx' });
  const sheets = view['sheets'] as Array<{
    formulas: Array<{ cell: string; formula: string }>; numericStats: Record<string, { sum: number }>;
  }>;
  assert.equal(view['chartCount'], 1);
  assert.equal(sheets[0]?.formulas[0]?.cell, 'B4');
  assert.equal(sheets[0]?.formulas[0]?.formula, '=SUM(B2:B3)');
  assert.equal(sheets[0]?.numericStats['Revenue']?.sum, 12);
});

test('PDF download and its actual rendered PNG survive restart independently of Office and OCR', async t => {
  const { files, base, reopen } = workspace(t);
  const { artifact } = await files.generateDocument({
    ...base, format: 'pdf', outputPath: '报告.pdf', renderPreview: true,
    spec: { title: 'PDF preview', sections: [{ paragraphs: ['Local document'], table: [['A', 'B'], ['C', '42']] }] },
  });
  assert.equal(artifact.previewPages.length, 1, 'ReportLab and pdftoppm must produce a one-page preview');
  const restarted = reopen();
  const bytes = await verifyDownload(restarted, base.cwd, artifact);
  assert.equal(bytes.subarray(0, 5).toString('ascii'), '%PDF-');
  const pdf = await restarted.openArtifactContent(base.cwd, artifact, 'pdf');
  assert.deepEqual(await buffer(pdf.stream), bytes);
  const first = await restarted.openArtifactContent(base.cwd, artifact, 1);
  const page = await buffer(first.stream);
  assert.equal(page.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(page.subarray(12, 16).toString('ascii'), 'IHDR');
  assert.ok(page.readUInt32BE(16) > 100 && page.readUInt32BE(20) > 100);
  assert.equal(page.subarray(-8, -4).toString('ascii'), 'IEND');
});

test('unavailable Word and spreadsheet modules report missing dependencies independently of the positive round-trips', async t => {
  const { files, base } = workspace(t);
  await assert.rejects(files.generateDocument({
    ...base, format: 'docx', outputPath: 'no-module.docx', spec: { title: 'Disabled' },
    workerOptions: { disableDeps: ['docx'] },
  }), { code: 'MISSING_DEPENDENCY' });
  await files.generateDocument({
    ...base, format: 'xlsx', outputPath: 'raw.xlsx',
    spec: { sheets: [{ name: 'Data', rows: [['n'], [1]] }] },
  });
  await assert.rejects(files.readDocument({
    sessionId: base.sessionId, cwd: base.cwd, path: 'raw.xlsx', workerOptions: { disableDeps: ['lxml'] },
  }), { code: 'MISSING_DEPENDENCY' });
});
