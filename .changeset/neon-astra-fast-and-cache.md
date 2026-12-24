---
'@nicknisi/pi-fast': minor
'@nicknisi/pi-shared': patch
---

- **pi-fast:** Replace static Anthropic/Codex model ID allowlists with rule-based family/version matching (covering Claude 5+ including Opus/Sonnet 5.6 and GPT-5.4+/6+ including GPT-6.3 Astra automatically), add Cloudflare AI Gateway OpenAI priority support (`gpt-*`, `o3`, `o4-mini`), handle `service_tier_not_allowed` refusals, suppress Fast/tier propagation to subagent children by default (`subagents: false` config option), and add `/google-tier [standard|flex|priority|status]` for `google` and `cloudflare-google`.
- **pi-shared:** Default ephemeral subagent child sessions to `cacheRetention: 'short'` (preventing host `PI_CACHE_RETENTION=long` from levying extended-cache write surcharges on short-lived child runs while preserving explicit overrides like compaction's `'none'`) and disable background `cacheWarming` on children.
