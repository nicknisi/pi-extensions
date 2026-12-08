import type { Coverage, Finding, Score } from './types.js';

/**
 * The 1-5 score, computed from findings that passed the second look. No model picks this number.
 * 5: nothing blocking and at most one P2. 4: two or more P2. 3: one P1. 2: two or more P1, or one P0. 1: two or more P0.
 * A review that didn't cover every file, or had a session fail, never scores above 3.
 */
export function score(findings: readonly Pick<Finding, 'priority'>[], coverage: Coverage): Score {
  const count = (priority: Finding['priority']): number => findings.filter((f) => f.priority === priority).length;
  const [p0, p1, p2] = [count('P0'), count('P1'), count('P2')];
  const earned: Score = p0 >= 2 ? 1 : p0 === 1 || p1 >= 2 ? 2 : p1 === 1 ? 3 : p2 >= 2 ? 4 : 5;
  const complete = coverage.failed.length === 0 && coverage.reviewed + coverage.cached >= coverage.files;
  return complete || earned <= 3 ? earned : 3;
}
