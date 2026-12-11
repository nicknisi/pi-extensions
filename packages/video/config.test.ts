import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadVideoConfig, redactSecrets, resolveVideoConfig } from './config.js';

const home = '/home/tester';
const path = join(home, '.pi/agent/configs/video.json');
const SECRET = 'config-secret-key-value';

describe('resolveVideoConfig', () => {
  it('uses built-in defaults when the file is absent', () => {
    const config = resolveVideoConfig(undefined, {}, home, path, 'absent');
    expect(config).toMatchObject({
      keySource: 'missing',
      baseUrl: 'https://api.elevenlabs.io',
      voiceId: '21m00Tcm4TlvDq8ikWAM',
      modelId: 'eleven_multilingual_v2',
      stability: 0.5,
      similarity: 0.75,
      cacheDir: join(home, '.cache', 'pi-video'),
      configState: 'absent',
    });
    expect(config.apiKey).toBeUndefined();
  });

  it('lets a file apiKey override the environment without echoing either value', () => {
    const config = resolveVideoConfig(
      { apiKey: SECRET, cacheDir: '~/renders' },
      { ELEVENLABS_API_KEY: 'env-secret-key-value' },
      home,
      path,
      'loaded',
    );
    expect(config.apiKey).toBe(SECRET);
    expect(config.keySource).toBe('config');
    expect(config.cacheDir).toBe(join(home, 'renders'));
    expect(JSON.stringify(config).includes('env-secret-key-value')).toBe(false);
  });

  it('falls back to the environment key', () => {
    const config = resolveVideoConfig({}, { ELEVENLABS_API_KEY: '  env-secret-key-value  ' }, home, path, 'loaded');
    expect(config.apiKey).toBe('env-secret-key-value');
    expect(config.keySource).toBe('env');
  });

  it('rejects a bad base URL, a path, and a unit without printing the bad value', () => {
    expect(() => resolveVideoConfig({ baseUrl: 'http://example.com' }, {}, home, path, 'loaded')).toThrow(/https/);
    expect(() => resolveVideoConfig({ baseUrl: 'https://example.com/v1' }, {}, home, path, 'loaded')).toThrow(
      /no path/,
    );
    expect(() => resolveVideoConfig({ stability: SECRET }, {}, home, path, 'loaded')).toThrow(/stability/);
    try {
      resolveVideoConfig({ stability: SECRET }, {}, home, path, 'loaded');
    } catch (error) {
      expect(error instanceof Error ? error.message : '').not.toContain(SECRET);
    }
  });
});

describe('redactSecrets', () => {
  it('replaces the key and its URL encoding', () => {
    expect(redactSecrets(`failed ${SECRET} and ${encodeURIComponent(SECRET)}`, [SECRET])).toBe(
      'failed [redacted] and [redacted]',
    );
    expect(redactSecrets('short', ['tiny'])).toBe('short');
  });
});

describe('loadVideoConfig', () => {
  const saved = process.env.PI_CODING_AGENT_DIR;
  const savedKey = process.env.ELEVENLABS_API_KEY;
  let dir = '';

  afterEach(async () => {
    if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = saved;
    if (savedKey === undefined) delete process.env.ELEVENLABS_API_KEY;
    else process.env.ELEVENLABS_API_KEY = savedKey;
    if (dir) await import('node:fs/promises').then((fs) => fs.rm(dir, { recursive: true, force: true }));
  });

  it('reports invalid JSON without including the file body', async () => {
    dir = await import('node:fs/promises').then((fs) => fs.mkdtemp(join(tmpdir(), 'pi-video-cfg-')));
    process.env.PI_CODING_AGENT_DIR = dir;
    delete process.env.ELEVENLABS_API_KEY;
    await mkdir(join(dir, 'configs'), { recursive: true });
    await writeFile(join(dir, 'configs', 'video.json'), `{"apiKey":"${SECRET}"`);
    await expect(loadVideoConfig()).rejects.toThrow(/not valid JSON/);
    try {
      await loadVideoConfig();
    } catch (error) {
      expect(error instanceof Error ? error.message : '').not.toContain(SECRET);
    }
  });
});
