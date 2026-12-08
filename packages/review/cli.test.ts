import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { main, piReply, type Deps, type Session } from './cli.js';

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
  diff?: string;
  files?: Record<string, string>;
  reply?: (session: Session) => string;
  showFails?: string;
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
      if (args.includes('diff')) return over.diff ?? DIFF;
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
  it('reviews the change between the merge base and the head', async () => {
    const { deps, sessions, out, git } = fake();
    expect(await main([], deps)).toBe(0);
    expect(git).toContainEqual(['merge-base', 'origin/HEAD', HEAD]);
    expect(git).toContainEqual([
      '-c',
      'core.quotePath=false',
      'diff',
      '--no-color',
      '--no-ext-diff',
      `${BASE}..${HEAD}`,
    ]);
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
    expect(out[0]).toBe('nothing to review: no changes between main and HEAD');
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

  it('fails when the model call failed or said nothing', () => {
    expect(() =>
      piReply(line({ role: 'assistant', content: [], stopReason: 'error', errorMessage: 'rate limited' })),
    ).toThrow('rate limited');
    expect(() => piReply(line({ role: 'user', content: [{ type: 'text', text: 'hi' }] }))).toThrow('pi gave no reply');
  });
});
