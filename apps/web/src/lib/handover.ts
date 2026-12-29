// Show the lines the reader selected. Never infer a version from a timestamp,
// another file's name or the order in which the files were read.
export interface ReferenceLine {
  readonly number: number;
  readonly text: string;
  readonly versions: readonly string[];
}

const label = /第\s*([0-9]{1,8}(?:\.[0-9]{1,8}){0,3})\s*版|(?:版本(?:号)?|(?<![a-z0-9_.:/\\+-])(?:version|rev(?:ision)?|v))\s*[:：=#]?\s*([0-9]{1,8}(?:\.[0-9]{1,8}){0,3})(?![a-z0-9_/\\+-]|\.[a-z0-9])/gi;
const columnVersion = /^v?([0-9]{1,8}(?:\.[0-9]{1,8}){0,3})$/i;
const versionToken = /^(?:v|version|rev|revision)\d+(?:\.\d+)*$/i;
const token = /[\p{L}\p{M}\p{N}_]+(?:[.:/+-][\p{L}\p{M}\p{N}_]+)*/gu;
// A version in a withdrawn or provisional sentence is unsafe to present
// as the chosen one. Other formats remain available in the raw lines.
const disputed = /作废|废弃|不(?:再|是|用|采|选|适|确|应)|取消|弃用|仅供|撤回|撤销|待(?:核|定|确|查|审|复)|暂定|未(?:核|定|确|审)|存疑|第\s*[零〇一二三四五六七八九十百千两]+\s*版|\b(?:not|withdrawn|rejected|obsolete|unconfirmed|pending|uncertain|deprecated)\b/iu;
const codeField = /核验码\s*[:：=]?\s*[a-z0-9_-]+(?=$|[\s，。；,.;])/gi;

function versionsOnLine(line: string, column: number, key: string): string[] {
  if (disputed.test(line)) return [];
  if (column > 0) {
    // A prose reference inside another record is not its identifier. Other
    // complete cells can be verification codes, not competing identifiers.
    const fields = line.split('\t');
    const field = fields[column - 1]?.trim();
    if (field === key || !fields.some(value => value.trim() === key)) return [];
    const version = field && columnVersion.exec(field)?.[1];
    return version ? [version] : [];
  }
  // Never assign another record's version to this key. Keep the original
  // line visible for review even when its association is ambiguous.
  const body = line.replace(codeField, ' ');
  const tokens = body.replace(/\p{Script=Han}/gu, s => ' '.repeat(s.length)).matchAll(token);
  let keyEnd = -1;
  for (const { index, 0: t } of tokens) {
    if (t === key) {
      if (keyEnd >= 0) return [];
      keyEnd = index + t.length;
    } else if (/[a-z]/i.test(t) && /\d/.test(t) && !versionToken.test(t)) return [];
  }
  if (keyEnd < 0) return [];
  const versions = new Set<string>();
  const remainder = body.slice(keyEnd);
  const boundary = remainder.search(/[。；;！!?？]/);
  for (const match of remainder.matchAll(label)) {
    const end = match.index! + match[0].length;
    const suffix = remainder.slice(end, end + 32);
    if (boundary >= 0 && match.index > boundary) return [];
    if (/^\s*(?:[-–—~～/至到或]|or\b)\s*(?:[vV第]?\s*\d)/.test(suffix)
      || /^(?!\p{Script=Han})[\p{L}\p{N}\p{M}]/u.test(suffix)) return [];
    const version = match[1] ?? match[2]!;
    if (match[0] !== key && version !== key) versions.add(version);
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
  // Match read_file positions. Only LF advances the line number.
  for (const [index, raw] of text.split('\n').entries()) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (!line.includes(key)) continue;
    const tokens = line.replace(/\p{Script=Han}/gu, ' ').match(token);
    if (!tokens?.includes(key)) {
      // A colon can introduce a version, or be part of a different key.
      if (tokens?.some(t => t.startsWith(key + ':') && /^(?:v|version|rev|revision)\d/i.test(t.slice(key.length + 1)))) {
        rows.push({ number: index + 1, text: line, versions: [] });
      }
      continue;
    }
    const repeatedKey = column > 0 && tokens.indexOf(key) !== tokens.lastIndexOf(key);
    rows.push({ number: index + 1, text: line, versions: repeatedKey ? [] : versionsOnLine(line, column, key) });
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
