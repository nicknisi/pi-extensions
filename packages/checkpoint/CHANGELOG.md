# @nicknisi/pi-checkpoint

## 0.3.2

### Patch Changes

- 33c39b3: Load faster in pi: relative imports now name the real `.ts` files, so pi's extension loader no longer probes about 150 missing paths for each import. The compiled `dist/` output still uses `.js`.

## 0.3.1

### Patch Changes

- 6bfdb8e: Unpassed threshold flags now fall back to 60%/70%/10% of the window when the 225k/250k/20k defaults don't fit the model (e.g. 200k models), instead of blocking every tool. Pending or failed handoffs now still compact after /fork or /clone, `/self-compact-now` no longer re-sends a continuation that is already queued or delivered, malformed saved handoff state is ignored instead of crashing, and the retention check no longer re-reads settings files on every request.

## 0.3.0

### Minor Changes

- 9897517: The context-meter handshake now talks to composer: Checkpoint listens for `composer:context-bar` and asks with `composer:request-context-bar` (formerly `statusline:*`). With composer 1.0 showing a `context` item, Checkpoint colours it and hides its own widget, as it did with statusline.

### Patch Changes

- e434bdb: Ship `CHANGELOG.md` in the npm package so pi 1.5 can show what changed under "Extension Updates" after `pi update`.

## 0.2.3

### Patch Changes

- 72d8cc5: checkpoint: switching to a model with a larger context window now lifts the hard-cutoff tool lock when usage is below the new cutoff, unless a handoff is pending. statusline: the tmux session name is resolved once per session instead of with a synchronous `tmux` call on every tool call.

## 0.2.2

### Patch Changes

- 7093f96: Preserve credential-resolved endpoints and the session thinking level for all compaction paths, fixing GitHub Copilot Business/Enterprise summarization failures. Include the last compaction error when refusing to replace a pending handoff note.

## 0.2.1

### Patch Changes

- 561fad7: Declare `typebox` as a `"*"` peer dependency instead of a direct dependency so pi's host-provided copy is used (fixes the extension loader warning about duplicate runtime modules).

## 0.2.0

### Minor Changes

- d6c0542: Require Pi 0.87.0 for safe turn-boundary guidance and deferred continuation scheduling. Acknowledge handoffs only after the continuation is journaled, recover unanswered notes without recompacting, and reject early checkpoints before locking tools. Refresh model-facing usage guidance per request, steer busy manual checkpoint requests at the next tool boundary, and strengthen summary instructions to preserve verified progress and unfinished work.
- d6c0542: Add Checkpoint (renamed from self-compact before release): a note-bearing `self_compact` tool that checkpoints a long-running agent, replaces the summary instruction, and resumes the exact next action after compaction without another human prompt. Includes configurable soft/warning/hard thresholds (`--compact-soft-at`, `--compact-at`, `--compact-buffer`), an editable `--compact-prompt` override, a 20-cell context widget, and `/self-compact-info` / `/self-compact-now` commands.

### Patch Changes

- d6c0542: Color the existing statusline context bar using self-compaction thresholds. Hide the duplicate Checkpoint widget when the statusline is active, while preserving standalone fallbacks and the footer's existing remaining-context display.
