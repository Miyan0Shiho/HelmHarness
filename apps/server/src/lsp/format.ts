import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import type { PathGuard } from '../tools/path-guard.ts';
import { canonicalOrResolved, fileUriToPath } from './language.ts';

interface Position { readonly line: number; readonly character: number }
interface Range { readonly start: Position; readonly end: Position }
interface ResolvedLocation { readonly uri: string; readonly range: Range }

const MAX_SNIPPET_CHARS = 400;

function isPosition(value: unknown): value is Position {
  if (typeof value !== 'object' || value === null) return false;
  const line = Reflect.get(value, 'line');
  const character = Reflect.get(value, 'character');
  return typeof line === 'number' && Number.isInteger(line) && line >= 0
    && typeof character === 'number' && Number.isInteger(character) && character >= 0;
}

function isRange(value: unknown): value is Range {
  if (typeof value !== 'object' || value === null) return false;
  return isPosition(Reflect.get(value, 'start')) && isPosition(Reflect.get(value, 'end'));
}

function locationFrom(value: unknown): ResolvedLocation | null {
  if (typeof value !== 'object' || value === null) return null;
  const uri = Reflect.get(value, 'uri');
  const range = Reflect.get(value, 'range');
  if (typeof uri === 'string' && isRange(range)) return { uri, range };
  const targetUri = Reflect.get(value, 'targetUri');
  const targetSelectionRange = Reflect.get(value, 'targetSelectionRange');
  const targetRange = Reflect.get(value, 'targetRange');
  if (typeof targetUri === 'string') {
    if (isRange(targetSelectionRange)) return { uri: targetUri, range: targetSelectionRange };
    if (isRange(targetRange)) return { uri: targetUri, range: targetRange };
  }
  return null;
}

export function locationUris(response: unknown): readonly string[] {
  return locationsFrom(response).map(location => location.uri);
}

function locationsFrom(response: unknown): readonly ResolvedLocation[] {
  if (response === null || response === undefined) return [];
  const items = Array.isArray(response) ? response : [response];
  const locations: ResolvedLocation[] = [];
  for (const item of items) {
    const location = locationFrom(item);
    if (location !== null) locations.push(location);
  }
  return locations;
}

function displayPosition(position: Position): string {
  return (position.line + 1) + ':' + (position.character + 1);
}

function displayRange(range: Range): string {
  return displayPosition(range.start) + '-' + displayPosition(range.end);
}

export function readSourceText(path: string, maxBytes: number): string {
  let descriptor: number | null = null;
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const info = fstatSync(descriptor);
    if (!info.isFile()) throw new Error('Not a regular file.');
    if (info.size > maxBytes) throw new Error('File is larger than ' + maxBytes + ' bytes.');
    const buffer = readFileSync(descriptor);
    if (buffer.includes(0)) throw new Error('File appears to be binary.');
    return buffer.toString('utf8');
  } finally {
    if (descriptor !== null) {
      try { closeSync(descriptor); } catch { /* preserve the read result */ }
    }
  }
}

function readSnippet(path: string, line: number, maxBytes: number): string | null {
  try {
    const text = readSourceText(path, maxBytes);
    const lines = text.split('\n');
    const value = lines[line];
    if (value === undefined) return null;
    const cleaned = value.endsWith('\r') ? value.slice(0, -1) : value;
    if (cleaned.length <= MAX_SNIPPET_CHARS) return cleaned;
    return cleaned.slice(0, MAX_SNIPPET_CHARS) + '...';
  } catch {
    return null;
  }
}

/**
 * Formats LSP locations with workspace-relative paths, 1-based display
 * positions and guarded snippets. Results outside the workspace or in a
 * protected path are reported by position but their bytes are never read.
 */
export class LocationFormatter {
  readonly #guard: PathGuard;
  readonly #maxFileBytes: number;
  readonly #maxResults: number;

  constructor(guard: PathGuard, maxFileBytes: number, maxResults: number) {
    this.#guard = guard;
    this.#maxFileBytes = maxFileBytes;
    this.#maxResults = maxResults;
  }

  format(kind: string, response: unknown, sourceRelative: string, position: Position): string {
    const locations = locationsFrom(response);
    if (locations.length === 0) {
      return 'No ' + kind + ' found at ' + sourceRelative + ':' + displayPosition(position) + '.';
    }
    const shown = locations.slice(0, this.#maxResults);
    const lines: string[] = [kind + ': ' + locations.length + ' location(s)'];
    for (let index = 0; index < shown.length; index += 1) {
      const location = shown[index];
      if (location === undefined) continue;
      const described = this.#describe(location);
      lines.push((index + 1) + '. ' + described.header);
      if (described.snippet !== null) lines.push('   ' + described.snippet);
    }
    if (locations.length > shown.length) {
      lines.push('... ' + (locations.length - shown.length) + ' more location(s) omitted');
    }
    return lines.join('\n');
  }

  formatHover(response: unknown, sourceRelative: string, position: Position, maxChars: number): string {
    if (response === null || response === undefined) {
      return 'No hover information found at ' + sourceRelative + ':' + displayPosition(position) + '.';
    }
    if (typeof response !== 'object') {
      return 'No hover information found at ' + sourceRelative + ':' + displayPosition(position) + '.';
    }
    const contents = normalizeHover(Reflect.get(response, 'contents'));
    if (contents === '') {
      return 'No hover information found at ' + sourceRelative + ':' + displayPosition(position) + '.';
    }
    const range = Reflect.get(response, 'range');
    const header = [
      'hover: ' + sourceRelative + ':' + displayPosition(position),
      isRange(range) ? 'range: ' + displayRange(range) : null,
    ].filter((line): line is string => line !== null);
    const text = contents.length > maxChars ? contents.slice(0, maxChars) + '\n... (hover truncated)' : contents;
    return header.join('\n') + '\n---\n' + text;
  }

  #describe(location: ResolvedLocation): { header: string; snippet: string | null } {
    const range = displayRange(location.range);
    const nativePath = fileUriToPath(location.uri);
    if (nativePath === null) {
      return {
        header: location.uri + ' (' + range + ') (non-file URI; content not read)',
        snippet: null,
      };
    }
    const canonical = canonicalOrResolved(nativePath);
    if (this.#guard.contains(canonical)) {
      const relative = this.#guard.relativePath(canonical);
      if (this.#guard.isProtected(canonical)) {
        return {
          header: relative + ':' + displayPosition(location.range.start) + ' (' + range + ') (protected; content not read)',
          snippet: null,
        };
      }
      return {
        header: relative + ':' + displayPosition(location.range.start) + ' (' + range + ')',
        snippet: readSnippet(canonical, location.range.start.line, this.#maxFileBytes),
      };
    }
    return {
      header: nativePath + ':' + displayPosition(location.range.start) + ' (' + range + ') (outside workspace; content not read)',
      snippet: null,
    };
  }
}

function normalizeHover(contents: unknown): string {
  if (typeof contents === 'string') return contents.trim();
  if (Array.isArray(contents)) {
    return contents.map(item => normalizeHover(item)).filter(item => item !== '').join('\n\n');
  }
  if (typeof contents !== 'object' || contents === null) return '';
  const value = Reflect.get(contents, 'value');
  if (typeof value !== 'string') return '';
  const language = Reflect.get(contents, 'language');
  const kind = Reflect.get(contents, 'kind');
  if (typeof language === 'string' && language !== '') {
    return '```' + language + '\n' + value + '\n```';
  }
  if (kind === 'markdown' || kind === 'plaintext') return value.trim();
  return value.trim();
}
