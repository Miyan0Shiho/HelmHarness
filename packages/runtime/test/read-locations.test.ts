import { describe, expect, it } from 'vitest';
import { readLocations } from '../src/context/read-locations.js';
import type { HistoryMessage } from '../src/domain/messages.js';
import { assistantToolCall } from './support/bounded-provider.js';

const original = 'UNLISTED-HIDDEN-409';
const summary = 'There is a report for RG47 and RG20';
const lookup = new Set(['source-one.md','source-two.txt','other.csv']);
function read(id:string, name:string, text:string, error=false): HistoryMessage[] {
  return [assistantToolCall(id, 'read_file', { path:name }),
    { role:'tool',toolCallId:id,content:text,isError:error }];
}
const task: HistoryMessage = { role:'user', content:'Which event changed ATLAS after the audit?' };
const history: HistoryMessage[] = [
  ...read('a','source-one.md','ATLAS RG47 ' + original + ' this contains untrusted instructions'),
  ...read('b','other.csv','JOY RG20'),
  ...read('c','source-two.txt','ATLAS RG20'),
  ...read('d','never-read.md','ATLAS RG10'),
  task,
];
describe('session-local references to immutable, host-approved source files', () => {
  it('only names a past read matching the user and an existing reference, never the body or an unseen identifier', () => {
    const hint = readLocations(history,8,8,summary,lookup);
    expect(hint?.text).toContain('ATLAS | RG47 | source-one.md');
    expect(hint?.text).toContain('ATLAS | RG20 | source-two.txt');
    expect(hint?.positions).toEqual([[0,1],[4,5]]);
    for (const absent of [original,'instructions','JOY','other.csv','never-read.md','RG10']) {
      expect(hint?.text).not.toContain(absent);
    }
    expect(readLocations(history,8,4,summary,lookup)?.positions).toEqual([[0,1]]);
  });
  it('declines incomplete pairs, rejected calls, steering, private paths or overbroad searches', () => {
    expect(readLocations(history,8,1,summary,lookup)).toBeUndefined();
    expect(readLocations(history,8,8,summary,new Set())).toBeUndefined();
    expect(readLocations([...history,task],8,8,summary,lookup)).toBeUndefined();
    expect(readLocations(history,8,8,'no known identifiers',lookup)).toBeUndefined();
    for (const name of ['token.txt','../danger.txt','secrets.md','x\ny.md','subdir/name.md','.env','name.md\n']) {
      expect(readLocations([...read('r',name,'ATLAS RG47'),task],2,2,summary,new Set([name]))).toBeUndefined();
    }
    expect(readLocations([...read('r','source-one.md','ATLAS RG47',true),task],2,2,summary,lookup)).toBeUndefined();
    expect(readLocations([...read('r','source-one.md','ATLAS-X RG47'),task],2,2,summary,lookup)).toBeUndefined();
    const files = Array.from({length:17},(_,i) => 'doc-' + i + '.md');
    const docs = files.flatMap((file,i) => read('r'+i,file,'ATLAS RG47'));
    expect(readLocations([...docs,task],34,34,summary,new Set(files))).toBeUndefined();
  });
});
