---
'@nicknisi/pi-handoff': patch
---

Send a routing `sessionId` on the one-off `/handoff` model call, with prompt caching disabled. Providers that require session routing, such as OpenCode Go, no longer reject the request with `400 MissingSessionID`.
