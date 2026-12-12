---
'@nicknisi/pi-shared': minor
'@nicknisi/pi-subagents': minor
'@nicknisi/pi-workflows': minor
---

Add host-configured child `extensionPaths` (`string[] | (() => string[])`) to `createSubagentRuntime()`, `SubagentsOptions`, and `WorkflowsOptions`, and make child extension loading fail closed.

- `createSubagentRuntime({ extensionPaths })` resolves host extension paths fresh against the host working directory (before any worktree switch) on every spawn and durable resume (merged ahead of per-spawn `SpawnOptions.extensionPaths`, never stored in `RunRecord.resume`). Throwing resolvers and extension resolution/load failures fail closed as `crashed` without starting the child, and preserve `interrupted` on disk when resuming.
- `runChild()` now resolves every extension spec via `DefaultPackageManager` and checks `DefaultResourceLoader` extension errors before `createAgentSession()`, failing closed on missing paths, offline uncached remote specs, and broken extensions while supporting symlinked package entries.
- `subagents(pi, { extensionPaths })` and `workflows(pi, { extensionPaths })` forward the option to their shared subagent runtime, and `subagents` strips any legacy persisted `resume.extensionPaths` when resuming interrupted runs.
