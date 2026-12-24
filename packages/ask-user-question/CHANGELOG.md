# @nicknisi/pi-ask-user-question

## 0.3.1

### Patch Changes

- cd4930e: Register `relay` with `exposure: "deferred"` so it loads on demand via `tool_search`, and trim redundant global `promptGuidelines` across `relay`, `artifacts`, `ask_user_question`, and `dispatch` (keeping parameter details on tool descriptions and schemas).

## 0.3.0

### Minor Changes

- 0f22c1d: **Breaking:** the event channels now use the package's own namespace: `ask-user-question:prompt`, `ask-user-question:blocked`, `ask-user-question:answer` and `ask-user-question:answer-result` (previously `rpiv:ask-user:*`). There is no deprecation window: the old channels are no longer emitted or listened to. Payloads are unchanged. Code that uses the exported `ASK_USER_*_EVENT` constants needs no changes; update any hardcoded channel strings.

### Patch Changes

- 33c39b3: Load faster in pi: relative imports now name the real `.ts` files, so pi's extension loader no longer probes about 150 missing paths for each import. The compiled `dist/` output still uses `.js`.

## 0.2.0

### Minor Changes

- 2fc9659: Update the AFK timeout message so the agent keeps going when you step away instead of stopping on scope or direction choices, and make the message configurable via `timeoutMessage` in `~/.pi/agent/configs/ask-user-question.json`. After 5 minutes without interaction, the built-in message now tells the model to pick its recommended option (or best judgment) and proceed with reversible work, pausing only on unrequested destructive, irreversible, or external actions.

## 0.1.2

### Patch Changes

- d751983: Support pi 1.6.0, where component `render()` returns a cached `readonly string[]`.

## 0.1.1

### Patch Changes

- 6bfdb8e: Aborting an `ask_user_question` call in an RPC host now closes the host's open dialog and cancels the questionnaire instead of waiting for an answer. The questionnaire UI is now pre-warmed only in interactive terminal sessions, and the README's reference docs ship with the package.

## 0.1.0

### Minor Changes

- d54a07c: New package: a fork of `@juicesharp/rpiv-ask-user-question` with an AFK timeout. If a questionnaire goes untouched for 5 minutes, the dialog closes and the agent is told the user is away: continue already-authorized work, but treat nothing as approval or as an answer to a scope or safety question. The first key the dialog receives stops the timer. Config moves to `~/.pi/agent/configs/ask-user-question.json`.
