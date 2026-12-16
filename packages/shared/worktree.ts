/** Pi-free git worktree primitives for subagent isolation. */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { subagentsDir } from './subagents-dir.js';

const GIT_TIMEOUT_MS = 30_000;

function agentDir(): string {
  return process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), '.pi', 'agent');
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// A parent running inside a Git hook must not redirect either the snapshot or the check.
function checkoutEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of [
    'DIR',
    'WORK_TREE',
    'COMMON_DIR',
    'INDEX_FILE',
    'OBJECT_DIRECTORY',
    'ALTERNATE_OBJECT_DIRECTORIES',
    'PREFIX',
    'NAMESPACE',
  ]) {
    delete env[`GIT_${name}`];
  }
  delete env.BASH_ENV;
  return { ...env, GIT_NO_REPLACE_OBJECTS: '1' };
}

function git(
  args: string[],
  cwd?: string,
  env = checkoutEnv(),
): { ok: true; stdout: string } | { ok: false; error: string } {
  try {
    const res = spawnSync('git', args, {
      cwd,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
    });
    if (res.error) return { ok: false, error: res.error.message };
    if (res.status !== 0)
      return { ok: false, error: (res.stderr ?? '').trim() || `git exited with status ${res.status}` };
    return { ok: true, stdout: res.stdout ?? '' };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}

function run(cwd: string, args: string[], env?: NodeJS.ProcessEnv): string {
  const res = git(args, cwd, env);
  if (!res.ok) throw new Error(res.error);
  return res.stdout.replace(/\n$/, '');
}

/** Repo toplevel for cwd, or null when cwd isn't inside a git repo. Never throws. */
export function findRepoRoot(cwd: string): string | null {
  const res = git(['-C', cwd, 'rev-parse', '--show-toplevel']);
  return res.ok ? res.stdout.replace(/\n$/, '') || null : null;
}

/** Persist all three fields together; never reconstruct identity from a resumed path. */
export interface Worktree {
  path: string;
  baseCommit: string;
  identity: { root: string; gitFile: string; gitDir: string; commonDir: string };
}

// Backwards-compatible string calls within the creating process only.
const created = new Map<string, Worktree>();

function stamp(file: string): string {
  const stat = fs.lstatSync(file, { bigint: true });
  if (stat.isSymbolicLink()) throw new Error(`Unexpected symlink: ${file}`);
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}:${fs.realpathSync(file)}`;
}

function inspect(checkout: string): Worktree['identity'] {
  const rootId = stamp(checkout);
  const root = fs.realpathSync(checkout);
  const gitFile = path.join(root, '.git');
  const fileId = stamp(gitFile);
  if (!fs.lstatSync(gitFile).isFile()) throw new Error('Not a linked worktree');
  // A newline is valid inside a checkout or admin path.
  const resolveGit = (...args: string[]) => run(root, ['rev-parse', '--path-format=absolute', ...args]);
  const top = resolveGit('--show-toplevel');
  const dir = resolveGit('--git-dir');
  const common = resolveGit('--git-common-dir');
  const head = resolveGit('--abbrev-ref', 'HEAD');
  if (
    top !== root ||
    !dir ||
    !common ||
    head !== 'HEAD' ||
    path.dirname(dir) !== path.join(common, 'worktrees') ||
    fs.realpathSync(path.resolve(dir, fs.readFileSync(path.join(dir, 'gitdir'), 'utf8').replace(/\n$/, ''))) !==
      gitFile ||
    !run(root, ['worktree', 'list', '--porcelain', '-z']).split('\0').includes(`worktree ${root}`)
  ) {
    throw new Error('Not a registered detached worktree');
  }
  return { root: rootId, gitFile: fileId, gitDir: stamp(dir), commonDir: stamp(common) };
}

function validCommit(value: string): boolean {
  return /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
}

/** Check before resuming, not just when exporting. HEAD may have advanced. */
export function verifyWorktree(wt: Partial<Worktree>): boolean {
  try {
    if (
      !wt.path ||
      !wt.identity ||
      !wt.baseCommit ||
      !validCommit(wt.baseCommit) ||
      stamp(wt.path) !== wt.identity.root
    )
      return false;
    const id = inspect(wt.path);
    return (
      id.root === wt.identity.root &&
      id.gitFile === wt.identity.gitFile &&
      id.gitDir === wt.identity.gitDir &&
      id.commonDir === wt.identity.commonDir &&
      run(wt.path, ['rev-parse', '--verify', `${wt.baseCommit}^{commit}`]) === wt.baseCommit
    );
  } catch {
    return false;
  }
}

/** A final filesystem diff need not preserve intermediate commits. Keep those checkouts on cancel. */
export function unchangedHead(wt: Pick<Worktree, 'path'> & Partial<Worktree>): boolean {
  const head = git(['rev-parse', '--verify', 'HEAD'], wt.path);
  return head.ok && head.stdout.trim() === wt.baseCommit;
}

/** Create a detached checkout of the exact commit resolved before worktree add. */
export function addWorktree(repoRoot: string, runId: string): Worktree | { error: string } {
  const root = subagentsDir('worktrees') ?? path.join(agentDir(), 'subagent-worktrees');
  try {
    if (!runId || path.basename(runId) !== runId || runId === '.' || runId === '..')
      throw new Error('Invalid worktree id');
    const baseCommit = run(repoRoot, ['rev-parse', '--verify', 'HEAD^{commit}']);
    const common = stamp(run(repoRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir']));
    fs.mkdirSync(root, { recursive: true });
    const wtPath = path.resolve(root, runId);
    // Never erase a previous run's only recovery copy.
    if (fs.existsSync(wtPath)) throw new Error(`Worktree already exists: ${wtPath}`);
    run(repoRoot, ['worktree', 'add', '--detach', '--force', path.join(fs.realpathSync(root), runId), baseCommit]);
    const identity = inspect(wtPath);
    if (identity.commonDir !== common || run(wtPath, ['rev-parse', 'HEAD']) !== baseCommit)
      throw new Error('Unexpected checkout');
    const wt = { path: wtPath, baseCommit, identity };
    created.set(wtPath, structuredClone(wt));
    return wt;
  } catch (err) {
    return { error: errorMessage(err) };
  }
}

export interface Handoff {
  status: string;
  patchPath: string | null;
  changedFiles: number;
  /** Absent on failure. SHA-256 of the empty patch for a successful clean capture. */
  patchSha256?: string;
  error?: string;
}

function digest(file: string): string {
  const hash = createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(64 * 1024);
    let n;
    while ((n = fs.readSync(fd, buf)) > 0) hash.update(buf.subarray(0, n));
    return hash.digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}

/** Use a disposable index AND object store, including for read-only comparisons. */
function snapshot(root: string, base: string, output: string): Omit<Handoff, 'patchPath'> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-snapshot-'));
  try {
    const objects = run(root, ['rev-parse', '--path-format=absolute', '--git-path', 'objects']);
    const env = {
      ...checkoutEnv(),
      GIT_INDEX_FILE: path.join(tmp, 'index'),
      GIT_OBJECT_DIRECTORY: tmp,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(objects),
      GIT_OPTIONAL_LOCKS: '0',
    };
    const local = (...args: string[]) =>
      run(
        root,
        ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.splitIndex=false', ...args],
        env,
      );
    // Keep the index's tracked set (including force-added ignored files), but not
    // stat caches, assume-unchanged or skip-worktree bits that can hide edits.
    const index = run(root, ['rev-parse', '--path-format=absolute', '--git-path', 'index']);
    let tree = 'HEAD';
    if (fs.existsSync(index)) {
      fs.copyFileSync(index, env.GIT_INDEX_FILE);
      // Resolve conflict stages from the working files only in our disposable index.
      if (local('ls-files', '--unmerged', '-z')) local('add', '-u', '--', '.');
      tree = local('write-tree');
      fs.unlinkSync(env.GIT_INDEX_FILE);
    }
    local('read-tree', tree);
    local('add', '-A', '--', '.');
    const diff = [
      'diff',
      '--cached',
      '--no-ext-diff',
      '--no-textconv',
      '--no-renames',
      '--ignore-submodules=none',
      '--no-color',
    ];
    const status = local(...diff, '--name-status', base, '--').replace(/^([A-Z])\t/gm, '$1  ');
    const changedFiles = status ? status.split('\n').length : 0;
    local(...diff, '--binary', '--full-index', '--src-prefix=a/', '--dst-prefix=b/', `--output=${output}`, base, '--');
    if ((fs.statSync(output).size === 0) !== (changedFiles === 0)) throw new Error('Incomplete Git patch');
    if (changedFiles) {
      // A short --output write can exit 0, even leaving an applicable prefix.
      const expected = local('write-tree');
      local('read-tree', base);
      local('apply', '--cached', '--whitespace=nowarn', '--', output);
      if (local('write-tree') !== expected) throw new Error('Incomplete Git patch');
    }
    return { status, changedFiles, patchSha256: digest(output) };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** Publish atomically only after rechecking identity. A failed capture never deletes an earlier patch. */
export function captureHandoff(worktree: string | Worktree, patchPath: string): Handoff {
  return capture(typeof worktree === 'string' ? created.get(worktree) : worktree, patchPath);
}

function capture(wt: Worktree | undefined, patchPath: string, input?: Verification): Handoff {
  try {
    if (!wt || !verifyWorktree(wt)) throw new Error('Invalid worktree identity');
    const parent = path.dirname(path.resolve(patchPath));
    fs.mkdirSync(parent, { recursive: true });
    const dir = fs.mkdtempSync(path.join(parent, '.capture-'));
    try {
      const output = path.join(dir, 'snapshot.patch');
      const result = snapshot(wt.path, wt.baseCommit, output);
      if (!verifyWorktree(wt)) throw new Error('Worktree identity changed during capture');
      if (result.changedFiles) {
        // A check can replace the entire delta. Preserve the builder's original
        // patch separately before publishing different bytes over it.
        if (input?.inputSha256 && result.patchSha256 !== input.inputSha256) {
          const backup = `${patchPath}.${input.inputSha256}.input`;
          if (digest(patchPath) !== input.inputSha256) throw new Error('Input patch changed during check');
          fs.copyFileSync(patchPath, path.join(dir, 'input'));
          fs.renameSync(path.join(dir, 'input'), backup);
          input.recoveryPath = backup;
        }
        fs.renameSync(output, patchPath);
      }
      return { ...result, patchPath: result.changedFiles ? patchPath : null };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  } catch (err) {
    return { status: '', patchPath: null, changedFiles: 0, error: errorMessage(err) };
  }
}

export interface HandoffCheck {
  /** Explicit shell command only. Never substitute task prose or a child's suggested check. */
  command: string;
  /** Re-evaluate effective bash permission AND parent trust for this command at each call. */
  authorized: (command: string) => boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface Verification {
  baseCommit: string;
  inputSha256?: string;
  exportSha256?: string;
  command?: string;
  exitCode?: number;
  outcome: 'not-run' | 'denied' | 'passed' | 'failed' | 'cancelled' | 'timed-out';
  verdict: 'same-patch' | 'recheck-required' | 'unverified';
  /** Original input retained when re-export fails, changes or becomes empty. */
  recoveryPath?: string;
}

/** Fail closed on ordinary prose accidentally passed as a command. This is not authorization. */
function commandStart(root: string, command: string): boolean {
  let rest = command.trimStart();
  // Strip leading NAME=value words only for the executable probe. Bash gets the original command.
  const assignment = /^[a-zA-Z_]\w*=(?:[^\s'"\\]|\\.|'[^']*'|"(?:[^"\\]|\\.)*")*\s+/u;
  for (let prefix; (prefix = assignment.exec(rest));) rest = rest.slice(prefix[0].length);
  const match = rest.match(/^(?:\(\s*)?(?:"([^"]+)"|'([^']+)'|([\w./:+-]+))(?=\s|$|[);&|])/u);
  const first = match?.[1] ?? match?.[2] ?? match?.[3];
  if (!first) return false;
  if ([':', 'cd', 'echo', 'exit', 'false', 'printf', 'set', 'test', 'true'].includes(first)) return true;
  const dirs = first.includes('/') ? [root] : (process.env.PATH ?? '').split(path.delimiter);
  return dirs.some((dir) => {
    try {
      const file = path.resolve(root, dir, first);
      fs.accessSync(file, fs.constants.X_OK);
      return fs.statSync(file).isFile();
    } catch {
      return false;
    }
  });
}

function runCheck(
  root: string,
  command: string,
  check: HandoffCheck,
): Promise<Pick<Verification, 'outcome' | 'exitCode'>> {
  return new Promise((resolve) => {
    const { signal, timeoutMs = 60_000 } = check;
    const limit = Number.isFinite(timeoutMs) ? Math.max(1, Math.min(timeoutMs, 300_000)) : 60_000;
    const child = spawn('bash', ['--noprofile', '--norc', '-c', command], {
      cwd: root,
      env: checkoutEnv(),
      detached: process.platform !== 'win32',
      stdio: 'ignore',
    });
    let stopped: 'cancelled' | 'timed-out' | undefined;
    const stop = (reason: typeof stopped) => {
      if (stopped || !child.pid) return;
      stopped = reason;
      try {
        if (process.platform === 'win32')
          spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { timeout: 5000 });
        else process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    };
    const abort = () => stop('cancelled');
    const timer = setTimeout(() => stop('timed-out'), limit);
    signal?.addEventListener('abort', abort, { once: true });
    child.once('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      resolve({ outcome: stopped ?? (code === 0 ? 'passed' : 'failed'), ...(code !== null && { exitCode: code }) });
    });
    child.once('error', () => {
      // Failed spawns also emit close, which owns timer/listener cleanup.
      resolve({ outcome: 'failed' });
    });
  });
}

/** Capture even on cancellation. A successful exit alone says nothing about the exported bytes. */
export async function captureVerifiedHandoff(
  worktree: Worktree,
  patchPath: string,
  check?: HandoffCheck,
): Promise<Handoff & { verification: Verification }> {
  const wt = { path: worktree.path, baseCommit: worktree.baseCommit, identity: { ...worktree.identity } };
  const input = captureHandoff(wt, patchPath);
  const verification: Verification = { baseCommit: wt.baseCommit, outcome: 'not-run', verdict: 'unverified' };
  if (input.patchPath && input.patchSha256) verification.inputSha256 = verification.exportSha256 = input.patchSha256;
  const command = check?.command;
  if (!input.patchPath || !check || typeof command !== 'string' || !commandStart(wt.path, command))
    return { ...input, verification };
  verification.command = command;
  const authorized = () => {
    try {
      return check.command === command && check.authorized(command) === true;
    } catch {
      return false;
    }
  };
  if (check.signal?.aborted) verification.outcome = 'cancelled';
  else if (!authorized()) verification.outcome = 'denied';
  else {
    if (verifyWorktree(wt) && !check.signal?.aborted) {
      Object.assign(verification, await runCheck(wt.path, command, check).catch(() => ({ outcome: 'failed' })));
    }
    const result = capture(wt, patchPath, verification);
    if (result.patchPath && result.patchSha256) verification.exportSha256 = result.patchSha256;
    else delete verification.exportSha256;
    if (!result.patchPath) verification.recoveryPath = input.patchPath;
    const stillAllowed = verification.outcome === 'passed' && authorized();
    if (check.signal?.aborted) verification.outcome = 'cancelled';
    else if (stillAllowed && result.patchPath && verifyWorktree(wt)) {
      verification.verdict = input.patchSha256 === result.patchSha256 ? 'same-patch' : 'recheck-required';
    }
    return { ...result, verification };
  }
  return { ...input, verification };
}

/** Compare only Git state. A newer HEAD is not the original snapshot, even if the files match. */
export function compareHandoff(
  root: string,
  record: Pick<Verification, 'baseCommit' | 'exportSha256'>,
): 'same-snapshot' | 'changed' | 'unknown' {
  try {
    if (!validCommit(record.baseCommit) || !record.exportSha256 || !/^[a-f0-9]{64}$/.test(record.exportSha256))
      return 'unknown';
    if (findRepoRoot(root) !== fs.realpathSync(root)) return 'unknown';
    const checkout = stamp(root);
    const head = () => run(root, ['rev-parse', '--verify', 'HEAD^{commit}']);
    if (head() !== record.baseCommit) return 'changed';
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-compare-'));
    try {
      const current = snapshot(root, record.baseCommit, path.join(dir, 'current.patch'));
      const again = snapshot(root, record.baseCommit, path.join(dir, 'second.patch'));
      if (stamp(root) !== checkout || head() !== record.baseCommit || current.patchSha256 !== again.patchSha256)
        return 'unknown';
      return current.patchSha256 === record.exportSha256 ? 'same-snapshot' : 'changed';
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  } catch {
    return 'unknown';
  }
}

/** Best-effort teardown. */
export function removeWorktree(repoRoot: string | null, wtPath: string): void {
  created.delete(wtPath);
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
