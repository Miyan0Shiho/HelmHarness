import { describe, expect, it } from 'vitest';
import { createArtifactDerivation } from '../src/context/artifact-review.js';
import { compareDraft } from '../src/context/derived-diff.js';
import { toolCall } from './support/scripted-provider.js';

const config = (text: string) => ({
  task: 'Prepare current.csv using the purchase list.',
  sources: [{ label:'purchases.txt', text:'parts: unit = 3; count = 4\n' }],
  artifact: { label:'current.csv', text },
  authorize: () => true, maxBytes:16_384,
});
const answer = (content: string) => ({ content, finishReason:'stop' as const, toolCalls:[] });

describe('source-first artifact derivation', () => {
  it('seals different local targets but never reveals either body or its digest to the drafting model', () => {
    const spec = config('kind,total\nparts,12\n');
    const a = createArtifactDerivation(spec,'csv');
    const b = createArtifactDerivation(config('kind,total\nDO_NOT_SEND,13\n'),'csv');
    expect(a.signature).not.toBe(b.signature);
    expect(a.request()).toEqual(b.request());
    expect(a.bytes).toBe(b.bytes);
    const request = a.request()!;
    const frame = JSON.parse(request.user);
    expect(frame.target).toEqual({ label:'current.csv', format:'csv' });
    expect(Object.keys(frame)).toEqual(['task','sources','target']);
    expect(request.user).not.toContain('DO_NOT_SEND');
    expect(request.user).not.toContain('parts,12');
    expect(request.user).not.toContain(a.signature);
    const reply = answer(spec.artifact.text);
    spec.artifact.text = 'not frozen';
    expect(a.inspect(reply)).toEqual({ status:'same', differences:0, locations:[] });
    expect(b.inspect(reply)).toEqual({ status:'different', differences:2,
      locations:[{record:2,column:1},{record:2,column:2}] });
  });

  it('keeps revocation, incomplete turns, missing evidence and invalid drafts distinct', () => {
    let active = true;
    const spec = config('a,b\nx,y\n');
    const r = createArtifactDerivation({ ...spec, authorize:() => active },'csv');
    const reply = answer('a,b\nx,y\n');
    expect(r.inspect({ ...reply, finishReason:'length' }).status).toBe('incomplete');
    expect(r.inspect({ ...reply, toolCalls:[toolCall('1','read_file',{})] }).status).toBe('incomplete');
    expect(r.inspect(answer('NO_EVIDENCE\n')).status).toBe('insufficient');
    for (const s of ['','a,b\nx','"broken','x\ry','\udc00','a'.repeat(65537)]) {
      expect(r.inspect(answer(s)).status).toBe('invalid');
    }
    active = false;
    expect(r.request()).toBeNull();
    expect(r.inspect(reply).status).toBe('revoked');
    expect(() => createArtifactDerivation(spec, 'md' as 'csv')).toThrow();
  });

  it('preserves CSV field order, whitespace, escapes, line breaks, leading zeroes and empty final fields', () => {
    const a = 'A,B,C,D\r\n"left,\r\nright","he ""said""",03,\r\n';
    const b = '"A",B,C,D\n"left,\nright","he ""said""",03,';
    expect(compareDraft(a,b,'csv').status).toBe('same');
    expect(compareDraft(a,b.replace('03,','3, '),'csv')).toEqual({ status:'different', differences:2,
      locations:[{record:2,column:3},{record:2,column:4}] });
    for (const bad of ['"a"b,c','a,b\nc,d,e','a,"b', 'a,b"']) {
      expect(compareDraft(bad,b,'csv').status).toBe('invalid_target');
      expect(compareDraft(b,bad,'csv').status).toBe('invalid');
    }
    const x = 'a\n'.repeat(160), y = 'b\n'.repeat(160);
    expect(compareDraft(x,y,'csv').differences).toBe(160);
    expect(compareDraft(x,y,'csv').locations).toHaveLength(128);
  });

  it('ignores JSON object order only, rejects duplicate keys, preserves array indices, types and large numeric literals', () => {
    const a = '{"x":["A","B"],"map":{"x~/y":true},"id":9007199254740993}';
    const b = '{"map":{ "x~/y": true },"id":9007199254740993,"x":["\\u0041","B"]}';
    expect(compareDraft(a,b,'json').status).toBe('same');
    const c = b.replace('true','"true"').replace('0993','0992').replace('"B"','[]');
    expect(compareDraft(a,c,'json')).toEqual({ status:'different', differences:3,
      locations:[{pointer:'/x/1'}, {pointer:'/map/x~0~1y'}, {pointer:'/id'}] });
    for (const bad of ['{}{}','{"a":3,"\\u0061":4}','{"x":[{"y":false,"y":true}]}',
      '['.repeat(52) + ']'.repeat(52)]) expect(compareDraft(a,bad,'json').status).toBe('invalid');
    expect(compareDraft('{"__proto__":[{}]}','{"__proto__":[{}]}','json').status).toBe('same');
    expect(compareDraft('[0,1]', '[1,0]', 'json').differences).toBe(2);
  });
});
