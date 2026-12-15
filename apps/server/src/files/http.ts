import { createReadStream, existsSync, statSync } from 'node:fs';
import { extname } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ServiceFailure } from '../service-contract.ts';
import type { FileArtifactManagementApi } from './manager.ts';
import { FileProcessingError } from './types.ts';

const SessionParams = z.object({ id: z.string().min(1).max(256) });
const FileParams = z.object({ id: z.string().min(1).max(256), fileId: z.string().min(1).max(256) });
const ArtifactParams = z.object({ id: z.string().min(1).max(256), artifactId: z.string().min(1).max(256) });
const PreviewPageParams = z.object({
  id: z.string().min(1).max(256),
  artifactId: z.string().min(1).max(256),
  page: z.coerce.number().int().min(1).max(50),
});

/** Only non-scripting MIME types may ever be served inline (never text/html or image/svg+xml). */
const SAFE_INLINE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'application/pdf',
  'text/plain',
]);

function contentDisposition(mode: 'inline' | 'attachment', filename: string): string {
  const asciiFallback = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'download';
  const encoded = encodeURIComponent(filename).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${mode}; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

const UploadItemSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.enum(['upload', 'paste']),
    name: z.string().min(1).max(256),
    mimeType: z.string().max(120).optional(),
    dataBase64: z.string().min(1),
  }).strict(),
  z.object({
    kind: z.literal('workspace_ref'),
    path: z.string().min(1).max(4096),
  }).strict(),
]);

const UploadBodySchema = z.object({
  items: z.array(UploadItemSchema).min(1).max(20),
}).strict();

const PublishArtifactBodySchema = z.object({
  path: z.string().min(1).max(4096),
  title: z.string().min(1).max(200).optional(),
  changeSummary: z.string().min(1).max(500).optional(),
  renderPreview: z.boolean().optional(),
}).strict();

export function registerFileRoutes(
  app: FastifyInstance,
  options: {
    readonly manager: FileArtifactManagementApi;
    readonly resolveSessionCwd: (sessionId: string) => Promise<string | null>;
    readonly supportsVision: () => boolean;
    readonly onFilesChanged?: (sessionId: string) => void;
    readonly onArtifactsChanged?: (sessionId: string) => void;
  },
): void {
  const requireCwd = async (sessionId: string): Promise<string> => {
    const cwd = await options.resolveSessionCwd(sessionId);
    if (cwd === null) throw new ServiceFailure('SESSION_NOT_FOUND', 'Session does not exist.', 404);
    return cwd;
  };

  app.get('/api/files/capabilities', async () => {
    const deps = await options.manager.probeDependencies();
    return {
      dependencies: deps,
      modelSupportsVision: options.supportsVision(),
      maxUploadBytes: 25 * 1024 * 1024,
    };
  });

  app.get('/api/sessions/:id/files', async request => {
    const { id } = SessionParams.parse(request.params);
    await requireCwd(id);
    return {
      files: options.manager.listFiles(id),
      modelSupportsVision: options.supportsVision(),
    };
  });

  app.post('/api/sessions/:id/files', async request => {
    const { id } = SessionParams.parse(request.params);
    const cwd = await requireCwd(id);
    const body = UploadBodySchema.parse(request.body);
    const created = await options.manager.uploadFiles({
      sessionId: id,
      cwd,
      items: body.items.map(item => (item.kind === 'workspace_ref'
        ? item
        : {
            kind: item.kind,
            name: item.name,
            dataBase64: item.dataBase64,
            ...(item.mimeType === undefined ? {} : { mimeType: item.mimeType }),
          })),
    });
    options.onFilesChanged?.(id);
    return { files: created };
  });

  app.get('/api/sessions/:id/files/:fileId/content', async (request, reply) => {
    const { id, fileId } = FileParams.parse(request.params);
    await requireCwd(id);
    const record = options.manager.getFile(id, fileId);
    if (record === null || !existsSync(record.storedPath)) {
      throw new FileProcessingError('FILE_NOT_FOUND', 'File not found.', 404);
    }
    const baseMime = record.mimeType.split(';')[0]?.trim().toLowerCase() ?? 'application/octet-stream';
    const allowInline = SAFE_INLINE_MIMES.has(baseMime);
    const servedMime = allowInline ? baseMime : 'application/octet-stream';
    const stat = statSync(record.storedPath);
    reply.header('content-type', servedMime);
    reply.header('content-length', String(stat.size));
    reply.header('content-disposition', contentDisposition(allowInline ? 'inline' : 'attachment', record.originalName));
    reply.header('content-security-policy', "default-src 'none'; sandbox");
    reply.header('x-content-type-options', 'nosniff');
    reply.header('x-frame-options', 'DENY');
    return reply.send(createReadStream(record.storedPath));
  });

  app.delete('/api/sessions/:id/files/:fileId', async request => {
    const { id, fileId } = FileParams.parse(request.params);
    await requireCwd(id);
    const deleted = options.manager.deleteFile(id, fileId);
    if (!deleted) throw new FileProcessingError('FILE_NOT_FOUND', 'File not found.', 404);
    options.onFilesChanged?.(id);
    return { ok: true };
  });

  app.get('/api/sessions/:id/artifacts', async request => {
    const { id } = SessionParams.parse(request.params);
    await requireCwd(id);
    return { artifacts: options.manager.listArtifacts(id) };
  });

  app.post('/api/sessions/:id/artifacts', async request => {
    const { id } = SessionParams.parse(request.params);
    const cwd = await requireCwd(id);
    const body = PublishArtifactBodySchema.parse(request.body);
    const artifact = await options.manager.registerArtifact({
      sessionId: id,
      cwd,
      path: body.path,
      ...(body.title === undefined ? {} : { title: body.title }),
      ...(body.changeSummary === undefined ? {} : { changeSummary: body.changeSummary }),
      ...(body.renderPreview === undefined ? {} : { renderPreview: body.renderPreview }),
    });
    options.onArtifactsChanged?.(id);
    return { artifact };
  });

  app.get('/api/sessions/:id/artifacts/:artifactId/download', async (request, reply) => {
    const { id, artifactId } = ArtifactParams.parse(request.params);
    await requireCwd(id);
    const artifact = options.manager.getArtifact(id, artifactId);
    if (artifact === null || !existsSync(artifact.filePath)) {
      throw new FileProcessingError('FILE_NOT_FOUND', 'Artifact file not found.', 404);
    }
    const stat = statSync(artifact.filePath);
    reply.header('content-type', artifact.mimeType);
    reply.header('content-length', String(stat.size));
    reply.header('content-disposition', contentDisposition('attachment', artifact.fileName));
    reply.header('x-content-type-options', 'nosniff');
    return reply.send(createReadStream(artifact.filePath));
  });

  app.get('/api/sessions/:id/artifacts/:artifactId/preview', async request => {
    const { id, artifactId } = ArtifactParams.parse(request.params);
    await requireCwd(id);
    const artifact = options.manager.getArtifact(id, artifactId);
    if (artifact === null) throw new FileProcessingError('FILE_NOT_FOUND', 'Artifact not found.', 404);
    return {
      artifactId: artifact.artifactId,
      format: artifact.format,
      mimeType: artifact.mimeType,
      pageCount: artifact.previewPages.length,
      hasPdf: artifact.previewPdfPath !== null && existsSync(artifact.previewPdfPath),
      pages: artifact.previewPages.map((_, index) =>
        `/api/sessions/${encodeURIComponent(id)}/artifacts/${encodeURIComponent(artifactId)}/preview/${String(index + 1)}`,
      ),
      pdfUrl: artifact.previewPdfPath !== null && existsSync(artifact.previewPdfPath)
        ? `/api/sessions/${encodeURIComponent(id)}/artifacts/${encodeURIComponent(artifactId)}/preview/pdf`
        : null,
    };
  });

  app.get('/api/sessions/:id/artifacts/:artifactId/preview/pdf', async (request, reply) => {
    const { id, artifactId } = ArtifactParams.parse(request.params);
    await requireCwd(id);
    const artifact = options.manager.getArtifact(id, artifactId);
    if (artifact === null || artifact.previewPdfPath === null || !existsSync(artifact.previewPdfPath)) {
      throw new FileProcessingError('FILE_NOT_FOUND', 'PDF preview is not available for this artifact.', 404);
    }
    const stat = statSync(artifact.previewPdfPath);
    reply.header('content-type', 'application/pdf');
    reply.header('content-length', String(stat.size));
    reply.header('content-disposition', contentDisposition('inline', `${artifact.fileName}.pdf`));
    reply.header('content-security-policy', "default-src 'none'; sandbox");
    reply.header('x-content-type-options', 'nosniff');
    return reply.send(createReadStream(artifact.previewPdfPath));
  });

  app.get('/api/sessions/:id/artifacts/:artifactId/preview/:page', async (request, reply) => {
    const { id, artifactId, page } = PreviewPageParams.parse(request.params);
    await requireCwd(id);
    const artifact = options.manager.getArtifact(id, artifactId);
    const imgPath = artifact?.previewPages[page - 1];
    if (imgPath === undefined || !existsSync(imgPath)) {
      throw new FileProcessingError('FILE_NOT_FOUND', 'Preview page not found.', 404);
    }
    const ext = extname(imgPath).toLowerCase();
    const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg'
      : ext === '.webp' ? 'image/webp'
      : ext === '.gif' ? 'image/gif'
      : 'image/png';
    const stat = statSync(imgPath);
    reply.header('content-type', mime);
    reply.header('content-length', String(stat.size));
    reply.header('x-content-type-options', 'nosniff');
    return reply.send(createReadStream(imgPath));
  });
}
