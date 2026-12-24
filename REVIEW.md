# Review instructions

Failure in this repo means crashing Pi startup or reload, leaking secrets past `cloak` or into transcripts/logs, stranding git worktrees/child processes/timers on cancel or shutdown, breaking published `dist/` exports or `@nicknisi/pi-shared` sibling resolution, or executing untrusted project code without a trust/allowlist check. Those are always P0 or P1.

## Rules

- Every claim about behavior needs a file and line as evidence.
- If a bug is part of a pattern across packages, name the sibling sites so every case gets fixed.
- Structural moves or renames must not mix in behavior changes.

## High-risk areas

- `packages/cloak/` and `packages/claude-compat/`: check path normalization (Pi >= 1.11 literal `@`, `~`, parent-relative paths, symlinks), fail-closed config errors, and refusing unregistered skills.
- `packages/shared/subagents.ts`, `packages/subagents/`, `packages/workflows/`: check cancel/abort cleanup, detached worktree removal, durable resume after crash or reload, and fail-closed guardrail loading.
- `packages/orchestrate/` and `packages/checkpoint/`: check per-session state isolation across concurrent sessions in the same cwd, and bounded retry/compaction loops.
- `packages/composer/`, `scripts/build.ts`, and `.pnpmfile.mjs`: check that both local path installs (`./index.ts`) and published package exports (`./dist/` + bundled composer entry) keep working.
- Pi-internal hooks (component tree shapes, editor privates, fullscreen renderer state): check graceful degradation when internals are absent or reshaped.

## Skip

- Lockfiles (`pnpm-lock.yaml`), `dist/`, and `.changeset/*.md` prose.
- Formatting, lint rules, TypeScript types, changeset presence, and PR title conventions (CI already checks `oxfmt`, `oxlint`, `tsgo`, `changeset status`, and `lint-pr-title`).

## Nits

- Style, naming, and minor test-tightening suggestions are P2 (non-blocking). Report five of those at most.
