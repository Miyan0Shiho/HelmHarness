import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, rmSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { writeAtomicFile } from '../atomic-file.ts';
import { contentFile, copyContent, type StoredFilePaths } from './content.ts';
import { FileProcessingError } from './types.ts';

interface DocumentOutput {
  readonly paths: StoredFilePaths;
  readonly cwd: string;
  readonly target: { readonly absolutePath: string; readonly workspaceRelPath: string };
  readonly assertActive: () => void;
  readonly texSource?: string;
  readonly produce: (file: string, directory: string) => Promise<Record<string, unknown>>;
}

function changed(): never {
  throw new FileProcessingError('FILE_CHANGED', 'Document destination or staging area changed while rendering.', 409);
}

/** A renderer may fail after writing partial bytes. Only publish its result
 * after a successful response and a fresh check of the approved target. */
export async function buildDocument(options: DocumentOutput): Promise<Record<string, unknown>> {
  const { paths, cwd, target, texSource } = options;
  const { absolutePath, workspaceRelPath } = target;
  options.assertActive();
  const prior = lstatSync(absolutePath, { bigint: true, throwIfNoEntry: false });
  if (prior) contentFile(absolutePath);
  const validateCurrent = (): void => {
    options.assertActive();
    paths.reference(cwd, absolutePath, workspaceRelPath);
    const current = lstatSync(absolutePath, { bigint: true, throwIfNoEntry: false });
    if (current?.dev !== prior?.dev || current?.ino !== prior?.ino || current?.ctimeNs !== prior?.ctimeNs ||
        current?.mtimeNs !== prior?.mtimeNs || current?.size !== prior?.size) changed();
    if (current) contentFile(absolutePath);
  };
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
    writeAtomicFile(absolutePath, fd => copyContent(validateBuild, fd), {
      validateCurrent,
      ...(prior ? { preserveMode: Number(prior.mode) } : {}),
    });
    return { ...result, [field]: absolutePath };
  } finally {
    validateBuild();
    rmSync(directory, { recursive: true, force: true });
  }
}
