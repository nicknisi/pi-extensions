import { existsSync } from 'node:fs';
import { mkdir, readFile, stat } from 'node:fs/promises';
import { dirname, parse, resolve } from 'node:path';
import type { AgentToolResult } from '@earendil-works/pi-coding-agent';
import { runChecked, type Runner } from './command.js';

/** PNGs at or under this size are returned as image content the model can see. */
export const INLINE_PNG_LIMIT = 1_200_000;
const PROBE_TIMEOUT_MS = 30_000;
const FFMPEG_TIMEOUT_MS = 180_000;

export const WAVE_WIDTH = 1600;
export const LABEL_HEIGHT = 36;
export const WAVE_HEIGHT = 300;
export const BAR_HEIGHT = 120;
export const BOTTOM_HEIGHT = 28;
export const FRAME_HEIGHT = LABEL_HEIGHT + WAVE_HEIGHT + BAR_HEIGHT + BOTTOM_HEIGHT;
const MAX_BARS = 96;
const MAX_CUES = 32;

const FONT_CANDIDATES = [
  '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
  '/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf',
  '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
  '/usr/share/fonts/TTF/DejaVuSans.ttf',
  '/usr/share/fonts/dejavu/DejaVuSans.ttf',
  '/System/Library/Fonts/Supplemental/Arial.ttf',
  '/Library/Fonts/Arial.ttf',
  'C:\\Windows\\Fonts\\arial.ttf',
];

export interface CueMarker {
  time: number;
  label?: string | undefined;
}

export interface WaveformInput {
  path: string;
  cues?: CueMarker[] | undefined;
  output?: string | undefined;
}

export interface ContactInput {
  path: string;
  fps?: number | undefined;
  count?: number | undefined;
  columns?: number | undefined;
  size?: number | undefined;
  output?: string | undefined;
}

export interface LoudnessSummary {
  integratedLufs: number | null;
  rangeLu: number | null;
  peakDbfs: number | null;
}

export interface WaveformDetails {
  path: string;
  durationSeconds: number;
  integratedLufs: number | null;
  rangeLu: number | null;
  peakDbfs: number | null;
  cueCount: number;
  inlined: boolean;
  labels: boolean;
}

export interface ContactDetails {
  path: string;
  durationSeconds: number;
  frames: number;
  columns: number;
  rows: number;
  cellWidth: number;
  intervalSeconds: number;
  inlined: boolean;
  labels: boolean;
}

export function findDrawtextFont(exists: (path: string) => boolean = existsSync): string | undefined {
  return FONT_CANDIDATES.find((path) => exists(path));
}

/** Keep drawtext labels free of filter-graph metacharacters. */
export function safeDrawtext(text: string, max = 32): string {
  return text
    .replace(/[^A-Za-z0-9 ._+-]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function escapeFilterToken(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'")
    .replace(/,/g, '\\,')
    .replace(/;/g, '\\;')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]');
}

/**
 * Escape a font path for drawtext inside a filtergraph.
 * FFmpeg parses the graph, then the filter options, so `:` and `\` are escaped twice.
 * Unix paths with none of those characters are unchanged.
 */
export function escapeFilterPath(path: string): string {
  return escapeFilterToken(escapeFilterToken(path));
}

export function gridStep(duration: number): number {
  for (const step of [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300]) {
    if (duration / step <= 10) return step;
  }
  return 600;
}

export function timeLabel(seconds: number): string {
  if (seconds < 60) {
    const rounded = Math.round(seconds * 10) / 10;
    return Number.isInteger(rounded) ? `${rounded}s` : `${rounded.toFixed(1)}s`;
  }
  const minutes = Math.floor(seconds / 60);
  const secs = Math.round(seconds % 60);
  return `${minutes}m${String(secs).padStart(2, '0')}s`;
}

export function loudnessLine(summary: LoudnessSummary): string {
  const parts: string[] = [];
  if (summary.integratedLufs !== null) parts.push(`I ${summary.integratedLufs.toFixed(1)} LUFS`);
  if (summary.rangeLu !== null) parts.push(`LRA ${summary.rangeLu.toFixed(1)} LU`);
  if (summary.peakDbfs !== null) parts.push(`Peak ${summary.peakDbfs.toFixed(1)} dBFS`);
  return parts.length > 0 ? parts.join('  ') : 'Loudness unavailable';
}

export function parseEbur128(output: string): LoudnessSummary {
  const integrated = /(?:^|\n)\s*I:\s*(-?\d+(?:\.\d+)?)\s*LUFS/.exec(output);
  const range = /(?:^|\n)\s*LRA:\s*(-?\d+(?:\.\d+)?)\s*LU\b/.exec(output);
  const peaks = [...output.matchAll(/(?:^|\n)\s*Peak:\s*(-?\d+(?:\.\d+)?)\s*dBFS/g)];
  const peak = peaks[peaks.length - 1]?.[1];
  return {
    integratedLufs: integrated?.[1] !== undefined ? Number(integrated[1]) : null,
    rangeLu: range?.[1] !== undefined ? Number(range[1]) : null,
    peakDbfs: peak !== undefined ? Number(peak) : null,
  };
}

export function downsample(values: readonly number[], max: number): number[] {
  if (values.length <= max) return [...values];
  const out: number[] = [];
  for (let index = 0; index < max; index++) {
    const start = Math.floor((index * values.length) / max);
    const end = Math.floor(((index + 1) * values.length) / max);
    let peak = Number.NEGATIVE_INFINITY;
    for (let cursor = start; cursor < end; cursor++) {
      const value = values[cursor];
      if (value !== undefined && value > peak) peak = value;
    }
    out.push(peak === Number.NEGATIVE_INFINITY ? -80 : peak);
  }
  return out;
}

export function parseRmsLevels(output: string): number[] {
  const levels: number[] = [];
  for (const match of output.matchAll(/lavfi\.astats\.Overall\.RMS_level=([^\s]+)/g)) {
    const raw = match[1];
    if (!raw || raw === '-inf' || raw === 'inf' || raw === 'nan') {
      levels.push(-80);
      continue;
    }
    const value = Number(raw);
    levels.push(Number.isFinite(value) ? value : -80);
  }
  return downsample(levels, MAX_BARS);
}

function xAt(time: number, duration: number): number {
  if (duration <= 0) return 0;
  const ratio = Math.max(0, Math.min(1, time / duration));
  return Math.round(ratio * (WAVE_WIDTH - 1));
}

function barHeight(db: number): number {
  const clamped = Math.max(-60, Math.min(0, db));
  return Math.round(((clamped + 60) / 60) * BAR_HEIGHT);
}

function barColor(db: number): string {
  if (db >= -6) return '0xFF5D73';
  if (db >= -18) return '0xF5C16C';
  return '0x3DDC97';
}

function drawtext(
  font: string | undefined,
  text: string,
  x: number,
  y: number,
  size: number,
  max = 32,
): string | undefined {
  const safe = safeDrawtext(text, max);
  if (!font || !safe) return undefined;
  const left = Math.max(4, Math.min(x, WAVE_WIDTH - 8 - safe.length * (size * 0.55)));
  return `drawtext=fontfile=${escapeFilterPath(font)}:text='${safe}':fontsize=${size}:fontcolor=white:x=${Math.round(left)}:y=${y}`;
}

export interface WaveformFilterInput {
  duration: number;
  rms: readonly number[];
  loudness: LoudnessSummary;
  cues: readonly CueMarker[];
  fontFile?: string | undefined;
}

/** ffmpeg filter_complex for a waveform, RMS bars, timestamp grid, and cue markers. */
export function waveformFilter(spec: WaveformFilterInput): string {
  const filters = [`pad=${WAVE_WIDTH}:${FRAME_HEIGHT}:0:${LABEL_HEIGHT}:color=0x12141a`];
  const step = gridStep(spec.duration);
  for (let time = step; time < spec.duration - step * 0.15; time += step) {
    const x = xAt(time, spec.duration);
    filters.push(`drawbox=x=${x}:y=${LABEL_HEIGHT}:w=1:h=${WAVE_HEIGHT}:color=white@0.28:t=fill`);
    const label = drawtext(spec.fontFile, timeLabel(time), x + 4, 8, 16);
    if (label) filters.push(label);
  }
  const barTop = LABEL_HEIGHT + WAVE_HEIGHT;
  const count = spec.rms.length;
  if (count > 0) {
    const barWidth = WAVE_WIDTH / count;
    spec.rms.forEach((db, index) => {
      const height = barHeight(db);
      if (height <= 0) return;
      const x = Math.round(index * barWidth);
      const width = Math.max(1, Math.round(barWidth) - 1);
      filters.push(
        `drawbox=x=${x}:y=${barTop + (BAR_HEIGHT - height)}:w=${width}:h=${height}:color=${barColor(db)}:t=fill`,
      );
    });
  }
  for (const cue of spec.cues) {
    if (!Number.isFinite(cue.time) || cue.time < 0 || cue.time > spec.duration + 0.05) continue;
    const x = xAt(Math.min(cue.time, spec.duration), spec.duration);
    filters.push(`drawbox=x=${x}:y=${LABEL_HEIGHT}:w=2:h=${WAVE_HEIGHT}:color=0xFF6B4A:t=fill`);
    const label = cue.label ? drawtext(spec.fontFile, cue.label, x + 4, 8, 15) : undefined;
    if (label) filters.push(label);
  }
  const summary = drawtext(spec.fontFile, loudnessLine(spec.loudness), 8, barTop + BAR_HEIGHT + 4, 15, 80);
  if (summary) filters.push(summary);
  // Pad to the container duration so cue positions share the media timeline with the wave.
  const whole = spec.duration.toFixed(3);
  return `[0:a]aformat=channel_layouts=mono,apad=whole_dur=${whole},showwavespic=s=${WAVE_WIDTH}x${WAVE_HEIGHT}:colors=0x8EF0C4:scale=sqrt[wave];[wave]${filters.join(',')}[out]`;
}

export interface ContactPlan {
  frames: number;
  columns: number;
  rows: number;
  cellWidth: number;
  interval: number;
}

function even(value: number): number {
  const rounded = Math.max(2, Math.round(value));
  return rounded % 2 === 0 ? rounded : rounded - 1;
}

export function planContact(duration: number, params: ContactInput): ContactPlan {
  const columns = params.columns ?? 4;
  let frames: number;
  if (params.count !== undefined) frames = params.count;
  else if (params.fps !== undefined) frames = Math.min(64, Math.max(1, Math.round(duration * params.fps)));
  else frames = 12;
  frames = Math.min(64, Math.max(1, frames));
  const rows = Math.max(1, Math.ceil(frames / columns));
  return {
    frames,
    columns,
    rows,
    cellWidth: even(params.size ?? 320),
    interval: duration / frames,
  };
}

/** Evenly spaced source-frame indexes, never more than the file has. */
export function sampleFrameIndexes(totalFrames: number, count: number): number[] {
  const frames = Math.max(1, Math.floor(totalFrames));
  const n = Math.min(Math.max(1, count), frames);
  if (n === 1) return [0];
  const indexes: number[] = [];
  for (let i = 0; i < n; i++) indexes.push(Math.round((i * (frames - 1)) / (n - 1)));
  return indexes;
}

export function frameCountFromProbe(
  duration: number,
  raw: { nbFrames?: string | undefined; rate?: string | undefined; streamDuration?: string | undefined },
): number {
  const nb = Number(raw.nbFrames);
  if (Number.isFinite(nb) && nb >= 1) return Math.floor(nb);
  const rate = parseRate(raw.rate ?? '');
  const span = Number(raw.streamDuration);
  const seconds = Number.isFinite(span) && span > 0 ? span : duration;
  if (Number.isFinite(rate) && rate > 0) return Math.max(1, Math.round(seconds * rate));
  return Math.max(1, Math.round(seconds * 30));
}

function parseRate(rate: string): number {
  const parts = rate.split('/');
  const num = Number(parts[0]);
  const den = Number(parts[1]);
  if (!Number.isFinite(num) || num <= 0) return Number.NaN;
  if (!Number.isFinite(den) || den === 0) return num;
  return num / den;
}

export function contactFilter(plan: ContactPlan, fontFile: string | undefined, indexes: readonly number[]): string {
  const select = `select=${indexes.map((frame) => `eq(n\\,${frame})`).join('+')}`;
  const scale = `scale=${plan.cellWidth}:-2`;
  const label = fontFile
    ? `drawtext=fontfile=${escapeFilterPath(fontFile)}:text='%{pts\\:hms}':fontsize=${Math.max(14, Math.round(plan.cellWidth / 18))}:fontcolor=white:box=1:boxcolor=black@0.55:boxborderw=4:x=8:y=8`
    : undefined;
  const tile = `tile=${plan.columns}x${plan.rows}:padding=8:margin=8:color=0x12141a`;
  return [select, scale, label, tile].filter((part): part is string => Boolean(part)).join(',');
}

async function existingFile(path: string): Promise<void> {
  const info = await stat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') throw new Error(`File not found: ${path}`);
    throw error;
  });
  if (!info.isFile()) throw new Error(`Not a file: ${path}`);
}

async function probeStream(pi: Runner, input: string, cwd: string, kind: 'a' | 'v', signal?: AbortSignal) {
  const result = await runChecked(
    pi,
    'ffprobe',
    [
      '-hide_banner',
      '-v',
      'error',
      '-select_streams',
      `${kind}:0`,
      '-show_entries',
      'stream=codec_type',
      '-of',
      'csv=p=0',
      input,
    ],
    { cwd, timeout: PROBE_TIMEOUT_MS, ...(signal ? { signal } : {}) },
  );
  return result.stdout.trim().length > 0;
}

async function probeDuration(pi: Runner, input: string, cwd: string, signal?: AbortSignal): Promise<number> {
  const result = await runChecked(
    pi,
    'ffprobe',
    ['-hide_banner', '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', input],
    { cwd, timeout: PROBE_TIMEOUT_MS, ...(signal ? { signal } : {}) },
  );
  const duration = Number(result.stdout.trim());
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new Error('Could not read a positive duration. The file may have no timing metadata.');
  }
  return duration;
}

async function probeVideoFrames(
  pi: Runner,
  input: string,
  cwd: string,
  duration: number,
  signal?: AbortSignal,
): Promise<number> {
  const result = await runChecked(
    pi,
    'ffprobe',
    [
      '-hide_banner',
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=nb_frames,r_frame_rate,duration',
      '-of',
      'json',
      input,
    ],
    { cwd, timeout: PROBE_TIMEOUT_MS, ...(signal ? { signal } : {}) },
  );
  let nbFrames: string | undefined;
  let rate: string | undefined;
  let streamDuration: string | undefined;
  try {
    const parsed = JSON.parse(result.stdout) as {
      streams?: { nb_frames?: string; r_frame_rate?: string; duration?: string }[];
    };
    const stream = parsed.streams?.[0];
    nbFrames = stream?.nb_frames;
    rate = stream?.r_frame_rate;
    streamDuration = stream?.duration;
  } catch {
    // Fall through to a duration-based estimate.
  }
  return frameCountFromProbe(duration, { nbFrames, rate, streamDuration });
}

function defaultPng(input: string, suffix: 'waveform' | 'contact'): string {
  const parsed = parse(input);
  return resolve(parsed.dir, `${parsed.name}.${suffix}.png`);
}

async function readPng(path: string): Promise<Buffer> {
  const buf = await readFile(path);
  if (buf.length < 8 || buf[0] !== 0x89 || buf.toString('ascii', 1, 4) !== 'PNG') {
    throw new Error(`ffmpeg did not write a PNG to ${path}.`);
  }
  return buf;
}

function imageResult<T>(text: string, png: Buffer, details: T): AgentToolResult<T> {
  const content: AgentToolResult<T>['content'] = [{ type: 'text', text }];
  if (png.length <= INLINE_PNG_LIMIT) {
    content.push({ type: 'image', data: png.toString('base64'), mimeType: 'image/png' });
  } else {
    return {
      content: [
        {
          type: 'text',
          text: `${text}\nPNG is ${png.length} bytes, over the inline limit, so it was not attached. Open the file path.`,
        },
      ],
      details,
    };
  }
  return { content, details };
}

export async function executeWaveform(
  pi: Runner,
  params: WaveformInput,
  signal: AbortSignal | undefined,
  cwd: string,
): Promise<AgentToolResult<WaveformDetails>> {
  signal?.throwIfAborted();
  const input = resolve(cwd, params.path);
  const output = params.output ? resolve(cwd, params.output) : defaultPng(input, 'waveform');
  if (resolve(output) === input) throw new Error('output must be a different path from the input file.');
  if (params.cues && params.cues.length > MAX_CUES) throw new Error(`cues accepts at most ${MAX_CUES} markers.`);
  await existingFile(input);
  const run = { cwd, timeout: FFMPEG_TIMEOUT_MS, ...(signal ? { signal } : {}) };
  if (!(await probeStream(pi, input, cwd, 'a', signal))) {
    throw new Error('audio_waveform needs an audio stream. This file has none.');
  }
  const duration = await probeDuration(pi, input, cwd, signal);
  const [loudnessResult, rmsResult] = await Promise.all([
    runChecked(
      pi,
      'ffmpeg',
      ['-hide_banner', '-i', input, '-map', '0:a:0', '-af', 'ebur128=peak=true:framelog=-1', '-f', 'null', '-'],
      run,
    ),
    runChecked(
      pi,
      'ffmpeg',
      [
        '-hide_banner',
        '-i',
        input,
        '-map',
        '0:a:0',
        '-af',
        'aresample=8000,asetnsamples=n=2000,astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.RMS_level',
        '-f',
        'null',
        '-',
      ],
      run,
    ),
  ]);
  const loudness = parseEbur128(`${loudnessResult.stdout}\n${loudnessResult.stderr}`);
  const rms = parseRmsLevels(`${rmsResult.stdout}\n${rmsResult.stderr}`);
  const fontFile = findDrawtextFont();
  const cues = (params.cues ?? []).filter((cue) => cue.time >= 0 && cue.time <= duration + 0.05);
  const skipped = (params.cues?.length ?? 0) - cues.length;
  const filter = waveformFilter({ duration, rms, loudness, cues, ...(fontFile ? { fontFile } : {}) });
  await mkdir(dirname(output), { recursive: true });
  await runChecked(
    pi,
    'ffmpeg',
    ['-hide_banner', '-y', '-i', input, '-filter_complex', filter, '-map', '[out]', '-frames:v', '1', output],
    run,
  );
  const png = await readPng(output);
  const lines = [
    `Waveform written: ${output}`,
    `duration: ${duration.toFixed(3)}s`,
    loudnessLine(loudness),
    `cues: ${cues.length}`,
    fontFile
      ? 'Timestamp labels are drawn on the image.'
      : 'Timestamp labels were not drawn. No drawtext font was found. The numbers above are the grid.',
  ];
  if (skipped > 0) {
    const noun = skipped === 1 ? 'cue' : 'cues';
    const verb = skipped === 1 ? 'was' : 'were';
    lines.push(`${skipped} ${noun} past the end of the file ${verb} skipped.`);
  }
  const text = lines.join('\n');
  return imageResult(text, png, {
    path: output,
    durationSeconds: duration,
    integratedLufs: loudness.integratedLufs,
    rangeLu: loudness.rangeLu,
    peakDbfs: loudness.peakDbfs,
    cueCount: cues.length,
    inlined: png.length <= INLINE_PNG_LIMIT,
    labels: Boolean(fontFile),
  });
}

export async function executeContactSheet(
  pi: Runner,
  params: ContactInput,
  signal: AbortSignal | undefined,
  cwd: string,
): Promise<AgentToolResult<ContactDetails>> {
  signal?.throwIfAborted();
  const input = resolve(cwd, params.path);
  const output = params.output ? resolve(cwd, params.output) : defaultPng(input, 'contact');
  if (resolve(output) === input) throw new Error('output must be a different path from the input file.');
  await existingFile(input);
  if (!(await probeStream(pi, input, cwd, 'v', signal))) {
    throw new Error('contact_sheet needs a video stream. This file has none.');
  }
  const duration = await probeDuration(pi, input, cwd, signal);
  const totalFrames = await probeVideoFrames(pi, input, cwd, duration, signal);
  const requested = planContact(duration, params);
  const indexes = sampleFrameIndexes(totalFrames, requested.frames);
  const plan = {
    ...requested,
    frames: indexes.length,
    rows: Math.max(1, Math.ceil(indexes.length / requested.columns)),
    interval: duration / indexes.length,
  };
  const fontFile = findDrawtextFont();
  const filter = contactFilter(plan, fontFile, indexes);
  await mkdir(dirname(output), { recursive: true });
  await runChecked(
    pi,
    'ffmpeg',
    ['-hide_banner', '-y', '-i', input, '-an', '-vf', filter, '-frames:v', '1', '-update', '1', output],
    { cwd, timeout: FFMPEG_TIMEOUT_MS, ...(signal ? { signal } : {}) },
  );
  const png = await readPng(output);
  const text = [
    `Contact sheet written: ${output}`,
    `duration: ${duration.toFixed(3)}s`,
    `frames: ${plan.frames}`,
    `grid: ${plan.columns}x${plan.rows}`,
    `cell width: ${plan.cellWidth}`,
    `interval: ${plan.interval.toFixed(3)}s`,
    fontFile
      ? 'Each cell is labelled with its timestamp.'
      : 'Cell timestamps were not drawn. No drawtext font was found.',
  ].join('\n');
  return imageResult(text, png, {
    path: output,
    durationSeconds: duration,
    frames: plan.frames,
    columns: plan.columns,
    rows: plan.rows,
    cellWidth: plan.cellWidth,
    intervalSeconds: plan.interval,
    inlined: png.length <= INLINE_PNG_LIMIT,
    labels: Boolean(fontFile),
  });
}
