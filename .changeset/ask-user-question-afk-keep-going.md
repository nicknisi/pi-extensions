---
'@nicknisi/pi-ask-user-question': minor
---

Update the AFK timeout message so the agent keeps going when you step away instead of stopping on scope or direction choices, and make the message configurable via `timeoutMessage` in `~/.pi/agent/configs/ask-user-question.json`. After 5 minutes without interaction, the built-in message now tells the model to pick its recommended option (or best judgment) and proceed with reversible work, pausing only on unrequested destructive, irreversible, or external actions.
