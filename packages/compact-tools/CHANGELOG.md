# @nicknisi/pi-compact-tools

## 0.3.12

### Patch Changes

- 13135c8: Show a `[truncated]` badge before the expand hint on collapsed tool results when Pi truncates output or spills full output to a file, keeping the two-line layout while preserving full truncation details on expansion.

## 0.3.11

### Patch Changes

- Updated dependencies [8e4c252]
  - @nicknisi/pi-shared@0.18.1

## 0.3.10

### Patch Changes

- 75eec04: - **pi-ast-grep, pi-cloak, pi-claude-compat:** Align path handling with the active Pi host: on Pi ≥ 1.11 keep leading `@` literal and (in `pi-claude-compat`) try paths as written before macOS/plain-space fallbacks, while retaining legacy `@`-stripping and Unicode-space normalization on Pi < 1.11.
  - **pi-compact-tools:** Cache expanded `Frame.render()` output across unchanged renders so Pi 1.11's unchanged-component and `ToolExecutionComponent.selfLines` caches apply to expanded tool rows too.
  - **pi-shared:** Add the `clef-2` preset (`cloudflare-workers-ai/@cf/cloudflare/clef-2`) to `CLASSIFIER_PRESETS`, and dispose self-created fallback `ModelRuntime` instances via `ModelRuntime.dispose()` (leaving borrowed parent runtimes untouched).
- Updated dependencies [37fab68]
- Updated dependencies [75eec04]
- Updated dependencies [33c39b3]
  - @nicknisi/pi-shared@0.18.0

## 0.3.9

### Patch Changes

- f977787: Expose lightweight shared helpers through subpath exports so extensions that only use those helpers no longer load the subagent and workflow runtimes.
- Updated dependencies [f977787]
  - @nicknisi/pi-shared@0.17.0

## 0.3.8

### Patch Changes

- Updated dependencies [8cf06f5]
  - @nicknisi/pi-shared@0.16.0

## 0.3.7

### Patch Changes

- Updated dependencies [ad1670e]
  - @nicknisi/pi-shared@0.15.0

## 0.3.6

### Patch Changes

- Updated dependencies [c8f5bc1]
  - @nicknisi/pi-shared@0.14.0

## 0.3.5

### Patch Changes

- Updated dependencies [51af509]
- Updated dependencies [7f8fc08]
  - @nicknisi/pi-shared@0.13.0

## 0.3.4

### Patch Changes

- Updated dependencies [3f237a6]
  - @nicknisi/pi-shared@0.12.0

## 0.3.3

### Patch Changes

- 6bfdb8e: Collapsed previews now skip pi's `... (N earlier lines)` truncation hint so long bash output shows real output, collapsed rows respect `outputPad` like expanded rows, and collapsed lines are cached per width with large results scanned only up to 64 KB.
- Updated dependencies [6bfdb8e]
  - @nicknisi/pi-shared@0.11.1

## 0.3.2

### Patch Changes

- Updated dependencies [760fe48]
  - @nicknisi/pi-shared@0.11.0

## 0.3.1

### Patch Changes

- Updated dependencies [9ec3ab2]
  - @nicknisi/pi-shared@0.10.1

## 0.3.0

### Minor Changes

- e434bdb: Show expand hints with the `keyText` pi passes to renderers, so they follow your configured keybindings. If `app.tools.expand` has no key, the hint is left out. Requires pi 1.5.0 or later.

### Patch Changes

- e434bdb: Ship `CHANGELOG.md` in the npm package so pi 1.5 can show what changed under "Extension Updates" after `pi update`.

## 0.2.5

### Patch Changes

- Updated dependencies [fcb686c]
  - @nicknisi/pi-shared@0.10.0

## 0.2.4

### Patch Changes

- Updated dependencies [a9f4d1a]
- Updated dependencies [15ddcd3]
  - @nicknisi/pi-shared@0.9.0

## 0.2.3

### Patch Changes

- Updated dependencies [245ee0f]
  - @nicknisi/pi-shared@0.8.1

## 0.2.2

### Patch Changes

- Updated dependencies [7801bfc]
  - @nicknisi/pi-shared@0.8.0

## 0.2.1

### Patch Changes

- Updated dependencies [c22cede]
- Updated dependencies [01de359]
- Updated dependencies [79ab2c6]
- Updated dependencies [db67986]
  - @nicknisi/pi-shared@0.7.0

## 0.2.0

### Minor Changes

- b67617e: Move to public pi APIs. orchestrate: the goal evaluator is a single `ctx.modelRegistry.streamSimple()` call instead of a sub-session built on a private runtime, and self-paced loops tick from `agent_settled` instead of a 1.5s timer (needs pi >=0.87). compact-tools: uses `pi.registerToolRenderer()` instead of patching `ToolExecutionComponent` (needs pi >=1.0.1; collapsed rows no longer hide inline images). adr: writes a `decision_records` system prompt section instead of replacing the whole prompt each run, keeping prompt caching intact (needs pi >=0.86).

### Patch Changes

- Updated dependencies [b67617e]
- Updated dependencies [b67617e]
- Updated dependencies [b67617e]
- Updated dependencies [17c4f48]
  - @nicknisi/pi-shared@0.6.0

## 0.1.1

### Patch Changes

- Updated dependencies [561fad7]
  - @nicknisi/pi-shared@0.5.2

## 0.1.0

### Minor Changes

- ea1e6c3: Add compact tool displays with human-readable headers, one preview line, and native success/error backgrounds for all tools. Preserve original expanded rendering through Ctrl+O and fullscreen clicks without changing tool results or model context.
