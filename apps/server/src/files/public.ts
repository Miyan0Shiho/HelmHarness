import type { SessionArtifactRecord, SessionFileRecord } from './types.ts';

/** Disk locations are an implementation detail. UI clients read content
 * through session-scoped routes and tools refer to workspace-relative files. */
export function publicFile(record: SessionFileRecord): Omit<SessionFileRecord, 'storedPath'> {
  const { storedPath: _storedPath, ...fields } = record;
  return fields;
}

export function publicArtifact(record: SessionArtifactRecord): Omit<SessionArtifactRecord, 'filePath'> {
  const { filePath: _filePath, previewPages, previewPdfPath, ...fields } = record;
  const base = '/api/sessions/' + encodeURIComponent(record.sessionId) +
    '/artifacts/' + encodeURIComponent(record.artifactId) + '/preview/';
  return {
    ...fields,
    previewPages: previewPages.map((_path, index) => base + String(index + 1)),
    previewPdfPath: previewPdfPath === null ? null : base + 'pdf',
  };
}

export function publicDocument(data: {
  readonly result: Record<string, unknown>;
  readonly artifact: SessionArtifactRecord;
}) {
  // Compiler logs can contain absolute source and private staging directories.
  const { path, pdfPath, logTail: _log, warnings, ...result } = data.result;
  const artifact = publicArtifact(data.artifact);
  if (path !== undefined) result.path = artifact.workspaceRelPath;
  if (pdfPath !== undefined) result.pdfPath = artifact.workspaceRelPath;
  if (Array.isArray(warnings)) result.warningCount = warnings.length;
  return { artifact, result };
}
