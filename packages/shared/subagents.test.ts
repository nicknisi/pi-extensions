/**
 * Tests for the pi-free parts of the subagent runtime: artifact GC/reaping
 * (sweepRunArtifacts) and the git worktree primitives. createSubagentRuntime
 * itself needs pi's SDK loader and is exercised by the live smoke suite.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as worktree from './worktree.js';
import { claimRun } from './child-resume.js';
import {
  ARTIFACT_RETENTION_MS,
  createSubagentRuntime,
  pidAlive,
  readRunArtifacts,
  createSharedSlots,
  sweepRunArtifacts,
  type RunArtifact,
} from './subagents.js';
import { addWorktree, captureHandoff, findRepoRoot, removeWorktree } from './worktree.js';

const tmpdirs: string[] = [];

function tmpRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-subagents-test-'));
  tmpdirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpdirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function writeArtifact(root: string, ns: string, record: Partial<RunArtifact> & { runId: string }): string {
  const dir = path.join(root, ns);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${record.runId}.json`);
  fs.writeFileSync(
    file,
    JSON.stringify({
      namespace: ns,
      status: 'completed',
      promptPreview: 'test',
      startedAt: Date.now(),
      ...record,
    }),
  );
  return file;
}

function gitRepo(): string {
  const repo = tmpRoot();
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
  git('init', '-q');
  git('-c', 'user.email=test@test', '-c', 'user.name=test', 'commit', '-q', '--allow-empty', '-m', 'init');
  return repo;
}

describe('createSharedSlots', () => {
  it('removes an aborted waiter and admits the next eligible runtime without waiting for release', async () => {
    const slots = createSharedSlots();
    await slots.acquire(1);
    const controller = new AbortController();
    const blocked = slots.acquire(1, controller.signal);
    const next = slots.acquire(2);
    controller.abort();
    await expect(blocked).rejects.toMatchObject({ name: 'AbortError' });
    await next;
    expect(slots.active()).toBe(2);
    slots.release();
    slots.release();
    expect(slots.active()).toBe(0);
  });

  it('admits each waiter against its own ceiling, first come first served', async () => {
    const slots = createSharedSlots();
    for (let i = 0; i < 8; i++) await slots.acquire(16);
    const order: string[] = [];
    void slots.acquire(16).then(() => order.push('big-1')); // 8 < 16, no queue: admitted at once
    await Promise.resolve();
    void slots.acquire(8).then(() => order.push('small')); // 9 ≥ 8: waits
    void slots.acquire(16).then(() => order.push('big-2')); // queued behind 'small', not ahead of it
    await Promise.resolve();
    expect(order).toEqual(['big-1']);
    slots.release(); // 8: still ≥ 8, the head ('small') keeps waiting and so does everyone behind it
    await Promise.resolve();
    expect(order).toEqual(['big-1']);
    slots.release(); // 7 < 8: 'small' in, then 8 < 16: 'big-2' in
    await Promise.resolve();
    expect(order).toEqual(['big-1', 'small', 'big-2']);
    expect(slots.active()).toBe(9);
  });
});

describe('sweepRunArtifacts', () => {
  it('bounds ordinary history by recency but finds older interrupted runs for the requested owner', () => {
    const root = tmpRoot();
    const ns = 'scan';
    for (let i = 0; i < 505; i++) writeArtifact(root, ns, { runId: String(i) });
    const files = fs.readdirSync(path.join(root, ns));
    const runId = files.at(-1)!.slice(0, -5);
    const interrupted = {
      status: 'aborted',
      interrupted: true,
      ownerSession: 'owner',
      resume: { prompt: 'resume' },
    } as const;
    const old = writeArtifact(root, ns, { ...interrupted, runId });
    fs.utimesSync(old, 1, 1);
    const recent = writeArtifact(root, 'z-new', { runId: 'latest', startedAt: Date.now() + 1000 });
    fs.utimesSync(recent, new Date(), new Date(Date.now() + 1000));
    writeArtifact(root, ns, { ...interrupted, runId: 'other', ownerSession: 'other' });
    writeArtifact(root, ns, { ...interrupted, runId: 'pending', verificationPending: true });
    writeArtifact(root, ns, { ...interrupted, runId: 'missing', resume: undefined });
    const history = readRunArtifacts(root);
    expect(history).toHaveLength(500);
    expect(history[0]?.runId).toBe('latest');
    expect(history.some((r) => r.runId === runId)).toBe(false);
    expect(readRunArtifacts(root, { recovery: false, resumeOwner: 'owner' }).map((r) => r.runId)).toEqual([runId]);
  });

  function contend(file: string) {
    const url = new URL('./child-resume.ts', import.meta.url).href;
    return execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
      import { claimRun } from ${JSON.stringify(url)};
      try {
        claimRun(${JSON.stringify(file)}, pid => {try {process.kill(pid, 0);return true;}catch {return false;}});
        process.stdout.write('claimed');
      } catch {process.stdout.write('busy');}
    `,
      ],
      { encoding: 'utf8' },
    );
  }

  it('holds the run lease across checkout admission and settles cancellation before releasing it', async () => {
    const artifactsDir = tmpRoot();
    const runtime = createSubagentRuntime({ namespace: 'subagents', artifactsDir });
    const file = writeArtifact(artifactsDir, 'subagents', {
      runId: 'waiting',
      status: 'aborted',
      interrupted: true,
      resume: { prompt: 'write', tools: ['edit'] },
    });
    const stop = new AbortController();
    const { done } = runtime.resumeDetached(readRunArtifacts(artifactsDir)[0]!, {
      signal: stop.signal,
      beforeLaunch: () =>
        new Promise((_, reject) => stop.signal.addEventListener('abort', () => reject(stop.signal.reason))),
    });
    try {
      expect(contend(file)).toBe('busy');
    } finally {
      stop.abort();
    }
    expect(await done).toMatchObject({ ok: false, kind: 'aborted' });
    expect(readRunArtifacts(artifactsDir)[0]?.interrupted).toBeFalsy();
    expect(contend(file)).toBe('claimed');
  });

  it.each([{ tools: ['edit'] }, { cwd: '/elsewhere' }, { worktree: true }, { freshVerifier: true }])(
    'rejects a change to scheduling options before checkout admission: %j',
    async (change) => {
      const artifactsDir = tmpRoot();
      const runtime = createSubagentRuntime({ namespace: 'subagents', artifactsDir });
      const resume = { prompt: 'check', tools: ['read'], cwd: artifactsDir };
      writeArtifact(artifactsDir, 'subagents', { runId: 'changed', status: 'aborted', interrupted: true, resume });
      const snapshot = readRunArtifacts(artifactsDir)[0]!;
      writeArtifact(artifactsDir, 'subagents', { ...snapshot, resume: { ...resume, ...change } });
      const beforeLaunch = vi.fn(async () => {});
      expect(await runtime.resumeDetached(snapshot, { beforeLaunch }).done).toMatchObject({
        ok: false,
        error: expect.stringContaining('saved run changed'),
      });
      expect(beforeLaunch).not.toHaveBeenCalled();
      expect(readRunArtifacts(artifactsDir)[0]?.interrupted).toBe(true);
    },
  );

  it('excludes a second process and the sweeper, then reclaims a crashed owner', () => {
    const root = tmpRoot();
    const file = writeArtifact(root, 'subagents', { runId: 'lease', endedAt: 1 });
    const release = claimRun(file, pidAlive);
    expect(contend(file)).toBe('busy');
    expect(sweepRunArtifacts(root).deleted).toBe(0);
    release();
    expect(contend(file)).toBe('claimed');
    expect(sweepRunArtifacts(root).deleted).toBe(1);
  });

  it('deletes records older than the retention window, plus patch siblings', () => {
    const root = tmpRoot();
    const now = Date.now();
    const old = writeArtifact(root, 'subagents', {
      runId: 'old-run',
      startedAt: now - ARTIFACT_RETENTION_MS - 60_000,
      endedAt: now - ARTIFACT_RETENTION_MS - 50_000,
    });
    fs.writeFileSync(old.replace(/\.json$/, '.patch'), 'diff --git …');
    const fresh = writeArtifact(root, 'subagents', { runId: 'fresh-run', endedAt: now - 1000 });

    const result = sweepRunArtifacts(root, { now });
    expect(result.deleted).toBe(1);
    expect(fs.existsSync(old)).toBe(false);
    expect(fs.existsSync(old.replace(/\.json$/, '.patch'))).toBe(false);
    expect(fs.existsSync(fresh)).toBe(true);
  });

  it('checks recovery digests only for requested runs', () => {
    const root = tmpRoot();
    const hash = createHash('sha256').update('original').digest('hex');
    const backup = (runId: string) => {
      const file = writeArtifact(root, 'workers', { runId });
      const copy = file.replace('.json', `.patch.${hash}.input`);
      fs.writeFileSync(copy, 'original');
      return copy;
    };
    const selected = backup('selected-id');
    backup('other');
    const digest = vi.spyOn(worktree, 'matchesFileDigest');
    try {
      expect(readRunArtifacts(root, { prefix: 'sel' })).toMatchObject([{ recoveryPatches: [selected] }]);
      expect(digest.mock.calls).toEqual([[selected, hash]]);
    } finally {
      digest.mockRestore();
    }
  });

  it('discovers and expires older recovery patches independently of the last check', () => {
    const root = tmpRoot();
    const file = writeArtifact(root, 'workers', { runId: 'retry', endedAt: 1 });
    const patch = file.replace(/\.json$/, '.patch');
    const backup = patch + '.' + createHash('sha256').update('recover').digest('hex') + '.input';
    const unrelated = [patch + '.garbage.input', backup + '.copy', backup.replace('retry.', 'other.')];
    for (const f of [backup, ...unrelated]) fs.writeFileSync(f, 'recover');
    expect(readRunArtifacts(root, { recovery: false })[0]?.recoveryPatches).toBeUndefined();
    expect(readRunArtifacts(root)[0]).toMatchObject({ recoveryPatches: [backup] });
    expect(sweepRunArtifacts(root).deleted).toBe(1);
    expect(fs.existsSync(backup)).toBe(false);
    for (const f of unrelated) expect(fs.existsSync(f)).toBe(true);
  });

  it('only identifies the surviving input as recovery when a named backup was corrupted', () => {
    const root = tmpRoot();
    const hash = createHash('sha256').update('original').digest('hex');
    const file = writeArtifact(root, 'workers', {
      runId: 'broken',
      verification: { baseCommit: 'a'.repeat(40), inputSha256: hash, verdict: 'unverified', outcome: 'failed' },
    });
    const patch = file.replace(/\.json$/, '.patch');
    fs.writeFileSync(patch, 'original');
    fs.writeFileSync(patch + '.' + hash + '.input', 'broken');
    expect(readRunArtifacts(root)[0]?.recoveryPatches).toEqual([patch]);
  });

  it('reaps queued/running records whose hostPid belongs to a dead process', () => {
    const root = tmpRoot();
    const ghost = writeArtifact(root, 'codemode', {
      runId: 'ghost-run',
      status: 'running',
      hostPid: 999999999, // not us, not anyone
    });
    const ours = writeArtifact(root, 'codemode', {
      runId: 'our-run',
      status: 'running',
      hostPid: process.pid,
    });
    // Another live pi process (a second window) still owns its runs.
    const othersLive = writeArtifact(root, 'codemode', {
      runId: 'other-live-run',
      status: 'running',
      hostPid: process.ppid,
    });

    const result = sweepRunArtifacts(root);
    expect(result.reaped).toBe(1);
    const reaped = JSON.parse(fs.readFileSync(ghost, 'utf8'));
    expect(reaped.status).toBe('aborted');
    expect(reaped.error).toMatch(/host pi process exited/i);
    expect(JSON.parse(fs.readFileSync(ours, 'utf8')).status).toBe('running');
    expect(JSON.parse(fs.readFileSync(othersLive, 'utf8')).status).toBe('running');
  });

  it('leaves the last record readable if atomic ghost recovery fails', () => {
    const root = tmpRoot();
    const file = writeArtifact(root, 'workers', {
      runId: 'lost',
      status: 'running',
      hostPid: 999999999,
      resume: { prompt: 'recover' },
    });
    const before = fs.readFileSync(file);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.mkdirSync(tmp);
    expect(sweepRunArtifacts(root).reaped).toBe(0);
    expect(fs.readFileSync(file)).toEqual(before);
    fs.rmdirSync(tmp);
    expect(sweepRunArtifacts(root).reaped).toBe(1);
  });

  it('retains even a legacy ghost checkout when ownership and export cannot be proven', () => {
    const root = tmpRoot();
    const repo = gitRepo();
    const added = addWorktree(repo, 'ghost-wt');
    if (!('path' in added)) throw new Error('setup failed');
    expect(fs.existsSync(added.path)).toBe(true);

    writeArtifact(root, 'subagents', {
      runId: 'ghost-wt-run',
      status: 'running',
      hostPid: 999999999,
      worktree: { path: added.path, repoRoot: repo },
    });

    const result = sweepRunArtifacts(root);
    expect(result.reaped).toBe(1);
    expect(fs.existsSync(added.path)).toBe(true);
    const reaped = JSON.parse(fs.readFileSync(path.join(root, 'subagents', 'ghost-wt-run.json'), 'utf8'));
    expect(reaped.status).toBe('aborted');
    expect(reaped.worktree.path).toBe(added.path);
    expect(reaped.error).toContain('manual recovery');
    removeWorktree(repo, added.path);
  });

  it('keeps a dead worker’s unexported edits and its recovery record across sweeps', () => {
    const root = tmpRoot();
    const repo = gitRepo();
    const added = addWorktree(repo, 'dirty-ghost-' + path.basename(root));
    if ('error' in added) throw new Error(added.error);
    try {
      const work = path.join(added.path, 'only.txt');
      fs.writeFileSync(work, 'not exported');
      const file = writeArtifact(root, 'subagents', {
        runId: 'dirty',
        status: 'running',
        hostPid: 999999999,
        worktree: { ...added, repoRoot: repo },
      });
      expect(sweepRunArtifacts(root).reaped).toBe(1);
      expect(fs.readFileSync(work, 'utf8')).toBe('not exported');
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({
        status: 'aborted',
        worktree: { path: added.path },
      });
      expect(sweepRunArtifacts(root, { now: Date.now() + ARTIFACT_RETENTION_MS + 1 }).deleted).toBe(0);
      expect(fs.readFileSync(work, 'utf8')).toBe('not exported');
    } finally {
      removeWorktree(repo, added.path);
    }
  });

  it.each(['completed', 'failed'] as const)('does not erase unexported changes on a stale %s checkout', (status) => {
    const root = tmpRoot(),
      repo = gitRepo();
    const wt = addWorktree(repo, 'retained-' + path.basename(root));
    if ('error' in wt) throw new Error(wt.error);
    try {
      const file = writeArtifact(root, 'workers', {
        runId: 'keep',
        status,
        endedAt: 1,
        interrupted: status === 'failed',
        worktree: { ...wt, repoRoot: repo },
        storage: { report: 'saved', transcript: 'disabled', patch: 'empty' },
      });
      const extra = path.join(wt.path, 'late');
      fs.writeFileSync(extra, 'only surviving copy');
      expect(sweepRunArtifacts(root).deleted).toBe(0);
      expect(fs.existsSync(file)).toBe(true);
      expect(fs.readFileSync(extra, 'utf8')).toBe('only surviving copy');
    } finally {
      removeWorktree(repo, wt.path);
    }
  });

  it('does not run a repository monitor hook while reaping a dead host', () => {
    const root = tmpRoot(),
      repo = gitRepo();
    const wt = addWorktree(repo, 'monitor-' + path.basename(root));
    if ('error' in wt) throw new Error(wt.error);
    const monitor = path.join(root, 'monitor');
    const sentinel = path.join(root, 'ran');
    fs.writeFileSync(monitor, `#!/bin/sh\ntouch '${sentinel}'\n`, { mode: 0o700 });
    execFileSync('git', ['config', 'core.fsmonitor', monitor], { cwd: repo });
    try {
      writeArtifact(root, 'workers', {
        runId: 'ghost',
        status: 'running',
        hostPid: 999999999,
        worktree: { ...wt, repoRoot: repo },
      });
      expect(sweepRunArtifacts(root).reaped).toBe(1);
      expect(fs.existsSync(sentinel)).toBe(false);
    } finally {
      removeWorktree(repo, wt.path);
    }
  });

  it('marks a durable ghost interrupted and keeps its worktree for resume', () => {
    const root = tmpRoot();
    const repo = gitRepo();
    const added = addWorktree(repo, 'durable-wt');
    if (!('path' in added)) throw new Error('setup failed');

    writeArtifact(root, 'subagents', {
      runId: 'durable-run',
      status: 'running',
      hostPid: 999999999,
      worktree: { path: added.path, repoRoot: repo },
      resume: { prompt: 'build it', parentSession: '/tmp/parent.jsonl' },
    });

    expect(sweepRunArtifacts(root).reaped).toBe(1);
    const reaped = JSON.parse(fs.readFileSync(path.join(root, 'subagents', 'durable-run.json'), 'utf8'));
    expect(reaped).toMatchObject({ status: 'aborted', interrupted: true, worktree: { path: added.path } });
    expect(fs.existsSync(added.path)).toBe(true);
    removeWorktree(repo, added.path);
  });

  it('does not reap records without a hostPid (pre-field artifacts)', () => {
    const root = tmpRoot();
    writeArtifact(root, 'subagents', { runId: 'legacy-run', status: 'running' });
    const result = sweepRunArtifacts(root);
    expect(result.reaped).toBe(0);
  });

  it('returns zeros on a missing root and never throws', () => {
    expect(sweepRunArtifacts(path.join(tmpRoot(), 'nope'))).toEqual({ deleted: 0, reaped: 0 });
  });
});

describe('worktree primitives', () => {
  it('findRepoRoot finds the toplevel and returns null outside a repo', () => {
    const repo = gitRepo();
    expect(findRepoRoot(path.join(repo))).toBe(fs.realpathSync(repo));
    expect(findRepoRoot('/')).toBeNull();
  });

  it('addWorktree → child changes stay out of the main tree → captureHandoff incl. untracked → removeWorktree', () => {
    const repo = gitRepo();
    const added = addWorktree(repo, 'test-run-1');
    expect('path' in added).toBe(true);
    if (!('path' in added)) return;

    // Tracked edit + untracked new file inside the worktree.
    fs.writeFileSync(path.join(added.path, 'tracked.txt'), 'hello');
    execFileSync('git', ['add', 'tracked.txt'], { cwd: added.path });
    fs.writeFileSync(path.join(added.path, 'untracked-new-file.txt'), 'brand new');

    // Main tree is untouched.
    expect(fs.existsSync(path.join(repo, 'tracked.txt'))).toBe(false);

    const patchPath = path.join(tmpRoot(), 'handoff.patch');
    const handoff = captureHandoff(added.path, patchPath);
    expect(handoff.patchPath).toBe(patchPath);
    expect(handoff.changedFiles).toBe(2);
    const patch = fs.readFileSync(patchPath, 'utf8');
    expect(patch).toContain('tracked.txt');
    expect(patch).toContain('untracked-new-file.txt'); // the whole point: untracked captured

    removeWorktree(repo, added.path);
    expect(fs.existsSync(added.path)).toBe(false);
  });

  it('captureHandoff writes large (>1 MB) and binary diffs as applyable patches', () => {
    const repo = gitRepo();
    const added = addWorktree(repo, 'test-run-big');
    if (!('path' in added)) throw new Error('setup failed');
    const big = Array.from({ length: 40_000 }, (_, i) => `line ${i} ${'x'.repeat(40)}`).join('\n');
    fs.writeFileSync(path.join(added.path, 'big.txt'), big);
    const binary = Buffer.from([0, 1, 2, 255, 0, 3, 4, 254]);
    fs.writeFileSync(path.join(added.path, 'blob.bin'), binary);

    const patchPath = path.join(tmpRoot(), 'big.patch');
    const handoff = captureHandoff(added.path, patchPath);
    expect(handoff.patchPath).toBe(patchPath);
    expect(fs.statSync(patchPath).size).toBeGreaterThan(1024 * 1024);
    expect(fs.readFileSync(patchPath, 'utf8')).toContain('GIT binary patch');

    execFileSync('git', ['apply', patchPath], { cwd: repo });
    expect(fs.readFileSync(path.join(repo, 'big.txt'), 'utf8')).toBe(big);
    expect(fs.readFileSync(path.join(repo, 'blob.bin'))).toEqual(binary);
    removeWorktree(repo, added.path);
  });

  it('captureHandoff reports no patch when nothing changed', () => {
    const repo = gitRepo();
    const added = addWorktree(repo, 'test-run-clean');
    if (!('path' in added)) throw new Error('setup failed');
    const handoff = captureHandoff(added.path, path.join(tmpRoot(), 'none.patch'));
    expect(handoff.patchPath).toBeNull();
    expect(handoff.changedFiles).toBe(0);
    removeWorktree(repo, added.path);
  });
});
