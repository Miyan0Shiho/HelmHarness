/**
 * Compose the real DeepSeek Harness Web boot graph from the published client
 * packages installed in this package, plus one local slot-filling brand plugin.
 *
 * Source of the wire shape and boot protocol:
 * deepseek-harness@4b399c39a6d1479cd84ca591b4d7c88e24d38a96
 * packages/client/modules/src/index.ts (bootInjections) and
 * packages/client/modules/src/client/manifest.ts (WebBootGraph), MIT.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import {
  clientExportSchema,
  packageManifestSchema,
  type PackageManifest,
} from './contracts.ts'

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
  readonly kind: 'npm' | 'local'
  readonly dir: string
  readonly clientPath: string
  /** Published file name inside lib/ (client.js or client.browser.js); local is client.js. */
  readonly fileName: string
  readonly inject: string[]
  readonly external: string[]
  readonly immediately: boolean
  readonly rev: string
}

/** The bootstrap row whose ordinary client bundle supplies the module system. */
export const CLIENT_MODULES_ID = '@deepseek-ai/dsh-client-modules'

/** Local client plugin that fills the supported sidebar brand slots. */
export const LOCAL_BRAND_ID = '@helmharness/brand'

/** Local HelmHarness native-controls plugin (settings page, approval detail, session actions). */
export const LOCAL_PRODUCTION_ID = '@helmharness/production'

/** Local browser-panel plugin (native right-Sidebar tab type and body). */
export const LOCAL_BROWSER_PANEL_ID = '@helmharness/browser-panel'
export const LOCAL_MCP_ID = '@helmharness/mcp'
export const LOCAL_MEMORY_ID = '@helmharness/memory'

/** Local client plugin rows, served from this repository rather than node_modules. */
export const LOCAL_CLIENT_IDS = [LOCAL_BRAND_ID, LOCAL_PRODUCTION_ID, LOCAL_BROWSER_PANEL_ID, LOCAL_MCP_ID, LOCAL_MEMORY_ID] as const

const LOCAL_CLIENT_FILES: ReadonlyArray<{ id: string; file: string; fileName: string }> = [
  { id: LOCAL_BRAND_ID, file: 'src/brand/client.js', fileName: 'client.js' },
  { id: LOCAL_PRODUCTION_ID, file: 'src/production/client.bundle.js', fileName: 'client.bundle.js' },
  { id: LOCAL_BROWSER_PANEL_ID, file: 'src/browser/client.bundle.js', fileName: 'client.bundle.js' },
  { id: LOCAL_MCP_ID, file: 'src/mcp/client.bundle.js', fileName: 'client.bundle.js' },
  { id: LOCAL_MEMORY_ID, file: 'src/memory/client.bundle.js', fileName: 'client.bundle.js' },
]

/** Shell release these published plugin bundles were built for. */
export const SHELL_VERSION = '0.2.3-alpha.2'

/**
 * Exact plugin rows this spike composes: the required-entry closure of
 * \`@deepseek-ai/dsh-client-web\`'s eight fatal entries, computed from each
 * package's \`dsh.client.inject\` declaration in the upstream fixed-SHA tree,
 * plus the native approval composer and settings container. Keeping the set
 * explicit makes the served surface auditable.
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
  '@deepseek-ai/dsh-client-ui-approval',
  '@deepseek-ai/dsh-client-ui-chat',
  '@deepseek-ai/dsh-client-ui-context-menu',
  '@deepseek-ai/dsh-client-ui-conversation',
  '@deepseek-ai/dsh-client-ui-file-drag',
  '@deepseek-ai/dsh-client-ui-input-trigger',
  '@deepseek-ai/dsh-client-ui-layout',
  '@deepseek-ai/dsh-client-ui-renderer',
  '@deepseek-ai/dsh-client-ui-session',
  '@deepseek-ai/dsh-client-ui-session-status',
  '@deepseek-ai/dsh-client-ui-tool',
  '@deepseek-ai/dsh-client-ui-settings',
  '@deepseek-ai/dsh-client-ui-settings-general',
  '@deepseek-ai/dsh-client-ui-sidebar',
  '@deepseek-ai/dsh-client-ui-sidebar-right',
  '@deepseek-ai/dsh-client-ui-theme',
  '@deepseek-ai/dsh-client-ui-workspace',
  '@deepseek-ai/dsh-typert-registry',
] as const

function shortHash(value: string): string {
  return createHash('sha1').update(value).digest('hex').slice(0, 12)
}

function readManifest(path: string): PackageManifest {
  return packageManifestSchema.parse(JSON.parse(readFileSync(path, 'utf8')))
}

function clientExportPath(manifest: PackageManifest, id: string): string {
  const declared = manifest.exports?.['./client']
  if (declared === undefined) throw new Error(id + ': package.json has no exports["./client"]')
  const parsed = clientExportSchema.parse(declared)
  return typeof parsed === 'string' ? parsed : parsed.default
}

function dshClient(manifest: PackageManifest, id: string): {
  inject: string[]
  external: string[]
  immediately: boolean
} {
  const client = manifest.dsh?.client
  if (client === undefined) throw new Error(id + ': no dsh.client declaration')
  if (client.platform !== 'web') throw new Error(id + ': dsh.client.platform is not web')
  return {
    inject: client.inject ?? [],
    external: client.external ?? [],
    immediately: client.immediately === true,
  }
}

/** Load every declared published plugin row, plus local client plugins. */
export function loadClientPackages(packageRoot: string, webRoot: string): ClientPackage[] {
  const rows = CLIENT_PACKAGE_IDS.map((id): ClientPackage => {
    const dir = join(packageRoot, id)
    const manifestPath = join(dir, 'package.json')
    const manifest = readManifest(manifestPath)
    if (manifest.name !== id) {
      throw new Error(manifestPath + ': name ' + manifest.name + ' != ' + id)
    }
    const declaredPath = clientExportPath(manifest, id)
    const clientPath = join(dir, declaredPath)
    const fileName = declaredPath.split('/').at(-1) ?? 'client.js'
    const stat = statSync(clientPath)
    if (!stat.isFile()) throw new Error(id + ': client bundle is not a file: ' + clientPath)
    return {
      id,
      kind: 'npm',
      dir,
      clientPath,
      fileName,
      ...dshClient(manifest, id),
      rev: shortHash(id + ':' + manifest.version + ':' + String(stat.size) + ':' + String(stat.mtimeMs)),
    }
  })

  for (const local of LOCAL_CLIENT_FILES) {
    const localPath = join(webRoot, local.file)
    if (!existsSync(localPath)) continue
    const stat = statSync(localPath)
    rows.push({
      id: local.id,
      kind: 'local',
      dir: webRoot,
      clientPath: localPath,
      fileName: local.fileName,
      inject: [],
      external: [],
      immediately: false,
      rev: shortHash(local.id + ':' + String(stat.size) + ':' + String(stat.mtimeMs)),
    })
  }
  return rows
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
      throw new Error('boot graph cycle: ' + [...open, row.id].join(' -> '))
    }
    open.push(row.id)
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

/** Compose the exact \`window.__DSH_BOOT__\` graph served to the real shell. */
export function composeBootGraph(packageRoot: string, webRoot: string): {
  graph: BootGraph
  packages: readonly ClientPackage[]
} {
  const packages = orderRows(loadClientPackages(packageRoot, webRoot))
  const entries: BootEntry[] = packages.map(row => ({
    id: row.id,
    // A single-resource combo: one bundle, which is exactly what the module
    // system's batch loader accepts. Document-relative, as the shell expects.
    url: 'plugins/' + row.id + '/' + row.fileName + '?rev=' + row.rev,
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
 * Index injection rows, mirroring upstream \`bootInjections\` for the browser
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
  const rows: string[] = ['<script>' + queue + '</script>']
  for (const batch of application) rows.push('<link rel="preload" as="script" href="' + batch.url + '" />')
  for (const batch of bootstrap) rows.push('<script src="' + batch.url + '"></script>')
  const serialized = JSON.stringify(graph).replaceAll('<', String.fromCharCode(92) + 'u003c')
  const remoteAccess = JSON.stringify({ type: 'baseline', owner: false, grants: [] })
  rows.push('<script>window.__DSH_REMOTE_ACCESS__ = ' + remoteAccess + '</script>')
  rows.push('<script>window.__DSH_BOOT__ = ' + serialized + '</script>')
  return rows.join('\n    ')
}
