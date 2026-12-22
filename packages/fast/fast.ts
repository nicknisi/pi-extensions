import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { GoogleTier } from './config.js';

export type { GoogleTier };

export const ANTHROPIC_FAST_BETA = 'fast-mode-2026-02-01';
export const ANTHROPIC_FAST_SPEED = 'fast';
// The Codex backend rejects `fast` ("Unsupported service_tier: fast"); Codex CLI sends
// `priority`, which the public API also treats as Fast mode.
export const OPENAI_FAST_SERVICE_TIER = 'priority';

const ANTHROPIC_PROVIDER_ID = 'anthropic';
const ANTHROPIC_API_ID = 'anthropic-messages';
// Fast mode is generally available on Claude 5+ Opus/Sonnet/Fable/Mythos models;
// only these two older preview IDs still require the research-preview beta flag.
const ANTHROPIC_BETA_MODELS = new Set(['claude-opus-5', 'claude-opus-4-8']);
/** Standard-speed cooldown after a Fast-mode 429/529. */
export const DEFAULT_COOLDOWN_MS = 60_000;

const OPENAI_PROVIDER_ID = 'openai-codex';
const OPENAI_API_ID = 'openai-codex-responses';
const CLOUDFLARE_GATEWAY_PROVIDER_ID = 'cloudflare-ai-gateway';
const OPENAI_RESPONSES_API_ID = 'openai-responses';
const OPENAI_GATEWAY_O_MODELS = new Set(['o3', 'o3-2025-04-16', 'o4-mini', 'o4-mini-2025-04-16']);
const GOOGLE_TIER_PROVIDERS = new Set(['google', 'cloudflare-google']);
const GOOGLE_TIER_APIS = new Set(['google-generative-ai', 'google-interactions']);

function parseMajorMinor(id: string, pattern: RegExp): [number, number] | undefined {
  const match = pattern.exec(id);
  if (!match) return undefined;
  const major = Number(match[1]);
  const minor = match[2] !== undefined ? Number(match[2]) : 0;
  return Number.isFinite(major) && Number.isFinite(minor) ? [major, minor] : undefined;
}

function isAnthropicFastModel(id: string): boolean {
  if (id === 'claude-opus-4-8') return true;
  const version = parseMajorMinor(id, /^claude-(?:opus|sonnet|fable|mythos)-(\d+)(?:[.-](\d+))?(?:$|-)/);
  return version !== undefined && version[0] >= 5;
}

function isCodexFastModel(id: string): boolean {
  // GPT-5.5 was retired for ChatGPT sign-in; mini models do not expose Codex Fast.
  if (/-mini(?:$|-)/i.test(id)) return false;
  const version = parseMajorMinor(id, /^gpt-(\d+)(?:\.(\d+))?(?:$|-)/);
  if (!version) return false;
  return version[0] >= 6 || (version[0] === 5 && version[1] >= 4 && version[1] !== 5);
}

function isGatewayOpenAiFastModel(id: string): boolean {
  if (OPENAI_GATEWAY_O_MODELS.has(id)) return true;
  if (/-nano(?:$|-)/i.test(id)) return false;
  // Version floor excludes non-OpenAI routes like gpt-oss-* as well as older GPT-3.5/4/4o IDs.
  const version = parseMajorMinor(id, /^gpt-(\d+)(?:\.(\d+))?(?:$|-)/);
  if (!version) return false;
  return version[0] >= 5 || (version[0] === 4 && version[1] >= 1);
}

type SelectedModel = NonNullable<ExtensionContext['model']>;
type PayloadRecord = Record<string, unknown>;

export type FastOverride = 'auto' | 'on' | 'off';
export type FastProvider = 'anthropic' | 'openai';

export interface FastState {
  override: FastOverride;
  enabledByDefault: boolean;
  lastInjectedAt?: number;
  lastInjectedModel?: string;
  /** Epoch ms until which requests run at standard speed after a Fast-mode rate limit. */
  cooldownUntil?: number;
  /** provider/model keys whose account or workspace refused Fast mode this session. */
  unavailable?: Set<string>;
  /** Session Google request tier override or configured default. */
  googleTier?: GoogleTier;
  /** Epoch ms until which Google priority requests fall back to standard after a rate limit. */
  googleCooldownUntil?: number;
  /** `provider/model:tier` keys refused by Google this session. */
  googleUnavailable?: Set<string>;
}

export interface FastEligibility {
  eligible: boolean;
  modelKey: string;
  provider?: FastProvider;
  reason?: string;
}

function isPayloadRecord(payload: unknown): payload is PayloadRecord {
  return typeof payload === 'object' && payload !== null && !Array.isArray(payload);
}

export function isFastEnabled(state: FastState): boolean {
  if (state.override === 'on') return true;
  if (state.override === 'off') return false;
  return state.enabledByDefault;
}

export function describeFastMode(state: FastState): string {
  if (state.override === 'on') return 'on (session override)';
  if (state.override === 'off') return 'off (session override)';
  return state.enabledByDefault ? 'on (config default)' : 'off (config default)';
}

export function getFastEligibility(model: ExtensionContext['model'], openAiUsingOAuth: boolean): FastEligibility {
  if (!model) return { eligible: false, modelKey: 'no-model', reason: 'no model is selected' };

  const key = `${model.provider}/${model.id}`;
  if (model.provider === ANTHROPIC_PROVIDER_ID) {
    if (model.api !== ANTHROPIC_API_ID) {
      return {
        eligible: false,
        modelKey: key,
        reason: `current API is ${model.api}, not ${ANTHROPIC_API_ID}`,
      };
    }

    if (!isAnthropicFastModel(model.id)) {
      return {
        eligible: false,
        modelKey: key,
        reason: 'Anthropic Fast mode requires Claude 5+ (Opus, Sonnet, Fable, or Mythos) or Claude Opus 4.8',
      };
    }

    return { eligible: true, modelKey: key, provider: 'anthropic' };
  }

  if (model.provider === OPENAI_PROVIDER_ID) {
    if (model.api !== OPENAI_API_ID) {
      return {
        eligible: false,
        modelKey: key,
        reason: `current API is ${model.api}, not ${OPENAI_API_ID}`,
      };
    }

    if (!isCodexFastModel(model.id)) {
      return {
        eligible: false,
        modelKey: key,
        reason: 'Codex Fast mode requires non-mini GPT-5.4+ or GPT-6+ (excluding retired GPT-5.5)',
      };
    }

    if (!openAiUsingOAuth) {
      return {
        eligible: false,
        modelKey: key,
        reason: 'ChatGPT OAuth is required for Codex Fast mode',
      };
    }

    return { eligible: true, modelKey: key, provider: 'openai' };
  }

  if (model.provider === CLOUDFLARE_GATEWAY_PROVIDER_ID) {
    if (model.api !== OPENAI_RESPONSES_API_ID) {
      return {
        eligible: false,
        modelKey: key,
        reason: `gateway Fast mode requires ${OPENAI_RESPONSES_API_ID}, not ${model.api}`,
      };
    }

    if (!isGatewayOpenAiFastModel(model.id)) {
      return {
        eligible: false,
        modelKey: key,
        reason: 'Cloudflare AI Gateway Fast mode currently supports non-nano GPT-4.1+/5+/6+ and o3/o4-mini models',
      };
    }

    return { eligible: true, modelKey: key, provider: 'openai' };
  }

  return {
    eligible: false,
    modelKey: key,
    reason: `current provider ${model.provider} is not supported`,
  };
}

export function isGoogleTier(value: string): value is GoogleTier {
  return value === 'standard' || value === 'flex' || value === 'priority';
}

export function isGoogleTierEligible(model: ExtensionContext['model']): boolean {
  return !!model && GOOGLE_TIER_PROVIDERS.has(model.provider) && GOOGLE_TIER_APIS.has(model.api);
}

export function isGoogleCoolingDown(state: FastState, now = Date.now()): boolean {
  return state.googleCooldownUntil !== undefined && now < state.googleCooldownUntil;
}

export function isGoogleTierUnavailable(state: FastState, modelKey: string, tier: GoogleTier): boolean {
  return state.googleUnavailable?.has(`${modelKey}:${tier}`) ?? false;
}

export function injectGoogleTierPayload(
  payload: unknown,
  model: SelectedModel,
  tier: GoogleTier | undefined,
  state?: FastState,
  now = Date.now(),
): PayloadRecord | undefined {
  // Standard is Google's native default; omit the field so `/google-tier standard`
  // always restores a clean field-free request and overrides any configured flex/priority default.
  if (!tier || tier === 'standard' || !isGoogleTierEligible(model) || !isPayloadRecord(payload)) return undefined;
  if (typeof payload.model !== 'string' || (payload.model !== model.id && payload.model !== `models/${model.id}`)) {
    return undefined;
  }
  const modelKey = `${model.provider}/${model.id}`;
  if (state) {
    if (isGoogleTierUnavailable(state, modelKey, tier)) return undefined;
    // Never silently upgrade half-price Flex to Standard on capacity limits; only cool down Priority.
    if (tier === 'priority' && isGoogleCoolingDown(state, now)) return undefined;
  }

  if (model.api === 'google-interactions') {
    if ('service_tier' in payload) return undefined;
    return { ...payload, service_tier: tier };
  }

  const config = payload.config;
  if (config !== undefined && !isPayloadRecord(config)) return undefined;
  if (isPayloadRecord(config) && 'serviceTier' in config) return undefined;
  return { ...payload, config: { ...(isPayloadRecord(config) ? config : {}), serviceTier: tier } };
}

export function isCoolingDown(state: FastState, now = Date.now()): boolean {
  return state.cooldownUntil !== undefined && now < state.cooldownUntil;
}

const EXPLICIT_SERVICE_TIER_REJECTION =
  /\bservice_tier_not_allowed\b|(?:invalid|unsupported|unknown|unrecognized|disallowed)\s+(?:(?:field|name|value|parameter|enum(?:\s+value)?|request\s+field)\s+)?(?:for\s+)?["'`]?(?:config\.)?service_?tier["'`]?|["'`]?(?:config\.)?service_?tier["'`]?(?:\s+(?:flex|priority|standard|value))?\s+(?:is\s+)?(?:not\s+(?:available|supported|allowed|enabled)|unsupported|invalid|unknown|unrecognized|disallowed)/i;

/**
 * True for transient rate-limit, overload, capacity, or 5xx errors that must
 * never permanently disable Fast or downgrade half-price Flex to Standard.
 */
export function isTransientFailure(errorMessage: string, status?: number): boolean {
  if (isRateLimitOrOverloadError(errorMessage, status)) return true;
  if (status !== undefined && status >= 500) return true;
  return (
    /\bUNAVAILABLE\b/.test(errorMessage) ||
    /^(?:5\d\d)\b|\((?:5\d\d)\)|\b(?:temporar(?:y|ily)|due to capacity|at capacity|capacity|overloaded|try again|service unavailable)\b/i.test(
      errorMessage.trim(),
    )
  );
}

/**
 * Record a model whose plan or workspace refuses Fast mode, e.g. Codex's
 * "Fast mode isn't available for the selected model in your workspace" or an
 * explicit `service_tier` rejection.
 * Returns true when the error was that permanent refusal.
 */
export function noteFastUnavailable(
  state: FastState,
  errorMessage: string,
  modelKey: string,
  status?: number,
): boolean {
  if (isTransientFailure(errorMessage, status)) return false;
  if (
    !/mode isn't available for the selected model|fast mode.*not (?:available|supported) (?:for|on|in)\b/i.test(
      errorMessage,
    ) &&
    !EXPLICIT_SERVICE_TIER_REJECTION.test(errorMessage)
  )
    return false;
  (state.unavailable ??= new Set()).add(modelKey);
  return true;
}

export function isFastUnavailable(state: FastState, modelKey: string): boolean {
  return state.unavailable?.has(modelKey) ?? false;
}

/**
 * Record a Google request tier that the provider explicitly rejected as invalid
 * or unsupported for a model/account. Unrelated validation errors that merely
 * mention the tier (e.g. invalid temperature) and transient capacity errors are
 * ignored. Returns true when the error was a permanent tier refusal.
 */
export function noteGoogleTierUnavailable(
  state: FastState,
  errorMessage: string,
  modelKey: string,
  tier: GoogleTier,
  status?: number,
): boolean {
  if (tier === 'standard' || isTransientFailure(errorMessage, status)) return false;
  if (!EXPLICIT_SERVICE_TIER_REJECTION.test(errorMessage)) return false;
  (state.googleUnavailable ??= new Set()).add(`${modelKey}:${tier}`);
  return true;
}

/**
 * How long a rate-limited response asks the client to wait, from `retry-after-ms`
 * or `retry-after` (seconds or an HTTP date), read the same way pi-ai's retry does.
 * Undefined when neither header gives a positive delay.
 */
export function retryAfterMs(headers: Record<string, string>, now = Date.now()): number | undefined {
  const ms = Number.parseFloat(headers['retry-after-ms'] ?? '');
  if (Number.isFinite(ms) && ms > 0) return ms;
  const value = headers['retry-after'];
  if (!value) return undefined;
  const seconds = Number.parseFloat(value);
  const delay = Number.isNaN(seconds) ? Date.parse(value) - now : seconds * 1000;
  return Number.isFinite(delay) && delay > 0 ? delay : undefined;
}

export function isRateLimitOrOverloadError(errorMessage: string, status?: number): boolean {
  if (status === 429 || status === 529) return true;
  return /^(429|529)\b|\((429|529)\)|rate_limit_error|rate_limit_exceeded|overloaded_error|RESOURCE_EXHAUSTED/i.test(
    errorMessage.trim(),
  );
}

/**
 * Start a standard-speed cooldown after a Fast-mode request is rate limited or
 * over capacity. Provider SDK errors read like `429 {"type":"error",...}` or
 * `cloudflare-ai-gateway API error (429): ...`. The cooldown lasts `waitMs`
 * (the failed response's retry-after) when known, else a fixed minute: pi
 * before 1.6.1, WebSocket transports and errors inside a started stream report
 * no failed response. A longer cooldown already running (e.g. from a subagent
 * child) is kept.
 * Returns the cooldown end, or undefined when the error is something else.
 */
export function noteFastError(
  state: FastState,
  errorMessage: string,
  now = Date.now(),
  waitMs: number = DEFAULT_COOLDOWN_MS,
  status?: number,
): number | undefined {
  if (!isRateLimitOrOverloadError(errorMessage, status)) return undefined;
  state.cooldownUntil = Math.max(state.cooldownUntil ?? 0, now + waitMs);
  return state.cooldownUntil;
}

/**
 * Start a standard-tier cooldown after a Google Priority request is rate
 * limited or over capacity. Flex is intentionally not cooled down to Standard
 * so capacity errors never silently upgrade half-price traffic to paid Standard.
 */
export function noteGoogleTierError(
  state: FastState,
  errorMessage: string,
  now = Date.now(),
  waitMs: number = DEFAULT_COOLDOWN_MS,
  status?: number,
): number | undefined {
  if (!isRateLimitOrOverloadError(errorMessage, status)) return undefined;
  state.googleCooldownUntil = Math.max(state.googleCooldownUntil ?? 0, now + waitMs);
  return state.googleCooldownUntil;
}

type Cost = { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };

/**
 * Anthropic bills Fast mode at 2x standard rates (cache multipliers apply on
 * top), but pi-ai prices every response at the standard rate.
 */
export function withFastCost<T extends { usage: { cost: Cost } }>(message: T): T {
  const { input, output, cacheRead, cacheWrite, total } = message.usage.cost;
  const cost = {
    input: input * 2,
    output: output * 2,
    cacheRead: cacheRead * 2,
    cacheWrite: cacheWrite * 2,
    total: total * 2,
  };
  return { ...message, usage: { ...message.usage, cost: { ...message.usage.cost, ...cost } } };
}

export function injectFastPayload(
  payload: unknown,
  model: SelectedModel,
  eligibility: FastEligibility,
  state: FastState,
  now = Date.now(),
): PayloadRecord | undefined {
  if (!isFastEnabled(state) || !eligibility.eligible || !eligibility.provider) return undefined;
  if (isCoolingDown(state, now) || isFastUnavailable(state, eligibility.modelKey)) return undefined;
  if (!isPayloadRecord(payload) || payload.model !== model.id) return undefined;

  if (eligibility.provider === 'anthropic') {
    if ('speed' in payload) return undefined;
    state.lastInjectedAt = now;
    state.lastInjectedModel = eligibility.modelKey;
    if (!ANTHROPIC_BETA_MODELS.has(model.id)) return { ...payload, speed: ANTHROPIC_FAST_SPEED };
    // pi sends betas in the payload and the SDK turns them into the
    // anthropic-beta header; appending here keeps every beta pi computed.
    const betas = Array.isArray(payload.betas) ? payload.betas : [];
    return { ...payload, speed: ANTHROPIC_FAST_SPEED, betas: [...new Set([...betas, ANTHROPIC_FAST_BETA])] };
  }

  if ('service_tier' in payload) return undefined;
  state.lastInjectedAt = now;
  state.lastInjectedModel = eligibility.modelKey;
  return { ...payload, service_tier: OPENAI_FAST_SERVICE_TIER };
}
