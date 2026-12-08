import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { main, piReply, realDeps, type Deps, type Session } from './cli.js';

const HEAD = 'a1b2c3d4'.repeat(5);
const BASE = 'b'.repeat(40);

const DIFF = [
  'diff --git a/src/jobs.ts b/src/jobs.ts',
  'index 1111111..2222222 100644',
  '--- a/src/jobs.ts',
  '+++ b/src/jobs.ts',
  '@@ -10,3 +10,4 @@ export function cancel(job) {',
  '   job.state = "cancelled";',
  '+  queue.push(job);',
  '   return job;',
  ' }',
  '',
].join('\n');

const clean = (): string => '{"findings":[]}';
const blocker = (session: Session): string =>
  session.prompt.startsWith('Another reviewer')
    ? '{"verdicts":[{"n":1,"keep":true,"why":"Line 11 pushes it."}]}'
    : '{"findings":[{"priority":"P1","path":"src/jobs.ts","line":11,"title":"Cancelled job is queued again","why":"cancel() pushes the job back."}]}';

interface Fake {
  diff?: string | (() => string);
  files?: Record<string, string>;
  reply?: (session: Session) => string;
  showFails?: string;
  status?: string;
}

function fake(over: Fake = {}) {
  const sessions: Session[] = [];
  const out: string[] = [];
  const git: string[][] = [];
  const deps: Deps = {
    git: async (args) => {
      git.push([...args]);
      if (args[0] === 'rev-parse') return args[1] === '--show-toplevel' ? '/repo\n' : `${HEAD}\n`;
      if (args[0] === 'merge-base') return `${BASE}\n`;
      if (args.includes('diff')) return typeof over.diff === 'function' ? over.diff() : (over.diff ?? DIFF);
      if (args[0] === 'status') return over.status ?? '';
      if (args[0] === 'show') {
        if (over.showFails) throw new Error(`Command failed: git show\n${over.showFails}`);
        const path = (args[1] ?? '').slice(BASE.length + 1);
        const file = over.files?.[path];
        if (file === undefined)
          throw new Error(`Command failed: git show\nfatal: path '${path}' does not exist in '${BASE}'`);
        return file;
      }
      throw new Error(`unexpected git ${args.join(' ')}`);
    },
    session: async (session) => {
      sessions.push(session);
      return { text: (over.reply ?? clean)(session), usage: { tokens: 10, usd: 0.01 } };
    },
    write: (text) => out.push(text),
  };
  return { deps, sessions, out, git };
}

let dir: string | undefined;
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

describe('main', () => {
  it('reviews what is on disk against the merge base', async () => {
    const { deps, sessions, out, git } = fake();
    expect(await main([], deps)).toBe(0);
    expect(git).toContainEqual(['merge-base', 'origin/HEAD', HEAD]);
    // No head in the range: the sessions read files from disk, so the diff is of the working tree.
    expect(git.find((args) => args.includes('diff'))?.at(-1)).toBe(BASE);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({ tools: ['read', 'grep', 'find'], cwd: '/repo', model: undefined });
    expect(sessions[0]?.prompt).toContain('queue.push(job);');
    expect(out[0]).toContain('Confidence  5/5  nothing blocking');
    expect(out[0]).toContain('$0.01');
  });

  it('exits 1 only when the score is under --min-score', async () => {
    const low = fake({ reply: blocker });
    expect(await main(['--min-score', '5'], low.deps)).toBe(1);
    expect(low.out[0]).toContain('Confidence  3/5  1 blocking finding');
    expect(await main(['--min-score', '3'], fake({ reply: blocker }).deps)).toBe(0);
    expect(await main([], fake({ reply: blocker }).deps)).toBe(0);
  });

  it('refuses a --min-score that is not 1 to 5, and a ref that looks like an option', async () => {
    await expect(main(['--min-score', '7'], fake().deps)).rejects.toThrow(
      '--min-score takes a whole number from 1 to 5',
    );
    await expect(main(['--base=--output=/tmp/x'], fake().deps)).rejects.toThrow('is not a ref');
  });

  it('says so when there is nothing to review, without a session', async () => {
    const { deps, sessions, out } = fake({ diff: '\n' });
    expect(await main(['--base', 'main'], deps)).toBe(0);
    expect(sessions).toHaveLength(0);
    expect(out[0]).toBe('nothing to review: no changes against main');
    // A plain line would be read as the result by whatever asked for JSON or a comment.
    for (const format of ['--json', '--comment']) {
      await expect(main([format], fake({ diff: '\n' }).deps)).rejects.toThrow('nothing to review');
    }
  });

  it('marks the head when files have uncommitted changes, and says what git does not track', async () => {
    const status = ' M src/queue.ts\n?? notes.md\n?? scratch/\n';
    const dirty = fake({ status });
    await main(['--json'], dirty.deps);
    expect(JSON.parse(dirty.out[0] ?? '')).toMatchObject({ head: `${HEAD}-dirty` });
    expect(dirty.out).toHaveLength(1);

    const text = fake({ status });
    await main([], text.deps);
    expect(text.out[0]).toContain(`${HEAD.slice(0, 12)}-dirty  `);
    expect(text.out[1]).toBe('not reviewed: 2 new paths git does not track yet (git add to include)');

    const onlyNew = fake({ status: '?? notes.md\n' });
    await main(['--json'], onlyNew.deps);
    expect(JSON.parse(onlyNew.out[0] ?? '')).toMatchObject({ head: HEAD });
  });

  it('says so when files changed while the review ran, and does not keep that result', async () => {
    dir = await mkdtemp(join(tmpdir(), 'pi-review-'));
    const state = join(dir, 'state.json');
    const edited = DIFF.replace('queue.push(job);', 'queue.unshift(job);');
    const during = (): Fake => {
      let asked = 0;
      return { diff: () => (asked++ === 0 ? DIFF : edited) };
    };
    const text = fake(during());
    expect(await main(['--state', state], text.deps)).toBe(0);
    expect(text.out[0]).toContain('Confidence  5/5');
    expect(text.out[1]).toBe(
      'note: files changed while the review ran, so parts of it may be out of date. Run it again.',
    );
    // A later run would carry this result over for a diff it may not have been made from.
    await expect(readFile(state, 'utf8')).rejects.toThrow('ENOENT');

    // A format with no room for the note must not pass the result off as current.
    const json = fake(during());
    await expect(main(['--json'], json.deps)).rejects.toThrow('files changed while the review ran');
    expect(json.out).toHaveLength(0);
  });

  it('fails, and keeps the last result, when no session could run', async () => {
    dir = await mkdtemp(join(tmpdir(), 'pi-review-'));
    const state = join(dir, 'state.json');
    const down = fake({
      reply: () => {
        throw new Error('pi is not signed in');
      },
    });
    await expect(main(['--state', state, '--min-score', '3'], down.deps)).rejects.toThrow(
      'no review ran: pi is not signed in',
    );
    expect(down.out).toHaveLength(0);
    await expect(readFile(state, 'utf8')).rejects.toThrow('ENOENT');
  });

  it('passes the model and thinking level on, and can run without tools', async () => {
    const { deps, sessions } = fake();
    await main(['--model', 'some/model', '--thinking', 'high', '--no-tools'], deps);
    expect(sessions[0]).toMatchObject({ model: 'some/model', thinking: 'high', tools: [] });
    expect(sessions[0]?.prompt).toContain('You have no tools.');
  });

  it('prints a pull request comment or the result as JSON', async () => {
    const comment = fake();
    await main(['--comment'], comment.deps);
    expect(comment.out[0]).toMatch(/^## Confidence Score: 5\/5\n<sub>Last reviewed commit: a1b2c3d4/);
    const json = fake();
    await main(['--json'], json.deps);
    expect(JSON.parse(json.out[0] ?? '')).toMatchObject({ version: 1, head: HEAD, score: 5 });
  });

  it('reads rules from the merge base', async () => {
    const config = JSON.stringify({
      rules: [{ id: 'no-requeue', rule: 'A cancelled job must never be queued again.' }],
    });
    const { deps, sessions, git } = fake({ files: { '.greptile/config.json': config } });
    await main([], deps);
    expect(git).toContainEqual(['show', `${BASE}:.greptile/config.json`]);
    expect(sessions[0]?.prompt).toContain('A cancelled job must never be queued again.');
  });

  it('stops when git fails for any reason other than a missing file', async () => {
    const { deps, sessions } = fake({ showFails: 'fatal: bad object bbbb' });
    await expect(main([], deps)).rejects.toThrow('bad object');
    expect(sessions).toHaveLength(0);
  });

  it('keeps the result in --state and reviews only what moved the next time', async () => {
    dir = await mkdtemp(join(tmpdir(), 'pi-review-'));
    const state = join(dir, 'state.json');
    const first = fake({ reply: blocker });
    await main(['--state', state], first.deps);
    expect(first.sessions).toHaveLength(2);
    expect(JSON.parse(await readFile(state, 'utf8'))).toMatchObject({ version: 1, score: 3 });

    const second = fake({ reply: blocker });
    await main(['--state', state, '--json'], second.deps);
    expect(second.sessions).toHaveLength(0);
    expect(JSON.parse(second.out[0] ?? '')).toMatchObject({ score: 3, coverage: { cached: 1, reviewed: 0 } });
  });
});

describe('piReply', () => {
  const line = (message: object): string => JSON.stringify({ type: 'message_end', message });
  const usage = (totalTokens: number, total: number) => ({ totalTokens, cost: { total } });

  it('takes the last assistant text and adds up what every turn used', () => {
    const stdout = [
      '{"type":"session","id":"x"}',
      line({ role: 'user', content: [{ type: 'text', text: 'the prompt' }] }),
      line({ role: 'assistant', content: [{ type: 'toolCall', name: 'read' }], usage: usage(100, 0.01) }),
      line({ role: 'assistant', content: [{ type: 'text', text: '{"findings":[]}' }], usage: usage(50, 0.02) }),
      'not json',
    ].join('\n');
    expect(piReply(stdout)).toEqual({ text: '{"findings":[]}', usage: { tokens: 150, usd: 0.03 } });
  });

  it('takes the reply that follows an error pi retried', () => {
    const failed = { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'overloaded' };
    const fine = { role: 'assistant', content: [{ type: 'text', text: '{"findings":[]}' }], stopReason: 'stop' };
    const stream = (...messages: object[]): string =>
      messages.map((message) => JSON.stringify({ type: 'message_end', message })).join('\n');
    expect(piReply(stream(failed, fine)).text).toBe('{"findings":[]}');
    // An error with nothing after it is still the outcome, whatever was said before it.
    expect(() => piReply(stream(fine, failed))).toThrow('overloaded');
  });

  it('fails when the model call failed or said nothing', () => {
    expect(() =>
      piReply(line({ role: 'assistant', content: [], stopReason: 'error', errorMessage: 'rate limited' })),
    ).toThrow('rate limited');
    expect(() => piReply(line({ role: 'user', content: [{ type: 'text', text: 'hi' }] }))).toThrow('pi gave no reply');
  });
});

// These two run the real git and a real child process, which the fakes above stand in for everywhere else.
describe.skipIf(process.platform === 'win32')('realDeps', () => {
  it('gets the whole change with a/ b/ paths, whatever the git config says about diffs', async () => {
    dir = await mkdtemp(join(tmpdir(), 'pi-review-'));
    const git = (...args: string[]): string => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
    git('init', '-q');
    await mkdir(join(dir, 'sub'));
    await writeFile(join(dir, 'root.txt'), 'one\n');
    await writeFile(join(dir, 'sub', 'inner.txt'), 'one\n');
    git('add', '.');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'base');
    // Each of these changes what `git diff` prints: only the current directory, no prefixes, c/ and w/ prefixes.
    for (const key of ['diff.relative', 'diff.noprefix', 'diff.mnemonicPrefix']) git('config', key, 'true');
    await writeFile(join(dir, 'root.txt'), 'two\n');
    await writeFile(join(dir, 'sub', 'inner.txt'), 'two\n');

    const prompts: string[] = [];
    const out: string[] = [];
    await main(['--base', 'HEAD', '--json'], {
      ...realDeps(join(dir, 'sub')),
      session: async ({ prompt }) => {
        prompts.push(prompt);
        return { text: '{"findings":[]}' };
      },
      write: (text) => out.push(text),
    });
    expect(prompts[0]).toContain('diff --git a/root.txt b/root.txt');
    expect(prompts[0]).toContain('diff --git a/sub/inner.txt b/sub/inner.txt');
    const result = JSON.parse(out[0] ?? '') as { head: string; files: { path: string }[] };
    expect(result.files.map((file) => file.path).sort()).toEqual(['root.txt', 'sub/inner.txt']);
    expect(result.head).toMatch(/^[0-9a-f]{40}-dirty$/);
  });

  it('starts pi with read-only tools and nothing loaded, and reads a reply split in the middle of a character', async () => {
    dir = await mkdtemp(join(tmpdir(), 'pi-review-'));
    // A stand-in for pi: it answers with its own arguments and the prompt, in two writes that split the é.
    const stub = `#!/usr/bin/env node
let prompt = '';
process.stdin.on('data', (chunk) => (prompt += chunk));
process.stdin.on('end', () => {
  const text = 'h\\u00e9llo|' + process.argv.slice(2).join(' ') + '|' + prompt;
  const message = { role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop' };
  const line = Buffer.from(JSON.stringify({ type: 'message_end', message }) + '\\n');
  const at = line.indexOf(0xc3) + 1;
  process.stdout.write(line.subarray(0, at));
  setTimeout(() => process.stdout.write(line.subarray(at)), 60);
});
`;
    await writeFile(join(dir, 'pi'), stub);
    await chmod(join(dir, 'pi'), 0o755);
    const path = process.env['PATH'];
    process.env['PATH'] = `${dir}:${path}`;
    try {
      const reply = await realDeps(dir).session({
        prompt: 'the prompt',
        tools: ['read', 'grep'],
        cwd: dir,
        model: 'some/model',
        thinking: undefined,
      });
      expect(reply.text).toBe(
        'h\u00e9llo|-p --mode json --no-session --no-extensions --no-skills --no-prompt-templates --no-context-files --no-mcp --no-approve --tools read,grep --model some/model|the prompt',
      );
    } finally {
      process.env['PATH'] = path;
    }
  });
});
