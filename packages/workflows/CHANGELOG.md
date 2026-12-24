# @nicknisi/pi-workflows

## 0.8.4

### Patch Changes

- Updated dependencies [8e4c252]
  - @nicknisi/pi-shared@0.18.1

## 0.8.3

### Patch Changes

- 33c39b3: Load faster in pi: relative imports now name the real `.ts` files, so pi's extension loader no longer probes about 150 missing paths for each import. The compiled `dist/` output still uses `.js`.
- Updated dependencies [37fab68]
- Updated dependencies [75eec04]
- Updated dependencies [33c39b3]
  - @nicknisi/pi-shared@0.18.0

## 0.8.2

### Patch Changes

- Updated dependencies [f977787]
  - @nicknisi/pi-shared@0.17.0

## 0.8.1

### Patch Changes

- Updated dependencies [8cf06f5]
  - @nicknisi/pi-shared@0.16.0

## 0.8.0

### Minor Changes

- ad1670e: Add host-configured child `extensionPaths` (`string[] | (() => string[])`) to `createSubagentRuntime()`, `SubagentsOptions`, and `WorkflowsOptions`, and make child extension loading fail closed.

  - `createSubagentRuntime({ extensionPaths })` resolves host extension paths fresh against the host working directory (before any worktree switch) on every spawn and durable resume (merged ahead of per-spawn `SpawnOptions.extensionPaths`, never stored in `RunRecord.resume`). Throwing resolvers and extension resolution/load failures fail closed as `crashed` without starting the child, and preserve `interrupted` on disk when resuming.
  - `runChild()` now resolves every extension spec via `DefaultPackageManager` and checks `DefaultResourceLoader` extension errors before `createAgentSession()`, failing closed on missing paths, offline uncached remote specs, and broken extensions while supporting symlinked package entries.
  - `subagents(pi, { extensionPaths })` and `workflows(pi, { extensionPaths })` forward the option to their shared subagent runtime, and `subagents` strips any legacy persisted `resume.extensionPaths` when resuming interrupted runs.

### Patch Changes

- Updated dependencies [ad1670e]
  - @nicknisi/pi-shared@0.15.0

## 0.7.8

### Patch Changes

- Updated dependencies [c8f5bc1]
  - @nicknisi/pi-shared@0.14.0

## 0.7.7

### Patch Changes

- 51af509: Count side model calls in the session's cost. On pi 1.8+, subagent, workflow and council runs, plus the model calls behind answer, session-name, heads-up, btw, recap, handoff and the goal evaluator, record their usage with `pi.appendUsage()`, so pi's footer cost and `/session` stats include them. Older pi is unaffected. shared adds `recordUsage()` and an `appendUsage` option on `createSubagentRuntime`.
- Updated dependencies [51af509]
- Updated dependencies [7f8fc08]
  - @nicknisi/pi-shared@0.13.0

## 0.7.6

### Patch Changes

- Updated dependencies [3f237a6]
  - @nicknisi/pi-shared@0.12.0

## 0.7.5

### Patch Changes

- 6bfdb8e: Workflow scripts no longer run a second, unattended time when they start (which repeated side effects, skipped checkpoints, and could freeze pi on a retry loop); `meta` is now read from its initializer alone. Relaunched runs now work in the directory the original run used, and the tool description and README now say plainly that `checkpoint` is skipped without a UI and that Node modules come from `process.getBuiltinModule`.
- Updated dependencies [6bfdb8e]
  - @nicknisi/pi-shared@0.11.1

## 0.7.4

### Patch Changes

- 760fe48: Stop loading a second copy of pi at startup. pi loads pi-shared with a native import that can't see pi's module aliases, so pi-shared's own pi imports pulled a separate pi from disk (about 0.4s and 100MB per session, with its own keybindings and version). pi-shared no longer imports pi at runtime: subagents, workflows and llm-council hand it the running pi through the new `bindPiSdk()`, and unbound callers import pi lazily on first use.

  Breaking for direct pi-shared users: `SearchableSelectList` is no longer exported (it is now internal to pi-subagents, its only user), the unused `columns()` helper is gone, and `resolveContainedAgentResource()` now takes the agent dir as its first argument.

- Updated dependencies [760fe48]
  - @nicknisi/pi-shared@0.11.0

## 0.7.3

### Patch Changes

- Updated dependencies [9ec3ab2]
  - @nicknisi/pi-shared@0.10.1

## 0.7.2

### Patch Changes

- e434bdb: Ship `CHANGELOG.md` in the npm package so pi 1.5 can show what changed under "Extension Updates" after `pi update`.

## 0.7.1

### Patch Changes

- Updated dependencies [fcb686c]
  - @nicknisi/pi-shared@0.10.0

## 0.7.0

### Minor Changes

- 15eea14: Show live workflow progress bars above the prompt and in /workflows, with agent counts, failures, pause state, and the latest phase.

## 0.6.0

### Minor Changes

- 15ddcd3: Workflows cut off by pi quitting, reloading, switching sessions, or crashing relaunch on their own when you reopen the session that started them. Finished agents replay from the journal; only the agent that was cut off, and those after it, run again. The result arrives as a `Resumed workflow …` message. `run.json` now records the owning session and pi's process id, and a stop caused by the session ending is marked `interrupted` rather than plain `stopped`. `workflow stop` still stops for good.

  shared: export `pidAlive(pid)`.

### Patch Changes

- Updated dependencies [a9f4d1a]
- Updated dependencies [15ddcd3]
  - @nicknisi/pi-shared@0.9.0

## 0.5.2

### Patch Changes

- Updated dependencies [245ee0f]
  - @nicknisi/pi-shared@0.8.1

## 0.5.1

### Patch Changes

- Updated dependencies [7801bfc]
  - @nicknisi/pi-shared@0.8.0

## 0.5.0

### Minor Changes

- 8fb5308: Workflow runs now start in the background with a `wf-` id and deliver their result as a message when they finish; there's no 30-minute cap anymore (pass `background: false` to wait inside the tool call). Each run keeps a journal, so `relaunch` (or `/wf relaunch <id>`) replays completed agents and re-runs only failed, changed, or unfinished ones and those after them. Status, stop, pause, and resume accept a workflow id.
- 79ab2c6: Workflow agents that stop producing output for 5 minutes (tool time excluded) restart from the same prompt, up to 5 times. Agents with a `schema` are now told the JSON Schema, and an invalid answer is corrected in the same session before failing. The shared runtime gains `stallMs` and a `stalled` failure kind.
- db67986: Workflows run up to 16 agents at once by default (fewer on small machines; `PI_WORKFLOW_MAX_CONCURRENT` sets 1–256). A failed `agent()` inside `parallel()`/`pipeline()` now becomes `null` instead of failing the whole wave, and runs are capped at 1,000 agents and 4,096 items per call.
- 3093f0a: Add ultracode: `/ultracode` (or `pi --ultracode`, or `"ultracode": true` in `~/.pi/agent/configs/workflows.json`) asks the model to plan a workflow for every substantive task, and the word `ultracode` in a prompt you type runs just that task as a workflow.
- d445da7: Add `/workflows`, a live progress view of workflow runs (phases, agents, prompts, results) with pause, stop, per-agent stop and restart, and save. Saved workflows now also run as `/<name>`, and `/wf save <id> [name]` saves a run's script as one.

### Patch Changes

- 01de359: Fan-outs share one prompt-cache write: matching workflow agents that start together wait (at most 5 seconds) for the first one's response to start, so they read its cached prefix instead of each writing their own. The shared runtime gains an `onResponseStart` callback.
- Updated dependencies [c22cede]
- Updated dependencies [01de359]
- Updated dependencies [79ab2c6]
- Updated dependencies [db67986]
  - @nicknisi/pi-shared@0.7.0

## 0.4.0

### Minor Changes

- b67617e: Adopt pi 1.x tool metadata. Rarely used tools (`list_agent_runs`, `read_agent_url`, `ast_search`, `ast_rewrite`, `codesearch`, `codefetch`, `llm_council`, `fleet`, `workflow`) register as `deferred`, so they stay out of the system prompt when the built-in `tool_search` is on; without it they are declared directly as before (new `declareUnlessSearchable` helper in pi-shared). Every tool in these packages gains `annotations` for permission extensions (worst-case hints for `dispatch` and `workflow`), and `list_agent_runs` returns `structuredContent` for codemode scripts.
- 17c4f48: Subagent children now use the parent session's model registry: providers registered at runtime (such as a Cloudflare AI Gateway provider) carry over with their auth and headers. A task with no model runs on the parent's current model. New `parent` option on `createSubagentRuntime`; llm-council members get the same registry.

  New `PI_SUBAGENTS_DIR` env var moves every file the subagent runtime writes (run records, patches, worktrees, session mirrors, workflow runs) under one root, and agent-urls reads run records from there. Unset, paths are unchanged.

### Patch Changes

- Updated dependencies [b67617e]
- Updated dependencies [b67617e]
- Updated dependencies [b67617e]
- Updated dependencies [17c4f48]
  - @nicknisi/pi-shared@0.6.0

## 0.3.3

### Patch Changes

- 561fad7: Declare `typebox` as a `"*"` peer dependency instead of a direct dependency so pi's host-provided copy is used (fixes the extension loader warning about duplicate runtime modules).
- Updated dependencies [561fad7]
  - @nicknisi/pi-shared@0.5.2

## 0.3.2

### Patch Changes

- 5110593: Consolidate orchestration guidance into tool descriptions instead of duplicating it in global prompt guidelines. Clarify output contracts, parallel callbacks, shared-tree serialization, and workflow agent return values without changing execution behavior.

## 0.3.1

### Patch Changes

- fb2c012: `autoplan.js`: an off-list answer at the decision gate no longer silently resolves to the advisor's recommendation. The run returns `decided: false` with the custom text so it can be re-mined, matching the "the human is the gate" design.

## 0.3.0

### Minor Changes

- e68a84f: Human-steerable runs: session-scoped `pause`/`resume` (tool actions and `/wf pause|resume`) hold a run before its next `agent()` spawn; new script globals `checkpoint(label?)` (confirm-gated pause; reject stops the run) and `ask(question, options?)` (select/confirm mid-run); the footer status now tracks `phase()` markers. Adds three examples ported from osolmaz/pi-workflows: `autoplan.js`, `sanity-check.js`, `autoimplement.js`.

### Patch Changes

- fd87186: `autoplan.js`: the human is now the decision gate — the advisor only recommends, and `ask()` presents the options (recommendation first, reject-all always offered) matching the osolmaz demo. Bundled `autoplan` skill so "autoplan this" triggers the workflow with conversation-derived args. Fixes `files` so `examples/` and `skills/` actually publish to npm.

## 0.2.2

### Patch Changes

- Updated dependencies [7c6a68d]
  - @nicknisi/pi-shared@0.5.1

## 0.2.1

### Patch Changes

- 4fff6f8: Scope the default fleet command, shortcut, tool list, and footer indicator to active subagents owned by the current Pi session, with explicit `all` access to persisted machine-wide history. Propagate owner-session metadata through codemode and workflows without enabling session mirrors. Add a global statusline `hiddenStatuses` denylist for suppressing extension-provided footer segments.
- Updated dependencies [4fff6f8]
  - @nicknisi/pi-shared@0.5.0

## 0.2.0

### Minor Changes

- 24e0892: Examples + patterns layer: three standalone workflow scripts in `examples/` (copy-and-adapt — the registry is `ls`, no index re-exports them) plus a README Recipes section. `lanes.js` ports the parallel file-disjoint editing pattern under a hard-rules preamble. `gates.js` distills three judge/verify prompt builders from `@quintinshaw/pi-dynamic-workflows` (adversarial refutation, deep-research coverage, 3-way code-review verdict) as plain documented functions. `bake-off.js` races N models on one task in isolated worktrees and an advisory judge picks the winner. To support bake-off, `agent()` gained a `worktree: true` opt (forwarded to the subagent runtime's isolated-worktree spawn; the `.patch` path is surfaced via an opt-in `{ value, patchPath, runId }` return — non-worktree calls are unchanged) and `engine.ts` exports a `compileScript` for spawn-free compile + `meta` reads, used by the new `examples.test.ts` smoke test.
- efdd33f: New package: the model-facing front door to the first-party workflow engine. One `workflow` tool (actions: run / list / status / stop) compiles a JS workflow script in `node:vm` with injected globals — `agent`, `parallel`, `pipeline`, `phase`, `log`, `args`, `budget`, `cwd` — the exact contract the third-party `@quintinshaw/pi-dynamic-workflows` scripts use, so existing scripts run unchanged. Saved workflows are plain files in `~/.pi/agent/workflows/*.js` (global) and `.pi/workflows/*.js` (project, trusted only) — the registry is `ls`. Runs spawn through `@nicknisi/pi-shared`'s subagent runtime (namespace `workflows`), so children appear in the `fleet` radar; `status`/`stop` read from / cancel via the same runtime's run records. A `/wf` command is the thin human wrapper. Replaces the third-party engine.

### Patch Changes

- Updated dependencies [9cd49ce]
  - @nicknisi/pi-shared@0.4.0
