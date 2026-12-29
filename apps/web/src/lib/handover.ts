// Show the lines the reader selected. Never infer a version from a timestamp,
// another file's name or the order in which the files were read.
export interface ReferenceLine {
  readonly number: number;
  readonly text: string;
  readonly versions: readonly string[];
}

const label = /第\s*([0-9]{1,8}(?:\.[0-9]{1,8}){0,3})\s*版|(?:版本(?:号)?|(?<![a-z0-9_])(?:version|rev(?:ision)?|v))\s*[:：=#]?\s*([0-9]{1,8}(?:\.[0-9]{1,8}){0,3})(?![a-z0-9_+-]|\.[a-z0-9])/gi;
const columnVersion = /^v?([0-9]{1,8}(?:\.[0-9]{1,8}){0,3})$/i;

function versionsOnLine(line: string, column: number, key: string): string[] {
  if (column > 0) {
    const field = line.split('\t', column)[column - 1]?.trim();
    const version = field && columnVersion.exec(field)?.[1];
    return version ? [version] : [];
  }
  const versions = new Set<string>();
  for (const match of line.matchAll(label)) {
    if (match[0] !== key) versions.add(match[1] ?? match[2]!);
  }
  return [...versions];
}

export function isHandoverKey(value: string): boolean {
  return value.length >= 2 && value.length <= 64 && /^[a-z0-9][a-z0-9_]*(?:[.:/+-][a-z0-9_]+)*$/i.test(value);
}

function linesFor(text: string, key: string, column = 0): ReferenceLine[] {
  const rows: ReferenceLine[] = [];
  // Chinese prose often has no spaces around an ID. A separator *inside*
  // another identifier is not a boundary, so RV35 cannot match X-RV35.2.
  const token = /[a-zA-Z0-9_]+(?:[.:/+-][a-zA-Z0-9_]+)*/g;
  for (const [index, line] of text.split(/\r\n?|\n/).entries()) {
    if (!line.includes(key) || !line.match(token)?.includes(key)) continue;
    rows.push({ number: index + 1, text: line, versions: versionsOnLine(line, column, key) });
  }
  return rows;
}

function singleVersion(lines: readonly ReferenceLine[]): string | null {
  if (!lines.length || lines.some(row => row.versions.length !== 1)) return null;
  const first = lines[0]!.versions[0]!;
  return lines.every(row => row.versions[0] === first) ? first : null;
}

export function compareHandover(original: string, delivered: string, id: string, sourceColumn = 0) {
  if (!isHandoverKey(id)) throw new Error('请输入完整编号。');
  const source = linesFor(original, id, sourceColumn);
  const target = linesFor(delivered, id);
  const left = singleVersion(source);
  const right = singleVersion(target);
  const status = left === null || right === null ? 'unknown' : left === right ? 'same' : 'different';
  return { source, target, status } as const;
}
