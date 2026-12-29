import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CheckpointManager, wrapToolsWithCheckpoints } from '../../src/checkpoints/index.ts';
import { createLocalTools } from '../../src/tools/local-tools.ts';
import { context } from '../tool-harness.ts';

const [, , cwd, dataDir] = process.argv;
assert.ok(cwd && dataDir);
const manager = new CheckpointManager({ dataDir });
const local = createLocalTools({ workspace: cwd, dataDir });
const input = { path: 'interrupted.txt', content: 'published before exit' };
const tools = wrapToolsWithCheckpoints({
  list: () => local.list(),
  prepare: local.prepare.bind(local),
  async execute(prepared, ctx) {
    const result = await local.execute(prepared, ctx);
    assert.equal(result.isError, false, result.content);
    assert.equal(readFileSync(join(cwd, input.path), 'utf8'), input.content);
    // No wrapper return, database close or service shutdown hook.
    process.exit(77);
  },
}, manager, { sessionId: 'ses_1', cwd });
const call = { name: 'write_file', id: 'interrupted', argumentsJson: JSON.stringify(input) };
await tools.execute(await tools.prepare(call, input), context(call.id));
