---
'@nicknisi/pi-be-delusional': patch
'@nicknisi/pi-relay': patch
---

- **pi-be-delusional:** Lazy-load `@earendil-works/pi-coding-agent` and `@nicknisi/pi-shared` when `/be-delusional` runs instead of eagerly importing them at module load, removing ~550-750ms of jiti startup overhead.
- **pi-relay:** Startup cleanup no longer scans every directory in `~/.pi/agent/sessions/`. Each session now records its own session file, so checking whether it can be resumed is one lookup. Records from older versions check their `cwd`'s default directory first and only then fall back to one full scan. Sessions started with `--session-dir` now keep their address and alias while closed. Cleanup also skips needless `fsync` calls, never deletes a letter or a resumed session that shows up while it runs, and removes temporary files left behind by a crash.
