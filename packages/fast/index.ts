import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { childExtensions } from '@nicknisi/pi-shared/subagent-helpers';
import { loadFastConfig, type FastConfig } from './config.js';
import {
  ANTHROPIC_FAST_SPEED,
  describeFastMode,
  getFastEligibility,
  injectFastPayload,
  injectGoogleTierPayload,
  isCoolingDown,
  isFastEnabled,
  isFastUnavailable,
  isGoogleCoolingDown,
  isGoogleTier,
  isGoogleTierEligible,
  isGoogleTierUnavailable,
  isRateLimitOrOverloadError,
  noteFastError,
  noteFastUnavailable,
  noteGoogleTierError,
  noteGoogleTierUnavailable,
  OPENAI_FAST_SERVICE_TIER,
  retryAfterMs,
  withFastCost,
  type FastProvider,
  type FastState,
  type GoogleTier,
} from './fast.js';

const EXTENSION_ID = 'fast';

type SessionState = FastState & {
  config: FastConfig;
};

function createState(ctx: ExtensionContext): SessionState {
  const loaded = loadFastConfig(ctx.cwd, ctx.isProjectTrusted());
  for (const warning of loaded.warnings) {
    if (ctx.hasUI) ctx.ui.notify(warning, 'warning');
    else console.error(`Warning: ${warning}`);
  }

  return {
    config: loaded.config,
    enabledByDefault: loaded.config.enabled,
    override: 'auto',
    ...(loaded.config.googleTier ? { googleTier: loaded.config.googleTier } : {}),
  };
}

function usingOAuth(ctx: ExtensionContext): boolean {
  return ctx.model ? ctx.modelRegistry.isUsingOAuth(ctx.model) : false;
}

function updateStatus(ctx: ExtensionContext, state: SessionState): void {
  if (!ctx.hasUI) return;
  if (!state.config.showStatus) {
    ctx.ui.setStatus(EXTENSION_ID, undefined);
    return;
  }

  const eligibility = getFastEligibility(ctx.model, usingOAuth(ctx));
  if (isFastEnabled(state) && eligibility.eligible && !isFastUnavailable(state, eligibility.modelKey)) {
    ctx.ui.setStatus(EXTENSION_ID, isCoolingDown(state) ? 'fast (cooldown)' : 'fast');
    return;
  }

  if (ctx.model && isGoogleTierEligible(ctx.model) && state.googleTier && state.googleTier !== 'standard') {
    const modelKey = `${ctx.model.provider}/${ctx.model.id}`;
    if (!isGoogleTierUnavailable(state, modelKey, state.googleTier)) {
      const label =
        state.googleTier === 'priority' && isGoogleCoolingDown(state)
          ? 'google:priority (cooldown)'
          : `google:${state.googleTier}`;
      ctx.ui.setStatus(EXTENSION_ID, label);
      return;
    }
  }

  ctx.ui.setStatus(EXTENSION_ID, undefined);
}

function getGoogleTierStatus(ctx: ExtensionContext, state: SessionState): string {
  const effective = state.googleTier ?? 'standard';
  const eligible = isGoogleTierEligible(ctx.model);
  const modelKey = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : 'no-model';
  if (eligible && effective !== 'standard' && isGoogleTierUnavailable(state, modelKey, effective)) {
    return `Google request tier: ${effective}, refused for ${modelKey}; using standard for this session.`;
  }
  const inactive = eligible ? '' : ' (inactive on this model)';
  const cooldown =
    eligible && effective === 'priority' && isGoogleCoolingDown(state)
      ? ` Rate limited: standard tier until ${new Date(state.googleCooldownUntil!).toLocaleTimeString()}.`
      : '';
  const note =
    effective === 'flex'
      ? ' Half price, slower best-effort; consider httpIdleTimeoutMs: 600000.'
      : effective === 'priority'
        ? ' Premium pricing; Google may fall back to standard under load.'
        : '';
  return `Google request tier: ${effective}${inactive}.${cooldown}${note}`;
}

function getStatusMessage(ctx: ExtensionContext, state: SessionState): string {
  const enabled = isFastEnabled(state);
  const eligibility = getFastEligibility(ctx.model, usingOAuth(ctx));
  const injected = state.lastInjectedAt
    ? ` Last injected for ${state.lastInjectedModel ?? 'unknown model'} ${Math.max(
        0,
        Math.round((Date.now() - state.lastInjectedAt) / 1000),
      )}s ago.`
    : '';

  if (enabled && eligibility.eligible && isFastUnavailable(state, eligibility.modelKey)) {
    return `Fast mode is ${describeFastMode(state)}, but your plan or workspace refused it for ${eligibility.modelKey}; using standard speed for that model this session.${injected}`;
  }

  if (enabled && eligibility.eligible) {
    const wireSetting =
      eligibility.provider === 'anthropic'
        ? `speed=${ANTHROPIC_FAST_SPEED}`
        : `service_tier=${OPENAI_FAST_SERVICE_TIER}`;
    const cooldown = isCoolingDown(state)
      ? ` Rate limited: standard speed until ${new Date(state.cooldownUntil!).toLocaleTimeString()}.`
      : '';
    return `Fast mode is ${describeFastMode(state)} and active for ${eligibility.modelKey}; requests will use ${wireSetting}.${cooldown}${injected}`;
  }

  if (enabled) {
    return `Fast mode is ${describeFastMode(state)}, but inactive for ${eligibility.modelKey}: ${eligibility.reason}.${injected}`;
  }

  return `Fast mode is ${describeFastMode(state)}. Current model: ${eligibility.modelKey}.${injected}`;
}

/**
 * Inject Fast mode into a session's provider requests, price Anthropic Fast
 * replies at the Fast rate, and fall back to standard speed after a Fast-mode
 * 429/529 (pi's automatic retry then resends at standard speed). Used for the
 * main session and for subagent children.
 */
function attachRequestHooks(
  target: ExtensionAPI,
  stateFor: (ctx: ExtensionContext) => FastState | undefined,
  hooks: {
    afterRequest?: (ctx: ExtensionContext) => void;
    onCooldown?: (until: number, ctx: ExtensionContext) => void;
    onUnavailable?: (modelKey: string, ctx: ExtensionContext) => void;
    onGoogleCooldown?: (until: number, ctx: ExtensionContext) => void;
    onGoogleUnavailable?: (modelKey: string, tier: GoogleTier, ctx: ExtensionContext) => void;
  } = {},
): void {
  // Provider of the last request sent at Fast speed; cleared once its reply is handled.
  let lastFast: FastProvider | undefined;
  // Non-standard Google tier injected on the last request; cleared once its reply is handled.
  let lastGoogle: GoogleTier | undefined;
  // `provider/model` key and session state of the request that received injection.
  let lastModelKey: string | undefined;
  let lastState: FastState | undefined;
  // Failed HTTP status (429/5xx) and retry-after of that request; pi 1.6.1+ reports them here.
  let failedStatus: number | undefined;
  let retryAfter: number | undefined;
  // This session's next request for the same model is pi's automatic retry of a rate-limited
  // one: send it at standard speed even if a short retry-after has passed. Scoped by session
  // state and model key so an unrelated request never consumes or loses a pending retry.
  let retryStandardFor: { state: FastState; modelKey: string } | undefined;
  target.on('before_provider_request', (event, ctx) => {
    failedStatus = undefined;
    retryAfter = undefined;
    const state = stateFor(ctx);
    if (!state || !ctx.model) {
      if (retryStandardFor !== undefined && retryStandardFor.state !== state) retryStandardFor = undefined;
      lastFast = undefined;
      lastGoogle = undefined;
      lastModelKey = undefined;
      lastState = undefined;
      return;
    }
    const modelKey = `${ctx.model.provider}/${ctx.model.id}`;
    let standard = false;
    if (retryStandardFor !== undefined) {
      if (retryStandardFor.state !== state) {
        retryStandardFor = undefined;
      } else if (retryStandardFor.modelKey === modelKey) {
        standard = true;
        retryStandardFor = undefined;
      }
    }
    const eligibility = getFastEligibility(ctx.model, usingOAuth(ctx));
    const nextPayload = standard ? undefined : injectFastPayload(event.payload, ctx.model, eligibility, state);
    if (nextPayload !== undefined) {
      lastFast = eligibility.provider;
      lastGoogle = undefined;
      lastModelKey = modelKey;
      lastState = state;
      hooks.afterRequest?.(ctx);
      return nextPayload;
    }
    lastFast = undefined;
    const googlePayload =
      standard && state.googleTier === 'priority'
        ? undefined
        : injectGoogleTierPayload(event.payload, ctx.model, state.googleTier, state);
    lastGoogle =
      googlePayload !== undefined && state.googleTier && state.googleTier !== 'standard' ? state.googleTier : undefined;
    lastModelKey = lastGoogle ? modelKey : undefined;
    lastState = lastGoogle ? state : undefined;
    hooks.afterRequest?.(ctx);
    return googlePayload;
  });
  target.on('after_provider_response', (event) => {
    // Every response replaces it: a 429/5xx followed by a successful retry leaves nothing behind.
    const transientStatus = event.status === 429 || event.status >= 500;
    if ((lastFast || lastGoogle) && transientStatus) {
      failedStatus = event.status;
      retryAfter =
        (lastFast || lastGoogle === 'priority') && (event.status === 429 || event.status === 529)
          ? retryAfterMs(event.headers)
          : undefined;
    } else {
      failedStatus = undefined;
      retryAfter = undefined;
    }
  });
  target.on('message_end', (event, ctx) => {
    const state = stateFor(ctx);
    const message = event.message;
    if (!state || (!lastFast && !lastGoogle) || message.role !== 'assistant') return;
    const provider = lastFast;
    const googleTier = lastGoogle;
    const sentModelKey = lastModelKey;
    const originState = lastState;
    const status = failedStatus;
    const waitMs = retryAfter;
    lastFast = undefined;
    lastGoogle = undefined;
    lastModelKey = undefined;
    lastState = undefined;
    failedStatus = undefined;
    retryAfter = undefined;
    // Ignore late responses (e.g. an in-flight child) whose originating session has been replaced.
    if (originState !== state) return;
    if (message.stopReason === 'error') {
      const modelKey =
        message.provider && message.model ? `${message.provider}/${message.model}` : (sentModelKey ?? 'unknown');
      const errorMessage = message.errorMessage ?? '';
      if (provider) {
        // Check transient 429/529/overload before permanent refusals so temporary
        // capacity errors cool down instead of disabling Fast for the whole session.
        const until = noteFastError(state, errorMessage, Date.now(), waitMs, status);
        if (until !== undefined) {
          retryStandardFor = { state, modelKey };
          hooks.onCooldown?.(until, ctx);
          return;
        }
        if (noteFastUnavailable(state, errorMessage, modelKey, status)) {
          hooks.onUnavailable?.(modelKey, ctx);
        }
        return;
      }
      if (googleTier) {
        // Never treat transient 429/529 capacity errors as permanent tier refusals:
        // Priority cools down to Standard, while Flex keeps Flex so capacity limits
        // never silently upgrade half-price traffic to paid Standard.
        if (isRateLimitOrOverloadError(errorMessage, status)) {
          if (googleTier === 'priority') {
            const until = noteGoogleTierError(state, errorMessage, Date.now(), waitMs, status);
            if (until !== undefined) {
              retryStandardFor = { state, modelKey };
              hooks.onGoogleCooldown?.(until, ctx);
            }
          }
          return;
        }
        if (noteGoogleTierUnavailable(state, errorMessage, modelKey, googleTier, status)) {
          hooks.onGoogleUnavailable?.(modelKey, googleTier, ctx);
        }
      }
      return;
    }
    // pi-ai prices Anthropic replies at the standard rate. Codex is left alone: it
    // bills plan credits, and its response reports `default` even at priority.
    if (provider === 'anthropic' && message.provider === 'anthropic') return { message: withFastCost(message) };
  });
}

export default function fastExtension(pi: ExtensionAPI) {
  let state: SessionState | undefined;
  // Clears the cooldown footer once the earliest active rate-limit cooldown ends.
  let cooldownTimer: ReturnType<typeof setTimeout> | undefined;
  let cooldownTimerTarget: number | undefined;

  function clearCooldownTimer(): void {
    if (cooldownTimer) clearTimeout(cooldownTimer);
    cooldownTimer = undefined;
    cooldownTimerTarget = undefined;
  }

  function nextCooldownUntil(current: SessionState, now = Date.now()): number | undefined {
    const active = [current.cooldownUntil, current.googleCooldownUntil].filter(
      (until): until is number => until !== undefined && until > now,
    );
    return active.length > 0 ? Math.min(...active) : undefined;
  }

  // Re-arms while either cooldown is active or extended (e.g. a subagent child hit another 429).
  function scheduleCooldownEnd(current: SessionState, ctx: ExtensionContext): void {
    clearCooldownTimer();
    const next = nextCooldownUntil(current);
    if (next === undefined) return;
    cooldownTimerTarget = next;
    cooldownTimer = setTimeout(
      () => {
        cooldownTimer = undefined;
        cooldownTimerTarget = undefined;
        if (state !== current) return;
        updateStatus(ctx, current);
        if (nextCooldownUntil(current) !== undefined) scheduleCooldownEnd(current, ctx);
      },
      // setTimeout fires at once past 2^31-1 ms, which would re-arm in a tight loop.
      Math.min(Math.max(0, next - Date.now()), 2 ** 31 - 1),
    );
    cooldownTimer.unref?.();
  }

  function getState(ctx: ExtensionContext): SessionState {
    state ??= createState(ctx);
    return state;
  }

  pi.on('session_start', (_event, ctx) => {
    clearCooldownTimer();
    state = createState(ctx);
    updateStatus(ctx, state);
  });

  pi.on('model_select', (_event, ctx) => {
    updateStatus(ctx, getState(ctx));
  });

  attachRequestHooks(pi, (ctx) => getState(ctx), {
    afterRequest: (ctx) => {
      const current = getState(ctx);
      updateStatus(ctx, current);
      // A child may have started a shared cooldown (potentially shorter than an already-armed
      // timer for the other cooldown) without arming the parent's timer.
      const next = nextCooldownUntil(current);
      if (next !== undefined && (cooldownTimerTarget === undefined || next < cooldownTimerTarget)) {
        scheduleCooldownEnd(current, ctx);
      }
    },
    onCooldown: (until, ctx) => {
      const current = getState(ctx);
      updateStatus(ctx, current);
      scheduleCooldownEnd(current, ctx);
      if (ctx.hasUI) {
        ctx.ui.notify(
          `Fast mode rate limited; using standard speed until ${new Date(until).toLocaleTimeString()}.`,
          'warning',
        );
      }
    },
    onUnavailable: (modelKey, ctx) => {
      updateStatus(ctx, getState(ctx));
      if (ctx.hasUI) {
        ctx.ui.notify(
          `Fast mode isn't available for ${modelKey} on your plan; using standard speed for it this session. Send the message again.`,
          'warning',
        );
      }
    },
    onGoogleCooldown: (until, ctx) => {
      const current = getState(ctx);
      updateStatus(ctx, current);
      scheduleCooldownEnd(current, ctx);
      if (ctx.hasUI) {
        ctx.ui.notify(
          `Google priority tier rate limited; using standard tier until ${new Date(until).toLocaleTimeString()}.`,
          'warning',
        );
      }
    },
    onGoogleUnavailable: (modelKey, tier, ctx) => {
      updateStatus(ctx, getState(ctx));
      if (ctx.hasUI) {
        ctx.ui.notify(
          `Google ${tier} tier was refused for ${modelKey}; using standard tier for it this session.`,
          'warning',
        );
      }
    },
  });

  // Subagent and workflow children stay at standard speed by default so background
  // work does not burn 2x+ tier multipliers; opt in via `subagents: true` in fast.json.
  const childFactory = (child: ExtensionAPI) =>
    attachRequestHooks(child, () => (state?.config.subagents ? state : undefined));
  pi.on('session_start', () => {
    childExtensions().set(EXTENSION_ID, childFactory);
  });
  pi.on('session_shutdown', () => {
    clearCooldownTimer();
    if (childExtensions().get(EXTENSION_ID) === childFactory) childExtensions().delete(EXTENSION_ID);
  });

  pi.registerCommand('fast', {
    description: 'Toggle Fast mode for supported Anthropic Claude, OpenAI Codex, and Cloudflare AI Gateway GPT models',
    handler: async (args, ctx) => {
      const currentState = getState(ctx);
      if (args.trim()) {
        ctx.ui.notify('Usage: /fast', 'warning');
        return;
      }

      currentState.override = isFastEnabled(currentState) ? 'off' : 'on';
      updateStatus(ctx, currentState);
      ctx.ui.notify(getStatusMessage(ctx, currentState), 'info');
    },
  });

  pi.registerCommand('google-tier', {
    description:
      'Select Google request tier for google and cloudflare-google models: standard, flex, priority, or status',
    handler: async (args, ctx) => {
      const currentState = getState(ctx);
      const arg = args.trim().toLowerCase();
      if (arg === '' || arg === 'status') {
        ctx.ui.notify(getGoogleTierStatus(ctx, currentState), 'info');
        return;
      }
      if (!isGoogleTier(arg)) {
        ctx.ui.notify('Usage: /google-tier [standard|flex|priority|status]', 'warning');
        return;
      }
      currentState.googleTier = arg;
      updateStatus(ctx, currentState);
      ctx.ui.notify(getGoogleTierStatus(ctx, currentState), 'info');
    },
  });
}
