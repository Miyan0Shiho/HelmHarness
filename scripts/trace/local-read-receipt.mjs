/**
 * Check an entire, untransformed read_file receipt. Return null for missing or
 * inconsistent evidence; an empty string is valid. Also embedded verbatim in
 * the private reader. No filesystem, digest lookup or access to future events.
 */
export function wholeReadBody(path, value, read, mark) {
  if (typeof path !== 'string' || !path || /[\r\n\x00\ud800-\udfff]/u.test(path)
    || typeof value !== 'string' || read?.coverage !== 'whole' || read.exactUtf8 !== true
    || read.start !== 0 || read.end !== read.lines || read.selectedChars !== read.returnedChars
    || !read.version || read.version !== mark?.fileVersion || !read.pathId || read.pathId !== mark.path?.version
    || ['start','end','lines','bytes','selectedChars','returnedChars','exactUtf8','headerMode',
      'physicalLines','endsWithLf','lastPhysicalLineEmpty'].some(k => read[k] !== mark[k])) return null;
  const at = value.indexOf('\n');
  if (at < 0) return null;
  const body = value.slice(at + 1), encoder = new TextEncoder();
  if (mark.path.chars !== path.length || mark.path.bytes !== encoder.encode(path).length
    || body.length !== read.returnedChars || encoder.encode(body).length !== read.bytes
    || /[\x00\ud800-\udfff]/u.test(body)) return null;
  let positions = 1;
  for (let i = body.indexOf('\n'); i >= 0; i = body.indexOf('\n', i + 1)) positions++;
  if (positions !== read.lines) return null;

  // Both the earliest recordings (no physical facts) and the intermediate
  // recordings (physical facts, no headerMode) used split-position headers.
  const mode = mark.headerMode;
  if (mode !== undefined && mode !== 'physical' && mode !== 'positions') return null;
  const lf = body.endsWith('\n');
  const physical = body.length === 0 ? 0 : positions - Number(lf);
  if (mode !== undefined || ['physicalLines','endsWithLf','lastPhysicalLineEmpty'].some(k => Object.hasOwn(mark, k))) {
    const end = body.length - (body.endsWith('\r\n') ? 2 : Number(lf));
    const lastEmpty = physical === 0 ? null : end === 0 || body[end - 1] === '\n';
    if (mark.physicalLines !== physical || mark.endsWithLf !== lf || mark.lastPhysicalLineEmpty !== lastEmpty) return null;
  }
  const n = mode === 'physical' ? physical : positions;
  const header = path + ' — ' + (n === 0 ? 'EOF (0 lines)' : 'lines 1-' + n + ' of ' + n);
  return value.slice(0, at) === header ? body : null;
}
