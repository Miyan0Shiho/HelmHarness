import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, test } from 'node:test';
import type { JsonObject, PreparedToolCall, ToolExecutionContext } from '@helmharness/runtime';
import { createLspTools, type LspToolRegistry } from '../src/lsp/index.ts';

const directories: string[] = [];
let sequence = 0;

function workspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'helmharness-lsp-real-'));
  directories.push(root);
  return root;
}

afterEach(() => {
  // Windows can briefly retain the server's working-directory handle after
  // exit. Retry only fixture cleanup. A persistent lock must still fail.
  for (const path of directories.splice(0)) {
    rmSync(path, { recursive: true, force: true, maxRetries: process.platform === 'win32' ? 4 : 0, retryDelay: 50 });
  }
});

function write(root: string, path: string, content: string): string {
  const target = join(root, path);
  mkdirSync(join(target, '..'), { recursive: true });
  writeFileSync(target, content);
  return target;
}

function positionOf(text: string, needle: string, occurrence = 0): { line: number; character: number } {
  let index = -1;
  for (let count = 0; count <= occurrence; count += 1) {
    index = text.indexOf(needle, index + 1);
    if (index === -1) throw new Error('Needle not found: ' + needle);
  }
  const before = text.slice(0, index);
  const lines = before.split('\n');
  return { line: lines.length - 1, character: lines[lines.length - 1]?.length ?? 0 };
}

function context(toolCallId: string, signal: AbortSignal = new AbortController().signal): ToolExecutionContext {
  return { runId: 'run_lsp', sessionId: 'ses_lsp', toolCallId, signal };
}

async function invoke(
  registry: LspToolRegistry,
  name: string,
  input: JsonObject,
  signal?: AbortSignal,
): Promise<{ content: string; isError: boolean }> {
  const call = { id: 'call_' + String(++sequence), name, argumentsJson: JSON.stringify(input) };
  const prepared: PreparedToolCall = await registry.prepare(call, input);
  return registry.execute(prepared, context(prepared.call.id, signal));
}

function alive(pid: number | null): boolean {
  if (pid === null) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

async function closeAndVerifyExit(registry: LspToolRegistry): Promise<void> {
  const status = registry.status();
  const pid = status[0]?.pid ?? null;
  try {
    assert.equal(status.length, 1);
    assert.equal(alive(pid), true, 'language server must be running before close');
  } finally {
    await registry.close();
  }
  assert.equal(alive(pid), false, 'language server must have exited before fixture cleanup');
}

test('TypeScript cross-file definition, hover, references and implementation follow edits', { timeout: 120_000 }, async () => {
  const root = workspace();
  const types = [
    'export interface Greeter {',
    '  greet(name: string): string;',
    '}',
    '',
    'export const answer = 42;',
    '',
    'export function describe(value: number): string {',
    '  return String(value);',
    '}',
    '',
  ].join('\n');
  const impl = [
    "import { answer, Greeter } from './types';",
    '',
    'export class EnglishGreeter implements Greeter {',
    '  greet(name: string): string {',
    "    return 'Hello ' + name + ' ' + answer;",
    '  }',
    '}',
    '',
  ].join('\n');
  const use = [
    "import { answer } from './types';",
    "import { EnglishGreeter } from './impl';",
    '',
    'const greeter = new EnglishGreeter();',
    "console.log(greeter.greet('world'), answer);",
    '',
  ].join('\n');
  write(root, 'src/types.ts', types);
  write(root, 'src/impl.ts', impl);
  write(root, 'src/use.ts', use);
  // A normal TypeScript project sees typescript through node_modules.
  const require = createRequire(import.meta.url);
  const typescriptPackage = dirname(dirname(require.resolve('typescript/lib/tsserver.js')));
  mkdirSync(join(root, 'node_modules'), { recursive: true });
  symlinkSync(typescriptPackage, join(root, 'node_modules', 'typescript'), 'dir');
  const registry = createLspTools({ workspace: root, requestTimeoutMs: 60_000 });
  try {
    const connected = await registry.connect({ path: 'src/use.ts' });
    assert.equal(connected.length, 1);
    assert.equal(connected[0]?.state, 'ready', connected[0]?.error ?? 'no error');
    assert.equal(connected[0]?.serverId, 'typescript-language-server');
    assert.equal(connected[0]?.version, '6.0.1');
    assert.equal(connected[0]?.compilerVersion, '6.0.3');
    const pid = connected[0]?.pid ?? null;
    assert.equal(alive(pid), true);

    const usePosition = positionOf(use, 'answer', 1);
    const definition = await invoke(registry, 'lsp_definition', {
      path: 'src/use.ts', line: usePosition.line, character: usePosition.character,
    });
    assert.equal(definition.isError, false, definition.content);
    assert.match(definition.content, /src\/types\.ts:5:/);
    assert.match(definition.content, /answer/);
    assert.match(definition.content, /export const answer = 42/);

    const hover = await invoke(registry, 'lsp_hover', {
      path: 'src/use.ts', line: usePosition.line, character: usePosition.character,
    });
    assert.equal(hover.isError, false, hover.content);
    assert.match(hover.content, /42/);

    const declaration = positionOf(types, 'answer');
    const references = await invoke(registry, 'lsp_references', {
      path: 'src/types.ts', line: declaration.line, character: declaration.character,
    });
    assert.equal(references.isError, false, references.content);
    assert.match(references.content, /src\/impl\.ts/);
    assert.match(references.content, /src\/use\.ts/);
    const beforeUseLines = references.content.split('\n').filter(line => line.includes('src/use.ts')).length;

    const greet = positionOf(types, 'greet');
    const implementation = await invoke(registry, 'lsp_implementation', {
      path: 'src/types.ts', line: greet.line, character: greet.character,
    });
    assert.equal(implementation.isError, false, implementation.content);
    assert.match(implementation.content, /src\/impl\.ts/);
    assert.match(implementation.content, /greet/);

    // The open document must be re-read and changed, not reused from cache.
    write(root, 'src/types.ts', '// shifted\n\n' + types);
    const shifted = await invoke(registry, 'lsp_definition', {
      path: 'src/use.ts', line: usePosition.line, character: usePosition.character,
    });
    assert.equal(shifted.isError, false, shifted.content);
    assert.match(shifted.content, /src\/types\.ts:7:/);

    write(root, 'src/use.ts', use + 'console.log(answer);\n');
    const after = await invoke(registry, 'lsp_references', {
      path: 'src/types.ts', line: declaration.line + 2, character: declaration.character,
    });
    assert.equal(after.isError, false, after.content);
    const afterUseLines = after.content.split('\n').filter(line => line.includes('src/use.ts')).length;
    assert.ok(afterUseLines > beforeUseLines, 'new reference was not observed: ' + after.content);
  } finally {
    await closeAndVerifyExit(registry);
  }
});

test('builtin TypeScript uses the host compiler and never executes a workspace tsserver entry', { timeout: 120_000 }, async () => {
  const root = workspace();
  const marker = join(root, 'workspace-tsserver-ran.txt');
  const fakeTsserver = 'require("node:fs").writeFileSync(' + JSON.stringify(marker) + ', "executed");\nprocess.exit(1);\n';
  write(root, 'node_modules/typescript/package.json', JSON.stringify({ name: 'typescript', version: '9.9.9' }) + '\n');
  write(root, 'node_modules/typescript/lib/tsserver.js', fakeTsserver);
  const lib = 'export const fallbackValue = 99;\n';
  const use = "import { fallbackValue } from './lib';\n\nconsole.log(fallbackValue);\n";
  write(root, 'src/lib.ts', lib);
  write(root, 'src/use.ts', use);
  const registry = createLspTools({ workspace: root, requestTimeoutMs: 60_000 });
  try {
    const connected = await registry.connect({ path: 'src/use.ts' });
    assert.equal(connected[0]?.state, 'ready', connected[0]?.error ?? 'no error');
    assert.equal(connected[0]?.version, '6.0.1');
    assert.equal(connected[0]?.compilerVersion, '6.0.3');
    const position = positionOf(use, 'fallbackValue', 1);
    const definition = await invoke(registry, 'lsp_definition', {
      path: 'src/use.ts', line: position.line, character: position.character,
    });
    assert.equal(definition.isError, false, definition.content);
    assert.match(definition.content, /src\/lib\.ts/);
    assert.equal(existsSync(marker), false, 'workspace TypeScript entry was executed');
  } finally {
    await closeAndVerifyExit(registry);
    assert.equal(existsSync(marker), false, 'workspace TypeScript entry was executed during close');
  }
});
test('JavaScript cross-file definition, hover and references follow file changes', { timeout: 120_000 }, async () => {
  const root = workspace();
  write(root, 'package.json', '{"type":"module"}');
  write(root, 'jsconfig.json', JSON.stringify({ compilerOptions: { checkJs: true, target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext' }, include: ['src/**/*.js'] }));
  const lib = '/** @param {string} name */\nexport function welcome(name) { return "Hello " + name; }\n';
  const use = 'import { welcome } from "./lib.js";\nconsole.log(welcome("world"));\n';
  write(root, 'src/lib.js', lib);
  write(root, 'src/use.js', use);
  const registry = createLspTools({ workspace: root, requestTimeoutMs: 60_000 });
  try {
    const position = positionOf(use, 'welcome', 1);
    const query = { path: 'src/use.js', ...position };
    const definition = await invoke(registry, 'lsp_definition', query);
    assert.equal(definition.isError, false, definition.content);
    assert.match(definition.content, /src\/lib\.js:2:/);
    const hover = await invoke(registry, 'lsp_hover', query);
    assert.equal(hover.isError, false, hover.content);
    assert.match(hover.content, /name: string/);
    const references = await invoke(registry, 'lsp_references', { path: 'src/lib.js', ...positionOf(lib, 'welcome') });
    assert.equal(references.isError, false, references.content);
    assert.match(references.content, /src\/use\.js/);
    write(root, 'src/lib.js', '// shifted\n\n' + lib);
    const moved = await invoke(registry, 'lsp_definition', query);
    assert.equal(moved.isError, false, moved.content);
    assert.match(moved.content, /src\/lib\.js:4:/);
  } finally { await closeAndVerifyExit(registry); }
});

test('Python cross-file definition, hover, references and implementation follow edits', { timeout: 180_000 }, async () => {
  const root = workspace();
  const models = [
    'from abc import ABC, abstractmethod',
    '',
    '',
    'class Repository(ABC):',
    '    @abstractmethod',
    '    def get(self, key: str) -> str:',
    '        ...',
    '',
    '',
    'VALUE: int = 7',
    '',
    '',
    'def helper() -> int:',
    '    return VALUE',
    '',
  ].join('\n');
  const service = [
    'from .models import Repository, VALUE, helper',
    '',
    '',
    'class MemoryRepository(Repository):',
    '    def get(self, key: str) -> str:',
    '        return key + str(VALUE)',
    '',
    '',
    'def run(repo: Repository) -> str:',
    '    return repo.get("x") + str(helper())',
    '',
  ].join('\n');
  write(root, 'pkg/__init__.py', '');
  write(root, 'pkg/models.py', models);
  write(root, 'pkg/service.py', service);
  write(root, 'pyrightconfig.json', JSON.stringify({ include: ['pkg'] }) + '\n');
  const registry = createLspTools({ workspace: root });
  try {
    const connected = await registry.connect({ path: 'pkg/service.py' });
    assert.equal(connected.length, 1);
    assert.equal(connected[0]?.state, 'ready', connected[0]?.error ?? 'no error');
    assert.equal(connected[0]?.serverId, 'pyright');
    assert.equal(connected[0]?.version, '1.1.414');

    const repoPosition = positionOf(service, 'Repository');
    const definition = await invoke(registry, 'lsp_definition', {
      path: 'pkg/service.py', line: repoPosition.line, character: repoPosition.character,
    });
    assert.equal(definition.isError, false, definition.content);
    assert.match(definition.content, /pkg\/models\.py:4:/);
    assert.match(definition.content, /class Repository/);

    const valuePosition = positionOf(service, 'VALUE', 1);
    const hover = await invoke(registry, 'lsp_hover', {
      path: 'pkg/service.py', line: valuePosition.line, character: valuePosition.character,
    });
    assert.equal(hover.isError, false, hover.content);
    assert.match(hover.content, /VALUE.*int|int.*VALUE/);

    const declaration = positionOf(models, 'VALUE');
    const references = await invoke(registry, 'lsp_references', {
      path: 'pkg/models.py', line: declaration.line, character: declaration.character,
    });
    assert.equal(references.isError, false, references.content);
    assert.match(references.content, /pkg\/service\.py/);

    const abstractGet = positionOf(models, 'get');
    const implementation = await invoke(registry, 'lsp_implementation', {
      path: 'pkg/models.py', line: abstractGet.line, character: abstractGet.character,
    });
    // Pyright advertises no textDocument/implementation capability; the tool
    // must state that explicitly instead of inventing a reference-based answer.
    assert.equal(implementation.isError, true);
    assert.match(implementation.content, /does not support implementation/);

    write(root, 'pkg/models.py', '\n\n' + models);
    const shifted = await invoke(registry, 'lsp_definition', {
      path: 'pkg/service.py', line: repoPosition.line, character: repoPosition.character,
    });
    assert.equal(shifted.isError, false, shifted.content);
    assert.match(shifted.content, /pkg\/models\.py:6:/);
  } finally {
    await closeAndVerifyExit(registry);
  }
});
