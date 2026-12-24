import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

// DEFAULT_CONFIG_PATH is computed at import, so the mocked agent dir is fixed for the whole file.
const dir = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  return mkdtempSync(join(tmpdir(), 'cloak-'));
});
let hostVersion = '1.11.0';
vi.mock('@earendil-works/pi-coding-agent', () => ({
  getAgentDir: () => dir,
  get VERSION() {
    return hostVersion;
  },
}));

const { cloakGrepText, cloakText, loadState, default: cloak } = await import('./index.ts');

afterEach(() => {
  hostVersion = '1.11.0';
  rmSync(join(dir, 'cloak.json'), { force: true });
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function writeConfig(config: unknown): string {
  const path = join(dir, 'cloak.json');
  writeFileSync(path, typeof config === 'string' ? config : JSON.stringify(config));
  return path;
}

const envRule = { filePattern: '**/.env*', cloakPattern: '^([A-Z0-9_]+)=(.+)$', replace: '$1=' };

type ToolResultHandler = (
  event: {
    toolName: string;
    input: Record<string, unknown>;
    content: { type: string; text?: string }[];
    details?: unknown;
  },
  ctx: { cwd: string },
) => Promise<{ content: { type: string; text?: string }[] } | undefined>;

// Config is reloaded on session_start, which is how a session picks up the per-test file.
async function loadExtension(): Promise<ToolResultHandler> {
  const handlers = new Map<string, (...args: any[]) => any>();
  cloak({
    on: (name: string, handler: (...args: any[]) => any) => handlers.set(name, handler),
    registerCommand: () => {},
  } as unknown as ExtensionAPI);
  await handlers.get('session_start')!({}, { hasUI: false });
  return handlers.get('tool_result')! as ToolResultHandler;
}

function result(toolName: string, text: string, input: Record<string, unknown> = {}, details?: unknown) {
  return { toolName, input, content: [{ type: 'text', text }], details };
}

describe('tool_result hook', () => {
  it('redacts bash output when the command names a file the rule covers', async () => {
    writeConfig({ patterns: [envRule] });
    const onToolResult = await loadExtension();

    const bash = await onToolResult(result('bash', 'API_KEY=sk-abc123\nok', { command: 'cat .env' }), { cwd: dir });
    expect(bash?.content[0]!.text).toBe('API_KEY=*********\nok');
    const sourced = await onToolResult(result('bash', 'API_KEY=x', { command: 'source ./.env.local && env' }), {
      cwd: dir,
    });
    expect(sourced?.content[0]!.text).toBe('API_KEY=*');
  });

  it('leaves unrelated bash and grep output alone unless a rule is global', async () => {
    writeConfig({ patterns: [envRule] });
    let onToolResult = await loadExtension();
    expect(await onToolResult(result('bash', 'COUNT=3', { command: 'node script.js' }), { cwd: dir })).toBeUndefined();
    expect(
      await onToolResult(result('grep', 'notes.md:1: SECRET=hunter2', { pattern: 'SECRET' }), { cwd: dir }),
    ).toBeUndefined();

    writeConfig({ patterns: [{ ...envRule, global: true }] });
    onToolResult = await loadExtension();
    const bash = await onToolResult(result('bash', 'COUNT=3', { command: 'node script.js' }), { cwd: dir });
    expect(bash?.content[0]!.text).toBe('COUNT=*');
    const grep = await onToolResult(result('grep', 'notes.md:1: SECRET=hunter2', { pattern: 'SECRET' }), { cwd: dir });
    expect(grep?.content[0]!.text).toBe('notes.md:1: SECRET=*******');
  });

  it('redacts grep output when its path or glob names files the rule covers', async () => {
    writeConfig({ patterns: [envRule] });
    const onToolResult = await loadExtension();
    const grep = await onToolResult(result('grep', '.env:1: SECRET=hunter2', { pattern: 'SECRET', path: '.env' }), {
      cwd: dir,
    });
    expect(grep?.content[0]!.text).toBe('.env:1: SECRET=*******');
  });

  it('redacts grep lines from matching files in a directory search, including context lines', async () => {
    writeConfig({
      patterns: [envRule, { filePattern: 'config/secrets.env', cloakPattern: '^TOKEN=(.+)$', replace: 'TOKEN=' }],
    });
    const onToolResult = await loadExtension();
    const output = [
      'src/app.ts:3: const KEY=process.env.KEY',
      'app/.env-1- # comment',
      'app/.env:2: API_KEY=sk-abc123',
      'secrets.env:4: TOKEN=abc',
      '',
      '[100 matches limit reached]',
    ].join('\n');
    const grep = await onToolResult(result('grep', output, { pattern: 'KEY|TOKEN', path: 'config' }), { cwd: dir });
    expect(grep?.content[0]!.text).toBe(
      [
        'src/app.ts:3: const KEY=process.env.KEY',
        'app/.env-1- # comment',
        'app/.env:2: API_KEY=*********',
        'secrets.env:4: TOKEN=***',
        '',
        '[100 matches limit reached]',
      ].join('\n'),
    );
  });

  it('cloaks powershell output like bash', async () => {
    writeConfig({ patterns: [envRule] });
    const onToolResult = await loadExtension();
    const ps = await onToolResult(result('powershell', 'API_KEY=sk-abc123', { command: 'Get-Content .env' }), {
      cwd: dir,
    });
    expect(ps?.content[0]!.text).toBe('API_KEY=*********');
  });

  it('cloaks a later read of truncated bash output saved to a temp file', async () => {
    writeConfig({ patterns: [envRule] });
    const onToolResult = await loadExtension();
    const fullOutputPath = join(dir, 'pi-bash-123.log');
    await onToolResult(result('bash', 'API_KEY=sk-abc123', { command: 'cat .env' }, { fullOutputPath }), { cwd: dir });

    const read = await onToolResult(result('read', 'API_KEY=sk-abc123', { path: fullOutputPath }), { cwd: '/' });
    expect(read?.content[0]!.text).toBe('API_KEY=*********');
    const other = await onToolResult(result('read', 'API_KEY=sk-abc123', { path: join(dir, 'other.log') }), {
      cwd: dir,
    });
    expect(other).toBeUndefined();
  });

  it('resolves saved shell-output sources against the original command cwd', async () => {
    writeConfig({
      patterns: [{ filePattern: join(dir, 'config/*.env'), cloakPattern: '^TOKEN=(.+)$', replace: 'TOKEN=' }],
    });
    const onToolResult = await loadExtension();
    const fullOutputPath = join(dir, 'pi-bash-456.log');
    await onToolResult(result('bash', 'TOKEN=abc', { command: 'cat config/app.env' }, { fullOutputPath }), {
      cwd: dir,
    });

    const read = await onToolResult(result('read', 'TOKEN=abc', { path: fullOutputPath }), { cwd: '/' });
    expect(read?.content[0]!.text).toBe('TOKEN=***');
  });

  it('cloaks multi-line patterns across consecutive grep lines from the same file', async () => {
    writeConfig({
      patterns: [
        {
          filePattern: '**/*.pem',
          cloakPattern: { pattern: '-----BEGIN [A-Z ]+-----.*?-----END [A-Z ]+-----', flags: 's' },
        },
      ],
    });
    const onToolResult = await loadExtension();
    const output = [
      'keys/id.pem-1- -----BEGIN PRIVATE KEY-----',
      'keys/id.pem:2: MIIEvSECRET',
      'keys/id.pem-3- -----END PRIVATE KEY-----',
      'src/a.ts:1: MIIEvSECRET',
    ].join('\n');
    const grep = await onToolResult(result('grep', output, { pattern: 'MIIEv', context: 1 }), { cwd: dir });
    const text = grep?.content[0]!.text ?? '';
    const block = '-----BEGIN PRIVATE KEY-----\nMIIEvSECRET\n-----END PRIVATE KEY-----';
    expect(text.split('\n')).toEqual([`keys/id.pem-1- -${'*'.repeat(block.length - 1)}`, 'src/a.ts:1: MIIEvSECRET']);
  });

  it('keeps read scoped to the rule file glob', async () => {
    writeConfig({ patterns: [envRule] });
    const onToolResult = await loadExtension();

    expect(await onToolResult(result('read', 'API_KEY=x', { path: 'src/config.ts' }), { cwd: dir })).toBeUndefined();
    const read = await onToolResult(result('read', 'API_KEY=x', { path: '.env' }), { cwd: dir });
    expect(read?.content[0]!.text).toBe('API_KEY=*');
  });

  it('matches directory globs against absolute and ./-prefixed read paths', async () => {
    writeConfig({ patterns: [{ filePattern: 'config/secrets.json', cloakPattern: 'hunter2' }] });
    const onToolResult = await loadExtension();
    for (const path of [join(dir, 'config/secrets.json'), './config/secrets.json', 'config/secrets.json']) {
      const read = await onToolResult(result('read', 'pw: hunter2', { path }), { cwd: dir });
      expect(read?.content[0]!.text).toBe('pw: h******');
    }
    expect(
      await onToolResult(result('read', 'pw: hunter2', { path: join(dir, 'other/config/secrets.json') }), { cwd: dir }),
    ).toBeUndefined();
  });
  it('keeps a leading @ on read paths so @-prefixed rules match', async () => {
    writeConfig({ patterns: [{ filePattern: '@secrets/**', cloakPattern: 'hunter2' }] });
    const onToolResult = await loadExtension();
    const read = await onToolResult(result('read', 'pw: hunter2', { path: '@secrets/.env' }), { cwd: dir });
    expect(read?.content[0]!.text).toBe('pw: h******');
    expect(await onToolResult(result('read', 'pw: hunter2', { path: 'secrets/.env' }), { cwd: dir })).toBeUndefined();
  });

  it('strips a leading @ on legacy Pi < 1.11 hosts for both file globs and saved shell-output lookups', async () => {
    hostVersion = '1.8.0';
    writeConfig({ patterns: [{ filePattern: 'secrets/**', cloakPattern: 'hunter2' }] });
    const onToolResult = await loadExtension();

    const read = await onToolResult(result('read', 'pw: hunter2', { path: '@secrets/.env' }), { cwd: dir });
    expect(read?.content[0]!.text).toBe('pw: h******');

    const fullOutputPath = join(dir, 'pi-bash-legacy.log');
    await onToolResult(result('bash', 'pw: hunter2', { command: 'cat secrets/.env' }, { fullOutputPath }), {
      cwd: dir,
    });
    const savedRead = await onToolResult(result('read', 'pw: hunter2', { path: `@${fullOutputPath}` }), { cwd: '/' });
    expect(savedRead?.content[0]!.text).toBe('pw: h******');
  });

  it('preserves leading whitespace in directory names when resolving absolute globs', async () => {
    writeConfig({ patterns: [{ filePattern: join(dir, ' secrets/**'), cloakPattern: 'hunter2' }] });
    const onToolResult = await loadExtension();

    const read = await onToolResult(result('read', 'pw: hunter2', { path: ' secrets/key' }), { cwd: dir });
    expect(read?.content[0]!.text).toBe('pw: h******');
  });

  it('matches @-prefixed shell file arguments (e.g. curl -w @.env) and preserves them for saved shell output', async () => {
    writeConfig({ patterns: [envRule] });
    const onToolResult = await loadExtension();
    const fullOutputPath = join(dir, 'pi-bash-curl.log');

    const bash = await onToolResult(
      result(
        'bash',
        'API_KEY=sk-abc123',
        { command: 'curl -s -o /dev/null -w @.env file:///dev/null' },
        { fullOutputPath },
      ),
      { cwd: dir },
    );
    expect(bash?.content[0]!.text).toBe('API_KEY=*********');

    const savedRead = await onToolResult(result('read', 'API_KEY=sk-abc123', { path: fullOutputPath }), { cwd: '/' });
    expect(savedRead?.content[0]!.text).toBe('API_KEY=*********');
  });

  it('resolves Unicode-space fallback spellings for read rules and saved output, while keeping existing lookalikes distinct', async () => {
    const plainDir = join(dir, 'private keys');
    const nbspDir = join(dir, 'private\u00A0keys');
    const outPlainDir = join(dir, 'temp out');
    const outNbspDir = join(dir, 'temp\u00A0out');
    mkdirSync(plainDir, { recursive: true });
    mkdirSync(outPlainDir, { recursive: true });
    writeFileSync(join(plainDir, 'token'), 'SECRET=hunter2');
    try {
      writeConfig({ patterns: [envRule, { filePattern: 'private keys/**', cloakPattern: 'hunter2' }] });
      const onToolResult = await loadExtension();

      // Absent nbsp spelling falls back to existing plain-space file, so the rule masks it.
      const fallback = await onToolResult(result('read', 'SECRET=hunter2', { path: 'private\u00A0keys/token' }), {
        cwd: dir,
      });
      expect(fallback?.content[0]!.text).toBe('SECRET=h******');

      // Saved output lookup also follows the fallback spelling (`out.log` only masks via saved `.env` provenance).
      const savedPlain = join(outPlainDir, 'out.log');
      writeFileSync(savedPlain, 'API_KEY=sk-abc123');
      await onToolResult(result('bash', 'API_KEY=sk-abc123', { command: 'cat .env' }, { fullOutputPath: savedPlain }), {
        cwd: dir,
      });
      const savedFallback = await onToolResult(
        result('read', 'API_KEY=sk-abc123', { path: join(outNbspDir, 'out.log') }),
        { cwd: '/' },
      );
      expect(savedFallback?.content[0]!.text).toBe('API_KEY=*********');

      // When the literal nbsp file also exists on Pi 1.11+, Pi opens the literal file, not the plain-space one.
      mkdirSync(nbspDir, { recursive: true });
      writeFileSync(join(nbspDir, 'token'), 'SECRET=hunter2');
      const literal = await onToolResult(result('read', 'SECRET=hunter2', { path: 'private\u00A0keys/token' }), {
        cwd: dir,
      });
      expect(literal).toBeUndefined();
    } finally {
      rmSync(plainDir, { recursive: true, force: true });
      rmSync(nbspDir, { recursive: true, force: true });
      rmSync(outPlainDir, { recursive: true, force: true });
    }
  });

  it('preserves literal @-prefixed shell filenames even on legacy Pi < 1.11 hosts', async () => {
    hostVersion = '1.8.0';
    writeConfig({ patterns: [{ filePattern: '@secrets/**', cloakPattern: 'hunter2' }] });
    const onToolResult = await loadExtension();
    const bash = await onToolResult(result('bash', 'pw: hunter2', { command: 'cat @secrets/key' }), { cwd: dir });
    expect(bash?.content[0]!.text).toBe('pw: h******');
  });

  it('matches parent-relative rules (../secrets/**) for grep and legacy @-prefixed reads', async () => {
    const workDir = join(dir, 'work');
    mkdirSync(workDir, { recursive: true });
    try {
      writeConfig({ patterns: [{ filePattern: '../secrets/**', cloakPattern: 'hunter2' }] });
      const onToolResult = await loadExtension();

      const grep = await onToolResult(
        result('grep', 'app.env:1: pw: hunter2', { pattern: 'hunter2', path: '../secrets' }),
        { cwd: workDir },
      );
      expect(grep?.content[0]!.text).toBe('app.env:1: pw: h******');

      hostVersion = '1.8.0';
      const legacyRead = await onToolResult(result('read', 'pw: hunter2', { path: '@../secrets/key' }), {
        cwd: workDir,
      });
      expect(legacyRead?.content[0]!.text).toBe('pw: h******');
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('keeps requested raw spelling alongside resolved fallback so rules on either spelling match', async () => {
    const curlyDir = join(dir, 'it\u2019s');
    mkdirSync(curlyDir, { recursive: true });
    writeFileSync(join(curlyDir, 'key'), 'pw: hunter2');
    try {
      writeConfig({ patterns: [{ filePattern: "it's/**", cloakPattern: 'hunter2' }] });
      const onToolResult = await loadExtension();

      const read = await onToolResult(result('read', 'pw: hunter2', { path: "it's/key" }), { cwd: dir });
      expect(read?.content[0]!.text).toBe('pw: h******');
    } finally {
      rmSync(curlyDir, { recursive: true, force: true });
    }
  });

  it('inherits saved shell-output rules when grep targets the log by exact filename glob', async () => {
    writeConfig({ patterns: [envRule] });
    const onToolResult = await loadExtension();
    const fullOutputPath = join(dir, 'pi-bash-grep.log');
    await onToolResult(result('bash', 'API_KEY=sk-abc123', { command: 'cat .env' }, { fullOutputPath }), { cwd: dir });

    const grep = await onToolResult(
      result('grep', 'pi-bash-grep.log:1: API_KEY=sk-abc123', { pattern: 'API_KEY', glob: 'pi-bash-grep.log' }),
      { cwd: dir },
    );
    expect(grep?.content[0]!.text).toBe('pi-bash-grep.log:1: API_KEY=*********');
  });

  it('inherits saved shell-output rules when grep passes a separate search directory and exact filename glob', async () => {
    writeConfig({ patterns: [envRule] });
    const onToolResult = await loadExtension();
    const fullOutputPath = join(dir, 'pi-bash-crossdir.log');
    await onToolResult(result('bash', 'API_KEY=sk-abc123', { command: 'cat .env' }, { fullOutputPath }), { cwd: dir });

    const grep = await onToolResult(
      result('grep', 'pi-bash-crossdir.log:1: API_KEY=sk-abc123', {
        pattern: 'API_KEY',
        path: dir,
        glob: 'pi-bash-crossdir.log',
      }),
      { cwd: '/' },
    );
    expect(grep?.content[0]!.text).toBe('pi-bash-crossdir.log:1: API_KEY=*********');
  });

  it('joins grep result filenames against both requested and resolved fallback directories', async () => {
    const curlyDir = join(dir, 'it\u2019s');
    mkdirSync(curlyDir, { recursive: true });
    writeFileSync(join(curlyDir, 'key'), 'pw: hunter2');
    try {
      writeConfig({ patterns: [{ filePattern: "it's/key", cloakPattern: 'hunter2' }] });
      const onToolResult = await loadExtension();

      const grep = await onToolResult(result('grep', 'key:1: pw: hunter2', { pattern: 'hunter2', path: "it's" }), {
        cwd: dir,
      });
      expect(grep?.content[0]!.text).toBe('key:1: pw: h******');
    } finally {
      rmSync(curlyDir, { recursive: true, force: true });
    }
  });

  it('fails closed when the config file exists but cannot be parsed', async () => {
    writeConfig('{ not json');
    const onToolResult = await loadExtension();

    for (const toolName of ['read', 'bash', 'grep']) {
      const out = await onToolResult(result(toolName, 'API_KEY=sk-abc123', { path: '.env' }), { cwd: dir });
      expect(out?.content).toHaveLength(1);
      expect(out?.content[0]!.text).toMatch(
        /^\[pi-cloak: \w+ output withheld because the cloak config could not be loaded/,
      );
      expect(out?.content[0]!.text).not.toContain('sk-abc123');
    }
  });

  it('passes output through when there is no config file', async () => {
    const onToolResult = await loadExtension();
    expect(await onToolResult(result('bash', 'API_KEY=sk-abc123'), { cwd: dir })).toBeUndefined();
  });
});

describe('loadState', () => {
  it('skips and reports an invalid rule while keeping the others', () => {
    const state = loadState(writeConfig({ patterns: [{ filePattern: '**/*', cloakPattern: '(' }, envRule] }));
    expect(state.rules).toHaveLength(1);
    expect(state.failClosed).toBeUndefined();
    expect(state.error).toContain('skipped rule #1');
    expect(cloakText('API_KEY=x', '.env', dir, state)).toBe('API_KEY=*');
  });

  it('fails closed on a parse error but not on a missing file', () => {
    expect(loadState(writeConfig('{')).failClosed).toBe(true);
    const missing = loadState(join(dir, 'missing.json'));
    expect(missing.failClosed).toBeUndefined();
    expect(missing.rules).toEqual([]);
  });
});

describe('cloakText', () => {
  it('matches multi-line secrets such as PEM blocks', () => {
    const state = loadState(
      writeConfig({
        patterns: [
          { filePattern: '**/*', cloakPattern: { pattern: '-----BEGIN [A-Z ]+-----[\\s\\S]*?-----END [A-Z ]+-----' } },
        ],
      }),
    );
    const pem = '-----BEGIN PRIVATE KEY-----\nMIIEv\nQIBADAN\n-----END PRIVATE KEY-----';
    const out = cloakText(`key:\n${pem}\ndone`, 'id.pem', dir, state);
    expect(out).toBe(`key:\n-${'*'.repeat(pem.length - 1)}\ndone`);
  });

  it('keeps per-line ^/$ anchoring and CRLF line endings', () => {
    const state = loadState(writeConfig({ patterns: [envRule] }));
    expect(cloakText('# c\r\nA=1\r\nB=22\r\n', '.env', dir, state)).toBe('# c\r\nA=*\r\nB=**\r\n');
  });

  it('applies active Pi host read-path normalization for direct cloakText callers', () => {
    const state = loadState(
      writeConfig({
        patterns: [
          { filePattern: 'secrets/**', cloakPattern: 'hunter2' },
          { filePattern: '@secrets/**', cloakPattern: 'topsecret' },
        ],
      }),
    );
    hostVersion = '1.11.0';
    expect(cloakText('pw: hunter2 / topsecret', '@secrets/key', dir, state)).toBe('pw: hunter2 / t********');

    hostVersion = '1.8.0';
    expect(cloakText('pw: hunter2 / topsecret', '@secrets/key', dir, state)).toBe('pw: h****** / topsecret');
  });

  it('preserves raw path spellings for direct cloakText callers (e.g. config/./secrets.json)', () => {
    const state = loadState(
      writeConfig({ patterns: [{ filePattern: 'config/./secrets.json', cloakPattern: 'hunter2' }] }),
    );
    expect(cloakText('pw: hunter2', 'config/./secrets.json', dir, state)).toBe('pw: h******');
  });

  it('normalizes legacy search paths for direct cloakGrepText callers and tolerates malformed file URLs', () => {
    const state = loadState(
      writeConfig({
        patterns: [
          { filePattern: 'secrets/**', cloakPattern: 'hunter2' },
          { filePattern: 'ignored', cloakPattern: 'globalSecret', global: true },
        ],
      }),
    );
    hostVersion = '1.8.0';
    expect(cloakGrepText('key:1: pw: hunter2', [], '@secrets', dir, state)).toBe('key:1: pw: h******');
    expect(cloakText('val: globalSecret', 'file:///tmp/%ZZ', dir, state)).toBe('val: g***********');

    const disabled = loadState(writeConfig({ enabled: false, patterns: [envRule] }));
    expect(cloakText('API_KEY=sk-123', 'file:///tmp/%ZZ', dir, disabled)).toBe('API_KEY=sk-123');
  });

  it('with tryAllPatterns=false, stops at the first changing pattern per line', () => {
    const state = loadState(
      writeConfig({
        tryAllPatterns: false,
        patterns: [{ filePattern: '**/*', cloakPattern: ['aaa', 'bbb'] }],
      }),
    );
    expect(cloakText('aaa bbb\nbbb', 'f', dir, state)).toBe('a** bbb\nb**');
  });
});
