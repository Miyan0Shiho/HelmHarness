import { lstatSync } from 'node:fs';
import { extname } from 'node:path';
import { FileProcessingError, type DocumentFormat } from './types.ts';

const images = ['png', 'jpg', 'jpeg', 'gif', 'webp'];
const markdownTargets = [
  'html', 'htm', 'html5', 'md', 'markdown', 'txt', 'docx', 'pptx', 'pdf', 'tex', 'latex',
  'odt', 'epub', 'rtf', 'rst', 'org', 'adoc', 'asciidoc', 'json',
];

export interface DocumentWrite {
  readonly format: 'pdf' | 'docx' | 'xlsx' | 'pptx' | 'markdown_convert' | 'image_process' | 'latex_compile';
  readonly edit?: boolean;
  readonly outputPath: string;
  readonly sourceFileId?: string | undefined;
  readonly sourcePath?: string | undefined;
}

function extension(path: string): string {
  return extname(path).slice(1).toLowerCase();
}

function outputType(path: string): string {
  const suffix = extension(path);
  switch (suffix) {
    case 'jpeg': return 'jpg';
    case 'htm': return 'html';
    case 'markdown': return 'md';
    case 'latex': return 'tex';
    default: return suffix;
  }
}

function invalid(message: string): never {
  throw new FileProcessingError('INVALID_INPUT', message, 400);
}

/** Validate the names displayed for approval and the actual renderer paths.
 * Directory aliases and Windows casing can hide an in-place replacement. */
export function checkDocumentPaths(request: DocumentWrite, output: string, source: string | undefined): void {
  const { format } = request;
  const targets = format === 'image_process' ? images
    : format === 'markdown_convert' ? markdownTargets
    : format === 'latex_compile' ? ['pdf'] : [format];
  if (!targets.includes(extension(request.outputPath)) || outputType(request.outputPath) !== outputType(output)) {
    invalid('Output extension does not match ' + format + '. Expected: ' + targets.join(', ') + '.');
  }
  const sources = format === 'image_process' ? images
    : format === 'markdown_convert' ? ['md', 'markdown', 'mdown', 'mkd', 'mkdn', 'txt']
    : format === 'latex_compile' ? ['tex', 'latex'] : request.edit ? [format] : null;
  if (sources && (!source || !sources.includes(extension(source)) ||
      (!request.sourceFileId && request.sourcePath && !sources.includes(extension(request.sourcePath))))) {
    invalid('Provide a source file matching ' + format + '. Expected: ' + sources.join(', ') + '.');
  }
  if (!source) return;
  const existing = lstatSync(output, { bigint: true, throwIfNoEntry: false });
  if (!existing) return;
  const original = lstatSync(source, { bigint: true });
  const intentionalEdit = (request.edit || format === 'image_process') &&
    !request.sourceFileId && request.sourcePath === request.outputPath;
  if (!intentionalEdit && existing.dev === original.dev && existing.ino === original.ino) {
    invalid('The output refers to the original file. Choose a separate destination.');
  }
}

/** The binary signatures are shared by uploads and artifact registration.
 * JSON validation requires the complete upload, never just a byte prefix. */
export function validateMagicBytes(format: DocumentFormat, data: Buffer): void {
  if (data.byteLength === 0) {
    throw new FileProcessingError('FILE_CORRUPTED', 'File is empty (0 bytes).', 422);
  }
  if (format === 'pdf' && !data.subarray(0, 5).equals(Buffer.from('%PDF-'))) {
    throw new FileProcessingError('FILE_CORRUPTED', 'File does not have a valid %PDF- header.', 422);
  }
  if ((format === 'docx' || format === 'xlsx' || format === 'pptx') && data.subarray(0, 4).toString('hex') !== '504b0304') {
    throw new FileProcessingError('FILE_CORRUPTED', `File is not a valid ZIP/OOXML ${format.toUpperCase()} archive.`, 422);
  }
  if (format === 'json') {
    try { JSON.parse(data.toString('utf8')); }
    catch { throw new FileProcessingError('FILE_CORRUPTED', 'File contains invalid JSON.', 422); }
  }
}

/** Inspect only the bytes being copied or hashed, with bounded carry across
 * blocks. These are basic format checks, not a complete document parser. */
export function artifactSignature(path: string) {
  const ext = extension(path);
  const office = ext === 'docx' || ext === 'xlsx' || ext === 'pptx' ? ext : undefined;
  if (!(office || ext === 'pdf' || images.includes(ext))) return undefined;
  const members = new Set(office ? [
    '[Content_Types].xml',
    office === 'docx' ? 'word/document.xml' : office === 'xlsx' ? 'xl/workbook.xml' : 'ppt/presentation.xml',
  ] : []);
  let header = Buffer.alloc(0);
  let tail = Buffer.alloc(0);
  return {
    add(data: Buffer) {
      if (header.length < 16) header = Buffer.concat([header, data.subarray(0, 16 - header.length)]);
      if (ext === 'pdf') {
        tail = data.length >= 1024 ? Buffer.from(data.subarray(-1024)) : Buffer.concat([tail, data]).subarray(-1024);
      } else if (members.size) {
        const seam = Buffer.concat([tail, data.subarray(0, 32)]);
        for (const member of members) if (data.includes(member) || seam.includes(member)) members.delete(member);
        tail = data.length >= 32 ? Buffer.from(data.subarray(-32)) : seam.subarray(-32);
      }
    },
    check() {
      if (office) {
        validateMagicBytes(office, header);
        if (!members.size) return;
      } else if (ext === 'pdf') {
        validateMagicBytes('pdf', header);
        if (/^%PDF-\d\.\d/u.test(header.toString('latin1')) && tail.includes('%%EOF')) return;
      } else if (ext === 'png' && header.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return;
      else if ((ext === 'jpg' || ext === 'jpeg') && header.subarray(0, 3).toString('hex') === 'ffd8ff') return;
      else if (ext === 'gif' && /^GIF8[79]a/u.test(header.toString('latin1'))) return;
      else if (ext === 'webp' && header.toString('latin1', 0, 4) === 'RIFF' && header.toString('latin1', 8, 12) === 'WEBP') return;
      throw new FileProcessingError('FILE_CORRUPTED', 'Artifact bytes do not match the .' + ext + ' format.', 422);
    },
  };
}
