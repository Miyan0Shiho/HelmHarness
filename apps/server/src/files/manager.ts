import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, unlinkSync, type BigIntStats } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { writeAtomicFile } from '../atomic-file.ts';
import { PathGuard } from '../tools/path-guard.ts';
import { deleteSessionFiles, discardUnregisteredPreview } from './cleanup.ts';
import {
  StoredFilePaths, artifactUsesWorkspace, contentFile, contentVersion, openContent, openRegisteredContent, sameFile,
  type ArtifactContent, type OpenContent,
} from './content.ts';
import { FilesStore } from './store.ts';
import { buildDocument, latexOutputPath, type DocumentApproval } from './output.ts';
import { runDocWorker, type WorkerCallOptions } from './worker.ts';
import {
  FileProcessingError,
  type DependencyProbe,
  type DocumentFormat,
  type FileInputSource,
  type SessionArtifactRecord,
  type SessionFileRecord,
} from './types.ts';

export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

export function inferFormatFromName(name: string): DocumentFormat {
  const ext = extname(name).toLowerCase().replace(/^\./u, '');
  switch (ext) {
    case 'pdf': return 'pdf';
    case 'docx': return 'docx';
    case 'xlsx': return 'xlsx';
    case 'pptx': return 'pptx';
    case 'png': case 'jpg': case 'jpeg': case 'webp': case 'gif': return 'image';
    case 'md': case 'markdown': return 'markdown';
    case 'csv': case 'tsv': return 'csv';
    case 'json': return 'json';
    case 'tex': case 'latex': return 'latex';
    case 'txt': return 'text';
    default: return 'unknown';
  }
}

export function inferMimeType(name: string, provided?: string): string {
  if (provided && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(provided)) return provided;
  const ext = extname(name).toLowerCase();
  const map: Record<string, string> = {
    '.pdf': 'application/pdf',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.md': 'text/markdown',
    '.csv': 'text/csv',
    '.tsv': 'text/tab-separated-values',
    '.json': 'application/json',
    '.tex': 'application/x-tex',
    '.txt': 'text/plain',
    '.html': 'text/html',
  };
  return map[ext] ?? 'application/octet-stream';
}

function sanitizeFileName(raw: string): string {
  const base = basename(raw.replaceAll('\\', '/')).replace(/[^\w.\-\u4e00-\u9fff ]+/gu, '_').trim();
  // Keep the UUID prefix and suffix within a portable byte budget even for
  // CJK names. Discarding a real extension would bypass its format checks.
  const trimmed = base.replace(/[. ]+$/u, '');
  const suffix = extname(trimmed);
  const ext = Buffer.byteLength(suffix) <= 32 ? suffix : '';
  let remaining = 180 - Buffer.byteLength(ext);
  let stem = '';
  for (const letter of trimmed.slice(0, trimmed.length - ext.length)) {
    remaining -= Buffer.byteLength(letter);
    if (remaining < 0) break;
    stem += letter;
  }
  return (stem + ext).replace(/[. ]+$/u, '') || 'file.bin';
}

function decodeUpload(value: string): Buffer {
  const raw = value.trim().replace(/^data:[^,]*;base64,/iu, '').replace(/[\t\r\n ]/gu, '')
    .replaceAll('-', '+').replaceAll('_', '/');
  const tooLarge = (): never => {
    throw new FileProcessingError('FILE_TOO_LARGE', 'Uploaded file exceeds ' + String(MAX_UPLOAD_BYTES) + ' byte limit.', 413);
  };
  if (raw.length > Math.ceil(MAX_UPLOAD_BYTES / 3) * 4) tooLarge();
  const data = Buffer.from(raw, 'base64');
  if (data.length > MAX_UPLOAD_BYTES) tooLarge();
  // Buffer.from silently ignores non-alphabet bytes and malformed padding.
  const canonical = data.toString('base64');
  if (raw !== canonical && raw !== canonical.replaceAll('=', '')) {
    throw new FileProcessingError('FILE_CORRUPTED', 'Invalid base64 attachment encoding.', 422);
  }
  return data;
}

/** Magic-byte sanity check so malformed binary uploads are caught immediately. */
function validateMagicBytes(format: DocumentFormat, data: Buffer): void {
  if (data.byteLength === 0) {
    throw new FileProcessingError('FILE_CORRUPTED', 'Uploaded file is empty (0 bytes).', 422);
  }
  if (format === 'pdf' && !data.subarray(0, 5).equals(Buffer.from('%PDF-'))) {
    throw new FileProcessingError('FILE_CORRUPTED', 'File does not have a valid %PDF- header.', 422);
  }
  if ((format === 'docx' || format === 'xlsx' || format === 'pptx') && !(data[0] === 0x50 && data[1] === 0x4b)) {
    throw new FileProcessingError('FILE_CORRUPTED', `File is not a valid ZIP/OOXML ${format.toUpperCase()} archive.`, 422);
  }
  if (format === 'json') {
    try { JSON.parse(data.toString('utf8')); }
    catch { throw new FileProcessingError('FILE_CORRUPTED', 'File contains invalid JSON.', 422); }
  }
}

export interface FileArtifactManagementApi {
  probeDependencies(options?: WorkerCallOptions): Promise<DependencyProbe>;
  listFiles(sessionId: string): SessionFileRecord[];
  getFile(sessionId: string, fileId: string): SessionFileRecord | null;
  openFileContent(cwd: string, record: SessionFileRecord): OpenContent;
  uploadFiles(input: {
    readonly sessionId: string;
    readonly cwd: string;
    readonly items: readonly (
      | { readonly kind: 'upload' | 'paste'; readonly name: string; readonly mimeType?: string; readonly dataBase64: string }
      | { readonly kind: 'workspace_ref'; readonly path: string }
    )[];
  }): Promise<SessionFileRecord[]>;
  deleteFile(sessionId: string, fileId: string): boolean;
  deleteSession(sessionId: string): void;
  listArtifacts(sessionId: string): SessionArtifactRecord[];
  getArtifact(sessionId: string, artifactId: string): SessionArtifactRecord | null;
  openArtifactContent(cwd: string, record: SessionArtifactRecord, part: ArtifactContent): Promise<OpenContent>;
  hasPdfPreview(cwd: string, record: SessionArtifactRecord): Promise<boolean>;
  registerArtifact(input: {
    readonly sessionId: string;
    readonly cwd: string;
    readonly runId?: string | null;
    readonly toolCallId?: string | null;
    readonly path: string;
    readonly title?: string;
    readonly changeSummary?: string;
    readonly renderPreview?: boolean;
    readonly workerOptions?: WorkerCallOptions;
  }): Promise<SessionArtifactRecord>;
}

export class FileArtifactManager implements FileArtifactManagementApi {
  readonly #dataDir: string;
  readonly #paths: StoredFilePaths;
  readonly #store: FilesStore;
  readonly #protectedPaths: readonly string[];
  readonly #workerOptions: WorkerCallOptions;
  readonly #deleted = new Set<string>();
  readonly #shutdown = new AbortController();
  readonly #previews = new Map<string, Set<AbortController>>();

  constructor(options: {
    readonly dataDir: string;
    readonly protectedPaths?: readonly string[];
    readonly workerOptions?: WorkerCallOptions;
  }) {
    this.#dataDir = resolve(options.dataDir);
    mkdirSync(this.#dataDir, { recursive: true, mode: 0o700 });
    this.#protectedPaths = [this.#dataDir, ...(options.protectedPaths ?? [])];
    this.#store = new FilesStore(this.#dataDir);
    try {
      this.#paths = new StoredFilePaths(this.#dataDir, this.#protectedPaths, this.#store);
      this.#paths.directory(['uploads'], 'create');
      this.#paths.directory(['artifacts', 'files'], 'create');
    } catch (error) {
      this.#store.close();
      throw error;
    }
    this.#workerOptions = options.workerOptions ?? {};
  }

  #guard(cwd: string): PathGuard {
    return new PathGuard(cwd, this.#protectedPaths);
  }

  #mergeWorkerOptions(extra?: WorkerCallOptions, workspace?: string): WorkerCallOptions {
    const options = { ...this.#workerOptions, ...extra };
    const signal = options.signal ? AbortSignal.any([options.signal, this.#shutdown.signal]) : this.#shutdown.signal;
    return { ...options, signal, ...(workspace ? { workspace } : {}) };
  }

  async probeDependencies(options?: WorkerCallOptions): Promise<DependencyProbe> {
    return runDocWorker<DependencyProbe>({ op: 'probe' }, this.#mergeWorkerOptions(options));
  }

  listFiles(sessionId: string): SessionFileRecord[] {
    return this.#store.listFiles(sessionId);
  }

  getFile(sessionId: string, fileId: string): SessionFileRecord | null {
    return this.#store.getFile(sessionId, fileId);
  }

  openFileContent(cwd: string, record: SessionFileRecord): OpenContent {
    return openContent(() => this.#paths.file(cwd, record), MAX_UPLOAD_BYTES);
  }

  async readAttachment(cwd: string, record: SessionFileRecord, maxBytes: number): Promise<Buffer | null> {
    let opened: OpenContent;
    try {
      opened = openContent(() => this.#paths.file(cwd, record), Math.min(MAX_UPLOAD_BYTES, maxBytes));
    } catch (error) {
      if (error instanceof FileProcessingError && error.code === 'FILE_TOO_LARGE') return null;
      throw error;
    }
    const { stream, size } = opened;
    if (size === 0) return null;
    const data = await buffer(stream);
    if (data.length !== size) throw new FileProcessingError('FILE_CHANGED', 'Attachment changed while reading.', 409);
    return data;
  }

  async openArtifactContent(cwd: string, record: SessionArtifactRecord, part: ArtifactContent): Promise<OpenContent> {
    const resolvePath = () => {
      this.#assertActive(record.sessionId);
      return this.#paths.artifact(cwd, record, part);
    };
    return artifactUsesWorkspace(record, part) ? openRegisteredContent(resolvePath, record) : openContent(resolvePath);
  }

  async hasPdfPreview(cwd: string, record: SessionArtifactRecord): Promise<boolean> {
    if (record.previewPdfPath === null) return false;
    try {
      const preview = await this.openArtifactContent(cwd, record, 'pdf');
      preview.stream.destroy();
      return true;
    } catch (error) {
      if (error instanceof FileProcessingError && (error.code === 'FILE_NOT_FOUND' || error.code === 'FILE_CHANGED')) return false;
      throw error;
    }
  }

  deleteFile(sessionId: string, fileId: string): boolean {
    const existing = this.#store.getFile(sessionId, fileId);
    if (existing === null) return false;
    if (existing.source !== 'workspace_ref') {
      try {
        const target = this.#paths.upload(existing);
        contentFile(target);
        unlinkSync(target);
      } catch (error) {
        if (!(error instanceof FileProcessingError && error.code === 'FILE_NOT_FOUND')) throw error;
      }
    }
    return this.#store.deleteFile(sessionId, fileId);
  }

  deleteSession(sessionId: string): void {
    // Do not let in-flight reads or preview workers reinsert a deleted session.
    this.#deleted.add(sessionId);
    for (const preview of this.#previews.get(sessionId) ?? []) preview.abort();
    deleteSessionFiles(this.#store, this.#paths, sessionId);
  }

  #assertActive(sessionId: string): void {
    if (this.#shutdown.signal.aborted) {
      throw new FileProcessingError('FILES_CLOSED', 'File processing is closed.', 503);
    }
    if (this.#deleted.has(sessionId)) {
      throw new FileProcessingError('SESSION_NOT_FOUND', 'This session no longer exists.', 404);
    }
  }

  async uploadFiles(input: {
    readonly sessionId: string;
    readonly cwd: string;
    readonly items: readonly (
      | { readonly kind: 'upload' | 'paste'; readonly name: string; readonly mimeType?: string; readonly dataBase64: string }
      | { readonly kind: 'workspace_ref'; readonly path: string }
    )[];
  }): Promise<SessionFileRecord[]> {
    const guard = this.#guard(input.cwd);
    const created: SessionFileRecord[] = [];
    const uploads = new Map<string, Buffer>();
    const references = new Map<string, BigIntStats>();

    for (const item of input.items) {
      this.#assertActive(input.sessionId);
      const fileId = randomUUID();
      if (item.kind === 'workspace_ref') {
        let canonical: string;
        try {
          canonical = guard.resolve(item.path);
        } catch (err) {
          throw new FileProcessingError('PATH_FORBIDDEN', err instanceof Error ? err.message : 'Workspace path is not allowed.', 403);
        }
        const relative = guard.relativePath(canonical);
        const snapshot = contentFile(canonical, MAX_UPLOAD_BYTES);
        const opened = openContent(() => this.#paths.reference(input.cwd, canonical, relative), MAX_UPLOAD_BYTES);
        const data = await buffer(opened.stream);
        this.#assertActive(input.sessionId);
        if (data.length !== opened.size) throw new FileProcessingError('FILE_CHANGED', 'Reference changed while reading.', 409);
        references.set(fileId, snapshot);
        const name = basename(canonical);
        const format = inferFormatFromName(name);
        validateMagicBytes(format, data);
        const record: SessionFileRecord = {
          fileId,
          sessionId: input.sessionId,
          source: 'workspace_ref',
          originalName: name,
          storedPath: canonical,
          workspaceRelPath: guard.relativePath(canonical),
          mimeType: inferMimeType(name),
          format,
          sizeBytes: data.byteLength,
          sha256: createHash('sha256').update(data).digest('hex'),
          createdAt: Date.now(),
        };
        created.push(record);
        continue;
      }

      const data = decodeUpload(item.dataBase64);
      const safeName = sanitizeFileName(item.name);
      const format = inferFormatFromName(safeName);
      validateMagicBytes(format, data);

      const storedPath = join(this.#dataDir, 'uploads', input.sessionId, `${fileId}-${safeName}`);
      uploads.set(fileId, data);

      const record: SessionFileRecord = {
        fileId,
        sessionId: input.sessionId,
        source: item.kind as FileInputSource,
        originalName: safeName,
        storedPath,
        workspaceRelPath: null,
        mimeType: inferMimeType(safeName, item.mimeType),
        format,
        sizeBytes: data.byteLength,
        sha256: createHash('sha256').update(data).digest('hex'),
        createdAt: Date.now(),
      };
      created.push(record);
    }

    // All asynchronous reads and input validation finish before publication.
    // No competing JS request can observe a partially inserted batch.
    this.#assertActive(input.sessionId);
    const published = new Map<SessionFileRecord, BigIntStats>();
    try {
      if (uploads.size) this.#paths.managed('upload', input.sessionId, input.sessionId, true);
      for (const record of created) {
        const data = uploads.get(record.fileId);
        if (data === undefined) continue;
        const validateCurrent = (): void => {
          if (lstatSync(this.#paths.upload(record), { throwIfNoEntry: false })) {
            throw new FileProcessingError('FILE_CHANGED', 'An attachment destination already exists.', 409);
          }
        };
        validateCurrent();
        writeAtomicFile(record.storedPath, data, { validateCurrent });
        published.set(record, contentFile(record.storedPath));
      }
      for (const record of created) {
        const prior = references.get(record.fileId) ?? published.get(record);
        if (!prior || !sameFile(prior, contentFile(this.#paths.file(input.cwd, record), MAX_UPLOAD_BYTES))) {
          throw new FileProcessingError('FILE_CHANGED', 'Attachment changed while validating the batch.', 409);
        }
      }
      this.#store.insertFiles(created);
      return created;
    } catch (error) {
      let incomplete = false;
      for (const [record, prior] of published) {
        try {
          const path = this.#paths.upload(record);
          if (sameFile(prior, contentFile(path))) unlinkSync(path);
          else incomplete = true;
        } catch { incomplete = true; }
      }
      if (incomplete) {
        throw new FileProcessingError('UPLOAD_CLEANUP_FAILED', 'Could not safely remove all failed upload copies.', 500);
      }
      throw error;
    }
  }

  /** Resolve a target that may be either an uploaded `fileId` or a workspace-relative `path`. */
  resolveReadableTarget(input: {
    readonly sessionId: string;
    readonly cwd: string;
    readonly fileId?: string;
    readonly path?: string;
  }): { readonly absolutePath: string; readonly format: DocumentFormat; readonly displayName: string } {
    if (input.fileId) {
      const rec = this.#store.getFile(input.sessionId, input.fileId);
      if (rec === null) {
        throw new FileProcessingError('FILE_NOT_FOUND', `Uploaded file "${input.fileId}" was not found in this session.`, 404);
      }
      const absolutePath = this.#paths.file(input.cwd, rec);
      contentFile(absolutePath, MAX_UPLOAD_BYTES);
      return { absolutePath, format: rec.format, displayName: rec.originalName };
    }
    if (!input.path) {
      throw new FileProcessingError('INVALID_INPUT', 'Either fileId or path must be provided.', 400);
    }
    const guard = this.#guard(input.cwd);
    const canonical = guard.resolve(input.path);
    contentFile(canonical);
    return {
      absolutePath: canonical,
      format: inferFormatFromName(canonical),
      displayName: guard.relativePath(canonical),
    };
  }

  resolveWritableTarget(cwd: string, relPath: string): { readonly absolutePath: string; readonly workspaceRelPath: string } {
    const guard = this.#guard(cwd);
    const canonical = guard.resolve(relPath);
    if (lstatSync(canonical, { throwIfNoEntry: false })) contentFile(canonical);
    return { absolutePath: canonical, workspaceRelPath: guard.relativePath(canonical) };
  }

  async inspectDocument(input: {
    readonly sessionId: string;
    readonly cwd: string;
    readonly fileId?: string;
    readonly path?: string;
    readonly workerOptions?: WorkerCallOptions;
  }): Promise<Record<string, unknown>> {
    const target = this.resolveReadableTarget(input);
    const data = await runDocWorker<Record<string, unknown>>(
      { op: 'inspect', path: target.absolutePath, format: target.format },
      this.#mergeWorkerOptions(input.workerOptions, input.cwd),
    );
    return { target: target.displayName, ...data };
  }

  async readDocument(input: {
    readonly sessionId: string;
    readonly cwd: string;
    readonly fileId?: string;
    readonly path?: string;
    readonly pageStart?: number;
    readonly pageEnd?: number;
    readonly offset?: number;
    readonly limit?: number;
    readonly sheet?: string;
    readonly ocr?: boolean;
    readonly extractTables?: boolean;
    readonly workerOptions?: WorkerCallOptions;
  }): Promise<Record<string, unknown>> {
    const target = this.resolveReadableTarget(input);
    const data = await runDocWorker<Record<string, unknown>>(
      {
        op: 'read',
        path: target.absolutePath,
        format: target.format,
        ...(input.pageStart === undefined ? {} : { pageStart: input.pageStart }),
        ...(input.pageEnd === undefined ? {} : { pageEnd: input.pageEnd }),
        ...(input.offset === undefined ? {} : { offset: input.offset }),
        ...(input.limit === undefined ? {} : { limit: input.limit }),
        ...(input.sheet === undefined ? {} : { sheet: input.sheet }),
        ...(input.ocr === undefined ? {} : { ocr: input.ocr }),
        ...(input.extractTables === undefined ? {} : { extractTables: input.extractTables }),
      },
      this.#mergeWorkerOptions(input.workerOptions, input.cwd),
    );
    return { target: target.displayName, ...data };
  }

  async generateDocument(input: {
    readonly approval?: DocumentApproval;
    readonly sessionId: string;
    readonly cwd: string;
    readonly runId?: string | null;
    readonly toolCallId?: string | null;
    readonly format: 'pdf' | 'docx' | 'xlsx' | 'pptx' | 'markdown_convert' | 'image_process';
    readonly outputPath: string;
    readonly sourceFileId?: string;
    readonly sourcePath?: string;
    readonly spec?: Record<string, unknown>;
    readonly title?: string;
    readonly changeSummary?: string;
    readonly renderPreview?: boolean;
    readonly workerOptions?: WorkerCallOptions;
  }): Promise<{ readonly result: Record<string, unknown>; readonly artifact: SessionArtifactRecord }> {
    const out = this.resolveWritableTarget(input.cwd, input.outputPath);
    let sourceAbsolute: string | undefined;
    if (input.sourceFileId || input.sourcePath) {
      sourceAbsolute = this.resolveReadableTarget({
        sessionId: input.sessionId,
        cwd: input.cwd,
        ...(input.sourceFileId === undefined ? {} : { fileId: input.sourceFileId }),
        ...(input.sourcePath === undefined ? {} : { path: input.sourcePath }),
      }).absolutePath;
    }

    const result = await buildDocument({
      paths: this.#paths, cwd: input.cwd, target: out, approval: input.approval, source: sourceAbsolute,
      assertActive: () => this.#assertActive(input.sessionId),
      produce: outputPath => runDocWorker({
        op: 'generate', format: input.format, outputPath,
        ...(sourceAbsolute === undefined ? {} : { sourcePath: sourceAbsolute }),
        spec: input.spec ?? {},
      }, this.#mergeWorkerOptions(input.workerOptions, input.cwd)),
    });

    const artifact = await this.registerArtifact({
      approval: input.approval,
      sessionId: input.sessionId,
      cwd: input.cwd,
      runId: input.runId ?? null,
      toolCallId: input.toolCallId ?? null,
      path: out.workspaceRelPath,
      title: input.title ?? basename(out.workspaceRelPath),
      changeSummary: input.changeSummary ?? `Generated ${input.format} document at ${out.workspaceRelPath}`,
      renderPreview: input.renderPreview ?? true,
      ...(input.workerOptions === undefined ? {} : { workerOptions: input.workerOptions }),
    });

    return { result, artifact };
  }

  async editDocument(input: {
    readonly approval?: DocumentApproval;
    readonly sessionId: string;
    readonly cwd: string;
    readonly runId?: string | null;
    readonly toolCallId?: string | null;
    readonly format: 'docx' | 'pptx';
    readonly sourceFileId?: string;
    readonly sourcePath?: string;
    readonly outputPath: string;
    readonly spec: Record<string, unknown>;
    readonly title?: string;
    readonly changeSummary?: string;
    readonly renderPreview?: boolean;
    readonly workerOptions?: WorkerCallOptions;
  }): Promise<{ readonly result: Record<string, unknown>; readonly artifact: SessionArtifactRecord }> {
    const src = this.resolveReadableTarget({
      sessionId: input.sessionId,
      cwd: input.cwd,
      ...(input.sourceFileId === undefined ? {} : { fileId: input.sourceFileId }),
      ...(input.sourcePath === undefined ? {} : { path: input.sourcePath }),
    });
    const out = this.resolveWritableTarget(input.cwd, input.outputPath);

    const result = await buildDocument({
      paths: this.#paths, cwd: input.cwd, target: out, approval: input.approval, source: src.absolutePath,
      assertActive: () => this.#assertActive(input.sessionId),
      produce: outputPath => runDocWorker({
        op: 'edit', format: input.format, sourcePath: src.absolutePath, outputPath, spec: input.spec,
      }, this.#mergeWorkerOptions(input.workerOptions, input.cwd)),
    });

    const artifact = await this.registerArtifact({
      approval: input.approval,
      sessionId: input.sessionId,
      cwd: input.cwd,
      runId: input.runId ?? null,
      toolCallId: input.toolCallId ?? null,
      path: out.workspaceRelPath,
      title: input.title ?? basename(out.workspaceRelPath),
      changeSummary: input.changeSummary ?? `Edited ${input.format} from ${src.displayName} -> ${out.workspaceRelPath}`,
      renderPreview: input.renderPreview ?? true,
      ...(input.workerOptions === undefined ? {} : { workerOptions: input.workerOptions }),
    });

    return { result, artifact };
  }

  async compileLatex(input: {
    readonly approval?: DocumentApproval;
    readonly sessionId: string;
    readonly cwd: string;
    readonly runId?: string | null;
    readonly toolCallId?: string | null;
    readonly texPath: string;
    readonly outputPdfPath?: string;
    readonly engine?: 'pdflatex' | 'xelatex';
    readonly title?: string;
    readonly workerOptions?: WorkerCallOptions;
  }): Promise<{ readonly result: Record<string, unknown>; readonly artifact: SessionArtifactRecord }> {
    const src = this.resolveReadableTarget({ sessionId: input.sessionId, cwd: input.cwd, path: input.texPath });
    const out = this.resolveWritableTarget(input.cwd, latexOutputPath(input));
    if (out.absolutePath === src.absolutePath) {
      throw new FileProcessingError('INVALID_INPUT', 'The PDF output must differ from the source document.', 400);
    }
    const result = await buildDocument({
      paths: this.#paths, cwd: input.cwd, target: out, texSource: src.absolutePath, approval: input.approval,
      assertActive: () => this.#assertActive(input.sessionId),
      produce: (_, outDir) => runDocWorker({
        op: 'compile_latex', texPath: src.absolutePath, outDir, engine: input.engine ?? 'pdflatex',
      }, this.#mergeWorkerOptions(input.workerOptions, input.cwd)),
    });

    const artifact = await this.registerArtifact({
      approval: input.approval,
      sessionId: input.sessionId,
      cwd: input.cwd,
      runId: input.runId ?? null,
      toolCallId: input.toolCallId ?? null,
      path: out.workspaceRelPath,
      title: input.title ?? basename(out.workspaceRelPath),
      changeSummary: `Compiled LaTeX ${src.displayName} with ${input.engine ?? 'pdflatex'}`,
      renderPreview: true,
      ...(input.workerOptions === undefined ? {} : { workerOptions: input.workerOptions }),
    });

    return { result, artifact };
  }

  hasWorkspaceArtifact(absolutePath: string): boolean {
    return this.#store.hasWorkspaceArtifact(absolutePath);
  }

  listArtifacts(sessionId: string): SessionArtifactRecord[] {
    return this.#store.listArtifacts(sessionId);
  }

  getArtifact(sessionId: string, artifactId: string): SessionArtifactRecord | null {
    return this.#store.getArtifact(sessionId, artifactId);
  }

  async registerArtifact(input: {
    readonly approval?: DocumentApproval | undefined;
    readonly sessionId: string;
    readonly cwd: string;
    readonly runId?: string | null;
    readonly toolCallId?: string | null;
    readonly path: string;
    readonly title?: string;
    readonly changeSummary?: string;
    readonly renderPreview?: boolean;
    readonly workerOptions?: WorkerCallOptions;
  }): Promise<SessionArtifactRecord> {
    this.#assertActive(input.sessionId);
    const guard = this.#guard(input.cwd);
    let canonical: string;
    try {
      canonical = guard.resolve(input.path);
    } catch (err) {
      throw new FileProcessingError('PATH_FORBIDDEN', err instanceof Error ? err.message : 'Artifact path is outside workspace.', 403);
    }
    const relative = guard.relativePath(canonical);
    const resolveArtifact = () => this.#paths.reference(input.cwd, canonical, relative);
    const { file, bytes, sha256 } = await contentVersion(resolveArtifact);
    this.#assertActive(input.sessionId);
    if (input.approval) {
      const written = input.approval.mutation.published.get(canonical);
      if (!written || createHash('sha256').update(written).digest('hex') !== sha256) {
        throw new FileProcessingError('FILE_CHANGED', 'The published document changed before registration.', 409);
      }
    }
    const fileName = basename(canonical);
    const format = inferFormatFromName(fileName);
    const artifactId = randomUUID();
    let previewPages: string[] = [];
    let previewPdfPath: string | null = format === 'pdf' ? canonical : null;

    if ((input.renderPreview ?? true) && (format === 'pdf' || format === 'docx' || format === 'xlsx' || format === 'pptx' || format === 'image')) {
      const previewDir = this.#paths.managed('preview', artifactId, input.sessionId, true);
      const pending = this.#previews.get(input.sessionId) ?? new Set<AbortController>();
      const preview = new AbortController();
      pending.add(preview);
      this.#previews.set(input.sessionId, pending);
      try {
        const options = this.#mergeWorkerOptions(input.workerOptions, input.cwd);
        const signal = options.signal ? AbortSignal.any([options.signal, preview.signal]) : preview.signal;
        const rendered = await runDocWorker<{ previewPages?: string[]; pdfPath?: string | null }>(
          { op: 'render_preview', path: canonical, outDir: previewDir, maxPages: 5 },
          { ...options, signal },
        );
        previewPages = rendered.previewPages ?? [];
        previewPdfPath = rendered.pdfPath ?? previewPdfPath;
      } catch {
        // Preview rendering failure does not discard the generated file itself;
        // missing preview is recorded honestly as empty previewPages.
      } finally {
        pending.delete(preview);
        if (pending.size === 0) this.#previews.delete(input.sessionId);
      }
    }

    const record: SessionArtifactRecord = {
      artifactId,
      sessionId: input.sessionId,
      runId: input.runId ?? null,
      toolCallId: input.toolCallId ?? null,
      title: input.title?.trim() || fileName,
      fileName,
      format,
      mimeType: inferMimeType(fileName),
      filePath: canonical,
      workspaceRelPath: guard.relativePath(canonical),
      sizeBytes: bytes,
      sha256,
      changeSummary: input.changeSummary?.trim() || `Published ${fileName}`,
      previewPages,
      previewPdfPath,
      createdAt: Date.now(),
    };
    try {
      this.#assertActive(input.sessionId);
      if (!sameFile(file, contentFile(resolveArtifact()))) {
        throw new FileProcessingError('FILE_CHANGED', 'The document changed while generating a preview.', 409);
      }
    } catch (error) {
      try { discardUnregisteredPreview(this.#paths, input.cwd, record); } catch { /* Keep ambiguous files for review. */ }
      throw error;
    }
    this.#store.insertArtifact(record);
    return record;
  }

  close(): void {
    if (this.#shutdown.signal.aborted) return;
    this.#shutdown.abort();
    this.#store.close();
  }
}
