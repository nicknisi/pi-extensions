# @nicknisi/pi-recap

## 0.2.0

### Minor Changes

- 4a0d68a: Add an optional `wrap` boolean setting in `recap.json` (default `false`) to wrap long lines in the collapsed recap card instead of truncating them to terminal width.

## 0.1.22

### Patch Changes

- Updated dependencies [8e4c252]
  - @nicknisi/pi-shared@0.18.1

## 0.1.21

### Patch Changes

- Updated dependencies [37fab68]
- Updated dependencies [75eec04]
- Updated dependencies [33c39b3]
  - @nicknisi/pi-shared@0.18.0

## 0.1.20

### Patch Changes

- f977787: Expose lightweight shared helpers through subpath exports so extensions that only use those helpers no longer load the subagent and workflow runtimes.
- Updated dependencies [f977787]
  - @nicknisi/pi-shared@0.17.0

## 0.1.19

### Patch Changes

- d8bee7b: Keep the collapsed recap to five rows and distinguish tool attempts, recorded outcomes and unverified reports without querying project state.

## 0.1.18

### Patch Changes

- Updated dependencies [8cf06f5]
  - @nicknisi/pi-shared@0.16.0

## 0.1.17

### Patch Changes

- Updated dependencies [ad1670e]
  - @nicknisi/pi-shared@0.15.0

## 0.1.16

### Patch Changes

- Updated dependencies [c8f5bc1]
  - @nicknisi/pi-shared@0.14.0

## 0.1.15

### Patch Changes

- 51af509: Count side model calls in the session's cost. On pi 1.8+, subagent, workflow and council runs, plus the model calls behind answer, session-name, heads-up, btw, recap, handoff and the goal evaluator, record their usage with `pi.appendUsage()`, so pi's footer cost and `/session` stats include them. Older pi is unaffected. shared adds `recordUsage()` and an `appendUsage` option on `createSubagentRuntime`.
- Updated dependencies [51af509]
- Updated dependencies [7f8fc08]
  - @nicknisi/pi-shared@0.13.0

## 0.1.14

### Patch Changes

- 3f237a6: Retry on the session model when a configured side model fails at request time (for example a deprecated model returning 410). Adds `withSessionFallback` to `@nicknisi/pi-shared`; recap, heads-up, session-name, answer, and btw now use it instead of surfacing the error.
- Updated dependencies [3f237a6]
  - @nicknisi/pi-shared@0.12.0

## 0.1.13

### Patch Changes

- 6bfdb8e: Recap now reports provider errors and empty summaries as warnings instead of silently doing nothing, aborts in-flight recap requests on session shutdown or when a new turn starts, applies low reasoning effort on every provider, and shows the full recap when the transcript is expanded.
- Updated dependencies [6bfdb8e]
  - @nicknisi/pi-shared@0.11.1

## 0.1.12

### Patch Changes

- Updated dependencies [760fe48]
  - @nicknisi/pi-shared@0.11.0

## 0.1.11

### Patch Changes

- Updated dependencies [9ec3ab2]
  - @nicknisi/pi-shared@0.10.1

## 0.1.10

### Patch Changes

- e434bdb: Ship `CHANGELOG.md` in the npm package so pi 1.5 can show what changed under "Extension Updates" after `pi update`.

## 0.1.9

### Patch Changes

- fcb686c: Use credential-aware preferred-model selection with fallback to the current session model across btw, session-name, recap, answer, and heads-up.
- Updated dependencies [fcb686c]
  - @nicknisi/pi-shared@0.10.0

## 0.1.8

### Patch Changes

- 4786506: recap: summarize the compacted context instead of the raw branch, cap each tool call's arguments at 200 characters, and don't recap again when nothing happened since the last recap; the minimum session length now counts only messages. llm-council: `/council` sends the chairman only the question and the member answers, not the whole conversation. btw: new optional `thinking` config field that overrides the session thinking level for side questions.

## 0.1.7

### Patch Changes

- 8f195b1: Route recap completion through Pi's model registry so extension-registered providers work, and report background generation failures without terminating Pi.

## 0.1.6

### Patch Changes

- d19e6c8: Use the theme's `customMessageBg` token for the recap card background instead of a hardcoded truecolor, so the card fits every theme while staying distinct from messages.

## 0.1.5

### Patch Changes

- 9721370: Fix model fallback and OAuth auth support in recap and session-name

  - Cache the last seen session model from `before_agent_start` and `agent_settled` events so auto-recap can fall back when the agent is idle (`ctx.model` is only set during active turns)
  - Fix auth checks to accept OAuth and header-based auth methods, not just API keys (`getApiKeyAndHeaders` returns `ok: true` with `headers` but no `apiKey` for OAuth providers)

## 0.1.4

### Patch Changes

- 35f60f5: Fall back to the current session model when a configured model override is absent or unavailable.

## 0.1.3

### Patch Changes

- d1e7b44: Read config from the real agent dir instead of a hardcoded `~/.pi/agent`.

  Both packages built their config path from `os.homedir()`, so anyone running a
  non-default agent dir (`PI_CODING_AGENT_DIR`, or a harness that sets it) had
  their config silently ignored — and in recap's case, writes landed in the wrong
  place too. They now use `getAgentDir()`, like the other packages. recap also
  resolves the path per call, so a config it just wrote is visible to the next
  read.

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

## 0.1.1

### Patch Changes

- 648e6df: Add repository/homepage metadata, MIT license field, and oxfmt-canonical package.json formatting for npm provenance links.
