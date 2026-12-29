import { z } from 'zod';
import {
  TOOL_CONTENT_LIMITS,
  ToolInputError,
  isToolImageMediaType,
  type JsonObject,
  type JsonValue,
  type PreparedToolCall,
  type ToolCall,
  type ToolDefinition,
  type ToolExecutionContext,
  type ToolRegistry,
  type ToolResult,
} from '@helmharness/runtime';
import type { FileArtifactManager } from './manager.ts';
import { latexOutputPath, prepareDocumentOutput, type DocumentApproval } from './output.ts';
import { publicArtifact, publicDocument } from './public.ts';
import { FileProcessingError } from './types.ts';

const InspectSchema = z.object({
  fileId: z.string().min(1).max(200).optional(),
  path: z.string().min(1).max(4096).optional(),
}).strict().refine(v => Boolean(v.fileId || v.path), 'Provide fileId or path.');

const ReadSchema = z.object({
  fileId: z.string().min(1).max(200).optional(),
  path: z.string().min(1).max(4096).optional(),
  pageStart: z.number().int().min(1).max(10000).optional(),
  pageEnd: z.number().int().min(1).max(10000).optional(),
  offset: z.number().int().min(0).optional(),
  limit: z.number().int().min(1).max(2000).optional(),
  sheet: z.string().min(1).max(200).optional(),
  ocr: z.boolean().optional(),
  extractTables: z.boolean().optional(),
}).strict().refine(v => Boolean(v.fileId || v.path), 'Provide fileId or path.');

const GenerateSchema = z.object({
  format: z.enum(['pdf', 'docx', 'xlsx', 'pptx', 'markdown_convert', 'image_process']),
  outputPath: z.string().min(1).max(4096),
  sourceFileId: z.string().min(1).max(200).optional(),
  sourcePath: z.string().min(1).max(4096).optional(),
  spec: z.record(z.string(), z.unknown()).optional(),
  title: z.string().min(1).max(200).optional(),
  changeSummary: z.string().min(1).max(500).optional(),
  renderPreview: z.boolean().optional(),
}).strict();

const EditSchema = z.object({
  format: z.enum(['docx', 'pptx']),
  sourceFileId: z.string().min(1).max(200).optional(),
  sourcePath: z.string().min(1).max(4096).optional(),
  outputPath: z.string().min(1).max(4096),
  spec: z.record(z.string(), z.unknown()),
  title: z.string().min(1).max(200).optional(),
  changeSummary: z.string().min(1).max(500).optional(),
  renderPreview: z.boolean().optional(),
}).strict().refine(v => Boolean(v.sourceFileId || v.sourcePath), 'Provide sourceFileId or sourcePath.');

const CompileLatexSchema = z.object({
  texPath: z.string().min(1).max(4096),
  outputPdfPath: z.string().min(1).max(4096).optional(),
  engine: z.enum(['pdflatex', 'xelatex']).optional(),
  title: z.string().min(1).max(200).optional(),
}).strict();

const PublishArtifactSchema = z.object({
  path: z.string().min(1).max(4096),
  title: z.string().min(1).max(200).optional(),
  changeSummary: z.string().min(1).max(500).optional(),
}).strict();

const ListFilesSchema = z.object({}).strict();

const DEFINITIONS: readonly ToolDefinition[] = [
  {
    name: 'list_session_files',
    description: 'List all files and images uploaded, pasted, or referenced in the current session, returning each fileId, originalName, format, mimeType, sizeBytes, and workspaceRelPath.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
    requiresApproval: false,
    concurrency: 'read_only_parallel',
  },
  {
    name: 'doc_inspect',
    description: 'Inspect metadata, page/sheet/slide count, format and integrity of an uploaded file or workspace document (PDF, DOCX, XLSX, PPTX, image, CSV, JSON, Markdown, LaTeX).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        fileId: { type: 'string', description: 'Uploaded/referenced fileId in the current session.' },
        path: { type: 'string', description: 'Workspace-relative file path.' },
      },
    },
    requiresApproval: false,
    concurrency: 'read_only_parallel',
  },
  {
    name: 'doc_read',
    description: 'Read structured or chunked content from PDF (text, tables, optional OCR), DOCX (paragraphs, tables, tracked revisions), XLSX (sheets, formulas, numeric stats), PPTX, images (attaches visual pixels for vision models), CSV, JSON, Markdown, or LaTeX.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        fileId: { type: 'string' },
        path: { type: 'string' },
        pageStart: { type: 'integer', minimum: 1 },
        pageEnd: { type: 'integer', minimum: 1 },
        offset: { type: 'integer', minimum: 0 },
        limit: { type: 'integer', minimum: 1, maximum: 2000 },
        sheet: { type: 'string' },
        ocr: { type: 'boolean' },
        extractTables: { type: 'boolean' },
      },
    },
    requiresApproval: false,
    concurrency: 'read_only_parallel',
  },
  {
    name: 'doc_generate',
    description:
      'Generate a deliverable document (PDF, DOCX, XLSX, PPTX, pandoc Markdown conversion, or processed image) and register it as a previewable session artifact. '
      + 'Expected `spec` shapes: '
      + 'pdf/docx: { title?, sections?: [{ heading?, paragraphs?: string[], table?: string[][] }], paragraphs?: string[] }; '
      + 'xlsx: { sheets: [{ name, rows: (string|number|boolean|null)[][] }], chart?: { title, seriesName, categoriesRange, valuesRange } }; '
      + 'pptx: { slides: [{ title?, bullets?: string[], notes?: string }] }; '
      + 'image_process: { width?, height?, grayscale?: boolean }.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        format: { type: 'string', enum: ['pdf', 'docx', 'xlsx', 'pptx', 'markdown_convert', 'image_process'] },
        outputPath: { type: 'string' },
        sourceFileId: { type: 'string' },
        sourcePath: { type: 'string' },
        spec: { type: 'object', description: 'Format-specific JSON specification (see tool description).' },
        title: { type: 'string' },
        changeSummary: { type: 'string' },
        renderPreview: { type: 'boolean' },
      },
      required: ['format', 'outputPath'],
    },
    requiresApproval: true,
  },
  {
    name: 'doc_edit',
    description:
      'Edit an existing DOCX (preserving formatting and adding Word tracked changes) or PPTX, saving the revised output as a previewable session artifact. '
      + 'Expected `spec` shapes: '
      + 'docx: { author?, replacements?: [{ find: string, replace: string }], appendParagraphs?: string[] }; '
      + 'pptx: { appendSlides?: [{ title?, bullets?: string[], notes?: string }] }.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        format: { type: 'string', enum: ['docx', 'pptx'] },
        sourceFileId: { type: 'string' },
        sourcePath: { type: 'string' },
        outputPath: { type: 'string' },
        spec: { type: 'object', description: 'Edit operations JSON specification (see tool description).' },
        title: { type: 'string' },
        changeSummary: { type: 'string' },
        renderPreview: { type: 'boolean' },
      },
      required: ['format', 'outputPath', 'spec'],
    },
    requiresApproval: true,
  },
  {
    name: 'latex_compile',
    description: 'Compile a workspace LaTeX (.tex) file via pdflatex or xelatex, return compiler warnings/errors, and deliver the compiled PDF as a previewable artifact.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        texPath: { type: 'string' },
        outputPdfPath: { type: 'string' },
        engine: { type: 'string', enum: ['pdflatex', 'xelatex'] },
        title: { type: 'string' },
      },
      required: ['texPath'],
    },
    requiresApproval: true,
  },
  {
    name: 'artifact_publish',
    description: 'Publish an existing workspace file as a tracked deliverable artifact with automatic preview rendering.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string' },
        title: { type: 'string' },
        changeSummary: { type: 'string' },
      },
      required: ['path'],
    },
    requiresApproval: false,
  },
];

function okJson(data: unknown): ToolResult {
  const json = JSON.stringify(data, null, 2);
  return {
    content: json.length > 40_000 ? json.slice(0, 40_000) + '\n…(truncated)' : json,
    isError: false,
    structuredContent: data as JsonValue,
  };
}

function errResult(error: unknown): ToolResult {
  if (error instanceof FileProcessingError) {
    const { logTail: _log, ...detail } = error.detail ?? {};
    return {
      content: `${error.code}: ${error.message}`,
      isError: true,
      structuredContent: { code: error.code, message: error.message, ...(error.detail ? { detail: detail as JsonObject } : {}) },
    };
  }
  return {
    content: error instanceof Error ? error.message : String(error),
    isError: true,
  };
}

export function createFileTools(options: {
  readonly manager: FileArtifactManager;
  readonly sessionId: string;
  readonly cwd: string;
}): ToolRegistry {
  const names = new Set(DEFINITIONS.map(d => d.name));
  const approvals = new WeakMap<PreparedToolCall, DocumentApproval>();
  function takeApproval(prepared: PreparedToolCall): DocumentApproval {
    const approval = approvals.get(prepared);
    if (!approval) throw new FileProcessingError('INVALID_INPUT', 'Prepare a new document request before executing.', 400);
    approvals.delete(prepared);
    return approval;
  }

  return {
    list() {
      return DEFINITIONS;
    },

    async prepare(call: ToolCall, input: JsonValue): Promise<PreparedToolCall> {
      if (!names.has(call.name)) throw new ToolInputError(`Unknown file tool "${call.name}".`, ['name']);
      const prepared = { call, input };
      let outputPath: string | undefined;
      let sourcePath: string | undefined;
      let fileId: string | undefined;
      try {
        switch (call.name) {
          case 'list_session_files': ListFilesSchema.parse(input); break;
          case 'doc_inspect': InspectSchema.parse(input); break;
          case 'doc_read': ReadSchema.parse(input); break;
          case 'doc_generate':
          case 'doc_edit': {
            const args = call.name === 'doc_generate' ? GenerateSchema.parse(input) : EditSchema.parse(input);
            outputPath = args.outputPath;
            sourcePath = args.sourcePath;
            fileId = args.sourceFileId;
            break;
          }
          case 'latex_compile': {
            const args = CompileLatexSchema.parse(input);
            outputPath = latexOutputPath(args);
            sourcePath = args.texPath;
            break;
          }
          case 'artifact_publish': PublishArtifactSchema.parse(input); break;
        }
      } catch (err) {
        throw new ToolInputError(err instanceof Error ? err.message : 'Invalid file tool arguments.', ['input']);
      }
      if (outputPath !== undefined) {
        const destination = outputPath;
        const resolveSource = sourcePath || fileId ? () => options.manager.resolveReadableTarget({
          sessionId: options.sessionId, cwd: options.cwd,
          ...(fileId ? { fileId } : {}), ...(sourcePath ? { path: sourcePath } : {}),
        }).absolutePath : undefined;
        try {
          approvals.set(prepared, await prepareDocumentOutput(prepared,
            () => options.manager.resolveWritableTarget(options.cwd, destination).absolutePath, resolveSource));
        } catch (error) {
          if (error instanceof ToolInputError) throw error;
          throw new ToolInputError('Document input or output is unavailable or changed. Review the paths.', ['input']);
        }
      }
      return prepared;
    },

    async execute(prepared: PreparedToolCall, context: ToolExecutionContext): Promise<ToolResult> {
      try {
        switch (prepared.call.name) {
          case 'list_session_files': {
            const items = options.manager.listFiles(options.sessionId).map(f => ({
              fileId: f.fileId,
              originalName: f.originalName,
              source: f.source,
              format: f.format,
              mimeType: f.mimeType,
              sizeBytes: f.sizeBytes,
              workspaceRelPath: f.workspaceRelPath,
            }));
            return okJson({ files: items, count: items.length });
          }
          case 'doc_inspect': {
            const args = InspectSchema.parse(prepared.input);
            const data = await options.manager.inspectDocument({
              sessionId: options.sessionId,
              cwd: options.cwd,
              ...(args.fileId === undefined ? {} : { fileId: args.fileId }),
              ...(args.path === undefined ? {} : { path: args.path }),
              workerOptions: { signal: context.signal },
            });
            return okJson(data);
          }
          case 'doc_read': {
            const args = ReadSchema.parse(prepared.input);
            const data = await options.manager.readDocument({
              sessionId: options.sessionId,
              cwd: options.cwd,
              ...(args.fileId === undefined ? {} : { fileId: args.fileId }),
              ...(args.path === undefined ? {} : { path: args.path }),
              ...(args.pageStart === undefined ? {} : { pageStart: args.pageStart }),
              ...(args.pageEnd === undefined ? {} : { pageEnd: args.pageEnd }),
              ...(args.offset === undefined ? {} : { offset: args.offset }),
              ...(args.limit === undefined ? {} : { limit: args.limit }),
              ...(args.sheet === undefined ? {} : { sheet: args.sheet }),
              ...(args.ocr === undefined ? {} : { ocr: args.ocr }),
              ...(args.extractTables === undefined ? {} : { extractTables: args.extractTables }),
              workerOptions: { signal: context.signal },
            });
            // If the target is an uploaded/referenced image within limits, attach canonical image pixels for DeepSeek Vision.
            if (args.fileId !== undefined) {
              const rec = options.manager.getFile(options.sessionId, args.fileId);
              if (rec !== null && rec.format === 'image' && isToolImageMediaType(rec.mimeType)) {
                const image = await options.manager.readAttachment(options.cwd, rec, TOOL_CONTENT_LIMITS.maxImageBytes);
                if (image) {
                  const base64 = image.toString('base64');
                  return {
                    ...okJson(data),
                    contentBlocks: [{ type: 'image', mimeType: rec.mimeType, data: base64, name: rec.originalName }],
                  };
                }
              }
            }
            return okJson(data);
          }
          case 'doc_generate': {
            const args = GenerateSchema.parse(prepared.input);
            const data = await options.manager.generateDocument({
              approval: takeApproval(prepared),
              sessionId: options.sessionId,
              cwd: options.cwd,
              runId: context.runId,
              toolCallId: context.toolCallId,
              format: args.format,
              outputPath: args.outputPath,
              ...(args.sourceFileId === undefined ? {} : { sourceFileId: args.sourceFileId }),
              ...(args.sourcePath === undefined ? {} : { sourcePath: args.sourcePath }),
              ...(args.spec === undefined ? {} : { spec: args.spec }),
              ...(args.title === undefined ? {} : { title: args.title }),
              ...(args.changeSummary === undefined ? {} : { changeSummary: args.changeSummary }),
              ...(args.renderPreview === undefined ? {} : { renderPreview: args.renderPreview }),
              workerOptions: { signal: context.signal },
            });
            return okJson(publicDocument(data));
          }
          case 'doc_edit': {
            const args = EditSchema.parse(prepared.input);
            const data = await options.manager.editDocument({
              approval: takeApproval(prepared),
              sessionId: options.sessionId,
              cwd: options.cwd,
              runId: context.runId,
              toolCallId: context.toolCallId,
              format: args.format,
              ...(args.sourceFileId === undefined ? {} : { sourceFileId: args.sourceFileId }),
              ...(args.sourcePath === undefined ? {} : { sourcePath: args.sourcePath }),
              outputPath: args.outputPath,
              spec: args.spec,
              ...(args.title === undefined ? {} : { title: args.title }),
              ...(args.changeSummary === undefined ? {} : { changeSummary: args.changeSummary }),
              ...(args.renderPreview === undefined ? {} : { renderPreview: args.renderPreview }),
              workerOptions: { signal: context.signal },
            });
            return okJson(publicDocument(data));
          }
          case 'latex_compile': {
            const args = CompileLatexSchema.parse(prepared.input);
            const data = await options.manager.compileLatex({
              approval: takeApproval(prepared),
              sessionId: options.sessionId,
              cwd: options.cwd,
              runId: context.runId,
              toolCallId: context.toolCallId,
              texPath: args.texPath,
              ...(args.outputPdfPath === undefined ? {} : { outputPdfPath: args.outputPdfPath }),
              ...(args.engine === undefined ? {} : { engine: args.engine }),
              ...(args.title === undefined ? {} : { title: args.title }),
              workerOptions: { signal: context.signal },
            });
            return okJson(publicDocument(data));
          }
          case 'artifact_publish': {
            const args = PublishArtifactSchema.parse(prepared.input);
            const artifact = await options.manager.registerArtifact({
              sessionId: options.sessionId,
              cwd: options.cwd,
              runId: context.runId,
              toolCallId: context.toolCallId,
              path: args.path,
              ...(args.title === undefined ? {} : { title: args.title }),
              ...(args.changeSummary === undefined ? {} : { changeSummary: args.changeSummary }),
              renderPreview: true,
              workerOptions: { signal: context.signal },
            });
            return okJson({ artifact: publicArtifact(artifact) });
          }
          default:
            return { content: `Unknown file tool: ${prepared.call.name}`, isError: true };
        }
      } catch (error) {
        return errResult(error);
      }
    },
  };
}
