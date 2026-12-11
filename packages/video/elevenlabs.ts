import { mkdir } from 'node:fs/promises';
import { dirname, extname, resolve } from 'node:path';
import type { AgentToolResult } from '@earendil-works/pi-coding-agent';
import {
  assertOutputOutsideForeignCache,
  cacheAudioPath,
  captionsPathFor,
  contentHash,
  copyIfDifferent,
  dedupe,
  readCachedAudio,
  readCachedSpeech,
  timestampsPathFor,
  withOutputLock,
  writeAtomic,
  type CachedSpeech,
} from './cache.js';
import { cuesFromWords, renderVtt, wordsFromAlignment, type CharacterAlignment, type WordStamp } from './captions.js';
import { OUTPUT_FORMAT, loadVideoConfig, redactSecrets, type VideoConfig } from './config.js';

const SPEECH_TIMEOUT_MS = 90_000;
const SFX_TIMEOUT_MS = 60_000;
const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;

export interface SpeechInput {
  text: string;
  voice?: string | undefined;
  model?: string | undefined;
  stability?: number | undefined;
  similarity?: number | undefined;
  output?: string | undefined;
}

export interface SfxInput {
  prompt: string;
  duration?: number | undefined;
  promptInfluence?: number | undefined;
  model?: string | undefined;
  output?: string | undefined;
}

export interface SpeechDetails {
  audioPath: string;
  timestampsPath: string;
  captionsPath: string;
  cached: boolean;
  wordCount: number;
  durationSeconds: number | null;
  alignment: 'word' | 'missing';
}

export interface SfxDetails {
  audioPath: string;
  cached: boolean;
}

interface GeneratedSpeech {
  speech: CachedSpeech;
  hit: boolean;
}

function secretsOf(config: VideoConfig): string[] {
  const secrets: string[] = [];
  for (const value of [config.apiKey, process.env.ELEVENLABS_API_KEY]) {
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (trimmed.length >= 8 && !secrets.includes(trimmed)) secrets.push(trimmed);
  }
  return secrets;
}

function requireKey(config: VideoConfig): string {
  if (!config.apiKey) {
    throw new Error(
      'ELEVENLABS_API_KEY is not set. Export it, or set apiKey in ~/.pi/agent/configs/video.json. /video-doctor reports status without printing the key.',
    );
  }
  return config.apiKey;
}

function assertId(value: string, label: string): void {
  if (!ID_PATTERN.test(value)) {
    throw new Error(`${label} must be 1-80 characters of letters, digits, underscores, or hyphens.`);
  }
}

function assertUnit(value: number, label: string): void {
  if (!Number.isFinite(value) || value < 0 || value > 1) throw new Error(`${label} must be a number from 0 to 1.`);
}

/** Resolve an optional mp3 path. A missing extension becomes `.mp3`. */
export function resolveAudioOutput(output: string | undefined, cwd: string): string | undefined {
  if (!output) return undefined;
  const absolute = resolve(cwd, output);
  const ext = extname(absolute).toLowerCase();
  if (ext === '') return `${absolute}.mp3`;
  if (ext !== '.mp3') throw new Error('output must be an .mp3 path. Speech and sound effects are written as mp3.');
  return absolute;
}

function speechRequest(config: VideoConfig, params: SpeechInput) {
  const text = params.text.trim();
  if (!text) throw new Error('text must not be empty.');
  if (text.length > 5000) throw new Error('text must be at most 5000 characters.');
  const voiceId = params.voice ?? config.voiceId;
  const modelId = params.model ?? config.modelId;
  const stability = params.stability ?? config.stability;
  const similarity = params.similarity ?? config.similarity;
  assertId(voiceId, 'voice');
  assertId(modelId, 'model');
  assertUnit(stability, 'stability');
  assertUnit(similarity, 'similarity');
  return { text, voiceId, modelId, stability, similarity };
}

function sfxRequest(config: VideoConfig, params: SfxInput) {
  const prompt = params.prompt.trim();
  if (!prompt) throw new Error('prompt must not be empty.');
  if (prompt.length > 1000) throw new Error('prompt must be at most 1000 characters.');
  if (
    params.duration !== undefined &&
    (!Number.isFinite(params.duration) || params.duration < 0.5 || params.duration > 30)
  ) {
    throw new Error('duration must be between 0.5 and 30 seconds.');
  }
  if (params.promptInfluence !== undefined) assertUnit(params.promptInfluence, 'promptInfluence');
  const modelId = params.model ?? config.sfxModelId;
  if (modelId) assertId(modelId, 'model');
  return {
    prompt,
    duration: params.duration ?? null,
    promptInfluence: params.promptInfluence ?? null,
    modelId: modelId ?? null,
  };
}

function linkedSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function readErrorBody(response: Response, secrets: string[]): Promise<string> {
  try {
    const redacted = redactSecrets(await response.text(), secrets)
      .replace(/\s+/g, ' ')
      .trim();
    return redacted.length > 400 ? `${redacted.slice(0, 400)}…` : redacted;
  } catch {
    return '';
  }
}

async function failResponse(response: Response, secrets: string[]): Promise<never> {
  const status = response.status;
  if (status === 401 || status === 403) {
    throw new Error(
      `ElevenLabs rejected the API key (HTTP ${status}). Check ELEVENLABS_API_KEY or apiKey in video.json.`,
    );
  }
  if (status === 429) throw new Error('ElevenLabs rate limited the request (HTTP 429). Retry later.');
  const detail = await readErrorBody(response, secrets);
  throw new Error(`ElevenLabs request failed (HTTP ${status}).${detail ? ` ${detail}` : ''}`);
}

async function postJson(
  url: string,
  apiKey: string,
  body: unknown,
  accept: string,
  signal: AbortSignal | undefined,
  timeoutMs: number,
  secrets: string[],
): Promise<Response> {
  const linked = linkedSignal(signal, timeoutMs);
  let response: Response;
  try {
    // Redirects are refused so the API key header cannot be forwarded to another host.
    response = await fetch(url, {
      method: 'POST',
      headers: { 'xi-api-key': apiKey, 'content-type': 'application/json', accept },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: linked,
    });
  } catch (error) {
    if (signal?.aborted) throw new Error('ElevenLabs request was cancelled.');
    if (linked.aborted) throw new Error('ElevenLabs request timed out.');
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`ElevenLabs request failed: ${redactSecrets(message, secrets)}`);
  }
  if (!response.ok) await failResponse(response, secrets);
  return response;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function asStrings(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === 'string')) return undefined;
  return value;
}

function asNumbers(value: unknown): number[] | undefined {
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === 'number' && Number.isFinite(entry))) {
    return undefined;
  }
  return value;
}

function readAlignment(value: unknown): CharacterAlignment | undefined {
  if (value == null) return undefined;
  const record = asRecord(value);
  const characters = asStrings(record?.characters);
  const starts = asNumbers(record?.character_start_times_seconds);
  const ends = asNumbers(record?.character_end_times_seconds);
  if (!characters || !starts || !ends) throw new Error('ElevenLabs alignment was not in the expected shape.');
  return { characters, character_start_times_seconds: starts, character_end_times_seconds: ends };
}

async function decodeAudio(bytes: Uint8Array): Promise<Buffer> {
  if (bytes.byteLength < 128) throw new Error('ElevenLabs returned empty audio.');
  if (bytes.byteLength > MAX_AUDIO_BYTES) throw new Error('ElevenLabs returned audio larger than 25 MB.');
  return Buffer.from(bytes);
}

async function speechFromResponse(response: Response): Promise<{ audio: Buffer; words: WordStamp[] }> {
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new Error('ElevenLabs speech response was not JSON.');
  }
  const record = asRecord(payload);
  const audioBase64 = record && typeof record.audio_base64 === 'string' ? record.audio_base64 : undefined;
  if (!audioBase64 || !record) throw new Error('ElevenLabs response did not include audio.');
  const audio = await decodeAudio(Buffer.from(audioBase64, 'base64'));
  const alignment = readAlignment(record.alignment) ?? readAlignment(record.normalized_alignment);
  return { audio, words: wordsFromAlignment(alignment) };
}

async function sfxFromResponse(response: Response): Promise<Buffer> {
  const type = response.headers.get('content-type') ?? '';
  if (type.includes('json')) {
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new Error('ElevenLabs sound response was not JSON.');
    }
    const record = asRecord(payload);
    const audioBase64 = record && typeof record.audio_base64 === 'string' ? record.audio_base64 : undefined;
    if (!audioBase64) throw new Error('ElevenLabs sound response did not include audio.');
    return decodeAudio(Buffer.from(audioBase64, 'base64'));
  }
  return decodeAudio(new Uint8Array(await response.arrayBuffer()));
}

function durationOf(words: readonly WordStamp[]): number | null {
  const last = words[words.length - 1];
  return last ? last.end : null;
}

async function storeSpeech(audioPath: string, audio: Buffer, words: WordStamp[]): Promise<CachedSpeech> {
  const timestampsPath = timestampsPathFor(audioPath);
  const captionsPath = captionsPathFor(audioPath);
  await writeAtomic(audioPath, audio);
  await writeAtomic(timestampsPath, `${JSON.stringify({ words }, null, 2)}\n`);
  await writeAtomic(captionsPath, renderVtt(cuesFromWords(words)));
  return { audioPath, timestampsPath, captionsPath, words };
}

async function publishSpeech(
  cached: CachedSpeech,
  output: string | undefined,
  cacheDir: string,
): Promise<CachedSpeech> {
  if (!output) return cached;
  assertOutputOutsideForeignCache(output, cached.audioPath, cacheDir);
  const timestampsPath = timestampsPathFor(output);
  const captionsPath = captionsPathFor(output);
  return withOutputLock(output, async () => {
    await mkdir(dirname(output), { recursive: true });
    await copyIfDifferent(cached.audioPath, output);
    await copyIfDifferent(cached.timestampsPath, timestampsPath);
    await copyIfDifferent(cached.captionsPath, captionsPath);
    return { audioPath: output, timestampsPath, captionsPath, words: cached.words };
  });
}

function speechResult(published: CachedSpeech, cached: boolean): AgentToolResult<SpeechDetails> {
  const duration = durationOf(published.words);
  const alignment = published.words.length > 0 ? 'word' : 'missing';
  const lines = [
    cached ? 'Speech cache hit.' : 'Speech written.',
    `audio: ${published.audioPath}`,
    `timestamps: ${published.timestampsPath}`,
    `captions: ${published.captionsPath}`,
    `words: ${published.words.length}`,
    `duration: ${duration === null ? 'unknown' : `${duration.toFixed(3)}s`}`,
  ];
  if (alignment === 'missing') {
    lines.push('ElevenLabs did not return character alignment, so the caption file has no cues.');
  }
  return {
    content: [{ type: 'text', text: lines.join('\n') }],
    details: {
      audioPath: published.audioPath,
      timestampsPath: published.timestampsPath,
      captionsPath: published.captionsPath,
      cached,
      wordCount: published.words.length,
      durationSeconds: duration,
      alignment,
    },
  };
}

export async function executeSpeech(
  params: SpeechInput,
  signal: AbortSignal | undefined,
  cwd: string,
): Promise<AgentToolResult<SpeechDetails>> {
  signal?.throwIfAborted();
  const config = await loadVideoConfig();
  const request = speechRequest(config, params);
  const output = resolveAudioOutput(params.output, cwd);
  const secrets = secretsOf(config);
  const hash = contentHash({
    kind: 'tts',
    text: request.text,
    voiceId: request.voiceId,
    modelId: request.modelId,
    stability: request.stability,
    similarity: request.similarity,
    outputFormat: OUTPUT_FORMAT,
    baseUrl: config.baseUrl,
  });
  const audioPath = cacheAudioPath(config.cacheDir, 'tts', hash);
  const generated = await dedupe(audioPath, async (): Promise<GeneratedSpeech> => {
    const existing = await readCachedSpeech(audioPath);
    if (existing) return { speech: existing, hit: true };
    const apiKey = requireKey(config);
    const url = new URL(
      `/v1/text-to-speech/${encodeURIComponent(request.voiceId)}/with-timestamps`,
      `${config.baseUrl}/`,
    );
    url.searchParams.set('output_format', OUTPUT_FORMAT);
    const response = await postJson(
      url.toString(),
      apiKey,
      {
        text: request.text,
        model_id: request.modelId,
        voice_settings: { stability: request.stability, similarity_boost: request.similarity },
      },
      'application/json',
      signal,
      SPEECH_TIMEOUT_MS,
      secrets,
    );
    const decoded = await speechFromResponse(response);
    return { speech: await storeSpeech(audioPath, decoded.audio, decoded.words), hit: false };
  });
  signal?.throwIfAborted();
  return speechResult(await publishSpeech(generated.speech, output, config.cacheDir), generated.hit);
}

export async function executeSfx(
  params: SfxInput,
  signal: AbortSignal | undefined,
  cwd: string,
): Promise<AgentToolResult<SfxDetails>> {
  signal?.throwIfAborted();
  const config = await loadVideoConfig();
  const request = sfxRequest(config, params);
  const output = resolveAudioOutput(params.output, cwd);
  const secrets = secretsOf(config);
  const hash = contentHash({
    kind: 'sfx',
    prompt: request.prompt,
    duration: request.duration,
    promptInfluence: request.promptInfluence,
    modelId: request.modelId,
    outputFormat: OUTPUT_FORMAT,
    baseUrl: config.baseUrl,
  });
  const audioPath = cacheAudioPath(config.cacheDir, 'sfx', hash);
  const generated = await dedupe(audioPath, async () => {
    if (await readCachedAudio(audioPath)) return { audioPath, hit: true };
    const apiKey = requireKey(config);
    const url = new URL('/v1/sound-generation', `${config.baseUrl}/`);
    url.searchParams.set('output_format', OUTPUT_FORMAT);
    const body: Record<string, unknown> = { text: request.prompt };
    if (request.duration !== null) body.duration_seconds = request.duration;
    if (request.promptInfluence !== null) body.prompt_influence = request.promptInfluence;
    if (request.modelId !== null) body.model_id = request.modelId;
    const response = await postJson(
      url.toString(),
      apiKey,
      body,
      'audio/mpeg, application/json',
      signal,
      SFX_TIMEOUT_MS,
      secrets,
    );
    await writeAtomic(audioPath, await sfxFromResponse(response));
    return { audioPath, hit: false };
  });
  signal?.throwIfAborted();
  const audioOut = output ?? generated.audioPath;
  if (output) {
    assertOutputOutsideForeignCache(output, generated.audioPath, config.cacheDir);
    await withOutputLock(output, async () => {
      await mkdir(dirname(output), { recursive: true });
      await copyIfDifferent(generated.audioPath, output);
    });
  }
  return {
    content: [
      {
        type: 'text',
        text: `${generated.hit ? 'Sound effect cache hit.' : 'Sound effect written.'}\naudio: ${audioOut}`,
      },
    ],
    details: { audioPath: audioOut, cached: generated.hit },
  };
}
