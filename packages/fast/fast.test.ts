import { describe, expect, it } from 'vitest';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import {
  ANTHROPIC_FAST_BETA,
  DEFAULT_COOLDOWN_MS,
  getFastEligibility,
  injectFastPayload,
  injectGoogleTierPayload,
  isCoolingDown,
  isFastEnabled,
  isGoogleTierEligible,
  noteFastError,
  noteFastUnavailable,
  noteGoogleTierUnavailable,
  retryAfterMs,
  withFastCost,
  type FastState,
} from './fast.ts';

type SelectedModel = NonNullable<ExtensionContext['model']>;

function model(provider: string, id: string, api: string): SelectedModel {
  return { provider, id, api } as SelectedModel;
}

function state(overrides: Partial<FastState> = {}): FastState {
  return { override: 'auto', enabledByDefault: true, ...overrides };
}

describe('getFastEligibility', () => {
  it.each([
    'claude-opus-4-8',
    'claude-opus-5',
    'claude-opus-5-5',
    'claude-opus-5-6',
    'claude-sonnet-5-6',
    'claude-fable-5-2',
    'claude-mythos-5-2',
    'claude-opus-6',
  ])('supports current and future Anthropic Fast model %s', (id) => {
    expect(getFastEligibility(model('anthropic', id, 'anthropic-messages'), false)).toMatchObject({
      eligible: true,
      provider: 'anthropic',
    });
  });

  it.each(['claude-opus-4-6', 'claude-opus-4-7', 'claude-haiku-5-5'])(
    'rejects unsupported Anthropic Fast model %s',
    (id) => {
      expect(getFastEligibility(model('anthropic', id, 'anthropic-messages'), false).eligible).toBe(false);
    },
  );

  it('requires ChatGPT OAuth for OpenAI Codex', () => {
    const selected = model('openai-codex', 'gpt-5.6-sol', 'openai-codex-responses');
    expect(getFastEligibility(selected, false)).toMatchObject({ eligible: false });
    expect(getFastEligibility(selected, true)).toMatchObject({ eligible: true, provider: 'openai' });
  });

  it.each([
    'gpt-6-astra',
    'gpt-6-luna',
    'gpt-6-sol',
    'gpt-6.1-sol',
    'gpt-6.1-terra',
    'gpt-6.2-astra',
    'gpt-6.2-sol',
    'gpt-6.3-astra',
    'gpt-6.4-astra',
    'gpt-7-sol',
  ])('supports Codex Fast model %s', (id) => {
    expect(getFastEligibility(model('openai-codex', id, 'openai-codex-responses'), true).eligible).toBe(true);
  });

  it.each(['gpt-4.1', 'gpt-5.4', 'gpt-6.3-astra', 'gpt-6.2-sol', 'o3', 'o4-mini'])(
    'supports Cloudflare AI Gateway priority model %s without OAuth',
    (id) => {
      expect(getFastEligibility(model('cloudflare-ai-gateway', id, 'openai-responses'), false)).toMatchObject({
        eligible: true,
        provider: 'openai',
      });
    },
  );

  it.each(['gpt-oss-120b', 'gpt-4.1-nano', 'gpt-5-nano', 'gpt-4o', 'gpt-3.5-turbo', 'grok-4.5'])(
    'rejects unsupported Cloudflare AI Gateway model %s on openai-responses',
    (id) => {
      expect(getFastEligibility(model('cloudflare-ai-gateway', id, 'openai-responses'), false).eligible).toBe(false);
    },
  );

  it('rejects non-OpenAI or non-Responses Cloudflare AI Gateway models', () => {
    expect(
      getFastEligibility(model('cloudflare-ai-gateway', 'claude-opus-5-5', 'anthropic-messages'), false).eligible,
    ).toBe(false);
  });

  it.each(['gpt-5.5', 'gpt-5.5-pro', 'gpt-5.5-codex'])(
    'rejects GPT-5.5 family variant %s, which Codex retired for ChatGPT sign-in',
    (id) => {
      expect(getFastEligibility(model('openai-codex', id, 'openai-codex-responses'), true).eligible).toBe(false);
    },
  );

  it('rejects unsupported APIs and model IDs', () => {
    expect(getFastEligibility(model('anthropic', 'claude-opus-5', 'openai-responses'), false).eligible).toBe(false);
    expect(getFastEligibility(model('openai-codex', 'gpt-5.4', 'openai-responses'), true).eligible).toBe(false);
    expect(getFastEligibility(model('openai-codex', 'gpt-5.4-mini', 'openai-codex-responses'), true).eligible).toBe(
      false,
    );
  });
});

describe('injectFastPayload', () => {
  it('injects Anthropic speed without a beta for generally available Opus 5.5', () => {
    const selected = model('anthropic', 'claude-opus-5-5', 'anthropic-messages');
    const current = state();

    expect(
      injectFastPayload(
        { model: selected.id, messages: [], betas: ['mid-conversation-output-config-2026-07-01'] },
        selected,
        getFastEligibility(selected, false),
        current,
        123,
      ),
    ).toEqual({
      model: selected.id,
      messages: [],
      betas: ['mid-conversation-output-config-2026-07-01'],
      speed: 'fast',
    });
    expect(current).toMatchObject({ lastInjectedAt: 123, lastInjectedModel: 'anthropic/claude-opus-5-5' });
  });

  it('appends the preview beta to the betas pi computed instead of replacing them', () => {
    const selected = model('anthropic', 'claude-opus-5', 'anthropic-messages');
    const piBetas = ['oauth-2025-04-20', 'mid-conversation-output-config-2026-07-01', ANTHROPIC_FAST_BETA];

    expect(
      injectFastPayload({ model: selected.id, betas: piBetas }, selected, getFastEligibility(selected, false), state()),
    ).toEqual({ model: selected.id, betas: piBetas, speed: 'fast' });
    expect(injectFastPayload({ model: selected.id }, selected, getFastEligibility(selected, false), state())).toEqual({
      model: selected.id,
      betas: [ANTHROPIC_FAST_BETA],
      speed: 'fast',
    });
  });

  it('injects the priority service tier, which the Codex backend accepts for Fast mode', () => {
    const selected = model('openai-codex', 'gpt-6.2-sol', 'openai-codex-responses');
    const eligibility = getFastEligibility(selected, true);

    expect(injectFastPayload({ model: selected.id }, selected, eligibility, state())).toEqual({
      model: selected.id,
      service_tier: 'priority',
    });
  });

  it('preserves explicit provider settings', () => {
    const anthropic = model('anthropic', 'claude-opus-5', 'anthropic-messages');
    const openai = model('openai-codex', 'gpt-5.4', 'openai-codex-responses');

    expect(
      injectFastPayload(
        { model: anthropic.id, speed: 'standard' },
        anthropic,
        getFastEligibility(anthropic, false),
        state(),
      ),
    ).toBeUndefined();
    expect(
      injectFastPayload(
        { model: openai.id, service_tier: 'default' },
        openai,
        getFastEligibility(openai, true),
        state(),
      ),
    ).toBeUndefined();
  });

  it('does nothing when disabled or when the payload model differs', () => {
    const selected = model('anthropic', 'claude-opus-5', 'anthropic-messages');
    const eligibility = getFastEligibility(selected, false);

    expect(
      injectFastPayload({ model: selected.id }, selected, eligibility, state({ override: 'off' })),
    ).toBeUndefined();
    expect(injectFastPayload({ model: 'other' }, selected, eligibility, state())).toBeUndefined();
    expect(isFastEnabled(state({ override: 'off' }))).toBe(false);
  });
});

describe('withFastCost', () => {
  it('doubles every cost component and keeps token counts', () => {
    const message = {
      role: 'assistant',
      usage: { input: 100, output: 50, cost: { input: 0.4, output: 1, cacheRead: 0.02, cacheWrite: 0.5, total: 1.92 } },
    };
    expect(withFastCost(message)).toEqual({
      role: 'assistant',
      usage: { input: 100, output: 50, cost: { input: 0.8, output: 2, cacheRead: 0.04, cacheWrite: 1, total: 3.84 } },
    });
    expect(message.usage.cost.total).toBe(1.92);
  });
});

describe('rate-limit cooldown', () => {
  it.each([
    '429 {"type":"error","error":{"type":"rate_limit_error","message":"Fast mode rate limit"}}',
    '529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
    'cloudflare-ai-gateway API error (429): {"error":{"code":"rate_limit_exceeded","message":"Rate limit reached"}}',
  ])('falls back to standard speed after %s', (message) => {
    const selected = model('anthropic', 'claude-opus-5-5', 'anthropic-messages');
    const eligibility = getFastEligibility(selected, false);
    const current = state();

    expect(noteFastError(current, message, 1_000)).toBe(1_000 + DEFAULT_COOLDOWN_MS);
    expect(isCoolingDown(current, 1_001)).toBe(true);
    expect(injectFastPayload({ model: selected.id }, selected, eligibility, current, 1_001)).toBeUndefined();
    expect(
      injectFastPayload({ model: selected.id }, selected, eligibility, current, 1_000 + DEFAULT_COOLDOWN_MS),
    ).toEqual({ model: selected.id, speed: 'fast' });
  });

  it('triggers cooldown from HTTP 429/529 status even when the error message has a custom provider prefix', () => {
    const current = state();
    expect(noteFastError(current, 'gateway throttled request', 1_000, 5_000, 429)).toBe(6_000);
    expect(noteFastError(current, 'upstream busy', 1_000, 9_000, 529)).toBe(10_000);
  });

  it('does not permanently disable Fast on temporary, 5xx, or capacity messages', () => {
    const current = state();
    expect(
      noteFastUnavailable(current, '529 Fast mode is temporarily not available', 'anthropic/claude-opus-5-6'),
    ).toBe(false);
    expect(
      noteFastUnavailable(
        current,
        '503 Fast mode is not available for this model due to capacity',
        'anthropic/claude-opus-5-6',
        503,
      ),
    ).toBe(false);
    expect(
      noteFastUnavailable(current, 'Fast mode is not available for this model', 'anthropic/claude-opus-5-6', 503),
    ).toBe(false);
    expect(current.unavailable).toBeUndefined();
  });

  it('pauses Fast on generic service_tier invalid or unsupported rejections', () => {
    const current = state();
    expect(noteFastUnavailable(current, '400 Invalid value for service_tier', 'cloudflare-ai-gateway/gpt-5.4')).toBe(
      true,
    );
    expect(current.unavailable?.has('cloudflare-ai-gateway/gpt-5.4')).toBe(true);
  });

  it('ignores unrelated Google INVALID_ARGUMENT errors and 503 capacity errors mentioning serviceTier', () => {
    const current = state();
    expect(
      noteGoogleTierUnavailable(
        current,
        '400 INVALID_ARGUMENT: invalid temperature for serviceTier flex',
        'cloudflare-google/gemini-4-neon',
        'flex',
      ),
    ).toBe(false);
    expect(
      noteGoogleTierUnavailable(
        current,
        '503 serviceTier flex is not available due to capacity',
        'cloudflare-google/gemini-4-neon',
        'flex',
        503,
      ),
    ).toBe(false);
    expect(current.googleUnavailable).toBeUndefined();

    // Explicit tier rejections still disable that (model, tier).
    expect(
      noteGoogleTierUnavailable(
        current,
        '400 INVALID_ARGUMENT: Unknown name "serviceTier" at generation_config',
        'cloudflare-google/gemini-4-neon',
        'flex',
      ),
    ).toBe(true);
    expect(current.googleUnavailable?.has('cloudflare-google/gemini-4-neon:flex')).toBe(true);
  });

  it('stops requesting Fast for a model the plan refuses, and only that model', () => {
    const sol = model('openai-codex', 'gpt-6.2-sol', 'openai-codex-responses');
    const astra = model('openai-codex', 'gpt-6.2-astra', 'openai-codex-responses');
    const current = state();
    const refusal =
      "Codex error: Fast mode isn't available for the selected model in your workspace. Choose Standard speed or another model.";

    expect(noteFastUnavailable(current, '429 rate_limit_error', 'openai-codex/gpt-6.2-sol')).toBe(false);
    expect(noteFastUnavailable(current, refusal, 'openai-codex/gpt-6.2-sol')).toBe(true);
    expect(
      noteFastUnavailable(
        current,
        '400 {"error":{"code":"service_tier_not_allowed"}}',
        'cloudflare-ai-gateway/gpt-6.3-astra',
      ),
    ).toBe(true);
    expect(injectFastPayload({ model: sol.id }, sol, getFastEligibility(sol, true), current)).toBeUndefined();
    expect(injectFastPayload({ model: astra.id }, astra, getFastEligibility(astra, true), current)).toEqual({
      model: astra.id,
      service_tier: 'priority',
    });
  });

  it('lasts as long as the failed response asks when it says', () => {
    const current = state();
    expect(noteFastError(current, '429 {"type":"rate_limit_error"}', 1_000, 7_000)).toBe(8_000);
  });

  it('keeps a longer cooldown that is already running', () => {
    const current = state({ cooldownUntil: 31_000 });
    expect(noteFastError(current, '429 {"type":"rate_limit_error"}', 1_000, 5_000)).toBe(31_000);
  });

  it.each([
    [{ 'retry-after': '12' }, 12_000],
    [{ 'retry-after': '1.5' }, 1_500],
    [{ 'retry-after-ms': '250', 'retry-after': '12' }, 250],
    [{ 'retry-after': new Date(1_000 + 30_000).toUTCString() }, 30_000],
    [{ 'retry-after-ms': '1e309', 'retry-after': '5' }, 5_000],
    [{ 'retry-after': '1e309' }, undefined],
    [{ 'retry-after': '0' }, undefined],
    [{ 'retry-after': 'soon' }, undefined],
    [{}, undefined],
  ])('reads %o as a %s ms wait', (headers, expected) => {
    expect(retryAfterMs(headers, 1_000)).toBe(expected);
  });

  it('ignores other errors', () => {
    const current = state();
    expect(noteFastError(current, '400 {"type":"error","error":{"type":"invalid_request_error"}}')).toBeUndefined();
    expect(current.cooldownUntil).toBeUndefined();
  });
});

describe('Google request tiers', () => {
  it('supports google and cloudflare-google on GenerateContent and Interactions APIs', () => {
    const neonCf = model('cloudflare-google', 'gemini-4-neon', 'google-generative-ai');
    const neonDirect = model('google', 'gemini-4-neon', 'google-interactions');
    const claude = model('anthropic', 'claude-opus-5-5', 'anthropic-messages');

    expect(isGoogleTierEligible(neonCf)).toBe(true);
    expect(isGoogleTierEligible(neonDirect)).toBe(true);
    expect(isGoogleTierEligible(claude)).toBe(false);

    expect(injectGoogleTierPayload({ model: neonCf.id, config: { temperature: 1 } }, neonCf, 'flex')).toEqual({
      model: neonCf.id,
      config: { temperature: 1, serviceTier: 'flex' },
    });
    expect(injectGoogleTierPayload({ model: neonDirect.id, input: [] }, neonDirect, 'priority')).toEqual({
      model: neonDirect.id,
      input: [],
      service_tier: 'priority',
    });
    expect(
      injectGoogleTierPayload({ model: neonCf.id, config: { serviceTier: 'standard' } }, neonCf, 'flex'),
    ).toBeUndefined();
    // Standard omits the tier field cleanly to restore Google's native default.
    expect(injectGoogleTierPayload({ model: neonCf.id }, neonCf, 'standard')).toBeUndefined();
    expect(injectGoogleTierPayload({ model: neonDirect.id }, neonDirect, 'standard')).toBeUndefined();
    // Missing, non-string, and unrelated prefixed model identifiers are rejected.
    expect(injectGoogleTierPayload({ config: {} }, neonCf, 'priority')).toBeUndefined();
    expect(injectGoogleTierPayload({ model: 123 }, neonCf, 'priority')).toBeUndefined();
    expect(injectGoogleTierPayload({ model: 'other-model' }, neonCf, 'flex')).toBeUndefined();
    expect(injectGoogleTierPayload({ model: `other-provider/${neonCf.id}` }, neonCf, 'priority')).toBeUndefined();
    expect(injectGoogleTierPayload({ model: `models/${neonCf.id}` }, neonCf, 'flex')).toEqual({
      model: `models/${neonCf.id}`,
      config: { serviceTier: 'flex' },
    });
    expect(injectGoogleTierPayload({ model: neonCf.id }, neonCf, undefined)).toBeUndefined();
  });
});
