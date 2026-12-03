/**
 * Compose the real DeepSeek Harness Web boot graph from the published client
 * packages installed in this package. No upstream Host code is imported: this
 * module reads package manifests and built `lib/client.js` files only.
 *
 * Source of the wire shape and boot protocol:
 * deepseek-harness@4b399c39a6d1479cd84ca591b4d7c88e24d38a96
 * packages/client/modules/src/index.ts (bootInjections) and
 * packages/client/modules/src/client/manifest.ts (WebBootGraph), MIT.
 */
import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'

export interface BootEntry {
  readonly id: string
  readonly url: string
  readonly rev: string
  readonly inject?: string[]
  readonly immediately?: boolean
  readonly external?: string[]
}

export interface BootBatch {
  readonly phase: 'bootstrap' | 'application'
  readonly url: string
  readonly rev: string
  readonly entries: string[]
}

export interface BootGraph {
  readonly rev: string
  readonly release: { readonly version: string }
  readonly entries: BootEntry[]
  readonly batches: BootBatch[]
}

export interface ClientPackage {
  readonly id: string
  readonly dir: string
  readonly clientPath: string
  /** Published file name inside lib/ (clients are client.js or client.browser.js). */
  readonly fileName: string
  readonly inject: string[]
  readonly external: string[]
  readonly immediately: boolean
  readonly rev: string
}

/** The bootstrap row whose ordinary client bundle supplies the module system. */
export const CLIENT_MODULES_ID = '@deepseek-ai/dsh-client-modules'

/** Shell release these published plugin bundles were built for. */
export const SHELL_VERSION = '0.2.3-alpha.2'

/**
 * Exact plugin rows this spike composes: the required-entry closure of
 * `@deepseek-ai/dsh-client-web`'s eight fatal entries, computed from each
 * package's `dsh.client.inject` declaration in the upstream fixed-SHA tree.
 * Keeping the set explicit makes the served surface auditable.
 */
export const CLIENT_PACKAGE_IDS = [
  '@deepseek-ai/dsh-api-gateway',
  '@deepseek-ai/dsh-api-remote-access',
  '@deepseek-ai/dsh-api-remotes',
  '@deepseek-ai/dsh-api-session-controller',
  '@deepseek-ai/dsh-api-workspace-controller',
  '@deepseek-ai/dsh-client-connection',
  '@deepseek-ai/dsh-client-file-upload',
  '@deepseek-ai/dsh-client-locale',
  '@deepseek-ai/dsh-client-modules',
  '@deepseek-ai/dsh-client-resources',
  '@deepseek-ai/dsh-client-shortcuts',
  '@deepseek-ai/dsh-client-ui-chat',
  '@deepseek-ai/dsh-client-ui-context-menu',
  '@deepseek-ai/dsh-client-ui-conversation',
  '@deepseek-ai/dsh-client-ui-file-drag',
  '@deepseek-ai/dsh-client-ui-input-trigger',
  '@deepseek-ai/dsh-client-ui-layout',
  '@deepseek-ai/dsh-client-ui-renderer',
  '@deepseek-ai/dsh-client-ui-session',
  '@deepseek-ai/dsh-client-ui-session-status',
  '@deepseek-ai/dsh-client-ui-settings',
  '@deepseek-ai/dsh-client-ui-sidebar',
  '@deepseek-ai/dsh-client-ui-sidebar-right',
  '@deepseek-ai/dsh-client-ui-theme',
  '@deepseek-ai/dsh-client-ui-workspace',
  '@deepseek-ai/dsh-typert-registry',
] as const

function shortHash(value: string): string {
  return createHash('sha1').update(value).digest('hex').slice(0, 12)
}

function clientExportPath(manifest: Record<string, unknown>, id: string): string {
  const exportsField = manifest['exports'] as Record<string, unknown> | undefined
  const client = exportsField?.['./client']
  if (typeof client === 'string') return client
  if (typeof client === 'object' && client !== null) {
    const fallback = (client as Record<string, unknown>)['default']
    if (typeof fallback === 'string') return fallback
  }
  throw new Error(`${id}: package.json exports["./client"] is not a published client bundle path`)
}

function dshClient(manifest: Record<string, unknown>, id: string): {
  inject: string[]
  external: string[]
  immediately: boolean
} {
  const declaration = manifest['dsh'] as Record<string, unknown> | undefined
  const client = declaration?.['client'] as Record<string, unknown> | undefined
  if (client === undefined) throw new Error(`${id}: no dsh.client declaration`)
  if (client['platform'] !== 'web') throw new Error(`${id}: dsh.client.platform is not web`)
  const stringArray = (value: unknown, field: string): string[] => {
    if (value === undefined) return []
    if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
      throw new Error(`${id}: dsh.client.${field} must be a string array`)
    }
    return value as string[]
  }
  return {
    inject: stringArray(client['inject'], 'inject'),
    external: stringArray(client['external'], 'external'),
    immediately: client['immediately'] === true,
  }
}

/** Load every declared plugin row from the installed published packages. */
export function loadClientPackages(packageRoot: string): ClientPackage[] {
  return CLIENT_PACKAGE_IDS.map((id) => {
    const dir = join(packageRoot, id)
    const manifestPath = join(dir, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
    if (manifest['name'] !== id) throw new Error(`${manifestPath}: name ${String(manifest['name'])} != ${id}`)
    const declaredPath = clientExportPath(manifest, id)
    const clientPath = join(dir, declaredPath)
    const fileName = declaredPath.split('/').at(-1) ?? 'client.js'
    const stat = statSync(clientPath)
    if (!stat.isFile()) throw new Error(`${id}: client bundle is not a file: ${clientPath}`)
    const declared = dshClient(manifest, id)
    return {
      id,
      dir,
      clientPath,
      fileName,
      ...declared,
      rev: shortHash(`${id}:${String(manifest['version'])}:${String(stat.size)}:${String(stat.mtimeMs)}`),
    }
  })
}

function stripClientSuffix(specifier: string): string {
  return specifier.endsWith('/client') ? specifier.slice(0, -'/client'.length) : specifier
}

/**
 * Order rows so every requested dynamic package precedes its consumers.
 * Scan order breaks ties. Inject edges are Cordis service edges and may cycle.
 */
export function orderRows(rows: readonly ClientPackage[]): ClientPackage[] {
  const byId = new Map(rows.map(row => [row.id, row]))
  const ordered: ClientPackage[] = []
  const placed = new Set<string>()
  const open: string[] = []
  const visit = (row: ClientPackage): void => {
    if (placed.has(row.id)) return
    if (open.includes(row.id)) {
      throw new Error(`boot graph cycle: ${[...open, row.id].join(' -> ')}`)
    }
    open.push(row.id)
    // Upstream orders only by requested dynamic modules; Cordis owns inject
    // waiting and permits the service-dependency cycles inject edges can form.
    for (const dependency of row.external.map(stripClientSuffix)) {
      const target = byId.get(dependency)
      if (target !== undefined) visit(target)
    }
    open.pop()
    placed.add(row.id)
    ordered.push(row)
  }
  for (const row of rows) visit(row)
  return ordered
}

/** Compose the exact `window.__DSH_BOOT__` graph served to the real shell. */
export function composeBootGraph(packageRoot: string): {
  graph: BootGraph
  packages: readonly ClientPackage[]
} {
  const packages = orderRows(loadClientPackages(packageRoot))
  const entries: BootEntry[] = packages.map(row => ({
    id: row.id,
    // A single-resource combo: one bundle, which is exactly what the module
    // system's batch loader accepts. Document-relative, as the shell expects.
    url: `plugins/${row.id}/${row.fileName}?rev=${row.rev}`,
    rev: row.rev,
    ...(row.inject.length > 0 ? { inject: row.inject } : {}),
    ...(row.immediately ? { immediately: true } : {}),
    ...(row.external.length > 0 ? { external: row.external } : {}),
  }))
  const batches: BootBatch[] = entries.map(entry => ({
    phase: entry.id === CLIENT_MODULES_ID ? 'bootstrap' : 'application',
    url: entry.url,
    rev: entry.rev,
    entries: [entry.id],
  }))
  const rev = shortHash(JSON.stringify({ entries: entries.map(entry => [entry.id, entry.rev]), batches }))
  return {
    graph: {
      rev,
      release: { version: SHELL_VERSION },
      entries,
      batches,
    },
    packages,
  }
}

/**
 * Index injection rows, mirroring upstream `bootInjections` for the browser
 * registration facade. The queue script is upstream's, parameterized only by
 * the bootstrap package id, so the real browser half runs unchanged.
 */
export function bootInjectionHtml(graph: BootGraph): string {
  const bootstrapId = JSON.stringify(CLIENT_MODULES_ID)
  const queue = `(()=>{
const pendingQueue=[]
window.__ModuleLoader__={
  mode:"queue",
  pendingQueue,
  load(registration){pendingQueue.push(registration)},
  create(options){
    if(this.mode!=="queue")throw new Error("client-modules: window.__ModuleLoader__.create called after module-system boot")
    const index=pendingQueue.findIndex(registration=>registration.id===${bootstrapId})
    const registration=pendingQueue[index]
    if(registration===undefined)throw new Error("client-modules: HTML did not preload ${CLIENT_MODULES_ID}/client.js")
    pendingQueue.splice(index,1)
    const exports=registration.factory(specifier=>{
      throw new Error('client-modules: ${CLIENT_MODULES_ID}/client.js requested external "'+specifier+'" before the module system existed')
    })
    if(typeof exports!=="object"||exports===null||typeof exports.createClientModuleSystem!=="function"||typeof exports.apply!=="function"){
      throw new Error("client-modules: ${CLIENT_MODULES_ID}/client.js did not export the bootstrap module face")
    }
    return exports.createClientModuleSystem(this,{id:registration.id,exports},options)
  }
}
})()`
  const bootstrap = graph.batches.filter(batch => batch.phase === 'bootstrap')
  const application = graph.batches.filter(batch => batch.phase === 'application')
  const rows: string[] = [`<script>${queue}</script>`]
  for (const batch of application) rows.push(`<link rel="preload" as="script" href="${batch.url}" />`)
  for (const batch of bootstrap) rows.push(`<script src="${batch.url}"></script>`)
  const serialized = JSON.stringify(graph).replaceAll('<', '\\\\u003c')
  rows.push(`<script>window.__DSH_BOOT__ = ${serialized}</script>`)
  return rows.join('\n    ')
}
