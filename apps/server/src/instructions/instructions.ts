import type { AgentsResolver, EffectiveInstructions } from './agents.ts';
import type { ActivatedSkill, SkillLibrary } from './skills.ts';
import type { InstructionSource } from '@helmharness/runtime';
export type { InstructionSource } from '@helmharness/runtime';

export interface InstructionsContext {
  readonly report?: InstructionSourceContext['report'];
  /** Overrides the resolver cwd for this composition; the next call resolves again. */
  readonly cwd?: string;
}

export interface InstructionsProviderOptions {
  readonly agents: AgentsResolver;
  readonly skills: SkillLibrary;
  /** Base system prompt; omitted when the provider supplies the whole text. */
  readonly basePrompt?: string;
  /** Defaults to the resolver's configured cwd; evaluated on every call. */
  readonly getCwd?: () => string;
  /** Inject the metadata-only skills catalog. Defaults to true. */
  readonly includeSkillCatalog?: boolean;
  /** Re-inject activated skill bodies. Defaults to true. */
  readonly includeActivatedSkills?: boolean;
}

export interface InstructionsProvider {
  (context?: InstructionsContext): string;
  /** The effective AGENTS.md files used by the most recent call. */
  readonly lastInstructions?: EffectiveInstructions;
}

export type InstructionSourceContext = Parameters<InstructionSource['load']>[0];

function abortError(): Error {
  const error = new Error('Instruction loading was cancelled.');
  error.name = 'AbortError';
  return error;
}

function activatedSection(skills: readonly ActivatedSkill[]): string {
  if (skills.length === 0) return '';
  const lines = ['## Activated skills'];
  for (const skill of skills) {
    lines.push('');
    lines.push('### ' + skill.name + ' (source: ' + skill.source + ')');
    lines.push('Directory: ' + skill.directory);
    if (skill.resources.length === 0) {
      lines.push('Resources: none listed.');
    } else {
      lines.push('Resource paths are relative to the skill directory:');
      for (const resource of skill.resources) lines.push('- ' + resource);
      if (skill.resourcesTruncated) lines.push('(resource listing truncated)');
    }
    if (skill.truncated) lines.push('(skill body was truncated at the configured limit)');
    lines.push('');
    lines.push(skill.body);
  }
  return lines.join('\n');
}

function joinSections(sections: readonly string[]): string {
  return sections.map(section => section.trim()).filter(section => section !== '').join('\n\n');
}

/**
 * Builds the model-visible instruction string for one step. The AGENTS chain
 * is resolved from the current cwd on every call, the skills catalog carries
 * metadata only, and activated bodies are re-injected here instead of being
 * appended to durable history.
 */
export function createInstructionsProvider(options: InstructionsProviderOptions): InstructionsProvider {
  const includeCatalog = options.includeSkillCatalog ?? true;
  const includeActivated = options.includeActivatedSkills ?? true;
  const getCwd = options.getCwd ?? (() => options.agents.cwd);
  const provider = (context?: InstructionsContext): string => {
    const effective = options.agents.resolve(context?.cwd ?? getCwd());
    const sections: string[] = [];
    if (options.basePrompt !== undefined && options.basePrompt.trim() !== '') sections.push(options.basePrompt);
    if (effective.text !== '') sections.push(effective.text);
    context?.report?.({
      kind: 'rules', text: effective.text.trim(),
      items: effective.files.map(f => ({ id: f.path, content: f.content })),
    });
    if (includeCatalog) {
      const catalog = options.skills.renderCatalog();
      const text = catalog ? '## Available skills\n' + catalog : '';
      if (text) sections.push(text);
      context?.report?.({ kind: 'catalog', text: text.trim() });
    }
    if (includeActivated) {
      const skills = options.skills.activated();
      const activated = activatedSection(skills);
      context?.report?.({
        kind: 'skills', text: activated.trim(),
        items: skills.map(s => ({ id: s.directory, content: s.body, truncated: s.truncated })),
      });
      if (activated !== '') sections.push(activated);
    }
    const text = joinSections(sections);
    Object.defineProperty(provider, 'lastInstructions', { value: effective, configurable: true });
    return text;
  };
  return provider as InstructionsProvider;
}

/**
 * Adapts the provider to the Runtime InstructionSource contract. The provider
 * is read once per Runtime step and re-resolves AGENTS/skills each time.
 *
 * Use one source per Runtime session: activation state lives in the supplied
 * SkillLibrary, so sharing a source across sessions would share activations.
 * Do not pass `basePrompt` for a Runtime source; the Runtime already owns the
 * fixed system prompt and merges this additional text with it.
 */
export function createInstructionSource(options: InstructionsProviderOptions): InstructionSource {
  const provider = createInstructionsProvider(options);
  return {
    async load(context: InstructionSourceContext): Promise<string> {
      if (context.signal.aborted) throw abortError();
      const text = provider({ report: context.report });
      if (context.signal.aborted) throw abortError();
      return text;
    },
  };
}
