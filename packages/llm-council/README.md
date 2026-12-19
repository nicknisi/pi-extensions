# llm-council

An LLM Council tool for pi: multiple models answer the same question independently, in parallel, as in-process child agent sessions (via `@nicknisi/pi-shared`'s subagent runtime), then a chairman model synthesizes their (anonymized) answers into one unified response. Useful for questions that benefit from multiple perspectives or cross-checking — divergent answers flag uncertainty. Not for simple factual questions or routine tasks. Progress streams inline in the tool result with animated spinners, per-member status, cumulative token usage, and elapsed times; expanding the result shows the full markdown of every member response plus the chairman's synthesis.

## Install

```sh
pi install npm:@nicknisi/pi-llm-council
```

## What it adds

- **Tool:** `llm_council` (label "LLM Council"), with optional per-call `models` and `chairman` overrides.
- **Command:** `/council <question>` runs immediately with the current conversation as context. Bare `/council` asks for a question and runs on Enter. `/council settings` edits the lineup without running. `/council reset` returns this session to configured defaults.
- **Code review:** `/council review [1-10] [--fix] [--pr]`, the bundled `council` skill and a separate `council_review` tool for independent scored reviews. No synthesizer or writes by reviewers.
- **Command results:** `llm-council-result` messages display the synthesis in chat and keep it available to subsequent turns. Expand the result for individual responses and errors.
- **Session state:** `llm-council-selection` custom entries remember the lineup and thinking levels across reloads, resumes, forks, and branch navigation. These entries are not sent to the LLM. A footer status shows the session's selected lineup.
- Custom `renderCall` / `renderResult` for the tool: live member/chairman tree with spinner, status icons, elapsed times, and an expanded view rendering full member + chairman markdown. Expand/collapse uses the standard `app.tools.expand` keybinding (default `ctrl+o`).

### `llm_council` parameters

| Parameter  | Type                 | Description                                                                      |
| ---------- | -------------------- | -------------------------------------------------------------------------------- |
| `question` | `string`             | The question to pose to the council                                              |
| `models`   | `string[]`, optional | Replace the members for this call only. At least one distinct model is required. |
| `chairman` | `string`, optional   | Replace the chairman for this call only.                                         |

Use `astra`, `fable` or `neon` for automatic version and provider selection, or exact `provider/model` IDs and unambiguous names. Explicit per-call overrides stay pinned when exact, and fall back to the same-version normalized match, latest version in the family, or another authenticated provider when missing. Ambiguous unqualified references open a provider/model selection dialog in interactive or RPC mode (collapsing multiple versions on the same provider to the latest); headless calls return an error listing the matches. Unknown models, duplicate members, and cancelled selections fail before any member starts. Per-call overrides never change session or global defaults.

Prompt guidance registered with the tool tells the agent to use it for complex questions that benefit from multiple perspectives, and not for simple factual questions.

## How it works

1. **Members** — each council member receives the same question and answers independently, in parallel (`Promise.all`). Each runs as a hermetic in-process child session spawned through pi's SDK (`createAgentSession`), shared via `@nicknisi/pi-shared`'s `createSubagentRuntime`; the answer is the child's final assistant message.
2. **Chairman** — receives the question plus all successful member answers (each tagged with its member `label` — `Member A`/`B`/`C` for the built-in lineup, `1`, `2`, … for configured members without a label) and synthesizes a unified answer. If `chairman.exposePersonas` is `true`, each member's system prompt is included as `(persona: "...")`. The chairman's text is the tool's final content.
3. If every member fails, the tool returns an error result (`isError: true`, with the member tree kept for the UI); the chairman never runs and shows as not run. If the chairman fails, the result is also an error and any partial synthesis is labeled incomplete.

### Exec config → spawn options

The `tools` / `thinking` / `extensions` / `skills` / `contextFiles` options on `member` and `chairman` map onto the shared runtime's spawn options:

| Option         | Value       | Effect                                                                            |
| -------------- | ----------- | --------------------------------------------------------------------------------- |
| `tools`        | `null`/`[]` | No tools                                                                          |
| `tools`        | `[...]`     | Exactly those built-in tools (allowlist)                                          |
| `thinking`     | `null`      | _(pi default)_                                                                    |
| `thinking`     | `"..."`     | Thinking level (`off`/`minimal`/`low`/`medium`/`high`/`xhigh`/`max`)              |
| `extensions`   | `null`/`[]` | _(none — children are hermetic)_                                                  |
| `extensions`   | `[name]`    | Load `~/.pi/agent/extensions/<name>/src/index.ts` (per name, containment-checked) |
| `skills`       | `null`/`[]` | _(none — children are hermetic)_                                                  |
| `skills`       | `[name]`    | Load `~/.pi/agent/skills/<name>/SKILL.md` (per name, containment-checked)         |
| `contextFiles` | `false`     | No AGENTS.md / project context files                                              |
| `contextFiles` | `true`      | Context files load                                                                |

> **Behavior change from the subprocess era:** `extensions: null` / `skills: null` used to mean "inherit pi defaults" (ambient extensions/skills loaded into the child). Children are now hermetic by construction — `null` and `[]` both mean _none_; only explicitly named resources load.

System prompts are appended to pi's default system prompt through the child's resource loader (no temp files). The runtime honors the ecosystem recursion guard: when `PI_SUBAGENT_DEPTH`/`PI_SUBAGENT_CHILD` are set (i.e. the council itself is running inside a pi-subagents child), spawns are refused with a typed `crashed` result.

## Default council

No provider-specific config is required. On each machine Council uses the models available through Pi's authenticated providers. Existing global, project and session selections still take precedence.

| Role     | Reference                 | Selection                                                 |
| -------- | ------------------------- | --------------------------------------------------------- |
| Member A | `astra`                   | Latest GPT Astra, with GLM as a built-in fallback         |
| Member B | `fable`                   | Latest Claude Fable                                       |
| Member C | `neon`                    | Latest Gemini Neon, with Kimi as a built-in fallback      |
| Chairman | `anthropic/claude-opus-5` | Latest Claude Opus on Anthropic, then the usual fallbacks |

The three short names are case-insensitive and work in member, chairman and review settings and tool calls. Council compares versions **across providers** before breaking ties using your session and scoped providers. It ignores dated snapshots, tagged routes such as `:batch`, and different families such as Astra Healthcare or Astra Pro. Other ambiguous names still use the model picker. The built-in lineup can cost more than the previous GLM/Kimi defaults.

For example, `{"models":["astra","fable","neon"]}` can resolve to a gateway on one machine and direct or OpenRouter routes on another. Pi's `--list-models` shows the local catalog. No discovery request is sent to a model. If you already have a custom question lineup, you can use `{"model":"astra"}` and the other short names in `member.council` to follow the newest version regardless of provider.

Members run with read-only built-in tools (`read`, `grep`, `find`, `ls`), no extensions, no skills, `thinking: medium`, and no project context files. The chairman has no tools — it only synthesizes.

## Usage

Run `/council <question>` to start immediately with the current lineup. Bare `/council` opens one question field with the members and synthesizer shown underneath. Enter runs the council without another confirmation. Progress appears while the members work, followed by the synthesized answer in chat. Escape cancels the question prompt or aborts a running council.

The command sends the current branch's conversation context to every member. The synthesizer gets only the bare question plus the member answers. Compaction summaries are included, rather than discarded history or other branches. Pi's text serializer shortens tool outputs and omits image data. No extra summarization call is made. Very long context can still exceed a selected model's context window.

Runs reuse the selected or configured lineup without changing it or switching the main chat model. Configured and default entries automatically resolve to the latest available version in each model family on their configured provider (ignoring separator differences like `.` vs `-` and skipping dated snapshots or `:batch`/`:free` variants), and fall back across other authenticated providers and any explicit `fallbacks` list when a model is unavailable or errors at request time. If a configured member still cannot be resolved, it is marked failed while the remaining members run; only a lineup with zero resolvable members fails up front. An unavailable or failing chairman falls back through its fallbacks, the current session model, and finally a working member so member answers are not lost. Upgrades and fallbacks are noted inline next to the model name in the council tree. Use `/council settings` to edit the lineup without running models.

Open **Members** to edit a searchable checklist. Every model available through your configured providers is searchable immediately, regardless of the session's model scope. Selected models appear first with `[x]`, followed by scoped models and the rest of the catalog. Type a model name, provider, or exact ID to filter. Space toggles the highlighted member, even while searching. Enter keeps your choices and returns to settings. Escape returns without changing the checklist's original selection.

Open **Synthesizer** to choose the model that combines the member answers, called `chairman` in tool arguments and config. It can also be a member. Type to search and press Enter to choose it. Both lists show readable names and providers, with the highlighted model's full ID below the list. Missing or ambiguous configured selections stay visible so you can replace or remove them.

Member and synthesizer thinking levels can be changed separately. `default` uses Pi's default. Pi adjusts thinking to each model's capabilities when it runs.

In `/council settings`, **Save lineup** saves the draft for this session without running models. **Save as global default** asks for confirmation, updates the global config while preserving unrelated settings and existing member personas, then applies the lineup to this session. Escape from settings discards the draft. A council must have at least one member. These commands require TUI mode while the agent is idle.

You can still ask a question normally in chat, for example:

```
Which approach is better for X: A or B? Convene the council.
```

Or target models for one question: "Ask Fable 5.1 and Astra to compare these two designs, with Fable as chairman." The agent supplies the tool overrides. Exact IDs avoid ambiguity:

```json
{
  "question": "Compare these two designs.",
  "models": ["anthropic/claude-fable-5-1", "openai-codex/gpt-6-astra"],
  "chairman": "anthropic/claude-fable-5-1"
}
```

Model availability depends on your Pi catalog and provider credentials. Catalog presence does not verify that a token is still valid. Use `/login` to reconnect a provider if a call fails authentication.

Or steer it directly: "use llm_council to compare these two designs". The tool result shows the chairman's synthesis; press the tools-expand key (`ctrl+o`) on the tool block to see every member's full response.

## Code review

```text
/council review                 One read-only round, judge by satisfaction
/council review 9               One round, require at least 9/10 from each reviewer
/council review 9 --fix         Verify, fix real issues and review again within the limit
/council review 9 --fix --pr    Also update the open PR description with the scorecard
```

`/council 9` is shorthand for `/council review 9`. In chat, try “Council 9 on this branch, fix verified issues” or “Have the council review this change with Opus and Astra. No edits.” A score target alone never requests fixes. The command starts a normal agent turn, unlike a one-off question. The [bundled skill](skills/council/SKILL.md) guides the parent agent through collecting evidence, checking feedback, verifying findings and reporting. If you load only `index.ts` rather than the package, the slash command still references the skill file, but use the package to enable automatic skill discovery.

The parent supplies the same brief to every reviewer, including the task, current diff (or readable patch path) and proof. Reviewers start fresh with only `read`, `grep`, `find` and `ls`, regardless of member settings. They receive no session history, prior scores, target, custom personas, extensions, skills or automatically loaded project files. **The parent has its normal permissions.** Fix and reporting policy is guidance to the parent, not a sandbox. Keep secrets out of the brief and select only providers you trust with the code.

Each round returns every reviewer's findings, evidence, satisfaction and score directly to the parent. Expand a round for the scorecard, change notes, individual reviews and errors. Follow-ups pin the resolved model IDs, target, effort and cap on the active session branch. A missing reviewer is not replaced mid-review. Missing scores display as `no score` and cannot meet a numeric target. Without a target every reviewer must explicitly be satisfied. A failure or blocking finding prevents a pass. The parent still needs to verify findings, even when the numeric target is met.

With `--fix`, the parent checks existing issues first, waits for all reviewers before editing, reruns relevant checks and uses fresh rounds after fixes. Stop on incomplete coverage, no actionable issues or the round cap. Ask before materially expanding scope. The goal is to fix verified issues, not to increase a score by adding unnecessary tests or helpers.

With `--pr`, the parent uses [update-pr.mjs](skills/council/update-pr.mjs) from the target repository with the open PR number and exact scorecard on stdin. Requires authenticated GitHub CLI (`gh`) and permission to edit the PR. This replaces a prior generated `## Council review` table or inserts it before a final `Generated with` or `Co-authored-by` attribution. Ambiguous sections are rejected. No PR comments are posted. No PR update is requested by default.

### `council_review` parameters

One call runs **one** parallel round. This tool does not edit code, execute checks, fetch the diff, or contact GitHub itself.

| Parameter  | Description                                                                                              |
| ---------- | -------------------------------------------------------------------------------------------------------- |
| `brief`    | Required. Current task, scope, patch or path and check evidence. No targets or previous reviews.         |
| `models`   | Optional first-round list of distinct reviewers. Same name resolution as question overrides.             |
| `target`   | Optional first-round integer from 1 to 10, applied to each reviewer individually.                        |
| `reviewId` | For follow-ups, copy the review ID from the previous result on this branch. Omit to start a new review.  |
| `changes`  | Follow-up notes on fixes, dismissals and reasons, included in the report but not the reviewers' prompts. |

### Review settings

In `/council settings`, **Reviewers** is independent of **Members**. Select models with Space and keep with Enter, or clear the checklist for automatic selection. Save the lineup to apply it. `/council reset` clears session selections. For example, in either configuration file:

```json
{
  "review": {
    "models": [],
    "thinking": "high",
    "maxRounds": 3
  }
}
```

These are the defaults. With an empty `models` array, each new review looks for Astra, Fable and Neon in that order. At the newest version it prefers separate providers when possible. When a family is missing, Council tries other GPT models, Claude Opus or Gemini Pro, then configured and scoped alternatives. To require specific families instead of allowing substitutes, set `"models": ["astra", "fable", "neon"]`. Explicit model IDs and unambiguous names also work. The report warns when fewer than three distinct families or providers are represented. `thinking` takes the same named levels as member thinking. `maxRounds` is a positive integer including the first round. Each round can incur separate model charges. The cap applies to a single review ID, not all reviews in a session.

## Configuration

Lineup precedence is **per-call overrides > session selection > project config (trusted projects only) > global config > built-in defaults**. Malformed files are ignored, a non-array `member.council` falls through to the next layer, and council entries without a non-empty string `model` are dropped with a warning on stderr. `/council reset` removes the session selection. A global save does not overwrite project overrides or other sessions' saved selections.

Two config files:

1. **Global:** `~/.pi/agent/configs/llm-council.json` — copy [`llm-council.example.json`](llm-council.example.json). Execution settings reload per call. Display settings load once at module load, and this is the only source for `shared` settings. The path follows pi's agent dir, so it moves with `PI_CODING_AGENT_DIR` if you set it.
2. **Project-local:** `<cwd>/.pi/configs/llm-council.json` — copy [`llm-council.project.example.json`](llm-council.project.example.json). Read only when the project is trusted (`ctx.isProjectTrusted()`), because it can grant member/chairman tools and system prompts; in an untrusted project it is ignored. Deep-merged over the global file per tool call, so only differing keys are needed — typically `member.council` and `chairman.model` to give a work project a different lineup. Display (`shared`) settings do **not** apply from the project file.

No environment variables are read for configuration. (`PI_SUBAGENT_DEPTH` is set internally to block recursion.)

### `member`

| Key                   | Type               | Default                       | Description                                                                                                                                      |
| --------------------- | ------------------ | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `council`             | `object[]`         | _(3 members, above)_          | Each entry: `model` (required), `fallbacks` (`string[]`, optional), `label` (default: `"1"`, `"2"`, …), `displayName`, `systemPrompt` (optional) |
| `defaultSystemPrompt` | `string`           | _(built-in; see `config.ts`)_ | System prompt for members without their own. The built-in default forbids spawning subprocesses                                                  |
| `display.labelColor`  | `string`           | `"accent"`                    | Member label color                                                                                                                               |
| `display.modelColor`  | `string`           | `"dim"`                       | Model name color                                                                                                                                 |
| `tools`               | `string[] \| null` | `["read","grep","find","ls"]` | Tool allowlist for member child sessions (`null`/`[]` → no tools)                                                                                |
| `thinking`            | `string \| null`   | `"medium"`                    | Thinking level (`null` → pi default)                                                                                                             |
| `extensions`          | `string[] \| null` | `[]`                          | Extension names, resolved to `~/.pi/agent/extensions/<name>/src/index.ts` (`null`/`[]` → none)                                                   |
| `skills`              | `string[] \| null` | `[]`                          | Skill names, resolved to `~/.pi/agent/skills/<name>/SKILL.md` (`null`/`[]` → none)                                                               |
| `contextFiles`        | `boolean`          | `false`                       | Load AGENTS.md / project context files into the child session (`includeContextFiles`)                                                            |

### `chairman`

| Key                  | Type               | Default                       | Description                                                        |
| -------------------- | ------------------ | ----------------------------- | ------------------------------------------------------------------ |
| `model`              | `string`           | `"anthropic/claude-opus-5"`   | Chairman model                                                     |
| `fallbacks`          | `string[]`         | `[]`                          | Optional ordered fallback models tried after same-family providers |
| `displayName`        | `string`           | `"Claude Opus 5"`             | Human-readable name shown in the UI                                |
| `systemPrompt`       | `string`           | _(built-in; see `config.ts`)_ | Chairman system prompt (treats member answers as anonymous)        |
| `exposePersonas`     | `boolean`          | `true`                        | Include each member's system prompt as a persona in chairman input |
| `display.icon`       | `string`           | `""`                          | Icon prefix before the "Synthesizer" label                         |
| `display.labelColor` | `string`           | `"accent"`                    | Chairman label color                                               |
| `display.modelColor` | `string`           | `"dim"`                       | Chairman model name color                                          |
| `tools`              | `string[] \| null` | `[]`                          | Chairman tool allowlist (none by default)                          |
| `thinking`           | `string \| null`   | `"medium"`                    | Thinking level                                                     |
| `extensions`         | `string[] \| null` | `[]`                          | Extension names (`null`/`[]` → none)                               |
| `skills`             | `string[] \| null` | `[]`                          | Skill names (`null`/`[]` → none)                                   |
| `contextFiles`       | `boolean`          | `false`                       | Context files for chairman                                         |

### `shared` (display — global config only)

| Key                                     | Default                     | Description                                  |
| --------------------------------------- | --------------------------- | -------------------------------------------- |
| `spinner.prefixChars`                   | `["·","✢","✳","✶","✻","✽"]` | Spinner frames (played forward then reverse) |
| `spinner.interval`                      | `80`                        | Frame interval, ms                           |
| `spinner.color`                         | `"muted"`                   | Spinner color                                |
| `successPrefix.prefix`/`color`          | `"✓"` / `"success"`         | Success icon                                 |
| `errorPrefix.prefix`/`color`            | `"✗"` / `"error"`           | Error icon                                   |
| `branch.prefix`/`color`                 | `"└─"` / `"separator"`      | Sub-line branch prefix                       |
| `status.doneLabel`/`doneColor`          | `"Done"` / `"success"`      | Completed-status label/color                 |
| `status.errorLabel`/`errorColor`        | `"Error"` / `"error"`       | Error-status label/color                     |
| `status.workingLabel`/`workingColor`    | `"Working..."` / `"dim"`    | In-progress label/color                      |
| `status.waitingIcon`/`waitingIconColor` | `"↪"` / `"muted"`           | Pending member icon/color                    |
| `status.synthesizingLabel`              | `"Synthesising..."`         | Chairman in-progress label                   |
| `status.waitingLabel`                   | `"Waiting for members..."`  | Chairman pending label                       |
| `status.elapsedColor`                   | `"dim"`                     | Elapsed-time color                           |
| `toolHeader.titleColor`/`summaryColor`  | `"toolTitle"` / `"dim"`     | Tool call header colors                      |
| `expandHint.color`                      | `"dim"`                     | "ctrl+o to expand" hint color                |
| `questionPreview.maxLength`             | `40`                        | Chars of the question shown in the header    |

### Color values

Any color field accepts a pi theme token (`"text"`, `"accent"`, `"success"`, `"error"`, `"muted"`, `"dim"`, `"separator"`, `"toolTitle"`, …) or a 6-digit hex string (`"#ff6600"`, rendered as a 24-bit ANSI fg). Unknown tokens fall back to uncolored text.

## Dependencies

- `@earendil-works/pi-coding-agent` (peer) — `ExtensionAPI` (`pi.registerTool`), `Theme`/`ThemeColor`, `getMarkdownTheme`.
- `@earendil-works/pi-tui` (peer) — `Markdown` and `Text` render components. The expand-hint key label comes from the render context's `keyText`.
- `typebox` — tool parameter schema (`Type.Object`).
- `@nicknisi/pi-shared` (workspace) — the in-process subagent runtime (`createSubagentRuntime`) that members and the chairman spawn through.
- No `pi` binary requirement: children are in-process SDK sessions, not subprocesses.

## Tool exposure

`llm_council` and `council_review` register with `exposure: "deferred"` (pi ≥0.99), so they stay out of the system prompt when pi's built-in `tool_search` is active (`"defaultTools": ["+tool_search"]`). Without `tool_search` the extension declares them directly at session start. Both carry `annotations` for permission extensions.

## Caveats

- **Extension resolution path is hardcoded.** `extensions: ["name"]` resolves to `~/.pi/agent/extensions/<name>/src/index.ts` — only directory-style extensions with that layout work. Single-file `.ts` extensions and npm-package extensions don't match; the code comments recommend keeping `extensions: []` for members. Same for `skills` → `~/.pi/agent/skills/<name>/SKILL.md`.
- **Depends on pi's SDK surface:** `createAgentSession`, `DefaultResourceLoader` (its `noExtensions`/`additionalExtensionPaths` semantics), `SessionManager.inMemory`, `SettingsManager.inMemory`, `ModelRuntime`/`resolveCliModel`. These are pi internals that could change across versions; the runtime is version-matched at runtime because pi aliases `@earendil-works/*` imports to the host, but type-level drift would surface at extension load.
- **Pi internals:** the spinner relies on the `renderCall`/`renderResult` `ctx.state` bag and `ctx.invalidate()`. Pi gives tool components no dispose hook, so each spinner stops itself once its tool call finishes, and all spinners stop on `session_shutdown`.
- **Recursion guard:** the shared runtime refuses to spawn when `PI_SUBAGENT_DEPTH`/`PI_SUBAGENT_CHILD` are set — this tool won't work if invoked from inside a pi-subagents child session.
- Global and project execution settings are re-read on every tool call. Display changes still require `/reload` or a restart. Session selections override model and thinking settings until `/council reset`.
- Members and chairman run with the current working directory as `cwd`; `contextFiles: false` keeps CLAUDE.md/AGENTS.md out of member context by default.
