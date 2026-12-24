# @nicknisi/pi-composer

## 1.1.2

### Patch Changes

- 33c39b3: Load faster in pi: relative imports now name the real `.ts` files, so pi's extension loader no longer probes about 150 missing paths for each import. The compiled `dist/` output still uses `.js`.

## 1.1.1

### Patch Changes

- f977787: Bundle the published Composer extension and reuse one context usage snapshot across each paint. Local path installs still load TypeScript directly.

## 1.1.0

### Minor Changes

- 43380db: Click the session name in fullscreen mode or run /composer copy-id to copy the current session ID.

## 1.0.3

### Patch Changes

- ddff86a: Revert the extra spinner phrases and Unicode ellipsis handling added in #294.
- d486c11: Refresh the built-in spinner phrases, remove redundant or misleading messages, and avoid doubling trailing ellipses.

## 1.0.2

### Patch Changes

- e7f6687: Scale the `context` meter, `nearFull` state, and `show: "tokens"` ceiling against Pi's effective auto-compaction threshold (`contextWindow - reserveTokens`, respecting `compaction.modelOverrides` and `compaction.enabled`). When a 1M model is configured to auto-compact at 400K, the meter now counts down to 0% at 400K instead of staying green at 60%.

## 1.0.1

### Patch Changes

- 6bfdb8e: Composer no longer re-serializes the whole streamed message on every update, stops the working-message shimmer when the agent settles, queries tmux focus without blocking the TUI, and keeps labels with newlines or tabs on one row. `/composer` now reports that it is TUI-only outside the interactive TUI instead of mounting components there.

## 1.0.0

### Major Changes

- 9897517: Composer now renders the whole bottom of pi's screen: the input box, the footer, the row above the box, and pi's working message and spinner. Pick a style (`box`, the default, or `slab`; both show the same status row and differ only in the input's chrome) and override any part of it with slots and items in `composer.json`. Key hints, where you slot them, are plain text. `/composer style <name>` tries a style for the session and `/composer preview` steps through every state.

  Breaking: `composer.json` has a new nested schema. Pre-1.0 keys (`boxedView`, `corners`, `glowStyle`, `sessionNameFormat`, …) are reported once and ignored; see "Migrating from 0.x" in the README. The statusline footer and the spinner verbs are now built in, so remove `@nicknisi/pi-statusline` and `@nicknisi/pi-spinner`.

  Also fixes: lines changed now count pi's edit diffs (they never appeared before), the context meter survives narrow panes, and pi's retry and compaction notices show wherever the working message is placed.

### Patch Changes

- 9897517: Include prompt-cache warming in the session cost. pi 1.5.1 warms caches between runs by default and records that spend as usage entries, which the cost item would otherwise skip. (Fixed in statusline on main; statusline is now retired and its footer lives in composer.)
- e434bdb: Ship `CHANGELOG.md` in the npm package so pi 1.5 can show what changed under "Extension Updates" after `pi update`.

## 0.4.1

### Patch Changes

- c4fbc3d: Restore focused-border updates in fullscreen Pi sessions, whose viewport listener consumes terminal focus events before extension input listeners run. Also initialize tmux focus from attached clients so background sessions start dim.

## 0.4.0

### Minor Changes

- 1847cbd: Add an extension API for the border inlay over pi's shared event bus (`pi.events`). Other extensions can push label text with `pi.events.emit('composer:set-label', { text })` (absent/empty text clears it, falling back to the session name), and composer emits `composer:label-request` on every session start so producers can re-push regardless of extension load order. Pushed labels go through the same format/colour/position/truncation pipeline as the session name.
- ccff6ab: Inlay the session name in the composer's border when the session has one (set via `/name`, `--name`, or the session-name extension's auto-naming). Long names are truncated with an ellipsis and the inlay hides when the composer is too narrow. New composer.json options: `sessionName` (default `true`), `sessionNameColor` (default `"muted"`), `sessionNamePosition` (`"right"` | `"left"`), `sessionNameFormat` (surround template, default `"─ {name} ─"`), `sessionNameMaxWidth` (cell cap, default `0` = fit the rule), and `sessionNameBorder` (`"top"` | `"bottom"`).

## 0.3.1

### Patch Changes

- d448614: Put the cursor at the end of a message recalled from history. pi-tui places the cursor at the start of an entry recalled with Up, so typing prepends to your own sentence; composer now overrides `navigateHistory` to move the cursor to the end after a successful Up recall. Down navigation, draft restoration, and boundary no-ops (Up at the oldest entry) keep their original cursor behavior.

## 0.3.0

### Minor Changes

- dae128d: Rename package: `@nicknisi/pi-chat-input` is now `@nicknisi/pi-composer`. Pure rename — no behavior changes. Breaking for existing installs: the config file moves from `configs/chat-input.json` to `configs/composer.json` (rename your file), the command is now `/composer`, and installs should point at `packages/composer`. The old npm package will be deprecated in favor of this one; version history carries over.

## 0.2.0

### Minor Changes

- d82ce71: Add working-state whimsy: the prefix glyph animates as a spinner and the border glows (pulse or shimmer) while pi is thinking, driven by `agent_start`/`agent_settled`. Nine built-in spinner presets (`spinnerStyle`: dots, disc, moon, star, orbit, corners, triangle, scanner, mini-scanner), each with a tuned default interval, plus custom frames via `spinnerFrames`. Fully configurable via `spinner`, `spinnerStyle`, `spinnerFrames`, `spinnerIntervalMs`, `spinnerColor`, `glow`, `glowStyle`, `glowColor`, and `glowPeriodMs` in `chat-input.json`. `spinnerColor` and `glowColor` also accept the special value `"rainbow"`, which hue-rotates once per `rainbowPeriodMs`.

  The pulse glow anchors on `borderColor` (not the focus-adjusted border), so the default `border`→`accent` pulse is visible out of the box even with `focusIndicator` on. New `/chat-input` command reloads `chat-input.json` in place (no restart) and previews the working animation for ~3 seconds; invalid JSON is now reported at startup (warning) and on reload (error, previous config kept) instead of silently falling back to defaults.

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

- cdfbc22: Resolve user config through pi's `getAgentDir()` instead of hardcoding `~/.pi/agent`, so these extensions honor `PI_CODING_AGENT_DIR` and work under harnesses that relocate the agent dir. Behavior is unchanged when the variable is unset.

  `artifacts` resolves diff2html's stylesheet with a direct `import.meta.resolve(...)` call instead of `createRequire`, keeping it loadable under jiti and in single-file bundles.

  `chat-input` now supports prefixes of any cell width. The layout math previously assumed a 1-cell prefix, so a two-cell `prefix` (e.g. `❮❯`) overflowed the box by one cell and under-indented continuation lines. Rendering is unchanged for 1-cell prefixes.

- 648e6df: Add repository/homepage metadata, MIT license field, and oxfmt-canonical package.json formatting for npm provenance links.
