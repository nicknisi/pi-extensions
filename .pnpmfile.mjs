import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

export const hooks = {
  beforePacking(pkg, dir) {
    if (pkg.name === '@nicknisi/pi-composer') {
      const entry = './dist/extension.js';
      const bundle = statSync(join(dir, entry), { throwIfNoEntry: false });
      const sources = readdirSync(dir).filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts'));
      if (!bundle || sources.some((file) => statSync(join(dir, file)).mtimeMs > bundle.mtimeMs)) {
        throw new Error('Run pnpm build before packing Composer');
      }
      pkg.pi.extensions = [entry];
    }
    return pkg;
  },
};
