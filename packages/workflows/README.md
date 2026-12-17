# @nicknisi/pi-workflows

The model-facing front door to the first-party workflow engine. One `workflow` tool runs JavaScript workflow scripts that orchestrate subagents over the in-process runtime, replacing the third-party `@quintinshaw/pi-dynamic-workflows` extension. A `/wf` command is the thin human-facing wrapper.

## The platform story

Three pieces compose the workflow platform: `@nicknisi/pi-shared`'s **subagent runtime** (hermetic in-process child sessions), `@nicknisi/pi-shared`'s **`workflow.ts` engine** (declarative multi-stage DAGs with needs/foreach/gates/retries), and **this tool** as the model-facing front door (compiling the model-written script in `node:vm` with injected bindings) that ties them together with the script contract the old third-party engine used. The third-party `@quintinshaw/pi-dynamic-workflows` engine is being evicted — its script contract lives on unchanged here, its built-in pattern library / model tiers / agent-type registry / trigger-word arming do not.

## What it adds

- **`workflow` tool** (model-facing) — actions: `run` (inline JS `script`, `name` of a saved workflow file, or `relaunch` of an earlier run), `list`, `status [runId]`, `stop <runId>`, `pause [runId]`, `resume [runId]`. Runs start in the background and return a `wf-xxxxxxxx` id at once; the result arrives as a message that starts a new turn.
- **Ultracode** — `/ultracode` (or `--ultracode`, or `"ultracode": true` in `~/.pi/agent/configs/workflows.json`) makes the model plan a workflow for every substantive task; the word `ultracode` in a prompt you type opts just that task in. See [Ultracode](#ultracode).
- **`/workflows` command** — live progress view (runs → phases → agents → agent detail). See [Watch a run](#watch-a-run).
- **Saved workflows as commands** — every saved workflow also runs as `/<name> [args]` (unless the name is taken by another command).
- **`/wf` command** (human-facing) — `/wf list | /wf run <name> [argsJson] | /wf relaunch <id> | /wf save <id> [name] | /wf status [id] | /wf stop <id> | /wf pause [id] | /wf resume [id]`.
- **Human gates inside scripts** — `checkpoint(label?)` pauses the run on a confirm dialog (reject/dismiss stops the run); `ask(question, options?)` asks mid-run (select with options, yes/no without, `undefined` when dismissed).
- **Progress bars** - each active run has a compact bar above the prompt, with completed/total agents, active and failed counts, paused/running state, and the latest phase. Bars also appear in `/workflows` and disappear from above the prompt when runs finish.
- **Footer status** — while a run is active the footer shows `wf <name> [running|paused] <last phase> · <done>/<agents>` (or `wf <n> runs` for several).
- **`autoplan` skill** — teaches the model the "autoplan this" trigger: run the saved `autoplan` workflow with args derived from the conversation, then respect the run's decision outcome. Disable with `"skills": ["-skills/autoplan"]` on the package entry.

## The script contract

A workflow script is a JavaScript **statement body** (no imports) with a leading `export const meta = { name, description }` declaration and a trailing `return value`. The body is wrapped in an async function so a top-level `return` compiles; `export const meta =` is rewritten so `node:vm` compiles it (a stranded `export` fails loudly) and `meta.name`/`meta.description` surface in the result.

Injected globals — the exact names the old third-party tool's scripts use, so existing scripts run unchanged:

```js
export const meta = { name: 'research', description: 'parallel research fan-out' };

const questions = ['How does the auth refresh flow work?', 'Where are sessions persisted?'];
const results = await parallel(questions.map((q) => () => agent(q, { label: 'researcher' })));
return { answered: results.length, results };
```

| Global                       | Behavior                                                                                                                                                                                                                                                     |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `agent(prompt, opts)`        | Spawns a hermetic in-process child via the subagent runtime (namespace `workflows`). Returns `res.data ?? res.text ?? null`. Awaited directly, a failure throws `${kind}: ${error}`; inside `parallel()`/`pipeline()` it becomes `null` instead (see below). |
| `parallel(thunks)`           | Runs zero-arg thunks concurrently — pass `() => agent(...)`, not `agent(...)`. A thunk whose `agent()` fails resolves to `null` (and the failure is logged) so one failure doesn't collapse the wave; any other error still fails the run.                   |
| `pipeline(items, ...stages)` | Folds items through stages: each stage maps over the previous stage's outputs in parallel. An item whose agent failed stays `null` and skips later stages, so finish with `.filter(Boolean)`.                                                                |
| `phase(name)`                | Logging marker that also drives the footer status (`wf <name> [state] <phase>`). NOT a budget boundary.                                                                                                                                                      |
| `log(...args)`               | Captured into the result logs.                                                                                                                                                                                                                               |
| `checkpoint(label?)`         | Human gate: suspends the run on a confirm dialog; rejecting throws and stops the run. Without a UI (print/json mode) it is a logged no-op and the run continues. Put it before destructive or expensive steps.                                               |
| `ask(question, options?)`    | Human answer mid-run: a select when `options` are given, a yes/no confirm otherwise; `undefined` when dismissed. Without a UI (print/json mode) it throws — never invent an answer.                                                                          |
| `args`                       | The `args` JSON value passed to `run`.                                                                                                                                                                                                                       |
| `budget`                     | `{ total, spent, remaining }` over the run's token usage. `total` defaults to `Infinity`; `spent` accumulates across `agent()` calls. Read-only.                                                                                                             |
| `cwd`                        | The session working directory.                                                                                                                                                                                                                               |

`agent()` opts: `model` (`'provider/id'`), `tools` (allowlist — default read-only `['read','grep','find','ls']`; pass `['read','bash','edit','write']` for builders), `label` (child agent label), `systemPrompt`, `schema` (validated; parsed JSON lands in `result.data`), `effort` (thinking level), `timeoutMs`, `stallMs` (restart window, below), `maxTurns`, `worktree` (run the child in an isolated git worktree; on settle the change set is captured to a `.patch` and `agent()` returns `{ value, patchPath, runId }` instead of the bare value — opt-in, so non-worktree calls are unchanged), `agentType` (accepted but ignored — no agent-type registry; resolve `systemPrompt` in the script itself).

`agent()` awaits the run's pause gate before every spawn: `pause` lets the in-flight step finish, then holds the run before the next one; `resume` releases it. Pause/resume take a workflow id, or apply to every active run without one. Stopping or timing out a run aborts the gate, so a parked run rejects instead of hanging.

The script executes **in the host process with full Node access**, the same trust boundary as the `bash` tool. `require` is not defined in scripts and dynamic `import()` is unavailable; reach Node modules through the `process` global, e.g. `const fs = process.getBuiltinModule('node:fs')`. `fetch` and other true globals work as usual. Keep the returned value small: summaries, counts, key findings — never raw file dumps.

## Limits

| Limit                                    | Value                                                                                                                                                                                                                                                                                                                                                                     |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Concurrent agents                        | 16 by default, fewer on machines with fewer CPUs. Set `PI_WORKFLOW_MAX_CONCURRENT` (1–256) to change it. Extra agents queue.                                                                                                                                                                                                                                              |
| Agents per run                           | 1,000 — a runaway guard; the next `agent()` throws.                                                                                                                                                                                                                                                                                                                       |
| Items per `parallel()`/`pipeline()` call | 4,096 — a longer list throws instead of silently dropping work.                                                                                                                                                                                                                                                                                                           |
| Stalled agents                           | An agent with no output for 5 minutes (time inside its tool calls excluded) restarts from the same prompt, at most 5 times; then `agent()` fails with `stalled: agent stalled on all 6 attempts`. Set `stallMs` per call or `PI_WORKFLOW_STALL_MS` (0 disables). Files a stalled attempt changed stay changed.                                                            |
| Structured output                        | With `schema`, the agent is told the JSON Schema; an invalid answer is corrected in-session (5 attempts in total) before `agent()` fails with `schema_invalid`.                                                                                                                                                                                                           |
| Prompt-cache sharing                     | Agents in a run that share a prompt prefix (same model, effort, tools, system prompt, schema) read one cache write: when several start together, all but the first wait until the first one's response starts, at most 5 seconds (`PI_WORKFLOW_PREFIX_STAGGER_MS`, 0 disables). A prefix used in the last 4 minutes starts at once. Worktree agents never share a prefix. |

## Ultracode

Two ways to get workflows without writing the script yourself, matching Claude Code:

- **One task:** include the word `ultracode` in a prompt you type (`ultracode: audit every route under src/routes/ for missing auth`). That turn gets an instruction to run the task as a workflow. The keyword counts only in prompts typed in the terminal UI or sent by an RPC client — not in print mode (`pi -p`), slash commands, or text other extensions send.
- **Whole session:** `/ultracode` toggles it (`/ultracode on|off`). While on, the system prompt asks the model to plan and run a workflow for every substantive task (understand → change → verify, one agent per independent item, independent verification of findings) and to skip trivial requests. The footer shows `ultracode`. Start a session with it on with `pi --ultracode`, or make it the default:

```json
// ~/.pi/agent/configs/workflows.json
{ "ultracode": true }
```

Ultracode only changes how the model structures work; it doesn't change your thinking level or model. Every request uses more tokens and takes longer, so turn it off for routine work. Either route activates the `workflow` tool if `tool_search` was keeping it deferred.

## Background runs and relaunch

`run` starts the workflow in the background and returns its id (`wf-xxxxxxxx`) immediately, so the session stays responsive. When the run ends, its result (or error) is delivered as a `workflows:result` message; for model-started runs that message starts a new turn so the model can act on it. Pass `background: false` when a caller needs the value inside the same tool call (for example a codemode script). Without a UI (print mode, which exits when the turn ends) runs default to the foreground. There is no wall-clock cap unless you pass `timeoutMs`. Background runs stop when the session ends, and relaunch when it reopens (see below).

Every run writes `run.json` (script, label, args, working directory, status), `journal.jsonl`, and `journal.sha256` to `~/.pi/agent/workflow-runs/<id>/` (or `$PI_SUBAGENTS_DIR/workflow-runs/`); run dirs older than 7 days are swept. The script, args and replay identity are published together. Only one process can write a run at a time. The journal appends each new result with its start position and a hash of everything that determines the agent's work (prompt, model, tools, system prompt, schema, …). Checksums record the arguments and working directory used for each row. Ordinary workflows can reuse identical agent calls across script and argument edits in the same working directory. Workflows requiring journal evidence must match the original inputs. Before dispatching a changed, failed or missing call, the runner invalidates checksums for that call and every later call, even if the retry stops early. Older runs with a separate `script.js` can still replay matching calls after edits, but unchecked legacy rows cannot serve as required evidence. These checks detect corruption, not deliberate edits to both files.

`run` with `relaunch: '<id>'` (or `/wf relaunch <id>`) re-runs a stopped or failed workflow with the same script and args. Agents replay in start order: each completed agent whose inputs match returns its saved result without running; the first agent that differs, failed, or never finished — and every agent after it — runs again. Pass `script` along with `relaunch` to relaunch an edited version. If publishing a replacement fails, supply both `script` and `args` to retry in the same session without falling back to stale inputs. Keep scripts deterministic (no `Date.now()` or `Math.random()` in prompts; pass timestamps through `args`) so a relaunch starts the same agents in the same order.

### Interrupted runs relaunch themselves

A run cut off by pi quitting, reloading, switching sessions, or crashing relaunches on its own the next time you open the session that started it, in an interactive or RPC session. pi notifies you (`Relaunching 1 workflow interrupted when pi last exited`), and the run keeps its id and shows in `/workflows`.

- **Quit, reload, session switch:** `session_shutdown` stops each running workflow with the `HOST_EXIT` reason. That marks it `interrupted` in `run.json` instead of plain `stopped`, and the handler waits up to 5 s for every run to record it. If the final metadata write fails, the runner tries to save an attempt-specific interruption marker instead. No result message is posted for the cut-off run.
- **Crash:** `run.json` records the owning session and pi's process id. A run still `running` under a process that no longer exists counts as interrupted, unless the runner recorded a separate settlement marker after a failed final `run.json` write. You can still explicitly relaunch that attempt.
- **Relaunch:** the same journal replay as `relaunch`. Finished agents return their saved results; the agent that was cut off runs again from its prompt, and so does everything after it. When it ends, its result arrives as a `Resumed workflow …` message that doesn't start a turn.

Stop is still stop: `workflow stop` and `/wf stop` (or a foreground run's tool call aborted with Esc) end the run for good. Runs only relaunch in the session that started them, never in print mode (`pi -p`), and with no opt-out. The relaunch has no wall-clock cap, even if the original passed `timeoutMs`. If two pi processes open the same session, only one can claim an interrupted attempt. The runner checks the saved attempt again under the writer lock before relaunching.

## Watch a run

Active workflows show a progress bar above the prompt automatically, one line per run:

```text
wf [━━━━━━━━╌╌╌╌] 2/3 done · 1 active · research [running] · Audit · /workflows
```

Green segments are completed agents (including journal replays), red segments are failed agents, and unfilled segments are active or waiting agents. Counts and bars cover **agents discovered so far**, not a predicted percentage of the whole script: the total can grow as later phases spawn agents. Pausing keeps the bar visible; completion, failure, or stopping removes it. No extra configuration is needed.

`/workflows` opens a live view of this session's runs; with a single run it opens that run directly (`/workflows <id>` picks one). Each run shows its phases with agent counts; drill into a phase to see its agents (status, tokens, attempts) and into an agent to read its prompt, error, and result.

| Key           | Action                                                                                             |
| ------------- | -------------------------------------------------------------------------------------------------- |
| `↑` / `↓`     | Select a run, phase, or agent                                                                      |
| `Enter` / `→` | Drill in                                                                                           |
| `Esc` / `←`   | Back out one level (closes at the top)                                                             |
| `j` / `k`     | Scroll the agent detail                                                                            |
| `f`           | Filter a phase's agents: all → running → done → failed                                             |
| `p`           | Pause or resume the run                                                                            |
| `x`           | Stop the selected agent (it becomes `null` in its wave), or the whole run from the run/phase level |
| `r`           | Restart the selected running agent from the same prompt                                            |
| `s`           | Save the run's script as a workflow command                                                        |

Outside the terminal UI, `/workflows` prints the same status as `/wf status`.

## Saved workflows

Plain files. The registry is `ls` — no database, no manifest, no config keys.

- `~/.pi/agent/workflows/*.js` — global.
- `.pi/workflows/*.js` — project-local, **trusted projects only**. Untrusted projects see only global workflows.

Names are bare file stems (`research`, not `research.js`, never a path — `..` and `/` are rejected to prevent escaping the workflows dirs). Global shadows a same-named project workflow. Files are read on demand.

Each saved workflow is also registered as `/<name> [args]` at session start (arguments are parsed as JSON when possible, otherwise passed as a string). A name already used by another command keeps that command; run the workflow with `/wf run <name>` instead. `/reload` picks up new files.

To save a run you liked, press `s` in `/workflows` or run `/wf save <id> [name]`. Without a name you're asked for one and, in a trusted project, whether to save to `.pi/workflows/` (shared with the repo) or `~/.pi/agent/workflows/` (only you). The command is available immediately.

## Runs are visible

Every `agent()` call spawns through `@nicknisi/pi-shared`'s subagent runtime with `artifactsDir` set to `~/.pi/agent/subagent-runs/` (or `$PI_SUBAGENTS_DIR/runs/`), namespace `workflows`, and the owning Pi session recorded. Children use the parent session's model registry and, when a call names no model, its current model (see [subagents](../subagents/README.md#models-children-use-the-parents-registry)). Active children therefore appear in that session's default `fleet` view; settled and machine-wide records remain available through the fleet's explicit `all` scope. `status`/`stop` accept a workflow id (`wf-…`, the whole run) or an agent run id (one child), read from / cancelling via the same runtime's run records — no parallel store. `stop` cancels in-flight spawns through a live `runId → AbortController` registry (mirroring subagents' cascading-cancellation); a run belonging to a different host process is reported as not cancellable from here.

## Migration from `@quintinshaw/pi-dynamic-workflows`

| Old concept                                          | New home                                                                                                                                                                                                                     |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Built-in named patterns (e.g. `research`, `review`)  | Example `.js` files you drop in `~/.pi/agent/workflows/`. No built-in library — the registry is `ls`.                                                                                                                        |
| Model tiers (`fast` / `balanced` / `deep`)           | Explicit `model:` strings passed to `agent(prompt, { model: 'anthropic/claude-haiku-4-5' })`. No tier registry.                                                                                                              |
| `agentType` → tool/systemPrompt resolution           | Resolve `systemPrompt` in the script itself: `agent(prompt, { systemPrompt: 'You are a reviewer…', tools: ['read','grep','bash'] })`. `agentType` is accepted but ignored (logged).                                          |
| Trigger-word arming (the tool activates on keywords) | The model calls the `workflow` tool when intent warrants — no arming, no keyword matching.                                                                                                                                   |
| Phases with per-phase budgets                        | `phase(name)` is a logging marker only. Budget is a single run-level `{ total, spent, remaining }`; per-stage budgets are the `workflow.ts` engine's `tokenBudget` (call `runWorkflow` from `@nicknisi/pi-shared` for that). |
| The third-party engine's script globals              | Unchanged: `args`, `agent`, `parallel`, `pipeline`, `phase`, `log`, `budget`, `cwd`. Existing scripts run as-is.                                                                                                             |

## Recipes

The `examples/` directory ships standalone, copy-and-adapt workflow scripts — the registry is `ls`, so these are code you read and copy, never APIs you import (no index re-exports them). Drop any of them into `~/.pi/agent/workflows/` and run via `/wf run <name>`.

- **`lanes.js`** — N parallel agents editing FILE-DISJOINT lanes of one repo under a hard-rules preamble (each lane owns a fixed file set; no git, no installs; the parent integrates centrally). Use it when a task splits into independent edits that don't overlap on files. Adapt by setting `VERIFY` to your typecheck command and filling the `LANES` array with `{ name, files, brief }` per lane.
- **`gates.js`** — three judge/verify prompt builders returning prompt strings: adversarial refutation (defeats confirmation bias), deep-research coverage (defeats silent source omission), and a 3-way code-review verdict (defeats verdict collapse). Use it when you need a reliable gate inside your own workflow. Adapt by copying the builder whose failure mode you need and calling it from an `agent()` with a JSON schema. Prompt patterns distilled from `@quintinshaw/pi-dynamic-workflows`.
- **`bake-off.js`** — race N models on the SAME task in isolated worktrees (`worktree: true`), then an advisory judge reads each contender's `.patch` and picks a winner. Use it on hard build tasks where a single GLM-5.2-class builder produces decent-but-flawed code; the 2x token cost buys a measurably better hit rate. Adapt by setting `CONTENDERS` to the models to race and passing `task` in `args`; the workflow returns the winner's `patchPath` to apply via `/patches`.
- **`autoplan.js`** — 3 solution candidates in parallel + a Holy Grail pass, an advisor that ranks with a recommendation (curbing Grail ideas that need upstream changes), then the HUMAN decides via `ask()` — recommendation on top, reject-all always offered — and the chosen option gets the full plan write. Ported from osolmaz/pi-workflows' decision-gate demo. Pass `{ problem, scope, constraints }` in `args`, or say "autoplan this" and the bundled `autoplan` skill derives the args from the conversation.
- **`sanity-check.js`** — read-only contribution review: evidence collection, four parallel area reviewers (necessity, duplication, contracts, scope/tests), then a verifier that tries to REFUTE every finding before the keep/simplify/refactor/drop/needs-evidence verdict. Ported from osolmaz/pi-workflows. Pass `{ baseRef }` in `args`.
- **`autoimplement.js`** — implement a supplied plan (never devises one) behind an `ask` plan gate, then a bounded build → verify → review/fix loop where P0/P1 block and the round cap prevents an unbounded fix spiral. Ported from osolmaz/pi-workflows. Pass `{ task, plan, verify }` in `args`.

### `draft-review.js` — review and repair supplied text

Copy `examples/draft-review.js` into `~/.pi/agent/workflows/` (or a trusted project's `.pi/workflows/`). It runs only when requested:

```text
/wf run draft-review {"draft":"Ships soon.","criteria":"Announce the May 1 release at noon UTC.","maxRounds":3}
```

`draft` and `criteria` are required nonblank strings. `maxRounds` counts reviews, including the first (integer 1–5, default 3). Use the `workflow` tool with `name: "draft-review"` and an `args` object for whitespace-sensitive text; `/wf` splits on whitespace. No files are edited. Separate reviewer and editor calls use no tools and receive JSON data, not executable script. Both can use the same model. Include the facts needed for review in the rubric.

The script assigns IDs (`D1`, `D2`, …) in discovery order. Findings with the same description can refer to different quoted passages. An identical description and quote pair cannot open a second finding. The editor gets only `new`, still `open` or `reopened` defects. Every review must recheck **all** prior IDs exactly once, even `fixed` ones, with reasons and literal quotes from the current draft. A previously fixed defect reported open becomes `reopened`. The script checks quote presence, not whether the reasoning is true. Treat all returned text as untrusted.

Read **`outcome`**, not the runner's `completed` status:

- `approved`: explicit reviewer approval, all previous defects verified fixed, no new findings. This isn't human sign-off.
- `exhausted`: the last allowed review still found defects. No unchecked final repair runs.
- `cancelled`: an individual agent was aborted. Stopping the **run** still yields runner status `stopped`, not a recipe result.
- `unverified`: failed agent, incomplete or contradictory review, unsupported evidence, or empty/unchanged revision. Invalid input instead fails execution before spawning.

`rounds` counts attempted reviews; `history` contains only validated snapshots (draft, verdict and defects by round). Rechecks include `originalQuote` to distinguish IDs even if the most recent quotes match. `lastValid` is the latest snapshot or `null`; `draft` may be a newer **unchecked** candidate after interruption or invalid review. `/wf relaunch <id>` reconstructs the history from saved args and journaled responses, rerunning from the first failed or missing call. A successful agent response rejected by the recipe also replays; start a fresh run to retry that review. When a result would exceed the runner's 16,384-character limit, the recipe instead returns counts, `lastValidRound`, journal positions and the final draft if it fits. Open the compact result's `evidenceFile` in the run directory. It contains that attempt's `args.draft` and `journal` array. For each `reviewSeq`, `editSeq` or `failedReviewSeq`, read `result.data` from the matching `seq` (the last valid row for that sequence). Relaunch can replace `run.json` and `journal.jsonl`, but never an earlier evidence file. These files expire with the run directory. Avoid sensitive drafts.

With `meta.requiresJournal: true`, a missing or mismatched journal entry fails the run even when the requirement was declared after an `await`. A result object with `evidenceFile: null` also requests an attempt-specific copy of the input and settled rows. The runner fills in the filename before formatting the result; leave 64 characters free under the output limit.

## Configuration

Embedders can pass options through the factory:

```ts
import workflows from '@nicknisi/pi-workflows';

export default (pi: ExtensionAPI) => workflows(pi, { extensionPaths: () => ['/path/to/guardrail.ts'] });
```

`extensionPaths` (`string[] | (() => string[])`) loads host-controlled extension files into every child `agent()` spawns (same fail-closed guarantees and `ModelRuntime`/`session_start` caveats as `@nicknisi/pi-subagents`). Note that workflow scripts themselves still execute in host-process `node:vm` outside `tool_call` hooks.

## Dependencies

- `@nicknisi/pi-shared` (`workspace:*`) — the subagent runtime and `runWorkflow` engine.
- `typebox` — the tool's parameter schema.
- `@earendil-works/pi-coding-agent` (peer) — the extension API, `getAgentDir`, `CONFIG_DIR_NAME`.

## Tool exposure

`workflow` registers with `exposure: "deferred"` (pi ≥0.99), so it stays out of the system prompt when pi's built-in `tool_search` is active (`"defaultTools": ["+tool_search"]`): the model finds it on demand. Without `tool_search` the extension declares it directly at session start, as before. Older pi ignores the field. It also carries `annotations` (read-only/destructive/open-world hints) for permission extensions.

## Caveats

- The script runs in the host process with full Node access — the same trust boundary as the `bash` tool. Your model, your session.
- `checkpoint`/`ask` need a UI host (the terminal UI or an RPC client, which gets the dialogs through the RPC UI protocol). In print/json mode (no UI) `checkpoint` degrades to a logged no-op — the run continues past it — and `ask` throws, so scripts that require an answer fail loudly instead of inventing one.
- Pause/resume are best-effort for tool-initiated runs: slash commands may queue behind an in-flight turn, so a `pause` issued mid-turn engages at the next `agent()` boundary after it's processed. For a guaranteed human gate, put `checkpoint`/`ask` in the script itself.
- `checkpoint`/`ask` dialogs in a background run can appear while you're typing.
- Relaunch replays results, not side effects: files a completed agent changed stay changed, and a replayed agent doesn't run again. Relaunch works for runs in `~/.pi/agent/workflow-runs/`, including runs from an earlier pi process, and runs in the directory the original run used (recorded in `run.json`), not the relaunching session's; if that directory is gone the relaunch is refused.
- Project-local workflows (`.pi/workflows/`) load only in trusted projects; untrusted projects are limited to global workflows so a cloned repo cannot silently inject orchestration scripts.
- `agent()` cannot spawn children of its own (the ecosystem recursion guard refuses nested orchestration). For dependent multi-stage work where stages spawn, use the `@nicknisi/pi-shared` `runWorkflow` engine directly.
- `stop` cancels only runs spawned by this host process; persisted runs from other hosts show in `status` but are not cancellable here.
