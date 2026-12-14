export type FileInputSource = 'upload' | 'paste' | 'workspace_ref';

export type DocumentFormat =
  | 'pdf'
  | 'docx'
  | 'xlsx'
  | 'pptx'
  | 'image'
  | 'markdown'
  | 'csv'
  | 'json'
  | 'latex'
  | 'text'
  | 'unknown';

export interface SessionFileRecord {
  readonly fileId: string;
  readonly sessionId: string;
  readonly source: FileInputSource;
  readonly originalName: string;
  readonly storedPath: string;
  readonly workspaceRelPath: string | null;
  readonly mimeType: string;
  readonly format: DocumentFormat;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly createdAt: number;
}

export interface SessionArtifactRecord {
  readonly artifactId: string;
  readonly sessionId: string;
  readonly runId: string | null;
  readonly toolCallId: string | null;
  readonly title: string;
  readonly fileName: string;
  readonly format: DocumentFormat;
  readonly mimeType: string;
  readonly filePath: string;
  readonly workspaceRelPath: string | null;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly changeSummary: string;
  readonly previewPages: readonly string[];
  readonly previewPdfPath: string | null;
  readonly createdAt: number;
}

export interface DependencyProbe {
  readonly python: string;
  readonly commands: {
    readonly pdftoppm: boolean;
    readonly pdftotext: boolean;
    readonly soffice: boolean;
    readonly tesseract: boolean;
    readonly pandoc: boolean;
    readonly pdflatex: boolean;
    readonly xelatex: boolean;
  };
  readonly pythonPackages: {
    readonly pymupdf: boolean;
    readonly pypdf: boolean;
    readonly reportlab: boolean;
    readonly docx: boolean;
    readonly pptx: boolean;
    readonly pillow: boolean;
    readonly lxml: boolean;
  };
}

export class FileProcessingError extends Error {
  readonly code: string;
  readonly status: number;
  readonly detail: Record<string, unknown> | null;

  constructor(code: string, message: string, status = 400, detail: Record<string, unknown> | null = null) {
    super(message);
    this.name = 'FileProcessingError';
    this.code = code;
    this.status = status;
    this.detail = detail;
  }
}
