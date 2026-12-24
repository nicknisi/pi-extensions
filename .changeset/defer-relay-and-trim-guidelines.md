---
'@nicknisi/pi-relay': patch
'@nicknisi/pi-artifacts': patch
'@nicknisi/pi-ask-user-question': patch
'@nicknisi/pi-subagents': patch
---

Register `relay` with `exposure: "deferred"` so it loads on demand via `tool_search`, and trim redundant global `promptGuidelines` across `relay`, `artifacts`, `ask_user_question`, and `dispatch` (keeping parameter details on tool descriptions and schemas).
