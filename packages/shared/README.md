# @nicknisi/pi-shared

Shared helper library for the extensions in this monorepo. It is not a pi extension itself — it exports no default extension entry, adds no commands, tools, keybindings, widgets, or events, and installing it into pi directly does nothing. Other packages depend on it via `"@nicknisi/pi-shared": "workspace:*"` and import from it like any library.

It exists to centralize things that several extensions were duplicating: a set of TUI utilities (gradient text, an ANSI-stripping render probe, escape-sequence sanitization, render dispatch) and an in-process subagent runtime for spawning focused child agent sessions.

## Exports

`index.ts` re-exports everything from `tui-utils.ts`, `subagents.ts`, `subagents-dir.ts` (`PI_SUBAGENTS_DIR` paths), `workflow.ts` (`runWorkflow`), `patches.ts` (`parseUnifiedDiff` for worktree patch handoffs), and `tools.ts` (`declareUnlessSearchable`).

### Optional side models (`side-model.ts`)

```ts
import { selectSideModel } from '@nicknisi/pi-shared';
const model = await selectSideModel(ctx, ['anthropic/claude-haiku-4-5'], signal);
```

`selectSideModel(ctx, preferences: readonly string[], signal?: AbortSignal)` returns a chat model or `undefined`. `ctx` needs only `model` and `modelRegistry`. Preferences are exact `provider/model-id` strings (IDs may contain slashes); malformed entries are skipped. Each preference uses provider-scoped async `getAvailableOfType('chat', provider, { signal })` to check working credentials, not just catalog presence. Lookup failures continue to the next preference. If none is usable, the helper reads `ctx.model` **at fallback time**; no current model means `undefined`. An abort returns `undefined`, never the session fallback. With no preferences it does no provider checks. Older supported hosts without `getAvailableOfType()` use `find()` plus an `ok` result from `getApiKeyAndHeaders()` instead, including OAuth/header-based auth. Cancellation is checked after that auth lookup too.

`withSessionFallback(ctx, model, run, { signal?, onFallback? })` runs `run(model)` and, if it throws, retries once with `run(ctx.model)`. Use it around the request for a model chosen by `selectSideModel`: selection only proves the model exists with credentials, while this covers models that fail at request time (deprecated/410, outage, quota). `run` must throw on provider errors, including `stopReason: 'error'` replies. No retry happens after an abort, without a session model, or when the failed model already is the session model. `onFallback(error, fallback)` fires before the retry so callers can warn.

`recordUsage(pi, kind, message)` adds a side request's usage (the reply's `usage`, attributed to `responseModel ?? model`) to the session's cost and stats with `pi.appendUsage()`. Call it right after each request, including failed ones, since they can still bill. It skips replies with no tokens or cost, does nothing on pi < 1.8 (no `appendUsage`), and never throws, because a session replaced mid-request makes `pi` stale.

There is no cache or sticky fallback. Selection does not make requests or retry request failures: callers retain their existing request/auth handling. This policy is for optional side calls, not explicit workflow or subagent model choices.

### TUI utilities (`tui-utils.ts`)

```ts
import {
  formatDirectory,
  gradientText,
  sanitizeTerminalLabel,
  // ...
} from '@nicknisi/pi-shared';
```

Self-contained patterns, adapted from a pi dashboard extension:

| Export                                | What it does                                                                                                                                                                                |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gradientText(text, phase, palette?)` | Per-character truecolor gradient. `phase` shifts the gradient (use `rowIndex * k` to stagger multi-line art). Spaces pass through uncolored.                                                |
| `sampleGradient(position, palette?)`  | Sample a wrapping gradient at `position` (0..1, wraps modulo 1); adjacent palette stops are linearly interpolated.                                                                          |
| `DEFAULT_PALETTE`, `RESET`            | Default blue-leaning 6-stop RGB palette; ANSI reset code.                                                                                                                                   |
| `sanitizeTerminalLabel(text)`         | Strip OSC, CSI, other escape sequences, and C0/C1 control chars from user-controllable strings before rendering (prevents escape injection and layout breakage).                            |
| `formatDirectory(cwd)`                | Collapse `$HOME` to `~` for display, then sanitize.                                                                                                                                         |
| `renderedText(node, width = 200)`     | Render a node to a throwaway 200-wide buffer and strip ANSI — introspect a component whose API only exposes `render(width)`. Returns `""` if `render` throws.                               |
| `createRenderDispatcher()`            | Reassignable render thunk so event sources can trigger redraws without knowing which surface is bound. `bind(tui)` points `requestRender()` at `tui.requestRender()`; `unbind()` clears it. |

Shared structural types: `RenderableNode` (`children?`, `invalidate()`, `render(width)`), `RenderDispatcher`. These are subsets of pi's own `RenderableNode` and are structurally compatible with `@earendil-works/pi-coding-agent` components.

### Subagents (`subagents.ts`)

```ts
import { createSubagentRuntime } from '@nicknisi/pi-shared';
```

In-process subagent runtime: spawn focused child agent sessions through pi's SDK (`createAgentSession`) — no subprocesses, no dependency on pi-subagents. Because pi's extension loader aliases `@earendil-works/*` imports to the running host, children are always version-matched to the pi that loaded the extension.

```ts
const subagents = createSubagentRuntime({ namespace: 'my-extension' });

const result = await subagents.spawn({
  model: 'anthropic/claude-haiku-4-5', // optional; pi default resolution when omitted
  prompt: 'Review src/auth.ts for …',
  tools: ['read', 'grep'], // allowlist; [] = none; omit = pi defaults
  systemPrompt: 'You are a security reviewer.', // appended to pi's default prompt
  outputSchema: MySchema, // optional TypeBox schema for the final message
  onUsage: (usage) => updateDisplay(usage.totalTokens), // cumulative after each response
  onSupervisorRequest: async ({ message }) => 'supervisor reply',
});

if (result.ok) {
  result.text; // final assistant message (last message only, never a concatenation)
  result.data; // parsed + validated output, when outputSchema was given
  result.usage; // { inputTokens, outputTokens, totalTokens, cost? }
} else {
  result.kind; // 'crashed' | 'empty' | 'schema_invalid' | 'aborted' | 'stalled' | 'verification_failed'
}
```

Design rules baked in:

- **Hermetic children.** No user extensions, skills, prompt templates, themes, or context files load into a child unless explicitly requested (`extensionPaths`, `skillPaths`, `includeContextFiles`). A configured pi-subagents install never leaks in.
- **Tool scoping by construction.** A child gets exactly the allowlisted built-ins plus the supervisor tool when requested. No spawn capability exists as a tool, so children cannot spawn children.
- **Never rejects.** `spawn()` (and `spawnDetached().done`) resolves a discriminated union — setup errors (loader, session, model runtime) settle as `kind: 'crashed'` too, and setup failures are recorded when storage is available. `schema_invalid` (unparseable/invalid JSON) is deliberately distinct from a schema-valid answer whose _content_ reports failure — engines with retry loops key off that distinction.
- **The supervisor channel is a closure.** `onSupervisorRequest` registers a `<namespace>_contact_supervisor` tool in the child wired straight to the parent handler — no filesystem protocol, no polling.
- **Ecosystem recursion guard, honored not namespaced.** Spawning is refused when `PI_SUBAGENT_DEPTH` / `PI_SUBAGENT_CHILD` are set (i.e. your extension is itself running inside a pi-subagents child).
- **Live usage.** `onUsage` receives cumulative input, output, total-token, and optional cost data after each completed assistant response. The current total is also mirrored onto the live `RunRecord`, so registry-backed views can display token burn before the run settles. Observer errors never fail the child.
- **Run registry + background.** `listRuns()` returns recent runs (newest first, capped at 200); `activeCount()` reports in-flight spawns. `spawnDetached()` launches without awaiting, returning `{ runId, done }` for background work. Concurrency is capped per runtime (`maxConcurrent`, default 4) AND process-wide per module instance (`GLOBAL_MAX_CHILDREN = 8`), which covers the realistic stacking case — a workflow nesting further spawns. pi's loader gives every extension its own evaluated copy of this module, so a _cross-extension_ limiter is impossible without a file lock (overkill) — size each runtime accordingly.
- **Worktree isolation.** `spawn({ worktree: true })` starts detached at the original HEAD. The handoff uses a temporary Git index to capture the full final delta from that pinned commit, including commits, staged and unstaged files, new files and binary data. It checks checkout identity and registration around capture and before reuse. `RunRecord.worktree` includes the path, repo root, starting commit, identity, patch path and changed-file count. Failed capture is not a clean checkout. Safe partial work is retained on interruption. Cancellation and failed setup remove only a positively identified clean checkout at the original HEAD. If launch authorization lapses, the runtime retains the checkout without running Git for capture or cleanup. Dirty or uncertain checkouts are retained even after a patch was captured. Integration stays manual.
- **Optional verification.** A host may supply `resolveVerification(name, cwd)` to `createSubagentRuntime` and a named `verification` on a worktree spawn with explicit bash access and artifact storage. Return a fixed trusted command only when the current parent grants and workspace permit it, otherwise undefined. The runtime checks authorization again around the check. The child must have active built-in bash. The runtime must persist a `verificationPending` guard before launching a foreground check. The check gets at most 60 seconds and cannot extend the child deadline. On POSIX a host pipe also stops the check group on host loss. A forced stop or a host lost during a check blocks automatic reuse; inspect for remaining writers and recover the checkout manually. Never use untrusted command text. The result and record carry `verification` with the name, command outcome, original base, SHA-256 hashes and export verdict. Requested checks without a passing unchanged patch return `verification_failed`; previously saved work is not silently applied. `compareHandoff(trustedRoot, verification)` compares Git state, not environment or test quality, and never runs the saved check.
- **Storage receipts.** Supply `onStorageWarning(message)` for known issues before inference. Check `storage.report` (saved, partial, unavailable, disabled), `storage.transcript` (saved, unavailable, disabled) and `storage.patch` (saved, empty, unavailable when applicable) independently of execution. A run with no usable session directory can return a result in memory without promising resume. Existing transcripts are never replaced with fresh runs on read errors.
- **Persisted run artifacts.** With `artifactsDir` on `createSubagentRuntime`, every run persists its record (status, timing, usage, bounded output, last-20-events transcript, worktree handoff, and `ownerSession` when supplied) to `<dir>/<namespace>/<runId>.json` on each status transition and usage update. The on-disk root supports the cross-extension fleet view because it is shared across pi's isolated modules. `readRunArtifacts(rootDir)` reads records across namespaces. `sweepRunArtifactsOnce(rootDir)` (call at extension init) garbage-collects records and patches older than 7 days once the checkout is gone. It also reaps ghost `running`/`queued` records whose `hostPid` belongs to a dead process. Eligible durable runs are marked `interrupted` and keep their worktrees. Other dead-host runs are marked `aborted` and keep their checkouts for recovery. Startup never deletes surviving checkouts: the host lacks current project authorization and a prior export does not cover subsequent edits. Pass `{ recovery: false }` to `readRunArtifacts` for polling without verifying recovery files. For session startup, pass `{ recovery: false, resumeOwner: sessionFile }` to scan beyond the normal 500-file limit and return only that owner's interrupted resumable runs. A record owned by another live pi process is left alone.
- **Standard pi session per run.** `spawn({ ownerSession })` records ownership on `RunRecord.ownerSession` without enabling a session file. `spawn({ parentSession })` uses the same path as the owner and ALSO gives the child a persisted `SessionManager` in the default sessions dir (instead of an in-memory one), with the header's `parentSession` linked to the owning session. pi appends to it as the child runs, so runs are inspectable with pi's native `/resume`, `/tree`, and `--fork`, and the transcript survives a host crash. The path is recorded on `RunRecord.sessionFile` once pi writes it (at the child's first reply; a run that never replied has none). Additive: the bespoke `.json` artifact is still written and is what `readRunArtifacts`/fleet read. Opt-in: without `parentSession` the child session stays in memory, so other shared-runtime consumers are unaffected.
- **Conversation forking.** `spawn({ fork: true })` starts the child from a copy of the parent session's active `/tree` branch instead of an empty transcript (via `SessionManager.forkFrom` + `branch(leafId)` when `parentSession` is persisted on disk, or `SessionManager.inMemory` with the parent's branch entries in memory-only hosts). Parent messages are excluded from the child's returned answer and usage/cost accounting, and `fork: true` composes with `worktree: true` and durable `HOST_EXIT` resume. Fails closed (`kind: 'crashed'`) when no parent session is available.
- **Durable runs.** A `parentSession` run without `outputSchema`/`onSupervisorRequest` (closures can't be persisted) also stores its serializable spawn options on `RunRecord.resume`, with the parent's model pinned when none was given. Abort it with `controller.abort(HOST_EXIT)` (the host is exiting, not cancelling) and it settles `aborted` with `RunRecord.interrupted = true`, keeping its worktree; after a hard exit the startup sweep requires either a run still awaiting its first reply or a matching transcript checkpoint, and verification must not be in progress. `runtime.resumeDetached(record, { signal?, onUsage? })` continues an interrupted run under the same runId. It reopens the session file, reuses the worktree, and prompts the child to continue from where it stopped; a fresh run without a reply or tool activity can restart from its prompt. A host that never saved a report can still execute a fresh child without durable recovery. Once a resumable report exists, the runtime must persist admission before inference so an older receipt cannot trigger duplicate execution. It fails (`crashed`) when the record has no `resume` or its working directory is gone. A per-run filesystem lease excludes other writers. Before the first resumed request the runtime checks the current tool definitions (input and output schemas), selection, skill files and effective prompt against the saved contract. The original bytes must match the checkpoint, and the staged continuation must match the SDK entries. The runtime appends only the new continuation, then checks the saved bytes again. A conflicting native append is preserved and requires manual recovery. Older transcripts without a checkpoint or contract and worktrees without verifiable identity need manual recovery. The caller decides when to resume: `@nicknisi/pi-subagents` does it on `session_start` for runs its session owns.
- **Timeout/abort/budgets.** `timeoutMs` (default 15 min, `0` disables) and `signal` both map to `session.abort()`; `maxTurns` / `maxToolCalls` abort the child when exceeded. All three produce `kind: 'aborted'` with a reason-specific error.
- **Child extensions.** Children are hermetic, but an extension can register an inline factory with `childExtensions().set(name, factory)`; every child loads the registered factories (pi-fast uses this so children follow `/fast`). The registry is process-global, so it works across extensions that each load their own copy of this package.
- **Host-configured child extensions.** Pass `extensionPaths: string[] | (() => string[])` to `createSubagentRuntime` to load extension files into every child spawned or resumed through that runtime (resolved against the host working directory before any worktree switch, merged ahead of per-spawn `SpawnOptions.extensionPaths`, and never stored in `RunRecord.resume`). A function is called fresh on each spawn and resume. Both resolver throws and extension resolution/load errors (including missing paths, offline uncached remote specs, and `DefaultResourceLoader` errors) fail closed (`kind: 'crashed'`, never starting an unguarded child; on resume, `RunRecord.interrupted`, the transcript, and the worktree stay intact on disk so reopening after repairing the guardrail still resumes the run). Note two Pi runtime caveats for extensions loaded into children: (1) children share the parent's `ModelRuntime`, so a child extension that calls `pi.registerVirtualModel()` or `pi.registerProvider()` overwrites the parent's registration and outlives `session.dispose()` with a stale context; (2) children do not call `bindExtensions()` or emit `session_shutdown`, so extensions loaded into children must set up in their factory body rather than on `session_start`.
- **Response start.** `onResponseStart` fires once when the child's first model response starts arriving (callers use it to stagger siblings that share a prompt-cache prefix).
- **Stall watchdog.** `stallMs` (default off) aborts a child that produces no output for that long, with `kind: 'stalled'`. Time inside the child's own tool calls doesn't count, so a long test run isn't a stall.
- **Structured output.** With `outputSchema`, the child's system prompt gets the JSON Schema and an instruction to answer with only matching JSON. A non-empty answer that fails validation is corrected in the same session (up to 5 attempts in total) before the run settles as `schema_invalid`.

- **Parent model registry.** Pass `parent: () => ctx` (the latest `ExtensionContext`, read at each spawn) to `createSubagentRuntime` and children share the parent session's model runtime, so providers registered at runtime (`pi.registerProvider`) carry over with their auth and headers. A spawn with no `model` then defaults to the parent's current model; an explicit `model` resolves against the same registry. pi has no public accessor for a registry's runtime, so `parentModelRuntime(registry)` reads `ModelRegistry`'s private `runtime` field (checked on pi-coding-agent 0.84, 0.87 and 1.1) and, if it's gone, replays the parent's runtime-registered providers into a fresh runtime (losing runtime `--api-key` keys and host credential stores). If `parent` is configured but returns nothing or throws (a stale context), the spawn fails closed with kind `crashed` instead of falling back to the user's default provider. Without `parent`, models resolve from a fresh `ModelRuntime.create()` as before.
- **Session cost.** Pass `appendUsage: (record) => pi.appendUsage?.(record)` to `createSubagentRuntime` and each run, when it settles, adds one usage record per provider/model (`kind: 'subagent'`, `note: '<namespace>: <agent>'`) to the parent session, so pi's footer cost and `/session` stats count it (pi >= 1.8). Only messages from this attempt count, so a resumed run doesn't repeat its first attempt. A throwing callback (stale `pi` after the session was replaced) is ignored, and that run's usage goes unrecorded.
- **`PI_SUBAGENTS_DIR`.** `subagentsDir(leaf)` returns `<$PI_SUBAGENTS_DIR>/<leaf>` when the env var is set, else `undefined` (keep your default). The runtime uses it for worktrees (`worktrees`), run sessions (`sessions`) and workflow run dirs (`workflow-runs`); extensions use it for `runs` (their `artifactsDir`) and `patches`. Read at call time.

Also exported: `resolveContainedAgentResource(agentDir, kind, name, leaf)` — containment-checked resolution of a bare name under `agentDir` (`~/.pi/agent/extensions/<name>/<leaf>` etc.) for untrusted config input; returns `null` for anything with path separators or `..`. And `sweepRunArtifacts(rootDir, { now?, retentionMs? })` for direct GC control (returns `{ deleted, reaped }`).

**Bind the running pi.** pi loads this package with a native import, which can't see pi's module aliases, so the package never imports pi at runtime (doing so loaded a second copy of pi from disk: about 0.4s and 100MB per session, with its own keybindings and version). Extensions that use the runtime call `bindPiSdk(piSdk)` with `import * as piSdk from '@earendil-works/pi-coding-agent'`, which is the running pi. Unbound callers (tests, non-pi consumers) import pi lazily on first spawn.

Non-goal: crash isolation — children share the parent's event loop and memory (a pathological child can hurt the host session). Orchestration lives in `workflow.ts` (below).

### Workflow engine (`workflow.ts`)

```ts
import { runWorkflow } from '@nicknisi/pi-shared';
```

Declarative multi-stage workflows over a `SubagentRuntime`. A workflow is a list of stages with explicit (`needs`) or implicit (linear chain — each stage depends on the previously declared one) dependencies; the engine schedules them over the runtime and resolves a `WorkflowResult` (never rejects).

```ts
const result = await runWorkflow(
  {
    name: 'review-pipeline',
    concurrency: 4, // scheduler cap; default 4
    tokenBudget: 500_000, // stop starting new stages once exceeded
    stages: [
      { id: 'scout', needs: [], agent: 'scout', prompt: 'Map the auth module…' },
      {
        id: 'reviewers',
        needs: ['scout'],
        foreach: ['correctness', 'tests', 'simplicity'], // one spawn per item
        prompt: (ctx, lens) => `Review as ${lens}. Context: ${(ctx.results.scout as any)?.output}`,
        gate: (outcome) => (outcome.output.length > 200 ? true : { revise: 'Too thin — be specific.' }),
      },
      {
        id: 'fix',
        needs: ['reviewers'],
        sharesTree: true, // declares it edits the shared working tree
        tools: ['read', 'edit', 'bash'],
        prompt: (ctx) => `Apply the feedback. Diff so far:\n${ctx.treeDiffs['fix'] ?? ''}`,
      },
    ],
  },
  runtime,
  { cwd: process.cwd(), resumeFrom: previousRunDir },
);
```

Full stage schema: `{ id, agent?, prompt (string | (ctx, item?, index?) => string), model?, tools?, systemPrompt?, outputSchema?, needs?, sharesTree?, worktree?, foreach?, gate?, maxGateAttempts?, retries?, maxTurns?, maxToolCalls?, timeoutMs? }`. `sharesTree` and `worktree` are mutually exclusive (validated up front): sharesTree = edit the caller's tree with resource exclusion; worktree = isolated worktree per spawn with patch handoff. `resumeFrom` is content-addressed: each stage artifact carries a per-stage key (sha256 over the stage's resolved prompt, model, tools, systemPrompt, outputSchema, needs, retries, maxTurns, maxToolCalls, timeoutMs, foreach shape, hasGate, sharesTree, worktree — function-valued prompts hash via `.toString()`, so edits to prompt closures ARE covered — plus the content keys of its upstream `needs` stages, Merkle-style), and `status.json` carries a `stageKeys` map plus a whole-spec `specHash` (back-compat). Resume replays a previously-ok stage ONLY if its key still matches — an unchanged prefix replays free; a changed stage re-runs itself and (via upstream chaining) everything downstream. Old runDirs without `stageKeys` fall back to the whole-spec `specHash`. `prompt`/`gate` receive a `StageContext`: `results` (typed outcomes of completed stages), `treeDiffs`, `cwd`, `runDir`. `tools` defaults to read-only (`['read', 'grep', 'find', 'ls']`) when omitted — a stage that edits files or runs bash must pass `tools` explicitly.

Semantics:

- **Two-channel handoff.** (1) Typed results flow via `ctx.results`. (2) When a `sharesTree` stage completes ok in a git repo, its bounded (64KB) `git diff HEAD` snapshot flows to dependents via `ctx.treeDiffs[stageId]`.
- **Resource exclusion.** A `sharesTree` stage never runs concurrently with ANY other stage: while one is queued the scheduler pauses new starts and waits for the running set to drain. Non-tree stages overlap freely up to `concurrency`. Conservative by design — declare `sharesTree` on anything that reads or writes the working tree.
- **Failure containment.** A failed dependency transitively skips dependents (`kind: 'skipped'`). An exhausted `tokenBudget` skips unstarted stages (`kind: 'budget_exceeded'`). Workflow `ok` = every stage ok.
- **`foreach`.** Static array or `{ from: stageId, pick? }` resolving items from a dependency's ok outcome (`pick` defaults to the outcome's `data`). Each item is an independent spawn counting individually against concurrency; the stage outcome's `output` is the JSON array of per-item outputs (`data` is the array of validated per-item data when `outputSchema` is set). One failed item fails the stage.
- **`gate` — the vacuous-pass defense.** Runs on each ok outcome; `{ revise: feedback }` re-spawns with the feedback appended (up to `maxGateAttempts`, default 2), exhaustion or a gate exception fails the stage as `gate_failed`. The engine treats runtime `empty` outcomes as failures; use gates to enforce real content contracts ("PASS with no findings" is not a pass).
- **`retries`.** Re-spawns on `crashed`/`empty` only — `aborted` and `schema_invalid` fail immediately.
- **Control artifacts + resume.** Every run writes `status.json` (with a `stageKeys` map + whole-spec `specHash`) and `stages/<id>.json` (outcome + treeDiff + per-stage `contentKey`) under its runDir — default `<agentDir>/workflow-runs/<name>-<timestamp>` — enabling `resumeFrom` to replay previously-ok stages whose content key still matches and reload their outcomes (and tree diffs) from disk. A `resume_summary` event (`onProgress`) reports how many stages were replayed vs. re-run.

The engine depends only on the `SubagentRuntime` **type**, so tests drive it with a hand-rolled fake — see `workflow.test.ts` (run: `pnpm test`).

## Usage

Consumers in this monorepo add the workspace dependency:

```json
{
  "dependencies": {
    "@nicknisi/pi-shared": "workspace:*"
  }
}
```

and import individual functions as shown above. Known consumers: `answer`, `btw`, `header`, `heads-up`, `llm-council`, `recap`, `session-name`, `statusline`, `subagents`, `workflows`.

### Tool exposure (`tools.ts`)

```ts
import { declareUnlessSearchable } from '@nicknisi/pi-shared';

pi.on('session_start', () => declareUnlessSearchable(pi, ['my_tool']));
```

For tools registered with `exposure: 'deferred'`: when pi's built-in `tool_search` is not active, adds them to the active tool set so the model can still reach them. With `tool_search` active it does nothing and the tools stay out of the system prompt. It only declares tools pi still has registered: an explicit `--tools` allowlist or `--exclude-tools` removes unnamed extension tools from the registry, so the fallback never re-enables them.

### Classifiers (`classifier.ts`)

```ts
import {
  CLASSIFIER_PRESETS,
  classifyBool,
  DEFAULT_CLASSIFIERS,
  findClassifier,
  loadClassifierConfig,
  resolveClassifierSpecs,
} from '@nicknisi/pi-shared';

const { models, warnings } = loadClassifierConfig();
const model = await findClassifier(ctx.modelRegistry, models);
const p = model
  ? await classifyBool(ctx.modelRegistry, model, { message }, { instructions, criteria: { true: '…', false: '…' } })
  : undefined;
```

Optional classifier calls that degrade instead of failing. `findClassifier` returns the first `provider/model-id` in the list that is an available classifier with credentials, or `undefined`. That covers no match, no credentials, a failed lookup, and a pi without classifier support. `classifyBool` returns the probability for one yes/no question, or `undefined` on an error result or a throw.

`CLASSIFIER_PRESETS` maps preset names (`jev`, `clef`, `clef-flash`, `clef-omni`) to ordered provider/model-id lists; `DEFAULT_CLASSIFIERS` aliases `CLASSIFIER_PRESETS.jev`. `resolveClassifierSpecs` expands a preset name or an array of presets and `provider/model-id` strings (deduplicated; `[]` disables classifiers; returns `undefined` on any invalid entry). `loadClassifierConfig(agentDir?)` reads `~/.pi/agent/configs/classifier.json` (`{ "preset": "clef" }` and/or `{ "models": [...] }`, where `models` takes precedence) and falls back to `DEFAULT_CLASSIFIERS` when missing or invalid. Used by `heads-up` (check gate), `answer` (footer hint), and `session-name` (auto-rename).

## Configuration

Optional shared classifier config at `~/.pi/agent/configs/classifier.json` (read by `loadClassifierConfig()`):

```json
{
  "preset": "clef"
}
```

Accepts `"preset"` (`"jev"`, `"clef"`, `"clef-flash"`, `"clef-omni"`) or `"models"` (a preset name, or an array of preset names and `provider/model-id` strings; `[]` disables classifiers globally; `"models"` takes precedence over `"preset"`). Per-extension config fields (`hintModels`, `gateModels`, `renameModels`) override it when set.

Environment variables read at call time:

- `PI_SUBAGENTS_DIR` — when set, worktrees, child sessions and workflow run dirs (and, by convention, consuming extensions' run artifacts and patch state) live under it. See `subagentsDir()`.
- `PI_CODING_AGENT_DIR` — the pi agent dir used for default worktree (`subagent-worktrees/`) and workflow run locations; defaults to `~/.pi/agent`.
- `PI_SUBAGENT_DEPTH` / `PI_SUBAGENT_CHILD` — ecosystem recursion guard: when either is set, `spawn()` refuses (`kind: 'crashed'`) instead of nesting subagents.

## Install

Not intended for direct installation — it registers nothing with pi. It is pulled in automatically as a workspace dependency of the extensions that use it. If you did run it:

```bash
pi install /Users/nicknisi/Developer/pi-extensions/packages/shared
```

pi would load the package and find no extension entry point.

## Dependencies

Peer dependencies (all `*`, provided by the pi runtime):

- `@earendil-works/pi-ai` — types.
- `@earendil-works/pi-coding-agent` — `ExtensionContext`/`ModelRegistry` types, and the SDK (`createAgentSession`, `SessionManager`, `ModelRuntime`, …) the subagent runtime loads lazily; the `RenderableNode` shape targets its component tree.
- `typebox` — `outputSchema` validation in `subagents.ts` (`Value.Check`/`Clean`/`Convert`/`Errors`). At pi-load time the import is aliased to pi's bundled copy.

There are no runtime npm dependencies.

## Caveats

- `package.json` `files` lists every shipped source plus `dist`; `pnpm pack`/publish produces a working tarball.
- The package is published. `exports` points at the compiled `./dist` (`index.js` + `.d.ts`), so plain Node consumers work; the `.ts` sources ship alongside for reference.
