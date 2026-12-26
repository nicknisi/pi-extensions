import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import claudeDesignExtension from './index.ts';

const binPath = join(import.meta.dirname, 'bin', 'claude-design-auth.mjs');

let tmpDir: string;
let storePath: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'claude-design-'));
  storePath = join(tmpDir, 'credentials.json');
  vi.stubEnv('PI_CLAUDE_DESIGN_CREDENTIALS', storePath);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(tmpDir, { recursive: true, force: true });
});

function setupExtension() {
  const events = new Map<string, (event: unknown, ctx: unknown) => Promise<void>>();
  const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
  claudeDesignExtension({
    on: (name: string, handler: never) => events.set(name, handler),
    registerCommand: (name: string, command: never) => commands.set(name, command),
  } as never);
  return { events, commands };
}

describe('retired @nicknisi/pi-claude-design extension', () => {
  it('warns once on session_start when UI is available', async () => {
    const { events } = setupExtension();
    const notify = vi.fn();

    await events.get('session_start')!({}, { hasUI: true, ui: { notify } });
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('retired'), 'warning');

    notify.mockClear();
    await events.get('session_start')!({}, { hasUI: false, ui: { notify } });
    expect(notify).not.toHaveBeenCalled();
  });

  it('removes stored credentials via /design-logout', async () => {
    writeFileSync(storePath, '{"accessToken":"stale"}');
    const { commands } = setupExtension();
    const notify = vi.fn();

    expect(commands.has('design-login')).toBe(false);
    expect(commands.has('design-status')).toBe(false);
    expect(commands.has('design-logout')).toBe(true);

    await commands.get('design-logout')!.handler('', { hasUI: true, ui: { notify } });

    expect(existsSync(storePath)).toBe(false);
    expect(notify).toHaveBeenCalledWith(`Removed ${storePath}`, 'info');
  });
});

describe('retired claude-design-auth CLI', () => {
  it('deletes stored credentials on logout', () => {
    writeFileSync(storePath, '{"accessToken":"stale"}');
    const res = spawnSync(process.execPath, [binPath, 'logout'], {
      env: { ...process.env, PI_CLAUDE_DESIGN_CREDENTIALS: storePath },
      encoding: 'utf8',
    });

    expect(res.status).toBe(0);
    expect(res.stdout).toContain(`Removed ${storePath}`);
    expect(existsSync(storePath)).toBe(false);
  });

  it('exits non-zero with a retirement notice on token or default invocation', () => {
    for (const args of [[], ['token'], ['login']]) {
      const res = spawnSync(process.execPath, [binPath, ...args], {
        env: { ...process.env, PI_CLAUDE_DESIGN_CREDENTIALS: storePath },
        encoding: 'utf8',
      });

      expect(res.status).toBe(1);
      expect(res.stderr).toContain('retired');
      expect(res.stderr).toContain('mcp.json');
    }
  });
});
