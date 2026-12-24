# @nicknisi/pi-btw

## 0.3.14

### Patch Changes

- Updated dependencies [8e4c252]
  - @nicknisi/pi-shared@0.18.1

## 0.3.13

### Patch Changes

- 33c39b3: Load faster in pi: relative imports now name the real `.ts` files, so pi's extension loader no longer probes about 150 missing paths for each import. The compiled `dist/` output still uses `.js`.
- Updated dependencies [37fab68]
- Updated dependencies [75eec04]
- Updated dependencies [33c39b3]
  - @nicknisi/pi-shared@0.18.0

## 0.3.12

### Patch Changes

- f977787: Expose lightweight shared helpers through subpath exports so extensions that only use those helpers no longer load the subagent and workflow runtimes.
- Updated dependencies [f977787]
  - @nicknisi/pi-shared@0.17.0

## 0.3.11

### Patch Changes

- Updated dependencies [8cf06f5]
  - @nicknisi/pi-shared@0.16.0

## 0.3.10

### Patch Changes

- Updated dependencies [ad1670e]
  - @nicknisi/pi-shared@0.15.0

## 0.3.9

### Patch Changes

- Updated dependencies [c8f5bc1]
  - @nicknisi/pi-shared@0.14.0

## 0.3.8

### Patch Changes

- 51af509: Count side model calls in the session's cost. On pi 1.8+, subagent, workflow and council runs, plus the model calls behind answer, session-name, heads-up, btw, recap, handoff and the goal evaluator, record their usage with `pi.appendUsage()`, so pi's footer cost and `/session` stats include them. Older pi is unaffected. shared adds `recordUsage()` and an `appendUsage` option on `createSubagentRuntime`.
- 51af509: Create the session folder before writing a fork. pi 1.8 no longer creates it when a session is opened, so forking a session opened with `pi --session <path>` (or continued in another cwd) failed with ENOENT.
- Updated dependencies [51af509]
- Updated dependencies [7f8fc08]
  - @nicknisi/pi-shared@0.13.0

## 0.3.7

### Patch Changes

- 01ada94: Forked btw sessions keep a non-default agent dir. The tmux split, Ghostty window and printed `pi --session` command don't inherit pi's environment, so a pi run with `PI_CODING_AGENT_DIR` (or pi 1.7.0's `--agent-dir`) opened the fork with the default `~/.pi/agent` settings and auth. The fork now gets `PI_CODING_AGENT_DIR` passed on, which works on every pi version.

## 0.3.6

### Patch Changes

- 3f237a6: Retry on the session model when a configured side model fails at request time (for example a deprecated model returning 410). Adds `withSessionFallback` to `@nicknisi/pi-shared`; recap, heads-up, session-name, answer, and btw now use it instead of surfacing the error.
- Updated dependencies [3f237a6]
  - @nicknisi/pi-shared@0.12.0

## 0.3.5

### Patch Changes

- 6bfdb8e: /btw now snapshots the same context the main agent sees (branch summaries, custom messages, context edits, newest compaction only), drops stale deltas after cancel, aborts in-flight requests when the window is disposed, refuses to run outside the TUI, forks in-memory sessions into the temp dir instead of the project, and shell-quotes the fork session path. Requires pi >=0.87.0.
- Updated dependencies [6bfdb8e]
  - @nicknisi/pi-shared@0.11.1

## 0.3.4

### Patch Changes

- Updated dependencies [760fe48]
  - @nicknisi/pi-shared@0.11.0

## 0.3.3

### Patch Changes

- Updated dependencies [9ec3ab2]
  - @nicknisi/pi-shared@0.10.1

## 0.3.2

### Patch Changes

- e434bdb: Ship `CHANGELOG.md` in the npm package so pi 1.5 can show what changed under "Extension Updates" after `pi update`.

## 0.3.1

### Patch Changes

- fcb686c: Use credential-aware preferred-model selection with fallback to the current session model across btw, session-name, recap, answer, and heads-up.
- Updated dependencies [fcb686c]
  - @nicknisi/pi-shared@0.10.0

## 0.3.0

### Minor Changes

- 4786506: recap: summarize the compacted context instead of the raw branch, cap each tool call's arguments at 200 characters, and don't recap again when nothing happened since the last recap; the minimum session length now counts only messages. llm-council: `/council` sends the chairman only the question and the member answers, not the whole conversation. btw: new optional `thinking` config field that overrides the session thinking level for side questions.

## 0.2.5

### Patch Changes

- b67617e: Fix system prompts being silently dropped on pi >=0.86: model calls now go through `ctx.modelRegistry.complete()`/`streamSimple()`, which accept `systemPrompt` and resolve auth. Requires pi >=0.86.0.

## 0.2.4

### Patch Changes

- Updated dependencies [561fad7]
  - @nicknisi/pi-shared@0.5.2

## 0.2.3

### Patch Changes

- aab5bad: Forward `env` from `getApiKeyAndHeaders()` to the side-model stream so providers that resolve endpoint placeholders from it (Cloudflare AI Gateway, Workers AI) stop 401ing.

  `btw` now builds its side-thread context from `buildContextEntries()` (compaction applied, with the summary carried as a leading message) instead of the raw branch, so long sessions no longer exceed the model window (`400 prompt is too long`).

## 0.2.2

### Patch Changes

- 35f60f5: Fall back to the current session model when a configured model override is absent or unavailable.

## 0.2.1

### Patch Changes

- Updated dependencies [7c6a68d]
  - @nicknisi/pi-shared@0.5.1

## 0.2.0

### Minor Changes

- 7412f7f: Make the `/btw` side-chat model configurable through `~/.pi/agent/configs/btw.json`, using a `provider/model-id` string and preserving `fireworks/glm-latest` as the default.

### Patch Changes

- Updated dependencies [4fff6f8]
  - @nicknisi/pi-shared@0.5.0

## 0.1.5

### Patch Changes

- Updated dependencies [9cd49ce]
  - @nicknisi/pi-shared@0.4.0

## 0.1.4

### Patch Changes

- Updated dependencies [00958ee]
- Updated dependencies [1f032e3]
- Updated dependencies [00958ee]
- Updated dependencies [efef393]
  - @nicknisi/pi-shared@0.3.0

## 0.1.3

### Patch Changes

- Updated dependencies [cacb4cc]
- Updated dependencies [121a19d]
- Updated dependencies [c60bd34]
- Updated dependencies [0aabf31]
- Updated dependencies [0aabf31]
- Updated dependencies [cacb4cc]
- Updated dependencies [73c772e]
  - @nicknisi/pi-shared@0.2.0

## 0.1.2

### Patch Changes

- 74e29ab: Publish compiled JS alongside the TypeScript sources.

  `exports` now resolves to `./dist/index.js` and `./dist/index.d.ts`, while the
  `pi` manifest keeps pointing at `./index.ts`. pi is unaffected — it loads
  extensions through jiti, which transpiles TypeScript on the fly, and local path
  installs still need no build step.

  This fixes every _other_ consumer. Node refuses to strip types inside
  `node_modules` (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`), so anything
  `tsc`-built that imported one of these packages crashed at runtime on the raw
  sources. Bundlers and type resolution get a proper entry point too.

- 25787d2: Compile under `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes`. Unchecked indexed reads are now narrowed or explicitly asserted where the index is in range by construction, and optional properties that can legitimately hold `undefined` declare it. Packages ship raw TypeScript, so this also affects how consumers typecheck against them; runtime behavior is unchanged.
- Updated dependencies [74e29ab]
  - @nicknisi/pi-shared@0.1.2

## 0.1.1

### Patch Changes

- 648e6df: Add repository/homepage metadata, MIT license field, and oxfmt-canonical package.json formatting for npm provenance links.
- Updated dependencies [648e6df]
  - @nicknisi/pi-shared@0.1.1
