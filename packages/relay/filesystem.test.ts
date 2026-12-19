import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { openRelayRoot } from './filesystem.js';

const fixtures: string[] = [];
afterEach(() => {
  for (const root of fixtures.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

it('rejects a swapped temporary file during an async flush and keeps the previous record', async () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-flush-')));
  fixtures.push(root);
  const handle = openRelayRoot(root)!;
  try {
    handle.writeFileAtomic('presence.json', 'before');
    const writing = handle.writeFileAtomicAsync('presence.json', 'after');
    const tmp = path.join(
      root,
      fs.readdirSync(root).find((name) => name.endsWith('.tmp'))!,
    );
    fs.unlinkSync(tmp);
    fs.writeFileSync(tmp, 'other');
    await expect(writing).rejects.toThrow(/changed/);
    expect(handle.readFile('presence.json')).toBe('before');
    expect(fs.readdirSync(root)).toEqual(['presence.json']);
  } finally {
    handle.close();
  }
});

it('decodes native dirents of every name length and type', () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-dirent-')));
  fixtures.push(root);
  const files = ['a', 'b'.repeat(100), 'c'.repeat(255), 'd.json', 'ünïcødé'];
  for (const name of files) fs.writeFileSync(path.join(root, name), '');
  fs.mkdirSync(path.join(root, 'sub'));
  fs.symlinkSync(path.join(root, 'a'), path.join(root, 'link'));

  const handle = openRelayRoot(root)!;
  try {
    const entries = handle.readDirectory();
    const byName = new Map(entries.map((entry) => [entry.name, entry]));
    expect([...byName.keys()].sort()).toEqual([...files, 'sub', 'link'].sort());
    for (const name of files) expect(byName.get(name)!.isFile()).toBe(true);
    expect(byName.get('sub')!.isDirectory()).toBe(true);
    expect(byName.get('link')!.isSymbolicLink()).toBe(true);
  } finally {
    handle.close();
  }
});
