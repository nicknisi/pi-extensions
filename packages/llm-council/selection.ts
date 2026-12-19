import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { ResolvedCouncil } from './config.js';

export const SELECTION_ENTRY = 'llm-council-selection';
export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

export interface CouncilSelection {
  models: string[];
  reviewModels?: string[];
  chairman: string;
  memberThinking: string | null;
  chairmanThinking: string | null;
}

export type CandidateReason =
  | 'exact'
  | 'upgraded'
  | 'provider-fallback'
  | 'config-fallback'
  | 'session-fallback'
  | 'member-fallback';

export interface ModelCandidate {
  model: string;
  name?: string | undefined;
  reason: CandidateReason;
}

export interface ParsedModelId {
  family: string;
  version: string | null;
  tag: string;
  dated: boolean;
  isLatestAlias: boolean;
}

export interface ResolvedMemberPlan {
  label: string;
  configuredModel: string;
  model: string;
  displayName?: string | undefined;
  note?: string | undefined;
  systemPrompt: string;
  fallbacks: ModelCandidate[];
  unresolvedError?: string | undefined;
}

export interface ResolvedChairmanPlan {
  configuredModel: string;
  model: string;
  displayName?: string | undefined;
  note?: string | undefined;
  systemPrompt: string;
  exposePersonas: boolean;
  tools: string[] | null;
  thinking: string | null;
  extensions: string[] | null;
  skills: string[] | null;
  contextFiles: boolean;
  fallbacks: ModelCandidate[];
  /** True when neither configured chairman nor session model resolved, so Phase 2 picks from successfulMembers. */
  deferredToMember?: boolean | undefined;
}

export interface ResolvedLineup {
  member: Omit<ResolvedCouncil['member'], 'council'> & { council: ResolvedMemberPlan[] };
  chairman: ResolvedChairmanPlan;
}

type AvailableModel = ReturnType<ExtensionContext['modelRegistry']['getAvailable']>[number];

const DATE_SUFFIX = /-(?:20\d{2}-?\d{2}-?\d{2}|\d{2}-20\d{2}|\d{4})$/;

function modelKey(model: Pick<AvailableModel, 'provider' | 'id'>): string {
  return `${model.provider}/${model.id}`;
}

export function shortModelRef(reference: string): string {
  const trimmed = reference.trim();
  const slash = trimmed.lastIndexOf('/');
  return slash !== -1 ? trimmed.slice(slash + 1) : trimmed;
}

/**
 * Parse a model ID (without its leading provider prefix) into a normalized
 * family key, comparable version string, colon variant tag, and snapshot flags.
 * Returns null for virtual `~` aliases or empty strings.
 */
export function parseModelId(modelId: string): ParsedModelId | null {
  let raw = modelId.trim().toLowerCase();
  if (!raw || raw.startsWith('~')) return null;

  let tag = '';
  const colon = raw.lastIndexOf(':');
  if (colon !== -1) {
    tag = raw.slice(colon);
    raw = raw.slice(0, colon);
  }

  const slash = raw.lastIndexOf('/');
  let leaf = slash !== -1 ? raw.slice(slash + 1) : raw;
  leaf = leaf.replace(/^(?:global|us|eu|ap)\.[a-z0-9-]+\./, '');

  const dated = DATE_SUFFIX.test(leaf);
  if (dated) leaf = leaf.replace(DATE_SUFFIX, '');

  // Normalize Fireworks `5p2` / `v4p1` decimal notation.
  leaf = leaf.replace(/(^|[-_a-z])(\d+)p(\d+)(?=$|[-_])/g, '$1$2.$3');

  const tokens = leaf.split(/[-_\s]+/).filter(Boolean);
  const familyTokens: string[] = [];
  let version: string | null = null;

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (version === null) {
      if (/^\d+(?:\.\d+)*$/.test(token) && !/^\d{4,}$/.test(token)) {
        if (!token.includes('.') && i + 1 < tokens.length && /^\d{1,2}$/.test(tokens[i + 1]!)) {
          version = `${token}.${tokens[++i]!}`;
        } else {
          version = token;
        }
        continue;
      }
      const prefixed = /^([a-z]+)(\d+(?:\.\d+)*)$/.exec(token);
      if (prefixed && !/^\d{4,}$/.test(prefixed[2]!)) {
        familyTokens.push(prefixed[1]!);
        const ver = prefixed[2]!;
        if (!ver.includes('.') && i + 1 < tokens.length && /^\d{1,2}$/.test(tokens[i + 1]!)) {
          version = `${ver}.${tokens[++i]!}`;
        } else {
          version = ver;
        }
        continue;
      }
    }
    familyTokens.push(token);
  }

  const isLatestAlias = version === null && familyTokens.at(-1) === 'latest';
  if (isLatestAlias) familyTokens.pop();

  const family = familyTokens.join('-');
  if (!family) return null;
  return { family, version, tag, dated, isLatestAlias };
}

/**
 * Compare two parsed version strings. Returns >0 when `a` is newer than `b`.
 * Concrete versions rank above null (unversioned).
 */
export function compareVersions(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a !== null && b === null) return 1;
  if (a === null && b !== null) return -1;

  const pa = a!.split('.');
  const pb = b!.split('.');
  const majorDiff = Number(pa[0] ?? '0') - Number(pb[0] ?? '0');
  if (majorDiff !== 0) return majorDiff;

  // shortcut: compares minor version fractionally so grok-4.20 < grok-4.7; revisit if a family ships .10 after .9
  const minorFracDiff = Number(`0.${pa[1] ?? '0'}`) - Number(`0.${pb[1] ?? '0'}`);
  if (minorFracDiff !== 0) return minorFracDiff;

  const len = Math.max(pa.length, pb.length);
  for (let i = 2; i < len; i++) {
    const diff = Number(pa[i] ?? '0') - Number(pb[i] ?? '0');
    if (diff !== 0) return diff;
  }

  const minorIntDiff = Number(pa[1] ?? '0') - Number(pb[1] ?? '0');
  if (minorIntDiff !== 0) return minorIntDiff;
  return pa.length - pb.length;
}

function splitProvider(
  reference: string,
  available: readonly AvailableModel[],
): { provider?: string; modelId: string } {
  const trimmed = reference.trim();
  const firstSlash = trimmed.indexOf('/');
  if (firstSlash === -1) return { modelId: trimmed };

  const lower = trimmed.toLowerCase();
  let matchedProvider: string | undefined;
  for (const model of available) {
    const prefix = model.provider.toLowerCase();
    if (matchedProvider && matchedProvider.length >= model.provider.length) continue;
    if (lower.startsWith(`${prefix}/`) && trimmed.length > prefix.length + 1) {
      matchedProvider = model.provider;
    }
  }
  if (matchedProvider) {
    return { provider: matchedProvider, modelId: trimmed.slice(matchedProvider.length + 1).trim() };
  }
  // Exact full registry model ID containing slashes (e.g. OpenRouter's `z-ai/glm-5.3`).
  const exactIdMatches = available.filter((model) => model.id.toLowerCase() === lower);
  if (exactIdMatches.length === 1) {
    return { provider: exactIdMatches[0]!.provider, modelId: exactIdMatches[0]!.id };
  }
  if (exactIdMatches.length > 1) {
    return { modelId: trimmed };
  }
  const provider = trimmed.slice(0, firstSlash).trim();
  const modelId = trimmed.slice(firstSlash + 1).trim();
  return provider && modelId ? { provider, modelId } : { modelId: trimmed };
}

function compareByLatest(
  a: { model: AvailableModel; parsed: ParsedModelId },
  b: { model: AvailableModel; parsed: ParsedModelId },
): number {
  if (a.parsed.dated !== b.parsed.dated) return a.parsed.dated ? 1 : -1;
  const ver = compareVersions(b.parsed.version, a.parsed.version);
  if (ver !== 0) return ver;
  return a.model.id.localeCompare(b.model.id);
}

function makeProviderRank(
  ctx: ExtensionContext,
  preferredProviders: ReadonlySet<string>,
): (provider: string) => number {
  const sessionProvider = ctx.model?.provider?.toLowerCase();
  const scopedProviders = new Set(ctx.scopedModels?.map(({ model }) => model.provider.toLowerCase()) ?? []);
  return (provider: string) => {
    const p = provider.toLowerCase();
    if (sessionProvider && p === sessionProvider) return 0;
    if (scopedProviders.has(p)) return 1;
    if (preferredProviders.has(p)) return 2;
    if (p === 'openrouter') return 4;
    return 3;
  };
}

function filterLatestAliases(
  entries: { model: AvailableModel; parsed: ParsedModelId }[],
): { model: AvailableModel; parsed: ParsedModelId }[] {
  const concrete = entries.filter((entry) => !entry.parsed.isLatestAlias);
  return concrete.length > 0 ? concrete : entries;
}

// Short names are portable. Only automatic reviews use the alternatives in each row.
const reviewFamilies = {
  astra: ['gpt-astra', 'gpt-sol', 'gpt-pro', 'gpt'],
  fable: ['claude-fable', 'claude-opus'],
  neon: ['gemini-neon', 'gemini-pro', 'gemini-pro-preview'],
};

export function portableFamily(reference: string): string | undefined {
  const key = reference.trim().toLowerCase();
  return Object.hasOwn(reviewFamilies, key) ? reviewFamilies[key as keyof typeof reviewFamilies][0] : undefined;
}

/** Keep the newest version of each preferred family, spreading ties across providers. */
export function defaultReviewModels(ctx: ExtensionContext, council: ResolvedCouncil): string[] {
  const rank = makeProviderRank(ctx, new Set());
  const available = ctx.modelRegistry.getAvailable();
  const choices = available.flatMap((model) => {
    const parsed = parseModelId(model.id);
    return !parsed || parsed.dated || parsed.tag ? [] : [{ model, parsed }];
  });
  choices.sort(
    (a, b) =>
      compareVersions(b.parsed.version, a.parsed.version) ||
      rank(a.model.provider) - rank(b.model.provider) ||
      a.model.provider.localeCompare(b.model.provider),
  );
  const groups = Object.values(reviewFamilies)
    .map((families) => {
      const best = families.map((family) => choices.find((c) => c.parsed.family === family)).find(Boolean);
      const models = best
        ? choices
            .filter(
              ({ parsed }) =>
                parsed.family === best.parsed.family && compareVersions(parsed.version, best.parsed.version) === 0,
            )
            .map((c) => c.model)
        : [];
      return models;
    })
    .filter((models) => models.length);

  // Try ranked routes for the three families together: a greedy choice can force a duplicate.
  let picked: AvailableModel[] = [];
  let bestCount = 0;
  function choose(route: AvailableModel[]): boolean {
    const group = groups[route.length];
    if (group) return group.some((model) => choose([...route, model]));
    const count = new Set(route.map((model) => model.provider)).size;
    if (count > bestCount) {
      bestCount = count;
      picked = route;
    }
    return count === groups.length;
  }
  choose([]);
  const providers = new Set(picked.map((model) => model.provider));
  const selected = picked.map(modelKey);
  if (selected.length < 3) {
    const configured = council.member.council.flatMap((m) => [m.model, ...m.fallbacks]);
    const extras = [
      ...configured,
      ...ctx.scopedModels.map(({ model }) => modelKey(model)),
      ...(ctx.model ? [modelKey(ctx.model)] : []),
    ];
    for (const distinct of [true, false]) {
      for (const ref of extras) {
        if (selected.length === 3) return selected;
        const model = available.find((a) => sameModelReference(ref, modelKey(a)));
        if (!model || (distinct && providers.has(model.provider))) continue;
        if (selected.some((id) => parseModelId(id)?.family === parseModelId(model.id)?.family)) continue;
        selected.push(modelKey(model));
        providers.add(model.provider);
      }
    }
  }
  return selected;
}

function requestedTag(reference: string): string {
  const trimmed = reference.trim().toLowerCase();
  const colon = trimmed.lastIndexOf(':');
  return colon !== -1 ? trimmed.slice(colon) : '';
}

function matchesImplicitFilters(
  model: AvailableModel,
  reqTag: string,
  allowDated: boolean,
  allowVirtual: boolean,
): boolean {
  if (!allowVirtual && model.id.startsWith('~')) return false;
  const mp = parseModelId(model.id);
  if (!mp) return reqTag === '' && allowVirtual;
  if (mp.tag !== reqTag) return false;
  if (mp.dated && !allowDated) return false;
  return true;
}

function matchesConfiguredVersion(
  configuredRef: string,
  candidateKey: string,
  available: readonly AvailableModel[],
): boolean {
  if (sameModelReference(configuredRef, candidateKey)) return true;
  const cfg = splitProvider(configuredRef, available);
  const cand = splitProvider(candidateKey, available);
  if (cfg.provider && cfg.provider.toLowerCase() !== cand.provider?.toLowerCase()) return false;
  const cfgParsed = parseModelId(cfg.modelId);
  const candParsed = parseModelId(cand.modelId);
  return Boolean(
    cfgParsed &&
    candParsed &&
    cfgParsed.family === candParsed.family &&
    cfgParsed.tag === candParsed.tag &&
    cfgParsed.version !== null &&
    compareVersions(cfgParsed.version, candParsed.version) === 0,
  );
}

function buildCandidatesForReference(
  reference: string,
  available: readonly AvailableModel[],
  providerRank: (provider: string) => number,
  preferLatest: boolean,
  isConfigFallback: boolean,
): ModelCandidate[] {
  const trimmed = reference.trim();
  if (!/[a-z0-9]/i.test(trimmed)) return [];

  const { provider, modelId } = splitProvider(trimmed, available);
  const family = portableFamily(trimmed);
  const parsed = parseModelId(family ?? modelId);
  const out: ModelCandidate[] = [];
  const seen = new Set<string>();

  const push = (model: AvailableModel, reason: CandidateReason) => {
    const k = modelKey(model);
    if (seen.has(k)) return;
    seen.add(k);
    out.push({ model: k, name: model.name || undefined, reason: isConfigFallback ? 'config-fallback' : reason });
  };

  const indexed = available
    .map((model) => ({ model, parsed: parseModelId(model.id) }))
    .filter((entry): entry is { model: AvailableModel; parsed: ParsedModelId } => entry.parsed !== null);
  const allowDated = Boolean(parsed?.dated);

  if (provider) {
    const providerLower = provider.toLowerCase();
    const exact = available.find(
      (m) => m.provider.toLowerCase() === providerLower && m.id.toLowerCase() === modelId.toLowerCase(),
    );

    if (exact && (!preferLatest || modelId.startsWith('~') || parsed?.isLatestAlias)) {
      push(exact, 'exact');
    }

    if (parsed) {
      const familyMatches = filterLatestAliases(
        indexed.filter(
          (entry) =>
            entry.model.provider.toLowerCase() === providerLower &&
            entry.parsed.family === parsed.family &&
            entry.parsed.tag === parsed.tag &&
            (!entry.parsed.dated || allowDated),
        ),
      ).sort(compareByLatest);

      if (familyMatches.length > 0) {
        const best = familyMatches[0]!;
        const sameVersion =
          parsed.version !== null
            ? familyMatches.find(
                (entry) =>
                  (!entry.parsed.dated || allowDated) && compareVersions(entry.parsed.version, parsed.version) === 0,
              )
            : undefined;

        if (preferLatest) {
          push(best.model, exact && modelKey(best.model) === modelKey(exact) ? 'exact' : 'upgraded');
          // Keep the originally requested (or normalized same-version) model next on the same provider
          // so a newly cataloged version that fails at request time falls back before leaving the provider.
          if (exact) push(exact, 'exact');
          else if (sameVersion) push(sameVersion.model, 'upgraded');
        } else {
          if (!exact && sameVersion) push(sameVersion.model, 'upgraded');
          push(best.model, 'upgraded');
        }
      } else if (exact) {
        push(exact, 'exact');
      }

      // Cross-provider fallback: best non-dated model per other authenticated provider in the same family.
      const otherByProvider = new Map<string, { model: AvailableModel; parsed: ParsedModelId }[]>();
      for (const entry of indexed) {
        if (entry.model.provider.toLowerCase() === providerLower) continue;
        if (entry.parsed.family !== parsed.family || entry.parsed.tag !== parsed.tag) continue;
        if (entry.parsed.dated && !allowDated) continue;
        const list = otherByProvider.get(entry.model.provider) ?? [];
        list.push(entry);
        otherByProvider.set(entry.model.provider, list);
      }
      const bestOthers = [...otherByProvider.values()]
        .map((entries) => filterLatestAliases(entries).sort(compareByLatest)[0]!)
        .sort((a, b) => {
          if (a.parsed.dated !== b.parsed.dated) return a.parsed.dated ? 1 : -1;
          const ver = compareVersions(b.parsed.version, a.parsed.version);
          if (ver !== 0) return ver;
          const rank = providerRank(a.model.provider) - providerRank(b.model.provider);
          if (rank !== 0) return rank;
          return a.model.provider.localeCompare(b.model.provider);
        });
      for (const entry of bestOthers) push(entry.model, 'provider-fallback');
    }
    return out;
  }

  // Unqualified reference (no provider prefix).
  const exactBare = available.filter((m) => m.id.toLowerCase() === modelId.toLowerCase());
  if (!preferLatest && exactBare.length === 1) {
    push(exactBare[0]!, 'exact');
  }

  if (parsed) {
    const byProvider = new Map<string, { model: AvailableModel; parsed: ParsedModelId }[]>();
    for (const entry of indexed) {
      if (entry.parsed.family !== parsed.family || entry.parsed.tag !== parsed.tag) continue;
      if (entry.parsed.dated && !allowDated) continue;
      const list = byProvider.get(entry.model.provider) ?? [];
      list.push(entry);
      byProvider.set(entry.model.provider, list);
    }
    const bestPerProvider = [...byProvider.values()]
      .map((entries) => filterLatestAliases(entries).sort(compareByLatest)[0]!)
      .sort((a, b) => {
        if (a.parsed.dated !== b.parsed.dated) return a.parsed.dated ? 1 : -1;
        const ver = compareVersions(b.parsed.version, a.parsed.version);
        if (ver !== 0) return ver;
        const rank = providerRank(a.model.provider) - providerRank(b.model.provider);
        if (rank !== 0) return rank;
        return a.model.provider.localeCompare(b.model.provider);
      });
    bestPerProvider.forEach((entry, index) => {
      const exactOnProvider = exactBare.find((m) => m.provider === entry.model.provider);
      const isExact = exactOnProvider && modelKey(exactOnProvider) === modelKey(entry.model);
      push(entry.model, index === 0 ? (isExact ? 'exact' : 'upgraded') : 'provider-fallback');
      if (index === 0 && preferLatest && exactOnProvider) push(exactOnProvider, 'exact');
    });
  }

  if (!family && out.length === 0) {
    const normalize = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, '');
    const normQuery = normalize(trimmed);
    const reqTag = requestedTag(trimmed);
    const allowVirtual = modelId.startsWith('~');
    const fuzzy = available.filter(
      (model) =>
        matchesImplicitFilters(model, reqTag, allowDated, allowVirtual) &&
        (normalize(modelKey(model)).includes(normQuery) || normalize(model.name ?? '').includes(normQuery)),
    );
    if (fuzzy.length === 1) push(fuzzy[0]!, 'upgraded');
  }

  return out;
}

function buildSlotCandidates(
  primary: string,
  configFallbacks: readonly string[],
  available: readonly AvailableModel[],
  ctx: ExtensionContext,
  providerRank: (provider: string) => number,
  opts: { preferLatest: boolean; includeSessionFallback?: boolean },
): ModelCandidate[] {
  const out: ModelCandidate[] = [];
  const seen = new Set<string>();
  const addAll = (candidates: ModelCandidate[]) => {
    for (const candidate of candidates) {
      if (seen.has(candidate.model)) continue;
      seen.add(candidate.model);
      out.push(candidate);
    }
  };

  addAll(buildCandidatesForReference(primary, available, providerRank, opts.preferLatest, false));
  for (const fb of configFallbacks) {
    addAll(buildCandidatesForReference(fb, available, providerRank, true, true));
  }

  if (opts.includeSessionFallback && ctx.model) {
    const sessionKey = modelKey(ctx.model);
    if (!seen.has(sessionKey)) {
      const catalogMatch = available.find((m) => modelKey(m) === sessionKey);
      seen.add(sessionKey);
      out.push({
        model: sessionKey,
        name: catalogMatch?.name || ctx.model.name || undefined,
        reason: 'session-fallback',
      });
    }
  }
  return out;
}

export function formatCandidateDisplay(
  configuredModel: string,
  configuredDisplayName: string | undefined,
  candidate: ModelCandidate,
  isRetry = false,
): { displayName?: string | undefined; note?: string | undefined } {
  if (!isRetry && sameModelReference(configuredModel, candidate.model)) {
    return { displayName: configuredDisplayName, note: undefined };
  }

  const configuredSlash = configuredModel.indexOf('/');
  const configuredProvider = configuredSlash > 0 ? configuredModel.slice(0, configuredSlash).toLowerCase() : undefined;
  const actualSlash = candidate.model.indexOf('/');
  const actualProvider = actualSlash > 0 ? candidate.model.slice(0, actualSlash) : undefined;
  const providerChanged =
    !!configuredProvider && !!actualProvider && configuredProvider !== actualProvider.toLowerCase();

  const displayName =
    providerChanged || portableFamily(configuredModel)
      ? candidate.name
        ? candidate.name.endsWith(` · ${actualProvider}`)
          ? candidate.name
          : `${candidate.name} · ${actualProvider}`
        : candidate.model
      : (candidate.name ?? candidate.model);

  const origin = shortModelRef(configuredModel);
  let note: string;
  if (isRetry) {
    note = sameModelReference(configuredModel, candidate.model) ? `retry fallback` : `retry fallback for ${origin}`;
  } else {
    switch (candidate.reason) {
      case 'upgraded':
        note = `latest for ${origin}`;
        break;
      case 'session-fallback':
        note = `session fallback for ${origin}`;
        break;
      case 'member-fallback':
        note = `member fallback for ${origin}`;
        break;
      default:
        note = `fallback for ${origin}`;
        break;
    }
  }

  return { displayName, note };
}

/**
 * Resolve every configured member and the chairman against available models:
 * - Configured/default members auto-upgrade to the latest version in their family,
 *   then fall back across providers and explicit `fallbacks` lists.
 * - Explicit per-call overrides stay pinned when exact (while still getting
 *   runtime fallback candidates).
 * - Unresolved members are marked with `unresolvedError` instead of aborting the
 *   whole council, failing only when zero members can be resolved.
 * - Unresolved chairmen fall back to the session model or a resolved member.
 */
export function resolveCouncilLineup(
  council: ResolvedCouncil,
  ctx: ExtensionContext,
  options: { pinnedMembers?: boolean; pinnedChairman?: boolean } = {},
): ResolvedLineup {
  const available = ctx.modelRegistry.getAvailable();
  const preferredProviders = new Set<string>();
  for (const m of council.member.council) {
    const p = splitProvider(m.model, available).provider;
    if (p) preferredProviders.add(p.toLowerCase());
  }
  const chairProvider = splitProvider(council.chairman.model, available).provider;
  if (chairProvider) preferredProviders.add(chairProvider.toLowerCase());
  const providerRank = makeProviderRank(ctx, preferredProviders);

  const memberCandidateLists = council.member.council.map((m) =>
    buildSlotCandidates(m.model, m.fallbacks, available, ctx, providerRank, {
      preferLatest: !options.pinnedMembers,
    }),
  );

  // Claim exact-already-latest (including separator-equivalent) or pinned slots
  // first so another member in the same family does not steal an explicitly
  // configured newer member's slot, while still letting duplicate-model personas
  // upgrade together.
  const claimedBy = new Map<string, string>();
  const chosenPrimary: (ModelCandidate | undefined)[] = Array.from({ length: council.member.council.length });
  memberCandidateLists.forEach((candidates, i) => {
    const top = candidates[0];
    const configured = council.member.council[i]!.model;
    if (
      top &&
      (options.pinnedMembers || top.reason === 'exact' || matchesConfiguredVersion(configured, top.model, available))
    ) {
      chosenPrimary[i] = top;
      claimedBy.set(top.model, configured.toLowerCase());
    }
  });
  memberCandidateLists.forEach((candidates, i) => {
    if (chosenPrimary[i] || candidates.length === 0) return;
    const configured = council.member.council[i]!.model.toLowerCase();
    const pick =
      candidates.find((c) => {
        const owner = claimedBy.get(c.model);
        return owner === undefined || owner === configured;
      }) ?? candidates[0]!;
    chosenPrimary[i] = pick;
    if (!claimedBy.has(pick.model)) claimedBy.set(pick.model, configured);
  });

  const members: ResolvedMemberPlan[] = council.member.council.map((m, i) => {
    const candidates = memberCandidateLists[i]!;
    const primary = chosenPrimary[i];
    if (!primary) {
      return {
        label: m.label,
        configuredModel: m.model,
        model: m.model,
        displayName: m.displayName,
        systemPrompt: m.systemPrompt,
        fallbacks: [],
        unresolvedError: `No available model matches "${m.model}". Use /council settings or /login.`,
      };
    }
    const { displayName, note } = formatCandidateDisplay(m.model, m.displayName, primary);
    return {
      label: m.label,
      configuredModel: m.model,
      model: primary.model,
      displayName,
      note,
      systemPrompt: m.systemPrompt,
      fallbacks: candidates.filter((c) => c.model !== primary.model),
    };
  });

  const resolvedMembers = members.filter((m) => !m.unresolvedError);
  if (resolvedMembers.length === 0) {
    const missing = members.map((m) => `"${m.configuredModel}"`).join(', ');
    throw new Error(
      `No available council model matches ${missing}. Use /council settings or configure its provider with /login.`,
    );
  }

  const chairCandidates = buildSlotCandidates(
    council.chairman.model,
    council.chairman.fallbacks,
    available,
    ctx,
    providerRank,
    {
      preferLatest: !options.pinnedChairman,
      includeSessionFallback: true,
    },
  );
  const deferredToMember = chairCandidates.length === 0;
  const chairPrimary: ModelCandidate = deferredToMember
    ? {
        model: resolvedMembers[0]!.model,
        name: available.find((a) => modelKey(a) === resolvedMembers[0]!.model)?.name || undefined,
        reason: 'member-fallback',
      }
    : chairCandidates[0]!;
  const chairDisplay = formatCandidateDisplay(council.chairman.model, council.chairman.displayName, chairPrimary);

  return {
    member: {
      ...council.member,
      council: members,
    },
    chairman: {
      ...council.chairman,
      configuredModel: council.chairman.model,
      model: chairPrimary.model,
      displayName: chairDisplay.displayName,
      note: chairDisplay.note,
      fallbacks: deferredToMember ? [] : chairCandidates.slice(1),
      ...(deferredToMember ? { deferredToMember: true } : {}),
    },
  };
}

export function selectionFromCouncil(council: ResolvedCouncil): CouncilSelection {
  return {
    models: council.member.council.map((member) => member.model),
    reviewModels: council.review.models,
    chairman: council.chairman.model,
    memberThinking: council.member.thinking,
    chairmanThinking: council.chairman.thinking,
  };
}

export function restoreSelection(ctx: ExtensionContext): CouncilSelection | undefined {
  let selection: CouncilSelection | undefined;
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type !== 'custom' || entry.customType !== SELECTION_ENTRY) continue;
    const data = entry.data as CouncilSelection | null | undefined;
    if (data === null) selection = undefined;
    else if (
      data &&
      Array.isArray(data.models) &&
      data.models.length > 0 &&
      data.models.every((model) => typeof model === 'string' && model.trim()) &&
      (data.reviewModels === undefined ||
        (Array.isArray(data.reviewModels) &&
          data.reviewModels.every((model) => typeof model === 'string' && model.trim()))) &&
      typeof data.chairman === 'string' &&
      data.chairman.trim() &&
      [data.memberThinking, data.chairmanThinking].every((level) => level === null || THINKING_LEVELS.includes(level))
    )
      selection = data;
  }
  return selection;
}

/** A bare ID and its provider-qualified form identify the same configured persona. */
export function sameModelReference(configured: string, selected: string): boolean {
  return configured === selected || configured === selected.slice(selected.indexOf('/') + 1);
}

export function applySelection(council: ResolvedCouncil, selection: Partial<CouncilSelection>): ResolvedCouncil {
  return {
    review: { ...council.review, models: selection.reviewModels ?? council.review.models },
    member: {
      ...council.member,
      thinking: selection.memberThinking !== undefined ? selection.memberThinking : council.member.thinking,
      council:
        selection.models?.map((model, index) => {
          const existing = council.member.council.find((member) => sameModelReference(member.model, model));
          return {
            label: `Member ${index + 1}`,
            systemPrompt: council.member.defaultSystemPrompt,
            fallbacks: [],
            ...existing,
            model,
          };
        }) ?? council.member.council,
    },
    chairman: {
      ...council.chairman,
      ...(selection.chairman !== undefined && selection.chairman !== council.chairman.model
        ? {
            model: selection.chairman,
            displayName: sameModelReference(council.chairman.model, selection.chairman)
              ? council.chairman.displayName
              : undefined,
            fallbacks: sameModelReference(council.chairman.model, selection.chairman) ? council.chairman.fallbacks : [],
          }
        : {}),
      thinking: selection.chairmanThinking !== undefined ? selection.chairmanThinking : council.chairman.thinking,
    },
  };
}

/**
 * Collapse multiple versions of the same family on the same provider down to
 * the latest version, while keeping distinct providers or families separate so
 * ambiguity prompts only ask meaningful choices.
 */
function collapseVersionsPerProvider(matches: AvailableModel[]): AvailableModel[] {
  const grouped = new Map<string, { model: AvailableModel; parsed: ParsedModelId | null }[]>();
  for (const model of matches) {
    const parsed = parseModelId(model.id);
    const groupKey = parsed ? `${model.provider}\0${parsed.family}\0${parsed.tag}` : modelKey(model);
    const list = grouped.get(groupKey) ?? [];
    list.push({ model, parsed });
    grouped.set(groupKey, list);
  }
  const collapsed: AvailableModel[] = [];
  for (const entries of grouped.values()) {
    if (entries.length === 1 || !entries[0]!.parsed) {
      collapsed.push(entries[0]!.model);
      continue;
    }
    const valid = entries.filter((e): e is { model: AvailableModel; parsed: ParsedModelId } => e.parsed !== null);
    collapsed.push(filterLatestAliases(valid).sort(compareByLatest)[0]!.model);
  }
  return collapsed;
}

/**
 * Resolve an explicit per-call override (or settings choice). Exact matches
 * stay pinned; missing qualified references fall back to the latest version in
 * the same family or another authenticated provider; ambiguous unqualified
 * references prompt in interactive mode.
 */
export async function resolveCouncilModel(
  reference: string,
  ctx: ExtensionContext,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted();
  const models = ctx.modelRegistry.getAvailable();
  const query = reference.trim().toLowerCase();
  if (!/[a-z0-9]/.test(query))
    throw new Error('Council model must contain a model name. Use /council settings to choose a model.');

  if (portableFamily(query)) {
    const [latest] = buildCandidatesForReference(query, models, makeProviderRank(ctx, new Set()), true, false);
    if (latest) return latest.model;
    throw new Error(`No available council model matches "${reference}". Use /council settings or /login.`);
  }

  const exactKey = models.filter((model) => modelKey(model).toLowerCase() === query);
  if (exactKey.length === 1) return modelKey(exactKey[0]!);

  const exactId = models.filter((model) => model.id.toLowerCase() === query);
  if (exactId.length === 1) return modelKey(exactId[0]!);

  if (exactId.length === 0 && reference.includes('/')) {
    const providerRank = makeProviderRank(ctx, new Set());
    const candidates = buildCandidatesForReference(reference, models, providerRank, false, false);
    if (candidates.length > 0) return candidates[0]!.model;
    throw new Error(
      `No available council model matches "${reference}". Use /council settings or configure its provider with /login.`,
    );
  }

  const normalize = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, '');
  const parsedQuery = parseModelId(reference);
  const reqTag = requestedTag(reference);
  const allowDated = Boolean(parsedQuery?.dated);
  const allowVirtual = reference.trim().startsWith('~');
  let matches = exactId.length
    ? exactId
    : models.filter(
        (model) =>
          matchesImplicitFilters(model, reqTag, allowDated, allowVirtual) &&
          (normalize(modelKey(model)).includes(normalize(query)) ||
            normalize(model.name ?? '').includes(normalize(query))),
      );

  if (matches.length > 1 && exactId.length === 0) {
    if (parsedQuery && parsedQuery.version !== null) {
      const sameVersion = matches.filter((model) => {
        const mp = parseModelId(model.id);
        return (
          mp !== null &&
          mp.family === parsedQuery.family &&
          mp.tag === parsedQuery.tag &&
          (!mp.dated || allowDated) &&
          compareVersions(mp.version, parsedQuery.version) === 0
        );
      });
      if (sameVersion.length > 0) matches = sameVersion;
    }
    if (matches.length > 1) {
      matches = collapseVersionsPerProvider(matches);
    }
  }

  if (!matches.length) {
    const providerRank = makeProviderRank(ctx, new Set());
    const candidates = buildCandidatesForReference(reference, models, providerRank, false, false);
    if (candidates.length > 0) return candidates[0]!.model;
    throw new Error(
      `No available council model matches "${reference}". Use /council settings or configure its provider with /login.`,
    );
  }
  if (matches.length === 1) return modelKey(matches[0]!);
  const choices = matches.map(modelKey);
  if (!ctx.hasUI) throw new Error(`Ambiguous council model "${reference}". Specify one of: ${choices.join(', ')}`);
  const selected = await ctx.ui.select(
    `Choose council model for "${reference}"`,
    choices,
    signal ? { signal } : undefined,
  );
  signal?.throwIfAborted();
  if (!selected) throw new Error('Council model selection cancelled. No council was started.');
  return selected;
}

export async function resolveOverrides(
  overrides: { models?: string[] | undefined; chairman?: string | undefined },
  ctx: ExtensionContext,
  signal?: AbortSignal,
): Promise<Partial<CouncilSelection>> {
  const result: Partial<CouncilSelection> = {};
  if (overrides.models !== undefined) {
    if (!overrides.models.length) throw new Error('Select at least one council member in /council settings.');
    result.models = [];
    // Resolve sequentially so ambiguous references cannot open competing dialogs.
    for (const model of overrides.models) result.models.push(await resolveCouncilModel(model, ctx, signal));
    if (new Set(result.models).size !== result.models.length)
      throw new Error('Council members must be distinct models.');
  }
  if (overrides.chairman !== undefined) result.chairman = await resolveCouncilModel(overrides.chairman, ctx, signal);
  return result;
}

export function updateCouncilStatus(ctx: ExtensionContext, council: ResolvedCouncil, selected: boolean): void {
  const available = ctx.modelRegistry.getAvailable();
  const name = (reference: string) => available.find((model) => modelKey(model) === reference)?.name ?? reference;
  const names = council.member.council.map((member) => member.displayName ?? name(member.model));
  const reviewers = council.review.models.length ? ` · review: ${council.review.models.map(name).join(' + ')}` : '';
  ctx.ui.setStatus(
    'llm-council',
    selected
      ? `Council: ${names.join(' + ')} · chair: ${council.chairman.displayName ?? name(council.chairman.model)}${reviewers}`
      : undefined,
  );
}
