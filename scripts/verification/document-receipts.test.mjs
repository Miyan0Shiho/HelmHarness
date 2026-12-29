import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { CheckpointManager, wrapToolsWithCheckpoints } from '../../apps/server/src/checkpoints/index.ts';
import { createFileTools, FileArtifactManager } from '../../apps/server/src/files/index.ts';
import { HistoryMessageSchema } from '../../apps/server/src/storage/schemas.ts';
import { createCompositeTools } from '../../apps/server/src/tools/composite.ts';
import { cleanupTestWorkspaces, context, createTestWorkspace } from '../../apps/server/tests/tool-harness.ts';
import { extractSources, sourceTag } from '../../apps/web/src/lib/sources.ts';
import { receiptFilePath } from '../../apps/web/src/lib/tool-receipts.ts';

test('repeated workbook receipts and restored bytes agree with the checkpoint after an external save', async t => {
  const { workspace, protectedDir: dataDir } = createTestWorkspace();
  const cwd = realpathSync(workspace);
  const sessionId = 'ses_1';
  const runId = context('first').runId;
  const name = 'Report.xlsx';
  const file = join(cwd, name);
  const files = new FileArtifactManager({ dataDir });
  let checkpoints = new CheckpointManager({ dataDir });
  t.after(() => { files.close(); checkpoints.close(); cleanupTestWorkspaces(); });
  const tools = wrapToolsWithCheckpoints(createCompositeTools([createFileTools({ manager: files, sessionId, cwd })]),
    checkpoints, { sessionId, cwd });
  const workbook = (outputPath, text) => ({ format: 'xlsx', outputPath, spec: { rows: [[text]] }, renderPreview: false });
  // The editor publishes independently of this session's checkpoint transaction.
  const save = text => files.generateDocument({ cwd, sessionId: 'editor', ...workbook(name, text) });
  const messages = [];
  const generate = async (id, outputPath) => {
    const input = workbook(outputPath, id);
    const call = { id, name: 'doc_generate', argumentsJson: JSON.stringify(input) };
    const result = await tools.execute(await tools.prepare(call, input), context(id));
    assert.equal(result.isError, false, result.content);
    const original = JSON.parse(result.content);
    assert.equal(original.artifact.workspaceRelPath, outputPath);
    assert.equal(original.result.path, outputPath);
    assert.deepEqual(result.structuredContent.artifact, original.artifact);
    assert.deepEqual(result.structuredContent.result, original.result);
    messages.push({ role: 'assistant', content: '', reasoning: '', finishReason: 'tool_calls', toolCalls: [call] });
    messages.push({ role: 'tool', toolCallId: id, ...result });
  };
  await save('original');
  const distinct = !existsSync(join(cwd, 'report.xlsx'));
  const aliases = process.platform === 'win32' && !distinct;
  await generate('first', aliases ? 'report.xlsx' : name);
  await save('external');
  const external = readFileSync(file);
  await generate('second', aliases ? 'REPORT.xlsx' : name);
  assert.notDeepEqual(readFileSync(file), external);
  if (distinct) await generate('independent', 'report.xlsx');
  const names = distinct ? [name, 'report.xlsx'] : [name];
  assert.equal(readdirSync(cwd).length, names.length);
  const inspect = history => {
    const stages = checkpoints.listCheckpoints(sessionId, cwd);
    assert.equal(stages.length, 1);
    assert.equal(stages[0].files.find(f => f.relPath === name)?.toolCallId, 'second');
    assert.deepEqual(stages[0].files.map(f => f.relPath).sort(), names);
    const sources = extractSources({ messages: history, messageRunIds: history.map(() => runId),
      checkpoints: stages, sessionFiles: [] });
    assert.deepEqual(sources.workspaceSources.map(s => s.relPath).sort(), names);
    assert.ok(sources.workspaceSources.every(s => sourceTag(s) === '有变更记录'));
    assert.equal(sources.unconfirmedTargets, 0);
    for (const message of history.filter(m => m.role === 'tool')) {
      assert.equal(receiptFilePath('doc_generate', message), message.toolCallId === 'independent' ? 'report.xlsx' : name);
    }
    return stages[0];
  };
  inspect(messages);
  checkpoints.close();
  checkpoints = new CheckpointManager({ dataDir });
  const stage = inspect(JSON.parse(JSON.stringify(messages)).map(message => HistoryMessageSchema.parse(message)));
  const restored = checkpoints.restore({ sessionId, cwd, checkpointId: stage.checkpointId, scope: 'stage',
    expectedFiles: stage.files });
  assert.deepEqual([...restored.restored].sort(), names);
  assert.deepEqual(readFileSync(file), external);
  assert.equal(readdirSync(cwd).length, 1);
});
