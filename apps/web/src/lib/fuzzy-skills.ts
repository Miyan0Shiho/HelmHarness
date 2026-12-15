export interface SkillCandidate {
  readonly name: string;
  readonly description: string;
  readonly source: 'user' | 'project' | 'custom';
  readonly activated: boolean;
}

export type SkillSourceFilter = 'all' | 'project' | 'user' | 'activated';

export interface RankedSkill {
  readonly skill: SkillCandidate;
  readonly score: number;
  /** Character indices in `skill.name` that matched the query (for subtle blue highlight) */
  readonly matchedIndices: readonly number[];
}

export type SlashTriggerState =
  | { readonly mode: 'skill_only'; readonly query: string; readonly start: number; readonly end: number }
  | { readonly mode: 'all'; readonly query: string; readonly start: number; readonly end: number };

/**
 * Parses a `/` or `/skill:` slash trigger right before the textarea caret.
 * Supports Unicode queries (e.g. `/skill:审查`, `/论文`) as well as ASCII/hyphen/colon.
 */
export function parseSlashTrigger(value: string, caret: number): SlashTriggerState | null {
  const before = value.slice(0, caret);
  // Allow `/` after start, whitespace, CJK characters, or opening Chinese/ASCII brackets (no forced space in Chinese prose!)
  const match = /(?:^|[\s\u4e00-\u9fff\u3000-\u303f\uff00-\uffef([{「『“‘])(\/[^\s/]*)$/.exec(before);
  if (!match) return null;
  const token = match[1]!;
  const end = caret;
  const start = caret - token.length;
  const body = token.slice(1);

  if (/^skill:/i.test(body)) {
    return {
      mode: 'skill_only',
      query: body.slice(6),
      start,
      end,
    };
  }
  return {
    mode: 'all',
    query: body,
    start,
    end,
  };
}

function matchAcronym(nameLower: string, needle: string): number[] | null {
  if (needle.length < 2) return null;
  // Split into word-start indices: start of string, or right after `-`, `_`, `.`
  const starts: number[] = [0];
  for (let i = 1; i < nameLower.length; i += 1) {
    const prev = nameLower[i - 1];
    if (prev === '-' || prev === '_' || prev === '.') starts.push(i);
  }
  if (starts.length < needle.length) return null;

  const indices: number[] = [];
  let sIdx = 0;
  for (let nIdx = 0; nIdx < needle.length; nIdx += 1) {
    const ch = needle[nIdx]!;
    let found = -1;
    while (sIdx < starts.length) {
      const pos = starts[sIdx]!;
      sIdx += 1;
      if (nameLower[pos] === ch) {
        found = pos;
        break;
      }
    }
    if (found < 0) return null;
    indices.push(found);
  }
  return indices;
}

function matchSubsequence(nameLower: string, needle: string): number[] | null {
  if (!needle) return null;
  const indices: number[] = [];
  let pos = 0;
  for (let i = 0; i < needle.length; i += 1) {
    const idx = nameLower.indexOf(needle[i]!, pos);
    if (idx < 0) return null;
    indices.push(idx);
    pos = idx + 1;
  }
  return indices;
}

function scoreSingleTerm(skill: SkillCandidate, term: string): { score: number; indices: number[] } | null {
  const nameLower = skill.name.toLowerCase();
  const descLower = skill.description.toLowerCase();

  if (nameLower === term) {
    return { score: 1000, indices: Array.from({ length: nameLower.length }, (_, i) => i) };
  }
  if (nameLower.startsWith(term)) {
    return { score: 820, indices: Array.from({ length: term.length }, (_, i) => i) };
  }
  const acronym = matchAcronym(nameLower, term);
  if (acronym) {
    return { score: 700, indices: acronym };
  }
  const subIdx = nameLower.indexOf(term);
  if (subIdx >= 0) {
    const boundaryBonus = subIdx === 0 || nameLower[subIdx - 1] === '-' || nameLower[subIdx - 1] === '_' ? 60 : 0;
    return {
      score: 580 + boundaryBonus,
      indices: Array.from({ length: term.length }, (_, i) => subIdx + i),
    };
  }
  const seq = matchSubsequence(nameLower, term);
  if (seq) {
    const span = seq[seq.length - 1]! - seq[0]! + 1;
    const compactness = Math.max(0, 60 - (span - term.length) * 6);
    return { score: 420 + compactness, indices: seq };
  }
  if (descLower.includes(term)) {
    return { score: 300, indices: [] };
  }
  return null;
}

export function rankSkills(
  skills: readonly SkillCandidate[],
  query: string,
  filter: SkillSourceFilter = 'all',
): { readonly totalInScope: number; readonly matches: readonly RankedSkill[] } {
  const scoped = skills.filter(s => {
    if (filter === 'all') return true;
    if (filter === 'activated') return s.activated;
    if (filter === 'project') return s.source === 'project';
    if (filter === 'user') return s.source === 'user' || s.source === 'custom';
    return true;
  });

  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const ranked: RankedSkill[] = [];

  for (const skill of scoped) {
    const boost =
      (skill.activated ? 45 : 0) +
      (skill.source === 'project' ? 20 : 0) -
      skill.name.length * 0.15;

    if (terms.length === 0) {
      ranked.push({ skill, score: 100 + boost, matchedIndices: [] });
      continue;
    }

    let total = 0;
    const indexSet = new Set<number>();
    let matchedAll = true;
    for (const term of terms) {
      const res = scoreSingleTerm(skill, term);
      if (!res) {
        matchedAll = false;
        break;
      }
      total += res.score;
      for (const i of res.indices) indexSet.add(i);
    }
    if (!matchedAll) continue;

    ranked.push({
      skill,
      score: total / terms.length + boost,
      matchedIndices: [...indexSet].sort((a, b) => a - b),
    });
  }

  ranked.sort((a, b) => b.score - a.score || a.skill.name.localeCompare(b.skill.name));
  return { totalInScope: scoped.length, matches: ranked };
}
