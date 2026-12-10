# Instructions and Skills

This module resolves the instructions that apply to a working directory and
implements progressive Agent Skill loading. It is composed by the server; it
does not modify the Runtime, the service, or the local file tools. Frontmatter
parsing uses `yaml@2.9.1`, pinned in the server package and root lockfile.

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
  and `source`. Standalone body mode returns the body as a tool result. The
  production service uses receipt mode: durable history stores the activation
  receipt and requested resource contents; active bodies are independently
  injected on each later step without duplicating them in history.
- Frontmatter is parsed with `yaml@2.9.1` `parseDocument`; the raw
  frontmatter is capped at 64 KiB (`maxFrontmatterBytes`) before parsing and
  alias expansion is capped at 20 during `toJS`. Unknown metadata keys and
  mapping-valued metadata are allowed; only `name` and `description` are
  validated with Zod and the name boundary rules.
- `name` must be 1-64 lowercase letters, digits or hyphens, must not start
  or end with a hyphen, and must match the skill directory name.
  `description` is required and capped at 1024 characters. Missing, malformed
  or invalid frontmatter, oversized files, invalid UTF-8 and name mismatches
  are skipped with diagnostics. Parse and validation diagnostics are generic
  and never echo frontmatter values.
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
- Activation is idempotent and held in one `SkillLibrary` per session. The
  service retains it across provider changes and page refreshes. After process
  restart, `session-instructions.ts` restores successful activations from full
  durable tool history and re-reads the current configured Skill files. Failed
  activation and resource reads do not activate a body; removed Skills produce
  an explicit unavailable diagnostic.

## Skill tool and composition

`SkillToolRegistry` adds one read-only `skill` tool to an existing
`ToolRegistry` (for example the local file tools). `name` loads a skill;
`resource` reads one resource instead of activating the body. Preparation
validates the name and does not activate. Execution checks `AbortSignal`
before and after the file read, so cancellation never activates a skill.

`activationResult` selects the tool-result shape:

- `'body'` (default) includes the full SKILL.md body, preserving standalone
  use and compatibility.
- `'receipt'` still activates the skill but returns only its name, source and
  relative resource paths. The body is left to the next
  `createInstructionSource` step, so the same full text is not stored both in
  durable tool history and system instructions. Resource reads always return
  content in both modes. The production service enables `'receipt'` alongside
  the dynamic instruction source.

## Instructions provider and Runtime contract

`createInstructionsProvider` composes, in order: an optional base prompt, the
current AGENTS.md chain, the metadata-only skills catalog, and the bodies of
activated skills. It calls `AgentsResolver.resolve()` on every invocation, so a
cwd change takes effect immediately.

`createInstructionSource` adapts that provider to the Runtime contract:

```ts
interface InstructionSource {
  load(context: {
    readonly sessionId: string;
    readonly runId: string;
    readonly signal: AbortSignal;
  }): Promise<string>;
}
```

The Runtime calls `load` before each model step, merges the returned text with
its fixed system prompt, and uses the same snapshot for the context budget and
the outbound request. The text is not written to durable history. This is what
makes a newly activated skill effective on the next step and keeps both the
AGENTS chain and activated skills present after compaction.

Use one `SkillLibrary`, one `SkillToolRegistry` and one
`createInstructionSource` per Runtime session; activation state is held by the
library. Keep that session instance when provider settings replace a Runtime,
so activation survives provider reconfiguration and page refresh. The service
restores successful activation after a process restart as described above;
the library itself is not a persistence store. For a Runtime source, leave
`basePrompt` unset because the Runtime
owns the fixed system prompt. The source checks `signal` before resolving and
throws an `AbortError` when the step was cancelled.

## Sources

- Agent Skills specification (SKILL.md frontmatter, progressive disclosure:
  metadata first, body on demand, resources by relative path):
  https://agentskills.io/specification
- Project research note on DSH skill discovery, lazy body loading and the
  distinction between catalog metadata and full rules:
  `docs/research/deepseek-harness/22-插件Skills与MCP装配.md`
- Codex/AGENTS.md layering convention: instructions from ancestor directories
  are merged with nearer files taking precedence.
