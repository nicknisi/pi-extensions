# @nicknisi/pi-cloak

## 0.2.4

### Patch Changes

- Updated dependencies [8e4c252]
  - @nicknisi/pi-shared@0.18.1

## 0.2.3

### Patch Changes

- 75eec04: - **pi-ast-grep, pi-cloak, pi-claude-compat:** Align path handling with the active Pi host: on Pi ≥ 1.11 keep leading `@` literal and (in `pi-claude-compat`) try paths as written before macOS/plain-space fallbacks, while retaining legacy `@`-stripping and Unicode-space normalization on Pi < 1.11.
  - **pi-compact-tools:** Cache expanded `Frame.render()` output across unchanged renders so Pi 1.11's unchanged-component and `ToolExecutionComponent.selfLines` caches apply to expanded tool rows too.
  - **pi-shared:** Add the `clef-2` preset (`cloudflare-workers-ai/@cf/cloudflare/clef-2`) to `CLASSIFIER_PRESETS`, and dispose self-created fallback `ModelRuntime` instances via `ModelRuntime.dispose()` (leaving borrowed parent runtimes untouched).
- Updated dependencies [37fab68]
- Updated dependencies [75eec04]
- Updated dependencies [33c39b3]
  - @nicknisi/pi-shared@0.18.0

## 0.2.2

### Patch Changes

- 6bfdb8e: Cloak now masks real grep output (per-line file paths, patterns anchored after the `path:N: ` prefix), matches directory globs against absolute and `./` read paths, covers the `powershell` tool, and masks later reads of truncated shell output saved to a temp file. The README install instructions and caveats (including that `!cmd` output is not cloaked) are corrected.

## 0.2.1

### Patch Changes

- e434bdb: Ship `CHANGELOG.md` in the npm package so pi 1.5 can show what changed under "Extension Updates" after `pi update`.

## 0.2.0

### Minor Changes

- ad165d6: Redact `bash` and `grep` results, not only `read`. A rule applies to them when the bash command names a file the rule covers (`cat .env`), when grep's `path`/`glob` matches, or always when the rule sets the new `global: true`. Patterns now run over the whole text with the `m` flag, so multi-line secrets such as PEM blocks can match while `^`/`$` stay per-line. A rule with an invalid regex is skipped and reported instead of disabling every rule. A config file that exists but can't be parsed now withholds tool output (fails closed); a missing config file still passes output through. Errors are written to stderr when there's no UI.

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
