import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { isJsonObject, ToolInputError, type JsonValue, type ToolDefinition } from '@helmharness/runtime';
import type { PathGuard } from './path-guard.ts';

/** Explicitly public relative names. The host must vet both names and file contents. */
export interface FileGrants {
  readonly read: readonly string[];
  readonly write: readonly string[];
}

const MAX_ENTRIES = 256;
const MAX_PATH_BYTES = 200;
const MAX_TOTAL_BYTES = 16_384;
const device = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;
const sensitive = /(?:(?:api|access|auth)[._-]?key|private|password|passwd|secret|credential|token|cookie|authorization|bearer|kubeconfig|keystore|id[._-]?(?:rsa|dsa|ecdsa|ed25519))/i;
const opaque = /(?:^|[._-])(?:sk-[\w-]{10,}|(?:gh[pousr]|github_pat)_[\w-]+)|[a-z0-9]{72,}/i;
const reserved = /(?:^|[._-])(?:env|auth|ssh|netrc|key|pem|pfx|p12|jks|kdbx|ovpn)(?:[._-]|$)/i;

function invalid(): never {
  // Even an invalid entry can be a credential. Never include input in errors.
  throw new TypeError('Invalid fileGrants. Check paths, duplicates and size limits.');
}

function simpleSegment(segment: string): boolean {
  return /^[a-z0-9][a-z0-9._-]*$/i.test(segment) && !segment.endsWith('.')
    && !device.test(segment) && !sensitive.test(segment) && !opaque.test(segment) && !reserved.test(segment);
}

function freezeSchema(value: JsonValue): void {
  if (typeof value !== 'object' || !value) return;
  for (const child of Object.values(value)) freezeSchema(child);
  Object.freeze(value);
}

/**
 * A deny-only snapshot. Neither the host's original arrays nor a provider's
 * schema objects are used as the authority after construction.
 */
export class FileGrantPolicy {
  readonly #read: readonly string[];
  readonly #write: readonly string[];

  constructor(grants: FileGrants) {
    if (!grants || typeof grants !== 'object' || Array.isArray(grants)
      || !Object.hasOwn(grants, 'read') || !Object.hasOwn(grants, 'write')
      || Reflect.ownKeys(grants).length !== 2 || !Array.isArray(grants.read) || !Array.isArray(grants.write)
      || grants.read.length + grants.write.length > MAX_ENTRIES) invalid();
    const names = new Map<string, string>();
    let bytes = 0;
    function snapshot(paths: readonly string[]): string[] {
      const copy: string[] = [];
      for (const path of paths) {
        if (typeof path !== 'string' || path.length > MAX_PATH_BYTES || !path.split('/').every(simpleSegment)) invalid();
        bytes += Buffer.byteLength(path);
        const key = path.toLowerCase();
        if (bytes > MAX_TOTAL_BYTES || copy.includes(path) || (names.has(key) && names.get(key) !== path)) invalid();
        names.set(key, path);
        copy.push(path);
      }
      return copy;
    }
    this.#read = snapshot(grants.read);
    this.#write = snapshot(grants.write);
  }

  #paths(name: string): readonly string[] {
    return name === 'read_file' ? this.#read : name === 'write_file' ? this.#write : [];
  }

  hasTool(name: string): boolean {
    return this.#paths(name).length > 0;
  }

  allows(name: string, path: unknown): path is string {
    return typeof path === 'string' && this.#paths(name).includes(path);
  }

  definitions(tools: readonly ToolDefinition[]): readonly ToolDefinition[] {
    // Keep stable identities so the runtime can reuse validators across turns.
    return Object.freeze(tools.filter(tool => this.hasTool(tool.name)).map(tool => {
      const inputSchema = structuredClone(tool.inputSchema);
      const properties = inputSchema['properties'];
      if (!isJsonObject(properties) || !isJsonObject(properties['path'])) throw new Error('Missing file path schema.');
      properties['path'] = {
        ...properties['path'],
        enum: [...this.#paths(tool.name)],
        description: 'Exact permitted workspace-relative paths. A listed path may not exist. Other checks still apply.',
      };
      freezeSchema(inputSchema);
      return Object.freeze({ ...tool, inputSchema });
    }));
  }

  /** Recheck direct targets only, without probing any other grant or listing a directory. */
  resolve(guard: PathGuard, name: string, path: unknown): string {
    if (!this.allows(name, path)) {
      throw new ToolInputError('Path outside the file grants for this tool.', ['path']);
    }
    // Refuse links before realpath could follow even a workspace-internal alias.
    let current = guard.workspace;
    const segments = path.split('/');
    for (const [index, segment] of segments.entries()) {
      current = join(current, segment);
      let entry;
      try { entry = lstatSync(current, { throwIfNoEntry: false }); }
      catch { throw new ToolInputError('File grant path cannot be inspected.', ['path']); }
      if (!entry) break; // A write may create missing parents. Reads still report missing files.
      const leaf = index === segments.length - 1;
      if (entry.isSymbolicLink() || (leaf ? !entry.isFile() || entry.nlink !== 1 : !entry.isDirectory())) {
        throw new ToolInputError('File grants require direct regular files with a single link.', ['path']);
      }
    }
    const canonical = guard.resolve(path);
    if (guard.relativePath(canonical) !== path) throw new ToolInputError('File grant path has an alias.', ['path']);
    return canonical;
  }
}
