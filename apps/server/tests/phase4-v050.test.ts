import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { createDemoProvider } from '../src/demo-provider.ts';
import { createHttpServer } from '../src/http.ts';
import { createHarnessService } from '../src/service.ts';
import { SettingsStore } from '../src/settings.ts';
import { openHarnessStore } from '../src/storage/index.ts';
import { TaskLog, stripAnsi } from '../src/tools/task-log.ts';
import { buildSessionObservability } from '../src/observability/collector.ts';
import { documentPythonCommand, runDocWorker } from '../src/files/worker.ts';

const dirs: string[] = [];
function tempDir(prefix: string): string {
  const p = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(p);
  return p;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8' }).trim();
}

test('Phase 4: Workspace IDE APIs (save file, SVG preview, grep, git status & diff)', async () => {
  const dataDir = tempDir('hh-p4-data-');
  const workspace = tempDir('hh-p4-ws-');
  git(workspace, 'init', '-b', 'main');
  git(workspace, 'config', 'user.email', 'test@localhost');
  git(workspace, 'config', 'user.name', 'Test');
  writeFileSync(join(workspace, 'app.ts'), 'export const greeting = "hello";\n');
  writeFileSync(join(workspace, 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><circle r="5"/></svg>');
  git(workspace, 'add', '.');
  git(workspace, 'commit', '-m', 'init');

  const opened = await openHarnessStore({ dataDir });
  const settings = new SettingsStore({ dataDir });
  const service = createHarnessService({
    store: opened.store,
    settings,
    dataDir,
    defaultWorkspace: workspace,
    demo: true,
    providerFactory: () => createDemoProvider(),
  });
  const app = createHttpServer({ service });

  try {
    const ses = (await app.inject({
      method: 'POST',
      url: '/api/sessions',
      payload: { cwd: workspace, title: 'IDE Test' },
    })).json() as { sessionId: string };

    // SVG preview includes both text source and safe dataUrl
    const svgRes = await app.inject({
      method: 'GET',
      url: `/api/sessions/${ses.sessionId}/workspace/file?path=logo.svg`,
    });
    assert.equal(svgRes.statusCode, 200);
    const svg = svgRes.json() as { kind: string; language: string; dataUrl?: string; content?: string };
    assert.equal(svg.kind, 'text');
    assert.equal(svg.language, 'xml');
    assert.match(svg.dataUrl ?? '', /^data:image\/svg\+xml;base64,/);

    // Inline save via PUT /workspace/file
    const saveRes = await app.inject({
      method: 'PUT',
      url: `/api/sessions/${ses.sessionId}/workspace/file`,
      payload: { path: 'app.ts', content: 'export const greeting = "world";\n' },
    });
    assert.equal(saveRes.statusCode, 200);
    assert.equal(readFileSync(join(workspace, 'app.ts'), 'utf8'), 'export const greeting = "world";\n');

    // Path traversal denied
    const badSave = await app.inject({
      method: 'PUT',
      url: `/api/sessions/${ses.sessionId}/workspace/file`,
      payload: { path: '../escape.txt', content: 'nope' },
    });
    assert.equal(badSave.statusCode, 403);

    // Content grep
    const grepRes = await app.inject({
      method: 'GET',
      url: `/api/sessions/${ses.sessionId}/workspace/grep?q=greeting`,
    });
    assert.equal(grepRes.statusCode, 200);
    const grepJson = grepRes.json() as { matches: Array<{ path: string; line: number; text: string }> };
    assert.equal(grepJson.matches.length, 1);
    assert.equal(grepJson.matches[0]?.path, 'app.ts');

    // Git status & unified diff
    writeFileSync(join(workspace, 'untracked.txt'), 'brand new\n');
    const gitRes = await app.inject({
      method: 'GET',
      url: `/api/sessions/${ses.sessionId}/workspace/git?path=app.ts`,
    });
    assert.equal(gitRes.statusCode, 200);
    const gitView = gitRes.json() as { isGitRepo: boolean; branch: string; files: Array<{ path: string; status: string }>; diff?: string };
    assert.equal(gitView.isGitRepo, true);
    assert.equal(gitView.branch, 'main');
    assert.ok(gitView.files.some(f => f.path === 'app.ts' && f.status === 'modified'));
    assert.ok(gitView.files.some(f => f.path === 'untracked.txt' && f.status === 'untracked'));
    assert.match(gitView.diff ?? '', /\+export const greeting = "world";/);

    // Session tasks list is empty initially
    const tasksRes = await app.inject({ method: 'GET', url: `/api/sessions/${ses.sessionId}/tasks` });
    assert.equal(tasksRes.statusCode, 200);
    assert.deepEqual((tasksRes.json() as { tasks: unknown[] }).tasks, []);
  } finally {
    await app.close();
    await service.close();
    opened.close();
  }
});

test('Phase 4: TaskLog preserves rolling tail past cap and stripAnsi cleans escape codes', () => {
  const dir = tempDir('hh-p4-log-');
  const budget = { used: 0, limit: 4096 };
  const log = new TaskLog(dir, 'task-tail', 256, budget);
  try {
    for (let i = 0; i < 60; i += 1) {
      log.append(Buffer.from(`\x1b[32mline-${i}-payload\x1b[0m\n`, 'utf8'));
    }
    assert.ok(log.discardedBytes > 0, 'head cap should be exceeded');
    const tail = log.readTail(200);
    assert.match(tail.text, /line-59-payload/);
    assert.equal(stripAnsi('\x1b[31mERROR\x1b[0m ok'), 'ERROR ok');
  } finally {
    log.remove();
  }
});

test('Phase 4: generated PDF preserves Chinese headings, body, table cells and XML metacharacters', async () => {
  const ws = tempDir('hh-p4-doc-');
  const pdfOut = join(ws, 'cjk-report.pdf');
  const gen = await runDocWorker<{ format: string; sizeBytes: number }>({
    op: 'generate',
    format: 'pdf',
    outputPath: pdfOut,
    spec: {
      title: 'HelmHarness 测试报告 <A & B>',
      sections: [{
        heading: '第一部分：A < B & C > D',
        paragraphs: ['这是一段包含中文和特殊符号 <script>&amp; 的段落。'],
        table: [['项目', '状态'], ['中文支持', '通过 <OK>']],
      }],
    },
  });
  assert.equal(gen.format, 'pdf');
  assert.ok(existsSync(pdfOut) && gen.sizeBytes > 100);
  // Read the PDF bytes back. A file signature or a font name alone cannot
  // establish that the original text survived ReportLab's font mapping.
  // A local pypdf install can verify generation independently of the full
  // PyMuPDF + Tesseract acceptance path, which still runs in files.test.ts.
  const python = documentPythonCommand(ws);
  const raw = execFileSync(python.file, [...python.args, '-c', `
import json, sys
try:
    from pypdf import PdfReader
except ImportError:
    try:
        import pymupdf as pdf
    except ImportError:
        import fitz as pdf
    with pdf.open(sys.argv[1]) as document:
        text = document[0].get_text("text")
else:
    text = PdfReader(sys.argv[1]).pages[0].extract_text()
print(json.dumps(text))
`, pdfOut], { encoding: 'utf8', timeout: 30_000 });
  const text: unknown = JSON.parse(raw);
  assert.equal(typeof text, 'string');
  for (const expected of ['测试报告', '<A & B>', '第一部分', 'A < B & C > D', '这是一段包含中文和特殊符号',
    '<script>&amp;', '项目', '状态', '中文支持', '通过 <OK>']) {
    assert.ok(String(text).includes(expected), 'Missing text in generated PDF: ' + expected);
  }
});

test('Phase 4: XLSX with leading-slash worksheet targets is readable', async () => {
  const ws = tempDir('hh-p4-xlsx-');
  // Build an XLSX with leading-slash Target="/xl/worksheets/sheet1.xml" (Excel/LibreOffice style)
  const xlsxOut = join(ws, 'leading-slash.xlsx');
  const python = documentPythonCommand(ws);
  execFileSync(python.file, [...python.args, '-c', `
import zipfile, sys
with zipfile.ZipFile(sys.argv[1], 'w') as z:
    z.writestr('xl/workbook.xml', '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sales" sheetId="1" r:id="rId1"/></sheets></workbook>')
    z.writestr('xl/_rels/workbook.xml.rels', '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="/xl/worksheets/sheet1.xml"/></Relationships>')
    z.writestr('xl/worksheets/sheet1.xml', '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Revenue</t></is></c><c r="B1"><v>420</v></c></row></sheetData></worksheet>')
`, xlsxOut]);
  const readRes = await runDocWorker<{ sheetCount: number; sheets: Array<{ name: string; rows: unknown[][] }> }>({
    op: 'read',
    path: xlsxOut,
    format: 'xlsx',
  });
  assert.equal(readRes.sheetCount, 1);
  assert.equal(readRes.sheets[0]?.name, 'Sales');
  assert.deepEqual(readRes.sheets[0]?.rows, [['Revenue', 420]]);
});

test('Phase 4: Observability computes DeepSeek USD/CNY cost, cache savings, and reasoningTokens', () => {
  const obs = buildSessionObservability({
    sessionId: 'ses-obs',
    events: [
      {
        seq: 1,
        event: {
          type: 'run.status',
          id: 'e1',
          at: 1000,
          sessionId: 'ses-obs',
          runId: 'run-1',
          status: 'running',
          reason: null,
          error: null,
          finishReason: null,
        },
      },
      {
        seq: 2,
        event: {
          type: 'message.assistant',
          id: 'e2',
          at: 2000,
          sessionId: 'ses-obs',
          runId: 'run-1',
          step: 0,
          model: 'deepseek-chat',
          providerId: 'deepseek',
          latencyMs: 800,
          usage: {
            promptTokens: 1_000_000,
            completionTokens: 100_000,
            totalTokens: 1_100_000,
            cachedPromptTokens: 800_000,
            cacheMissPromptTokens: 200_000,
            reasoningTokens: 40_000,
          },
          message: { role: 'assistant', content: 'done', reasoning: '', toolCalls: [], finishReason: 'stop' },
        },
      },
      {
        seq: 3,
        event: {
          type: 'run.status',
          id: 'e3',
          at: 2100,
          sessionId: 'ses-obs',
          runId: 'run-1',
          status: 'completed',
          reason: null,
          error: null,
          finishReason: 'stop',
        },
      },
    ],
    memoryAudit: null,
    lastPipelineReport: null,
    hooks: [],
  });

  assert.equal(obs.totals.providerReasoningTokens, 40_000);
  assert.equal(obs.totals.cacheHitRate, 0.8);
  assert.ok((obs.totals.estimatedCostUsd ?? 0) > 0);
  assert.ok((obs.totals.estimatedCostCny ?? 0) > (obs.totals.estimatedCostUsd ?? 0));
  assert.ok((obs.totals.cacheSavingsUsd ?? 0) > 0);
});
