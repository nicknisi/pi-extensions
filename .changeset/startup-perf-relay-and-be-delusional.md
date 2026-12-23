---
'@nicknisi/pi-be-delusional': patch
'@nicknisi/pi-relay': patch
---

- **pi-be-delusional:** Lazy-load `@earendil-works/pi-coding-agent` and `@nicknisi/pi-shared` when `/be-delusional` runs instead of eagerly importing them at module load, removing ~550-750ms of jiti startup overhead.
- **pi-relay:** Check each offline record's `cwd` session-slug directory directly during startup `sweep()` instead of scanning all of `~/.pi/agent/sessions/` (falling back to a cached full scan only when `cwd` is missing or malformed), skip `acks.sync()` (`fsync`) in `sweepAcknowledgements` when no expired files were unlinked, and use empty-directory-only removal for unexpired records so concurrent deposits can never be deleted during sweep.
