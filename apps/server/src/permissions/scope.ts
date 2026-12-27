import { normalize, sep } from 'node:path';
import {
  getApprovalRuleScope, isSimplePermissionCommand, permissionTarget,
  type PermissionRule,
} from '@helmharness/contracts';
import type { JsonValue } from '@helmharness/runtime';

const readOnlyCommands = new Set([
  'pwd', 'whoami', 'uname', 'date', 'df', 'git status', 'git status --short', 'git status -sb',
  'git diff', 'git diff --stat', 'git diff --name-only', 'git diff --cached', 'git log', 'git log --oneline',
  'git branch', 'git branch --show-current', 'git tag', 'git remote -v', 'git show', 'git rev-parse HEAD',
  'node -v', 'node --version', 'pnpm -v', 'pnpm --version', 'npm -v', 'npm --version', 'python3 --version',
  'python --version', 'tsc --version', 'cargo --version', 'go version', 'rustc --version',
]);
const fileReaders = new Set(['ls', 'cat', 'head', 'tail', 'wc', 'stat', 'du', 'grep', 'rg']);

/** A conservative convenience classifier. OS policy and path checks still
 * apply. Do not grant all options of a program just because its name matches. */
export function isSafeReadOnlyShellCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!isSimplePermissionCommand(trimmed)) return false;
  const text = trimmed.replace(/[ \t]+/gu, ' ');
  if (readOnlyCommands.has(text) || /^git log (?:-n [1-9]\d*|-[1-9]\d*)(?: --oneline)?$/u.test(text)) return true;
  const [name, ...args] = text.split(' ');
  if (!name || !fileReaders.has(name)) return false;
  return args.every(arg => /^[a-zA-Z0-9_./][a-zA-Z0-9_./-]*$/u.test(arg)
    || (name === 'ls' && /^-[alhA1]+$/u.test(arg))
    || ((name === 'head' || name === 'tail') && arg === '-n')
    || ((name === 'grep' || name === 'rg') && /^-[inFlw]+$/u.test(arg)));
}

export function suggestRulePattern(toolName: string, input: JsonValue): string | undefined {
  const scope = getApprovalRuleScope(toolName, input);
  return 'pattern' in scope ? scope.pattern : undefined;
}

/** Match only the documented wildcards, without compiling user-defined
 * patterns into backtracking regular expressions. Space is bounded by the
 * pattern length regardless of the size of a submitted tool argument. */
function globMatch(pattern: string, value: string): boolean {
  if (!/[*?]/u.test(pattern)) return pattern === value;
  const tokens = pattern.match(/\*\*|[^]/gu)!;
  const matches = [true];
  for (const token of tokens) matches.push(matches.at(-1)! && (token === '*' || token === '**'));
  for (const char of value) {
    let diagonal = matches[0]!;
    matches[0] = false;
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      const prior = matches[i + 1]!;
      if (token === '*' || token === '**') {
        matches[i + 1] = matches[i]! || (prior && (char !== '/' || token === '**'));
      } else {
        matches[i + 1] = diagonal && (token === '?' ? char !== '/' : char === token);
      }
      diagonal = prior;
    }
  }
  return matches[tokens.length]!;
}

function pathKey(value: string): string {
  const key = normalize(value);
  return sep === '\\' ? key.replaceAll('\\', '/').toLowerCase() : key;
}

export function matchesRule(rule: PermissionRule, toolName: string, input: JsonValue): boolean {
  const denying = rule.effect === 'deny';
  const compare = (pattern: string, value: string) => denying
    ? globMatch(pattern.toLowerCase(), value.toLowerCase()) : globMatch(pattern, value);
  if (!compare(rule.tool, toolName)) return false;
  const pattern = rule.pattern;
  if (!pattern) return true;
  const target = permissionTarget(toolName, input);
  if (!target) return false;
  // Keep legacy deny prefixes effective, even for inputs whose normalized
  // spelling would otherwise differ from the original configured value.
  if (denying && (target.startsWith(pattern) || compare(pattern, target))) return true;
  if (toolName === 'shell' || toolName === 'task_start') {
    if (!denying && !isSimplePermissionCommand(target)) return false;
    const command = target.replace(/[ \t]+/gu, ' ');
    return command.startsWith(pattern + ' ') || compare(pattern, command);
  }
  if (input && typeof input === 'object' && !Array.isArray(input)
    && ['path', 'filePath', 'outputPath', 'texPath'].some(key => typeof input[key] === 'string')) {
    const normalized = pathKey(target);
    const configured = pathKey(pattern);
    return (denying && normalized.startsWith(configured)) || compare(configured, normalized);
  }
  return compare(pattern, target);
}
