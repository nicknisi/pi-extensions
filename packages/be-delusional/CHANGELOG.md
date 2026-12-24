# @nicknisi/pi-be-delusional

## 0.1.6

### Patch Changes

- Updated dependencies [8e4c252]
  - @nicknisi/pi-shared@0.18.1

## 0.1.5

### Patch Changes

- b4d11a2: - **pi-be-delusional:** Lazy-load `@earendil-works/pi-coding-agent` and `@nicknisi/pi-shared` when `/be-delusional` runs instead of eagerly importing them at module load, removing ~550-750ms of jiti startup overhead.
  - **pi-relay:** Startup cleanup no longer scans every directory in `~/.pi/agent/sessions/`. Each session now records its own session file, so checking whether it can be resumed is one lookup. Records from older versions check their `cwd`'s default directory first and only then fall back to one full scan. Sessions started with `--session-dir` now keep their address and alias while closed. Cleanup also skips needless `fsync` calls, never deletes a letter or a resumed session that shows up while it runs, and removes temporary files left behind by a crash.
- Updated dependencies [37fab68]
- Updated dependencies [75eec04]
- Updated dependencies [33c39b3]
  - @nicknisi/pi-shared@0.18.0

## 0.1.4

### Patch Changes

- Updated dependencies [f977787]
  - @nicknisi/pi-shared@0.17.0

## 0.1.3

### Patch Changes

- 667ce84: Choose one high-impact goal within the original scope, cover related bug paths, check for shortcuts, and ask for evidence appropriate to the task when the goal is out of reach.

## 0.1.2

### Patch Changes

- Updated dependencies [8cf06f5]
  - @nicknisi/pi-shared@0.16.0

## 0.1.1

### Patch Changes

- c33ea49: Show an animated indicator, recent tool calls, elapsed time, and the cancel command while /be-delusional rewrites a prompt.

## 0.1.0

### Minor Changes

- 565427d: Add /be-delusional to research a task in a read-only helper and return an ambitious, verifiable prompt to the editor without sending it.

### Patch Changes

- Updated dependencies [ad1670e]
  - @nicknisi/pi-shared@0.15.0
