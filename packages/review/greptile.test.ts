import { describe, expect, it } from 'vitest';
import { ignores, inScope, loadRules } from './greptile.js';

/** A base commit held in memory. */
const base =
  (files: Record<string, unknown>) =>
  async (path: string): Promise<string | undefined> => {
    const value = files[path];
    return value === undefined ? undefined : typeof value === 'string' ? value : JSON.stringify(value);
  };

const ROOT = {
  '.greptile/config.json': {
    instructions: 'This is a monorepo.',
    ignorePatterns: 'dist/**\n*.generated.*\npnpm-lock.yaml\n**/__snapshots__/**',
    rules: [
      { id: 'no-any', rule: 'Never use any.', severity: 'high', scope: ['**/*.{ts,tsx}', '!**/generated/**'] },
      { id: 'pkg-versions', rule: 'Use workspace:* versions.', scope: ['**/package.json'] },
      { id: 'tests-named', rule: 'Name unit tests .spec.ts.', scope: ['packages/{api,web}/**/*.spec.ts'] },
      { id: 'off', rule: 'Disabled at the source.', enabled: false },
      { rule: 'A rule with no id or scope.' },
      { id: 'broken' },
    ],
  },
  '.greptile/rules.md': '# Root guidance',
  '.greptile/files.json': {
    files: [
      { path: 'AGENTS.md', description: 'Development guide' },
      { path: 'docs/migrations.md', scope: ['packages/api/src/migrations/**'] },
    ],
  },
  // Ignored: a .greptile/ folder sits beside it.
  'greptile.json': { rules: [{ id: 'legacy-root', rule: 'Must not load.' }] },
  'packages/api/.greptile/config.json': {
    disabledRules: ['pkg-versions'],
    rules: [{ id: 'delete-path', rule: 'New resources need a delete path.', scope: ['src/migrations/**'] }],
  },
  'packages/api/.greptile/rules.md': '# API guidance',
  'packages/api/.greptile/files.json': { files: [{ path: 'schema.sql' }] },
  'packages/legacy/greptile.json': { instructions: 'Legacy package.', rules: [{ id: 'legacy', rule: 'Old style.' }] },
};

const ids = (rules: { id?: string; rule: string }[]): string[] => rules.map((rule) => rule.id ?? rule.rule);

describe('loadRules', () => {
  it('applies root rules by scope, with negation and braces', async () => {
    const rules = await loadRules(
      ['src/a.ts', 'src/generated/b.ts', 'package.json', 'packages/web/x.spec.ts'],
      base(ROOT),
    );
    expect(ids(rules.get('src/a.ts')?.rules ?? [])).toEqual(['no-any', 'A rule with no id or scope.']);
    expect(ids(rules.get('src/generated/b.ts')?.rules ?? [])).toEqual(['A rule with no id or scope.']);
    expect(ids(rules.get('package.json')?.rules ?? [])).toEqual(['pkg-versions', 'A rule with no id or scope.']);
    expect(ids(rules.get('packages/web/x.spec.ts')?.rules ?? [])).toContain('tests-named');
    expect(rules.get('src/a.ts')?.rules[0]).toEqual({ id: 'no-any', rule: 'Never use any.', severity: 'high' });
  });

  it('adds a nested folder to its parents, scoped to its own directory, and lets it disable a parent rule', async () => {
    const rules = await loadRules(['packages/api/src/migrations/1.ts', 'packages/api/package.json'], base(ROOT));
    const migration = rules.get('packages/api/src/migrations/1.ts');
    expect(ids(migration?.rules ?? [])).toEqual(['no-any', 'A rule with no id or scope.', 'delete-path']);
    expect(migration?.prose).toEqual(['This is a monorepo.', '# Root guidance', '# API guidance']);
    expect(migration?.docs).toEqual([
      { path: 'AGENTS.md', description: 'Development guide' },
      { path: 'docs/migrations.md' },
      { path: 'packages/api/schema.sql' },
    ]);
    expect(ids(rules.get('packages/api/package.json')?.rules ?? [])).toEqual(['A rule with no id or scope.']);
  });

  it('reads greptile.json only where no .greptile/ folder exists', async () => {
    const rules = await loadRules(['packages/legacy/index.js', 'index.js'], base(ROOT));
    expect(ids(rules.get('packages/legacy/index.js')?.rules ?? [])).toEqual(['A rule with no id or scope.', 'legacy']);
    expect(rules.get('packages/legacy/index.js')?.prose).toContain('Legacy package.');
    expect(ids(rules.get('index.js')?.rules ?? [])).not.toContain('legacy-root');
  });

  it('marks ignored files, and leaves out rules the caller skips', async () => {
    const rules = await loadRules(
      ['dist/a.js', 'packages/api/dist/a.js', 'src/x.generated.ts', 'packages/web/pnpm-lock.yaml', 'src/a.ts'],
      base(ROOT),
      ['no-any'],
    );
    expect([...rules].filter(([, file]) => file.ignored).map(([path]) => path)).toEqual([
      'dist/a.js',
      'src/x.generated.ts',
      'packages/web/pnpm-lock.yaml',
    ]);
    expect(ids(rules.get('src/a.ts')?.rules ?? [])).toEqual(['A rule with no id or scope.']);
  });

  it('returns nothing to apply for a repository with no config, and reads each folder once', async () => {
    const seen: string[] = [];
    const rules = await loadRules(['a/b/c.ts', 'a/b/d.ts'], async (path) => {
      seen.push(path);
      return undefined;
    });
    expect(rules.get('a/b/c.ts')).toEqual({ ignored: false, rules: [], prose: [], docs: [] });
    expect(seen).toHaveLength(new Set(seen).size);
  });

  it('refuses a config it cannot parse, naming the file', async () => {
    await expect(loadRules(['a.ts'], base({ '.greptile/config.json': '{ nope' }))).rejects.toThrow(
      '.greptile/config.json is not valid JSON',
    );
    await expect(loadRules(['a.ts'], base({ '.greptile/files.json': '[]' }))).rejects.toThrow(
      '.greptile/files.json must hold a JSON object',
    );
  });
});

describe('inScope and ignores', () => {
  it('treats a scope of only negations as everything else', () => {
    expect(inScope('src/a.ts', ['!**/*.md'])).toBe(true);
    expect(inScope('README.md', ['!**/*.md'])).toBe(false);
    expect(inScope('anything', [])).toBe(true);
  });

  it('follows .gitignore: directories, anchoring, comments and re-inclusion', () => {
    expect(ignores('a/node_modules/x.js', ['node_modules/'])).toBe(true);
    expect(ignores('a/node_modules', ['node_modules/'])).toBe(false);
    expect(ignores('a/build/x.js', ['/build'])).toBe(false);
    expect(ignores('build/x.js', ['/build'])).toBe(true);
    expect(ignores('a.log', ['# logs', '', '*.log', '!a.log'])).toBe(false);
    expect(ignores('b.log', ['*.log', '!a.log'])).toBe(true);
  });

  it('does not re-include a file under an ignored directory, as git does not', () => {
    expect(ignores('dist/keep.ts', ['dist/', '!dist/keep.ts'])).toBe(true);
    expect(ignores('dist/sub/keep.ts', ['dist/**', '!dist/sub/keep.ts'])).toBe(true);
    // Ignoring a directory's contents, and not the directory, leaves room to re-include one of them.
    expect(ignores('dist/keep.ts', ['dist/*', '!dist/keep.ts'])).toBe(false);
    expect(ignores('dist/other.ts', ['dist/*', '!dist/keep.ts'])).toBe(true);
  });
});
