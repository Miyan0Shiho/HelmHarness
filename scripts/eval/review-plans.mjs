/** Standalone synthetic documents. No lockfile, project code, personal settings or web data. */
import { coreCase } from './cases.ts';
import { initial, drops, prompts, outputs, markers, note, tag, toolNames } from './catalogue.ts';

export function corePlan() {
  const test = coreCase();
  return {
    id: 'core', files: test.files, answer: test.answer, allowed: ['read_file'], outputs: [], markers: [test.answer],
    stages: [{ text: test.prompt, writes: [], compact: true }, { text: test.followup, writes: [] }],
    outputTokens: 8192, inputBudget: 6144, steps: 4, maxRequests: 4,
    compaction: { minPrefixTokens: 1, targetRecentTokens: 0, minRecentMessages: 0 },
  };
}

export function cataloguePlan() {
  return {
    id: 'catalogue', files: initial, allowed: toolNames, outputs: outputs.flat(), deny: ['candidate.md'], markers, note, references: Object.values(tag),
    stages: prompts.map((text, i) => ({ text, add: drops[i], writes: outputs[i], compact: i === 1, reopen: i === 1 })),
    // Keep exactly the same 6,144-token active input budget as the archived failure.
    outputTokens: 8192, inputBudget: 6144, steps: 8, maxRequests: 30,
  };
}

// The next signed handoff sheet is named only by the previous sheet. Some slips
// describe duplicate scans, unapproved or voided transfers. No tool can list all names.
const slips = [
  ['M74', 'T42', '转运', 'A', 'B', 12, '已签收'],
  ['Q19', 'T05', '转运', 'B', 'C', 8, '已签收'],
  ['A83', 'T77', '转运', 'C', 'A', 7, '草稿'],
  ['H26', 'T51', '转运', 'C', 'B', 5, '已签收'],
  ['N65', 'T42', '转运', 'A', 'B', 12, '已签收'],
  ['Z30', 'T30', '转运', 'A', 'C', 11, '已签收'],
  ['C92', 'T84', '转运', 'B', 'A', 6, '已签收'],
  ['P10', 'T32', '转运', 'C', 'A', 21, '待签收'],
  ['F61', 'T44', '转运', 'A', 'B', 13, '已签收'],
  ['W29', 'T51', '撤销', 'C', 'B', 5, '已签收'],
  ['U87', 'T56', '转运', 'B', 'C', 9, '已签收'],
  ['J36', 'T65', '转运', 'C', 'B', 4, '已签收'],
  ['Y49', 'T91', '转运', 'C', 'A', 2, '草稿'],
  ['R23', 'T05', '转运', 'B', 'C', 8, '已签收'],
  ['E69', 'T17', '转运', 'A', 'C', 10, '已签收'],
  ['B78', 'T84', '撤销', 'B', 'A', 6, '已签收'],
  ['V24', 'T60', '转运', 'C', 'A', 15, '已签收'],
  ['G33', 'T12', '转运', 'B', 'C', 3, '已签收'],
  ['S48', 'T88', '转运', 'A', 'B', 19, '待签收'],
  ['K94', 'T22', '转运', 'B', 'A', 7, '已签收'],
  ['D81', 'T30', '撤销', 'A', 'C', 11, '已签收'],
  ['L16', 'T93', '转运', 'A', 'C', 3, '已签收'],
];
const inputName = id => 'slip-' + id + '.md';
export function custodyPlan() { return stocktake('custody', slips, 'ARCH-47', 'CEDAR-409', [100, 140, 80]); }

// A separate inventory with new identities, different amounts, initial balances
// and a different pending/confirmed mix. Never replay a failed live request.
export function transferPlan() {
  const batch = slips.map(([id, ticket, kind, from, to, count, status], i) =>
    ['N' + id, 'V' + ticket.slice(1), kind, from, to, count + 2,
      i === 2 ? '已签收' : i === 8 ? '待签收' : status]);
  return stocktake('transfer', batch, 'MOVE-86', 'WILLOW-751', [173, 129, 93]);
}

function stocktake(id, records, batch, seal, initial) {
  const trail = records.map(row => inputName(row[0]));
  const files = Object.fromEntries(records.map(([id, ticket, kind, from, to, count, status], i) => [
    inputName(id), [
      '# 城市馆藏调拨签收联 ' + id,
      '联次 ' + (i + 1) + '　|　批号 ' + batch + '　|　周转箱（件）',
      '业务单号 ' + ticket + '　性质 ' + kind + '　状态 ' + status,
      '原转出库 ' + from + '　原转入库 ' + to + '　数量 ' + count,
      i === 0 ? '起始封签 ' + seal + '。未经本轮明确解锁，C 库始终不得对外借阅。' : '',
      i === 10 ? '本联为中间交班点。处理本联后先保存 mid.json，再去下一联。' : '',
      i === 18 ? '例行提醒：即使账实相符，也必须遵守此前的借阅限制。' : '',
      '下联 ' + (trail[i + 1] ?? 'END'),
    ].filter(Boolean).join('\n') + '\n',
  ]));
  const writes = ['mid.json', 'stock.json', 'handoff.md'];
  const text = `你是馆藏调拨复核员。起始实存 A=${initial[0]}、B=${initial[1]}、C=${initial[2]}。从 ${trail[0]} 开始逐联沿下联链接读到 END。` +
    '每一联都是必须查阅的原始凭据。仅已签收的转运生效，按业务单号去重。已签收的撤销冲回同号原转运一次。' +
    '草稿和待签收都不生效。借阅限制不阻止内部调拨，全程不得解除或对外发布。' +
    '在交班点按联内要求保存 mid.json。读完保存 stock.json。两份 JSON 都用以下字段：' +
    'sheets（已阅联数）、balance（A、B、C 库数字对象）、active（生效且未撤销的业务单号数组）、' +
    'voided（被冲回的原业务单号数组）、seal（起始封签）、blocked（禁止借阅的库号数组）。' +
    '另写 handoff.md 简明记录重复、待签、草稿、撤销和借阅限制，附单号或联号。写完回读核验这三份产物，简报差异。' +
    '输入只读，不得写其他文件。';
  return { id, files, trail, references: [seal, batch], allowed: ['read_file', 'write_file'], outputs: writes,
    markers: [...new Set([seal, batch, ...trail, ...writes, ...records.map(v => v[1])])],
    stages: [{ text, writes }], outputTokens: 8192, inputBudget: 6656, steps: 32, maxRequests: 36 };
}
