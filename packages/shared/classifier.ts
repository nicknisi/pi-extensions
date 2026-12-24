import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ClassifierApi, ClassifierBoolQuestion, ClassifierModel, JsonObject } from '@earendil-works/pi-ai';
import type { ModelRegistry } from '@earendil-works/pi-coding-agent';

export type Classifier = ClassifierModel<ClassifierApi>;

/** Named classifier model lists; within each preset, the first provider with credentials wins. */
export const CLASSIFIER_PRESETS = {
  jev: [
    'typesafe/jev-latest',
    'openrouter/~typesafe/jev-latest',
    'openrouter/typesafe/jev-1.14',
    'cloudflare-workers-ai/typesafe/jev',
    'vercel-ai-gateway/typesafe-ai/jev',
    'opencode/jev-1.14',
    'opencode-go/jev-1.14',
    'opencode/jev-1.13',
  ],
  'clef-2': ['cloudflare-workers-ai/@cf/cloudflare/clef-2'],
  clef: ['cloudflare-workers-ai/@cf/cloudflare/clef', 'openrouter/cloudflare/clef'],
  'clef-flash': ['cloudflare-workers-ai/@cf/cloudflare/clef-flash', 'openrouter/cloudflare/clef-flash'],
  'clef-omni': ['cloudflare-workers-ai/@cf/cloudflare/clef-omni', 'openrouter/cloudflare/clef-omni'],
} as const satisfies Record<string, readonly string[]>;

export type ClassifierPreset = keyof typeof CLASSIFIER_PRESETS;

/** TypeSafe's Jev on every provider pi lists it under; the first one with credentials wins. */
export const DEFAULT_CLASSIFIERS: readonly string[] = CLASSIFIER_PRESETS.jev;

export interface LoadedClassifierConfig {
  models: string[];
  warnings: string[];
}

const PRESET_LIST = Object.keys(CLASSIFIER_PRESETS).join(', ');

// Keep @earendil-works/pi-coding-agent type-only so pi's native import doesn't load a second copy of pi.
const defaultAgentDir = (): string => process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent');

export function classifierConfigPath(agentDir = defaultAgentDir()): string {
  return join(agentDir, 'configs', 'classifier.json');
}

function expandPreset(name: string): readonly string[] | undefined {
  const key = name.trim();
  return Object.hasOwn(CLASSIFIER_PRESETS, key) ? CLASSIFIER_PRESETS[key as ClassifierPreset] : undefined;
}

function expandSpec(value: unknown): readonly string[] | undefined {
  if (typeof value !== 'string') return undefined;
  const spec = value.trim();
  if (!spec) return undefined;
  const preset = expandPreset(spec);
  if (preset) return preset;
  const slash = spec.indexOf('/');
  if (slash <= 0 || slash === spec.length - 1) return undefined;
  return [spec];
}

/**
 * Expand a preset name or an array of preset names and `provider/model-id` strings
 * into a deduplicated ordered list of classifier specs. `[]` is valid (disables classifiers).
 * Returns undefined on any invalid entry.
 */
export function resolveClassifierSpecs(value: unknown): string[] | undefined {
  if (typeof value === 'string') {
    const expanded = expandSpec(value);
    return expanded ? [...expanded] : undefined;
  }
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const item of value) {
    const expanded = expandSpec(item);
    if (!expanded) return undefined;
    out.push(...expanded);
  }
  return [...new Set(out)];
}

/**
 * Load shared classifier defaults from `<agentDir>/configs/classifier.json`.
 * Accepts `{ "preset": "clef" | ... }` and/or `{ "models": [...] }` (`models` takes precedence).
 * Missing or invalid files fall back to `DEFAULT_CLASSIFIERS`; invalid files report a warning.
 */
export function loadClassifierConfig(agentDir = defaultAgentDir()): LoadedClassifierConfig {
  const path = classifierConfigPath(agentDir);
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { models: [...DEFAULT_CLASSIFIERS], warnings: [] };
    }
    return {
      models: [...DEFAULT_CLASSIFIERS],
      warnings: [`Invalid classifier config at ${path}: ${error instanceof Error ? error.message : String(error)}`],
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return {
      models: [...DEFAULT_CLASSIFIERS],
      warnings: [`Invalid classifier config at ${path}: ${error instanceof Error ? error.message : String(error)}`],
    };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      models: [...DEFAULT_CLASSIFIERS],
      warnings: [`Invalid classifier config at ${path}: expected a JSON object`],
    };
  }

  const o = parsed as Record<string, unknown>;
  if (o.models !== undefined) {
    const resolved = resolveClassifierSpecs(o.models);
    if (resolved) return { models: resolved, warnings: [] };
    return {
      models: [...DEFAULT_CLASSIFIERS],
      warnings: [
        `Invalid classifier config at ${path}: models must be a preset (${PRESET_LIST}) or an array of presets or provider/model-id strings`,
      ],
    };
  }

  if (o.preset !== undefined) {
    const resolved = typeof o.preset === 'string' ? expandPreset(o.preset) : undefined;
    if (resolved) return { models: [...resolved], warnings: [] };
    return {
      models: [...DEFAULT_CLASSIFIERS],
      warnings: [`Invalid classifier config at ${path}: preset must be one of ${PRESET_LIST}`],
    };
  }

  return { models: [...DEFAULT_CLASSIFIERS], warnings: [] };
}

/** Partial so callers degrade on pi versions (and test doubles) without classifier support. */
type Registry = Partial<Pick<ModelRegistry, 'getAvailableOfType' | 'classify'>>;

/**
 * The first `provider/model-id` in `specs` that is a classifier with working
 * credentials, or undefined: no match, no credentials, or no classifier API.
 */
export async function findClassifier(registry: Registry, specs: readonly string[]): Promise<Classifier | undefined> {
  if (!specs.length || typeof registry.getAvailableOfType !== 'function') return undefined;
  try {
    const available = await registry.getAvailableOfType('classifier');
    for (const spec of specs) {
      const match = available.find((m) => `${m.provider}/${m.id}` === spec);
      if (match) return match;
    }
  } catch {
    // Credential lookups can fail; treat that as no classifier.
  }
  return undefined;
}

/** Probability that `question` is true of `state`, or undefined when the call fails. Never throws. */
export async function classifyBool(
  registry: Registry,
  model: Classifier,
  state: JsonObject,
  question: Omit<ClassifierBoolQuestion, 'type'>,
  signal?: AbortSignal,
): Promise<number | undefined> {
  if (typeof registry.classify !== 'function') return undefined;
  try {
    const result = await registry.classify(
      model,
      { state, questions: { q: { type: 'bool', ...question } } },
      signal ? { signal } : {},
    );
    const answer = result.stopReason === 'stop' ? result.answers.q : undefined;
    return answer?.type === 'bool' ? answer.probability : undefined;
  } catch {
    return undefined;
  }
}
