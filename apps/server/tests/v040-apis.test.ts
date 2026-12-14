import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Provider } from '@helmharness/runtime';
import { createHttpServer } from '../src/http.ts';
import { createHarnessService } from '../src/service.ts';
import { SettingsStore } from '../src/settings.ts';
import { openHarnessStore } from '../src/storage/index.ts';
import { createStaticWebFrontend } from '../src/static-web.ts';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeBlockingProvider(): { provider: Provider; release: () => void; started: Promise<void> } {
  let resolveStart!: () => void;
  const started = new Promise<void>(resolve => { resolveStart = resolve; });
  let releaseGate!: () => void;
  const gate = new Promise<void>(resolve => { releaseGate = resolve; });
  const provider: Provider = {
    id: 'test-blocking',
    async *stream(_request, { signal }) {
      resolveStart();
      await new Promise<void>((resolve, reject) => {
        if (signal.aborted) { reject(signal.reason); return; }
        const onAbort = () => reject(signal.reason);
        signal.addEventListener('abort', onAbort, { once: true });
        void gate.then(() => { signal.removeEventListener('abort', onAbort); resolve(); });
      });
      yield { type: 'content', delta: 'done' };
      yield {
        type: 'turn',
        message: { role: 'assistant', content: 'done', reasoning: '', toolCalls: [], finishReason: 'stop' },
        usage: null,
      };
    },
  };
  return { provider, release: () => releaseGate(), started };
}

test('v0.4.0 backend APIs: workspace browse/preview/search, session rename/delete, instructions & static SPA', async () => {
  const root = makeTempDir('helm-v040-');
  const dataDir = join(root, 'data');
  const workspace = join(root, 'workspace');
  const outside = join(root, 'outside.txt');
  const distDir = join(root, 'web-dist');

  mkdirSync(join(workspace, 'src'), { recursive: true });
  mkdirSync(join(workspace, 'node_modules', 'pkg'), { recursive: true });
  mkdirSync(join(workspace, '.agents', 'skills', 'demo-skill'), { recursive: true });
  mkdirSync(join(distDir, 'assets'), { recursive: true });

  writeFileSync(join(workspace, 'README.md'), '# Hello Helm\n', 'utf8');
  writeFileSync(join(workspace, 'src', 'index.ts'), 'export const answer = 42;\n', 'utf8');
  writeFileSync(join(workspace, 'src', 'binary.bin'), Buffer.from([0, 1, 2, 0, 255]));
  writeFileSync(join(workspace, '.env'), 'SECRET=topsecret\n', 'utf8');
  writeFileSync(join(workspace, 'node_modules', 'pkg', 'a.js'), 'module.exports = 1;\n', 'utf8');
  writeFileSync(outside, 'outside secret', 'utf8');
  symlinkSync(outside, join(workspace, 'escape-link.txt'));
  writeFileSync(join(workspace, 'AGENTS.md'), '# Repo Rules\nAlways test.\n', 'utf8');
  writeFileSync(
    join(workspace, '.agents', 'skills', 'demo-skill', 'SKILL.md'),
    '---\nname: demo-skill\ndescription: Demo skill for inspection\n---\nBody here.\n',
    'utf8',
  );
  writeFileSync(join(distDir, 'index.html'), '<!doctype html><title>HelmHarness v2</title>', 'utf8');
  writeFileSync(join(distDir, 'assets', 'app.js'), 'console.log("ok");', 'utf8');

  const db = await openHarnessStore({ dataDir });
  const blocking = makeBlockingProvider();
  const settings = new SettingsStore({ dataDir, environment: {} });
  const service = createHarnessService({
    store: db.store,
    settings,
    dataDir,
    defaultWorkspace: workspace,
    demo: true,
    providerFactory: () => blocking.provider,
  });
  const frontend = createStaticWebFrontend({ distDir });
  const app = createHttpServer({ service, frontend });
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  const headers = { host: new URL(address).host };

  try {
    // 1. Static SPA serves index, assets, SPA fallback, and rejects unknown API
    const indexRes = await fetch(`${address}/`, { headers });
    assert.equal(indexRes.status, 200);
    assert.match(await indexRes.text(), /HelmHarness v2/);

    const spaRes = await fetch(`${address}/sessions/abc`, { headers });
    assert.equal(spaRes.status, 200);
    assert.match(await spaRes.text(), /HelmHarness v2/);

    const assetRes = await fetch(`${address}/assets/app.js`, { headers });
    assert.equal(assetRes.status, 200);
    assert.match(assetRes.headers.get('cache-control') ?? '', /immutable/);

    const badApi = await fetch(`${address}/api/does-not-exist`, { headers });
    assert.equal(badApi.status, 404);

    // 2. Create session and inspect workspace tree / file / search
    const created = await fetch(`${address}/api/sessions`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ cwd: workspace, title: 'Initial Title' }),
    });
    assert.equal(created.status, 200);
    const session = (await created.json()) as { sessionId: string; title: string };
    assert.equal(session.title, 'Initial Title');

    const treeRes = await fetch(`${address}/api/sessions/${session.sessionId}/workspace/tree`, { headers });
    assert.equal(treeRes.status, 200);
    const tree = (await treeRes.json()) as { entries: { name: string; kind: string }[] };
    const names = tree.entries.map(e => e.name);
    assert.ok(names.includes('src'));
    assert.ok(names.includes('README.md'));
    assert.ok(!names.includes('.env'), '.env must be hidden/protected');
    assert.ok(!names.includes('node_modules'), 'node_modules skipped by default');
    assert.ok(!names.includes('escape-link.txt'), 'escaping symlink must be excluded');

    const fileRes = await fetch(`${address}/api/sessions/${session.sessionId}/workspace/file?path=src/index.ts`, { headers });
    assert.equal(fileRes.status, 200);
    const preview = (await fileRes.json()) as { kind: string; language: string; content: string };
    assert.equal(preview.kind, 'text');
    assert.equal(preview.language, 'typescript');
    assert.match(preview.content, /answer = 42/);

    const binRes = await fetch(`${address}/api/sessions/${session.sessionId}/workspace/file?path=src/binary.bin`, { headers });
    assert.equal(binRes.status, 200);
    assert.equal(((await binRes.json()) as { kind: string }).kind, 'binary_unsupported');

    // Protected & traversal rejections
    const envRes = await fetch(`${address}/api/sessions/${session.sessionId}/workspace/file?path=.env`, { headers });
    assert.equal(envRes.status, 403);
    const escRes = await fetch(`${address}/api/sessions/${session.sessionId}/workspace/file?path=../outside.txt`, { headers });
    assert.equal(escRes.status, 403);
    const symRes = await fetch(`${address}/api/sessions/${session.sessionId}/workspace/file?path=escape-link.txt`, { headers });
    assert.equal(symRes.status, 403);

    const searchRes = await fetch(`${address}/api/sessions/${session.sessionId}/workspace/search?q=index`, { headers });
    assert.equal(searchRes.status, 200);
    const search = (await searchRes.json()) as { matches: { relPath: string }[] };
    assert.ok(search.matches.some(m => m.relPath === 'src/index.ts'));
    assert.ok(!search.matches.some(m => m.relPath.includes('.env')));

    // 3. Instructions & Skills read-only endpoint
    const instRes = await fetch(`${address}/api/sessions/${session.sessionId}/instructions`, { headers });
    assert.equal(instRes.status, 200);
    const inst = (await instRes.json()) as {
      agents: { path: string }[];
      skills: { name: string; source: string }[];
    };
    assert.equal(inst.agents.length, 1);
    assert.match(inst.agents[0]!.path, /AGENTS\.md$/);
    assert.ok(inst.skills.some(s => s.name === 'demo-skill' && s.source === 'project'));

    const globalInstRes = await fetch(`${address}/api/instructions`, { headers });
    assert.equal(globalInstRes.status, 200);

    // 4. Rename session
    const renameRes = await fetch(`${address}/api/sessions/${session.sessionId}`, {
      method: 'PATCH',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Renamed Title' }),
    });
    assert.equal(renameRes.status, 200);
    assert.equal(((await renameRes.json()) as { title: string }).title, 'Renamed Title');

    // 5. Fork session then delete parent (verifies FK lineage cleanup)
    const forkRes = await fetch(`${address}/api/sessions/${session.sessionId}/fork`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Forked Child', worktree: false }),
    });
    assert.equal(forkRes.status, 200);
    const child = (await forkRes.json()) as { sessionId: string };

    // Start active run on child -> DELETE must return 409 SESSION_BUSY
    const subRes = await fetch(`${address}/api/sessions/${child.sessionId}/messages`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ requestId: 'req-busy-1', text: 'hold on' }),
    });
    assert.equal(subRes.status, 200);
    await blocking.started;

    const busyDel = await fetch(`${address}/api/sessions/${child.sessionId}`, { method: 'DELETE', headers });
    assert.equal(busyDel.status, 409);

    // Cancel active run -> delete both parent and child cleanly
    await fetch(`${address}/api/sessions/${child.sessionId}/cancel`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    blocking.release();
    // Wait briefly for terminal state
    for (let i = 0; i < 40; i += 1) {
      const view = (await (await fetch(`${address}/api/sessions/${child.sessionId}`, { headers })).json()) as { activity: { kind: string } };
      if (view.activity.kind === 'idle') break;
      await new Promise(r => setTimeout(r, 25));
    }

    const delParent = await fetch(`${address}/api/sessions/${session.sessionId}`, { method: 'DELETE', headers });
    assert.equal(delParent.status, 200);
    const delChild = await fetch(`${address}/api/sessions/${child.sessionId}`, { method: 'DELETE', headers });
    assert.equal(delChild.status, 200);

    const afterGet = await fetch(`${address}/api/sessions/${session.sessionId}`, { headers });
    assert.equal(afterGet.status, 404);
  } finally {
    blocking.release();
    await service.close();
    await app.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
