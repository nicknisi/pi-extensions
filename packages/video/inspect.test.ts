import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { ExecResult, ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  INLINE_PNG_LIMIT,
  contactFilter,
  escapeFilterPath,
  sampleFrameIndexes,
  executeContactSheet,
  executeWaveform,
  loudnessLine,
  parseEbur128,
  parseRmsLevels,
  planContact,
  safeDrawtext,
  waveformFilter,
} from './inspect.js';

const exec = promisify(execFile);
const ok: ExecResult = { stdout: '', stderr: '', code: 0, killed: false, truncated: false };
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

describe('waveform and contact sheet plans', () => {
  it('parses loudness and RMS, including silence', () => {
    const summary = parseEbur128('    I:         -14.0 LUFS\n    LRA:         5.0 LU\n    Peak:       -1.2 dBFS\n');
    expect(summary).toEqual({ integratedLufs: -14, rangeLu: 5, peakDbfs: -1.2 });
    expect(loudnessLine(summary)).toContain('I -14.0 LUFS');
    const levels = parseRmsLevels('lavfi.astats.Overall.RMS_level=-12.5\nlavfi.astats.Overall.RMS_level=-inf\n');
    expect(levels).toEqual([-12.5, -80]);
  });

  it('draws a waveform, grid, cue, and loudness line when a font is available', () => {
    const filter = waveformFilter({
      duration: 4,
      rms: [-20, -3],
      loudness: { integratedLufs: -14, rangeLu: 5, peakDbfs: -1.2 },
      cues: [{ time: 1.5, label: 'Hit!' }],
      fontFile: '/usr/share/fonts/DejaVuSans.ttf',
    });
    expect(filter).toContain('showwavespic=s=1600x300');
    expect(filter).toContain('0xFF6B4A');
    expect(filter).toContain('Hit');
    expect(filter).toContain('I -14.0 LUFS');
    expect(filter).toContain('Peak -1.2 dBFS');
    expect(filter).toContain('apad=whole_dur=4.000');
    expect(filter).toContain('[out]');
    expect(safeDrawtext('Hit!')).toBe('Hit');
    // Drive colon and backslashes are escaped for both the filtergraph and the option parser.
    expect(escapeFilterPath('C:\\Windows\\Fonts\\arial.ttf')).toBe(
      'C\\\\\\:\\\\\\\\Windows\\\\\\\\Fonts\\\\\\\\arial.ttf',
    );
    expect(escapeFilterPath('/usr/share/fonts/DejaVuSans.ttf')).toBe('/usr/share/fonts/DejaVuSans.ttf');
  });

  it('omits drawtext without a font and plans the contact sheet', () => {
    const filter = waveformFilter({
      duration: 4,
      rms: [],
      loudness: { integratedLufs: null, rangeLu: null, peakDbfs: null },
      cues: [],
    });
    expect(filter).not.toContain('drawtext');
    const plan = planContact(8, { path: 'clip.mp4', count: 8, columns: 4, size: 321 });
    expect(plan).toMatchObject({ frames: 8, columns: 4, rows: 2, cellWidth: 320 });
    expect(plan.interval).toBe(1);
    const indexes = sampleFrameIndexes(120, plan.frames);
    expect(indexes).toHaveLength(8);
    expect(new Set(indexes).size).toBe(8);
    const sheet = contactFilter(plan, '/tmp/font.ttf', indexes);
    expect(sheet).toContain('tile=4x2');
    expect(sheet).toContain('eq(n\\,0)');
    expect(sheet).not.toContain('prev_selected_t');
    expect(sheet).toContain('%{pts\\:hms}');
    expect(sampleFrameIndexes(120, 13)).toHaveLength(13);
    expect(planContact(10, { path: 'clip.mp4', fps: 1 }).frames).toBe(10);
    expect(planContact(30, { path: 'clip.mp4' }).frames).toBe(12);
  });
});

describe('ffmpeg tools', () => {
  let dir: string;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  function harness(hasAudio: boolean, hasVideo: boolean) {
    const execMock = vi.fn(async (command: string, args: string[]): Promise<ExecResult> => {
      const line = args.join(' ');
      if (command === 'ffprobe' && line.includes('nb_frames')) {
        return {
          ...ok,
          stdout: JSON.stringify({ streams: [{ nb_frames: '120', r_frame_rate: '30/1', duration: '4' }] }),
        };
      }
      if (command === 'ffprobe' && line.includes('codec_type')) {
        const video = line.includes('v:0');
        const present = video ? hasVideo : hasAudio;
        return { ...ok, stdout: present ? (video ? 'video\n' : 'audio\n') : '' };
      }
      if (command === 'ffprobe') return { ...ok, stdout: '4\n' };
      if (command === 'ffmpeg' && line.includes('ebur128')) {
        return { ...ok, stderr: '    I:         -16.0 LUFS\n    LRA:         3.0 LU\n    Peak:       -2.0 dBFS\n' };
      }
      if (command === 'ffmpeg' && line.includes('astats')) {
        return { ...ok, stdout: 'lavfi.astats.Overall.RMS_level=-18\n' };
      }
      if (command === 'ffmpeg') {
        const output = args[args.length - 1];
        if (!output) throw new Error('missing output');
        await writeFile(output, PNG);
        return ok;
      }
      return { ...ok, code: 1, stderr: `unexpected ${command}` };
    });
    return execMock;
  }

  it('returns a waveform PNG and inlines the image', async () => {
    dir = await mkdtemp(join(tmpdir(), 'pi-video-wave-'));
    const input = join(dir, 'tone.wav');
    await writeFile(input, 'not really audio');
    const execMock = harness(true, false);
    const result = await executeWaveform(
      { exec: execMock } as unknown as ExtensionAPI,
      {
        path: input,
        cues: [
          { time: 1, label: 'hit' },
          { time: 9, label: 'late' },
        ],
      },
      undefined,
      dir,
    );
    expect(result.details.path).toBe(join(dir, 'tone.waveform.png'));
    expect(result.details.integratedLufs).toBe(-16);
    expect(result.details.cueCount).toBe(1);
    expect(result.details.inlined).toBe(true);
    expect(result.content.some((part) => part.type === 'image' && part.mimeType === 'image/png')).toBe(true);
    expect(result.content[0]?.type === 'text' && result.content[0].text).toContain(
      '1 cue past the end of the file was skipped.',
    );
    const render = execMock.mock.calls.find((call) => call[1].includes('-filter_complex'));
    expect(render?.[1].join(' ')).toContain('showwavespic');
    expect(render?.[1]).toContain('-map');
    const analyze = execMock.mock.calls.find((call) => call[1].join(' ').includes('ebur128'));
    expect(analyze?.[1]).toContain('0:a:0');
  });

  it('does not inline a PNG over the size limit', async () => {
    dir = await mkdtemp(join(tmpdir(), 'pi-video-big-'));
    const input = join(dir, 'tone.wav');
    await writeFile(input, 'x');
    const execMock = vi.fn(async (command: string, args: string[]): Promise<ExecResult> => {
      const line = args.join(' ');
      if (command === 'ffprobe' && line.includes('codec_type')) return { ...ok, stdout: 'audio\n' };
      if (command === 'ffprobe') return { ...ok, stdout: '1\n' };
      if (command === 'ffmpeg' && (line.includes('ebur128') || line.includes('astats'))) return ok;
      const output = args[args.length - 1];
      const big = Buffer.alloc(INLINE_PNG_LIMIT + 1);
      big[0] = 0x89;
      big.write('PNG', 1);
      if (output) await writeFile(output, big);
      return ok;
    });
    const result = await executeWaveform(
      { exec: execMock } as unknown as ExtensionAPI,
      { path: input },
      undefined,
      dir,
    );
    expect(result.details.inlined).toBe(false);
    expect(result.content.some((part) => part.type === 'image')).toBe(false);
    expect(result.content[0]?.type === 'text' && result.content[0].text).toContain('not attached');
  });

  it('rejects a missing file and a file with no audio before rendering', async () => {
    dir = await mkdtemp(join(tmpdir(), 'pi-video-miss-'));
    const execMock = harness(false, false);
    await expect(
      executeWaveform({ exec: execMock } as unknown as ExtensionAPI, { path: join(dir, 'nope.wav') }, undefined, dir),
    ).rejects.toThrow(/not found/);
    expect(execMock).not.toHaveBeenCalled();
    const silent = join(dir, 'silent.mp4');
    await writeFile(silent, 'x');
    await expect(
      executeWaveform({ exec: execMock } as unknown as ExtensionAPI, { path: silent }, undefined, dir),
    ).rejects.toThrow(/audio stream/);
  });

  it('builds a contact sheet from a video stream', async () => {
    dir = await mkdtemp(join(tmpdir(), 'pi-video-sheet-'));
    const input = join(dir, 'clip.mp4');
    await writeFile(input, 'x');
    const execMock = harness(true, true);
    const result = await executeContactSheet(
      { exec: execMock } as unknown as ExtensionAPI,
      { path: input, count: 6, columns: 3 },
      undefined,
      dir,
    );
    expect(result.details).toMatchObject({ frames: 6, columns: 3, rows: 2, path: join(dir, 'clip.contact.png') });
    expect(result.content.some((part) => part.type === 'image')).toBe(true);
    const render = execMock.mock.calls.find((call) => call[1].includes('-vf'));
    expect(render?.[1].join(' ')).toContain('tile=3x2');
  });
});

it('real ffmpeg draws a waveform and a contact sheet', async (ctx) => {
  try {
    await exec('ffmpeg', ['-version']);
    await exec('ffprobe', ['-version']);
  } catch {
    ctx.skip();
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), 'pi-video-real-'));
  try {
    const tone = join(dir, 'tone.wav');
    const clip = join(dir, 'clip.mp4');
    await exec('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', tone]);
    try {
      await exec('ffmpeg', [
        '-y',
        '-f',
        'lavfi',
        '-i',
        'color=c=0x2244aa:s=320x180:d=1',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:duration=1',
        '-shortest',
        '-pix_fmt',
        'yuv420p',
        clip,
      ]);
    } catch {
      ctx.skip();
      return;
    }
    const run = async (
      command: string,
      args: string[],
      options?: { cwd?: string; timeout?: number; signal?: AbortSignal },
    ) => {
      try {
        const output = await exec(command, args, {
          cwd: options?.cwd,
          timeout: options?.timeout,
          signal: options?.signal,
        });
        return { ...ok, stdout: output.stdout, stderr: output.stderr };
      } catch (error) {
        const failure = error as Error & { code?: number; stdout?: string; stderr?: string; killed?: boolean };
        return {
          ...ok,
          stdout: failure.stdout ?? '',
          stderr: failure.stderr ?? failure.message,
          code: typeof failure.code === 'number' ? failure.code : 1,
          killed: failure.killed ?? false,
        };
      }
    };
    const pi = { exec: run } as unknown as ExtensionAPI;
    const wave = await executeWaveform(pi, { path: tone, cues: [{ time: 0.5, label: 'mid' }] }, undefined, dir);
    expect(wave.details.durationSeconds).toBeGreaterThan(0.5);
    const png = await readFile(wave.details.path);
    expect(png.subarray(0, 4).toString('hex')).toBe('89504e47');
    const sheet = await executeContactSheet(pi, { path: clip, count: 4, columns: 2 }, undefined, dir);
    expect(sheet.details.frames).toBe(4);
    expect((await readFile(sheet.details.path)).subarray(0, 4).toString('hex')).toBe('89504e47');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
