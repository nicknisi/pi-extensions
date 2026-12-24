import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';

it('packs a single Composer entry with host imports, leaving local Pi and JS consumers unchanged', () => {
  const dir = mkdtempSync(join(tmpdir(), 'composer-pack-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const cwd = new URL('../packages/composer/', import.meta.url);
  const manifest = new URL('package.json', cwd);
  const source = readFileSync(manifest, 'utf8');
  const pkg = JSON.parse(source);
  expect(pkg.pi.extensions).toEqual(['./index.ts']);
  execFileSync('pnpm', ['pack', '--pack-destination', dir], { cwd });
  const tarball = join(dir, `nicknisi-pi-composer-${pkg.version}.tgz`);
  const read = (name: string) => execFileSync('tar', ['-xOf', tarball, `package/${name}`], { encoding: 'utf8' });
  const packed = JSON.parse(read('package.json'));
  expect(packed.pi.extensions).toEqual(['./dist/extension.js']);
  expect(packed.exports).toEqual(pkg.exports);
  expect(readFileSync(manifest, 'utf8')).toBe(source);
  const bundle = read('dist/extension.js');
  expect(bundle).toContain('@earendil-works/pi-coding-agent');
  expect(bundle).toContain('@earendil-works/pi-tui');
  expect(bundle).not.toMatch(/from ['"]\.\//);
});
