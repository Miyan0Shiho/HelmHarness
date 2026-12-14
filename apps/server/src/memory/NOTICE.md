# Third-Party Notice

The prompt templates in `prompts/` (`stage-one-system.md`, `stage-one-input.md`,
`consolidation.md`, `read-path.md`) and the two-phase memory pipeline design
(per-session extraction with lease/backoff coordination, global consolidation,
citation parsing, and secret redaction) are adapted from OpenAI Codex
(`codex-rs/memories/`), commit `8b7448bd1489ccff187abb4d59a35809f9fd020d`.

Copyright OpenAI.
Licensed under the Apache License, Version 2.0 (the "License");
you may not use these files except in compliance with the License.
You may obtain a copy of the License at http://www.apache.org/licenses/LICENSE-2.0.

Key modifications for HelmHarness:
- Ported from Rust/filesystem-git storage to TypeScript and SQLite (`memories.sqlite` + FTS5).
- Partitioned summaries, consolidation baselines, search, and read tools deterministically by `(userId, agentId, projectScope)` with Git worktree common-dir resolution.
- Added `<helm-mem-citation>` tags, verbatim user-quote provenance tracing, immediate pointer scrubbing on deletion, and per-session audit logs.
