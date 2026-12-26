# @nicknisi/pi-recap

Auto-recap card for pi. When a TUI session sits idle for a configurable number of minutes, this extension summarizes the current conversation branch with an LLM call and injects the result into the transcript as a dimmed, capped-height card. Useful when you come back to a session after stepping away and want a quick "where was I" without re-reading the whole transcript.

## What it adds

- Commands: `/recap`, `/recap-idle`
- Entry type: `recap` (with a registered renderer)
- Event hooks: `session_start`, `before_agent_start`, `agent_settled`, `model_select`, `session_shutdown`
- Background timer (30s tick) that detects idle and fires the recap
- No tools, keybindings, or overlays

## Behavior

Idle is tracked via `lastActivity`, reset by `before_agent_start` and `agent_settled` (i.e. any agent run counts as activity). Every 30 seconds the timer checks:

1. `ctx.isIdle()` — agent not running
2. `firedThisIdle` — only one recap per idle period (reset on next activity)
3. Elapsed time since `lastActivity` >= `idleMinutes`
4. Branch has >= 4 message entries (skips trivial sessions; non-message entries don't count)
5. The last message-bearing branch entry is not already a `recap` entry (so reopening a session that ended with a recap doesn't fire another one)

Recap uses only the active conversation branch (`buildSessionContext`). Earlier history is represented by the compaction summary. It makes no project queries, runs no tools, and doesn't check other sessions, Git, CI or review state. The timestamp is when the recap was generated, not when you last read it.

The prompt asks for five short lines: the goal, latest change, verification, anything needing your decision, and the next step. It skips empty items and allows up to three extra lines of detail. Assistant reports and attempted calls aren't verification. External state is historical, not rechecked.

The transcript includes user and assistant text and tool names with up to 200 characters of arguments. Results are paired by call ID and tool name within the same turn. A missing result is only an attempt. A matched result says whether the tool returned or reported an error, not whether the task succeeded. For bash, recap also includes a recorded exit code when available and up to three numeric passed/failed/skipped mentions from the last 1,024 characters of the final text block. These are hints, not test verdicts. It doesn't copy raw tool results, but the existing conversation and arguments may themselves contain sensitive text.

The dimmed `Recap · <time> · session only` card shows up to five non-empty summary lines, truncating long lines to terminal width by default (or wrapping them when `wrap: true` is set in `recap.json`). Expand the transcript to read the full Markdown summary. The extension stores only the summary and its timestamp via `pi.appendEntry`.

## Usage

```
/recap              # generate and inject a recap now
/recap-idle 5       # set idle threshold to 5 minutes (persisted)
/recap-idle abc     # rejected with a usage warning
```

## Configuration

Config file: `~/.pi/agent/configs/recap.json` (created on first `/recap-idle` write; read on every tick, generation, and card render).

```json
{
  "idleMinutes": 3,
  "model": { "provider": "anthropic", "id": "claude-haiku-4-5" },
  "wrap": false
}
```

| Option        | Type                               | Default                     | Notes                                                                                                        |
| ------------- | ---------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `idleMinutes` | number                             | `3`                         | Minutes of inactivity before an auto-recap fires. Set via `/recap-idle`.                                     |
| `model`       | `{ provider: string; id: string }` | session model (`ctx.model`) | Optional override. If omitted or unavailable with working credentials, recap uses the current session model. |
| `wrap`        | boolean                            | `false`                     | When `true`, wraps long lines in the collapsed card instead of truncating them at terminal width.            |

Selection uses `selectSideModel` from `@nicknisi/pi-shared` and the provider's available chat models; lookup failures also fall back to the current session model. Model IDs may contain slashes. Each recap re-evaluates selection. If the selected model is found but the request fails (e.g. a deprecated model returning 410, an outage, or quota), it retries once on the current session model via `withSessionFallback`. For idle contexts without `ctx.model`, recap remembers the latest model only within this extension/session, including `model_select` changes while idle. Shutdown clears it; no model from another session is reused. With neither model available, recap warns and skips generation.

No environment variables are read.

## Constants (not configurable)

- `TICK_MS = 30_000` — idle check interval
- `MIN_BRANCH_LEN = 4` — minimum message entries before auto-firing
- `MAX_TOOL_ARGS_CHARS = 200` — per-tool-call args cap in the transcript
- `MAX_CARD_LINES = 5` — rendered summary line cap (collapsed view only; each line wraps across rows when `wrap: true`)
- Summarization call runs via `ctx.modelRegistry.streamSimple` with provider-neutral `reasoning: "low"`, `cacheRetention: "none"`

## Dependencies

Peer deps (all `@earendil-works/*`, provided by the pi host):

- `@earendil-works/pi-ai` — `uuidv7` (session id for the completion call)
- `@earendil-works/pi-coding-agent` — `ExtensionAPI`, `getMarkdownTheme`; uses `pi.registerCommand`, `pi.registerEntryRenderer`, `pi.appendEntry`, `pi.on`, `buildSessionContext`, `convertToLlm`, `ctx.sessionManager.getBranch`, `ctx.modelRegistry.streamSimple`, `ctx.isIdle`, `ctx.ui.notify`
- `@earendil-works/pi-tui` — `Box`, `Text`, `TruncatedText`, `Markdown` for the card renderer

Workspace dependency: `@nicknisi/pi-shared` for optional side-model selection. Hosts without `getAvailableOfType()` use `find()` plus `getApiKeyAndHeaders()`.

## Caveats

- TUI only: the timer and renderer are installed in `session_start` only when `ctx.mode === "tui"`. `/recap` technically works in other modes but nothing renders the entry there.
- Depends on several pi internals that could change across versions: `sessionManager.getBranch()`, `modelRegistry.streamSimple()`, `ctx.isIdle()`, and the `session_start`/`before_agent_start`/`agent_settled` event names.
- A configured model is resolved and completed through `ctx.modelRegistry`, so registered custom providers work. An omitted or unresolved override falls back to the current session model.
- Recap failures (including provider/auth errors returned with `stopReason: "error"`) and empty model output are reported as warnings and never terminate the pi process. `/recap` on an empty conversation reports "nothing to summarize yet".
- An in-flight recap request is aborted on `session_shutdown` and when a new agent run starts (`before_agent_start`), so a stale recap is never appended to a replaced session or mid-run.
- Result matching depends on Pi's tool call IDs and tool names. Unmatched results, including those separated from their calls by compaction, cannot establish an outcome.
- The timer is cleared on `session_shutdown`; if a session never shuts down cleanly the interval lives until process exit.

## Install

```bash
pi install /Users/nicknisi/Developer/pi-extensions/packages/recap
```
