import type { DependencyProbe } from './types.ts';

/** External dependencies exercised by the full M3 acceptance paths.
 * Capability discovery is not proof of a successful render or conversion. */
const suites = [
  { id: 'docx', commands: ['soffice', 'pdftoppm'], packages: ['docx', 'lxml'] },
  { id: 'xlsx', commands: ['soffice', 'pdftoppm'], packages: ['lxml'] },
  { id: 'pptx', commands: ['soffice', 'pdftoppm'], packages: ['pptx'] },
  { id: 'pdfPreview', commands: ['pdftoppm'], packages: ['reportlab'] },
  { id: 'pdfReadOcr', commands: ['tesseract', 'pdftoppm'], packages: ['pymupdf'] },
  { id: 'image', commands: [], packages: ['pillow'] },
  { id: 'markdown', commands: ['pandoc'], packages: [] },
  { id: 'latex', commands: ['pdflatex', 'pdftoppm'], packages: [] },
] as const;

export function documentRequirements(deps: DependencyProbe) {
  const checks = suites.map(({ id, commands, packages }) => ({
    id,
    missing: [
      ...commands.filter(name => deps.commands[name] !== true),
      ...packages.filter(name => deps.pythonPackages[name] !== true),
    ],
  }));
  const missing = [...new Set(checks.flatMap(row => row.missing))];
  return { ready: missing.length === 0, missing, checks };
}
