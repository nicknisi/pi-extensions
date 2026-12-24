# @nicknisi/pi-session-name

## 0.5.5

### Patch Changes

- Updated dependencies [8e4c252]
  - @nicknisi/pi-shared@0.18.1

## 0.5.4

### Patch Changes

- Updated dependencies [37fab68]
- Updated dependencies [75eec04]
- Updated dependencies [33c39b3]
  - @nicknisi/pi-shared@0.18.0

## 0.5.3

### Patch Changes

- f977787: Expose lightweight shared helpers through subpath exports so extensions that only use those helpers no longer load the subagent and workflow runtimes.
- Updated dependencies [f977787]
  - @nicknisi/pi-shared@0.17.0

## 0.5.2

### Patch Changes

- Updated dependencies [8cf06f5]
  - @nicknisi/pi-shared@0.16.0

## 0.5.1

### Patch Changes

- Updated dependencies [ad1670e]
  - @nicknisi/pi-shared@0.15.0

## 0.5.0

### Minor Changes

- c8f5bc1: Add shared classifier configuration and presets (`jev`, `clef`, `clef-flash`, `clef-omni`) so extensions using classifiers can switch between Jev and Clef from one place.

  - `@nicknisi/pi-shared`: export `CLASSIFIER_PRESETS`, `ClassifierPreset`, `classifierConfigPath`, `resolveClassifierSpecs`, and `loadClassifierConfig`, reading `~/.pi/agent/configs/classifier.json` (`{ "preset": "clef" }` or `{ "models": [...] }`) with Jev kept as the default.
  - `@nicknisi/pi-answer`, `@nicknisi/pi-heads-up`, `@nicknisi/pi-session-name`: inherit `~/.pi/agent/configs/classifier.json` when `hintModels` / `gateModels` / `renameModels` is omitted, and accept preset names in per-extension overrides.

### Patch Changes

- Updated dependencies [c8f5bc1]
  - @nicknisi/pi-shared@0.14.0

## 0.4.2

### Patch Changes

- 51af509: Count side model calls in the session's cost. On pi 1.8+, subagent, workflow and council runs, plus the model calls behind answer, session-name, heads-up, btw, recap, handoff and the goal evaluator, record their usage with `pi.appendUsage()`, so pi's footer cost and `/session` stats include them. Older pi is unaffected. shared adds `recordUsage()` and an `appendUsage` option on `createSubagentRuntime`.
- Updated dependencies [51af509]
- Updated dependencies [7f8fc08]
  - @nicknisi/pi-shared@0.13.0

## 0.4.1

### Patch Changes

- 3f237a6: Retry on the session model when a configured side model fails at request time (for example a deprecated model returning 410). Adds `withSessionFallback` to `@nicknisi/pi-shared`; recap, heads-up, session-name, answer, and btw now use it instead of surfacing the error.
- Updated dependencies [3f237a6]
  - @nicknisi/pi-shared@0.12.0

## 0.4.0

### Minor Changes

- 2c1a2a2: Auto-rename: when a decision model such as TypeSafe's Jev is available, every few user prompts (`renameEvery`, default 3) session-name checks whether the work has moved to a different task and renames the session when it has. Only names the extension set itself are renamed; names from `/sn`, `/name` or `--name` are never touched. Turn it off with `autoRename: false`.

### Patch Changes

- 6bfdb8e: Auto-naming now uses a skill invocation's arguments (or the skill name) instead of the expanded skill body, terminal titles insert names literally (no `$&`/placeholder expansion), and `/sn clear` stays in effect after a reload or resume. `/sn` with a name that is only control characters now reports an error instead of silently clearing the name.
- Updated dependencies [6bfdb8e]
  - @nicknisi/pi-shared@0.11.1

## 0.3.3

### Patch Changes

- Updated dependencies [760fe48]
  - @nicknisi/pi-shared@0.11.0

## 0.3.2

### Patch Changes

- Updated dependencies [9ec3ab2]
  - @nicknisi/pi-shared@0.10.1

## 0.3.1

### Patch Changes

- e434bdb: Ship `CHANGELOG.md` in the npm package so pi 1.5 can show what changed under "Extension Updates" after `pi update`.

## 0.3.0

### Minor Changes

- eb69060: Wait for a prompt with at least three words before auto-naming, so sessions that open with "ok" or "hello" are no longer named "Empty start" or "No clear task". Strip markdown emphasis from LLM titles, and replace control and bidi characters in session names and terminal titles, which Pi writes inside an escape sequence.

## 0.2.1

### Patch Changes

- fcb686c: Use credential-aware preferred-model selection with fallback to the current session model across btw, session-name, recap, answer, and heads-up.
- Updated dependencies [fcb686c]
  - @nicknisi/pi-shared@0.10.0

## 0.2.0

### Minor Changes

- 575a5e6: Auto-name sessions as soon as the first prompt is sent instead of after the first exchange. Naming runs alongside the agent without delaying it, and LLM titles are now generated from the first prompt alone.

## 0.1.12

### Patch Changes

- b67617e: Use pi's newer lifecycle events. turn-timer leaves out time spent waiting on `ctx.ui` prompts and labels cancelled runs. session-name skips auto-naming after a cancelled run. statusline writes `permit`/`question` tmux status while a `ctx.ui` prompt is open.
- b67617e: Fix system prompts being silently dropped on pi >=0.86: model calls now go through `ctx.modelRegistry.complete()`/`streamSimple()`, which accept `systemPrompt` and resolve auth. Requires pi >=0.86.0.

## 0.1.11

### Patch Changes

- Updated dependencies [561fad7]
  - @nicknisi/pi-shared@0.5.2

## 0.1.10

### Patch Changes

- 9721370: Fix model fallback and OAuth auth support in recap and session-name

  - Cache the last seen session model from `before_agent_start` and `agent_settled` events so auto-recap can fall back when the agent is idle (`ctx.model` is only set during active turns)
  - Fix auth checks to accept OAuth and header-based auth methods, not just API keys (`getApiKeyAndHeaders` returns `ok: true` with `headers` but no `apiKey` for OAuth providers)

## 0.1.9

### Patch Changes

- Updated dependencies [7c6a68d]
  - @nicknisi/pi-shared@0.5.1

## 0.1.8

### Patch Changes

- Updated dependencies [4fff6f8]
  - @nicknisi/pi-shared@0.5.0

## 0.1.7

### Patch Changes

- c477a91: Use the host's own name in the terminal title instead of hardcoding "Pi"

  The unnamed-session fallback was `Pi — {dir}`, which is wrong on both paths it
  takes: stock pi titles its window `π`, and a distribution that rebrands pi
  (arc, tau, …) should see its own name. The title now follows pi's `APP_TITLE`
  rule — `piConfig.name` from `getPackageDir()`, falling back to `π`.

  `{app}` is also available as a `titleFormat` placeholder.

## 0.1.6

### Patch Changes

- Updated dependencies [9cd49ce]
  - @nicknisi/pi-shared@0.4.0

## 0.1.5

### Patch Changes

- Updated dependencies [00958ee]
- Updated dependencies [1f032e3]
- Updated dependencies [00958ee]
- Updated dependencies [efef393]
  - @nicknisi/pi-shared@0.3.0

## 0.1.4

### Patch Changes

- Updated dependencies [cacb4cc]
- Updated dependencies [121a19d]
- Updated dependencies [c60bd34]
- Updated dependencies [0aabf31]
- Updated dependencies [0aabf31]
- Updated dependencies [cacb4cc]
- Updated dependencies [73c772e]
  - @nicknisi/pi-shared@0.2.0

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
- Updated dependencies [74e29ab]
  - @nicknisi/pi-shared@0.1.2

## 0.1.1

### Patch Changes

- 648e6df: Add repository/homepage metadata, MIT license field, and oxfmt-canonical package.json formatting for npm provenance links.
- Updated dependencies [648e6df]
  - @nicknisi/pi-shared@0.1.1
