---
'@nicknisi/pi-shared': minor
'@nicknisi/pi-subagents': minor
'@nicknisi/pi-workflows': minor
---

Add host-configured child `extensionPaths` (`string[] | (() => string[])`) to `createSubagentRuntime()`, `SubagentsOptions`, and `WorkflowsOptions`, and make child extension loading fail closed.

- `createSubagentRuntime({ extensionPaths })` resolves host extension paths fresh on every spawn and durable resume (merged ahead of per-spawn `SpawnOptions.extensionPaths`, never stored in `RunRecord.resume`). A throwing resolver fails closed as `crashed` without starting the child, and preserves `interrupted` on disk when resuming.
- `runChild()` now checks `DefaultResourceLoader` extension errors (and verifies requested local paths actually loaded) before `createAgentSession()`, failing closed instead of silently running a child without its extensions.
- `subagents(pi, { extensionPaths })` and `workflows(pi, { extensionPaths })` forward the option to their shared subagent runtime, and `subagents` strips any legacy persisted `resume.extensionPaths` when resuming interrupted runs.
