import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import type { Provider, ProviderEvent } from '@helmharness/runtime';
import { createHttpServer } from '../src/http.ts';
import { createHarnessService } from '../src/service.ts';
import { SettingsStore } from '../src/settings.ts';
import { openHarnessStore } from '../src/storage/index.ts';
import { FileArtifactManager, FileProcessingError } from '../src/files/index.ts';
import { documentRequirements } from '../src/files/requirements.ts';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitForIdle(
  service: ReturnType<typeof createHarnessService>,
  sessionId: string,
  autoApprove = true,
  timeoutMs = 30_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const approved = new Set<string>();
  while (Date.now() < deadline) {
    const view = await service.getSession({ sessionId });
    if (autoApprove) {
      for (const req of view.approvals) {
        if (!approved.has(req.approvalId)) {
          approved.add(req.approvalId);
          await service.approve({ approvalId: req.approvalId, decision: 'approve' });
        }
      }
    }
    if (view.activity.kind === 'idle') return;
    await new Promise(r => setTimeout(r, 25));
  }
  throw new Error('Timed out waiting for idle session ' + sessionId);
}

test('M3 acceptance: upload paper DOCX + review notes, generate tracked-changes DOCX and previewable PDF, verify previews & export across restart', async () => {
  const root = makeTempDir('helm-m3-paper-');
  const workspace = join(root, 'ws');
  const dataDir = join(root, 'data');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  // Prepare an initial paper DOCX on disk to simulate user upload
  const seedManager = new FileArtifactManager({ dataDir: join(root, 'seed-data') });
  await seedManager.generateDocument({
    sessionId: 'seed',
    cwd: workspace,
    format: 'docx',
    outputPath: 'seed-paper.docx',
    renderPreview: false,
    spec: {
      title: 'HelmHarness Architecture Study',
      sections: [{
        heading: 'Abstract',
        paragraphs: [
          'The prototype uses an ad-hoc loop for tool calls.',
          'Latency measurements are summarized in Table 1.',
        ],
        table: [
          ['Variant', 'Steps', 'Tokens'],
          ['Direct', '9', '99915'],
          ['CodeMode', '2', '21672'],
        ],
      }],
    },
  }).finally(() => seedManager.close());
  const paperBytes = readFileSync(join(workspace, 'seed-paper.docx'));
  rmSync(join(workspace, 'seed-paper.docx'));

  const reviewMd = '# Reviewer Comments\n\n1. Replace "an ad-hoc loop" with "an explicit state-machine runtime".\n';

  let paperFileId = '';
  let reviewFileId = '';
  let step = 0;

  const provider: Provider = {
    id: 'm3-paper-provider',
    async *stream(): AsyncIterable<ProviderEvent> {
      step += 1;
      if (step === 1) {
        yield {
          type: 'turn',
          message: {
            role: 'assistant',
            content: '',
            reasoning: 'Read uploaded paper and review comments.',
            toolCalls: [
              { id: 'f1', name: 'doc_read', argumentsJson: JSON.stringify({ fileId: paperFileId }) },
              { id: 'f2', name: 'doc_read', argumentsJson: JSON.stringify({ fileId: reviewFileId }) },
            ],
            finishReason: 'tool_calls',
          },
          usage: null,
        };
        return;
      }
      if (step === 2) {
        yield {
          type: 'turn',
          message: {
            role: 'assistant',
            content: '',
            reasoning: 'Produce revised DOCX with tracked changes and summary PDF.',
            toolCalls: [
              {
                id: 'f3',
                name: 'doc_edit',
                argumentsJson: JSON.stringify({
                  format: 'docx',
                  sourceFileId: paperFileId,
                  outputPath: 'deliverables/paper-revised.docx',
                  title: 'Revised Manuscript (Tracked Changes)',
                  changeSummary: 'Applied reviewer revision to Abstract with tracked changes',
                  spec: {
                    author: 'HelmHarness Reviewer',
                    revisions: [{
                      oldText: 'an ad-hoc loop',
                      newText: 'an explicit state-machine runtime',
                    }],
                  },
                }),
              },
              {
                id: 'f4',
                name: 'doc_generate',
                argumentsJson: JSON.stringify({
                  format: 'pdf',
                  outputPath: 'deliverables/paper-revised.pdf',
                  title: 'Revised Manuscript PDF',
                  changeSummary: 'Exported previewable PDF summary with results table',
                  spec: {
                    title: 'HelmHarness Architecture Study (Revised)',
                    sections: [{
                      heading: 'Revised Abstract',
                      paragraphs: ['The prototype uses an explicit state-machine runtime for tool calls.'],
                      table: [
                        ['Variant', 'Steps', 'Tokens'],
                        ['Direct', '9', '99915'],
                        ['CodeMode', '2', '21672'],
                      ],
                    }],
                  },
                }),
              },
            ],
            finishReason: 'tool_calls',
          },
          usage: null,
        };
        return;
      }
      yield {
        type: 'turn',
        message: { role: 'assistant', content: 'Delivered revised DOCX with tracked changes and previewable PDF.', reasoning: '', toolCalls: [], finishReason: 'stop' },
        usage: null,
      };
    },
  };

  let db = await openHarnessStore({ dataDir });
  let service = createHarnessService({
    store: db.store,
    settings: new SettingsStore({ dataDir, environment: {} }),
    dataDir,
    defaultWorkspace: workspace,
    providerFactory: () => provider,
  });
  let app = createHttpServer({ service });

  try {
    const s = await service.createSession({ cwd: workspace, title: 'Paper Revision' });

    // Multi-file upload via REST
    const uploadRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${s.sessionId}/files`,
      headers: { host: '127.0.0.1:4317', 'content-type': 'application/json' },
      payload: {
        items: [
          { kind: 'upload', name: 'paper.docx', dataBase64: paperBytes.toString('base64') },
          { kind: 'upload', name: 'review.md', dataBase64: Buffer.from(reviewMd, 'utf8').toString('base64') },
        ],
      },
    });
    assert.equal(uploadRes.statusCode, 200);
    const uploaded = uploadRes.json().files;
    assert.equal(uploaded.length, 2);
    paperFileId = uploaded[0].fileId;
    reviewFileId = uploaded[1].fileId;

    await service.submit({ sessionId: s.sessionId, requestId: 'rev-1', text: 'Apply reviewer comments with tracked changes and export PDF.' });
    // Four real document operations and two approvals run in sequence. A
    // fresh, isolated LibreOffice profile alone can take over 40s on Windows.
    // Allow one full 90s worker deadline plus the usual 30s for the other steps.
    await waitForIdle(service, s.sessionId, true, 120_000);

    // Check artifacts before restart
    const artRes = await app.inject({
      method: 'GET',
      url: `/api/sessions/${s.sessionId}/artifacts`,
      headers: { host: '127.0.0.1:4317' },
    });
    assert.equal(artRes.statusCode, 200);
    const artifacts = artRes.json().artifacts;
    assert.equal(artifacts.length, 2);

    const docxArt = artifacts.find((a: { format: string }) => a.format === 'docx');
    const pdfArt = artifacts.find((a: { format: string }) => a.format === 'pdf');
    assert.ok(docxArt, 'DOCX artifact must exist');
    assert.ok(pdfArt, 'PDF artifact must exist');

    // Verify DOCX preserves table AND contains real w:del / w:ins tracked changes
    const verifyManager = new FileArtifactManager({ dataDir: join(root, 'verify-data') });
    const readRevised = await verifyManager.readDocument({
      sessionId: 'v',
      cwd: workspace,
      path: 'deliverables/paper-revised.docx',
    }).finally(() => verifyManager.close());
    const revisions = readRevised['revisions'] as Array<{ type: string; text: string; author: string }>;
    assert.ok(revisions.some(r => r.type === 'delete' && r.text === 'an ad-hoc loop'));
    assert.ok(revisions.some(r => r.type === 'insert' && r.text === 'an explicit state-machine runtime'));
    const tables = readRevised['tables'] as string[][][];
    assert.equal(tables.length, 1);
    assert.equal(tables[0]?.[2]?.[0], 'CodeMode');
    assert.ok(pdfArt.previewPages.length >= 1, 'PDF render preview must produce at least 1 PNG page with pdftoppm');
    assert.ok(docxArt.previewPages.length >= 1, 'DOCX Office render preview must produce at least 1 PNG page with soffice and pdftoppm');

    // Restart service and verify uploaded files, artifacts, previews, and download survive!
    await app.close();
    await service.close();
    db.close();

    db = await openHarnessStore({ dataDir });
    service = createHarnessService({
      store: db.store,
      settings: new SettingsStore({ dataDir, environment: {} }),
      dataDir,
      defaultWorkspace: workspace,
      providerFactory: () => provider,
    });
    app = createHttpServer({ service });

    const filesAfter = await app.inject({
      method: 'GET',
      url: `/api/sessions/${s.sessionId}/files`,
      headers: { host: '127.0.0.1:4317' },
    });
    assert.equal(filesAfter.statusCode, 200);
    assert.equal(filesAfter.json().files.length, 2);

    const previewRes = await app.inject({
      method: 'GET',
      url: `/api/sessions/${s.sessionId}/artifacts/${docxArt.artifactId}/preview/1`,
      headers: { host: '127.0.0.1:4317' },
    });
    assert.equal(previewRes.statusCode, 200);
    assert.equal(previewRes.headers['content-type'], 'image/png');
    assert.equal(previewRes.rawPayload.subarray(0, 4).toString('hex'), '89504e47');

    const dlRes = await app.inject({
      method: 'GET',
      url: `/api/sessions/${s.sessionId}/artifacts/${pdfArt.artifactId}/download`,
      headers: { host: '127.0.0.1:4317' },
    });
    assert.equal(dlRes.statusCode, 200);
    assert.equal(dlRes.rawPayload.subarray(0, 5).toString('utf8'), '%PDF-');
  } finally {
    await app.close();
    await service.close();
    db.close();
  }
});

test('M3 acceptance: XLSX formulas+chart, PPTX generate+edit+render, PDF OCR+tables, Image+Markdown+CSV+JSON+LaTeX', async () => {
  const root = makeTempDir('helm-m3-formats-');
  const workspace = join(root, 'ws');
  const dataDir = join(root, 'data');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  const manager = new FileArtifactManager({ dataDir });
  try {
    // 1. Probe dependencies
    const deps = await manager.probeDependencies();
    const { missing } = documentRequirements(deps);
    assert.deepEqual(missing, [], 'Missing M3 dependencies in the document worker: ' + missing.join(', '));

    // 2. XLSX with real formula + embedded chart + Office render preview
    const xlsxGen = await manager.generateDocument({
      sessionId: 's1',
      cwd: workspace,
      format: 'xlsx',
      outputPath: 'report.xlsx',
      spec: {
        sheets: [{
          name: 'Metrics',
          rows: [
            ['Quarter', 'Revenue'],
            ['Q1', 120],
            ['Q2', 180],
            ['Q3', 240],
            ['Total', '=SUM(B2:B4)'],
          ],
        }],
        chart: {
          title: 'Quarterly Revenue',
          seriesName: 'Revenue',
          categoriesRange: 'Metrics!$A$2:$A$4',
          valuesRange: 'Metrics!$B$2:$B$4',
        },
      },
    });
    assert.ok(xlsxGen.artifact.previewPages.length >= 1, 'XLSX should render Office preview PNG');
    const xlsxRead = await manager.readDocument({ sessionId: 's1', cwd: workspace, path: 'report.xlsx' });
    assert.equal(xlsxRead['chartCount'], 1);
    const sheets = xlsxRead['sheets'] as Array<{ formulas: Array<{ cell: string; formula: string }>; numericStats: Record<string, { sum: number }> }>;
    assert.equal(sheets[0]?.formulas[0]?.formula, '=SUM(B2:B4)');
    assert.equal(sheets[0]?.numericStats['Revenue']?.sum, 540);

    // 3. PPTX generate + edit + render
    await manager.generateDocument({
      sessionId: 's1',
      cwd: workspace,
      format: 'pptx',
      outputPath: 'deck.pptx',
      renderPreview: false,
      spec: {
        slides: [{ title: 'Intro', bullets: ['Point A', 'Point B'], notes: 'Speaker note 1' }],
      },
    });
    const pptxEdit = await manager.editDocument({
      sessionId: 's1',
      cwd: workspace,
      format: 'pptx',
      sourcePath: 'deck.pptx',
      outputPath: 'deck-v2.pptx',
      spec: {
        appendSlides: [{ title: 'Conclusion', bullets: ['Summary'] }],
      },
    });
    assert.ok(pptxEdit.artifact.previewPages.length >= 2, 'PPTX should render 2 slide previews');
    const pptxRead = await manager.readDocument({ sessionId: 's1', cwd: workspace, path: 'deck-v2.pptx' });
    assert.equal(pptxRead['slideCount'], 2);

    // 4. PDF table reading + OCR
    await manager.generateDocument({
      sessionId: 's1',
      cwd: workspace,
      format: 'pdf',
      outputPath: 'sample.pdf',
      renderPreview: false,
      spec: {
        title: 'OCR AND TABLE CHECK',
        sections: [{
          heading: 'Numbers',
          paragraphs: ['HELLO OCR TOKEN 2026'],
          table: [['ColA', 'ColB'], ['Row1', '42']],
        }],
      },
    });
    const pdfRead = await manager.readDocument({ sessionId: 's1', cwd: workspace, path: 'sample.pdf', ocr: true, extractTables: true });
    const pages = pdfRead['pages'] as Array<{ text: string; ocrText: string | null; tables: string[][][] }>;
    assert.ok(pages[0]?.text.includes('HELLO OCR TOKEN 2026'));
    assert.ok((pages[0]?.ocrText ?? '').includes('2026'), 'Tesseract OCR should read rendered page text');
    assert.deepEqual(pages[0]?.tables[0], [['ColA', 'ColB'], ['Row1', '42']],
      'PyMuPDF must extract the generated PDF grid, including its header and data cells');

    // 5. Image processing + pasted image upload (reuse real rendered PNG bytes)
    const pngBytes = readFileSync(xlsxGen.artifact.previewPages[0]!);
    const pasted = await manager.uploadFiles({
      sessionId: 's1',
      cwd: workspace,
      items: [{ kind: 'paste', name: 'clip.png', mimeType: 'image/png', dataBase64: pngBytes.toString('base64') }],
    });
    const imgProc = await manager.generateDocument({
      sessionId: 's1',
      cwd: workspace,
      format: 'image_process',
      sourceFileId: pasted[0]!.fileId,
      outputPath: 'resized.png',
      spec: { width: 16, height: 16, grayscale: true },
    });
    assert.equal(imgProc.result['width'], 16);

    // 6. Markdown convert via pandoc + CSV + JSON
    writeFileSync(join(workspace, 'doc.md'), '# Title\n\nHello **world**.\n', 'utf8');
    await manager.generateDocument({
      sessionId: 's1',
      cwd: workspace,
      format: 'markdown_convert',
      sourcePath: 'doc.md',
      outputPath: 'doc.html',
      renderPreview: false,
    });
    assert.ok(readFileSync(join(workspace, 'doc.html'), 'utf8').includes('<strong>world</strong>'));

    writeFileSync(join(workspace, 'data.csv'), 'name,score\na,10\nb,20\n', 'utf8');
    const csvRead = await manager.readDocument({ sessionId: 's1', cwd: workspace, path: 'data.csv' });
    assert.equal((csvRead['numericStats'] as Record<string, { avg: number }>)['score']?.avg, 15);

    writeFileSync(join(workspace, 'meta.json'), JSON.stringify({ project: 'HelmHarness', items: [1, 2, 3] }), 'utf8');
    const jsonRead = await manager.readDocument({ sessionId: 's1', cwd: workspace, path: 'meta.json' });
    assert.equal(jsonRead['rootType'], 'dict');

    // 7. LaTeX compilation -> PDF + preview
    writeFileSync(join(workspace, 'paper.tex'), [
      '\\documentclass{article}',
      '\\begin{document}',
      '\\section{Introduction}',
      'HelmHarness LaTeX compilation test.',
      '\\end{document}',
    ].join('\n'), 'utf8');
    const texRes = await manager.compileLatex({ sessionId: 's1', cwd: workspace, texPath: 'paper.tex' });
    assert.equal(texRes.artifact.format, 'pdf');
    assert.ok(texRes.artifact.previewPages.length >= 1);
  } finally {
    manager.close();
  }
});

test('M3 document gates report missing converters, forbidden paths and corrupt inputs independently of Office', async () => {
  const root = makeTempDir('helm-m3-inputs-');
  const workspace = join(root, 'ws');
  mkdirSync(workspace);
  const manager = new FileArtifactManager({ dataDir: join(root, 'data') });
  try {
    writeFileSync(join(workspace, 'paper.tex'), '\\documentclass{article}');
    writeFileSync(join(workspace, 'readme.md'), '# Report\n');
    await assert.rejects(
      manager.generateDocument({
        sessionId: 's1', cwd: workspace, format: 'markdown_convert', sourcePath: 'readme.md', outputPath: 'readme.html',
        workerOptions: { disableDeps: ['pandoc'] },
      }),
      (error: unknown) => error instanceof FileProcessingError && error.code === 'MISSING_DEPENDENCY'
        && error.detail?.dependency === 'pandoc',
    );
    await assert.rejects(
      () => manager.compileLatex({
        sessionId: 's1',
        cwd: workspace,
        texPath: 'paper.tex',
        workerOptions: { disableDeps: ['pdflatex'] },
      }),
      (err: unknown) => err instanceof FileProcessingError && err.code === 'MISSING_DEPENDENCY',
    );

    await assert.rejects(
      () => manager.uploadFiles({
        sessionId: 's1',
        cwd: workspace,
        items: [{ kind: 'workspace_ref', path: '../escape.txt' }],
      }),
      (err: unknown) => err instanceof FileProcessingError && err.code === 'PATH_FORBIDDEN',
    );

    await assert.rejects(
      () => manager.uploadFiles({
        sessionId: 's1',
        cwd: workspace,
        items: [{ kind: 'upload', name: 'broken.pdf', dataBase64: Buffer.from('not-a-pdf').toString('base64') }],
      }),
      (err: unknown) => err instanceof FileProcessingError && err.code === 'FILE_CORRUPTED',
    );

    await assert.rejects(
      () => manager.uploadFiles({
        sessionId: 's1',
        cwd: workspace,
        items: [{ kind: 'upload', name: 'broken.docx', dataBase64: Buffer.from('not-a-zip').toString('base64') }],
      }),
      (err: unknown) => err instanceof FileProcessingError && err.code === 'FILE_CORRUPTED',
    );
    assert.deepEqual(manager.listArtifacts('s1'), []);
    assert.deepEqual(manager.listFiles('s1'), []);
  } finally {
    manager.close();
  }
});

test('PPTX generation and editing round-trip without invoking the preview renderer', async () => {
  const root = makeTempDir('helm-m3-pptx-');
  const cwd = join(root, 'ws');
  mkdirSync(cwd);
  const manager = new FileArtifactManager({ dataDir: join(root, 'data'), workerOptions: { disableDeps: ['soffice'] } });
  try {
    const input = { sessionId: 's1', cwd, format: 'pptx', renderPreview: false } as const;
    const dependencies = await manager.probeDependencies();
    const generation = manager.generateDocument({
      ...input, outputPath: 'deck.pptx',
      spec: { slides: [{ title: 'Overview', bullets: ['First point'] }] },
    });
    if (!dependencies.pythonPackages.pptx) {
      await assert.rejects(generation, { code: 'MISSING_DEPENDENCY', detail: { dependency: 'python-pptx' } });
      return;
    }
    const initial = await generation;
    const edited = await manager.editDocument({
      ...input, sourcePath: 'deck.pptx', outputPath: 'edited.pptx',
      spec: { appendSlides: [{ title: 'Conclusion', bullets: ['Final point'] }] },
    });
    assert.notEqual(edited.artifact.sha256, initial.artifact.sha256);
    const read = (path: string) => manager.readDocument({ sessionId: 's1', cwd, path });
    assert.equal((await read('deck.pptx')).slideCount, 1);
    assert.equal((await read('edited.pptx')).slideCount, 2);
    assert.deepEqual(edited.artifact.previewPages, []);
  } finally {
    manager.close();
  }
});
