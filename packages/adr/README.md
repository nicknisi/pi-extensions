# @nicknisi/pi-adr

Injects the repo's ADR index (`docs/decisions/` by default) into the system prompt as a steering veto list, so the agent knows which directions are already settled before it proposes anything.

## What it adds

- `before_agent_start` hook — walks up from cwd, stopping at the repo root (the first directory with `.git`), to the nearest ancestor with the ADR directory, and puts a framing sentence plus the sorted ADR paths (relative to cwd, so they resolve from a subdirectory) in a `decision_records` system prompt section (`event.systemPromptOptions.sections`), so pi records a small transcript delta instead of replacing the whole prompt and prompt caching keeps working. Filenames only (~10 tokens per ADR); full files are read on demand by the agent. Recomputed per prompt, so it's never stale. No-ops when the ADR directory doesn't exist.

No slash commands, tools, keybindings, or widgets.

Pairs with a user-level prompt template (`~/.pi/agent/prompts/adr.md`, not part of this package) that writes the next numbered ADR from the current conversation on `/adr`.

## Config

The ADR directory is `adr.dir` in `settings.json` — global (`~/.pi/agent/settings.json`) or project (`.pi/settings.json`, after project trust). Unset, it stays `docs/decisions`:

```json
{
  "adr": { "dir": "docs/adr" }
}
```

- A relative path is resolved under each ancestor of cwd, so `docs/adr` matches `docs/adr/` beside the repo root; an absolute path is probed as-is.
- A missing, empty, or non-string value falls back to `docs/decisions`.
- Reading settings needs `pi.getSettings()`, which arrived in pi 0.99. On older pi the setting is ignored and `docs/decisions/` is used; the package loads either way.

## Conventions

- ADRs are `NNNN-kebab-title.md` directly in the configured directory. The filename is the veto — make titles descriptive ("no package service primitive", not "refactor approach").
- Superseded ADRs move to `<dir>/superseded/`, which drops them out of the injected list (the readdir is non-recursive; no status parsing).
- Template files (`0000-*`) are excluded.

## Install

```bash
pi install npm:@nicknisi/pi-adr
```

## Dependencies

Peer dep on `@earendil-works/pi-coding-agent` (provided by the pi runtime). No runtime dependencies.
