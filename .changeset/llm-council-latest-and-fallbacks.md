---
'@nicknisi/pi-llm-council': minor
'@nicknisi/pi-shared': patch
---

Auto-resolve configured and default council members and chairman to the latest available version in each model family (normalizing `.` vs `-` separators and skipping dated snapshots or `:batch`/`:free` variants), while keeping explicit per-call overrides pinned unless missing. Add fallback chains across authenticated providers, explicit `fallbacks` lists in config, graceful partial runs when individual members cannot be resolved, chairman fallback to the session model or a working member, and runtime fallback retries on non-abort provider errors (stopping retries if a non-read-only tool already executed, using `executedTools` now reported on `SpawnFailure`).
