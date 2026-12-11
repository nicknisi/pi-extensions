import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { loadVideoConfig, peekConfigApiKey, redactSecrets, type VideoConfig } from './config.js';
import type { Runner } from './command.js';

const PROBE_TIMEOUT_MS = 8_000;

export interface DoctorCheck {
  name: string;
  ok: boolean;
  /** `error` is a broken config. `missing` is an absent tool or key. */
  state: 'ok' | 'missing' | 'error';
  detail: string;
  hint?: string;
}

export interface DoctorReport {
  text: string;
  ok: boolean;
}

interface Probe {
  ok: boolean;
  detail: string;
}

function firstLine(text: string): string {
  const line = text
    .split('\n')
    .map((entry) => entry.trim())
    .find((entry) => entry.length > 0);
  if (!line) return '';
  // Keep enough of the line that a secret past the display limit is still whole for redaction.
  return line.length > 4000 ? line.slice(0, 4000) : line;
}

function presentDetail(text: string, secrets: readonly string[]): string {
  const redacted = redactSecrets(text, secrets);
  return redacted.length > 160 ? `${redacted.slice(0, 160)}…` : redacted;
}

async function probe(pi: Runner, command: string, args: string[], cwd: string): Promise<Probe> {
  try {
    const result = await pi.exec(command, args, { cwd, timeout: PROBE_TIMEOUT_MS });
    if (result.killed) return { ok: false, detail: `${command} timed out` };
    const detail = firstLine(result.stdout || result.stderr) || (result.code === 0 ? 'ok' : `exit ${result.code}`);
    return { ok: result.code === 0, detail };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || message.includes('ENOENT')) {
      return { ok: false, detail: `${command} is not on PATH` };
    }
    return { ok: false, detail: firstLine(message) || `${command} failed` };
  }
}

async function probeHyperframes(pi: Runner, cwd: string): Promise<Probe> {
  const global = await probe(pi, 'hyperframes', ['--version'], cwd);
  if (global.ok) return global;
  const local = join(cwd, 'node_modules', '.bin', 'hyperframes');
  if (!existsSync(local)) return global;
  const installed = await probe(pi, local, ['--version'], cwd);
  return installed.ok ? installed : global;
}

function row(check: DoctorCheck): string {
  const status = check.state === 'ok' ? 'ok' : check.state;
  const lines = [`${check.name.padEnd(16)} ${status.padEnd(8)} ${check.detail}`];
  if (!check.ok && check.hint) lines.push(`${''.padEnd(16)} ${''.padEnd(8)} ${check.hint}`);
  return lines.join('\n');
}

export function formatDoctor(checks: readonly DoctorCheck[]): string {
  const problems = checks.filter((check) => !check.ok).length;
  const head = problems === 0 ? 'Video doctor: ready' : `Video doctor: ${problems} missing`;
  return [head, '', ...checks.map(row)].join('\n');
}

function keyCheck(config: VideoConfig | undefined, configError: string | undefined): DoctorCheck {
  if (configError) {
    return {
      name: 'ElevenLabs key',
      ok: false,
      state: 'error',
      detail: 'not checked because video.json failed to load',
      hint: 'Fix video.json, then run /video-doctor again. The key value is never printed.',
    };
  }
  if (!config || config.keySource === 'missing') {
    return {
      name: 'ElevenLabs key',
      ok: false,
      state: 'missing',
      detail: 'not set',
      hint: 'Export ELEVENLABS_API_KEY, or set apiKey in ~/.pi/agent/configs/video.json. The value is never printed.',
    };
  }
  const detail =
    config.keySource === 'config'
      ? 'set via video.json (overrides ELEVENLABS_API_KEY when that is also set)'
      : 'set via ELEVENLABS_API_KEY';
  return { name: 'ElevenLabs key', ok: true, state: 'ok', detail };
}

export async function collectDoctor(pi: Runner, cwd: string): Promise<DoctorReport> {
  const [ffmpeg, ffprobe, cargo, node] = await Promise.all([
    probe(pi, 'ffmpeg', ['-version'], cwd),
    probe(pi, 'ffprobe', ['-version'], cwd),
    probe(pi, 'cargo', ['--version'], cwd),
    probe(pi, 'node', ['--version'], cwd),
  ]);
  let fframes: Probe;
  if (!cargo.ok) {
    fframes = { ok: false, detail: 'cargo is not available' };
  } else {
    const version = await probe(pi, 'cargo', ['fframes', '--version'], cwd);
    if (version.ok) fframes = version;
    else if (/no such command/i.test(version.detail)) fframes = { ok: false, detail: 'cargo fframes is not installed' };
    else {
      const help = await probe(pi, 'cargo', ['fframes', '--help'], cwd);
      fframes = help.ok ? { ok: true, detail: help.detail || 'installed' } : version;
    }
  }
  const hyperframes = await probeHyperframes(pi, cwd);

  let config: VideoConfig | undefined;
  let configError: string | undefined;
  try {
    config = await loadVideoConfig();
  } catch (error) {
    configError = error instanceof Error ? error.message : String(error);
  }
  const fileKey = config?.apiKey ?? (await peekConfigApiKey());
  const secrets = [fileKey, process.env.ELEVENLABS_API_KEY].flatMap((value) => {
    if (typeof value !== 'string') return [];
    const trimmed = value.trim();
    return trimmed.length >= 8 ? [trimmed] : [];
  });
  const scrub = (text: string) => presentDetail(text, secrets);

  const checks: DoctorCheck[] = [
    {
      name: 'ffmpeg',
      ok: ffmpeg.ok,
      state: ffmpeg.ok ? 'ok' : 'missing',
      detail: scrub(ffmpeg.detail),
      hint: 'Install ffmpeg, which includes ffprobe. macOS: brew install ffmpeg. Debian/Ubuntu: sudo apt install ffmpeg.',
    },
    {
      name: 'ffprobe',
      ok: ffprobe.ok,
      state: ffprobe.ok ? 'ok' : 'missing',
      detail: scrub(ffprobe.detail),
      hint: ffmpeg.ok
        ? 'ffprobe ships with ffmpeg. Reinstall ffmpeg so both binaries are on PATH.'
        : 'ffprobe ships with ffmpeg.',
    },
    {
      name: 'cargo',
      ok: cargo.ok,
      state: cargo.ok ? 'ok' : 'missing',
      detail: scrub(cargo.detail),
      hint: 'Install Rust and Cargo from https://rustup.rs',
    },
    {
      name: 'cargo-fframes',
      ok: fframes.ok,
      state: fframes.ok ? 'ok' : 'missing',
      detail: scrub(fframes.detail),
      hint: 'cargo install --locked cargo-fframes. Then: cargo fframes new <name>. Inside a project, render with cargo run --release -- render.',
    },
    {
      name: 'node',
      ok: node.ok,
      state: node.ok ? 'ok' : 'missing',
      detail: scrub(node.detail),
      hint: 'Install Node.js from https://nodejs.org. Hyperframes runs on Node.',
    },
    {
      name: 'hyperframes',
      ok: hyperframes.ok,
      state: hyperframes.ok ? 'ok' : 'missing',
      detail: scrub(hyperframes.detail),
      hint: node.ok
        ? 'npm install -g hyperframes, or run npx hyperframes from a project that depends on it. Render with npx hyperframes render.'
        : 'Install Node.js first, then npm install -g hyperframes.',
    },
    {
      name: 'video.json',
      ok: !configError,
      state: configError ? 'error' : 'ok',
      detail: configError
        ? scrub(configError)
        : config?.configState === 'loaded'
          ? `loaded (${config.configPath})`
          : `no file, defaults apply (${config?.configPath ?? 'video.json'})`,
    },
    keyCheck(config, configError),
  ];
  const text = formatDoctor(checks);
  return { text, ok: checks.every((check) => check.ok) };
}

export function registerDoctor(pi: ExtensionAPI): void {
  pi.registerCommand('video-doctor', {
    description:
      'Check ffmpeg, cargo-fframes, hyperframes, Node, and the ElevenLabs key (the key value is never printed)',
    handler: async (_args, ctx) => {
      const report = await collectDoctor(pi, ctx.cwd);
      ctx.ui.notify(report.text, report.ok ? 'info' : 'warning');
    },
  });
}
