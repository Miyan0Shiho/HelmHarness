import type { ToolExecutionContext } from '../ports/tools.js';

export type ReadSnapshot = Parameters<NonNullable<ToolExecutionContext['onFileRead']>>[0];

// Validate and copy at the adapter boundary. A bad field must not become
// free text in metadata or look like a missing field from an older reader.
export function readSnapshot(input: ReadSnapshot): ReadSnapshot | null {
  const v = { ...input };
  if (typeof v.relativePath !== 'string' || typeof v.sha256 !== 'string' || typeof v.exactUtf8 !== 'boolean'
    || ![v.bytes, v.lines, v.start, v.end, v.selectedChars, v.returnedChars].every(n => Number.isSafeInteger(n) && n >= 0)
    || v.headerMode !== undefined && v.headerMode !== 'physical' && v.headerMode !== 'positions'
    || v.physicalLines !== undefined && (!Number.isSafeInteger(v.physicalLines) || v.physicalLines < 0)
    || v.endsWithLf !== undefined && typeof v.endsWithLf !== 'boolean'
    || v.lastPhysicalLineEmpty != null && typeof v.lastPhysicalLineEmpty !== 'boolean') return null;
  return v;
}
