import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseUnifiedDiff, type RunArtifact } from '@nicknisi/pi-shared';
import {
  buildHunkPatch,
  loadPatchState,
  mapLimit,
  recordPatchDecision,
  selectPendingPatches,
} from './patch-staging.js';

function artifact(runId: string, repoRoot?: string): RunArtifact {
  return {
    runId,
    namespace: 'subagents',
    status: 'completed',
    promptPreview: runId,
    startedAt: 1,
    worktree: { path: `/wt/${runId}`, ...(repoRoot ? { repoRoot } : {}) },
  };
}

describe('selectPendingPatches', () => {
  it('requires the receipt for the requested check even on a completed saved export', () => {
    const run: RunArtifact = {
      ...artifact('run'),
      storage: { report: 'saved', transcript: 'saved', patch: 'saved' },
      resume: { prompt: 'run', verification: 'test', worktree: true, tools: ['bash'] },
    };
    const files = [{ runId: 'run', patchPath: '/subagents/run.patch' }];
    expect(selectPendingPatches(files, [run], {})).toEqual([]);
    const receipt = { baseCommit: 'base', outcome: 'passed', verdict: 'same-patch' } as const;
    for (const verification of [receipt, { ...receipt, command: 'lint' }]) {
      expect(selectPendingPatches(files, [{ ...run, verification }], {})).toEqual([]);
    }
    run.verification = { ...receipt, command: 'test' };
    expect(selectPendingPatches(files, [run], {})).toHaveLength(1);
  });

  it('does not offer an interrupted, pre-check or unavailable export for integration', () => {
    for (const state of [
      { interrupted: true },
      { verificationPending: true, storage: { report: 'saved', transcript: 'saved', patch: 'saved' } as const },
      { worktree: { path: '/wt', changedFiles: 0 } },
      ...(['running', 'queued', 'aborted', 'failed'] as const).map((status) => ({ status })),
      { namespace: 'other' },
      { worktree: undefined },
      { worktree: { path: '/wt', patchPath: '/other/run.patch' } },
      { storage: { report: 'saved', transcript: 'saved' } as const },
      { storage: { report: 'saved', transcript: 'saved', patch: 'unavailable' } as const },
      ...(['not-run', 'cancelled'] as const).map((outcome) => ({
        verification: { baseCommit: 'base', outcome, verdict: 'unverified' as const },
      })),
      ...(['not-run', 'cancelled', 'denied', 'failed', 'timed-out'] as const).map((outcome) => ({
        verification: { baseCommit: 'base', outcome, verdict: 'same-patch' as const },
      })),
      ...(['unverified', 'recheck-required'] as const).map((verdict) => ({
        verification: { baseCommit: 'base', outcome: 'passed' as const, verdict },
      })),
    ]) {
      const runs = [{ ...artifact('run'), ...state }];
      expect(selectPendingPatches([{ runId: 'run', patchPath: '/subagents/run.patch' }], runs, {})).toEqual([]);
    }
  });

  it('keeps completed legacy and saved exports across repos, but never orphans or another namespace’s metadata', () => {
    const files = ['here', 'decided', 'other-repo', 'no-root', 'no-artifact'].map((runId) => ({
      runId,
      patchPath: `/runs/subagents/${runId}.patch`,
    }));
    const artifacts: RunArtifact[] = [
      { ...artifact('here', '/repo'), storage: { report: 'saved', transcript: 'disabled', patch: 'saved' } },
      { ...artifact('here'), namespace: 'other', interrupted: true },
      artifact('decided', '/repo'),
      artifact('other-repo', '/elsewhere'),
      artifact('no-root'),
    ];
    const decisions = { '/runs/subagents/decided.patch': { decision: 'applied', at: 1 } };
    const pending = selectPendingPatches(files, artifacts, decisions);
    expect(pending.map((c) => c.runId)).toEqual(['here', 'other-repo', 'no-root']);
    expect(pending[0]!.run.namespace).toBe('subagents');
  });
});

describe('buildHunkPatch', () => {
  it('reconstructs one hunk under its owning file header', () => {
    const diff = [
      'diff --git a/a.txt b/a.txt',
      'index 1..2 100644',
      '--- a/a.txt',
      '+++ b/a.txt',
      '@@ -1,1 +1,1 @@',
      '-one',
      '+uno',
      '@@ -10,1 +10,1 @@',
      '-ten',
      '+diez',
      'diff --git a/b.txt b/b.txt',
      '--- a/b.txt',
      '+++ b/b.txt',
      '@@ -1 +1 @@',
      '-b',
      '+B',
      '',
    ].join('\n');
    const parsed = parseUnifiedDiff(diff);
    const second = parsed.hunks[1]!;
    const sub = buildHunkPatch(parsed, second)!;
    expect(sub).toBe(
      [
        'diff --git a/a.txt b/a.txt',
        'index 1..2 100644',
        '--- a/a.txt',
        '+++ b/a.txt',
        '@@ -10,1 +10,1 @@',
        '-ten',
        '+diez',
        '',
      ].join('\n'),
    );
    expect(buildHunkPatch(parsed, { ...second, fileIndex: 99 })).toBeUndefined();
  });
});

describe('mapLimit', () => {
  it('bounds concurrency and keeps input order', async () => {
    let inFlight = 0;
    let peak = 0;
    const out = await mapLimit([5, 1, 3, 2, 4], 2, async (n) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, n));
      inFlight--;
      return n * 10;
    });
    expect(out).toEqual([50, 10, 30, 20, 40]);
    expect(peak).toBe(2);
  });

  it('handles an empty list', async () => {
    expect(await mapLimit([], 4, async (n: number) => n)).toEqual([]);
  });
});

describe('recordPatchDecision', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });
  const tmpDir = () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'patch-state-'));
    dirs.push(d);
    return path.join(d, 'patches');
  };

  it('merges with decisions written by another process since the state was loaded', () => {
    const dir = tmpDir();
    const stale = loadPatchState(dir); // this process's snapshot, taken before preflight
    expect(stale.decisions).toEqual({});
    // Another pi process decides a patch meanwhile.
    recordPatchDecision(dir, '/runs/other.patch', 'discarded', 1);
    // This process now records its own decision; the other one must survive.
    const merged = recordPatchDecision(dir, '/runs/mine.patch', 'applied', 2);
    const expected = {
      '/runs/other.patch': { decision: 'discarded', at: 1 },
      '/runs/mine.patch': { decision: 'applied', at: 2 },
    };
    expect(merged.decisions).toEqual(expected);
    expect(loadPatchState(dir).decisions).toEqual(expected);
    expect(fs.readdirSync(dir)).toEqual(['state.json']); // temp file renamed away
  });

  it('starts fresh from corrupt state', () => {
    const dir = tmpDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'state.json'), '{not json');
    expect(recordPatchDecision(dir, '/runs/a.patch', 'applied', 3).decisions).toEqual({
      '/runs/a.patch': { decision: 'applied', at: 3 },
    });
  });

  it('starts fresh from a non-object decisions container and drops invalid entries', () => {
    const dir = tmpDir();
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'state.json');
    for (const bad of ['"bad"', '[]', 'null']) {
      fs.writeFileSync(file, `{"version":1,"decisions":${bad}}`);
      expect(loadPatchState(dir).decisions).toEqual({});
      expect(recordPatchDecision(dir, '/runs/a.patch', 'applied', 3).decisions).toEqual({
        '/runs/a.patch': { decision: 'applied', at: 3 },
      });
    }
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        decisions: {
          '/runs/ok.patch': { decision: 'discarded', at: 1 },
          '/runs/bad1.patch': 'nope',
          '/runs/bad2.patch': { decision: 'maybe', at: 2 },
        },
      }),
    );
    expect(loadPatchState(dir).decisions).toEqual({ '/runs/ok.patch': { decision: 'discarded', at: 1 } });
  });
});
