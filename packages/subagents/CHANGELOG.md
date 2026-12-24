# @nicknisi/pi-subagents

## 0.10.5

### Patch Changes

- cd4930e: Register `relay` with `exposure: "deferred"` so it loads on demand via `tool_search`, and trim redundant global `promptGuidelines` across `relay`, `artifacts`, `ask_user_question`, and `dispatch` (keeping parameter details on tool descriptions and schemas).

## 0.10.4

### Patch Changes

- 8e4c252: Show failed handoffs in fleet results and offer changed patch contents again after a child resumes.
- Updated dependencies [8e4c252]
  - @nicknisi/pi-shared@0.18.1

## 0.10.3

### Patch Changes

- 33c39b3: Load faster in pi: relative imports now name the real `.ts` files, so pi's extension loader no longer probes about 150 missing paths for each import. The compiled `dist/` output still uses `.js`.
- Updated dependencies [37fab68]
- Updated dependencies [75eec04]
- Updated dependencies [33c39b3]
  - @nicknisi/pi-shared@0.18.0

## 0.10.2

### Patch Changes

- Updated dependencies [f977787]
  - @nicknisi/pi-shared@0.17.0

## 0.10.1

### Patch Changes

- 0f60d26: Keep empty profile tool lists empty instead of granting the default readers, including when inherited bash is filtered out.

## 0.10.0

### Minor Changes

- 8cf06f5: Add optional conversation forking (`fork: true`) to `createSubagentRuntime().spawn()` and the `dispatch` tool so a child can start from a copy of the parent session's active branch while keeping its own hermetic tool allowlist, worktree isolation, durable resume, and isolated answer/usage accounting.

### Patch Changes

- Updated dependencies [8cf06f5]
  - @nicknisi/pi-shared@0.16.0

## 0.9.0

### Minor Changes

- ad1670e: Add host-configured child `extensionPaths` (`string[] | (() => string[])`) to `createSubagentRuntime()`, `SubagentsOptions`, and `WorkflowsOptions`, and make child extension loading fail closed.

  - `createSubagentRuntime({ extensionPaths })` resolves host extension paths fresh against the host working directory (before any worktree switch) on every spawn and durable resume (merged ahead of per-spawn `SpawnOptions.extensionPaths`, never stored in `RunRecord.resume`). Throwing resolvers and extension resolution/load failures fail closed as `crashed` without starting the child, and preserve `interrupted` on disk when resuming.
  - `runChild()` now resolves every extension spec via `DefaultPackageManager` and checks `DefaultResourceLoader` extension errors before `createAgentSession()`, failing closed on missing paths, offline uncached remote specs, and broken extensions while supporting symlinked package entries.
  - `subagents(pi, { extensionPaths })` and `workflows(pi, { extensionPaths })` forward the option to their shared subagent runtime, and `subagents` strips any legacy persisted `resume.extensionPaths` when resuming interrupted runs.

### Patch Changes

- Updated dependencies [ad1670e]
  - @nicknisi/pi-shared@0.15.0

## 0.8.6

### Patch Changes

- Updated dependencies [c8f5bc1]
  - @nicknisi/pi-shared@0.14.0

## 0.8.5

### Patch Changes

- 51af509: Count side model calls in the session's cost. On pi 1.8+, subagent, workflow and council runs, plus the model calls behind answer, session-name, heads-up, btw, recap, handoff and the goal evaluator, record their usage with `pi.appendUsage()`, so pi's footer cost and `/session` stats include them. Older pi is unaffected. shared adds `recordUsage()` and an `appendUsage` option on `createSubagentRuntime`.
- Updated dependencies [51af509]
- Updated dependencies [7f8fc08]
  - @nicknisi/pi-shared@0.13.0

## 0.8.4

### Patch Changes

- Updated dependencies [3f237a6]
  - @nicknisi/pi-shared@0.12.0

## 0.8.3

### Patch Changes

- d751983: Support pi 1.6.0, where component `render()` returns a cached `readonly string[]`.

## 0.8.2

### Patch Changes

- 6bfdb8e: `/patches` skips already-decided patches before pre-flighting and runs the remaining `git apply --check` pre-flights in parallel; the dispatch profile catalog is rebuilt from the session's cwd on session start. The fleet overlay filter matches agent, model, and prompt text and its refresh timer stops when the overlay is disposed; the statusline and overlay no longer re-parse every run artifact on each tick; and `/again` only re-fires dispatches from the current branch.
- Updated dependencies [6bfdb8e]
  - @nicknisi/pi-shared@0.11.1

## 0.8.1

### Patch Changes

- 760fe48: Stop loading a second copy of pi at startup. pi loads pi-shared with a native import that can't see pi's module aliases, so pi-shared's own pi imports pulled a separate pi from disk (about 0.4s and 100MB per session, with its own keybindings and version). pi-shared no longer imports pi at runtime: subagents, workflows and llm-council hand it the running pi through the new `bindPiSdk()`, and unbound callers import pi lazily on first use.

  Breaking for direct pi-shared users: `SearchableSelectList` is no longer exported (it is now internal to pi-subagents, its only user), the unused `columns()` helper is gone, and `resolveContainedAgentResource()` now takes the agent dir as its first argument.

- Updated dependencies [760fe48]
  - @nicknisi/pi-shared@0.11.0

## 0.8.0

### Minor Changes

- 9ec3ab2: subagents: a finished background child now wakes the parent with its answer (starting a turn when idle, or steered in at the next tool boundary), so the model no longer polls `fleet`. `dispatch` tasks take a `thinking` level for one child, with or without `model`. pi-shared exports `THINKING_LEVELS` and `ThinkingLevel`.

### Patch Changes

- Updated dependencies [9ec3ab2]
  - @nicknisi/pi-shared@0.10.1

## 0.7.0

### Minor Changes

- e434bdb: Show expand hints with the `keyText` pi passes to renderers, so they follow your configured keybindings. If `app.tools.expand` has no key, the hint is left out. Requires pi 1.5.0 or later.

### Patch Changes

- e434bdb: Report pi as waiting for input (OSC 7501 program status) while the `/answer` questionnaire or the pending-patches review is open. Older pi versions ignore this.
- e434bdb: Ship `CHANGELOG.md` in the npm package so pi 1.5 can show what changed under "Extension Updates" after `pi update`.

## 0.6.1

### Patch Changes

- Updated dependencies [fcb686c]
  - @nicknisi/pi-shared@0.10.0

## 0.6.0

### Minor Changes

- a9f4d1a: Subagents are durable. A dispatch run cut off by pi quitting, reloading, switching sessions, or crashing is marked interrupted instead of cancelled, and its worktree is kept. Reopening that session resumes it under the same run id, from its own transcript and in its worktree. Its answer lands in the transcript as a `Resumed subagent … completed` notice, and `/fleet all` shows interrupted runs as `interrupted`. Esc and `fleet` cancel still cancel for good.

  shared: a child with a `parentSession` now writes its pi session file as it runs instead of mirroring it at the end, which removes the exported `writeSessionMirror`. Such runs store their spawn options on `RunRecord.resume`. Aborting with the new `HOST_EXIT` reason marks them `interrupted`, and the new `runtime.resumeDetached()` continues them. The startup sweep marks durable ghosts interrupted (keeping their worktree), sets `hostPid` while a run is still queued so queued ghosts are reaped too, and no longer reaps runs owned by another live pi process.

### Patch Changes

- Updated dependencies [a9f4d1a]
- Updated dependencies [15ddcd3]
  - @nicknisi/pi-shared@0.9.0

## 0.5.3

### Patch Changes

- Updated dependencies [245ee0f]
  - @nicknisi/pi-shared@0.8.1

## 0.5.2

### Patch Changes

- Updated dependencies [7801bfc]
  - @nicknisi/pi-shared@0.8.0

## 0.5.1

### Patch Changes

- Updated dependencies [c22cede]
- Updated dependencies [01de359]
- Updated dependencies [79ab2c6]
- Updated dependencies [db67986]
  - @nicknisi/pi-shared@0.7.0

## 0.5.0

### Minor Changes

- b67617e: Adopt pi 1.x tool metadata. Rarely used tools (`list_agent_runs`, `read_agent_url`, `ast_search`, `ast_rewrite`, `codesearch`, `codefetch`, `llm_council`, `fleet`, `workflow`) register as `deferred`, so they stay out of the system prompt when the built-in `tool_search` is on; without it they are declared directly as before (new `declareUnlessSearchable` helper in pi-shared). Every tool in these packages gains `annotations` for permission extensions (worst-case hints for `dispatch` and `workflow`), and `list_agent_runs` returns `structuredContent` for codemode scripts.
- 17c4f48: Subagent children now use the parent session's model registry: providers registered at runtime (such as a Cloudflare AI Gateway provider) carry over with their auth and headers. A task with no model runs on the parent's current model. New `parent` option on `createSubagentRuntime`; llm-council members get the same registry.

  New `PI_SUBAGENTS_DIR` env var moves every file the subagent runtime writes (run records, patches, worktrees, session mirrors, workflow runs) under one root, and agent-urls reads run records from there. Unset, paths are unchanged.

### Patch Changes

- b67617e: Remove `getModelProvider` (use `ctx.modelRegistry.complete()`/`streamSimple()` instead). Subagent runs that never produced an assistant turn are no longer mirrored as pi sessions (pi 1.0 started writing the session file on the first user message).
- Updated dependencies [b67617e]
- Updated dependencies [b67617e]
- Updated dependencies [b67617e]
- Updated dependencies [17c4f48]
  - @nicknisi/pi-shared@0.6.0

## 0.4.2

### Patch Changes

- 561fad7: Declare `typebox` as a `"*"` peer dependency instead of a direct dependency so pi's host-provided copy is used (fixes the extension loader warning about duplicate runtime modules).
- Updated dependencies [561fad7]
  - @nicknisi/pi-shared@0.5.2

## 0.4.1

### Patch Changes

- 40a162e: Keep otherwise read-only profiles runnable by dropping inherited `bash` access unless the task opts into mutation or worktree isolation.

## 0.4.0

### Minor Changes

- e92c211: Add profiles (personas): named agent-definition markdown files that bundle a skill basket, tool allowlist, model, and system prompt. Dispatch tasks select one with the new strict `profile` field, and the `&` prefix resolves `&<name>` against profiles before falling back to a plain label. Profiles are discovered first-wins from `.pi/agents/` (project), `<agentDir>/agents/` (user), and embedder-provided `SubagentsOptions.profileDirs`; bare skill names resolve through the parent session's skill catalog, and unresolved skills warn without failing the dispatch.

## 0.3.1

### Patch Changes

- 7c6a68d: Show cumulative token usage while subagents and council members are running, and expose live usage updates through the shared subagent runtime.
- Updated dependencies [7c6a68d]
  - @nicknisi/pi-shared@0.5.1

## 0.3.0

### Minor Changes

- 4fff6f8: Scope the default fleet command, shortcut, tool list, and footer indicator to active subagents owned by the current Pi session, with explicit `all` access to persisted machine-wide history. Propagate owner-session metadata through codemode and workflows without enabling session mirrors. Add a global statusline `hiddenStatuses` denylist for suppressing extension-provided footer segments.

### Patch Changes

- Updated dependencies [4fff6f8]
  - @nicknisi/pi-shared@0.5.0

## 0.2.2

### Patch Changes

- bdef70f: Fix dispatch progress rendering each task twice while running. pi keeps the renderCall component on screen next to renderResult once the first onUpdate fires, and both rendered the same task tree — renderCall now renders only the header, renderResult owns the tree.

## 0.2.1

### Patch Changes

- Updated dependencies [9cd49ce]
  - @nicknisi/pi-shared@0.4.0

## 0.2.0

### Minor Changes

- 00958ee: Deterministic cascading cancellation: a `session_shutdown` handler (quit/reload/new/resume/fork) now aborts every active child — foreground tasks were already aborted via the tool signal, but background runs (which deliberately carry no tool signal) only died with the process before. Aborted runs no longer capture a `.patch` and remove their worktree immediately, so an interrupt or parent exit can't leak a detached worktree; `sweepRunArtifacts` now also removes a ghost run's worktree when reaping it on next startup (closes the hard-exit/SIGKILL leak path). README documents the full worktree cleanup policy (when worktrees are removed, what happens to unclaimed `.patch` files).
- 00958ee: Persist subagent runs as standard pi sessions (additive dual-write). Every `dispatch` run now ALSO writes a standard pi session JSONL via the real `SessionManager` (from `@earendil-works/pi-coding-agent`) into the default sessions dir, with the session header's `parentSession` set to the owning pi session's file path — so runs show up in pi's native `/resume`, `/tree`, and `--fork` machinery. New `SpawnOptions.parentSession` opts into the mirror; the resulting path is recorded on `RunRecord.sessionFile` and shown by `fleet` `result`. The bespoke `.json` run store is unchanged (fleet/registry still read it). Opt-in keeps other shared-runtime consumers (codemode/workflow) unaffected. Compat caveats: no mirror when the owning session is in-memory (print mode), and no file when the child produced no assistant turn (SessionManager creates the JSONL lazily on the first assistant message).
- efef393: `&` dispatch prefix and `/again`. `&scout how does auth work` at position zero intercepts the input (`on("input")` → `{action:"handled"}`, the documented `?quick`-style mechanism) and dispatches a single subagent inline, reusing the same `spawnCancellable` path as the `dispatch` tool. Live progress renders in an editor widget; the settled result lands as a collapsible `subagents:inline` custom message (registered via `registerMessageRenderer`) that reuses the `renderTaskTree` / `createExpandedDispatchView` machinery, and the answer is added to model context. Every dispatch is captured as a `subagents:dispatch` custom entry (`appendEntry`) so it survives restart, and `/again [amendment]` re-fires the last dispatch verbatim or with an amendment appended. Cut: an inline run is registered in the cascading-cancellation registry (aborted on shutdown, cancellable from the fleet radar) but is not aborted by a bare Esc — the `input` event fires while idle, so no agent abort signal is available to thread into the child.
- efef393: Fleet radar overlay and ambient statusline. `Alt+Ctrl+F` (rebindable via `~/.pi/agent/keybindings.json`) opens a tmux-choose-tree-style overlay listing every run as a per-child lane — status, model, current tool, token burn, last activity — with `Enter` to inspect the live run transcript, `c` to cancel the focused run (wired into the existing cascading-cancellation registry), and `Esc` to close. While any run is in flight, a footer status segment (`ctx.ui.setStatus`) reflects live `working · done · failed` counts. The `/fleet` command and the shortcut now share one overlay opener.
- efef393: `/patches` staging area for worktree-subagent handoffs. A keyboard-driven overlay lists every pending `.patch` (from completed worktree runs) with diffstat and a pre-flight stamp — `clean` / `conflicts` / `stale` — checked via `git apply --check` **without** applying. `Enter` applies the whole patch (`git apply --3way`); `e` expands the full diff with per-hunk navigation (`n`/`p`); `s` applies the focused hunk (reconstructed as a sub-patch and `--3way`-ed); `d` discards; `Esc` closes. Apply/discard decisions persist to `~/.pi/agent/subagent-patches/state.json` so `/patches` survives restart. Cuts: single-hunk apply only (no multi-select), the diff view truncates at 2000 lines, and stale-vs-conflicts is a file-existence heuristic (the run record stores no base commit).

### Patch Changes

- 1f032e3: /fleet detail view now shows live activity for running agents: turn/tool-call counts in the meta line, a live transcript tail (last 10 events), and a 1s refresh so an open detail tracks the run instead of showing a frozen "(still running — no output yet)" stub.
- Updated dependencies [00958ee]
- Updated dependencies [1f032e3]
- Updated dependencies [00958ee]
- Updated dependencies [efef393]
  - @nicknisi/pi-shared@0.3.0

## 0.1.0

### Minor Changes

- 9006737: New package: first-party subagent dispatch and fleet. `dispatch` fans out up to 8 hermetic in-process child agents in parallel (per-task prompts, models, tool allowlists, background flag); `fleet` (tool) and `/fleet` (command) inspect live and persisted runs across extensions using the shared runtime. No pi-subagents dependency.
- 29eaae8: TUI surfaces for the platform: dispatch gets live per-task progress (renderCall/renderResult with council-style status trees) plus a background-runs widget; `/fleet` is now an interactive overlay with drill-down run details (text fallback when headless); intercom deliveries render as styled peer-mail cards with an aligned `/intercom` listing; codemode gets renderCall/renderResult with collapsed output, log tree, and error states.
- cacb4cc: Worktree isolation for builder agents. `spawn({ worktree: true })`, dispatch tasks with `worktree: true`, and workflow stages with `worktree: true` run in a detached git worktree (`~/.pi/agent/subagent-worktrees/<runId>`) — writes never touch the caller's tree, mutating tools stay parallel without `allowTreeMutation`, and the full change set (including untracked files, via `git add -A` + `git diff --cached HEAD`) is captured untruncated to `<runId>.patch` beside the run artifact. Merge-back stays central: inspect the patch, apply what you want. Also: bounded child transcripts (last 20 events) on run records, a process-wide child budget (8) under the per-runtime cap, and a `specHash` guard so `resumeFrom` fails loudly when stage definitions changed.
- 73c772e: Worktree isolation for builder agents. `spawn({ worktree: true })`, dispatch tasks with `worktree: true`, and workflow stages with `worktree: true` run in a detached git worktree (`~/.pi/agent/subagent-worktrees/<runId>`) — writes never touch the caller's tree, mutating tools stay parallel without `allowTreeMutation`, and the full change set (including untracked files, via `git add -A` + `git diff --cached HEAD`) is captured untruncated to `<runId>.patch` beside the run artifact. Merge-back stays central: inspect the patch, apply what you want. Also: bounded child transcripts (last 20 events) on run records, a process-wide child budget (8) under the per-runtime cap, and a `specHash` guard so `resumeFrom` fails loudly when stage definitions changed.

### Patch Changes

- cacb4cc: Fleet/runtime hardening: startup GC of run artifacts (7-day retention, removes patches + worktrees too) and reaping of ghost `running` records from dead host processes; `fleet` gains `action: 'cancel'` for live runs; `fleet result` shows worktree handoff and transcript; concurrent `dispatch` calls no longer cross-wire the live progress tree (keyed by toolCallId). Workflow `sharesTree` handoff now lists untracked files and marks 64KB truncation explicitly. Intercom: live-peer receipts poll up to ~3s before settling on `queued` (fixes watch-latency false queued). Repo: the smoke suite is now committed (`scripts/smoke-stack.sh`) with a CI job that runs it when ANTHROPIC_API_KEY is configured.
- Updated dependencies [cacb4cc]
- Updated dependencies [121a19d]
- Updated dependencies [c60bd34]
- Updated dependencies [0aabf31]
- Updated dependencies [0aabf31]
- Updated dependencies [cacb4cc]
- Updated dependencies [73c772e]
  - @nicknisi/pi-shared@0.2.0
