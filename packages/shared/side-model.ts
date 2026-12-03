import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';

/**
 * Count a side request in the session's cost and stats with `pi.appendUsage` (pi >= 1.8; a no-op
 * before). Never throws: the session may have been replaced while the request ran.
 */
export function recordUsage(
  pi: Pick<ExtensionAPI, 'appendUsage'>,
  kind: string,
  message: Pick<AssistantMessage, 'provider' | 'model' | 'responseModel' | 'usage'>,
): void {
  if (!message.usage?.totalTokens && !message.usage?.cost?.total) return;
  try {
    pi.appendUsage?.({
      kind,
      provider: message.provider,
      model: message.responseModel ?? message.model,
      usage: message.usage,
    });
  } catch {
    // A stale pi (session replaced mid-request) throws; the cost goes unrecorded.
  }
}

/** Choose an available optional chat model, otherwise the current session model. */
export async function selectSideModel(
  ctx: Pick<ExtensionContext, 'model' | 'modelRegistry'>,
  preferences: readonly string[],
  signal?: AbortSignal,
): Promise<ExtensionContext['model']> {
  for (const preference of preferences) {
    if (signal?.aborted) return undefined;
    const slash = preference.indexOf('/');
    if (slash <= 0 || slash === preference.length - 1 || /\s/.test(preference)) continue;
    const provider = preference.slice(0, slash);
    const id = preference.slice(slash + 1);
    try {
      const registry = ctx.modelRegistry;
      if (typeof registry.getAvailableOfType !== 'function') {
        // Older supported hosts expose auth checks but not typed model availability.
        const model = registry.find(provider, id);
        if (model && (await registry.getApiKeyAndHeaders(model)).ok) {
          return signal?.aborted ? undefined : model;
        }
        continue;
      }
      const available = await registry.getAvailableOfType('chat', provider, signal ? { signal } : {});
      if (signal?.aborted) return undefined;
      const model = available.find((model) => model.provider === provider && model.id === id);
      if (model) return model;
    } catch {
      // Credential discovery can fail for one provider without blocking the next.
    }
  }
  return signal?.aborted ? undefined : ctx.model;
}

type SideModel = NonNullable<ExtensionContext['model']>;

/**
 * Run a side request on `model`; if it fails (throws), retry once on the current session model.
 * Catches configured models that resolve but fail at request time (deprecated/410, outage, quota),
 * which `selectSideModel` cannot detect. `run` must throw on provider errors, including
 * `stopReason: 'error'` replies. Aborts and failures of the session model itself propagate.
 */
export async function withSessionFallback<T>(
  ctx: Pick<ExtensionContext, 'model'>,
  model: SideModel,
  run: (model: SideModel) => Promise<T>,
  options: { signal?: AbortSignal; onFallback?: (error: unknown, fallback: SideModel) => void } = {},
): Promise<T> {
  try {
    return await run(model);
  } catch (error) {
    const fallback = ctx.model;
    if (options.signal?.aborted || !fallback || (fallback.provider === model.provider && fallback.id === model.id)) {
      throw error;
    }
    options.onFallback?.(error, fallback);
    return run(fallback);
  }
}
