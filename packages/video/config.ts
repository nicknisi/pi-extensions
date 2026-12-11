import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { getAgentDir } from '@earendil-works/pi-coding-agent';

/** Public example voice used when `video.json` does not set `voiceId`. */
export const DEFAULT_VOICE_ID = '21m00Tcm4TlvDq8ikWAM';
export const DEFAULT_MODEL_ID = 'eleven_multilingual_v2';
export const DEFAULT_STABILITY = 0.5;
export const DEFAULT_SIMILARITY = 0.75;
export const DEFAULT_BASE_URL = 'https://api.elevenlabs.io';
export const OUTPUT_FORMAT = 'mp3_44100_128';

const ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;

export type KeySource = 'config' | 'env' | 'missing';

export interface VideoConfig {
  apiKey?: string;
  keySource: KeySource;
  baseUrl: string;
  voiceId: string;
  modelId: string;
  stability: number;
  similarity: number;
  sfxModelId?: string;
  cacheDir: string;
  configPath: string;
  /** `absent` when `video.json` does not exist. `loaded` when it parsed. */
  configState: 'absent' | 'loaded';
}

export function videoConfigPath(agentDir = getAgentDir()): string {
  return join(agentDir, 'configs', 'video.json');
}

export function defaultCacheDir(home = homedir()): string {
  return join(home, '.cache', 'pi-video');
}

/** Replace known secrets so tool errors and logs cannot echo an API key. */
export function redactSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    const trimmed = secret.trim();
    if (trimmed.length < 8) continue;
    out = out.split(trimmed).join('[redacted]');
    const encoded = encodeURIComponent(trimmed);
    if (encoded !== trimmed) out = out.split(encoded).join('[redacted]');
  }
  return out;
}

export function assertHttpsOrigin(input: string): string {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new Error('video.json baseUrl is not a valid URL.');
  }
  if (url.protocol !== 'https:') throw new Error('video.json baseUrl must use https.');
  if (url.username || url.password) throw new Error('video.json baseUrl must not include credentials.');
  if (url.pathname !== '/' && url.pathname !== '') {
    throw new Error('video.json baseUrl must be an https origin with no path.');
  }
  url.hash = '';
  url.search = '';
  url.pathname = '';
  return url.toString().replace(/\/$/, '');
}

function assertId(value: string, field: string): string {
  if (!ID_PATTERN.test(value)) {
    throw new Error(`video.json ${field} must be 1-80 characters of letters, digits, underscores, or hyphens.`);
  }
  return value;
}

function readString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new Error(`video.json ${field} must be a string.`);
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readUnit(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`video.json ${field} must be a number from 0 to 1.`);
  }
  return value;
}

function expandCacheDir(value: string, home: string): string {
  if (value === '~') return defaultCacheDir(home);
  const expanded = value.startsWith('~/') ? join(home, value.slice(2)) : value;
  return expanded.startsWith('/') || /^[A-Za-z]:[\\/]/.test(expanded) ? expanded : join(home, expanded);
}

/**
 * Merge `video.json` over the built-in defaults. A non-empty `apiKey` in the file
 * overrides `ELEVENLABS_API_KEY`. The key is never included in thrown errors.
 */
export function resolveVideoConfig(
  file: unknown,
  env: NodeJS.ProcessEnv,
  home: string,
  configPath: string,
  configState: 'absent' | 'loaded',
): VideoConfig {
  if (file === undefined) file = {};
  if (!file || typeof file !== 'object' || Array.isArray(file)) {
    throw new Error(`video.json must be a JSON object (${configPath}).`);
  }
  const record = file as Record<string, unknown>;
  const fileKey = readString(record.apiKey, 'apiKey');
  const envRaw = env.ELEVENLABS_API_KEY;
  const envKey = typeof envRaw === 'string' && envRaw.trim() ? envRaw.trim() : undefined;
  const apiKey = fileKey ?? envKey;
  const keySource: KeySource = fileKey ? 'config' : envKey ? 'env' : 'missing';
  const sfxModelId = readString(record.sfxModelId, 'sfxModelId');
  const cacheDir = readString(record.cacheDir, 'cacheDir');
  return {
    ...(apiKey ? { apiKey } : {}),
    keySource,
    baseUrl: assertHttpsOrigin(readString(record.baseUrl, 'baseUrl') ?? DEFAULT_BASE_URL),
    voiceId: assertId(readString(record.voiceId, 'voiceId') ?? DEFAULT_VOICE_ID, 'voiceId'),
    modelId: assertId(readString(record.modelId, 'modelId') ?? DEFAULT_MODEL_ID, 'modelId'),
    stability: readUnit(record.stability, 'stability') ?? DEFAULT_STABILITY,
    similarity: readUnit(record.similarity, 'similarity') ?? DEFAULT_SIMILARITY,
    ...(sfxModelId ? { sfxModelId: assertId(sfxModelId, 'sfxModelId') } : {}),
    cacheDir: cacheDir ? expandCacheDir(cacheDir, home) : defaultCacheDir(home),
    configPath,
    configState,
  };
}

/**
 * The file's `apiKey`, when it is a long enough string, even if another field is invalid.
 * Doctor uses this so a rejected config cannot leave the key visible in probe output.
 */
export async function peekConfigApiKey(): Promise<string | undefined> {
  let text: string;
  try {
    text = await readFile(videoConfigPath(), 'utf8');
  } catch {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const value = (parsed as { apiKey?: unknown }).apiKey;
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    return trimmed.length >= 8 ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

export async function loadVideoConfig(env: NodeJS.ProcessEnv = process.env): Promise<VideoConfig> {
  const path = videoConfigPath();
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return resolveVideoConfig(undefined, env, homedir(), path, 'absent');
    }
    throw new Error(`Could not read video.json (${path}).`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`video.json is not valid JSON (${path}).`);
  }
  return resolveVideoConfig(parsed, env, homedir(), path, 'loaded');
}
