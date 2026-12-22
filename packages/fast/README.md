# @nicknisi/pi-fast

Toggle the premium low-latency inference modes exposed by Anthropic and OpenAI without leaving Pi or maintaining provider-specific request patches. The extension adds `/fast`, injects the supported provider setting into outgoing requests, and shows a compact `fast` footer status only when the current model can actually use it.

Fast mode trades higher usage cost for faster output. It does not change the selected model, its intelligence, or its capabilities.

## What it adds

- **Commands:**
  - `/fast` — toggle Fast mode for the current Pi session.
  - `/google-tier [standard|flex|priority|status]` — select the Google request tier (`standard`, half-price `flex`, or paid `priority`) for `google` and `cloudflare-google` models.
- **Footer status:** `fast` while Fast mode is enabled and the selected model is eligible, `fast (cooldown)` while a rate limit has dropped it to standard speed, or `google:flex` / `google:priority` when a non-standard Google tier is active. Disable it with `showStatus`.
- **Provider request hooks:**
  - Anthropic: adds `speed: "fast"` to Messages API payloads. For the two older research-preview models (Opus 5 and Opus 4.8) it also appends the `fast-mode-2026-02-01` beta to the payload's `betas`, keeping every beta pi computed.
  - OpenAI Codex and Cloudflare AI Gateway: adds `service_tier: "priority"` to OAuth-backed Codex Responses and Cloudflare AI Gateway OpenAI Responses payloads.
  - Google (`google` and `cloudflare-google`): adds `config.serviceTier` on `google-generative-ai` or top-level `service_tier` on `google-interactions` for `flex` and `priority`; `standard` omits the field to restore Google's native default.
- **Fast-mode pricing:** Anthropic replies sent at Fast speed are recorded at 2x the standard cost, since pi prices every reply at the standard rate.
- **Rate-limit fallback:** a Fast-mode `429`/`529` switches the session to standard speed for 60 seconds, so pi's automatic retry resends at standard speed.
- **Plan fallback:** if the provider refuses Fast mode for a model on your plan or workspace (including `service_tier_not_allowed`), that model uses standard speed for the rest of the session and Pi tells you to send the message again.
- **Subagents and workflows:** children spawned by `dispatch`, `workflow`, and other `@nicknisi/pi-shared` runtime users stay at standard speed by default so background work does not burn 2x+ multipliers. Set `"subagents": true` in `fast.json` to propagate Fast mode and Google tiers to children.
- **Config:** a global default plus an optional trusted project override.

No tools, keybindings, widgets, overlays, or custom message/entry types.

## Install

From npm after the package is published:

```bash
pi install npm:@nicknisi/pi-fast
```

From a local checkout:

```bash
pi install ~/Developer/pi-extensions/packages/fast
```

## Usage

Run the command with no arguments:

```text
/fast
```

Each invocation toggles a session override:

- If Fast mode is currently off, `/fast` turns it on for the session.
- If Fast mode is currently on, `/fast` turns it off for the session.
- The notification reports whether the current model is active or why it is ineligible.
- Starting, resuming, forking, or reloading a session resets the override to the configured default.

Arguments are intentionally not accepted. Use `/fast`, not `/fast on` or `/fast status`.

## Supported providers and models

Eligibility uses provider, API, and family/version rules so new point releases work without updating a static ID list, while plan/model refusals auto-pause Fast mode per model for the session.

| Provider                       | Required Pi API                                | Supported models                                                                                  | Injected request setting                           |
| ------------------------------ | ---------------------------------------------- | ------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `anthropic`                    | `anthropic-messages`                           | Claude 5+ (`opus`, `sonnet`, `fable`, `mythos`) and `claude-opus-4-8`                             | `speed: "fast"` (+ beta on Opus 5 / Opus 4.8 only) |
| `openai-codex`                 | `openai-codex-responses`                       | Non-mini `gpt-5.4+` and `gpt-6+` (excluding retired `gpt-5.5`; requires ChatGPT OAuth)            | `service_tier: "priority"`                         |
| `cloudflare-ai-gateway`        | `openai-responses`                             | Non-nano `gpt-4.1+` / `gpt-5+` / `gpt-6+`, `o3`, `o3-2025-04-16`, `o4-mini`, `o4-mini-2025-04-16` | `service_tier: "priority"`                         |
| `google` / `cloudflare-google` | `google-generative-ai` / `google-interactions` | All models on those APIs via `/google-tier [standard\|flex\|priority]`                            | `config.serviceTier` or top-level `service_tier`   |

OpenAI Codex eligibility also requires ChatGPT OAuth (`/login` in Pi). Cloudflare AI Gateway routes use gateway auth and do not require OAuth.

The Codex backend rejects `service_tier: "fast"` with `400 Unsupported service_tier: fast`. `priority` is what Codex CLI sends, and OpenAI's API documents the two values as equivalent. GPT-5.5 is excluded because Codex retired it for ChatGPT sign-in on 14 October 2026.

Anthropic Fast mode on Claude Fable 5.2, Claude Mythos 5.2, and Claude Opus 5.5 is generally available on the first-party Claude API: no beta header or access request, with a default Fast-mode rate limit. On Opus 5 it is a research preview, and on Opus 4.8 it is deprecated (removed 30 November 2026); both need the beta and account access, and without access the API answers Fast requests with `429`. It is not available on Amazon Bedrock, Google Cloud, or Claude Platform on AWS.

Claude Opus 4.6 and 4.7 are deliberately excluded. Anthropic no longer offers Fast mode on those models: 4.6 silently runs at standard speed, while 4.7 rejects `speed: "fast"`.

## Configuration

Copy the example for a global default:

```bash
mkdir -p ~/.pi/agent/configs
cp fast.example.json ~/.pi/agent/configs/fast.json
```

Default config:

```json
{
  "enabled": false,
  "showStatus": true,
  "subagents": false
}
```

| Field        | Type                                 | Default   | Description                                                                                   |
| ------------ | ------------------------------------ | --------- | --------------------------------------------------------------------------------------------- |
| `enabled`    | `boolean`                            | `false`   | Fast-mode state at session start, before a `/fast` session override.                          |
| `showStatus` | `boolean`                            | `true`    | Show `fast` or `google:<tier>` in Pi's footer while active on an eligible model.              |
| `subagents`  | `boolean`                            | `false`   | Propagate Fast mode and Google tiers to `@nicknisi/pi-shared` subagent and workflow children. |
| `googleTier` | `"standard" \| "flex" \| "priority"` | _(unset)_ | Optional default Google request tier before a `/google-tier` session override.                |

Config precedence, from lowest to highest:

1. Built-in defaults.
2. Global config: `<agentDir>/configs/fast.json` (normally `~/.pi/agent/configs/fast.json`; honors `PI_CODING_AGENT_DIR`).
3. Trusted project config: the nearest `.pi/configs/fast.json` found while walking from `ctx.cwd` toward the filesystem root.
4. The in-memory `/fast` override for the current session.

Project config is ignored unless `ctx.isProjectTrusted()` is true. Config is reloaded on `session_start`; run `/reload` or start another session after editing it. Malformed JSON or non-boolean known fields produce a warning and fall back to the lower-precedence value. Unknown fields are ignored.

A project override can contain only the value it needs to change:

```json
{
  "enabled": true
}
```

## Request behavior

The extension is conservative about request mutation:

1. It checks the active provider, API, model ID, and—on Codex—OAuth auth.
2. It verifies that the provider payload's `model` exactly matches Pi's selected model.
3. It returns a complete cloned payload with the added fields; Pi's `before_provider_request` hook treats returned values as full replacements.
4. If a payload already contains `speed` or `service_tier`, that explicit value wins and the extension leaves the payload unchanged.

For Anthropic, pi puts its betas in the payload's `betas` array, and the SDK turns that array into the `anthropic-beta` header. The extension appends the Fast beta to that array rather than setting the header: any `anthropic-beta` header an extension sets replaces pi's computed list, which would drop betas pi needs (such as the mid-conversation effort betas on Opus 5).

## Cost and performance caveats

- **Higher cost or credit use.** Fast mode is a premium service tier. Review the linked provider pricing before enabling it by default.
- **Anthropic prompt caches are speed-specific.** Switching between standard and Fast mode causes a prompt-cache miss because the two speeds do not share cached prefixes.
- **Anthropic capacity is separate.** Fast mode has dedicated rate limits and may return `429` or `529`. The extension then uses standard speed for as long as the failed response's `retry-after` (or `retry-after-ms`) header asks, and relies on pi's automatic retry (`retry.enabled`, on by default) to resend the failed request, which always goes at standard speed. When pi reports no failed response (pi before 1.6.1, the Codex WebSocket transport, or an error inside an already started stream), it uses standard speed for 60 seconds.
- **Anthropic Fast costs 2x.** Every supported model is billed at twice its standard rate, with prompt-caching multipliers on top. The extension doubles the recorded cost of Fast replies so footers and cost totals match.
- **Codex credit multipliers vary by model.** See OpenAI's Codex Fast pricing for the current rate per model. Codex replies keep pi's standard cost estimate: the backend reports `service_tier: "default"` even for priority requests, so Fast use there is not reflected in recorded cost.
- **Faster output is not lower time-to-first-token.** Anthropic describes the gain as output tokens per second; OpenAI's Codex documentation describes a supported-model speed increase.
- **Model support changes.** Family/version rules let newly released models work immediately; if a provider rejects Fast mode for a new model or workspace, refusal handling pauses Fast mode for that model for the session.

Provider documentation:

- [Anthropic Fast mode](https://platform.claude.com/docs/en/build-with-claude/fast-mode)
- [OpenAI API Fast mode](https://developers.openai.com/api/docs/guides/fast-mode)
- [Codex speed and credit usage](https://developers.openai.com/codex/speed)

## Dependencies

- `@earendil-works/pi-coding-agent` (peer, `*`) — extension hooks, model/auth context, config directory helpers, slash commands, notifications, and footer status.
- Node built-ins: `node:fs` and `node:path` for config loading.

- `@nicknisi/pi-shared` (`workspace:*`) — `childExtensions()`, the registry that loads Fast mode's request hook into subagent children.

## Caveats

- Provider payload fields and beta headers are provider-specific wire contracts. Pi exposes the interception hooks, but a provider can change its accepted values independently of Pi.
- The extension relies on `before_provider_request` replacing the entire payload when it returns a value, on pi sending Anthropic betas through the payload's `betas` array, and on `message_end` carrying the provider error for failed requests and accepting a replacement message (used to record the Fast cost).
- `/fast` is session-local and is not persisted. Set `enabled` in config for a persistent default.
- Children follow the most recently started session in the process. With one pi session per process (the normal CLI case) that's always the right one; an SDK host running several sessions in one process shares a single child hook.
- The footer confirms that the extension considers Fast mode active; it does not inspect the provider response's reported tier/speed. Provider-side downgrade, missing preview entitlement, capacity errors, and billing remain authoritative.

## Development

From the repository root:

```bash
pnpm vitest run packages/fast
pnpm typecheck
pnpm lint
pnpm format:check
pnpm build
```

Smoke-test extension loading with a scratch agent directory:

```bash
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
PI_CODING_AGENT_DIR="$tmp" pi --no-extensions -e packages/fast/index.ts --list-models
```
