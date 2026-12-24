import { describe, expect, it } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findAdrDir, listAdrs, readAdrDir } from './index.js';

type Handler = (event: any, ctx: any) => unknown;

async function loadHook(settings?: unknown): Promise<Handler> {
  const { default: extension } = await import('./index.js');
  let handler!: Handler;
  const pi: Record<string, unknown> = { on: (_name: string, fn: Handler) => (handler = fn) };
  if (settings !== undefined) pi.getSettings = () => settings;
  extension(pi as never);
  return handler;
}

describe('readAdrDir', () => {
  it('defaults to docs/decisions when the setting is absent or unusable', () => {
    expect(readAdrDir(undefined)).toBe(join('docs', 'decisions'));
    expect(readAdrDir({})).toBe(join('docs', 'decisions'));
    expect(readAdrDir({ adr: {} })).toBe(join('docs', 'decisions'));
    expect(readAdrDir({ adr: { dir: '' } })).toBe(join('docs', 'decisions'));
    expect(readAdrDir({ adr: { dir: '   ' } })).toBe(join('docs', 'decisions'));
    expect(readAdrDir({ adr: { dir: 42 } })).toBe(join('docs', 'decisions'));
    expect(readAdrDir({ adr: null })).toBe(join('docs', 'decisions'));
  });

  it('returns a configured directory unchanged', () => {
    expect(readAdrDir({ adr: { dir: 'docs/adr' } })).toBe('docs/adr');
    expect(readAdrDir({ adr: { dir: 'decisions' } })).toBe('decisions');
  });
});

describe('findAdrDir', () => {
  it('finds docs/decisions in an ancestor of cwd', () => {
    const root = mkdtempSync(join(tmpdir(), 'adr-'));
    mkdirSync(join(root, 'docs', 'decisions'), { recursive: true });
    const nested = join(root, 'src', 'deep');
    mkdirSync(nested, { recursive: true });
    expect(findAdrDir(nested)).toBe(join(root, 'docs', 'decisions'));
  });

  it('finds a custom directory in an ancestor of cwd', () => {
    const root = mkdtempSync(join(tmpdir(), 'adr-'));
    mkdirSync(join(root, 'docs', 'adr'), { recursive: true });
    const nested = join(root, 'src', 'deep');
    mkdirSync(nested, { recursive: true });
    expect(findAdrDir(nested, 'docs/adr')).toBe(join(root, 'docs', 'adr'));
    expect(findAdrDir(nested)).toBeNull();
  });

  it('stops at the repo root', () => {
    const outer = mkdtempSync(join(tmpdir(), 'adr-'));
    mkdirSync(join(outer, 'docs', 'decisions'), { recursive: true });
    const repo = join(outer, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    expect(findAdrDir(join(repo))).toBeNull();
  });

  it('ignores a docs/decisions that is a file', () => {
    const root = mkdtempSync(join(tmpdir(), 'adr-'));
    mkdirSync(join(root, 'docs'), { recursive: true });
    writeFileSync(join(root, 'docs', 'decisions'), '');
    mkdirSync(join(root, '.git'));
    expect(findAdrDir(root)).toBeNull();
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'treats an untraversable docs/ as unavailable instead of throwing',
    () => {
      const root = mkdtempSync(join(tmpdir(), 'adr-'));
      const docs = join(root, 'docs');
      mkdirSync(join(docs, 'decisions'), { recursive: true });
      mkdirSync(join(root, '.git'));
      chmodSync(docs, 0o000);
      try {
        expect(findAdrDir(root)).toBeNull();
      } finally {
        chmodSync(docs, 0o755);
      }
    },
  );

  it('returns null when nothing exists', () => {
    const root = mkdtempSync(join(tmpdir(), 'adr-'));
    expect(findAdrDir(root)).toBeNull();
  });
});

describe('listAdrs', () => {
  it('returns numbered files sorted, skipping templates and superseded/', () => {
    const root = mkdtempSync(join(tmpdir(), 'adr-'));
    const dir = join(root, 'docs', 'decisions');
    mkdirSync(join(dir, 'superseded'), { recursive: true });
    writeFileSync(join(dir, '0002-second.md'), '');
    writeFileSync(join(dir, '0001-first.md'), '');
    writeFileSync(join(dir, '0000-template.md'), '');
    writeFileSync(join(dir, '0003-template-rendering.md'), '');
    writeFileSync(join(dir, 'README.md'), '');
    writeFileSync(join(dir, 'superseded', '0009-old.md'), '');
    expect(listAdrs(dir)).toEqual(['0001-first.md', '0002-second.md', '0003-template-rendering.md']);
  });
});

describe('listAdrs errors', () => {
  it('returns [] when the directory cannot be read', () => {
    const root = mkdtempSync(join(tmpdir(), 'adr-'));
    const file = join(root, 'not-a-dir');
    writeFileSync(file, '');
    expect(listAdrs(file)).toEqual([]);
    expect(listAdrs(join(root, 'missing'))).toEqual([]);
  });
});

describe('before_agent_start', () => {
  it('sets and clears the decision_records prompt section', async () => {
    const handler = await loadHook();
    const root = mkdtempSync(join(tmpdir(), 'adr-'));
    mkdirSync(join(root, 'docs', 'decisions'), { recursive: true });
    writeFileSync(join(root, 'docs', 'decisions', '0001-first.md'), '');
    const sections: Record<string, string> = {};
    expect(handler({ systemPromptOptions: { sections } }, { cwd: root })).toBeUndefined();
    expect(sections.decision_records).toContain('- docs/decisions/0001-first.md');
    handler({ systemPromptOptions: { sections } }, { cwd: mkdtempSync(join(tmpdir(), 'adr-')) });
    expect(sections.decision_records).toBeUndefined();
  });

  it('lists paths relative to cwd when pi runs in a subdirectory', async () => {
    const handler = await loadHook();
    const root = mkdtempSync(join(tmpdir(), 'adr-'));
    mkdirSync(join(root, 'docs', 'decisions'), { recursive: true });
    writeFileSync(join(root, 'docs', 'decisions', '0001-first.md'), '');
    const nested = join(root, 'packages', 'foo');
    mkdirSync(nested, { recursive: true });
    const sections: Record<string, string> = {};
    handler({ systemPromptOptions: { sections } }, { cwd: nested });
    expect(sections.decision_records).toContain('- ../../docs/decisions/0001-first.md');
  });

  it('uses adr.dir from settings and names it in the framing', async () => {
    const handler = await loadHook({ adr: { dir: 'docs/adr' } });
    const root = mkdtempSync(join(tmpdir(), 'adr-'));
    mkdirSync(join(root, 'docs', 'adr'), { recursive: true });
    writeFileSync(join(root, 'docs', 'adr', '0001-first.md'), '');
    const sections: Record<string, string> = {};
    handler({ systemPromptOptions: { sections } }, { cwd: root });
    expect(sections.decision_records).toContain('docs/adr/0001-first.md');
    expect(sections.decision_records).toContain('ADRs in docs/adr/');
    expect(sections.decision_records).not.toContain('docs/decisions');
  });

  it('ignores the default directory when adr.dir points elsewhere', async () => {
    const handler = await loadHook({ adr: { dir: 'docs/adr' } });
    const root = mkdtempSync(join(tmpdir(), 'adr-'));
    mkdirSync(join(root, 'docs', 'decisions'), { recursive: true });
    writeFileSync(join(root, 'docs', 'decisions', '0001-first.md'), '');
    const sections: Record<string, string> = {};
    handler({ systemPromptOptions: { sections } }, { cwd: root });
    expect(sections.decision_records).toBeUndefined();
  });

  it('works on a pi without getSettings', async () => {
    const handler = await loadHook();
    const root = mkdtempSync(join(tmpdir(), 'adr-'));
    mkdirSync(join(root, 'docs', 'decisions'), { recursive: true });
    writeFileSync(join(root, 'docs', 'decisions', '0001-first.md'), '');
    const sections: Record<string, string> = {};
    handler({ systemPromptOptions: { sections } }, { cwd: root });
    expect(sections.decision_records).toContain('docs/decisions/0001-first.md');
  });
});
