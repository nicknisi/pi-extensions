# @nicknisi/pi-relay

## 0.7.4

### Patch Changes

- cd4930e: Register `relay` with `exposure: "deferred"` so it loads on demand via `tool_search`, and trim redundant global `promptGuidelines` across `relay`, `artifacts`, `ask_user_question`, and `dispatch` (keeping parameter details on tool descriptions and schemas).

## 0.7.3

### Patch Changes

- 3e3cbcf: Match replies and withdrawals to the original peer and clear only the corresponding incoming or outgoing ask.
- b4d11a2: - **pi-be-delusional:** Lazy-load `@earendil-works/pi-coding-agent` and `@nicknisi/pi-shared` when `/be-delusional` runs instead of eagerly importing them at module load, removing ~550-750ms of jiti startup overhead.
  - **pi-relay:** Startup cleanup no longer scans every directory in `~/.pi/agent/sessions/`. Each session now records its own session file, so checking whether it can be resumed is one lookup. Records from older versions check their `cwd`'s default directory first and only then fall back to one full scan. Sessions started with `--session-dir` now keep their address and alias while closed. Cleanup also skips needless `fsync` calls, never deletes a letter or a resumed session that shows up while it runs, and removes temporary files left behind by a crash.
- 33c39b3: Load faster in pi: relative imports now name the real `.ts` files, so pi's extension loader no longer probes about 150 missing paths for each import. The compiled `dist/` output still uses `.js`.

## 0.7.2

### Patch Changes

- f977787: Flush live session presence asynchronously and skip duplicate status and name updates. Keep atomic publication, ordered writes, and durable shutdown.

## 0.7.1

### Patch Changes

- 6bfdb8e: Fix directory listing on Intel Macs (64-bit-inode `readdir`) and refuse 32-bit Linux cleanly, discard malformed letters instead of retrying them forever, and route replies that arrive during an ask's receipt wait to the waiting ask. `watch` now reports idle↔working changes and can no longer crash pi on an unreadable root, `/relay log <non-number>` shows 50 entries, and status stays `working` until pi settles.

## 0.7.0

### Minor Changes

- e434bdb: Show expand hints with the `keyText` pi passes to renderers, so they follow your configured keybindings. If `app.tools.expand` has no key, the hint is left out. Requires pi 1.5.0 or later.

### Patch Changes

- e434bdb: Ship `CHANGELOG.md` in the npm package so pi 1.5 can show what changed under "Extension Updates" after `pi update`.

## 0.6.1

### Patch Changes

- 0d6c783: Drop `uniqueItems` from the `llm_council` and `relay` tool schemas. OpenAI strict function schemas reject the keyword, which broke every request in GPT sessions with a 400. Duplicate council members are still rejected at runtime, and relay already ignores duplicate session IDs.

## 0.6.0

### Minor Changes

- 1099bbe: Add an optional `wake` field to `Letter`. A letter with `wake: false` is delivered into the receiving session's context without triggering a model turn; absent or `true` wakes the session as before. An ask is never quiet: core `deposit` refuses `wake: false` on an ask, and delivery wakes an ask regardless, since the receiver must take a turn to answer. Backward compatible: old readers ignore the field, old writers never set it, and a letter whose `wake` is not a boolean is still delivered as waking mail rather than dropped. Core `deposit` validates that `wake`, when present, is a boolean.

## 0.5.0

### Minor Changes

- 1e338d3: Add `register`, `heartbeat`, and `unregister` to `@nicknisi/pi-relay/core` so non-Pi hosts can appear in the relay, be messaged by name, and keep an alias.

## 0.4.1

### Patch Changes

- b67617e: Adopt pi 1.x tool metadata. Rarely used tools (`list_agent_runs`, `read_agent_url`, `ast_search`, `ast_rewrite`, `codesearch`, `codefetch`, `llm_council`, `fleet`, `workflow`) register as `deferred`, so they stay out of the system prompt when the built-in `tool_search` is on; without it they are declared directly as before (new `declareUnlessSearchable` helper in pi-shared). Every tool in these packages gains `annotations` for permission extensions (worst-case hints for `dispatch` and `workflow`), and `list_agent_runs` returns `structuredContent` for codemode scripts.

## 0.4.0

### Minor Changes

- 97cc0e1: Add bounded, filtered, paginated session discovery (all presence states by default, online sessions first) and exact full Pi session-ID targeting. Resolve replies to ordinary received messages from the active transcript branch after reload. Persist exact durable delivery acknowledgements and report uncertain delivery when mail disappears without proof. Preserve descriptor-relative filesystem safety and fix Linux directory cleanup. Stop session timers and settle waiting asks on shutdown while retaining the original sender identity.

## 0.3.5

### Patch Changes

- 561fad7: Declare `typebox` as a `"*"` peer dependency instead of a direct dependency so pi's host-provided copy is used (fixes the extension loader warning about duplicate runtime modules).

## 0.3.4

### Patch Changes

- 5634f30: Fail relay load with a clear error on Bun <= 1.3.14 instead of letting koffi's GC finalizer abort the process (oven-sh/bun#39263, fixed upstream after 1.3.14); newer Bun and Node load normally

## 0.3.3

### Patch Changes

- 1e79dec: Fail relay load with a clear error on Bun <= 1.3.14 instead of letting koffi's GC finalizer abort the process (oven-sh/bun#39263, fixed upstream after 1.3.14); newer Bun and Node load normally

## 0.3.2

### Patch Changes

- 70dfe5a: Resolve the relay root before opening it, so a symlinked pi home no longer disables relay entirely. The filesystem hardening refuses user-controlled ancestor symlinks, which is correct for ongoing operations but rejected the common dotfiles arrangement (`~/.pi -> ~/Developer/dotfiles/home/.pi`) — and since pi keeps everything under `~/.pi`, registration failed on every start. The root is now resolved once, up front, so later operations traverse only real directories and no user symlink remains in the path to swap. Startup failures are also recorded and reported instead of discarded, so the tools name the real cause rather than reporting that `session_start` has not run.

## 0.3.1

### Patch Changes

- 08ac02d: Fix silent letter loss on delivery failure. `pi.sendMessage` swallows asynchronous errors, so the old drain-then-deliver flow could delete a letter from the inbox without the session ever receiving it, while the sender's receipt still reported "delivered". The inbox now drains through durable claims: a letter is deleted only after the session accepts it, failed deliveries are requeued for retry, crash-stranded claims are recovered on session start, and redeliveries are deduped by message id (seeded from the transcript). Fixes #79.

## 0.3.0

### Minor Changes

- 28c1157: Add a narrow, traversal- and symlink-safe `@nicknisi/pi-relay/core` export for registry, mailbox, and policy operations and types, usable from plain Node without installing Pi or TUI packages. Harden Relay storage with canonical directories, no-follow file access, and random exclusive temporary files.

### Patch Changes

- b52f80a: Close Relay filesystem TOCTOU gaps by rejecting user-controlled symlinked root ancestors, safely canonicalizing protected system aliases such as macOS `/var`, and pinning root and child directory descriptors across record, alias, audit, mailbox, ask, receipt, watch, and durable inbox-claim operations. Mailbox filenames now contain the complete validated message id, preventing same-millisecond prefix collisions and allowing receipts to track the exact letter. Core consumers can atomically claim an inbox, recover stable claim/file tokens after a crash, safely read letters without following symlinks, and acknowledge or requeue them after fsyncing their own journal.

## 0.2.0

### Minor Changes

- 82bdcd2: Durable claimable aliases and explicit thread tokens. `claim { to: "@ci" }` binds an @alias to this session's address — persisted in the registry (survives restart), last-claim-wins, swept when the owning session's record is reaped (resumable-but-offline keeps both). Any session can target `to: "@ci"`. Thread tokens are now explicit: every send/ask returns its message id and `reply` requires `replyTo` (the ask/message id or unique prefix) — the inferred-single-pending-ask fallback is removed so identical calls no longer change semantics based on invisible broker state.
- 82bdcd2: Append-only audit log written from the deposit/deliver choke points (mailbox.ts) so drain-as-receipt no longer destroys evidence. Every send/ask/reply/cancel/deliver appends one line-delimited JSON record to `<PI_RELAY_DIR>/audit.log` with timestamp, event, kind, from/to addresses, and message id — never the full body (≤80-char preview only). New `/relay log [N]` command renders the last N entries (default 50); survives corrupt lines and is `0600`/append-only.
- 82bdcd2: Broadcast and presence watch. `send` with `to: "*"` fans out to every other session and `to: "cwd"` to sessions in this session's cwd — implemented as N atomic deposits through the existing deposit path so the rate cap still bounds total fan-out; dedupe is now per-peer (loop-breaking stays per-peer) so one body reaches distinct peers instead of being dropped after the first, and each delivery gets its own audit line + receipt verdict. `watch { to }` subscribes this session to a peer's presence transitions; a 5s unref'd poller surfaces offline↔idle↔working changes as `relay:notify` system messages without waking a busy agent. A standalone `pi relay` CLI is intentionally deferred as a core-runtime concern.

## 0.1.0

### Minor Changes

- 94bbfe6: New package: brokerless session-to-session messaging (renamed from the briefly-published `@nicknisi/pi-intercom@0.0.0`, itself a drop-in replacement for nicobailon/pi-intercom). File mailbox under `~/.pi/agent/relay/` — no daemon; addresses survive `pi -c` resume; offline sessions collect mail on return; consumption-is-the-receipt delivery; pid+heartbeat presence; structural loop-breaking; authority-boundary preamble on every delivery. One `relay` tool (list, list-cwd, send, ask, reply, pending, cancel, status) plus `/relay`.
- 29eaae8: TUI surfaces for the platform: dispatch gets live per-task progress (renderCall/renderResult with council-style status trees) plus a background-runs widget; `/fleet` is now an interactive overlay with drill-down run details (text fallback when headless); intercom deliveries render as styled peer-mail cards with an aligned `/intercom` listing; codemode gets renderCall/renderResult with collapsed output, log tree, and error states.

### Patch Changes

- cacb4cc: Fleet/runtime hardening: startup GC of run artifacts (7-day retention, removes patches + worktrees too) and reaping of ghost `running` records from dead host processes; `fleet` gains `action: 'cancel'` for live runs; `fleet result` shows worktree handoff and transcript; concurrent `dispatch` calls no longer cross-wire the live progress tree (keyed by toolCallId). Workflow `sharesTree` handoff now lists untracked files and marks 64KB truncation explicitly. Intercom: live-peer receipts poll up to ~3s before settling on `queued` (fixes watch-latency false queued). Repo: the smoke suite is now committed (`scripts/smoke-stack.sh`) with a CI job that runs it when ANTHROPIC_API_KEY is configured.
