# @nicknisi/pi-handoff

## 0.2.3

### Patch Changes

- 1ffca5a: Send a routing `sessionId` on the one-off `/handoff` model call, with prompt caching disabled. Providers that require session routing, such as OpenCode Go, no longer reject the request with `400 MissingSessionID`.

## 0.2.2

### Patch Changes

- 33c39b3: Load faster in pi: relative imports now name the real `.ts` files, so pi's extension loader no longer probes about 150 missing paths for each import. The compiled `dist/` output still uses `.js`.

## 0.2.1

### Patch Changes

- 51af509: Count side model calls in the session's cost. On pi 1.8+, subagent, workflow and council runs, plus the model calls behind answer, session-name, heads-up, btw, recap, handoff and the goal evaluator, record their usage with `pi.appendUsage()`, so pi's footer cost and `/session` stats include them. Older pi is unaffected. shared adds `recordUsage()` and an `appendUsage` option on `createSubagentRuntime`.

## 0.2.0

### Minor Changes

- 8ecf046: handoff: after every compaction, post your own words from the summarized span verbatim (your first message, plus your newest messages and `ask_user_question` answers within a budget) as a hidden message, so rules and approvals the summary dropped or softened still reach the model. Pi's summary is unchanged.

### Patch Changes

- 6bfdb8e: `/handoff` now works in RPC mode instead of crashing, includes compaction/branch summaries and custom messages in its input, truncates an oversized newest message instead of sending no conversation, and walks parent sessions with node:fs (cycle-safe, depth-capped, works on Windows). README and package description now match the actual behavior.

## 0.1.13

### Patch Changes

- e434bdb: Ship `CHANGELOG.md` in the npm package so pi 1.5 can show what changed under "Extension Updates" after `pi update`.

## 0.1.12

### Patch Changes

- a2c96f4: Cap the conversation sent to the model at ~70% of its context window (dropping the oldest messages first) so long sessions no longer overflow. The handoff prompt now quotes your last few requests verbatim, tells the new session to verify git and file state before acting, and points it at the session JSONL files for grep instead of `pi --session`.

## 0.1.11

### Patch Changes

- c33f39e: handoff: put the generated prompt into the new session's editor through the `withSession` context. The old context is stale after the session switch, so the prompt never arrived. adr: list ADR paths relative to cwd so they resolve when pi runs in a subdirectory, and stop searching at the repo root.

## 0.1.10

### Patch Changes

- b67617e: Fix system prompts being silently dropped on pi >=0.86: model calls now go through `ctx.modelRegistry.complete()`/`streamSimple()`, which accept `systemPrompt` and resolve auth. Requires pi >=0.86.0.

## 0.1.9

### Patch Changes

- Updated dependencies [561fad7]
  - @nicknisi/pi-shared@0.5.2

## 0.1.8

### Patch Changes

- aab5bad: Forward `env` from `getApiKeyAndHeaders()` to the side-model stream so providers that resolve endpoint placeholders from it (Cloudflare AI Gateway, Workers AI) stop 401ing.

  `btw` now builds its side-thread context from `buildContextEntries()` (compaction applied, with the summary carried as a leading message) instead of the raw branch, so long sessions no longer exceed the model window (`400 prompt is too long`).

## 0.1.7

### Patch Changes

- Updated dependencies [7c6a68d]
  - @nicknisi/pi-shared@0.5.1

## 0.1.6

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
