import { describe, expect, it } from 'vitest';
import { score } from './score.js';
import type { Coverage, Priority } from './types.js';

const full: Coverage = { files: 3, reviewed: 2, cached: 1, failed: [] };
const of = (...priorities: Priority[]): { priority: Priority }[] => priorities.map((priority) => ({ priority }));

describe('score', () => {
  it.each([
    [5, []],
    [5, ['P2']],
    [4, ['P2', 'P2']],
    [3, ['P1']],
    [3, ['P1', 'P2', 'P2']],
    [2, ['P1', 'P1']],
    [2, ['P0']],
    [1, ['P0', 'P0']],
  ] as const)('gives %i for %j', (expected, priorities) => {
    expect(score(of(...priorities), full)).toBe(expected);
  });

  it('never goes above 3 when a file went unreviewed or a session failed', () => {
    expect(score([], { ...full, reviewed: 1 })).toBe(3);
    expect(score(of('P2', 'P2'), { ...full, failed: [{ lens: 'general', error: 'timed out' }] })).toBe(3);
    expect(score(of('P0'), { ...full, reviewed: 0 })).toBe(2);
  });
});
