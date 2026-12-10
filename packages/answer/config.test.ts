import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLASSIFIER_PRESETS } from '@nicknisi/pi-shared';
import { DEFAULT_ANSWER_CONFIG, loadAnswerConfig, parseModelPreference } from './config.js';

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pi-answer-'));
  tempDirs.push(dir);
  return dir;
}

function writeConfig(agentDir: string, value: unknown, name = 'answer.json'): void {
  const dir = join(agentDir, 'configs');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), JSON.stringify(value));
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('parseModelPreference', () => {
  it('keeps slashes inside the model id', () => {
    expect(parseModelPreference('fireworks/accounts/fireworks/models/glm-5p2')).toEqual({
      provider: 'fireworks',
      modelId: 'accounts/fireworks/models/glm-5p2',
    });
  });

  it('rejects incomplete model specs', () => {
    expect(parseModelPreference('claude-fable-5')).toBeUndefined();
    expect(parseModelPreference('/claude-fable-5')).toBeUndefined();
    expect(parseModelPreference('anthropic/')).toBeUndefined();
  });
});

describe('loadAnswerConfig', () => {
  it('uses the current preference list when no config exists', () => {
    expect(loadAnswerConfig(tempDir())).toEqual({ config: DEFAULT_ANSWER_CONFIG, warnings: [] });
  });

  it('loads and deduplicates an ordered model preference list', () => {
    const agentDir = tempDir();
    writeConfig(agentDir, {
      extractionModels: ['fireworks/glm-latest', 'anthropic/claude-fable-5', 'fireworks/glm-latest'],
    });

    expect(loadAnswerConfig(agentDir)).toEqual({
      config: { ...DEFAULT_ANSWER_CONFIG, extractionModels: ['fireworks/glm-latest', 'anthropic/claude-fable-5'] },
      warnings: [],
    });
  });

  it('loads hint classifiers on their own, accepts presets, and an empty list turns the hint off', () => {
    const agentDir = tempDir();
    writeConfig(agentDir, { hintModels: [] });
    expect(loadAnswerConfig(agentDir)).toEqual({ config: { ...DEFAULT_ANSWER_CONFIG, hintModels: [] }, warnings: [] });

    writeConfig(agentDir, { hintModels: 'clef-flash' });
    expect(loadAnswerConfig(agentDir)).toEqual({
      config: { ...DEFAULT_ANSWER_CONFIG, hintModels: [...CLASSIFIER_PRESETS['clef-flash']] },
      warnings: [],
    });
  });

  it('inherits shared classifier.json when hintModels is omitted and lets answer.json override it', () => {
    const agentDir = tempDir();
    writeConfig(agentDir, { preset: 'clef' }, 'classifier.json');
    expect(loadAnswerConfig(agentDir)).toEqual({
      config: { ...DEFAULT_ANSWER_CONFIG, hintModels: [...CLASSIFIER_PRESETS.clef] },
      warnings: [],
    });

    writeConfig(agentDir, { extractionModels: ['anthropic/claude-haiku-4-5'] });
    expect(loadAnswerConfig(agentDir)).toEqual({
      config: {
        extractionModels: ['anthropic/claude-haiku-4-5'],
        hintModels: [...CLASSIFIER_PRESETS.clef],
      },
      warnings: [],
    });

    writeConfig(agentDir, { hintModels: [] });
    expect(loadAnswerConfig(agentDir)).toEqual({
      config: { ...DEFAULT_ANSWER_CONFIG, hintModels: [] },
      warnings: [],
    });
  });

  it('warns and keeps the default hint classifiers for an invalid list', () => {
    const agentDir = tempDir();
    writeConfig(agentDir, { hintModels: ['not-a-model'] });
    const result = loadAnswerConfig(agentDir);
    expect(result.config).toEqual(DEFAULT_ANSWER_CONFIG);
    expect(result.warnings[0]).toContain('hintModels');
  });

  it('warns and falls back for invalid JSON', () => {
    const agentDir = tempDir();
    const dir = join(agentDir, 'configs');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'answer.json'), '{ nope');

    const result = loadAnswerConfig(agentDir);
    expect(result.config).toEqual(DEFAULT_ANSWER_CONFIG);
    expect(result.warnings).toHaveLength(1);
  });

  it('warns and falls back for an empty preference list', () => {
    const agentDir = tempDir();
    writeConfig(agentDir, { extractionModels: [] });

    const result = loadAnswerConfig(agentDir);
    expect(result.config).toEqual(DEFAULT_ANSWER_CONFIG);
    expect(result.warnings[0]).toContain('non-empty array');
  });

  it('warns and falls back for an invalid model spec', () => {
    const agentDir = tempDir();
    writeConfig(agentDir, { extractionModels: ['claude-fable-5'] });

    const result = loadAnswerConfig(agentDir);
    expect(result.config).toEqual(DEFAULT_ANSWER_CONFIG);
    expect(result.warnings[0]).toContain('provider/model-id');
  });
});
