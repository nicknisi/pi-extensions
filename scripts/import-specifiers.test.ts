import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, test } from 'vitest';

const root = join(import.meta.dirname, '..');

// pi's loader (jiti) probes ~150 paths for each `./x.js` that only exists as `x.ts`. The typecheck accepts both.
test('relative imports name the .ts file that exists', () => {
  const files = execFileSync('git', ['ls-files', 'packages/**/*.ts'], { cwd: root, encoding: 'utf8' })
    .trim()
    .split('\n');
  const offenders: string[] = [];
  for (const file of files) {
    const path = join(root, file);
    if (!existsSync(path)) continue; // deleted but not yet staged
    for (const [, specifier] of readFileSync(path, 'utf8').matchAll(/['"](\.{1,2}\/[^'"\n]+)\.js['"]/g)) {
      const target = join(dirname(path), specifier!);
      if (existsSync(`${target}.ts`) && !existsSync(`${target}.js`)) offenders.push(`${file}: ${specifier}.js`);
    }
  }
  expect(files.length).toBeGreaterThan(100);
  expect(offenders).toEqual([]);
});
