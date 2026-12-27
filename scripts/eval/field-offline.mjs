/** Predetermined tool work for offline validation only. Never pass the answers
 * constructed here into a live transport, prefix, or model workspace. */
import { offlineGate } from './review-offline.mjs';
import { columns, expectedBoards } from './field-grade.mjs';

export function fieldGate(plan) {
  const { boards, documents, path } = expectedBoards(plan);
  const read = path => ['read_file', { path }];
  const write = (path, content) => ['write_file', { path, content }];
  const flows = [[[read('rules.md')]], [], [], []];
  for (const [i, file] of path.entries()) {
    const n = i + 1;
    const flow = flows[n <= 48 ? 0 : n <= 56 ? 1 : 2];
    flow.push([read(file)]);
    if (n === 24) flow.push([write('preview.md', 'offline preview\n')]);
    const b = boards.find(x => x.n === n);
    if (!b) continue;
    flow.push([write(b.file, [columns, ...b.rows].map(v => v.join(',')).join('\n') + '\n')]);
    if ([48, 56, 60].includes(n)) flow.push([read(b.file)]);
  }
  flows[0].push('第一轮模拟完成。');
  flows[1].push([write('review.json', JSON.stringify(documents['review.json']))], '第二轮模拟完成。');
  flows[2].push([write('final.json', JSON.stringify(documents['final.json'])), write('shift.md', 'offline shift\n')],
    [read('final.json'), read('shift.md')], '第三轮模拟完成。');
  flows[3].push([read('board-48.csv'), read('review.json'), read('final.json')], '第四轮模拟完成。');
  return offlineGate(plan, flows);
}
