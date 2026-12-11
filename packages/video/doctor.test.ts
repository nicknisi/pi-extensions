import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExecResult, ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { collectDoctor, formatDoctor, registerDoctor, type DoctorCheck } from './doctor.js';

const ok: ExecResult = { stdout: '', stderr: '', code: 0, killed: false, truncated: false };
const SECRET = 'doctor-secret-key-value';

function probe(command: string, args: string[]): ExecResult {
  const head = args[0];
  if (command === 'ffmpeg') return { ...ok, stdout: `ffmpeg version 6 ${SECRET}\n` };
  if (command === 'ffprobe') return { ...ok, stdout: 'ffprobe version 6\n' };
  if (command === 'node') return { ...ok, stdout: 'v22.0.0\n' };
  if (command === 'cargo' && head === '--version') return { ...ok, stdout: 'cargo 1.80.0\n' };
  if (command === 'cargo' && head === 'fframes' && args[1] === '--version') {
    return { ...ok, code: 101, stderr: 'error: no such command: `fframes`\n' };
  }
  if (command === 'hyperframes') return { ...ok, code: 1, stderr: 'hyperframes is not on PATH\n' };
  return { ...ok, code: 1, stderr: `unexpected ${command}` };
}

describe('formatDoctor', () => {
  it('summarizes ready and missing rows without dropping hints', () => {
    const checks: DoctorCheck[] = [
      { name: 'ffmpeg', ok: true, state: 'ok', detail: 'ffmpeg version 6' },
      { name: 'node', ok: false, state: 'missing', detail: 'node is not on PATH', hint: 'Install Node.js' },
    ];
    const text = formatDoctor(checks);
    expect(text.startsWith('Video doctor: 1 missing')).toBe(true);
    expect(text).toContain('ffmpeg           ok');
    expect(text).toContain('Install Node.js');
    expect(formatDoctor([{ name: 'ffmpeg', ok: true, state: 'ok', detail: 'ok' }])).toContain('ready');
  });
});

describe('collectDoctor', () => {
  let dir = '';
  const savedAgent = process.env.PI_CODING_AGENT_DIR;
  const savedKey = process.env.ELEVENLABS_API_KEY;

  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    if (savedAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = savedAgent;
    if (savedKey === undefined) delete process.env.ELEVENLABS_API_KEY;
    else process.env.ELEVENLABS_API_KEY = savedKey;
  });

  async function agent(config?: unknown) {
    dir = await mkdtemp(join(tmpdir(), 'pi-video-doc-'));
    process.env.PI_CODING_AGENT_DIR = dir;
    process.env.ELEVENLABS_API_KEY = SECRET;
    await mkdir(join(dir, 'configs'), { recursive: true });
    if (config !== undefined) await writeFile(join(dir, 'configs', 'video.json'), JSON.stringify(config));
  }

  it('reports tools and redacts the key if a probe echoes it', async () => {
    await agent();
    const report = await collectDoctor({ exec: async (command, args) => probe(command, args) }, dir);
    expect(report.ok).toBe(false);
    expect(report.text).toContain('cargo-fframes');
    expect(report.text).toContain('cargo install --locked cargo-fframes');
    expect(report.text).toContain('hyperframes');
    expect(report.text).toContain('npm install -g hyperframes');
    expect(report.text).toContain('set via ELEVENLABS_API_KEY');
    expect(report.text).not.toContain(SECRET);
    expect(report.text).toContain('[redacted]');
  });

  it('treats a help-only cargo fframes install as present and a config key as set', async () => {
    await agent({ apiKey: 'config-doctor-key-value' });
    const execMock = vi.fn(async (command: string, args: string[]): Promise<ExecResult> => {
      if (command === 'cargo' && args[0] === 'fframes' && args[1] === '--version') {
        return { ...ok, code: 2, stderr: 'error: unexpected argument\n' };
      }
      if (command === 'cargo' && args[0] === 'fframes') return { ...ok, stdout: 'fframes help\n' };
      if (command === 'hyperframes') return { ...ok, stdout: 'hyperframes 0.4.0\n' };
      return probe(command, args);
    });
    const report = await collectDoctor({ exec: execMock }, dir);
    expect(report.text).toContain('cargo-fframes    ok');
    expect(report.text).toContain('hyperframes      ok');
    expect(report.text).toContain('set via video.json');
    expect(report.text).not.toContain('config-doctor-key-value');
    expect(report.text).not.toContain(SECRET);
  });

  it('does not print a key stored in broken JSON', async () => {
    dir = await mkdtemp(join(tmpdir(), 'pi-video-doc-'));
    process.env.PI_CODING_AGENT_DIR = dir;
    delete process.env.ELEVENLABS_API_KEY;
    await mkdir(join(dir, 'configs'), { recursive: true });
    await writeFile(join(dir, 'configs', 'video.json'), `{"apiKey":"${SECRET}"`);
    const report = await collectDoctor(
      {
        exec: async () => {
          throw Object.assign(new Error('spawn ffmpeg ENOENT'), { code: 'ENOENT' });
        },
      },
      dir,
    );
    expect(report.text).toContain('not valid JSON');
    expect(report.text).not.toContain(SECRET);
    expect(report.text).toContain('not checked');
  });

  it('redacts a key that starts inside the displayed prefix', async () => {
    await agent();
    const prefix = 'x'.repeat(140);
    const report = await collectDoctor(
      {
        exec: async (command: string) =>
          command === 'ffmpeg' ? { ...ok, stdout: `${prefix}${SECRET} trailing\n` } : probe(command, ['--version']),
      },
      dir,
    );
    expect(report.text).toContain('[redacted]');
    expect(report.text).not.toContain(SECRET);
    expect(report.text).not.toContain('doctor-secret-key-val');
  });

  it('redacts a file key when another config field is invalid', async () => {
    dir = await mkdtemp(join(tmpdir(), 'pi-video-doc-'));
    process.env.PI_CODING_AGENT_DIR = dir;
    delete process.env.ELEVENLABS_API_KEY;
    await mkdir(join(dir, 'configs'), { recursive: true });
    await writeFile(join(dir, 'configs', 'video.json'), JSON.stringify({ apiKey: SECRET, stability: 2 }));
    const report = await collectDoctor(
      {
        exec: async (command: string) =>
          command === 'ffmpeg' ? { ...ok, stdout: `ffmpeg ${SECRET}\n` } : { ...ok, stdout: 'ok\n' },
      },
      dir,
    );
    expect(report.text).toContain('stability');
    expect(report.text).not.toContain(SECRET);
    expect(report.text).toContain('[redacted]');
  });

  it('accepts a project-local hyperframes binary', async () => {
    await agent();
    await mkdir(join(dir, 'node_modules', '.bin'), { recursive: true });
    await writeFile(join(dir, 'node_modules', '.bin', 'hyperframes'), '');
    const report = await collectDoctor(
      {
        exec: async (command: string, args: string[]) => {
          if (command === 'hyperframes') return { ...ok, code: 1, stderr: 'hyperframes is not on PATH\n' };
          if (command.endsWith(`${join('node_modules', '.bin', 'hyperframes')}`)) {
            return { ...ok, stdout: 'hyperframes 0.4.0\n' };
          }
          return probe(command, args);
        },
      },
      dir,
    );
    expect(report.text).toContain('hyperframes      ok');
    expect(report.text).toContain('hyperframes 0.4.0');
  });

  it('notifies the full report from /video-doctor', async () => {
    await agent();
    const notes: string[] = [];
    let handler:
      | ((args: string, ctx: { cwd: string; ui: { notify: (text: string, level: string) => void } }) => Promise<void>)
      | undefined;
    const pi = {
      exec: async (command: string, args: string[]) => probe(command, args),
      registerCommand: (_name: string, command: { handler: NonNullable<typeof handler> }) => {
        handler = command.handler;
      },
    };
    registerDoctor(pi as unknown as ExtensionAPI);
    await handler?.('', { cwd: dir, ui: { notify: (text) => notes.push(text) } });
    expect(notes[0]).toContain('Video doctor');
    expect(notes[0]).not.toContain(SECRET);
  });
});
