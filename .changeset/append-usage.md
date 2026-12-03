---
'@nicknisi/pi-shared': minor
'@nicknisi/pi-subagents': patch
'@nicknisi/pi-workflows': patch
'@nicknisi/pi-llm-council': patch
'@nicknisi/pi-answer': patch
'@nicknisi/pi-session-name': patch
'@nicknisi/pi-heads-up': patch
'@nicknisi/pi-btw': patch
'@nicknisi/pi-recap': patch
'@nicknisi/pi-handoff': patch
'@nicknisi/pi-orchestrate': patch
---

Count side model calls in the session's cost. On pi 1.8+, subagent, workflow and council runs, plus the model calls behind answer, session-name, heads-up, btw, recap, handoff and the goal evaluator, record their usage with `pi.appendUsage()`, so pi's footer cost and `/session` stats include them. Older pi is unaffected. shared adds `recordUsage()` and an `appendUsage` option on `createSubagentRuntime`.
