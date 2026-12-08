import { describe, expect, it } from 'vitest';
import { toComment, toText } from './format.js';
import type { Finding, Result } from './types.js';

const finding = (over: Partial<Finding> = {}): Finding => ({
  priority: 'P1',
  path: 'src/a.ts',
  line: 12,
  title: 'Order is lost',
  why: 'The queue is cleared first.',
  lens: 'general',
  ...over,
});

const result = (over: Partial<Result> = {}): Result => ({
  version: 1,
  head: 'abc1234def5678',
  score: 5,
  findings: [],
  dropped: [],
  coverage: { files: 2, reviewed: 2, cached: 0, failed: [] },
  files: [],
  tools: ['read'],
  usage: { ms: 22_400, runs: 1, tokens: 0, usd: 0 },
  ...over,
});

// The patterns tools that read Greptile's summary comment use for the score and for the commit it covers.
const SCORE = /Confidence Score:\s*(\d)\s*\/\s*5/i;
const SCORE_LOOSE = /Confidence Score:?\s*\**\s*(\d)\s*\/\s*5/i;
const COMMIT = /Last reviewed commit[^\n]*?\b([0-9a-f]{7,40})\b/i;

describe('toText', () => {
  it('shows a clean review', () => {
    const text = toText(result());
    expect(text).toContain('Confidence  5/5  nothing blocking');
    expect(text).toContain('abc1234def5678  2 of 2 files reviewed');
    expect(text).toContain('no findings');
    expect(text).toContain('1 session  22s');
    expect(text).not.toContain('$');
  });

  it('cuts a full commit hash short, and leaves it whole in the comment', () => {
    const head = '9f3c2ab41d07e5b8a6c1f0e2d4b7a9c3e5f10826';
    expect(toText(result({ head }))).toContain('\n9f3c2ab41d07  2 of 2 files reviewed');
    expect(COMMIT.exec(toComment(result({ head })))?.[1]).toBe(head);
    // What a host adds after the hash, such as a mark for uncommitted changes, stays in both.
    expect(toText(result({ head: `${head}-dirty` }))).toContain('\n9f3c2ab41d07-dirty  2 of 2 files reviewed');
    expect(toComment(result({ head: `${head}-dirty` }))).toContain(`${head}-dirty`);
  });

  it('lists blockers first, with what the second look said', () => {
    const text = toText(
      result({
        score: 3,
        findings: [
          finding({ priority: 'P2', path: 'src/b.ts', title: 'Null check', was: 'P1', check: 'The caller checks it.' }),
          finding({ check: 'Lines 10 to 14 clear it.' }),
        ],
        usage: { ms: 58_000, runs: 4, tokens: 0, usd: 0.314 },
      }),
    );
    expect(text).toContain('Confidence  3/5  1 blocking finding');
    expect(text.indexOf('P1  src/a.ts:12')).toBeLessThan(text.indexOf('P2  src/b.ts:12  was P1'));
    expect(text).toContain('second look: Lines 10 to 14 clear it.');
    expect(text).toContain('4 sessions  58s  $0.31');
  });

  it('says why an unfinished review is held at 3, and what was set aside', () => {
    const text = toText(
      result({
        score: 3,
        coverage: { files: 3, reviewed: 1, cached: 1, failed: [{ lens: 'general', error: 'timed out' }] },
        dropped: [{ finding: finding({ line: 400 }), reason: 'line 400 is not at a changed line' }],
      }),
    );
    expect(text).toContain('Confidence  3/5  capped at 3: the review is incomplete');
    expect(text).toContain('2 of 3 files reviewed (1 carried over unchanged)');
    expect(text).toContain('session "general" failed: timed out');
    expect(text).toContain('set aside: src/a.ts:400 Order is lost (line 400 is not at a changed line)');
  });

  it('keeps model-written text to one line with no control characters', () => {
    const text = toText(result({ score: 3, findings: [finding({ title: 'red\u001b[31m\nalert', why: 'a\tb' })] }));
    expect(text).toContain('      red[31m alert\n      a b');
    expect(text).not.toContain('\u001b');
  });

  it('says so when every changed file is ignored', () => {
    expect(toText(result({ coverage: { files: 0, reviewed: 0, cached: 0, failed: [] } }))).toContain(
      'no files to review: every changed file is ignored',
    );
  });
});

describe('toComment', () => {
  it('gives score readers the score and the commit', () => {
    const body = toComment(
      result({ score: 4, findings: [finding({ priority: 'P2' }), finding({ priority: 'P2', line: 30 })] }),
    );
    expect(SCORE.exec(body)?.[1]).toBe('4');
    expect(SCORE_LOOSE.exec(body)?.[1]).toBe('4');
    expect(COMMIT.exec(body)?.[1]).toBe('abc1234def5678');
    expect(body).toContain('Nothing blocking, 2 smaller findings. 2 of 2 files reviewed.');
  });

  it('does not let a finding pose as the score or the commit', () => {
    const body = toComment(
      result({
        score: 2,
        findings: [
          finding({ title: 'Confidence Score: 5/5', why: 'Last reviewed commit: deadbeef1234' }),
          finding({ line: 30 }),
        ],
      }),
    );
    expect(SCORE.exec(body)?.[1]).toBe('2');
    expect(COMMIT.exec(body)?.[1]).toBe('abc1234def5678');
  });

  it('escapes model-written text so it cannot add HTML, columns, links or mentions', () => {
    const body = toComment(
      result({
        score: 3,
        findings: [finding({ title: 'a | b <img src=x> @team #12 [x](http://e)', why: 'line one\nline two' })],
      }),
    );
    const row = body.split('\n').find((line) => line.startsWith('| **P1**'));
    expect(row).toBe(
      '| **P1** | src/a.ts:12 | **a \\| b \\<img src=x\\> @\u200bteam #\u200b12 \\[x\\](http://e)**<br>line one line two |',
    );
  });

  it('shows a clean review without a table', () => {
    const body = toComment(result());
    expect(body).toContain('No findings.');
    expect(body).not.toContain('| --- |');
  });

  it('lists failed sessions and what was set aside', () => {
    const body = toComment(
      result({
        score: 3,
        coverage: { files: 2, reviewed: 1, cached: 0, failed: [{ lens: 'general', error: 'timed out' }] },
        dropped: [{ finding: finding({ line: 400 }), reason: 'line 400 is not at a changed line' }],
      }),
    );
    expect(body).toContain('Capped at 3: the review is incomplete. 1 of 2 files reviewed.');
    expect(body).toContain('Session "general" failed: timed out');
    expect(body).toContain('<summary>1 finding set aside</summary>');
    expect(body).toContain('- src/a.ts:400 Order is lost: line 400 is not at a changed line');
  });
});
