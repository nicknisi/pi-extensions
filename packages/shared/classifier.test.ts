import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CLASSIFIER_PRESETS,
  type Classifier,
  classifyBool,
  DEFAULT_CLASSIFIERS,
  findClassifier,
  loadClassifierConfig,
  resolveClassifierSpecs,
} from './classifier.ts';

const model = (provider: string, id: string) => ({ provider, id }) as Classifier;
const question = { instructions: 'q', criteria: { true: 'yes', false: 'no' } };

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pi-classifier-'));
  tempDirs.push(dir);
  return dir;
}

function writeClassifierConfig(agentDir: string, raw: string): void {
  const dir = join(agentDir, 'configs');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'classifier.json'), raw);
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('resolveClassifierSpecs', () => {
  it('expands preset names, explicit specs, and mixed arrays while deduplicating', () => {
    expect(resolveClassifierSpecs('clef-2')).toEqual(['cloudflare-workers-ai/@cf/cloudflare/clef-2']);
    expect(resolveClassifierSpecs('clef')).toEqual([...CLASSIFIER_PRESETS.clef]);
    expect(resolveClassifierSpecs(' clef-flash ')).toEqual([...CLASSIFIER_PRESETS['clef-flash']]);
    expect(resolveClassifierSpecs(['clef', 'openrouter/cloudflare/clef', 'jev'])).toEqual([
      ...CLASSIFIER_PRESETS.clef,
      ...CLASSIFIER_PRESETS.jev,
    ]);
    expect(resolveClassifierSpecs('openrouter/cloudflare/clef-omni')).toEqual(['openrouter/cloudflare/clef-omni']);
    expect(resolveClassifierSpecs([])).toEqual([]);
  });

  it('rejects unknown presets, malformed specs, and non-strings', () => {
    expect(resolveClassifierSpecs('unknown')).toBeUndefined();
    expect(resolveClassifierSpecs('toString')).toBeUndefined();
    expect(resolveClassifierSpecs(['clef', 'not-a-model'])).toBeUndefined();
    expect(resolveClassifierSpecs(['openrouter/'])).toBeUndefined();
    expect(resolveClassifierSpecs(['/clef'])).toBeUndefined();
    expect(resolveClassifierSpecs('')).toBeUndefined();
    expect(resolveClassifierSpecs(42)).toBeUndefined();
    expect(resolveClassifierSpecs({})).toBeUndefined();
  });
});

describe('loadClassifierConfig', () => {
  it('falls back to DEFAULT_CLASSIFIERS when classifier.json is missing or empty', () => {
    const dir = tempDir();
    expect(loadClassifierConfig(dir)).toEqual({ models: [...DEFAULT_CLASSIFIERS], warnings: [] });
    writeClassifierConfig(dir, '{}');
    expect(loadClassifierConfig(dir)).toEqual({ models: [...DEFAULT_CLASSIFIERS], warnings: [] });
  });

  it('loads a preset or explicit models list, with models taking precedence over preset', () => {
    const dir = tempDir();
    writeClassifierConfig(dir, JSON.stringify({ preset: 'clef' }));
    expect(loadClassifierConfig(dir)).toEqual({ models: [...CLASSIFIER_PRESETS.clef], warnings: [] });

    writeClassifierConfig(dir, JSON.stringify({ preset: 'clef', models: ['clef-flash', 'typesafe/jev-latest'] }));
    expect(loadClassifierConfig(dir)).toEqual({
      models: [...CLASSIFIER_PRESETS['clef-flash'], 'typesafe/jev-latest'],
      warnings: [],
    });

    writeClassifierConfig(dir, JSON.stringify({ preset: 'clef', models: [] }));
    expect(loadClassifierConfig(dir)).toEqual({ models: [], warnings: [] });
  });

  it('reads PI_CODING_AGENT_DIR when no agentDir is passed', () => {
    const dir = tempDir();
    writeClassifierConfig(dir, JSON.stringify({ preset: 'clef-omni' }));
    vi.stubEnv('PI_CODING_AGENT_DIR', dir);
    expect(loadClassifierConfig()).toEqual({ models: [...CLASSIFIER_PRESETS['clef-omni']], warnings: [] });
  });

  it('warns and falls back to defaults on malformed JSON or invalid fields', () => {
    const dir = tempDir();
    for (const raw of [
      '{ nope',
      '["clef"]',
      JSON.stringify({ preset: 'nope' }),
      JSON.stringify({ models: ['nope'] }),
    ]) {
      writeClassifierConfig(dir, raw);
      const loaded = loadClassifierConfig(dir);
      expect(loaded.models).toEqual([...DEFAULT_CLASSIFIERS]);
      expect(loaded.warnings).toHaveLength(1);
    }
  });
});

describe('findClassifier', () => {
  it('picks the first spec that is available, in spec order', async () => {
    const registry = {
      getAvailableOfType: vi.fn(async () => [
        model('typesafe', 'jev-latest'),
        model('openrouter', 'typesafe/jev-1.14'),
      ]),
    };
    const found = await findClassifier(registry as never, ['openrouter/typesafe/jev-1.14', 'typesafe/jev-latest']);
    expect(found).toEqual(model('openrouter', 'typesafe/jev-1.14'));
  });

  it('degrades to undefined: no match, empty specs, lookup failure, or no classifier API', async () => {
    const available = { getAvailableOfType: async () => [model('typesafe', 'jev-latest')] };
    expect(await findClassifier(available as never, ['opencode/jev-1.13'])).toBeUndefined();
    expect(await findClassifier(available as never, [])).toBeUndefined();
    const failing = { getAvailableOfType: async () => Promise.reject(new Error('auth')) };
    expect(await findClassifier(failing as never, ['typesafe/jev-latest'])).toBeUndefined();
    expect(await findClassifier({}, ['typesafe/jev-latest'])).toBeUndefined();
  });
});

describe('classifyBool', () => {
  const jev = model('typesafe', 'jev-latest');

  it('returns the probability of a successful answer', async () => {
    const registry = {
      classify: async () => ({ stopReason: 'stop', answers: { q: { type: 'bool', probability: 0.8 } } }),
    };
    expect(await classifyBool(registry as never, jev, {}, question)).toBe(0.8);
  });

  it('returns undefined on an error result, a throw, or no classifier API', async () => {
    const errored = { classify: async () => ({ stopReason: 'error', answers: {} }) };
    const throwing = { classify: async () => Promise.reject(new Error('network')) };
    expect(await classifyBool(errored as never, jev, {}, question)).toBeUndefined();
    expect(await classifyBool(throwing as never, jev, {}, question)).toBeUndefined();
    expect(await classifyBool({}, jev, {}, question)).toBeUndefined();
  });
});
