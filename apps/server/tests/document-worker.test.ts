import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { executionEnvironment } from '../src/execution/policy.ts';
import { FileArtifactManager, FileProcessingError } from '../src/files/index.ts';
import { documentPythonCommand, runDocWorker } from '../src/files/worker.ts';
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

test('CSV and text return only the requested window with accurate whole-file statistics and line counts', async () => {
  const { workspace } = createTestWorkspace();
  const csv = join(workspace, '数据.csv');
  writeFileSync(csv, '\uFEFFscore,label,unused\r\n10,a,NaN\r\n20,"b\nc",1\r\n30,d,Infinity\r\n');
  const data = await runDocWorker({ op: 'read', path: csv, format: 'csv', offset: 1, limit: 1 }, { workspace });
  assert.deepEqual(data.rows, [['20', 'b\nc', '1']]);
  assert.equal(data.hasMore, true);
  assert.equal(data.rowCount, 3);
  assert.deepEqual(data.numericStats, { score: { count: 3, sum: 60, avg: 20, min: 10, max: 30 } });
  writeFileSync(csv, 'scale\n10000000000000000\n1\n-10000000000000000\n');
  const mixed = await runDocWorker<{ numericStats: { scale: { sum: number } } }>({
    op: 'read', path: csv, format: 'csv', limit: 1,
  }, { workspace });
  assert.equal(mixed.numericStats.scale.sum, 1);
  const text = join(workspace, 'lines.txt');
  writeFileSync(text, 'a\r\n' + 'b'.repeat(49_999) + '\nc\u2028d\r');
  const chunk = await runDocWorker({ op: 'read', path: text, format: 'text', offset: 1, limit: 2 }, { workspace });
  assert.equal(chunk.lineCount, 4);
  assert.equal(chunk.hasMore, true);
  assert.equal(chunk.text, 'b'.repeat(49_999) + '\n');
});

test('oversized UTF-8 document output is rejected without exposing partial JSON or document text', async () => {
  const { workspace } = createTestWorkspace();
  const path = join(workspace, 'oversize.json');
  writeFileSync(path, JSON.stringify(['private-prefix-' + '测'.repeat(2_800_000), 'ok']));
  await assert.rejects(runDocWorker({ op: 'read', path, format: 'json' }, { workspace }),
    (error: unknown) => error instanceof FileProcessingError && error.code === 'FILE_TOO_LARGE' &&
      error.status === 413 && !error.message.includes('private-prefix'));
  const small = await runDocWorker({ op: 'read', path, format: 'json', offset: 1, limit: 1 }, { workspace });
  assert.deepEqual(small.items, ['ok']);
  writeFileSync(path, '[NaN]');
  await assert.rejects(runDocWorker({ op: 'read', path, format: 'json' }, { workspace }), {
    code: 'FILE_CORRUPTED', status: 422,
  });
});

test('XLSX sparse addresses respect grid limits before expansion and row limits preserve full statistics', async () => {
  const { workspace } = createTestWorkspace();
  const path = join(workspace, 'metrics.xlsx');
  const worker = { workspace, disableDeps: ['soffice', 'libreoffice'] };
  await assert.rejects(runDocWorker({
    op: 'generate', format: 'xlsx', outputPath: path, spec: { rows: [Array(16_385).fill(null)] },
  }, worker), { code: 'INVALID_INPUT', status: 400 });
  const read = () => runDocWorker<{
    chartCount: number;
    sheets: Array<{ rowCount: number; hasMore: boolean; rows: unknown[][]; formulas: unknown[]; numericStats: unknown }>;
  }>({ op: 'read', path, format: 'xlsx', limit: 1 }, worker);
  await runDocWorker({
    op: 'generate', format: 'xlsx', outputPath: path,
    spec: {
      sheets: [{ name: 'Metrics', rows: [['Quarter', 'Revenue'], ['Q1', 120], ['Q2', 180], ['Total', '=SUM(B2:B3)']] }],
      chart: {
        title: 'Quarterly Revenue', seriesName: 'Revenue',
        categoriesRange: 'Metrics!$A$2:$A$3', valuesRange: 'Metrics!$B$2:$B$3',
      },
    },
  }, worker);
  const dependencies = await runDocWorker<{ pythonPackages: { lxml: boolean } }>({ op: 'probe' }, worker);
  if (!dependencies.pythonPackages.lxml) {
    await assert.rejects(read(), { code: 'MISSING_DEPENDENCY', detail: { dependency: 'lxml' } });
    return;
  }
  const result = await read();
  assert.equal(result.chartCount, 1);
  const [sheet] = result.sheets;
  assert.ok(sheet);
  assert.deepEqual(sheet.rows, [['Quarter', 'Revenue']]);
  assert.equal(sheet.hasMore, true);
  assert.equal(sheet.rowCount, 4);
  assert.equal((sheet.formulas[0] as { formula: string }).formula, '=SUM(B2:B3)');
  assert.deepEqual(sheet.numericStats, { Revenue: { count: 2, sum: 300, avg: 150, min: 120, max: 180 } });
  const python = documentPythonCommand(workspace);
  const writeRow = (address: string) => execFileSync(python.file, [...python.args, '-c', `
from zipfile import ZipFile
import sys
with ZipFile(sys.argv[1]) as z:
    data = {n: z.read(n) for n in z.namelist()}
with ZipFile(sys.argv[1], 'w') as z:
    for name, body in data.items():
        if name == 'xl/worksheets/sheet1.xml':
            body = ('<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'
                    '<row><c><v>1</v></c><c><v>2</v></c><c r="' + sys.argv[2] + '"><v>3</v></c></row>'
                    '</sheetData></worksheet>')
        z.writestr(name, body)
`, path, address], { windowsHide: true, timeout: 15_000, env: executionEnvironment(process.env) });
  writeRow('XFD1');
  const row = (await read()).sheets[0]?.rows[0];
  assert.equal(row?.length, 16_384);
  assert.deepEqual(row?.slice(0, 2), [1, 2]);
  assert.equal(row?.at(-1), 3);
  for (const invalid of ['XFE1', 'A1048577', 'B0', 'A-1']) {
    writeRow(invalid);
    await assert.rejects(read(), { code: 'FILE_CORRUPTED', status: 422 });
  }
});
