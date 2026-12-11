import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, dirname, join, parse, relative, resolve } from 'node:path';
import { isWordFile, type WordStamp } from './captions.js';

const inflight = new Map<string, Promise<unknown>>();
const outputTails = new Map<string, Promise<void>>();

/** Run publications to the same output path one at a time. Different paths stay concurrent. */
export function withOutputLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = outputTails.get(key) ?? Promise.resolve();
  const run = previous.then(fn, fn);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  outputTails.set(key, tail);
  void tail.finally(() => {
    if (outputTails.get(key) === tail) outputTails.delete(key);
  });
  return run;
}

/** A publication may replace its own cache file, and must not replace a different one. */
export function assertOutputOutsideForeignCache(output: string, ownCacheAudio: string, cacheDir: string): void {
  if (resolve(output) === resolve(ownCacheAudio)) return;
  const rel = relative(resolve(cacheDir), resolve(output));
  const inside = rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
  if (inside) {
    throw new Error('output must not overwrite another file in the pi-video cache. Pick a path outside the cache.');
  }
}

/** Share one in-flight generation for the same cache file. A failure clears the slot. */
export function dedupe<T>(key: string, factory: () => Promise<T>): Promise<T> {
  const existing = inflight.get(key);
  if (existing) return existing as Promise<T>;
  const pending = factory().finally(() => {
    if (inflight.get(key) === pending) inflight.delete(key);
  });
  inflight.set(key, pending);
  return pending;
}

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((entry) => stableStringify(entry)).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableStringify(entry)}`).join(',')}}`;
}

export function contentHash(payload: unknown): string {
  return createHash('sha256').update(stableStringify(payload)).digest('hex');
}

export function cacheAudioPath(cacheDir: string, kind: 'tts' | 'sfx', hash: string): string {
  return join(cacheDir, kind, `${hash}.mp3`);
}

export function timestampsPathFor(audioPath: string): string {
  const parsed = parse(audioPath);
  return join(parsed.dir, `${parsed.name}.timestamps.json`);
}

export function captionsPathFor(audioPath: string): string {
  const parsed = parse(audioPath);
  return join(parsed.dir, `${parsed.name}.vtt`);
}

export async function writeAtomic(path: string, data: Buffer | string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(tmp, data);
    await rename(tmp, path);
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
}

export async function copyIfDifferent(from: string, to: string): Promise<void> {
  if (resolve(from) === resolve(to)) return;
  await mkdir(dirname(to), { recursive: true });
  await copyFile(from, to);
}

export interface CachedSpeech {
  audioPath: string;
  timestampsPath: string;
  captionsPath: string;
  words: WordStamp[];
}

export async function readCachedSpeech(audioPath: string): Promise<CachedSpeech | undefined> {
  const timestampsPath = timestampsPathFor(audioPath);
  const captionsPath = captionsPathFor(audioPath);
  try {
    const [audioStat, rawWords, captions] = await Promise.all([
      stat(audioPath),
      readFile(timestampsPath, 'utf8'),
      readFile(captionsPath, 'utf8'),
    ]);
    if (audioStat.size < 128 || !captions.startsWith('WEBVTT')) return undefined;
    const parsed: unknown = JSON.parse(rawWords);
    if (!isWordFile(parsed)) return undefined;
    return { audioPath, timestampsPath, captionsPath, words: parsed.words };
  } catch {
    return undefined;
  }
}

export async function readCachedAudio(audioPath: string): Promise<boolean> {
  try {
    const info = await stat(audioPath);
    return info.isFile() && info.size >= 128;
  } catch {
    return false;
  }
}
