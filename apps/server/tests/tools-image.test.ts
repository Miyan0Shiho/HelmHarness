import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ToolInputError } from '@helmharness/runtime';
import { createImageTools } from '../src/tools/image-tools.ts';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=', 'base64');

test('read_image emits canonical image bytes from content, persists metadata and omits base64 from fallback', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'helmharness-image-'));
  try {
    writeFileSync(join(workspace, 'picture.jpg'), PNG);
    const tools = createImageTools({ workspace });
    const call = await tools.prepare({ id: 'image', name: 'read_image', argumentsJson: '{"path":"picture.jpg"}' }, { path: 'picture.jpg' });
    const result = await tools.execute(call, { sessionId: 'one', runId: 'one', toolCallId: 'image', signal: new AbortController().signal });
    assert.equal(result.isError, false);
    assert.deepEqual(result.structuredContent, { path: 'picture.jpg', mimeType: 'image/png', bytes: PNG.length });
    const block = result.contentBlocks?.[0];
    assert.ok(block?.type === 'image');
    assert.equal(block.mimeType, 'image/png');
    assert.deepEqual(Buffer.from(block.data, 'base64'), PNG);
    assert.match(result.content, /image\/png/);
    assert.ok(!result.content.includes(PNG.toString('base64')));
  } finally { rmSync(workspace, { recursive: true, force: true }); }
});

test('read_image rejects protected aliases, changed targets, unsupported files, oversize files and pre-cancelled calls', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'helmharness-image-'));
  try {
    writeFileSync(join(workspace, '.env'), 'protected-content');
    writeFileSync(join(workspace, 'text.png'), 'ordinary text');
    writeFileSync(join(workspace, 'large.png'), PNG);
    truncateSync(join(workspace, 'large.png'), 4 * 1024 * 1024 + 1);
    symlinkSync(join(workspace, '.env'), join(workspace, 'alias.png'));
    const tools = createImageTools({ workspace });
    await assert.rejects(tools.prepare({ id: 'protected', name: 'read_image', argumentsJson: '{}' }, { path: 'alias.png' }), ToolInputError);
    await assert.rejects(tools.prepare({ id: 'escape', name: 'read_image', argumentsJson: '{}' }, { path: '../outside.png' }), ToolInputError);
    async function read(path: string, signal = new AbortController().signal) {
      const call = await tools.prepare({ id: path, name: 'read_image', argumentsJson: JSON.stringify({ path }) }, { path });
      return tools.execute(call, { sessionId: 'one', runId: 'one', toolCallId: path, signal });
    }
    assert.equal((await read('text.png')).isError, true);
    assert.match((await read('large.png')).content, /4 MiB/);
    const abort = new AbortController(); abort.abort();
    assert.match((await read('text.png', abort.signal)).content, /cancelled/);
    const call = await tools.prepare({ id: 'changed', name: 'read_image', argumentsJson: '{}' }, { path: 'text.png' });
    rmSync(join(workspace, 'text.png'));
    symlinkSync(join(workspace, '.env'), join(workspace, 'text.png'));
    const changed = await tools.execute(call, { sessionId: 'one', runId: 'one', toolCallId: 'changed', signal: new AbortController().signal });
    assert.equal(changed.isError, true);
    assert.ok(!JSON.stringify(changed).includes('protected-content'));
  } finally { rmSync(workspace, { recursive: true, force: true }); }
});
