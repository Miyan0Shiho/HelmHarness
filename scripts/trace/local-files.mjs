/** Private recorder files have fixed names. No path or URL comes from a trace. */
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const fileLimit = 16 * 1024 * 1024;
export const format = 'helmharness-local-deepseek-1';
export const recordingFormat = 'helmharness-local-deepseek-2';
export const uuid = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i;
export const maxAttempts = 8192;
const ledger = 'recording.meta';
const check = ok => { if (!ok) throw Error('INVALID_LOCAL_RECORDING'); };

export function privateDirectory(path, webRoot = fileURLToPath(new URL('../../apps/web', import.meta.url))) {
  if (!lstatSync(path).isDirectory()) throw Error('LOCAL_DIRECTORY_REQUIRED');
  const parent = realpathSync(path);
  for (const name of ['dist', 'public']) {
    const web = join(webRoot, name);
    if (!existsSync(web)) continue;
    const rel = relative(realpathSync(web), parent);
    if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)) throw Error('PUBLIC_DIRECTORY');
  }
  return parent;
}

function sameFile(a, b) { return a.dev === b.dev && a.ino === b.ino; }

// Bound reads even if a concurrent writer appends after lstat. Do not follow a substituted link.
export function readPrivate(file, limit, mode = 'text') {
  const before = lstatSync(file);
  check(before.isFile() && before.size <= limit && before.nlink === 1);
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const actual = fstatSync(fd);
    check(actual.isFile() && actual.nlink === 1 && sameFile(actual, before));
    const data = Buffer.allocUnsafe(before.size);
    let offset = 0;
    while (offset < data.length) {
      const n = readSync(fd, data, offset, data.length - offset);
      check(n > 0);
      offset += n;
    }
    // A torn UTF-8 code point in an unfinished last line must not invalidate
    // preceding verified lines. Never repair a complete line or the strict reader.
    if (mode === 'sealed' && data.at(-1) !== 10) throw Error('LOCAL_UNSEALED');
    const bytes = mode === 'prefix' ? data.subarray(0, data.lastIndexOf(10) + 1) : data;
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } finally { closeSync(fd); }
}

function add(grant, row) {
  if (typeof row.traceId === 'string') {
    check(!grant.traceId && /^h_[a-f\d]{32}$/.test(row.traceId));
    grant.traceId = row.traceId;
    return;
  }
  check(typeof row.id === 'string' && uuid.test(row.id) && ['answer', 'summary'].includes(row.purpose)
    && Number.isSafeInteger(row.start) && row.start >= grant.startedAt && row.start < grant.expiresAt
    && grant.attempts.size < maxAttempts && !grant.attempts.has(row.id));
  grant.attempts.set(row.id, { purpose: row.purpose, start: row.start });
}

// This local allow-list is independent of filenames and of a user-supplied export.
// It contains no session name, request, response, environment or lookup key.
export function recordingGrant(directory, startedAt, expiresAt, inputs) {
  const file = join(directory, ledger);
  const head = { version: 1, id: randomUUID(), startedAt, expiresAt, inputs };
  const hash = createHash('sha256');
  let owner, journal, length = 0;
  function checkDirectory() {
    const now = lstatSync(directory);
    check(now.isDirectory() && (!owner || sameFile(owner, now)));
    owner ??= now;
    if (journal) {
      const fileNow = lstatSync(file);
      check(fileNow.isFile() && fileNow.nlink === 1 && sameFile(journal, fileNow) && fileNow.size === length);
    }
  }
  function append(row, first = false) {
    checkDirectory();
    const sum = hash.copy().update(JSON.stringify(row)).digest('hex');
    const line = JSON.stringify({ row, sum }) + '\n';
    const fd = openSync(file, first ? 'wx' : (constants.O_WRONLY | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0)), 0o600);
    try {
      const stat = fstatSync(fd);
      check(stat.isFile() && stat.nlink === 1 && stat.size === length && (!journal || sameFile(journal, stat)));
      check(length + Buffer.byteLength(line) <= 2 * 1024 * 1024);
      journal ??= stat;
      writeFileSync(fd, line);
      length += Buffer.byteLength(line);
      hash.update(line);
    } finally { closeSync(fd); }
  }
  const grant = {
    ...head, attempts: new Map(), checkDirectory,
    init() { append(head, true); },
    bind(traceId) {
      if (this.traceId) return check(traceId === this.traceId);
      add(this, { traceId });
      try { append({ traceId }); } catch (error) { delete this.traceId; throw error; }
    },
    begin(id, purpose, start) {
      add(this, { id, purpose, start });
      append({ id, purpose, start });
    },
  };
  return grant;
}

export function readGrant(directory) {
  const text = readPrivate(join(privateDirectory(directory), ledger), 2 * 1024 * 1024);
  const hash = createHash('sha256');
  let grant;
  const lines = text.split('\n');
  check(lines.length <= maxAttempts + 3);
  const tail = lines.pop();
  for (const line of lines) {
    const { row, sum } = JSON.parse(line);
    check(sum === hash.copy().update(JSON.stringify(row)).digest('hex'));
    hash.update(line + '\n');
    if (grant) add(grant, row);
    else {
      const { id, startedAt, expiresAt, inputs } = row;
      check(row.version === 1 && typeof id === 'string' && uuid.test(id) && typeof inputs === 'boolean'
        && Number.isSafeInteger(startedAt) && Number.isSafeInteger(expiresAt)
        && startedAt >= 0 && expiresAt > startedAt && expiresAt - startedAt <= 240 * 60_000);
      grant = { id, startedAt, expiresAt, inputs, attempts: new Map(), truncated: !!tail };
    }
  }
  if (!grant?.traceId) throw Error('UNBOUND_RECORDING');
  return grant;
}
