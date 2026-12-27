/**
 * Shape-only hint for a private final answer. The viewer inlines this function.
 * A match is never a tool proposal, evidence of execution, or a reason to retry.
 * Scan forward with bounded lookahead. Do not capture names or parameter values.
 */
export function textToolSignal(content, structuredCount) {
  if (structuredCount !== 0 || typeof content !== 'string' || content.length > 1_048_576) return null;
  const n = content.length;
  let i = content.charCodeAt(0) === 0xfeff ? 1 : 0;
  function spaces() {
    let indent = 0;
    while (i < n) {
      const c = content.charCodeAt(i);
      if (c === 10 || c === 13) indent = 0;
      else if (c === 32 || c === 9) indent += c === 9 ? 4 : 1;
      else break;
      i++;
    }
    return indent;
  }
  if (spaces() >= 4 || content[i] !== '<') return null; // Markdown indentation or surrounding text
  const forms = [
    ['｜｜DSML｜｜', ' ', 'calls>'], ['||DSML||', ' ', 'calls>'],
    ['｜DSML｜', '', 'tool_calls>'], ['|DSML|', '', 'tool_calls>'],
  ];
  function markerAt(p) {
    if (content[p] !== '|' && content[p] !== '｜') return null;
    for (const form of forms) if (content.startsWith(form[0], p)) return form;
    return null;
  }
  const form = markerAt(i + 1);
  if (!form) return null;
  const [marker, gap, root] = form, open = '<' + marker + gap, close = '</' + marker + gap;
  let cut = false, seen = false;
  function take(token) {
    if (content.startsWith(token, i)) {
      i += token.length;
      cut = false;
      return true;
    }
    // A proper prefix at EOF is different from a contradictory closing tag.
    if (n - i < token.length) {
      for (let p = i; p < n; p++) if (content[p] !== token[p - i]) return false;
      cut = true;
    }
    return false;
  }
  const nameChars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_.:-';
  function skipName() {
    const start = i;
    while (i < n && nameChars.includes(content[i])) {
      if (i - start === 256) return false;
      i++;
    }
    return i > start;
  }
  const stopped = () => seen && (cut || i === n) ? { state: 'partial' } : null;
  if (!take(open + root)) return null;
  for (;;) {
    spaces();
    if (take(close + root)) {
      spaces();
      return seen && i === n ? { state: 'complete' } : null;
    }
    if (!take(open + 'invoke name="') || !skipName()) return stopped();
    seen = true;
    if (!take('">')) return stopped();
    for (;;) {
      spaces();
      if (take(close + 'invoke>')) break;
      if (!take(open + 'parameter name="') || !skipName()) return stopped();
      if (!take('">') && !take('" string="true">') && !take('" string="false">')) return stopped();
      // Values are opaque. Only look for the next DSML delimiter.
      for (;;) {
        i = content.indexOf('<', i);
        if (i < 0) return { state: 'partial' };
        if (markerAt(i + (content[i + 1] === '/' ? 2 : 1))) break;
        i++;
      }
      if (!take(close + 'parameter>')) return stopped();
    }
  }
}
