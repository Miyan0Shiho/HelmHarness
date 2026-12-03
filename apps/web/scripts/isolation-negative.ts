/**
 * Negative control for the isolation gate. It copies the server sources, the
 * gate, and the built artifacts into an isolated temporary directory, proves
 * the copy passes, then injects one side-effect import and proves the same
 * gate fails for the expected reason.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(join(here, '..'))
const outDir = join(webRoot, 'test-results', 'frontend-compat')

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error('ISOLATION NEGATIVE FAILED: ' + message)
}

function runGate(root: string): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [join(root, 'scripts', 'check-isolation.ts')], {
    cwd: root,
    encoding: 'utf8',
    timeout: 60_000,
  })
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

const temp = mkdtempSync(join(tmpdir(), 'helmharness-isolation-negative-'))
try {
  cpSync(join(webRoot, 'server'), join(temp, 'server'), { recursive: true })
  mkdirSync(join(temp, 'scripts'), { recursive: true })
  cpSync(join(webRoot, 'scripts', 'check-isolation.ts'), join(temp, 'scripts', 'check-isolation.ts'))
  cpSync(join(webRoot, 'package.json'), join(temp, 'package.json'))
  mkdirSync(join(temp, 'src', 'brand'), { recursive: true })
  cpSync(join(webRoot, 'src', 'brand', 'client.js'), join(temp, 'src', 'brand', 'client.js'))
  symlinkSync(join(webRoot, 'node_modules'), join(temp, 'node_modules'), 'dir')
  symlinkSync(join(webRoot, 'dist'), join(temp, 'dist'), 'dir')

  const positive = runGate(temp)
  assert(positive.status === 0, 'copied gate should pass before injection\nSTDOUT:\n' + positive.stdout + '\nSTDERR:\n' + positive.stderr)
  assert(positive.stdout.includes('PASS isolation gate'), 'copied gate reports its positive result')

  const target = join(temp, 'server', 'fixture-backend.ts')
  assert(existsSync(target), 'copied fixture backend exists')
  writeFileSync(target, readFileSync(target, 'utf8') + "\nimport '@deepseek-ai/dsh-agent';\n")

  const negative = runGate(temp)
  assert(negative.status !== 0, 'gate must fail after a side-effect import of @deepseek-ai/dsh-agent')
  assert(negative.stderr.includes('@deepseek-ai/dsh-agent'), 'failure names the injected module')
  assert(negative.stderr.includes('forbidden module edge'), 'failure is the module-edge rule')

  mkdirSync(outDir, { recursive: true })
  const evidence = {
    checkedAt: new Date().toISOString(),
    tempRoot: temp,
    positive: { status: positive.status, marker: 'PASS isolation gate' },
    injected: "import '@deepseek-ai/dsh-agent';",
    negative: {
      status: negative.status,
      expectedRule: 'forbidden module edge',
      stderrTail: negative.stderr.split('\n').filter(Boolean).slice(-4),
    },
  }
  writeFileSync(join(outDir, 'isolation-negative.json'), JSON.stringify(evidence, null, 2) + '\n')
  console.log('PASS isolation negative control')
  console.log(JSON.stringify(evidence, null, 2))
} finally {
  rmSync(temp, { recursive: true, force: true })
}
