# Instructions and Skills

This module resolves the instructions that apply to a working directory and
implements progressive Agent Skill loading. It is composed by the server; it
does not modify the Runtime, the service, or the local file tools.

## AGENTS.md resolution

`AgentsResolver` reads only exact `AGENTS.md` files on the ancestor chain
from `workspaceRoot` down to the current cwd. Files are ordered least specific
first; the nearest file has the largest `precedence` and is rendered last, with
an explicit statement that later files win conflicts.

- A project file's scope is its directory and all descendants.
- Files above `workspaceRoot` are never discovered. Only explicitly configured
  `userInstructionFiles` are added, labelled `global` and ordered first.
- Symlinks that resolve outside the workspace, oversize files, invalid UTF-8,
  binary files and empty files are skipped with diagnostics; unrelated file
  names are never treated as rules.
- `resolve(cwd)` re-runs discovery, so changing the cwd changes the effective
  set. There is no stale cache.

## Skills

Discovery follows the Agent Skills directory convention: each skill is a
directory containing `SKILL.md` with YAML frontmatter. Default roots are
`<workspace>/.agent/skills` (lower priority) and
`<workspace>/.agents/skills` (higher priority). User directories and other
roots must be configured explicitly through `directories`, each with a
`source` (`user`, `project` or `custom`) and an optional priority.

- Discovery and the instructions catalog inject only `name`, `description`
  and `source`. A full body enters durable history only when the model
  explicitly calls the skill tool; the instructions provider re-injects active
  bodies on later steps without appending another history message.
- `name` must be 1-64 lowercase letters, digits or single hyphens, and must
  match the skill directory name. `description` is required and capped at 1024
  characters. Missing/malformed frontmatter, oversized files, invalid UTF-8 and
  name mismatches are skipped with diagnostics.
- Duplicate names resolve by source priority and configured directory order
  (higher priority wins; later entries break ties). The winner and every
  shadowed source are reported. `load(name, {source})` can open a shadowed
  skill explicitly.
- `load()` re-reads the current SKILL.md, truncates oversized bodies at
  `maxBodyBytes` (128 KiB default) with a marker, lists resource paths relative
  to the skill directory, and records the skill as active for the session.
- `readResource()` resolves inside the skill directory, rejects `..` and
  absolute escapes (including symlink escapes), binary files and resources
  above `maxResourceBytes` (256 KiB default).
- Activation is idempotent and kept in memory. Restarting the process clears it;
  a later integration can pass activated names in explicitly.

## Skill tool and composition

`SkillToolRegistry` adds one read-only `skill` tool to an existing
`ToolRegistry` (for example the local file tools). `name` loads a skill;
`resource` reads one resource instead of activating the body. Preparation
validates the name and does not activate. Execution checks `AbortSignal`
before and after the file read, so cancellation never activates a skill.

## Instructions provider and Runtime contract

`createInstructionsProvider` composes, in order: the base prompt, the current
AGENTS.md chain, the metadata-only skills catalog, and the bodies of activated
skills. It calls `AgentsResolver.resolve()` on every invocation, so a cwd change
takes effect immediately.

**Current Runtime limitation (not changed here):** `RuntimeConfig.systemPrompt`
is a single string fixed at `createRuntime`. `runLoop` passes it to every
provider request and `measureContextBudget` measures it with
`estimateTokens(config.systemPrompt)`. A provider function cannot be injected
today, and a static string cannot reflect cwd changes, newly activated skills,
or their post-compaction reinjection.

Minimum integration contract for the owner of the Runtime:

```ts
interface RuntimeInstructionContext {
  readonly sessionId: string;
  readonly runId: string;
  readonly step: number;
}
// RuntimeConfig / RuntimeConfigOverrides:
readonly instructions?: (context: RuntimeInstructionContext) => string | Promise<string>;
```

The Runtime should resolve it once before each step's budget measurement, use
the same text for `ensureContextBudget` instruction tokens and for
`ProviderRequest.instructions`, and fall back to `systemPrompt` when absent.
This module's provider is synchronous, so a synchronous call is sufficient.
The server would compose it with `workspaceRoot = session cwd` (or the fixed
workspace), an explicit skill directory list, the local tool registry wrapped
by `createSkillToolRegistry`, and the existing default system prompt as
`basePrompt`.

## Sources

- Agent Skills specification (SKILL.md frontmatter, progressive disclosure:
  metadata first, body on demand, resources by relative path):
  https://agentskills.io/specification
- Project research note on DSH skill discovery, lazy body loading and the
  distinction between catalog metadata and full rules:
  `docs/research/deepseek-harness/22-插件Skills与MCP装配.md`
- Codex/AGENTS.md layering convention: instructions from ancestor directories
  are merged with nearer files taking precedence.
