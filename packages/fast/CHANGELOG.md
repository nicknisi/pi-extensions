# @nicknisi/pi-fast

## 0.6.1

### Patch Changes

- Updated dependencies [8e4c252]
  - @nicknisi/pi-shared@0.18.1

## 0.6.0

### Minor Changes

- 37fab68: - **pi-fast:** Replace static Anthropic/Codex model ID allowlists with rule-based family/version matching (covering Claude 5+ including Opus/Sonnet 5.6 and GPT-5.4+/6+ including GPT-6.3 Astra automatically), add Cloudflare AI Gateway OpenAI priority support (`gpt-*`, `o3`, `o4-mini`), handle `service_tier_not_allowed` refusals, suppress Fast/tier propagation to subagent children by default (`subagents: false` config option), and add `/google-tier [standard|flex|priority|status]` for `google` and `cloudflare-google`.
  - **pi-shared:** Default ephemeral subagent child sessions to `cacheRetention: 'short'` (preventing host `PI_CACHE_RETENTION=long` from levying extended-cache write surcharges on short-lived child runs while preserving explicit overrides like compaction's `'none'`) and disable background `cacheWarming` on children.

### Patch Changes

- 33c39b3: Load faster in pi: relative imports now name the real `.ts` files, so pi's extension loader no longer probes about 150 missing paths for each import. The compiled `dist/` output still uses `.js`.
- Updated dependencies [37fab68]
- Updated dependencies [75eec04]
- Updated dependencies [33c39b3]
  - @nicknisi/pi-shared@0.18.0

## 0.5.5

### Patch Changes

- f977787: Expose lightweight shared helpers through subpath exports so extensions that only use those helpers no longer load the subagent and workflow runtimes.
- Updated dependencies [f977787]
  - @nicknisi/pi-shared@0.17.0

## 0.5.4

### Patch Changes

- Updated dependencies [8cf06f5]
  - @nicknisi/pi-shared@0.16.0

## 0.5.3

### Patch Changes

- Updated dependencies [ad1670e]
  - @nicknisi/pi-shared@0.15.0

## 0.5.2

### Patch Changes

- Updated dependencies [c8f5bc1]
  - @nicknisi/pi-shared@0.14.0

## 0.5.1

### Patch Changes

- Updated dependencies [51af509]
- Updated dependencies [7f8fc08]
  - @nicknisi/pi-shared@0.13.0

## 0.5.0

### Minor Changes

- 8f130d1: After a Fast-mode 429 or 529, use standard speed for as long as the response's `retry-after` (or `retry-after-ms`) header asks. pi's automatic retry of the failed request still always goes at standard speed, and a longer cooldown already running is kept. pi 1.6.1 reports failed Anthropic and OpenAI responses to extensions. The fixed 60-second cooldown stays as the fallback when no failed response is reported: older pi, the Codex WebSocket transport, and errors inside an already started stream.

## 0.4.4

### Patch Changes

- Updated dependencies [3f237a6]
  - @nicknisi/pi-shared@0.12.0

## 0.4.3

### Patch Changes

- 6bfdb8e: The `fast (cooldown)` footer now clears when the cooldown ends.
- Updated dependencies [6bfdb8e]
  - @nicknisi/pi-shared@0.11.1

## 0.4.2

### Patch Changes

- Updated dependencies [760fe48]
  - @nicknisi/pi-shared@0.11.0

## 0.4.1

### Patch Changes

- Updated dependencies [9ec3ab2]
  - @nicknisi/pi-shared@0.10.1

## 0.4.0

### Minor Changes

- d619d63: Fix Fast mode on OpenAI Codex: send `service_tier: "priority"`, because the Codex backend rejects `"fast"` with a 400. Add Fast mode for Claude Fable 5.2, Claude Mythos 5.2, GPT-6.1 Terra, GPT-6.2 Astra, and GPT-6.2 Sol, drop the retired GPT-5.5, record Anthropic Fast replies at their 2x cost, and fall back to standard speed for a model when the plan or workspace refuses Fast mode.

### Patch Changes

- e434bdb: Ship `CHANGELOG.md` in the npm package so pi 1.5 can show what changed under "Extension Updates" after `pi update`.

## 0.3.4

### Patch Changes

- Updated dependencies [fcb686c]
  - @nicknisi/pi-shared@0.10.0

## 0.3.3

### Patch Changes

- Updated dependencies [a9f4d1a]
- Updated dependencies [15ddcd3]
  - @nicknisi/pi-shared@0.9.0

## 0.3.2

### Patch Changes

- Updated dependencies [245ee0f]
  - @nicknisi/pi-shared@0.8.1

## 0.3.1

### Patch Changes

- Updated dependencies [7801bfc]
  - @nicknisi/pi-shared@0.8.0

## 0.3.0

### Minor Changes

- bafed19: Support Fast mode on Claude Opus 5.5 (generally available, no beta header) and the GPT-6 Codex models. Send the preview beta through the payload's `betas` so pi's own betas are kept (the old header override dropped the mid-conversation effort betas on Opus 5), and fall back to standard speed for 60 seconds after a Fast-mode 429/529.
- c22cede: Fast mode now reaches subagent and workflow children: they follow the session's `/fast` toggle and share its rate-limit cooldown. The shared runtime gains `childExtensions()`, a registry of inline extensions loaded into every child.

### Patch Changes

- Updated dependencies [c22cede]
- Updated dependencies [01de359]
- Updated dependencies [79ab2c6]
- Updated dependencies [db67986]
  - @nicknisi/pi-shared@0.7.0

## 0.2.0

### Minor Changes

- 24a9f8e: Add a Fast mode extension for supported Anthropic Claude and OpenAI Codex models, with trusted global/project config, safe provider request injection, a session toggle, and active-model footer status.
