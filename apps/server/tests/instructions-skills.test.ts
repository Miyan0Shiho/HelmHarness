import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, test } from 'node:test';
import type { JsonObject, PreparedToolCall, ToolExecutionContext } from '@helmharness/runtime';
import { AgentsResolver } from '../src/instructions/agents.ts';
import { createInstructionSource, createInstructionsProvider } from '../src/instructions/instructions.ts';
import { createSkillToolRegistry } from '../src/instructions/skill-tool.ts';
import { SkillError, SkillLibrary } from '../src/instructions/skills.ts';
import { createLocalTools } from '../src/tools/local-tools.ts';

const roots: string[] = [];

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'helmharness-skills-'));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function write(path: string, content: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function writeSkill(
  root: string,
  name: string,
  description: string,
  body: string,
): string {
  const directory = join(root, name);
  write(join(directory, 'SKILL.md'), '---\nname: ' + name + '\ndescription: ' + description + '\n---\n\n' + body);
  return directory;
}

function context(id: string, signal: AbortSignal = new AbortController().signal): ToolExecutionContext {
  return { runId: 'run_1', sessionId: 'ses_1', toolCallId: id, signal };
}

async function prepareSkill(
  registry: ReturnType<typeof createSkillToolRegistry>,
  id: string,
  input: JsonObject,
): Promise<PreparedToolCall> {
  return registry.prepare({ id, name: 'skill', argumentsJson: JSON.stringify(input) }, input);
}

function skillError(code: string): (error: unknown) => boolean {
  return (error: unknown) => error instanceof SkillError && error.code === code;
}

test('skill discovery uses .agent(s)/skills defaults and injects metadata only', () => {
  const root = tempRoot();
  const workspace = join(root, 'workspace');
  writeSkill(join(workspace, '.agents', 'skills'), 'alpha', 'Alpha does a focused thing.', '# Alpha\nALPHA_SECRET_BODY');
  writeSkill(join(workspace, '.agent', 'skills'), 'beta', 'Beta does one thing', 'BETA_SECRET_BODY');
  const betaPath = join(workspace, '.agent', 'skills', 'beta', 'SKILL.md');
  write(betaPath, '---\nname: beta\ndescription: >\n  Beta does one thing\n  and another.\n---\n\nBETA_SECRET_BODY');

  const library = new SkillLibrary({ workspaceRoot: workspace });
  const discovery = library.discover();
  assert.deepEqual(discovery.catalog.map(entry => entry.name), ['alpha', 'beta']);
  assert.deepEqual(discovery.catalog.map(entry => entry.source), ['project', 'project']);
  assert.equal(discovery.catalog[1]?.description, 'Beta does one thing and another.');
  const serialized = JSON.stringify(discovery.catalog);
  assert.ok(!serialized.includes('ALPHA_SECRET_BODY'));
  assert.ok(!serialized.includes('BETA_SECRET_BODY'));
  const catalogText = library.renderCatalog();
  assert.ok(catalogText.includes('alpha (project)'));
  assert.ok(catalogText.includes('Beta does one thing and another.'));
  assert.ok(!catalogText.includes('SECRET_BODY'));
});

test('duplicate skill names resolve by source priority and can be opened explicitly', () => {
  const root = tempRoot();
  const workspace = join(root, 'workspace');
  mkdirSync(workspace, { recursive: true });
  writeSkill(join(root, 'user-skills'), 'shared', 'User version.', 'USER_BODY');
  writeSkill(join(root, 'project-skills'), 'shared', 'Project version.', 'PROJECT_BODY');
  const library = new SkillLibrary({
    workspaceRoot: workspace,
    directories: [
      { path: join(root, 'user-skills'), source: 'user', label: 'user-skills' },
      { path: join(root, 'project-skills'), source: 'project', label: 'project-skills' },
    ],
  });
  const discovery = library.discover();
  assert.equal(discovery.catalog.length, 1);
  assert.equal(discovery.catalog[0]?.source, 'project');
  assert.equal(discovery.conflicts.length, 1);
  assert.equal(discovery.conflicts[0]?.name, 'shared');
  assert.equal(discovery.conflicts[0]?.winner.source, 'project');
  assert.deepEqual(discovery.conflicts[0]?.shadowed.map(item => item.source), ['user']);
  assert.ok(discovery.diagnostics.some(item => item.code === 'duplicate-skill-name'));

  assert.ok(library.load('shared').body.includes('PROJECT_BODY'));
  assert.ok(library.load('shared', { source: 'user' }).body.includes('USER_BODY'));
  assert.throws(() => library.load('shared', { source: 'custom' }), skillError('SKILL_NOT_FOUND'));
});

test('symlinked skill directories keep the link name and load their body', () => {
  const root = tempRoot();
  const workspace = join(root, 'workspace');
  const skills = join(workspace, 'skills');
  mkdirSync(skills, { recursive: true });
  writeSkill(join(root, 'external'), 'alias', 'Alias skill.', 'ALIAS_BODY');
  symlinkSync(join(root, 'external', 'alias'), join(skills, 'alias'));

  const library = new SkillLibrary({ workspaceRoot: workspace, directories: [{ path: skills, source: 'project' }] });
  assert.deepEqual(library.discover().catalog.map(entry => entry.name), ['alias']);
  assert.ok(library.load('alias').body.includes('ALIAS_BODY'));
});

test('invalid skills are skipped with diagnostics and never enter the catalog', () => {
  const root = tempRoot();
  const workspace = join(root, 'workspace');
  const skills = join(workspace, 'skills');
  write(join(skills, 'no-frontmatter', 'SKILL.md'), '# plain markdown');
  write(join(skills, 'wrong-name', 'SKILL.md'), '---\nname: other\ndescription: Mismatch.\n---\nbody');
  write(join(skills, 'Bad_Name', 'SKILL.md'), '---\nname: Bad_Name\ndescription: Invalid name.\n---\nbody');
  write(join(skills, 'long-desc', 'SKILL.md'), '---\nname: long-desc\ndescription: ' + 'x'.repeat(1025) + '\n---\nbody');
  write(join(skills, 'huge', 'SKILL.md'), '---\nname: huge\ndescription: Huge body.\n---\n' + 'x'.repeat(3000));
  write(join(root, 'outside-skill.md'), '---\nname: escaped\ndescription: Outside.\n---\nOUTSIDE_BODY');
  mkdirSync(join(skills, 'escaped'), { recursive: true });
  symlinkSync(join(root, 'outside-skill.md'), join(skills, 'escaped', 'SKILL.md'));

  const library = new SkillLibrary({
    workspaceRoot: workspace,
    directories: [{ path: skills, source: 'project' }],
    maxSkillFileBytes: 2048,
  });
  const discovery = library.discover();
  assert.deepEqual(discovery.catalog, []);
  const codes = new Set(discovery.diagnostics.map(item => item.code));
  assert.ok(codes.has('invalid-frontmatter'));
  assert.ok(codes.has('name-directory-mismatch'));
  assert.ok(codes.has('invalid-skill-name'));
  assert.ok(codes.has('description-too-long'));
  assert.ok(codes.has('skill-too-large'));
  assert.ok(codes.has('skill-unreadable'));
  assert.throws(() => library.load('huge'), skillError('SKILL_NOT_FOUND'));
  assert.throws(() => library.load('escaped'), skillError('SKILL_NOT_FOUND'));
});

test('activation loads the body, lists resources and guards resource reads', () => {
  const root = tempRoot();
  const workspace = join(root, 'workspace');
  const skills = join(workspace, 'skills');
  const gamma = join(skills, 'gamma');
  write(join(gamma, 'SKILL.md'), '---\nname: gamma\ndescription: Gamma skill.\n---\n\n' + 'G'.repeat(200));
  write(join(gamma, 'references', 'guide.md'), 'guide content');
  write(join(gamma, 'scripts', 'run.sh'), '#!/bin/sh\necho hi\n');
  write(join(gamma, 'assets', 'nested', 'pic.txt'), 'pic');
  write(join(gamma, 'big.txt'), 'y'.repeat(200));
  write(join(gamma, 'binary.bin'), Buffer.from([0x00, 0x01, 0x02]));
  write(join(root, 'secret.txt'), 'outside');
  symlinkSync(join(root, 'secret.txt'), join(gamma, 'escape.txt'));

  const library = new SkillLibrary({
    workspaceRoot: workspace,
    directories: [{ path: skills, source: 'project' }],
    maxBodyBytes: 100,
    maxResourceBytes: 100,
  });
  const discovery = library.discover();
  assert.ok(discovery.diagnostics.some(item => item.code === 'skill-body-truncated'));

  const loaded = library.load('gamma');
  assert.equal(loaded.truncated, true);
  assert.ok(loaded.body.includes('truncated at 100 bytes'));
  assert.ok(!loaded.body.includes('G'.repeat(200)));
  assert.deepEqual(loaded.resources, [
    'assets/nested/pic.txt', 'big.txt', 'binary.bin', 'references/guide.md', 'scripts/run.sh',
  ]);
  assert.equal(library.load('gamma').name, 'gamma');
  assert.equal(library.activated().length, 1);

  const guide = library.readResource('gamma', 'references/guide.md');
  assert.equal(guide.content, 'guide content');
  assert.equal(guide.path, 'references/guide.md');
  assert.equal(guide.source, 'project');
  assert.throws(() => library.readResource('gamma', '../secret.txt'), skillError('RESOURCE_INVALID'));
  assert.throws(() => library.readResource('gamma', join(root, 'secret.txt')), skillError('RESOURCE_INVALID'));
  assert.throws(() => library.readResource('gamma', 'escape.txt'), skillError('RESOURCE_INVALID'));
  assert.throws(() => library.readResource('gamma', 'big.txt'), skillError('RESOURCE_TOO_LARGE'));
  assert.throws(() => library.readResource('gamma', 'binary.bin'), skillError('RESOURCE_BINARY'));
  assert.throws(() => library.readResource('gamma', 'missing.md'), skillError('RESOURCE_NOT_FOUND'));
  assert.equal(library.deactivate('gamma'), true);
  assert.equal(library.activated().length, 0);
});

test('frontmatter supports multiline, quoted and mapping metadata without invalidating the skill', () => {
  const root = tempRoot();
  const workspace = join(root, 'workspace');
  const skills = join(workspace, 'skills');
  write(join(skills, 'one', 'SKILL.md'), '---\nname: one\ndescription: >-\n  First line\n  second line: with colon\nmetadata:\n  owner: team\n  nested:\n    - alpha\n    - beta\nallowed-tools:\n  - read\n  - write\n---\n\nONE_BODY');
  write(join(skills, 'two', 'SKILL.md'), '---\nname: \'two\'\ndescription: "Quoted: # not a comment"\nmetadata: { owner: team }\n---\n\nTWO_BODY');
  write(join(skills, 'three', 'SKILL.md'), '---\nname: three\ndescription: |\n  literal line\n  second line\nmetadata:\n  nested:\n    key: value\n---\n\nTHREE_BODY');

  const library = new SkillLibrary({ workspaceRoot: workspace, directories: [{ path: skills, source: 'project' }] });
  const catalog = library.discover().catalog;
  assert.deepEqual(catalog.map(entry => entry.name), ['one', 'three', 'two']);
  assert.equal(catalog[0]?.description, 'First line second line: with colon');
  assert.equal(catalog[1]?.description, 'literal line second line');
  assert.equal(catalog[2]?.description, 'Quoted: # not a comment');
  assert.ok(library.load('one').body.includes('ONE_BODY'));
  assert.ok(library.load('two').body.includes('TWO_BODY'));
  assert.ok(library.load('three').body.includes('THREE_BODY'));
});

test('frontmatter rejects invalid, oversized and alias-heavy input without echoing content', () => {
  const root = tempRoot();
  const workspace = join(root, 'workspace');
  const skills = join(workspace, 'skills');
  write(join(skills, 'bad-yaml', 'SKILL.md'), '---\nname: bad-yaml\ndescription: "SECRET_FRAGMENT_123 [unterminated\n---\n\nBODY');
  write(join(skills, 'big-frontmatter', 'SKILL.md'), '---\nname: big-frontmatter\ndescription: ' + 'x'.repeat(3000) + '\n---\n\nBODY');
  write(join(skills, 'numeric-name', 'SKILL.md'), '---\nname: 123\ndescription: Numeric name.\n---\n\nBODY');
  const aliases = Array.from({ length: 25 }, (_, index) => '  a' + String(index) + ': *d').join('\n');
  write(join(skills, 'alias-heavy', 'SKILL.md'), '---\nname: alias-heavy\ndescription: &d "SAFE_SECRET_VALUE"\nmetadata:\n' + aliases + '\n---\n\nBODY');

  const library = new SkillLibrary({
    workspaceRoot: workspace,
    directories: [{ path: skills, source: 'project' }],
    maxFrontmatterBytes: 2048,
  });
  const discovery = library.discover();
  assert.deepEqual(discovery.catalog, []);
  const codes = new Set(discovery.diagnostics.map(item => item.code));
  assert.ok(codes.has('invalid-frontmatter'));
  assert.ok(codes.has('frontmatter-too-large'));
  for (const item of discovery.diagnostics) {
    assert.ok(!item.message.includes('SECRET_FRAGMENT_123'));
    assert.ok(!item.message.includes('SAFE_SECRET_VALUE'));
  }
});

test('receipt activation avoids duplicating the body while still activating the skill', async () => {
  const root = tempRoot();
  const workspace = join(root, 'workspace');
  const skills = join(workspace, 'skills');
  write(join(skills, 'zeta', 'SKILL.md'), '---\nname: zeta\ndescription: Zeta skill.\n---\n\nZETA_BODY');
  write(join(skills, 'zeta', 'references', 'guide.md'), 'zeta guide');

  const agents = new AgentsResolver({ workspaceRoot: workspace });
  const library = new SkillLibrary({ workspaceRoot: workspace, directories: [{ path: skills, source: 'project' }] });
  const provider = createInstructionsProvider({ agents, skills: library });
  const registry = createSkillToolRegistry({ skills: library, activationResult: 'receipt' });

  assert.ok(registry.list().find(definition => definition.name === 'skill')?.description.includes('activation receipt'));

  const prepared = await prepareSkill(registry, 'receipt-load', { name: 'zeta' });
  const result = await registry.execute(prepared, context('receipt-load'));
  assert.equal(result.isError, false);
  assert.ok(result.content.includes('Loaded skill "zeta"'));
  assert.ok(result.content.includes('source: project'));
  assert.ok(result.content.includes('references/guide.md'));
  assert.ok(result.content.includes('not repeated here'));
  assert.ok(!result.content.includes('ZETA_BODY'));
  assert.equal(library.activated().length, 1);

  const injected = provider();
  assert.ok(injected.includes('ZETA_BODY'));
  assert.equal(injected.split('ZETA_BODY').length - 1, 1);

  const resourcePrepared = await prepareSkill(registry, 'receipt-resource', {
    name: 'zeta', resource: 'references/guide.md',
  });
  const resource = await registry.execute(resourcePrepared, context('receipt-resource'));
  assert.equal(resource.isError, false);
  assert.ok(resource.content.includes('zeta guide'));

  const bodyRegistry = createSkillToolRegistry({ skills: library });
  const bodyPrepared = await prepareSkill(bodyRegistry, 'body-load', { name: 'zeta' });
  const bodyResult = await bodyRegistry.execute(bodyPrepared, context('body-load'));
  assert.equal(bodyResult.isError, false);
  assert.ok(bodyResult.content.includes('ZETA_BODY'));
  assert.equal(library.activated().length, 1);
});

test('Runtime instruction source returns additional instructions and aborts cleanly', async () => {
  const root = tempRoot();
  const workspace = join(root, 'workspace');
  write(join(workspace, 'AGENTS.md'), 'SOURCE_ROOT_RULE');
  write(join(workspace, 'left', 'AGENTS.md'), 'SOURCE_LEFT_RULE');
  write(join(workspace, 'keep.txt'), 'keep');
  const skills = join(workspace, 'skills');
  write(join(skills, 'epsilon', 'SKILL.md'), '---\nname: epsilon\ndescription: Epsilon skill.\n---\n\nEPSILON_BODY');

  const agents = new AgentsResolver({ workspaceRoot: workspace, cwd: join(workspace, 'left') });
  const library = new SkillLibrary({ workspaceRoot: workspace, directories: [{ path: skills, source: 'project' }] });
  const source = createInstructionSource({ agents, skills: library });
  const signal = new AbortController().signal;

  const before = await source.load({ sessionId: 'ses_1', runId: 'run_1', signal });
  assert.ok(before.includes('SOURCE_ROOT_RULE'));
  assert.ok(before.includes('SOURCE_LEFT_RULE'));
  assert.ok(before.includes('epsilon (project)'));
  assert.ok(!before.includes('EPSILON_BODY'));

  library.load('epsilon');
  const after = await source.load({ sessionId: 'ses_1', runId: 'run_1', signal });
  assert.ok(after.includes('EPSILON_BODY'));
  assert.equal(after.split('EPSILON_BODY').length - 1, 1);

  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(
    source.load({ sessionId: 'ses_1', runId: 'run_1', signal: aborted.signal }),
    (error: unknown) => error instanceof Error && error.name === 'AbortError',
  );
});

test('skill tool composes with local tools, respects cancellation and feeds the provider', async () => {
  const root = tempRoot();
  const workspace = join(root, 'workspace');
  write(join(workspace, 'AGENTS.md'), 'ROOT_RULE');
  write(join(workspace, 'left', 'AGENTS.md'), 'LEFT_RULE');
  write(join(workspace, 'right', 'AGENTS.md'), 'RIGHT_RULE');
  write(join(workspace, 'keep.txt'), 'keep');
  const skills = join(workspace, 'skills');
  write(join(skills, 'delta', 'SKILL.md'), '---\nname: delta\ndescription: Delta skill.\n---\n\nDELTA_BODY');
  write(join(skills, 'delta', 'references', 'guide.md'), 'delta guide');

  const agents = new AgentsResolver({ workspaceRoot: workspace });
  const library = new SkillLibrary({ workspaceRoot: workspace, directories: [{ path: skills, source: 'project' }] });
  const base = createLocalTools({ workspace });
  const registry = createSkillToolRegistry({ skills: library, base });
  assert.deepEqual(registry.list().filter(definition => definition.name !== 'skill'), base.list());
  assert.equal(registry.list().filter(definition => definition.name === 'skill').length, 1);

  const cancelledPrepared = await prepareSkill(registry, 'cancelled', { name: 'delta' });
  const aborted = new AbortController();
  aborted.abort();
  const cancelled = await registry.execute(cancelledPrepared, context('cancelled', aborted.signal));
  assert.equal(cancelled.isError, true);
  assert.equal(library.activated().length, 0);

  const prepared = await prepareSkill(registry, 'load', { name: 'delta' });
  const loaded = await registry.execute(prepared, context('load'));
  assert.equal(loaded.isError, false);
  assert.ok(loaded.content.includes('source: project'));
  assert.ok(loaded.content.includes('references/guide.md'));
  assert.ok(loaded.content.includes('DELTA_BODY'));
  assert.equal(library.activated().length, 1);

  let cwd = join(workspace, 'left');
  const provider = createInstructionsProvider({
    agents,
    skills: library,
    basePrompt: 'BASE_PROMPT',
    getCwd: () => cwd,
  });
  const first = provider();
  assert.ok(first.startsWith('BASE_PROMPT'));
  assert.ok(first.includes('ROOT_RULE'));
  assert.ok(first.includes('LEFT_RULE'));
  assert.ok(first.includes('delta (project)'));
  assert.ok(first.includes('DELTA_BODY'));
  assert.equal(first.split('DELTA_BODY').length - 1, 1);
  assert.equal(provider(), first);
  assert.deepEqual(provider.lastInstructions?.files.map(file => file.scope), ['.', 'left']);

  cwd = join(workspace, 'right');
  const second = provider();
  assert.ok(second.includes('RIGHT_RULE'));
  assert.ok(!second.includes('LEFT_RULE'));
  assert.ok(second.includes('DELTA_BODY'));

  const resourcePrepared = await prepareSkill(registry, 'resource', { name: 'delta', resource: 'references/guide.md' });
  const resource = await registry.execute(resourcePrepared, context('resource'));
  assert.equal(resource.isError, false);
  assert.ok(resource.content.includes('delta guide'));

  const readPrepared = await registry.prepare(
    { id: 'read', name: 'read_file', argumentsJson: JSON.stringify({ path: 'keep.txt' }) },
    { path: 'keep.txt' },
  );
  const read = await registry.execute(readPrepared, context('read'));
  assert.equal(read.isError, false);
  assert.ok(read.content.includes('keep'));

  await assert.rejects(
    prepareSkill(registry, 'unknown', { name: 'missing-skill' }),
    /Unknown skill/,
  );
});
