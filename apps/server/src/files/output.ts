import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, rmSync, type BigIntStats } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import type { PreparedToolCall } from '@helmharness/runtime';
import { FileChangedDuringWriteError, writeAtomicFile } from '../atomic-file.ts';
import { bindMutation, preparedMutation, type WorkspaceMutation } from '../tools/workspace-mutation.ts';
import { contentFile, contentVersion, copyContent, sameFile, type StoredFilePaths } from './content.ts';
import { FileProcessingError } from './types.ts';

export interface DocumentApproval {
  readonly prior: BigIntStats | undefined;
  readonly source: { canonical: string; file: BigIntStats; resolve: () => string } | undefined;
  readonly mutation: WorkspaceMutation;
}

interface DocumentOutput {
  readonly paths: StoredFilePaths;
  readonly cwd: string;
  readonly target: { readonly absolutePath: string; readonly workspaceRelPath: string };
  readonly assertActive: () => void;
  readonly approval?: DocumentApproval | undefined;
  readonly source?: string | undefined;
  readonly texSource?: string;
  readonly produce: (file: string, directory: string) => Promise<Record<string, unknown>>;
}

function changed(): never {
  throw new FileProcessingError('FILE_CHANGED', 'Document destination or staging area changed. Review the file before retrying.', 409);
}

export function latexOutputPath(input: { texPath: string; outputPdfPath?: string | undefined }): string {
  return input.outputPdfPath ?? input.texPath.replace(/\.(?:tex|latex)$/i, '.pdf');
}

/** Bind the actual output path and version before approval. Keep the local
 * identity out of both model-visible arguments and the persisted journal. */
export async function prepareDocumentOutput(
  prepared: PreparedToolCall, resolve: () => string, resolveSource?: () => string,
): Promise<DocumentApproval> {
  // Bind the input by identity without reading its content before approval.
  const input = resolveSource?.();
  const source = input && resolveSource
    ? { canonical: input, file: contentFile(input), resolve: resolveSource } : undefined;
  const canonical = resolve();
  const version = lstatSync(canonical, { throwIfNoEntry: false }) ? await contentVersion(() => {
    if (resolve() !== canonical) changed();
    return canonical;
  }) : undefined;
  const target = {
    canonical, digest: version?.sha256 ?? null, mode: version ? Number(version.file.mode & 0o777n) : null,
    size: version?.bytes ?? 0,
  };
  bindMutation(prepared, [target]);
  return { prior: version?.file, source, mutation: preparedMutation(prepared)! };
}

/** A renderer may fail after writing partial bytes. Only publish its result
 * after a successful response and a fresh check of the approved target. */
export async function buildDocument(options: DocumentOutput): Promise<Record<string, unknown>> {
  const { paths, cwd, target, texSource, approval } = options;
  const { absolutePath, workspaceRelPath } = target;
  options.assertActive();
  const prior = lstatSync(absolutePath, { bigint: true, throwIfNoEntry: false });
  if (prior) contentFile(absolutePath);
  if (approval) {
    const expected = approval.mutation.targets[0];
    if (expected?.canonical !== absolutePath || !sameFile(approval.prior, prior)) changed();
    if (prior) {
      const current = await contentVersion(() => paths.reference(cwd, absolutePath, workspaceRelPath));
      if (current.sha256 !== expected.digest || !sameFile(current.file, prior)) changed();
      options.assertActive();
    }
  }
  const validateCurrent = (): void => {
    options.assertActive();
    if (approval) {
      const { source } = approval;
      if (source?.canonical !== (texSource ?? options.source) ||
          (source && (source.resolve() !== source.canonical || !sameFile(source.file, contentFile(source.canonical))))) {
        throw new FileProcessingError('FILE_CHANGED', 'Document input changed. Review the source before retrying.', 409);
      }
    }
    paths.reference(cwd, absolutePath, workspaceRelPath);
    const current = lstatSync(absolutePath, { bigint: true, throwIfNoEntry: false });
    if (!sameFile(prior, current)) changed();
    if (current) contentFile(absolutePath);
  };
  validateCurrent();
  const parts = ['artifacts', 'files', 'build-' + randomUUID()];
  const directory = paths.directory(parts, 'exclusive');
  const identity = lstatSync(directory, { bigint: true });
  const name = texSource ? basename(texSource, extname(texSource)) + '.pdf' : basename(absolutePath);
  const output = join(directory, name);
  const validateBuild = (): string => {
    const actual = lstatSync(paths.directory(parts), { bigint: true });
    if (!actual.isDirectory() || actual.dev !== identity.dev || actual.ino !== identity.ino) changed();
    return output;
  };
  try {
    const result = await options.produce(output, directory);
    const field = texSource ? 'pdfPath' : 'path';
    if (result[field] !== output) changed();
    const staged = contentFile(validateBuild());
    if (result.sizeBytes !== undefined && result.sizeBytes !== Number(staged.size)) changed();
    validateCurrent();
    mkdirSync(dirname(absolutePath), { recursive: true });
    validateCurrent();
    const receipt = approval ? Buffer.allocUnsafe(Number(staged.size)) : undefined;
    try {
      writeAtomicFile(absolutePath, fd => copyContent(validateBuild, fd, staged, receipt), {
        validateCurrent,
        ...(prior ? { preserveMode: Number(prior.mode) } : { createOnly: true }),
      });
    } catch (error) {
      if (error instanceof FileChangedDuringWriteError || (!prior && (error as NodeJS.ErrnoException)?.code === 'EEXIST')) changed();
      throw error;
    }
    // Cleanup or registration may still fail. The completed write must
    // remain recoverable without claiming any subsequent user save.
    if (receipt && approval) approval.mutation.published.set(absolutePath, receipt);
    return { ...result, [field]: absolutePath };
  } finally {
    validateBuild();
    rmSync(directory, { recursive: true, force: true });
  }
}
