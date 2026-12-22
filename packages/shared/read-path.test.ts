import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isLegacyPathHost, resolvePiReadPath } from './read-path.js';

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pi-read-path-')));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('isLegacyPathHost', () => {
  it('classifies Pi < 1.11 as legacy and >= 1.11 or unknown as modern', () => {
    expect(isLegacyPathHost('0.99.0')).toBe(true);
    expect(isLegacyPathHost('1.8.0')).toBe(true);
    expect(isLegacyPathHost('1.10.9')).toBe(true);
    expect(isLegacyPathHost('1.11.0')).toBe(false);
    expect(isLegacyPathHost('1.11.0-beta.1')).toBe(false);
    expect(isLegacyPathHost('2.0.0')).toBe(false);
    expect(isLegacyPathHost(undefined)).toBe(false);
  });
});

describe('resolvePiReadPath', () => {
  it('preserves literal @ and Unicode spaces on Pi 1.11+, falling back to plain spaces only on ENOENT', () => {
    const dir = tempDir();
    const plain = join(dir, 'a b', 'file.txt');
    mkdirSync(join(dir, 'a b'), { recursive: true });
    writeFileSync(plain, 'plain');

    expect(resolvePiReadPath('a\u00A0b/file.txt', dir, '1.11.0')).toBe(plain);

    const unicode = join(dir, 'a\u00A0b', 'file.txt');
    mkdirSync(join(dir, 'a\u00A0b'), { recursive: true });
    writeFileSync(unicode, 'unicode');
    expect(resolvePiReadPath('a\u00A0b/file.txt', dir, '1.11.0')).toBe(unicode);
    expect(resolvePiReadPath('@scope/a.ts', dir, '1.11.0')).toBe(join(dir, '@scope/a.ts'));
  });

  it('strips @, normalizes Unicode spaces, and uses existsSync on legacy Pi < 1.11', () => {
    const dir = tempDir();
    const dangling = join(dir, "it's", 'f.txt');
    const variant = join(dir, 'it\u2019s', 'f.txt');
    mkdirSync(join(dir, "it's"), { recursive: true });
    mkdirSync(join(dir, 'it\u2019s'), { recursive: true });
    symlinkSync(join(dir, 'missing'), dangling);
    writeFileSync(variant, 'v');

    expect(resolvePiReadPath('@scope/a.ts', dir, '1.8.0')).toBe(join(dir, 'scope/a.ts'));
    expect(resolvePiReadPath(dangling, '/', '1.8.0')).toBe(variant);
    expect(resolvePiReadPath(dangling, '/', '1.11.0')).toBe(dangling);
  });
});
