/** Project path separators in the frozen Windows transcripts into today's tool display.
 * Preserve every byte of file contents, glob order and all other receipt fields.
 */
export function historicalDisplay(name: string, args: string, output: string, paths: readonly string[]): string {
  if (name === 'read_file') {
    const path: unknown = JSON.parse(args).path;
    if (typeof path !== 'string' || !paths.includes(path)) return output;
    const old = path.replaceAll('/', '\\');
    if (output.startsWith(old + ' — lines ')) return path + output.slice(old.length);
  }
  if (name === 'glob' && output.startsWith('Glob "')) {
    return output.split('\n').map((line, i) => {
      const path = line.replaceAll('\\', '/');
      return i > 0 && paths.includes(path) ? path : line;
    }).join('\n');
  }
  return output;
}
