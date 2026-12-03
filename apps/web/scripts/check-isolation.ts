/**
 * Static isolation gate: prove the browser bundle and the fake backend do not
 * pull in the upstream Host, agent loop, Session store, tool executor, or LLM
 * execution layer. Run after a build.
 */
import { existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CLIENT_PACKAGE_IDS, composeBootGraph } from '../server/boot-graph.ts'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = join(here, '..')
const distDir = join(webRoot, 'dist')
const outDir = join(webRoot, 'test-results', 'frontend-compat')

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error('ISOLATION FAILED: ' + message)
}

function filesBelow(directory: string, suffix: string): string[] {
  const found: string[] = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) found.push(...filesBelow(path, suffix))
    else if (entry.name.endsWith(suffix)) found.push(path)
  }
  return found
}

assert(existsSync(join(distDir, 'index.html')), 'dist/index.html exists (run pnpm build)')

// 1. Every original module Vite bundled into the shell source maps must be a
// browser client/utility package, framework vendor, or third-party library.
const sourceMaps = filesBelow(join(distDir, 'assets'), '.js.map')
assert(sourceMaps.length > 0, 'built JavaScript source maps exist')
const bundledDeepseek = new Set<string>()
const allowed = /^@deepseek-ai\/(?:cordis(?:-plugin-loader)?|cosmokit|dsh-client-[^/]+|dsh-util-[^/]+)$/u
for (const mapPath of sourceMaps) {
  const map = JSON.parse(readFileSync(mapPath, 'utf8')) as { sources?: unknown }
  assert(Array.isArray(map.sources), mapPath + ' has sources')
  for (const source of map.sources) {
    if (typeof source !== 'string') continue
    const match = /node_modules\/(@deepseek-ai\/[^/]+)/u.exec(source)
    if (match === null) continue
    const pkg = match[1]
    bundledDeepseek.add(pkg)
    assert(allowed.test(pkg), 'bundle contains a non-client @deepseek-ai module: ' + pkg)
  }
}
for (const forbidden of ['dsh-host', 'dsh-agent', 'dsh-llm', 'dsh-session', 'dsh-tools', 'dsh-core']) {
  assert(![...bundledDeepseek].some(pkg => pkg.includes(forbidden)), 'bundle has no ' + forbidden + ' package')
}

// 2. The fake Host imports only Node built-ins, ws, and local modules.
const serverFiles = filesBelow(join(webRoot, 'server'), '.ts')
assert(serverFiles.length > 0, 'server sources exist')
const allowedSpecifier = /^(?:node:|ws$|\.\.?\/)/u
for (const file of serverFiles) {
  const text = readFileSync(file, 'utf8')
  const specifiers = [...text.matchAll(/(?:from\s+|import\s*\(\s*)'([^']+)'/gu)].map(match => match[1])
  for (const specifier of specifiers) {
    assert(allowedSpecifier.test(specifier), file + ' imports only node:/ws/local, found ' + specifier)
  }
  for (const token of ['api.deepseek.com', 'openai', '@anthropic-ai', 'generativelanguage', 'api.openai.com']) {
    assert(!text.toLowerCase().includes(token.toLowerCase()), file + ' has no provider/LLM reference: ' + token)
  }
  assert(!/https?\.request\(/u.test(text), file + ' makes no outbound HTTP client request')
}

// 3. The package dependency graph declares no upstream Host or LLM package.
const manifest = JSON.parse(readFileSync(join(webRoot, 'package.json'), 'utf8')) as {
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
}
const declared = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies })
const forbiddenDependency = /^(?:openai|@anthropic-ai\/|@deepseek-ai\/dsh-(?:host-|agent|llm|session|tools|core|subprocess|sandbox|storage|compaction|pty)(?:$|[-/]))/u
for (const name of declared) {
  assert(!forbiddenDependency.test(name), 'no upstream host/agent/LLM dependency: ' + name)
}
assert(declared.includes('@deepseek-ai/dsh-client-web'), 'the real client-web shell is an explicit dependency')

// 4. Every boot row is a published browser client bundle, never a Host lib entry.
const { graph, packages } = composeBootGraph(join(webRoot, 'node_modules'))
assert(packages.length === CLIENT_PACKAGE_IDS.length, 'the boot graph composes the explicit client package set')
for (const pkg of packages) {
  assert(/\/lib\/client(?:\.browser)?\.js$/u.test(pkg.clientPath), pkg.id + ' serves a published client bundle, got ' + pkg.clientPath)
  assert(!pkg.clientPath.endsWith('/lib/index.js'), pkg.id + ' does not serve its Host lib entry')
}
const rowIds = new Set(graph.entries.map(entry => entry.id))
for (const entry of graph.entries) {
  for (const external of entry.external ?? []) {
    const dependency = external.endsWith('/client') ? external.slice(0, -'/client'.length) : external
    assert(rowIds.has(dependency) || dependency.startsWith('react'), entry.id + ' external ' + external + ' is a boot row or platform module')
  }
}

const evidence = {
  checkedAt: new Date().toISOString(),
  bundledDeepseekPackages: [...bundledDeepseek].sort(),
  serverFiles: serverFiles.map(file => file.replace(webRoot + '/', '')),
  bootRows: graph.entries.length,
  pluginBundles: packages.map(pkg => ({ id: pkg.id, file: pkg.fileName })),
  conclusion: 'No upstream Host, agent loop, Session store, tool executor, or LLM execution package is bundled, imported, declared, or served by the browser surface.',
}
mkdirSync(outDir, { recursive: true })
writeFileSync(join(outDir, 'isolation.json'), JSON.stringify(evidence, null, 2) + '\n')
console.log('PASS isolation gate')
console.log(JSON.stringify({
  bundledDeepseekPackages: evidence.bundledDeepseekPackages,
  bootRows: evidence.bootRows,
  conclusion: evidence.conclusion,
}, null, 2))
