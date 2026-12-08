import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = fileURLToPath(new URL('.', import.meta.url));

describe('the core stays free of any host', () => {
  it('imports nothing but its own files and node, outside the pi extension entry', () => {
    // index.ts is where a pi adapter goes. Everything else is what Riker or any other host imports.
    const sources = readdirSync(here).filter(
      (name) => name.endsWith('.ts') && !name.endsWith('.test.ts') && name !== 'index.ts',
    );
    expect(sources).toContain('core.ts');
    for (const name of sources) {
      const imports = [...readFileSync(join(here, name), 'utf8').matchAll(/\bfrom\s+'([^']+)'/g)].map((m) => m[1]);
      for (const specifier of imports) {
        expect(specifier, `${name} imports ${specifier}`).toMatch(/^(\.\/|node:)/);
      }
    }
  });
});
