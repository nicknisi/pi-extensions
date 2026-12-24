import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { childExtensions } from '@nicknisi/pi-shared';
import fastExtension from './index.ts';

type Handler = (event: any, ctx: any) => any;

/** Minimal ExtensionAPI double that records handlers and commands. */
function fakePi() {
  const handlers = new Map<string, Handler[]>();
  const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
  const api = {
    on: (name: string, handler: Handler) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
    registerCommand: (name: string, command: any) => commands.set(name, command),
  };
  const emit = (name: string, event: any, ctx: any) => (handlers.get(name) ?? []).map((h) => h(event, ctx)).at(-1);
  return { api: api as never, emit, commands };
}

const model = { provider: 'anthropic', id: 'claude-opus-5-5', api: 'anthropic-messages' };
const ctx = {
  model,
  cwd: '/nonexistent',
  hasUI: false,
  isProjectTrusted: () => false,
  modelRegistry: { isUsingOAuth: () => false },
  ui: { notify() {}, setStatus() {} },
};

// Never read the real ~/.pi/agent/configs/fast.json.
const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
let agentDir: string;
beforeAll(() => {
  agentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-fast-index-'));
  process.env.PI_CODING_AGENT_DIR = agentDir;
});
afterAll(() => {
  fs.rmSync(agentDir, { recursive: true, force: true });
  if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
});
function writeFastConfig(config: Record<string, unknown>): void {
  const dir = path.join(agentDir, 'configs');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'fast.json'), JSON.stringify(config));
}

function clearFastConfig(): void {
  fs.rmSync(path.join(agentDir, 'configs', 'fast.json'), { force: true });
}

afterEach(() => {
  childExtensions().delete('fast');
  clearFastConfig();
});

describe('Anthropic Fast cost', () => {
  const reply = () => ({
    role: 'assistant',
    provider: 'anthropic',
    stopReason: 'stop',
    usage: { cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, total: 3 } },
  });

  it('prices a Fast reply at 2x once, and leaves standard replies alone', async () => {
    const pi = fakePi();
    fastExtension(pi.api);
    pi.emit('session_start', {}, ctx);
    const request = () => pi.emit('before_provider_request', { payload: { model: model.id } }, ctx);

    request();
    expect(pi.emit('message_end', { message: reply() }, ctx)).toBeUndefined(); // /fast is off

    await pi.commands.get('fast')!.handler('', ctx);
    request();
    expect(pi.emit('message_end', { message: reply() }, ctx)?.message.usage.cost.total).toBe(6);
    // No new request, so a second assistant message is not doubled again.
    expect(pi.emit('message_end', { message: reply() }, ctx)).toBeUndefined();
  });

  it('leaves Codex Fast replies at the standard estimate', async () => {
    const codex = { provider: 'openai-codex', id: 'gpt-6.2-sol', api: 'openai-codex-responses' };
    const codexCtx = { ...ctx, model: codex, modelRegistry: { isUsingOAuth: () => true } };
    const pi = fakePi();
    fastExtension(pi.api);
    pi.emit('session_start', {}, codexCtx);
    await pi.commands.get('fast')!.handler('', codexCtx);

    expect(pi.emit('before_provider_request', { payload: { model: codex.id } }, codexCtx)).toMatchObject({
      service_tier: 'priority',
    });
    expect(pi.emit('message_end', { message: { ...reply(), provider: 'openai-codex' } }, codexCtx)).toBeUndefined();
  });
});

describe('Fast mode refused by the plan', () => {
  it('falls back to standard speed for that model and tells the user', async () => {
    const codex = { provider: 'openai-codex', id: 'gpt-6.2-sol', api: 'openai-codex-responses' };
    const notes: string[] = [];
    const codexCtx = {
      ...ctx,
      model: codex,
      hasUI: true,
      modelRegistry: { isUsingOAuth: () => true },
      ui: { notify: (text: string) => notes.push(text), setStatus() {} },
    };
    const pi = fakePi();
    fastExtension(pi.api);
    pi.emit('session_start', {}, codexCtx);
    await pi.commands.get('fast')!.handler('', codexCtx);
    const request = () => pi.emit('before_provider_request', { payload: { model: codex.id } }, codexCtx);

    expect(request()).toEqual({ model: codex.id, service_tier: 'priority' });
    pi.emit(
      'message_end',
      {
        message: {
          role: 'assistant',
          provider: 'openai-codex',
          model: codex.id,
          stopReason: 'error',
          errorMessage: "Codex error: Fast mode isn't available for the selected model in your workspace.",
        },
      },
      codexCtx,
    );
    expect(notes.at(-1)).toContain('openai-codex/gpt-6.2-sol');
    expect(request()).toBeUndefined();
  });
});

describe('fast mode in subagent children', () => {
  it('suppresses fast mode and Google tier in subagent children by default', async () => {
    const parent = fakePi();
    fastExtension(parent.api);
    parent.emit('session_start', {}, ctx);

    const childFactory = childExtensions().get('fast');
    expect(childFactory).toBeDefined();
    const child = fakePi();
    await childFactory!(child.api);

    await parent.commands.get('fast')!.handler('', ctx);
    expect(parent.emit('before_provider_request', { payload: { model: model.id } }, ctx)).toEqual({
      model: model.id,
      speed: 'fast',
    });
    expect(child.emit('before_provider_request', { payload: { model: model.id } }, ctx)).toBeUndefined();

    const neon = { provider: 'cloudflare-google', id: 'gemini-4-neon', api: 'google-generative-ai' };
    const neonCtx = { ...ctx, model: neon };
    await parent.commands.get('google-tier')!.handler('priority', neonCtx);
    expect(parent.emit('before_provider_request', { payload: { model: neon.id } }, neonCtx)).toEqual({
      model: neon.id,
      config: { serviceTier: 'priority' },
    });
    expect(child.emit('before_provider_request', { payload: { model: neon.id } }, neonCtx)).toBeUndefined();

    parent.emit('session_shutdown', {}, ctx);
    expect(childExtensions().has('fast')).toBe(false);
  });

  it('children follow the parent session /fast toggle and share its cooldown when subagents: true', async () => {
    writeFastConfig({ subagents: true });
    const parent = fakePi();
    fastExtension(parent.api);
    parent.emit('session_start', {}, ctx);

    const childFactory = childExtensions().get('fast');
    expect(childFactory).toBeDefined();
    const child = fakePi();
    await childFactory!(child.api);
    const request = () => child.emit('before_provider_request', { payload: { model: model.id } }, ctx);

    expect(request()).toBeUndefined(); // /fast is off by default
    await parent.commands.get('fast')!.handler('', ctx);
    expect(request()).toEqual({ model: model.id, speed: 'fast' });

    // A rate limit in a child drops the whole session to standard speed.
    child.emit(
      'message_end',
      { message: { role: 'assistant', stopReason: 'error', errorMessage: '429 {"type":"rate_limit_error"}' } },
      ctx,
    );
    expect(request()).toBeUndefined();
    expect(parent.emit('before_provider_request', { payload: { model: model.id } }, ctx)).toBeUndefined();

    parent.emit('session_shutdown', {}, ctx);
    expect(childExtensions().has('fast')).toBe(false);
  });
});

describe('/google-tier command', () => {
  it('injects serviceTier for cloudflare-google and updates footer status', async () => {
    const neon = { provider: 'cloudflare-google', id: 'gemini-4-neon', api: 'google-generative-ai' };
    const statuses: (string | undefined)[] = [];
    const notes: string[] = [];
    const neonCtx = {
      ...ctx,
      model: neon,
      hasUI: true,
      ui: {
        notify: (text: string) => notes.push(text),
        setStatus: (_id: string, text?: string) => statuses.push(text),
      },
    };
    const pi = fakePi();
    fastExtension(pi.api);
    pi.emit('session_start', {}, neonCtx);

    expect(pi.emit('before_provider_request', { payload: { model: neon.id } }, neonCtx)).toBeUndefined();

    await pi.commands.get('google-tier')!.handler('flex', neonCtx);
    expect(statuses.at(-1)).toBe('google:flex');
    expect(notes.at(-1)).toContain('flex');
    expect(pi.emit('before_provider_request', { payload: { model: neon.id } }, neonCtx)).toEqual({
      model: neon.id,
      config: { serviceTier: 'flex' },
    });

    await pi.commands.get('google-tier')!.handler('standard', neonCtx);
    expect(statuses.at(-1)).toBeUndefined();
    // Selecting standard omits the tier field to restore Google's native field-free request.
    expect(pi.emit('before_provider_request', { payload: { model: neon.id } }, neonCtx)).toBeUndefined();
  });

  it('omits the tier field when selecting standard to override a configured flex default', async () => {
    writeFastConfig({ googleTier: 'flex' });
    const neon = { provider: 'cloudflare-google', id: 'gemini-4-neon', api: 'google-generative-ai' };
    const neonCtx = { ...ctx, model: neon };
    const pi = fakePi();
    fastExtension(pi.api);
    pi.emit('session_start', {}, neonCtx);

    expect(pi.emit('before_provider_request', { payload: { model: neon.id } }, neonCtx)).toEqual({
      model: neon.id,
      config: { serviceTier: 'flex' },
    });
    await pi.commands.get('google-tier')!.handler('standard', neonCtx);
    expect(pi.emit('before_provider_request', { payload: { model: neon.id } }, neonCtx)).toBeUndefined();
  });

  it('falls back to standard on Google tier refusal while keeping other tiers selectable', async () => {
    const neon = { provider: 'cloudflare-google', id: 'gemini-4-neon', api: 'google-generative-ai' };
    const statuses: (string | undefined)[] = [];
    const notes: string[] = [];
    const neonCtx = {
      ...ctx,
      model: neon,
      hasUI: true,
      ui: {
        notify: (text: string) => notes.push(text),
        setStatus: (_id: string, text?: string) => statuses.push(text),
      },
    };
    const pi = fakePi();
    fastExtension(pi.api);
    pi.emit('session_start', {}, neonCtx);
    await pi.commands.get('google-tier')!.handler('priority', neonCtx);

    expect(pi.emit('before_provider_request', { payload: { model: neon.id } }, neonCtx)).toEqual({
      model: neon.id,
      config: { serviceTier: 'priority' },
    });
    pi.emit(
      'message_end',
      {
        message: {
          role: 'assistant',
          provider: neon.provider,
          model: neon.id,
          stopReason: 'error',
          errorMessage: '400 INVALID_ARGUMENT: serviceTier priority is not supported for this model',
        },
      },
      neonCtx,
    );

    expect(statuses.at(-1)).toBeUndefined();
    expect(notes.at(-1)).toContain('priority');
    expect(pi.emit('before_provider_request', { payload: { model: neon.id } }, neonCtx)).toBeUndefined();

    // Switching to flex is still allowed for the same model.
    await pi.commands.get('google-tier')!.handler('flex', neonCtx);
    expect(statuses.at(-1)).toBe('google:flex');
    expect(pi.emit('before_provider_request', { payload: { model: neon.id } }, neonCtx)).toEqual({
      model: neon.id,
      config: { serviceTier: 'flex' },
    });
  });

  it('cools down Google priority on 429 and never upgrades flex to standard on 429', async () => {
    vi.useFakeTimers();
    try {
      const neon = { provider: 'cloudflare-google', id: 'gemini-4-neon', api: 'google-generative-ai' };
      const statuses: (string | undefined)[] = [];
      const neonCtx = {
        ...ctx,
        model: neon,
        hasUI: true,
        ui: { notify() {}, setStatus: (_id: string, text?: string) => statuses.push(text) },
      };
      const pi = fakePi();
      fastExtension(pi.api);
      pi.emit('session_start', {}, neonCtx);

      // Priority 429 falls back to standard during cooldown, then recovers.
      await pi.commands.get('google-tier')!.handler('priority', neonCtx);
      expect(pi.emit('before_provider_request', { payload: { model: neon.id } }, neonCtx)).toEqual({
        model: neon.id,
        config: { serviceTier: 'priority' },
      });
      pi.emit(
        'after_provider_response',
        { type: 'after_provider_response', status: 429, headers: { 'retry-after': '5' } },
        neonCtx,
      );
      pi.emit(
        'message_end',
        {
          message: {
            role: 'assistant',
            provider: neon.provider,
            model: neon.id,
            stopReason: 'error',
            errorMessage: 'cloudflare-google API error (429): RESOURCE_EXHAUSTED',
          },
        },
        neonCtx,
      );
      expect(statuses.at(-1)).toBe('google:priority (cooldown)');
      expect(pi.emit('before_provider_request', { payload: { model: neon.id } }, neonCtx)).toBeUndefined();

      vi.advanceTimersByTime(5_000);
      expect(statuses.at(-1)).toBe('google:priority');
      expect(pi.emit('before_provider_request', { payload: { model: neon.id } }, neonCtx)).toEqual({
        model: neon.id,
        config: { serviceTier: 'priority' },
      });

      // Flex 429 keeps flex instead of silently upgrading to paid standard, even when the
      // error message also matches refusal wording ("serviceTier flex is not available").
      await pi.commands.get('google-tier')!.handler('flex', neonCtx);
      expect(pi.emit('before_provider_request', { payload: { model: neon.id } }, neonCtx)).toEqual({
        model: neon.id,
        config: { serviceTier: 'flex' },
      });
      pi.emit(
        'after_provider_response',
        { type: 'after_provider_response', status: 429, headers: { 'retry-after': '5' } },
        neonCtx,
      );
      pi.emit(
        'message_end',
        {
          message: {
            role: 'assistant',
            provider: neon.provider,
            model: neon.id,
            stopReason: 'error',
            errorMessage: 'serviceTier flex is not available due to capacity',
          },
        },
        neonCtx,
      );
      expect(statuses.at(-1)).toBe('google:flex');
      expect(pi.emit('before_provider_request', { payload: { model: neon.id } }, neonCtx)).toEqual({
        model: neon.id,
        config: { serviceTier: 'flex' },
      });

      // Flex 503 capacity failure (even without 429) also keeps flex instead of upgrading to standard.
      pi.emit('after_provider_response', { type: 'after_provider_response', status: 503, headers: {} }, neonCtx);
      pi.emit(
        'message_end',
        {
          message: {
            role: 'assistant',
            provider: neon.provider,
            model: neon.id,
            stopReason: 'error',
            errorMessage: '503 serviceTier flex is not available due to capacity',
          },
        },
        neonCtx,
      );
      expect(statuses.at(-1)).toBe('google:flex');
      expect(pi.emit('before_provider_request', { payload: { model: neon.id } }, neonCtx)).toEqual({
        model: neon.id,
        config: { serviceTier: 'flex' },
      });
      pi.emit('session_shutdown', {}, neonCtx);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not let an unrelated request consume a pending Google retry or leak across sessions', async () => {
    vi.useFakeTimers();
    try {
      const neon = { provider: 'cloudflare-google', id: 'gemini-4-neon', api: 'google-generative-ai' };
      const neonCtx = { ...ctx, model: neon };
      const pi = fakePi();
      fastExtension(pi.api);
      pi.emit('session_start', {}, neonCtx);
      await pi.commands.get('fast')!.handler('', ctx);
      await pi.commands.get('google-tier')!.handler('priority', neonCtx);

      // Google priority hits a short-retry-after 429, arming a standard retry for Neon.
      expect(pi.emit('before_provider_request', { payload: { model: neon.id } }, neonCtx)).toEqual({
        model: neon.id,
        config: { serviceTier: 'priority' },
      });
      pi.emit(
        'after_provider_response',
        { type: 'after_provider_response', status: 429, headers: { 'retry-after-ms': '250' } },
        neonCtx,
      );
      pi.emit(
        'message_end',
        {
          message: {
            role: 'assistant',
            provider: neon.provider,
            model: neon.id,
            stopReason: 'error',
            errorMessage: '429 RESOURCE_EXHAUSTED',
          },
        },
        neonCtx,
      );

      // Switching to Anthropic Claude immediately must still send Fast AND leave Neon's pending retry intact.
      vi.advanceTimersByTime(1_000);
      expect(pi.emit('before_provider_request', { payload: { model: model.id } }, ctx)).toEqual({
        model: model.id,
        speed: 'fast',
      });
      // Retrying Neon afterward still runs at standard speed once, then restores priority.
      expect(pi.emit('before_provider_request', { payload: { model: neon.id } }, neonCtx)).toBeUndefined();
      expect(pi.emit('before_provider_request', { payload: { model: neon.id } }, neonCtx)).toEqual({
        model: neon.id,
        config: { serviceTier: 'priority' },
      });

      // A new session_start also does not inherit a prior session's pending standard retry.
      pi.emit('before_provider_request', { payload: { model: model.id } }, ctx);
      pi.emit(
        'after_provider_response',
        { type: 'after_provider_response', status: 429, headers: { 'retry-after-ms': '250' } },
        ctx,
      );
      pi.emit(
        'message_end',
        {
          message: {
            role: 'assistant',
            provider: model.provider,
            model: model.id,
            stopReason: 'error',
            errorMessage: '429 {"type":"error","error":{"type":"rate_limit_error"}}',
          },
        },
        ctx,
      );
      pi.emit('session_start', {}, ctx);
      await pi.commands.get('fast')!.handler('', ctx);
      expect(pi.emit('before_provider_request', { payload: { model: model.id } }, ctx)).toEqual({
        model: model.id,
        speed: 'fast',
      });
      pi.emit('session_shutdown', {}, ctx);
    } finally {
      vi.useRealTimers();
    }
  });

  it('tracks pending standard retries independently when two models are rate limited before either retries', async () => {
    vi.useFakeTimers();
    try {
      const neon = { provider: 'cloudflare-google', id: 'gemini-4-neon', api: 'google-generative-ai' };
      const neonCtx = { ...ctx, model: neon };
      const pi = fakePi();
      fastExtension(pi.api);
      pi.emit('session_start', {}, neonCtx);
      await pi.commands.get('fast')!.handler('', ctx);
      await pi.commands.get('google-tier')!.handler('priority', neonCtx);

      // Google Priority hits a short 429, arming a standard retry for Neon.
      expect(pi.emit('before_provider_request', { payload: { model: neon.id } }, neonCtx)).toEqual({
        model: neon.id,
        config: { serviceTier: 'priority' },
      });
      pi.emit(
        'after_provider_response',
        { type: 'after_provider_response', status: 429, headers: { 'retry-after-ms': '250' } },
        neonCtx,
      );
      pi.emit(
        'message_end',
        {
          message: {
            role: 'assistant',
            provider: neon.provider,
            model: neon.id,
            stopReason: 'error',
            errorMessage: '429 RESOURCE_EXHAUSTED',
          },
        },
        neonCtx,
      );

      // Before Neon retries, Anthropic Fast also hits a short 429.
      expect(pi.emit('before_provider_request', { payload: { model: model.id } }, ctx)).toEqual({
        model: model.id,
        speed: 'fast',
      });
      pi.emit(
        'after_provider_response',
        { type: 'after_provider_response', status: 429, headers: { 'retry-after-ms': '250' } },
        ctx,
      );
      pi.emit(
        'message_end',
        {
          message: {
            role: 'assistant',
            provider: model.provider,
            model: model.id,
            stopReason: 'error',
            errorMessage: '429 {"type":"error","error":{"type":"rate_limit_error"}}',
          },
        },
        ctx,
      );

      // Once both short cooldowns expire, each model's next retry still runs at standard once.
      vi.advanceTimersByTime(1_000);
      expect(pi.emit('before_provider_request', { payload: { model: neon.id } }, neonCtx)).toBeUndefined();
      expect(pi.emit('before_provider_request', { payload: { model: neon.id } }, neonCtx)).toEqual({
        model: neon.id,
        config: { serviceTier: 'priority' },
      });
      expect(pi.emit('before_provider_request', { payload: { model: model.id } }, ctx)).toBeUndefined();
      expect(pi.emit('before_provider_request', { payload: { model: model.id } }, ctx)).toEqual({
        model: model.id,
        speed: 'fast',
      });

      pi.emit('session_shutdown', {}, ctx);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores late child errors after session_start replaces parent state and reschedules shorter child cooldown timers', async () => {
    vi.useFakeTimers();
    try {
      writeFastConfig({ enabled: true, googleTier: 'priority', subagents: true });
      const neon = { provider: 'cloudflare-google', id: 'gemini-4-neon', api: 'google-generative-ai' };
      const statuses: (string | undefined)[] = [];
      let activeModel: any = model;
      const sharedCtx = {
        ...ctx,
        get model() {
          return activeModel;
        },
        hasUI: true,
        ui: { notify() {}, setStatus: (_id: string, text?: string) => statuses.push(text) },
      };
      const pi = fakePi();
      fastExtension(pi.api);
      pi.emit('session_start', {}, sharedCtx);

      // Parent hits a 60s Fast cooldown (arming the timer for 60s).
      expect(pi.emit('before_provider_request', { payload: { model: model.id } }, sharedCtx)).toMatchObject({
        speed: 'fast',
      });
      pi.emit(
        'message_end',
        {
          message: {
            role: 'assistant',
            provider: model.provider,
            model: model.id,
            stopReason: 'error',
            errorMessage: '429 {"type":"rate_limit_error"}',
          },
        },
        sharedCtx,
      );
      expect(statuses.at(-1)).toBe('fast (cooldown)');

      // An opted-in child hits a shorter 5s Google Priority cooldown.
      const child = fakePi();
      await childExtensions().get('fast')!(child.api);
      const childNeonCtx = { ...ctx, model: neon };
      expect(child.emit('before_provider_request', { payload: { model: neon.id } }, childNeonCtx)).toEqual({
        model: neon.id,
        config: { serviceTier: 'priority' },
      });
      child.emit(
        'after_provider_response',
        { type: 'after_provider_response', status: 429, headers: { 'retry-after': '5' } },
        childNeonCtx,
      );
      child.emit(
        'message_end',
        {
          message: {
            role: 'assistant',
            provider: neon.provider,
            model: neon.id,
            stopReason: 'error',
            errorMessage: '429 RESOURCE_EXHAUSTED',
          },
        },
        childNeonCtx,
      );

      // Parent switches to Neon and sees the shorter 5s cooldown; timer must fire at 5s, not 60s.
      activeModel = neon;
      pi.emit('before_provider_request', { payload: { model: neon.id } }, sharedCtx);
      expect(statuses.at(-1)).toBe('google:priority (cooldown)');
      vi.advanceTimersByTime(5_000);
      expect(statuses.at(-1)).toBe('google:priority');

      // A late child error from an in-flight request started before session_start must not taint the new session.
      const lateChild = fakePi();
      await childExtensions().get('fast')!(lateChild.api);
      expect(lateChild.emit('before_provider_request', { payload: { model: neon.id } }, childNeonCtx)).toEqual({
        model: neon.id,
        config: { serviceTier: 'priority' },
      });
      // Replace parent session while the child request is still in flight.
      pi.emit('session_start', {}, sharedCtx);
      lateChild.emit(
        'message_end',
        {
          message: {
            role: 'assistant',
            provider: neon.provider,
            model: neon.id,
            stopReason: 'error',
            errorMessage: '400 INVALID_ARGUMENT: serviceTier priority is not supported for this model',
          },
        },
        childNeonCtx,
      );
      // The new session must still send Google Priority cleanly.
      expect(pi.emit('before_provider_request', { payload: { model: neon.id } }, sharedCtx)).toEqual({
        model: neon.id,
        config: { serviceTier: 'priority' },
      });
      pi.emit('session_shutdown', {}, sharedCtx);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Gateway 429 and temporary capacity cooldown', () => {
  afterEach(() => vi.useRealTimers());

  it('drops Cloudflare AI Gateway prefixed 429 retries to standard speed and recovers after retry-after', async () => {
    vi.useFakeTimers();
    const gwAstra = { provider: 'cloudflare-ai-gateway', id: 'gpt-6.3-astra', api: 'openai-responses' };
    const gwCtx = { ...ctx, model: gwAstra };
    const pi = fakePi();
    fastExtension(pi.api);
    pi.emit('session_start', {}, gwCtx);
    await pi.commands.get('fast')!.handler('', gwCtx);

    const request = () => pi.emit('before_provider_request', { payload: { model: gwAstra.id } }, gwCtx);
    expect(request()).toEqual({ model: gwAstra.id, service_tier: 'priority' });

    pi.emit(
      'after_provider_response',
      { type: 'after_provider_response', status: 429, headers: { 'retry-after': '8' } },
      gwCtx,
    );
    pi.emit(
      'message_end',
      {
        message: {
          role: 'assistant',
          provider: gwAstra.provider,
          model: gwAstra.id,
          stopReason: 'error',
          errorMessage:
            'cloudflare-ai-gateway API error (429): {"error":{"code":"rate_limit_exceeded","message":"Rate limit reached"}}',
        },
      },
      gwCtx,
    );

    vi.advanceTimersByTime(7_999);
    expect(request()).toBeUndefined();
    vi.advanceTimersByTime(1);
    expect(request()).toEqual({ model: gwAstra.id, service_tier: 'priority' });
    pi.emit('session_shutdown', {}, gwCtx);
  });

  it('cools down and recovers after a temporary 529 Fast availability error instead of disabling Fast permanently', async () => {
    vi.useFakeTimers();
    const pi = fakePi();
    fastExtension(pi.api);
    pi.emit('session_start', {}, ctx);
    await pi.commands.get('fast')!.handler('', ctx);
    const request = () => pi.emit('before_provider_request', { payload: { model: model.id } }, ctx);

    expect(request()).toEqual({ model: model.id, speed: 'fast' });
    pi.emit(
      'after_provider_response',
      { type: 'after_provider_response', status: 529, headers: { 'retry-after': '5' } },
      ctx,
    );
    pi.emit(
      'message_end',
      {
        message: {
          role: 'assistant',
          provider: model.provider,
          model: model.id,
          stopReason: 'error',
          errorMessage: '529 Fast mode is temporarily not available',
        },
      },
      ctx,
    );

    expect(request()).toBeUndefined();
    vi.advanceTimersByTime(5_000);
    expect(request()).toEqual({ model: model.id, speed: 'fast' });
    pi.emit('session_shutdown', {}, ctx);
  });
});

describe('cooldown footer', () => {
  afterEach(() => vi.useRealTimers());

  it('clears "fast (cooldown)" when the cooldown ends', async () => {
    vi.useFakeTimers();
    const statuses: (string | undefined)[] = [];
    const uiCtx = {
      ...ctx,
      hasUI: true,
      ui: { notify() {}, setStatus: (_id: string, text?: string) => statuses.push(text) },
    };
    const pi = fakePi();
    fastExtension(pi.api);
    pi.emit('session_start', {}, uiCtx);
    await pi.commands.get('fast')!.handler('', uiCtx);
    pi.emit('before_provider_request', { payload: { model: model.id } }, uiCtx);
    pi.emit(
      'message_end',
      { message: { role: 'assistant', stopReason: 'error', errorMessage: '429 {"type":"rate_limit_error"}' } },
      uiCtx,
    );
    expect(statuses.at(-1)).toBe('fast (cooldown)');

    vi.advanceTimersByTime(60_000);
    expect(statuses.at(-1)).toBe('fast');
    pi.emit('session_shutdown', {}, uiCtx);
  });

  it('keeps "fast (cooldown)" when a child extends the cooldown', async () => {
    vi.useFakeTimers();
    writeFastConfig({ subagents: true });
    const statuses: (string | undefined)[] = [];
    const uiCtx = {
      ...ctx,
      hasUI: true,
      ui: { notify() {}, setStatus: (_id: string, text?: string) => statuses.push(text) },
    };
    const pi = fakePi();
    fastExtension(pi.api);
    pi.emit('session_start', {}, uiCtx);
    await pi.commands.get('fast')!.handler('', uiCtx);
    const child = fakePi();
    await childExtensions().get('fast')!(child.api);
    const rateLimited = {
      message: { role: 'assistant', stopReason: 'error', errorMessage: '429 {"type":"rate_limit_error"}' },
    };

    // Both send at Fast speed; the parent is rate limited first.
    child.emit('before_provider_request', { payload: { model: model.id } }, uiCtx);
    pi.emit('before_provider_request', { payload: { model: model.id } }, uiCtx);
    pi.emit('message_end', rateLimited, uiCtx);
    vi.advanceTimersByTime(30_000);
    child.emit('message_end', rateLimited, uiCtx); // extends the shared cooldown by 30s

    vi.advanceTimersByTime(30_000);
    expect(statuses.at(-1)).toBe('fast (cooldown)');
    vi.advanceTimersByTime(30_000);
    expect(statuses.at(-1)).toBe('fast');
    pi.emit('session_shutdown', {}, uiCtx);
  });

  it('clears "fast (cooldown)" when only a child was rate limited', async () => {
    vi.useFakeTimers();
    writeFastConfig({ subagents: true });
    const statuses: (string | undefined)[] = [];
    const uiCtx = {
      ...ctx,
      hasUI: true,
      ui: { notify() {}, setStatus: (_id: string, text?: string) => statuses.push(text) },
    };
    const pi = fakePi();
    fastExtension(pi.api);
    pi.emit('session_start', {}, uiCtx);
    await pi.commands.get('fast')!.handler('', uiCtx);
    const child = fakePi();
    await childExtensions().get('fast')!(child.api);

    child.emit('before_provider_request', { payload: { model: model.id } }, uiCtx);
    child.emit(
      'message_end',
      { message: { role: 'assistant', stopReason: 'error', errorMessage: '429 {"type":"rate_limit_error"}' } },
      uiCtx,
    );
    pi.emit('before_provider_request', { payload: { model: model.id } }, uiCtx);
    expect(statuses.at(-1)).toBe('fast (cooldown)');

    vi.advanceTimersByTime(60_000);
    expect(statuses.at(-1)).toBe('fast');
    pi.emit('session_shutdown', {}, uiCtx);
  });
});

describe('retry-after cooldown', () => {
  const rateLimited = {
    message: { role: 'assistant', stopReason: 'error', errorMessage: '429 {"type":"rate_limit_error"}' },
  };

  async function fastSession() {
    const pi = fakePi();
    fastExtension(pi.api);
    pi.emit('session_start', {}, ctx);
    await pi.commands.get('fast')!.handler('', ctx);
    const request = () => pi.emit('before_provider_request', { payload: { model: model.id } }, ctx);
    return { pi, request };
  }

  afterEach(() => vi.useRealTimers());

  it("sets the cooldown from a failed Fast request's retry-after header", async () => {
    vi.useFakeTimers();
    const { pi, request } = await fastSession();
    expect(request()).toMatchObject({ speed: 'fast' });
    pi.emit(
      'after_provider_response',
      { type: 'after_provider_response', status: 429, headers: { 'retry-after': '5' } },
      ctx,
    );
    pi.emit('message_end', rateLimited, ctx);

    vi.advanceTimersByTime(4_999);
    expect(request()).toBeUndefined();
    vi.advanceTimersByTime(1);
    expect(request()).toMatchObject({ speed: 'fast' });
    pi.emit('session_shutdown', {}, ctx);
  });

  it('falls back to the fixed cooldown when no failed response is reported (WebSocket, mid-stream, pi < 1.6.1)', async () => {
    vi.useFakeTimers();
    const { pi, request } = await fastSession();
    request();
    pi.emit('message_end', rateLimited, ctx);

    vi.advanceTimersByTime(59_999);
    expect(request()).toBeUndefined();
    vi.advanceTimersByTime(1);
    expect(request()).toMatchObject({ speed: 'fast' });
    pi.emit('session_shutdown', {}, ctx);
  });

  it("sends pi's automatic retry at standard speed even after a shorter retry-after", async () => {
    vi.useFakeTimers();
    const { pi, request } = await fastSession();
    request();
    pi.emit(
      'after_provider_response',
      { type: 'after_provider_response', status: 429, headers: { 'retry-after-ms': '250' } },
      ctx,
    );
    pi.emit('message_end', rateLimited, ctx);

    vi.advanceTimersByTime(2_000); // pi's first automatic retry
    expect(request()).toBeUndefined();
    expect(request()).toMatchObject({ speed: 'fast' });
    pi.emit('session_shutdown', {}, ctx);
  });

  it('keeps the standard-speed retry when a subagent child sends a request first', async () => {
    vi.useFakeTimers();
    writeFastConfig({ subagents: true });
    const { pi, request } = await fastSession();
    const child = fakePi();
    await childExtensions().get('fast')!(child.api);
    request();
    pi.emit(
      'after_provider_response',
      { type: 'after_provider_response', status: 429, headers: { 'retry-after-ms': '250' } },
      ctx,
    );
    pi.emit('message_end', rateLimited, ctx);

    vi.advanceTimersByTime(1_000);
    expect(child.emit('before_provider_request', { payload: { model: model.id } }, ctx)).toMatchObject({
      speed: 'fast',
    });
    expect(request()).toBeUndefined(); // the parent's retry
    pi.emit('session_shutdown', {}, ctx);
  });

  it('forgets a retry-after once a later attempt of the same request succeeds', async () => {
    vi.useFakeTimers();
    const { pi, request } = await fastSession();
    request();
    pi.emit(
      'after_provider_response',
      { type: 'after_provider_response', status: 429, headers: { 'retry-after': '5' } },
      ctx,
    );
    pi.emit('after_provider_response', { type: 'after_provider_response', status: 200, headers: {} }, ctx);
    pi.emit('message_end', rateLimited, ctx); // overloaded mid-stream: no response to read

    vi.advanceTimersByTime(59_999);
    request(); // the standard-speed retry
    expect(request()).toBeUndefined();
    pi.emit('session_shutdown', {}, ctx);
  });

  it("does not carry one request's retry-after over to the next", async () => {
    vi.useFakeTimers();
    const { pi, request } = await fastSession();
    request();
    pi.emit(
      'after_provider_response',
      { type: 'after_provider_response', status: 429, headers: { 'retry-after': '5' } },
      ctx,
    );
    request(); // a new request before the first one's message_end
    pi.emit('message_end', rateLimited, ctx);

    vi.advanceTimersByTime(5_000);
    expect(request()).toBeUndefined();
    pi.emit('session_shutdown', {}, ctx);
  });
});
