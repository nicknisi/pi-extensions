# pi-extensions

Nick Nisi's pi extensions — a pnpm monorepo of independently installable [pi](https://github.com/badlogic/pi-mono) packages. Each package under `packages/` is a self-contained pi extension (or shared library) with its own `pi` manifest; install only the ones you want.

## Install

Packages are private (not on npm). Install from a local checkout:

```bash
git clone <this-repo> ~/Developer/pi-extensions
pi install ~/Developer/pi-extensions/packages/composer     # absolute
pi install ../pi-extensions/packages/btw                   # relative to the settings file
```

Local paths are added to pi's settings without copying — edits in the repo are live on next pi start. Remove with `pi remove <path>`.

## Packages

### Code tools

| Package                            | What it does                                                                            | Adds                        |
| ---------------------------------- | --------------------------------------------------------------------------------------- | --------------------------- |
| [ast-grep](packages/ast-grep/)     | Structural code search and preview-first rewrites using the installed ast-grep CLI      | `ast_search`, `ast_rewrite` |
| [codesearch](packages/codesearch/) | Search public GitHub code through grep.app and fetch source files by ref and line range | `codesearch`, `codefetch`   |

### Media

| Package                  | What it does                                                                                                                                                                                        | Adds                                                                                                    |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| [video](packages/video/) | ElevenLabs speech and sound effects, ffmpeg waveform and contact-sheet inspection, and a user-invoked skill for product, launch, and explainer films (fframes by default, Hyperframes as an option) | `elevenlabs_tts`, `elevenlabs_sfx`, `audio_waveform`, `contact_sheet`, `/video-doctor`, `product-video` |

### Productivity

| Package                                          | What it does                                                                                                                                                                                                                                                                  | Adds                                          |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| [answer](packages/answer/)                       | Extracts questions from the last assistant message via a side LLM call, answers them in a tab-through overlay, sends one formatted reply                                                                                                                                      | `/answer`, `ctrl+.`, Q&A overlay              |
| [ask-user-question](packages/ask-user-question/) | Fork of juicesharp's `ask_user_question` dialog (descriptions, previews, notes) with a 5-minute AFK timeout: untouched questions close and the agent carries on                                                                                                               | `ask_user_question` tool                      |
| [be-delusional](packages/be-delusional/)         | Research a task in the background and draft a measurable stretch goal in the editor, without submitting it                                                                                                                                                                    | `/be-delusional [task]`                       |
| [btw](packages/btw/)                             | Side-channel LLM chat in a floating window — sees branch context, never touches the main agent's context; promote or fork the thread                                                                                                                                          | `/btw`, overlay, `btw-answer` entry type      |
| [heads-up](packages/heads-up/)                   | After long runs, a side agent reads a session digest, pins actionable warnings above the editor, and posts non-urgent Insights inline; default answer is nothing                                                                                                              | `/heads-up`, `alt+h`, widget, inline Insights |
| [handoff](packages/handoff/)                     | Transfers context to a new linked session with a model-generated, editable prompt instead of compacting, and carries your own words verbatim past every compaction                                                                                                            | `/handoff <goal>`                             |
| [llm-council](packages/llm-council/)             | Parallel model answers with synthesis, or independent scored code reviews with optional fix rounds and PR scorecards                                                                                                                                                          | `/council`, `llm_council`, `council_review`   |
| [relay](packages/relay/)                         | Brokerless session-to-session messaging — file mailbox that outlives the process; drop-in pi-intercom replacement                                                                                                                                                             | `relay` tool, `/relay`                        |
| [subagents](packages/subagents/)                 | First-party subagent dispatch + fleet: fan out parallel hermetic child agents, inspect live/persisted runs — no pi-subagents dependency                                                                                                                                       | `dispatch` and `fleet` tools, `/fleet`        |
| [orchestrate](packages/orchestrate/)             | `/goal` keeps working until a condition holds; `/loop` re-runs a prompt on a timer                                                                                                                                                                                            | `/goal`, `/loop`                              |
| [workflows](packages/workflows/)                 | Model-facing front door to the first-party workflow engine: run JS workflow scripts over the subagent runtime with the old third-party tool's globals (`agent`, `parallel`, `pipeline`, `phase`, `log`, `args`, `budget`, `cwd`) — evicts `@quintinshaw/pi-dynamic-workflows` | `workflow` tool, `/wf`                        |
| [save-md](packages/save-md/)                     | Export the latest assistant response to a markdown file                                                                                                                                                                                                                       | `/save-md <name>`                             |

### UI & appearance

| Package                                      | What it does                                                                                                | Adds                                        |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| [compact-tools](packages/compact-tools/)     | Two-line tool displays with original rendering on Ctrl+O or fullscreen click                                | compact tool display                        |
| [composer](packages/composer/)               | The whole bottom of the screen: input box, footer, working message; styles plus composable slots            | custom editor, footer, `/composer`          |
| [header](packages/header/)                   | Animated dashboard header (GIF-compiled truecolor frames or ASCII art) with session info, on fresh sessions | `/nicknisi-header`, custom header           |
| [mg](packages/mg/)                           | Severance-style "100% File Completion" animation starring a pixelated Michael Grinich, with macOS audio     | `/mg [name]`                                |
| [pin-last-prompt](packages/pin-last-prompt/) | Sticky bar pinning the owning user prompt while scrolled back in fullscreen (pi ≥ 0.84)                     | scrollback overlay bar                      |
| [recap](packages/recap/)                     | LLM "where was I" card injected into the transcript after idle minutes                                      | `/recap`, `/recap-idle`, `recap` entry type |
| [turn-timer](packages/turn-timer/)           | Dim per-turn elapsed-time row below each response                                                           | `turn-duration` entry type                  |

### Behavior & plumbing

| Package                                    | What it does                                                                                                                                                                                  | Adds                                                           |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| [agent-urls](packages/agent-urls/)         | `agent://` / `history://` URIs for pi-subagents runs; list and read run outputs/transcripts                                                                                                   | `/agent`, `list_agent_runs`, `read_agent_url` tools            |
| [artifacts](packages/artifacts/)           | `artifact` tool: render markdown/HTML to styled browser pages from a lazy localhost server, with live reload                                                                                  | `artifact` tool, `/artifacts`                                  |
| [claude-compat](packages/claude-compat/)   | Claude Code compatibility: `CLAUDE_PLUGIN_ROOT` path shimming + `` !`command` `` dynamic SKILL.md placeholders (allowlisted)                                                                  | two extension entry points                                     |
| [cloak](packages/cloak/)                   | Redact secrets from `read` tool results before they reach model context, via glob-scoped regex rules                                                                                          | `/cloak-status`, `cloak.json`                                  |
| [fast](packages/fast/)                     | Toggle premium faster inference for supported Anthropic Claude and OpenAI Codex models                                                                                                        | `/fast`, footer status                                         |
| [model-switch](packages/model-switch/)     | Cycle or fuzzy-pick from a machine-local, sectioned model list, skipping missing or unauthenticated entries                                                                                   | `/model-cycle`, configurable shortcuts                         |
| [backtick-guard](packages/backtick-guard/) | Refuses `bash` calls whose backtick substitutions would run (e.g. a code span in a PR body), and hints around macOS bash 3.2's heredoc-apostrophe bug                                         | `tool_call` guard, error hint                                  |
| [checkpoint](packages/checkpoint/)         | Durable self-compaction: a note-bearing `self_compact` tool checkpoints a long-running agent and resumes its exact next action after compaction, with threshold controls and a context widget | `self_compact` tool, `/self-compact-info`, `/self-compact-now` |
| [session-name](packages/session-name/)     | Auto-name sessions (heuristic or LLM), mirror to terminal title, name-focused session picker                                                                                                  | `/sn`, `/sessions`                                             |
| [sidepulse](packages/sidepulse/)           | Report pi session status to SidePulse LEDs and its menu bar: working, waiting for input, done                                                                                                 | `sidepulse report` calls                                       |
| [stash](packages/stash/)                   | `ctrl+shift+s` parks the prompt draft on a LIFO stack; pop or auto-restore                                                                                                                    | `ctrl+shift+s`, stash widget                                   |

### Library

| Package                    | What it does                                                                                                                                                                                                                                                                                                                                                |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [shared](packages/shared/) | `@nicknisi/pi-shared` — helper library (not an extension): `getModelProvider` for one-off LLM calls, TUI utilities (gradient text, tree section removal, escape sanitization, render dispatcher), the in-process subagent runtime (`createSubagentRuntime`), and the declarative workflow engine (`runWorkflow`). Consumed via `workspace:*` by 7 packages. |

## Development

```bash
pnpm install
pnpm typecheck   # tsgo (TypeScript 7 native preview)
pnpm build       # compile each package to packages/<name>/dist/
pnpm lint        # oxlint
pnpm fmt         # oxfmt
```

Layout: one directory per package in `packages/`, each with `index.ts` + `package.json` carrying a `pi` manifest (`"pi": { "extensions": ["./index.ts"] }`). `@earendil-works/*` packages are peer dependencies: pi's runtime aliases them to its own modules at load time, and the root devDependencies provide one canonical copy for typechecking (`autoInstallPeers: false` keeps it that way).

### Two entry points per package

Each package publishes its TypeScript sources _and_ compiled JS, and they are used by different consumers:

| Field           | Points at                               | Used by                                            |
| --------------- | --------------------------------------- | -------------------------------------------------- |
| `pi.extensions` | `./index.ts`                            | pi, which transpiles extensions through jiti       |
| `exports`       | `./dist/index.js` + `./dist/index.d.ts` | everyone else — bundlers, and anything `tsc`-built |

Composer is the first package with a bundled Pi entry. `pnpm build` also emits `packages/composer/dist/extension.js` with Pi host imports left external. The `beforePacking` hook in `.pnpmfile.mjs` selects it only for `pnpm pack` and `pnpm publish`. A path install still uses `index.ts`, and the JS export does not change.

The split exists because Node refuses to strip types inside `node_modules` (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`), so a `tsc`-built consumer importing raw `.ts` from a package crashes at runtime. Keeping `pi.extensions` on the sources means local path installs (`pi install ../pi-extensions/packages/composer`) still need no build step, which is the point of the rapid-testing loop.

Consequences worth knowing:

- **`dist/` is git-ignored**, so `pnpm build` runs in CI before publish (see `release.yml`) and from the root `prepare` script after `pnpm install`. That hook is load-bearing for local path installs: several packages depend on `@nicknisi/pi-shared`, which now resolves through its own `exports` into `dist/`, so a fresh clone with no build would fail to load them in pi. If you ever delete `dist/` by hand, run `pnpm build` — a no-op `pnpm install` will not re-run `prepare`.
- **Relative imports use `.ts`, never `.js`** (`import { x } from './config.ts'`). pi loads the sources through jiti, which makes about 150 failed file lookups for each `./config.js` that only exists as `config.ts` ([unjs/jiti#518](https://github.com/unjs/jiti/issues/518)). `rewriteRelativeImportExtensions` turns them back into `.js` in `dist/`. The typecheck accepts both forms, so `scripts/import-specifiers.test.ts` catches any regression.
- **`paths` in the root tsconfig** maps `@nicknisi/pi-shared` to its source, so a fresh clone typechecks without building first. The build turns that off (`paths: {}`) and resolves siblings through their real `exports` instead, which is what proves the declaration output is actually usable.

Cross-package helpers go in `packages/shared`, consumed as `"@nicknisi/pi-shared": "workspace:*"`.

## Notes

- Runtime configs live outside the repo: `~/.pi/agent/configs/<name>.json` for most packages. Example configs ship with the packages that need them.
- Several extensions lean on pi internals (component tree shapes, editor privates, fullscreen renderer state) — each README's caveats section calls these out; a pi upgrade can break them.
- macOS-centric: composer's Anthropic usage lookup can read the token from the macOS keychain, and btw's fork-to-window assumes macOS/tmux/ghostty. Composer's focus indicator needs tmux with `focus-events on`, on any OS.

### Retired

- `statusline` and `spinner` were folded into [composer](packages/composer/) 1.0. Their last releases are stubs that print a notice; remove them from your pi packages.
- `claude-design` was retired after Anthropic closed standalone Claude Design (`claude.ai/design`) and its MCP server (`api.anthropic.com/v1/design/mcp`) on December 14, 2026. Its last release is a stub that warns once per session and keeps `/design-logout` for credential cleanup; remove it from your pi packages and `~/.pi/agent/mcp.json`.
