/** One blank page with real object offsets. Two equal-length variants let
 * download tests distinguish a version change from a size change. */
export function blankPdf(version: '1.7' | '1.6' = '1.7'): string {
  let pdf = '%PDF-' + version + '\n';
  const entries = ['0000000000 65535 f \n'];
  for (const body of [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 320 480] /Resources << >> >>',
  ]) {
    const offset = Buffer.byteLength(pdf);
    pdf += String(entries.length) + ' 0 obj\n' + body + '\nendobj\n';
    entries.push(String(offset).padStart(10, '0') + ' 00000 n \n');
  }
  const xref = Buffer.byteLength(pdf);
  return pdf + 'xref\n0 4\n' + entries.join('') + 'trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n';
}
