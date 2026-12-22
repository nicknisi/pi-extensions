---
'@nicknisi/pi-ask-user-question': minor
---

**Breaking:** the event channels now use the package's own namespace: `ask-user-question:prompt`, `ask-user-question:blocked`, `ask-user-question:answer` and `ask-user-question:answer-result` (previously `rpiv:ask-user:*`). Payloads are unchanged. Code that uses the exported `ASK_USER_*_EVENT` constants needs no changes; update any hardcoded channel strings.
