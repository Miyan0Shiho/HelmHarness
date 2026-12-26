import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createArtifactReview, type ReviewVersion } from '../src/context/artifact-review.js';
import { toolCall } from './support/scripted-provider.js';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const example = () => ({
  task: 'Check assigned charges.',
  sources: [{ label: 'unit.tsv', text: 'name\tprice\r\nunit\t20\r\n' }],
  artifact: { label: 'bill.txt', text: 'Line 1\nunit 18\n' },
  maxBytes: 16_384, authorize: (_v: ReviewVersion) => true,
});
const good = { source: 'S1', at: 2, quote: 'unit\t20', line: 2, excerpt: 'unit 18', issue: 'Different value.' };
const end = (data: unknown) => ({
  content: JSON.stringify(data), toolCalls: [], finishReason: 'stop' as const,
  reasoning: 'unrelated hidden explanation',
});
const result = (finding: Record<string, unknown>) => end({ status:'issues', findings:[{ ...good, ...finding }] });

describe('independent artifact review', () => {
  it('projects only approved inputs, labels every line, freezes content and separates the two roles', () => {
    const src = example();
    const extra = { ...src.sources[0]!, injection: 'NEVER INCLUDE' };
    const review = createArtifactReview({ ...src, sources: [extra] });
    const first = review.request()!;
    expect(JSON.parse(first.user).sources[0]).toEqual({ id:'S1', label:'unit.tsv', lines:[[1,'name\tprice'],[2,'unit\t20']] });
    expect(first.instructions).not.toContain(src.artifact.text);
    expect(first.user).not.toContain('NEVER INCLUDE');
    expect(review.bytes).toBe(Buffer.byteLength(first.instructions) + Buffer.byteLength(first.user));
    src.sources[0]!.text = 'replacement';
    expect(review.request()).toEqual(first);
    expect(createArtifactReview(src).signature).not.toBe(review.signature);
    expect(review.inspect(result({}))).toMatchObject({ status:'cited', findings:[{ citationsMatch:true }] });
    expect(review.inspect(result({ source:'U', at:1, quote:'assigned' })).status).toBe('cited');
    expect(JSON.stringify(review.inspect(result({})))).not.toContain('unrelated');
  });

  it('rechecks the version of every original at use, including the user instruction and document labels', () => {
    const src = example();
    const versions: ReviewVersion[] = [];
    const review = createArtifactReview({ ...src, authorize(v) {
      versions.push(v);
      return versions.length <= 3;
    } });
    expect(review.request()).toBeTruthy();
    expect(versions.map(v => [v.label,v.role,v.sha256])).toEqual([
      ['U','task',hash(src.task)], ['unit.tsv','source',hash(src.sources[0]!.text)], ['bill.txt','artifact',hash(src.artifact.text)],
    ]);
    expect(review.inspect(result({}))).toEqual({ status:'revoked', findings:[] });
    expect(review.request()).toBeNull();
    expect(createArtifactReview({ ...src, authorize() { throw new Error('private'); } }).request()).toBeNull();
  });

  it('rejects oversized, ambiguous or malformed material without trimming evidence or quoting the label in the error', () => {
    const src = example();
    const review = createArtifactReview(src);
    for (const override of [{ sources:[] }, { sources:[src.artifact] }, { maxBytes:review.bytes - 1 },
      { task:'\0' }, { task:'\ud800' }, { task:'a\rb' }, { task:'   ' },
      { sources:[{ label:'\udc00', text:'x' }] }, { sources:[{ label:'safe\u202e', text:'x' }] },
      { sources:[{ label:' bill.txt', text:'x' }] }, { sources:[{ label:'secret\nx', text:'xx' }] },
      { task:'x\n'.repeat(4097) }, { sources:[src.sources[0]!,src.sources[0]!] }]) {
      expect(() => createArtifactReview({ ...src, ...override })).toThrow(/^Invalid or oversized review material\.$/);
    }
    expect(createArtifactReview({ ...src, maxBytes:review.bytes }).signature).toBe(review.signature);
  });

  it('checks both physical line numbers and literals, never claiming a matching reference proves the conclusion', () => {
    const review = createArtifactReview(example());
    for (const invalid of [{ at:1 }, { source:'S2' }, { line:1 }, { quote:'un' }, { excerpt:'Unit 18' },
      { quote:'price\nunit' }, { excerpt:'unit 20' }]) {
      expect(review.inspect(result(invalid))).toMatchObject({ status:'unsupported', findings:[{ citationsMatch:false }] });
    }
    expect(review.inspect(result({ issue:'An unsupported conclusion may still quote two real strings.' })).status).toBe('cited');
    expect(review.inspect(end({status:'none',findings:[]}))).toEqual({ status:'none_reported',findings:[] });
    expect(review.inspect(end({status:'insufficient',findings:[]})).status).toBe('insufficient');
  });

  it('never accepts interrupted, tool-producing, malformed or internally inconsistent results', () => {
    const review = createArtifactReview(example());
    expect(review.inspect({ ...result({}), finishReason:'length' }).status).toBe('incomplete');
    expect(review.inspect({ ...result({}), toolCalls:[toolCall('x','write_file',{})] }).status).toBe('incomplete');
    for (const bad of [end({status:'none', findings:[good]}),end({status:'issues',findings:[]}),
      end({status:'issues',findings:Array(13).fill(good)}), result({ at:-1 }), result({ prompt:'more' }),
      { ...end(null), content:'x'.repeat(65537) }, { ...end(null), content:'{}{}' }]) {
      expect(review.inspect(bad)).toEqual({ status:'invalid', findings:[] });
    }
  });
});
