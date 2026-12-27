import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { HistoryMessage } from '../../packages/runtime/dist/index.js';
import type { Exercise } from './cases.ts';
import { root } from './evidence.ts';

export const dataset = {
  name: 'bAbI QA v1.2 en/test', protocol: 'HH-babi-v1', split: '20 tasks × 5 questions',
  source: 'https://dl.fbaipublicfiles.com/parlai/babi/babi.tar.gz',
  license: 'CC BY 3.0, Facebook, Inc. (Weston et al., 2015)',
  sha256: '25389fe405755a1f364938785ee5aa3f76c5ae4c03d2bb101d9a801be22d2ee5',
} as const;

type Row = {
  task: number; index: number; line: number; question: string; answer: string;
  facts: [number, string][]; support: number[];
};
export type Babi = Row & { arm: 'files' | 'inline' };

function instructions(task: number): string {
  switch (task) {
    case 7: return 'For counts use none, one, two or three. Include every relevant pickup and drop.';
    case 8: return 'List object names separated by commas without spaces, or nothing. Include every relevant pickup and drop.';
    case 10: return 'Use yes, no or maybe.';
    case 19: return 'Use compass steps n, s, e or w in travel order, separated by commas without spaces.';
    default: return 'Use one word, keep the case of proper names, and use lowercase for yes or no.';
  }
}

export function exercise(row: Row, arm: Babi['arm']): Exercise {
  const lines = row.facts.map(([id, text]) => '[' + id + '] ' + text);
  const split = Math.ceil(lines.length / 2);
  const inline = arm === 'inline';
  const files: Record<string, string> = inline ? {} : {
    'early.txt': lines.slice(0, split).join('\n'), 'late.txt': lines.slice(split).join('\n'),
  };
  const source = inline ? 'Use the following facts.\n' + lines.join('\n')
    : 'Read all facts from both early.txt and late.txt using read_file before answering.';
  return {
    id: 'qa' + row.task + '-' + row.index + '-' + arm, files, babi: { ...row, arm },
    prompt: source + '\nFacts are in chronological order unless a time is given. Numbers in brackets are fact IDs. '
      + 'Some IDs are skipped. Answer this question: ' + row.question + '\n' + instructions(row.task)
      + '\nReturn only a JSON object with exactly two fields: "answer" (string) and "support" '
      + '(array of distinct integer fact IDs sufficient to justify your answer, with no unrelated IDs).',
    answer: JSON.stringify({ answer: row.answer, support: row.support }),
    replay: Object.keys(files).map(path => ({ name: 'read_file', input: { path } })),
  };
}

// Only read the pinned public test sample. Never allow an arbitrary file as a paid-model input.
export function babiBlock(block: number, bytes = readFileSync(join(root, 'output', 'benchmark', 'babi-v1.json'))) {
  if (!Number.isInteger(block) || block < 1 || block > 5) throw new Error('Invalid bAbI block');
  if (createHash('sha256').update(bytes).digest('hex') !== dataset.sha256) throw new Error('Unexpected bAbI fixtures');
  const rows: Row[] = JSON.parse(bytes.toString('utf8'));
  return rows.slice(20 * (block - 1), 20 * block).flatMap(row => {
    const pair = [exercise(row, 'files'), exercise(row, 'inline')];
    return (row.task + block) % 2 ? pair.reverse() : pair;
  });
}

export function scoreBabi(item: Babi, text: string) {
  let obj: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) obj = parsed;
  } catch { /* Invalid output is a scored outcome. */ }
  const ids: unknown[] = Array.isArray(obj.support) ? obj.support : [];
  const cited = ids.filter((n): n is number => Number.isSafeInteger(n) && Number(n) > 0);
  const distinct = new Set(cited);
  const formatOk = typeof obj.answer === 'string' && Object.keys(obj).length === 2 && ids.length > 0
    && ids.length === distinct.size;
  const missing = item.support.filter(id => !distinct.has(id));
  const extra = [...distinct].filter(id => !item.support.includes(id));
  const unknown = extra.filter(id => !item.facts.some(([n]) => n === id));
  return {
    answerExact: obj.answer === item.answer, formatOk, cited, missing, extra, unknown,
    supportExact: !missing.length && !extra.length && ids.length === distinct.size,
    overlap: item.support.length - missing.length,
  };
}

/** Grade only successful reads of the right file, matched by call ID, with actual returned lines. */
export function coverage(task: Exercise, history: readonly HistoryMessage[]) {
  const covered = new Set<number>();
  const results = new Map(history.flatMap(m => m.role === 'tool' && !m.isError ? [[m.toolCallId, m.content] as const] : []));
  for (const message of history) {
    if (message.role !== 'assistant') continue;
    for (const call of message.toolCalls) {
      if (call.name !== 'read_file') continue;
      let path;
      try { path = JSON.parse(call.argumentsJson)?.path; } catch { continue; }
      if (typeof path !== 'string') continue;
      const file = path.replace(/^\.[\\/]/, '');
      if (!Object.hasOwn(task.files, file)) continue;
      const lines = new Set(results.get(call.id)?.split('\n') ?? []);
      for (const fact of task.files[file]!.split('\n')) {
        if (lines.has(fact)) covered.add(Number(fact.match(/^\[(\d+)\]/)?.[1]));
      }
    }
  }
  return covered;
}
