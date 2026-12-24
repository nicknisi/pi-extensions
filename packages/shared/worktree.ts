/**
 * Pi-free git worktree primitives for subagent isolation.
 *
 * Each subagent run that edits code gets a DETACHED worktree under
 * <agentDir>/subagent-worktrees/<runId> (or $PI_SUBAGENTS_DIR/worktrees/<runId>),
 * branched from HEAD. On completion,
 * captureHandoff() snapshots the worktree's full delta (including untracked
 * files, which a plain `git diff HEAD` silently misses) as an untruncated
 * patch file; removeWorktree() tears the worktree down.
 *
 * Every git call is spawnSync with a generous timeout and never throws —
 * failures surface as error strings (or empty results) so callers can treat
 * worktree setup/teardown as best-effort.
 */

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { subagentsDir } from './subagents-dir.ts';

const GIT_TIMEOUT_MS = 30_000;

function agentDir(): string {
  return process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), '.pi', 'agent');
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function git(args: string[], cwd?: string): { ok: true; stdout: string } | { ok: false; error: string } {
  try {
    const res = spawnSync('git', args, {
      ...(cwd !== undefined ? { cwd } : {}),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: GIT_TIMEOUT_MS,
    });
    if (res.error) return { ok: false, error: res.error.message };
    if (res.status !== 0) {
      return { ok: false, error: (res.stderr ?? '').trim() || `git exited with status ${res.status}` };
    }
    return { ok: true, stdout: res.stdout ?? '' };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}

/** Repo toplevel for cwd, or null when cwd isn't inside a git repo. Never throws. */
export function findRepoRoot(cwd: string): string | null {
  const res = git(['-C', cwd, 'rev-parse', '--show-toplevel']);
  return res.ok ? res.stdout.trim() || null : null;
}

/**
 * Create a detached worktree for runId at <agentDir>/subagent-worktrees/<runId>
 * from HEAD. Leftovers from a prior attempt with the same runId are removed
 * first; a failed add is retried once after pruning stale registrations.
 */
export function addWorktree(repoRoot: string, runId: string): { path: string; baseCommit: string } | { error: string } {
  const head = git(['-C', repoRoot, 'rev-parse', '--verify', 'HEAD^{commit}']);
  if (!head.ok) return { error: head.error };
  const baseCommit = head.stdout.trim();
  const root = subagentsDir('worktrees') ?? path.join(agentDir(), 'subagent-worktrees');
  const wtPath = path.join(root, runId);
  try {
    fs.mkdirSync(root, { recursive: true });
    if (fs.existsSync(wtPath)) fs.rmSync(wtPath, { recursive: true, force: true });
  } catch (err) {
    return { error: errorMessage(err) };
  }

  const add = () => git(['-C', repoRoot, 'worktree', 'add', '--detach', wtPath, baseCommit]);
  let res = add();
  if (!res.ok) {
    // Clear whatever the failed attempt left behind and forget any stale
    // worktree registration for the path, then retry exactly once.
    try {
      fs.rmSync(wtPath, { recursive: true, force: true });
    } catch {
      // best-effort
    }
    git(['-C', repoRoot, 'worktree', 'prune']);
    res = add();
  }
  return res.ok ? { path: wtPath, baseCommit } : { error: res.error };
}

/**
 * Stage all edits and export the delta from the starting commit (HEAD for legacy runs).
 * Only a successful empty diff retires a previous handoff. A missing count is not zero.
 */
export function captureHandoff(worktreePath: string, patchPath: string, baseCommit?: string) {
  const result: { status: string; patchPath: string | null; changedFiles?: number | undefined; preserved?: true } = {
    status: '',
    patchPath: null,
  };
  let tmp: string | undefined;
  try {
    if (!git(['-C', worktreePath, 'add', '-A']).ok) return result;
    const dir = path.dirname(path.resolve(patchPath));
    fs.mkdirSync(dir, { recursive: true });
    tmp = fs.mkdtempSync(path.join(dir, '.handoff-'));
    const base = baseCommit ?? 'HEAD';
    const diff = (format: string, output: string) =>
      git(['-C', worktreePath, 'diff', '--cached', format, `--output=${output}`, '--end-of-options', base, '--']);

    const patch = path.join(tmp, 'patch');
    if (!diff('--binary', patch).ok) return result;
    if (fs.statSync(patch).size === 0) {
      // An empty legacy HEAD diff can mean the child committed its earlier edits.
      if (baseCommit === undefined) {
        if (fs.lstatSync(patchPath, { throwIfNoEntry: false })?.isFile()) {
          result.patchPath = patchPath;
          result.preserved = true;
          return result;
        }
        // After a failed recapture moved .patch aside, keep recovery state instead of declaring zero changes.
        if (fs.lstatSync(`${patchPath}.previous`, { throwIfNoEntry: false })?.isFile()) {
          return result;
        }
      }
      fs.rmSync(patchPath, { force: true });
      result.changedFiles = 0;
      return result;
    }
    fs.renameSync(patch, patchPath);
    result.patchPath = patchPath;

    // The filename list itself can exceed spawnSync's stdout limit.
    const names = path.join(tmp, 'names');
    if (diff('--name-status', names).ok) {
      result.status = fs.readFileSync(names, 'utf8');
      result.changedFiles = result.status.split('\n').filter(Boolean).length || undefined;
    }
  } catch {
    // Best effort: a failed count must not hide a published patch.
  } finally {
    try {
      // /patches discovers files by suffix, independently of the run record.
      if (
        !result.patchPath &&
        result.changedFiles === undefined &&
        fs.lstatSync(patchPath, { throwIfNoEntry: false })?.isFile()
      )
        fs.renameSync(patchPath, `${patchPath}.previous`);
    } catch {
      // Keep the checkout for recovery even if the artifact directory is read-only.
    }
    try {
      if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      // A cleanup error cannot invalidate an already published patch.
    }
  }
  return result;
}

/**
 * Remove a worktree. Prefers `git worktree remove --force` when repoRoot is a
 * live repo (keeps git's worktree registry clean); falls back to rmSync.
 * Never throws.
 */
export function removeWorktree(repoRoot: string | null, wtPath: string): void {
  try {
    if (repoRoot !== null && findRepoRoot(repoRoot) !== null) {
      const res = git(['-C', repoRoot, 'worktree', 'remove', '--force', wtPath]);
      if (res.ok) return;
    }
    fs.rmSync(wtPath, { recursive: true, force: true });
  } catch {
    // cleanup must never throw
  }
}
