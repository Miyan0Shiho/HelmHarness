/**
 * Static isolation gate: server module edges via the TypeScript AST, and the
 * browser runtime module graph via Vite source maps.
 *
 * Scope statement: this gate proves that the listed server files have no
 * upstream Host/agent/LLM module edge and that the built browser source-map
 * graph contains only client/utility packages. It is a static module-edge
 * check; it does not prove runtime network behavior, dynamic eval, or code
 * that never reaches a source map.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as ts from 'typescript'
import { z } from 'zod'
import { CLIENT_PACKAGE_IDS, LOCAL_CLIENT_IDS, composeBootGraph } from '../server/boot-graph.ts'
import { packageManifestSchema, sourceMapSchema } from '../server/contracts.ts'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(join(here, '..'))
const distDir = join(webRoot, 'dist')
const outDir = join(webRoot, 'test-results', 'frontend-compat')

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error('ISOLATION FAILED: ' + message)
}

function filesBelow(directory: string, suffixes: readonly string[]): string[] {
  const found: string[] = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) found.push(...filesBelow(path, suffixes))
    else if (suffixes.some(suffix => entry.name.endsWith(suffix))) found.push(path)
  }
  return found
}

/** Parse one source file and return every static, dynamic, and require module edge. */
export function moduleSpecifiers(file: string, text: string): string[] {
  const kind = file.endsWith('.ts') || file.endsWith('.tsx') ? ts.ScriptKind.TS : ts.ScriptKind.JS
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind)
  const diagnosticsValue: unknown = Reflect.get(source, 'parseDiagnostics')
  const diagnostics = Array.isArray(diagnosticsValue) ? diagnosticsValue : []
  if (diagnostics.length > 0) {
    const detail = diagnostics.map((diagnostic) => {
      const messageText: unknown = typeof diagnostic === 'object' && diagnostic !== null
        ? Reflect.get(diagnostic, 'messageText')
        : diagnostic
      return typeof messageText === 'string' ? messageText : String(messageText)
    }).join('; ')
    throw new Error('ISOLATION FAILED: ' + file + ' has parse errors: ' + detail)
  }
  const specifiers: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const specifier = node.moduleSpecifier
      if (specifier !== undefined && ts.isStringLiteral(specifier)) specifiers.push(specifier.text)
    } else if (ts.isImportEqualsDeclaration(node)) {
      const reference = node.moduleReference
      if (ts.isExternalModuleReference(reference)
        && reference.expression !== undefined
        && ts.isStringLiteral(reference.expression)) {
        specifiers.push(reference.expression.text)
      }
    } else if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword
        && node.arguments.length > 0
        && ts.isStringLiteral(node.arguments[0])) {
        specifiers.push(node.arguments[0].text)
      } else if (ts.isIdentifier(node.expression)
        && node.expression.text === 'require'
        && node.arguments.length === 1
        && ts.isStringLiteral(node.arguments[0])) {
        specifiers.push(node.arguments[0].text)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return specifiers
}

assert(existsSync(join(distDir, 'index.html')), 'dist/index.html exists (run pnpm build)')

// 1. Server module edges, through the TypeScript parser (side-effect imports included).
const serverSuffixes = ['.ts', '.tsx', '.js', '.mjs', '.cjs'] as const
const serverFiles = filesBelow(join(webRoot, 'server'), serverSuffixes)
assert(serverFiles.length > 0, 'server sources exist')
const allowedSpecifier = /^(?:node:|ws$|zod$|\.\.?\/)/u
const scannedServer: { file: string; specifiers: string[] }[] = []
for (const file of serverFiles) {
  const specifiers = moduleSpecifiers(file, readFileSync(file, 'utf8'))
  scannedServer.push({ file: file.replace(webRoot + '/', ''), specifiers })
  for (const specifier of specifiers) {
    assert(allowedSpecifier.test(specifier), file + ' has a forbidden module edge: ' + specifier)
  }
}

// 2. Browser runtime modules from Vite source maps, validated as JSON.
const sourceMaps = filesBelow(join(distDir, 'assets'), ['.js.map'])
assert(sourceMaps.length > 0, 'built JavaScript source maps exist')
const bundledDeepseek = new Set<string>()
const allowedBundled = /^@deepseek-ai\/(?:cordis(?:-plugin-loader)?|cosmokit|dsh-client-[^/]+|dsh-util-[^/]+)$/u
for (const mapPath of sourceMaps) {
  const map = sourceMapSchema.parse(JSON.parse(readFileSync(mapPath, 'utf8')))
  for (const source of map.sources) {
    const match = /node_modules\/(@deepseek-ai\/[^/]+)/u.exec(source)
    if (match === null) continue
    const pkg = match[1]
    bundledDeepseek.add(pkg)
    assert(allowedBundled.test(pkg), 'browser bundle contains a non-client @deepseek-ai module: ' + pkg)
  }
}
for (const forbidden of ['dsh-host', 'dsh-agent', 'dsh-llm', 'dsh-session', 'dsh-tools', 'dsh-core']) {
  assert(![...bundledDeepseek].some(pkg => pkg.includes(forbidden)), 'browser bundle has no ' + forbidden + ' package')
}

// 3. Declared dependencies, validated before inspection.
const packageJsonSchema = z.object({
  dependencies: z.record(z.string(), z.string()).optional(),
  devDependencies: z.record(z.string(), z.string()).optional(),
}).passthrough()
const manifest = packageJsonSchema.parse(JSON.parse(readFileSync(join(webRoot, 'package.json'), 'utf8')))
const declared = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies })
const forbiddenDependency = /^(?:openai|@anthropic-ai\/|@deepseek-ai\/dsh-(?:host-|agent|llm|session|tools|core|subprocess|sandbox|storage|compaction|pty)(?:$|[-/]))/u
for (const name of declared) {
  assert(!forbiddenDependency.test(name), 'forbidden upstream dependency: ' + name)
}
assert(declared.includes('@deepseek-ai/dsh-client-web'), 'the real client-web shell is an explicit dependency')

// 4. Every boot row is a published browser client bundle or the local brand slot plugin.
const packageRoot = join(webRoot, 'node_modules')
const { graph, packages } = composeBootGraph(packageRoot, webRoot)
assert(packages.length >= CLIENT_PACKAGE_IDS.length, 'the boot graph composes the explicit package set')
assert(packages.length <= CLIENT_PACKAGE_IDS.length + LOCAL_CLIENT_IDS.length, 'the boot graph has at most the known local plugins')
for (const pkg of packages) {
  if (pkg.kind === 'local') {
    assert((LOCAL_CLIENT_IDS as readonly string[]).includes(pkg.id), 'local plugin is a known HelmHarness plugin: ' + pkg.id)
    assert(pkg.clientPath.includes('/src/') && pkg.clientPath.endsWith('.js'), 'the local plugin is a client bundle, got ' + pkg.clientPath)
  } else {
    assert(/\/lib\/client(?:\.browser)?\.js$/u.test(pkg.clientPath), pkg.id + ' serves a published client bundle, got ' + pkg.clientPath)
    assert(!pkg.clientPath.endsWith('/lib/index.js'), pkg.id + ' does not serve its Host lib entry')
  }
}
const rowIds = new Set(graph.entries.map(entry => entry.id))
for (const entry of graph.entries) {
  for (const external of entry.external ?? []) {
    const dependency = external.endsWith('/client') ? external.slice(0, -'/client'.length) : external
    assert(rowIds.has(dependency), entry.id + ' external ' + external + ' is a boot row')
  }
}

const evidence = {
  checkedAt: new Date().toISOString(),
  scope: {
    serverFiles: scannedServer.map(entry => entry.file),
    serverEdges: scannedServer,
    sourceMaps: sourceMaps.length,
    limitation: 'Static module-edge check only; it does not prove absence of runtime network I/O, dynamic eval, or unscanned artifacts.',
  },
  bundledDeepseekPackages: [...bundledDeepseek].sort(),
  bootRows: graph.entries.length,
  pluginBundles: packages.map(pkg => ({ id: pkg.id, kind: pkg.kind, file: pkg.fileName })),
  conclusion: 'Across the listed server sources and the built source-map module graph, no upstream Host, agent loop, Session store, tool executor, or LLM execution package is imported or bundled.',
}
mkdirSync(outDir, { recursive: true })
writeFileSync(join(outDir, 'isolation.json'), JSON.stringify(evidence, null, 2) + '\n')
console.log('PASS isolation gate')
console.log(JSON.stringify({
  scannedServerFiles: scannedServer.length,
  bundledDeepseekPackages: evidence.bundledDeepseekPackages,
  bootRows: evidence.bootRows,
  scope: evidence.scope.limitation,
}, null, 2))
