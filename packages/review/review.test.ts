import { describe, expect, it } from 'vitest';
import { review } from './review.js';
import type { Host, Lens, Result, RunRequest } from './types.js';

const A = `diff --git a/src/a.ts b/src/a.ts
index 1111111..2222222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -10,2 +10,3 @@
 const a = 1;
+const b = 2;
 return a;
`;

const B = `diff --git a/src/b.ts b/src/b.ts
index 3333333..4444444 100644
--- a/src/b.ts
+++ b/src/b.ts
@@ -1 +1,2 @@
 export const x = 1;
+export const y = 2;
`;

const p1 = (path: string, line: number, title = 'Breaks the caller'): object => ({
  priority: 'P1',
  path,
  line,
  title,
  why: 'read the caller',
});

/** A host whose model answers by lens name: an object is sent as JSON, a string as is, an Error is thrown. */
function fake(
  replies: Record<string, unknown>,
  base: Record<string, string> = {},
): { host: Host; calls: RunRequest[] } {
  const calls: RunRequest[] = [];
  const host: Host = {
    tools: ['read'],
    readBase: async (path) => base[path],
    run: async (request) => {
      calls.push(request);
      const reply = replies[request.lens] ?? { findings: [] };
      if (reply instanceof Error) throw reply;
      return { text: typeof reply === 'string' ? reply : JSON.stringify(reply), usage: { tokens: 100, usd: 0.01 } };
    },
  };
  return { host, calls };
}

describe('review', () => {
  it('scores a clean change 5 and says what it covered', async () => {
    const { host, calls } = fake({});
    const result = await review({ diff: A + B, head: 'abc' }, host);
    expect(result).toMatchObject({
      version: 1,
      head: 'abc',
      score: 5,
      findings: [],
      dropped: [],
      coverage: { files: 2, reviewed: 2, cached: 0, failed: [] },
      tools: ['read'],
      usage: { runs: 1, tokens: 100, usd: 0.01 },
    });
    expect(result.files.map((file) => file.path)).toEqual(['src/a.ts', 'src/b.ts']);
    expect(calls.map((call) => call.lens)).toEqual(['general']);
    expect(calls[0]?.prompt).toContain('+const b = 2;');
    expect(calls[0]?.prompt).toContain('read-only tools: read');
  });

  it('keeps a blocker the second look confirms', async () => {
    const { host, calls } = fake({
      general: { findings: [p1('src/a.ts', 11)] },
      verify: { verdicts: [{ n: 1, keep: true, why: 'lines 10-12 prove it' }] },
    });
    const result = await review({ diff: A + B, head: 'abc' }, host);
    expect(result.score).toBe(3);
    expect(result.findings).toMatchObject([
      { priority: 'P1', path: 'src/a.ts', line: 11, check: 'lines 10-12 prove it' },
    ]);
    expect(result.findings[0]).not.toHaveProperty('was');
    expect(calls.map((call) => call.lens)).toEqual(['general', 'verify']);
    expect(calls[1]?.prompt).toContain('1. [P1] src/a.ts:11 Breaks the caller');
  });

  it('downgrades a blocker the second look rejects, and one it gives no verdict on', async () => {
    const { host } = fake({
      general: '```json\n' + JSON.stringify({ findings: [p1('src/a.ts', 11), p1('src/b.ts', 2)] }) + '\n```',
      verify: { verdicts: [{ n: 1, keep: false, why: 'a matter of taste' }] },
    });
    const result = await review({ diff: A + B, head: 'abc' }, host);
    expect(result.findings).toMatchObject([
      { priority: 'P2', was: 'P1', path: 'src/a.ts', check: 'a matter of taste' },
      { priority: 'P2', was: 'P1', path: 'src/b.ts', check: 'the second look gave no verdict' },
    ]);
    expect(result.score).toBe(4);
  });

  it('sets aside findings that do not point at a changed line, without asking for a second look', async () => {
    const { host, calls } = fake({
      general: { findings: [p1('src/a.ts', 500), p1('src/other.ts', 1), { priority: 'P9', line: 'x' }, 'junk'] },
    });
    const result = await review({ diff: A + B, head: 'abc' }, host);
    expect(result.findings).toEqual([]);
    expect(result.dropped.map((entry) => entry.reason)).toEqual([
      'line 500 is not at a changed line',
      'not a file under review in this change',
      'not a file under review in this change',
    ]);
    expect(result.dropped[2]?.finding).toMatchObject({ priority: 'P2', path: '', line: 0, title: '(untitled)' });
    expect(result.score).toBe(5);
    expect(calls.map((call) => call.lens)).toEqual(['general']);
  });

  it('counts one finding for a line two lenses both report', async () => {
    const lenses: Lens[] = [
      { name: 'general', instructions: 'Find bugs.' },
      { name: 'security', instructions: 'Find holes.' },
    ];
    const { host, calls } = fake({
      general: { findings: [{ ...p1('src/a.ts', 11), priority: 'P2' }] },
      security: { findings: [p1('b/src/a.ts', 11, 'Leaks the token')] },
      verify: { verdicts: [{ n: 1, keep: true, why: 'proved' }] },
    });
    const result = await review({ diff: A, head: 'abc', lenses }, host);
    expect(result.findings).toMatchObject([
      { priority: 'P1', path: 'src/a.ts', title: 'Leaks the token', lens: 'security' },
    ]);
    // The report that lost the line may be a different problem, so it is kept where a reader can find it.
    expect(result.dropped).toMatchObject([
      { reason: 'another finding is at the same line', finding: { lens: 'general', priority: 'P2' } },
    ]);
    expect(calls.filter((call) => call.lens === 'security')[0]?.prompt).toContain('Find holes.');
  });

  it('never scores above 3 when a lens throws or answers with something else', async () => {
    const thrown = await review({ diff: A, head: 'abc' }, fake({ general: new Error('timed out') }).host);
    expect(thrown).toMatchObject({
      score: 3,
      files: [],
      coverage: { files: 1, reviewed: 0, failed: [{ lens: 'general', error: 'timed out' }] },
    });
    const prose = await review({ diff: A, head: 'abc' }, fake({ general: 'Looks good to me.' }).host);
    expect(prose.coverage.failed).toEqual([{ lens: 'general', error: 'the reply was not the JSON asked for' }]);
    expect(prose.score).toBe(3);
  });

  it('treats a findings list of nothing but junk as a failed reply, not a clean review', async () => {
    const result = await review({ diff: A, head: 'abc' }, fake({ general: { findings: [null, 'x'] } }).host);
    expect(result).toMatchObject({ score: 3, files: [], coverage: { reviewed: 0 } });
    expect(result.coverage.failed).toEqual([{ lens: 'general', error: 'the reply was not the JSON asked for' }]);
  });

  it('treats a reply where nothing names a file and a line as failed, and keeps what is placed in a mixed one', async () => {
    const empty = await review({ diff: A, head: 'abc' }, fake({ general: { findings: [{}] } }).host);
    expect(empty).toMatchObject({ score: 3, files: [] });
    expect(empty.coverage.failed).toEqual([{ lens: 'general', error: 'the reply was not the JSON asked for' }]);

    const note = { ...p1('src/a.ts', 11, 'Unused constant'), priority: 'P2' };
    const mixed = await review({ diff: A, head: 'abc' }, fake({ general: { findings: [{}, note] } }).host);
    expect(mixed.coverage.failed).toEqual([]);
    expect(mixed.findings).toHaveLength(1);
    expect(mixed.dropped).toHaveLength(1);
  });

  it('does not round a malformed line into a real one', async () => {
    const at = (line: unknown): object => ({ ...p1('src/a.ts', 0), priority: 'P2', line });
    const { host } = fake({ general: { findings: [at(11.5), at('11oops'), at('12'), at(11)] } });
    const result = await review({ diff: A, head: 'abc' }, host);
    expect(result.findings.map((finding) => finding.line)).toEqual([11, 12]);
    expect(result.dropped.map((entry) => entry.reason)).toEqual([
      'line 11.5 is not at a changed line',
      'line 0 is not at a changed line',
    ]);
  });

  it('counts a finding once when two units report it', async () => {
    const note = { ...p1('src/a.ts', 11, 'Unused constant'), priority: 'P2' };
    const twoUnits = fake({ general: { findings: [note] } });
    const result = await review({ diff: A + B, head: 'one', unitChars: 10 }, twoUnits.host);
    expect(twoUnits.calls).toHaveLength(2);
    expect(result.findings).toHaveLength(1);
    expect(result.score).toBe(5);
  });

  it('works with a host written as a class', async () => {
    class ClassHost implements Host {
      tools = ['read'] as const;
      #base: Record<string, string> = { '.greptile/rules.md': 'From a class.' };
      prompts: string[] = [];
      async readBase(path: string): Promise<string | undefined> {
        return this.#base[path];
      }
      async run(request: RunRequest): Promise<{ text: string }> {
        this.prompts.push(request.prompt);
        return { text: '{"findings":[]}' };
      }
    }
    const host = new ClassHost();
    await expect(review({ diff: A, head: 'abc' }, host)).resolves.toMatchObject({ score: 5 });
    expect(host.prompts[0]).toContain('From a class.');
  });

  it('leaves a blocker standing, and the file to be reviewed again, when the second look fails', async () => {
    const { host } = fake({ general: { findings: [p1('src/a.ts', 11)] }, verify: new Error('overloaded') });
    const result = await review({ diff: A, head: 'abc' }, host);
    expect(result.findings).toMatchObject([{ priority: 'P1' }]);
    expect(result.findings[0]).not.toHaveProperty('check');
    expect(result).toMatchObject({
      score: 3,
      files: [],
      coverage: { failed: [{ lens: 'verify', error: 'overloaded' }] },
    });
  });

  it('reviews only what changed since the prior result and carries the rest over', async () => {
    const first = await review({ diff: A + B, head: 'one' }, fake({}).host);

    const note = { ...p1('src/a.ts', 11, 'Unused constant'), priority: 'P2' };
    const { host, calls } = fake({ general: { findings: [note] } });
    const edited = A.replace('const b = 2', 'const b = 3') + B;
    const second = await review({ diff: edited, head: 'two', prior: first }, host);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.prompt).toContain('const b = 3');
    expect(calls[0]?.prompt).not.toContain('export const y = 2');
    expect(second.coverage).toMatchObject({ files: 2, reviewed: 1, cached: 1 });
    expect(second.findings).toMatchObject([{ path: 'src/a.ts', title: 'Unused constant' }]);
    expect(second.files).toHaveLength(2);

    // Nothing moved, so nothing runs and the finding is carried over.
    const third = await review({ diff: edited, head: 'two', prior: second }, host);
    expect(calls).toHaveLength(1);
    expect(third.coverage).toMatchObject({ reviewed: 0, cached: 2 });
    expect(third.findings).toEqual(second.findings);
  });

  describe('a file with findings, once another file moves', () => {
    const blocker = {
      general: { findings: [p1('src/a.ts', 11)] },
      verify: { verdicts: [{ n: 1, keep: true, why: 'lines 10-12 prove it' }] },
    };
    const before = (): Promise<Result> => review({ diff: A + B, head: 'one' }, fake(blocker).host);
    const moved = A + B.replace('y = 2', 'y = 3');

    it('is reviewed again, so a fix made in the other file clears its finding', async () => {
      const first = await before();
      expect(first.score).toBe(3);

      const { host, calls } = fake({});
      const second = await review({ diff: moved, head: 'two', prior: first }, host);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.prompt).toContain('const b = 2');
      expect(calls[0]?.prompt).toContain('1. [P1] src/a.ts:11 Breaks the caller');
      expect(second).toMatchObject({ score: 5, findings: [], coverage: { reviewed: 2, cached: 0 } });
      expect(second.dropped).toMatchObject([
        { finding: { path: 'src/a.ts', line: 11 }, reason: 'not reported again after the change moved' },
      ]);
    });

    it('keeps the finding when the reviewer reports it again', async () => {
      const second = await review({ diff: moved, head: 'two', prior: await before() }, fake(blocker).host);
      expect(second).toMatchObject({
        score: 3,
        findings: [{ priority: 'P1', path: 'src/a.ts', line: 11 }],
        dropped: [],
      });
    });

    it('keeps the finding when the pass that would check it again fails', async () => {
      const first = await before();
      const second = await review(
        { diff: moved, head: 'two', prior: first },
        fake({ general: new Error('overloaded'), verify: blocker.verify }).host,
      );
      expect(second).toMatchObject({ score: 3, findings: [{ priority: 'P1', path: 'src/a.ts', line: 11 }], files: [] });
      // The caller's prior result is not edited.
      expect(first.findings[0]).toMatchObject({ priority: 'P1', check: 'lines 10-12 prove it' });
    });
  });

  it('reviews a file again when its rules, the lenses or the tools changed, even if its hunks did not', async () => {
    const first = await review({ diff: A, head: 'one' }, fake({}).host);
    const again = async (change: (host: Host) => Host, lenses?: Lens[]): Promise<number> => {
      const { host, calls } = fake({});
      await review({ diff: A, head: 'two', prior: first, ...(lenses ? { lenses } : {}) }, change(host));
      return calls.length;
    };
    expect(await again((host) => host)).toBe(0);
    expect(await again((host) => ({ ...host, tools: ['read', 'grep'] }))).toBe(1);
    expect(await again((host) => host, [{ name: 'security', instructions: 'Find holes.' }])).toBe(1);
    const withRule = JSON.stringify({ rules: [{ id: 'new', rule: 'A new rule.' }] });
    expect(
      await again((host) => ({
        ...host,
        readBase: async (path) => (path === '.greptile/config.json' ? withRule : undefined),
      })),
    ).toBe(1);
  });

  it('refuses a diff with no files instead of scoring it clean', async () => {
    await expect(review({ diff: '', head: 'abc' }, fake({}).host)).rejects.toThrow('the diff has no files to review');
  });

  it('scores a change 5 when every file in it is ignored, and says it covered none', async () => {
    const { host, calls } = fake({}, { '.greptile/config.json': JSON.stringify({ ignorePatterns: 'src/**' }) });
    const result = await review({ diff: A + B, head: 'abc' }, host);
    expect(result).toMatchObject({ score: 5, coverage: { files: 0, reviewed: 0, cached: 0 } });
    expect(calls).toHaveLength(0);
  });

  it('puts the rules that apply in the prompt, and leaves ignored files and skipped rules out', async () => {
    const config = {
      ignorePatterns: 'src/b.ts',
      rules: [
        { id: 'only-a', rule: 'Rule for a.', severity: 'high', scope: ['src/a.ts'] },
        { id: 'lint-owned', rule: 'A linter already checks this.' },
        { id: 'docs-only', rule: 'Rule for docs.', scope: ['docs/**'] },
      ],
    };
    const { host, calls } = fake(
      {},
      {
        '.greptile/config.json': JSON.stringify(config),
        '.greptile/rules.md': 'Prefer small functions.',
        '.greptile/files.json': JSON.stringify({ files: [{ path: 'AGENTS.md', description: 'Dev guide' }] }),
      },
    );
    const result = await review({ diff: A + B, head: 'abc', skipRules: ['lint-owned'] }, host);
    const prompt = calls[0]?.prompt ?? '';
    expect(prompt).toContain('- [only-a] (high) Rule for a.');
    expect(prompt).toContain('Prefer small functions.');
    expect(prompt).toContain('- AGENTS.md: Dev guide');
    expect(prompt).not.toContain('lint-owned');
    expect(prompt).not.toContain('docs-only');
    expect(prompt).not.toContain('export const y = 2');
    expect(result.coverage.files).toBe(1);
  });

  it('keeps both texts when two folders give the same rule id different wording', async () => {
    const WEB = A.replaceAll('src/a.ts', 'web/a.ts');
    const API = B.replaceAll('src/b.ts', 'api/b.ts');
    const { host, calls } = fake(
      {},
      {
        'web/.greptile/config.json': JSON.stringify({ rules: [{ id: 'checks', rule: 'Web wording.' }] }),
        'api/.greptile/config.json': JSON.stringify({ rules: [{ id: 'checks', rule: 'API wording.' }] }),
      },
    );
    await review({ diff: WEB + API, head: 'abc' }, host);
    expect(calls[0]?.prompt).toContain('- [checks] Web wording. (applies to: web/a.ts)');
    expect(calls[0]?.prompt).toContain('- [checks] API wording. (applies to: api/b.ts)');
  });

  it('sends a diff larger than a unit as one session per group of whole files', async () => {
    const { host, calls } = fake({});
    const result = await review({ diff: A + B, head: 'abc', unitChars: 10 }, host);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.prompt).not.toContain('export const y = 2');
    expect(calls[1]?.prompt).toContain('export const y = 2');
    expect(result.coverage.reviewed).toBe(2);
  });
});
