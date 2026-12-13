---
'@nicknisi/pi-shared': minor
'@nicknisi/pi-subagents': minor
---

Add optional conversation forking (`fork: true`) to `createSubagentRuntime().spawn()` and the `dispatch` tool so a child can start from a copy of the parent session's active branch while keeping its own hermetic tool allowlist, worktree isolation, durable resume, and isolated answer/usage accounting.
