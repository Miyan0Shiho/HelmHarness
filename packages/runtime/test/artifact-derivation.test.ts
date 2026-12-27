import { describe, expect, it } from 'vitest';
import { compareArtifactVersions, createArtifactDerivation } from '../src/context/artifact-review.js';
import { compareDraft } from '../src/context/derived-diff.js';
import { toolCall } from './support/scripted-provider.js';

const config = (text: string) => ({
  task: 'Prepare current.csv using the purchase list.',
  sources: [{ label:'purchases.txt', text:'parts: unit = 3; count = 4\n' }],
  artifact: { label:'current.csv', text },
  authorize: () => true, maxBytes:16_384,
});
const answer = (content: string) => ({ content, finishReason:'stop' as const, toolCalls:[] });

describe('cross-run observations for the same source versions', () => {
  const a = () => config('kind,start,end,state\nitem,01:47,02:47,active\n');
  const b = () => config('kind,start,end,state\nitem,02:47,03:47,pending\n');

  it('locates an uncorrected disagreement without choosing a winner or returning cell values', () => {
    const result = compareArtifactVersions(a(), b(), 'csv');
    expect(result).toEqual({ status:'different', differences:3, locations:[
      {record:2,column:2}, {record:2,column:3}, {record:2,column:4},
    ] });
    expect(compareArtifactVersions(b(), a(), 'csv')).toEqual(result);
    expect(compareArtifactVersions(a(), a(), 'csv')).toEqual({status:'same',differences:0,locations:[]});
    expect(compareArtifactVersions(a(),config('a,b\nc'), 'csv').status).toBe('invalid');
    expect(compareArtifactVersions(config('a,b\nc'),a(), 'csv').status).toBe('invalid_target');
  });

  it('won’t mix revisions even when numbered messages would match after normalization', () => {
    const left = a(), right = a();
    right.sources[0]!.text = left.sources[0]!.text.replace('\n','\r\n');
    expect(createArtifactDerivation(left,'csv').request()).toEqual(createArtifactDerivation(right,'csv').request());
    const incompatible = {status:'incompatible',differences:0,locations:[]};
    for (const alt of [
      right, {...left,task:left.task + '\n'}, {...left,task:left.task + ' updated'},
      {...left,artifact:{...left.artifact,label:'unrelated.csv'}},
      {...left,sources:[{ label:'copy', text:left.sources[0]!.text }]},
      {...left,sources:[...left.sources, { label:'more', text:'extra' }]},
    ]) expect(compareArtifactVersions(left,alt,'csv')).toEqual(incompatible);
    const docs = [...left.sources,{label:'second', text:'extra'}];
    expect(compareArtifactVersions({...left,sources:docs},{...left,sources:[...docs].reverse()},'csv')).toEqual(incompatible);
  });

  it('requires both permissions even for identical bytes and protects private JSON paths', () => {
    let granted = true;
    const left = {...config('{"private/label":1}'),authorize:() => granted};
    const right = config('{"private/label":2}');
    expect(compareArtifactVersions(left,right,'json')).toEqual({
      status:'different', differences:1, locations:[{pointer:'/private~1label'}],
    });
    granted = false;
    const denied = {status:'revoked', differences:0, locations:[]};
    expect(compareArtifactVersions(left,right,'json')).toEqual(denied);
    expect(compareArtifactVersions(right,left,'json')).toEqual(denied);
    expect(compareArtifactVersions(right,{...right,task:'changed',authorize:()=>{throw Error('offline')}},'json')).toEqual(denied);
    expect(compareArtifactVersions(right,{...right,authorize:v=>v.role!=='source'},'json')).toEqual(denied);
  });
});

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
