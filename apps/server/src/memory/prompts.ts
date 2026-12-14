import { readFileSync } from 'node:fs';

const cache = new Map<string, string>();

/** Prompt templates are adapted from OpenAI Codex (Apache-2.0); see NOTICE.md in this directory. */
export function loadPrompt(name: 'stage-one-system' | 'stage-one-input' | 'consolidation' | 'read-path'): string {
  let text = cache.get(name);
  if (text === undefined) {
    text = readFileSync(new URL('./prompts/' + name + '.md', import.meta.url), 'utf8');
    cache.set(name, text);
  }
  return text;
}

export function renderTemplate(template: string, values: Readonly<Record<string, string>>): string {
  // A single pass over the template: substituted values are never re-scanned, so
  // `{{ ... }}` inside a conversation cannot inject another placeholder.
  return template.replace(/\{\{ ([a-z_]+) \}\}/g, (match, key: string) => values[key] ?? match);
}
