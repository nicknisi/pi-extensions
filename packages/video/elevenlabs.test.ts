import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { timestampsPathFor } from './cache.js';
import { executeSfx, executeSpeech } from './elevenlabs.js';

const SECRET = 'speech-secret-key-value';
const OTHER = 'config-override-key-value';

let dir: string;
let savedAgent: string | undefined;
let savedKey: string | undefined;

beforeEach(async () => {
  savedAgent = process.env.PI_CODING_AGENT_DIR;
  savedKey = process.env.ELEVENLABS_API_KEY;
  dir = await mkdtemp(join(tmpdir(), 'pi-video-tts-'));
  process.env.PI_CODING_AGENT_DIR = dir;
  process.env.ELEVENLABS_API_KEY = SECRET;
  await mkdir(join(dir, 'configs'), { recursive: true });
  await writeFile(join(dir, 'configs', 'video.json'), JSON.stringify({ cacheDir: join(dir, 'cache') }));
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(dir, { recursive: true, force: true });
  if (savedAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = savedAgent;
  if (savedKey === undefined) delete process.env.ELEVENLABS_API_KEY;
  else process.env.ELEVENLABS_API_KEY = savedKey;
});

function speechBody() {
  return {
    audio_base64: Buffer.alloc(180, 7).toString('base64'),
    alignment: {
      characters: ['H', 'i', ' ', 'y', 'o'],
      character_start_times_seconds: [0, 0.1, 0.2, 0.3, 0.4],
      character_end_times_seconds: [0.1, 0.2, 0.25, 0.4, 0.5],
    },
  };
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('elevenlabs_tts', () => {
  it('writes audio, word timestamps, and VTT, then serves a cache hit', async () => {
    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      expect(url).toContain('/v1/text-to-speech/');
      expect(url).toContain('/with-timestamps');
      expect(url).toContain('output_format=mp3_44100_128');
      expect(url).not.toContain(SECRET);
      const headers = new Headers(init?.headers);
      expect(headers.get('xi-api-key')).toBe(SECRET);
      const body = JSON.parse(String(init?.body)) as {
        text: string;
        model_id: string;
        voice_settings: { stability: number; similarity_boost: number };
      };
      expect(body.text).toBe('Hi yo');
      expect(body.model_id).toBe('eleven_multilingual_v2');
      expect(body.voice_settings).toEqual({ stability: 0.5, similarity_boost: 0.75 });
      return jsonResponse(speechBody());
    });
    vi.stubGlobal('fetch', fetchMock);

    const cwd = join(dir, 'work');
    await mkdir(cwd, { recursive: true });
    const output = join(cwd, 'line.mp3');
    const first = await executeSpeech({ text: 'Hi yo', output }, undefined, cwd);
    expect(first.details.cached).toBe(false);
    expect(first.details.wordCount).toBe(2);
    expect(first.details.audioPath).toBe(output);
    expect(JSON.stringify(first)).not.toContain(SECRET);
    const words = JSON.parse(await readFile(join(cwd, 'line.timestamps.json'), 'utf8')) as {
      words: { word: string }[];
    };
    expect(words.words.map((word) => word.word)).toEqual(['Hi', 'yo']);
    expect(await readFile(join(cwd, 'line.vtt'), 'utf8')).toContain('WEBVTT');

    const second = await executeSpeech({ text: 'Hi yo', output: join(cwd, 'again.mp3') }, undefined, cwd);
    expect(second.details.cached).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await readFile(join(cwd, 'again.timestamps.json'), 'utf8')).toContain('Hi');
  });

  it('shares one request across concurrent calls', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetchMock = vi.fn(async () => {
      await gate;
      return jsonResponse(speechBody());
    });
    vi.stubGlobal('fetch', fetchMock);
    const pending = Promise.all([
      executeSpeech({ text: 'Hi yo' }, undefined, dir),
      executeSpeech({ text: 'Hi yo' }, undefined, dir),
    ]);
    release();
    const [left, right] = await pending;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(left.details.cached).toBe(false);
    expect(right.details.cached).toBe(false);
    expect(left.details.audioPath).toBe(right.details.audioPath);
  });

  it('uses a config key override and redacts it from HTTP errors', async () => {
    await writeFile(
      join(dir, 'configs', 'video.json'),
      JSON.stringify({ cacheDir: join(dir, 'cache'), apiKey: OTHER }),
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: string | URL, init?: RequestInit) => {
        expect(new Headers(init?.headers).get('xi-api-key')).toBe(OTHER);
        return new Response(`nope ${OTHER} ${SECRET}`, { status: 500, headers: { 'content-type': 'text/plain' } });
      }),
    );
    await expect(executeSpeech({ text: 'Hi yo' }, undefined, dir)).rejects.toThrow(/HTTP 500/);
    try {
      await executeSpeech({ text: 'Hi yo' }, undefined, dir);
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      expect(message).not.toContain(OTHER);
      expect(message).not.toContain(SECRET);
      expect(message).toContain('[redacted]');
    }
  });

  it('does not include the response body when the key is rejected', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(`{"key":"${SECRET}"}`, { status: 401 })),
    );
    await expect(executeSpeech({ text: 'Hi yo' }, undefined, dir)).rejects.toThrow(/rejected the API key/);
    try {
      await executeSpeech({ text: 'Hi yo' }, undefined, dir);
    } catch (error) {
      expect(error instanceof Error ? error.message : '').not.toContain(SECRET);
    }
  });

  it('refuses to call the network without a key', async () => {
    delete process.env.ELEVENLABS_API_KEY;
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(executeSpeech({ text: 'Hi yo' }, undefined, dir)).rejects.toThrow(/ELEVENLABS_API_KEY/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses to publish into another cache entry', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse(speechBody())),
    );
    const first = await executeSpeech({ text: 'Hi yo' }, undefined, dir);
    const cachePath = first.details.audioPath;
    await expect(executeSpeech({ text: 'A different line', output: cachePath }, undefined, dir)).rejects.toThrow(
      /cache/,
    );
    const words = JSON.parse(await readFile(timestampsPathFor(cachePath), 'utf8')) as { words: { word: string }[] };
    expect(words.words.map((word) => word.word)).toEqual(['Hi', 'yo']);
  });

  it('keeps one output path consistent when two requests publish there', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: string | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { text: string };
        const characters = [...body.text];
        return jsonResponse({
          audio_base64: Buffer.alloc(180, body.text.charCodeAt(0) || 1).toString('base64'),
          alignment: {
            characters,
            character_start_times_seconds: characters.map((_, index) => index * 0.1),
            character_end_times_seconds: characters.map((_, index) => index * 0.1 + 0.1),
          },
        });
      }),
    );
    const output = join(dir, 'shared.mp3');
    await Promise.all([
      executeSpeech({ text: 'Hello', output }, undefined, dir),
      executeSpeech({ text: 'Goodbye', output }, undefined, dir),
    ]);
    const parsed = JSON.parse(await readFile(join(dir, 'shared.timestamps.json'), 'utf8')) as {
      words: { word: string }[];
    };
    const vtt = await readFile(join(dir, 'shared.vtt'), 'utf8');
    const spoken = parsed.words.map((word) => word.word).join('');
    expect(['Hello', 'Goodbye']).toContain(spoken);
    expect(vtt).toContain(spoken);
  });

  it('stops before fetch when the caller already aborted', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const controller = new AbortController();
    controller.abort();
    await expect(executeSpeech({ text: 'Hi yo' }, controller.signal, dir)).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('elevenlabs_sfx', () => {
  it('writes binary audio and caches it', async () => {
    const bytes = new Uint8Array(180).fill(4);
    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      expect(String(input)).toContain('/v1/sound-generation');
      const body = JSON.parse(String(init?.body)) as {
        text: string;
        duration_seconds?: number;
        prompt_influence?: number;
      };
      expect(body).toEqual({ text: 'soft click', duration_seconds: 1.5, prompt_influence: 0.4 });
      return new Response(bytes, { status: 200, headers: { 'content-type': 'audio/mpeg' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    const first = await executeSfx({ prompt: 'soft click', duration: 1.5, promptInfluence: 0.4 }, undefined, dir);
    expect(first.details.cached).toBe(false);
    expect(await readFile(first.details.audioPath)).toEqual(Buffer.from(bytes));
    const second = await executeSfx({ prompt: 'soft click', duration: 1.5, promptInfluence: 0.4 }, undefined, dir);
    expect(second.details.cached).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('accepts a JSON audio payload', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ audio_base64: Buffer.alloc(160, 3).toString('base64') }, 200)),
    );
    const result = await executeSfx({ prompt: 'room tone' }, undefined, dir);
    expect(result.details.cached).toBe(false);
    expect((await readFile(result.details.audioPath)).length).toBeGreaterThan(128);
  });
});
