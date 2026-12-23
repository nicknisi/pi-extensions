---
'@nicknisi/pi-be-delusional': patch
'@nicknisi/pi-relay': patch
---

- **pi-be-delusional:** Lazy-load `@earendil-works/pi-coding-agent` and `@nicknisi/pi-shared` when `/be-delusional` runs instead of eagerly importing them at module load, removing ~800ms of jiti startup overhead.
- **pi-relay:** Defer dead-session `sweep()` off the synchronous `session_start` critical path, check each offline record's `cwd` session-slug directory before falling back to scanning all of `~/.pi/agent/sessions/`, and skip `acks.sync()` (`fsync`) in `sweepAcknowledgements` when no expired files were unlinked.
