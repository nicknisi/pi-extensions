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

function registeredGitFile(admin: string): string {
  const target = fs.readFileSync(path.join(admin, 'gitdir'), 'utf8').replace(/\n$/, '');
  return fs.realpathSync(path.resolve(admin, target));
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
    registeredGitFile(dir) !== gitFile ||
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
      stamp(wt.path) !== wt.identity.root ||
      stamp(path.join(wt.path, '.git')) !== wt.identity.gitFile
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

/** An export can precede a later write. Never force a cancellation cleanup. */
export function removeCleanWorktree(wt: Partial<Worktree> & { path: string; repoRoot?: string | undefined }): boolean {
  if (!wt.repoRoot || !verifyWorktree(wt)) return false;
  try {
    const local = (...args: string[]) => run(wt.path, ['-c', 'core.fsmonitor=false', ...args]);
    if (local('rev-parse', 'HEAD') !== wt.baseCommit) return false;
    if (!unchangedFiles(wt.path)) return false;
    if (
      !verifyWorktree(wt) ||
      local('rev-parse', 'HEAD') !== wt.baseCommit ||
      !git(['-C', wt.repoRoot, '-c', 'core.fsmonitor=false', 'worktree', 'remove', wt.path]).ok
    )
      return false;
    created.delete(wt.path);
    return true;
  } catch {
    return false;
  }
}

function unchangedFiles(root: string): boolean {
  const local = (...args: string[]) => run(root, ['-c', 'core.fsmonitor=false', ...args]);
  // Without exclude rules this includes ignored files.
  if (local('ls-files', '--others', '--directory', '-z')) return false;
  if (local('diff-index', '--cached', '--name-only', 'HEAD', '--')) return false;
  // A clean filter can normalize away a real edit. Compare raw bytes with
  // ordinary stage-0 blobs; retain symlinks, gitlinks and hidden entries.
  for (const entry of local('ls-files', '--stage', '-v', '-z').split('\0')) {
    if (!entry) continue;
    const match = /^H 100(?:644|755) ([a-f0-9]+) 0\t(.+)$/s.exec(entry);
    if (!match || entry.includes('\ufffd')) return false;
    const file = path.join(root, match[2]!);
    const stat = fs.lstatSync(file);
    if (
      !stat.isFile() ||
      Boolean(stat.mode & 0o100) !== entry.startsWith('H 100755') ||
      digest(file, match[1]) !== match[1]
    )
      return false;
  }
  return true;
}

// inspect may itself have failed. Require reciprocal links to this repo, and
// never fall back to recursively deleting an unrecognized path.
function linkedTo(checkout: string, commonDir: string): boolean {
  const file = path.join(checkout, '.git');
  if (!fs.lstatSync(file).isFile()) return false;
  const link = fs.readFileSync(file, 'utf8').replace(/\n$/, '');
  if (!link.startsWith('gitdir: ')) return false;
  const admin = path.resolve(checkout, link.slice('gitdir: '.length));
  return path.dirname(admin) === path.join(commonDir, 'worktrees') && registeredGitFile(admin) === file;
}

/** Create a detached checkout of the exact commit resolved before worktree add. */
export function addWorktree(
  repoRoot: string,
  runId: string,
  { legacyPathLookup = true }: { legacyPathLookup?: boolean } = {},
): Worktree | { error: string; retainedPath?: string } {
  const root = subagentsDir('worktrees') ?? path.join(agentDir(), 'subagent-worktrees');
  try {
    if (!runId || path.basename(runId) !== runId || runId === '.' || runId === '..')
      throw new Error('Invalid worktree id');
    const baseCommit = run(repoRoot, ['rev-parse', '--verify', 'HEAD^{commit}']);
    const commonDir = run(repoRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    const common = stamp(commonDir);
    fs.mkdirSync(root, { recursive: true });
    const wtPath = path.resolve(root, runId);
    // Never erase a previous run's only recovery copy.
    if (fs.existsSync(wtPath)) throw new Error(`Worktree already exists: ${wtPath}`);
    // Reserve the directory before Git (including post-checkout hooks) can touch it.
    fs.mkdirSync(wtPath);
    const owned = stamp(wtPath);
    const checkout = fs.realpathSync(wtPath);
    let identity: Worktree['identity'];
    try {
      run(repoRoot, ['worktree', 'add', '--detach', '--force', checkout, baseCommit]);
      identity = inspect(wtPath);
      if (identity.root !== owned || identity.commonDir !== common || run(wtPath, ['rev-parse', 'HEAD']) !== baseCommit)
        throw new Error('Unexpected checkout');
    } catch (err) {
      try {
        if (stamp(wtPath) === owned && stamp(commonDir) === common) {
          // A post-checkout hook can fail after Git registered the worktree.
          if (!fs.existsSync(path.join(checkout, '.git'))) fs.rmdirSync(wtPath);
          else if (
            linkedTo(checkout, commonDir) &&
            run(checkout, ['rev-parse', 'HEAD^{tree}']) === run(repoRoot, ['rev-parse', `${baseCommit}^{tree}`]) &&
            unchangedFiles(checkout) &&
            stamp(wtPath) === owned &&
            linkedTo(checkout, commonDir)
          )
            git(['-c', 'core.fsmonitor=false', 'worktree', 'remove', checkout], repoRoot);
        }
      } catch {
        // Preserve the original setup error if ownership is uncertain or cleanup fails.
      }
      // Keep the original error shape for standalone callers.
      if (!legacyPathLookup && fs.existsSync(wtPath)) return { error: errorMessage(err), retainedPath: wtPath };
      throw err;
    }
    const wt = { path: wtPath, baseCommit, identity };
    if (legacyPathLookup) created.set(wtPath, structuredClone(wt));
    else created.delete(wtPath);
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

function digest(file: string, gitBlob?: string): string {
  const hash = createHash(gitBlob?.length === 40 ? 'sha1' : 'sha256');
  const fd = fs.openSync(file, 'r');
  try {
    if (gitBlob) hash.update(`blob ${fs.fstatSync(fd).size}\0`);
    const buf = Buffer.allocUnsafe(64 * 1024);
    let n;
    while ((n = fs.readSync(fd, buf)) > 0) hash.update(buf.subarray(0, n));
    return hash.digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}

export function matchesFileDigest(file: string, expected: string) {
  try {
    return fs.lstatSync(file).isFile() && digest(file) === expected;
  } catch {
    return false;
  }
}

// A separate git directory also leaves a .git file. Require a matching path
// and URL in the .gitmodules blob actually included in the export.
function submodulePaths(local: (...args: string[]) => string): Set<string> {
  const paths = new Set<string>();
  if (!local('ls-files', '--', '.gitmodules')) return paths;
  const config = new Map<string, string>();
  for (const item of local('config', '--blob', ':.gitmodules', '--null', '--list').split('\0')) {
    const split = item.indexOf('\n');
    if (split > 0) config.set(item.slice(0, split), item.slice(split + 1));
  }
  for (const [key, value] of config) {
    if (/^submodule\..+\.path$/s.test(key) && config.get(key.replace(/\.path$/, '.url'))?.trim()) paths.add(value);
  }
  return paths;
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
    const sparse: string[] = [];
    let tree = 'HEAD';
    if (fs.existsSync(index)) {
      fs.copyFileSync(index, env.GIT_INDEX_FILE);
      // A skip-worktree bit permits absence, not ignoring a present edit.
      for (const entry of local('ls-files', '-t', '-z').split('\0')) {
        if (!entry.startsWith('S ')) continue;
        const file = entry.slice(2);
        if (file.includes('\ufffd')) throw new Error('Cannot verify sparse Git path encoding');
        if (!fs.lstatSync(path.join(root, file), { throwIfNoEntry: false })) sparse.push(file);
      }
      // write-tree rejects conflicts and drops intent-to-add entries (even forced
      // ignored files). Materialize just those paths before rebuilding the index.
      const pending = local('diff-files', '--name-only', '--diff-filter=AU', '-z', '--').split('\0').filter(Boolean);
      if (pending.some((file) => file.includes('\ufffd'))) throw new Error('Cannot verify Git path encoding');
      if (pending.length) local('--literal-pathspecs', 'add', '-u', '--sparse', '--', ...pending);
      tree = local('write-tree');
      fs.unlinkSync(env.GIT_INDEX_FILE);
    }
    local('read-tree', tree);
    if (sparse.length) local('--literal-pathspecs', 'update-index', '--skip-worktree', '--', ...sparse);
    local('add', '-A', '--sparse', '--', '.');
    // Compare against the pinned base, not the child's index: a builder can
    // stage an embedded repository whose objects still live only in this checkout.
    const raw = local('diff', '--cached', '--raw', '-z', '--no-renames', '--ignore-submodules=none', base, '--').split(
      '\0',
    );
    const exported = new Set<string>();
    let modules: Set<string> | undefined;
    for (let i = 0; i < raw.length - 1; i += 2) {
      const file = raw[i + 1]!;
      if (file.includes('\ufffd')) throw new Error('Cannot verify Git path encoding');
      exported.add(file);
      if (!/^:(?!160000 )\d+ 160000 /.test(raw[i]!)) continue;
      modules ??= submodulePaths(local);
      if (!modules.has(file) || !fs.lstatSync(path.join(root, file, '.git'), { throwIfNoEntry: false })?.isFile()) {
        throw new Error('Cannot export an embedded nested repository');
      }
    }
    // Gitlinks cannot represent uncommitted content in nested repositories.
    const unstaged = local('diff-files', '--raw', '--ignore-submodules=none', '--');
    if (/^:160000 /m.test(unstaged)) throw new Error('Cannot export dirty submodule contents');
    if (unstaged || local('ls-files', '--others', '--exclude-standard', '-z'))
      throw new Error('Worktree changed during capture');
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
    // A later working version wins for partially staged paths. A path that
    // returned to the base, however, would disappear from the patch entirely.
    if (tree !== 'HEAD') {
      const changesFrom = (ref: string) =>
        local(
          'diff-tree',
          '-r',
          '--name-only',
          '-z',
          '--no-renames',
          '--ignore-submodules=none',
          ref,
          tree,
          '--',
        ).split('\0');
      // Only paths differing from both HEAD and the launch base can be index-only.
      const absent = new Set(changesFrom(base).filter((file) => file && !exported.has(file)));
      if (absent.size && changesFrom('HEAD').some((file) => absent.has(file)))
        throw new Error('Index-only changes require manual recovery');
    }
    local(
      ...diff,
      '--unified=3',
      '--submodule=short',
      '--binary',
      '--full-index',
      '--src-prefix=a/',
      '--dst-prefix=b/',
      `--output=${output}`,
      base,
      '--',
    );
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

// Publish an independent copy before a command can erase the checkout delta.
// A prior attempt's recovery file may still be referenced by an older receipt.
function preserveInput(patchPath: string, backup: string, sha: string): boolean {
  if (fs.existsSync(backup)) {
    if (!fs.lstatSync(backup).isFile() || digest(backup) !== sha) throw new Error('Invalid recovery patch');
    return false;
  }
  const dir = fs.mkdtempSync(path.join(path.dirname(patchPath), '.capture-'));
  try {
    const copy = path.join(dir, 'input');
    fs.copyFileSync(patchPath, copy);
    if (digest(copy) !== sha) throw new Error('Input patch changed during check');
    fs.renameSync(copy, backup);
    return true;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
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
      // A clean retry also supersedes the old receipt. Keep the prior patch
      // discoverable even if there is no new patch to rename over it.
      if (!input && fs.existsSync(patchPath)) {
        const prior = digest(patchPath);
        if (prior !== result.patchSha256) preserveInput(patchPath, `${patchPath}.${prior}.input`, prior);
      }
      if (result.changedFiles) {
        if (input?.inputSha256 && result.patchSha256 !== input.inputSha256 && digest(patchPath) !== input.inputSha256)
          throw new Error('Input patch changed during check');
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
  /** Child wall-clock deadline, including time spent capturing the input. */
  deadline?: number;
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

// Probe without invoking a shell or evaluating any of the command before authorization.
const bashBuiltins = new Set(
  `. : [ alias bg bind break builtin caller cd command compgen complete compopt continue
  declare dirs disown echo enable eval exec exit export false fc fg getopts hash help history jobs kill let local
  logout mapfile popd printf pushd pwd read readarray readonly return set shift shopt source suspend test times
  trap true type typeset ulimit umask unalias unset wait`.split(/\s+/),
);

/** Fail closed on ordinary prose accidentally passed as a command. This is not authorization. */
function commandStart(root: string, command: string): boolean {
  let rest = command.trimStart().replace(/^(?:!\s+)+/u, '');
  // Strip leading NAME=value words only for the executable probe. Bash gets the original command.
  const assignment = /^[a-zA-Z_]\w*=(?:[^\s'"\\]|\\.|'[^']*'|"(?:[^"\\]|\\.)*")*\s+/u;
  for (let prefix; (prefix = assignment.exec(rest));) rest = rest.slice(prefix[0].length);
  if (/^\[\[\s/.test(rest) || rest.startsWith('((')) return true;
  if (/^if\s/.test(rest)) return /[;\n]\s*then\b/.test(rest);
  if (/^(?:while|until|for|select)\s/.test(rest)) return /[;\n]\s*do\b/.test(rest);
  const match = rest.match(/^(?:\(\s*)?(?:"([^"]+)"|'([^']+)'|([\w./:+-]+|\[))(?=\s|$|[);&|])/u);
  const first = match?.[1] ?? match?.[2] ?? match?.[3];
  if (!first) return false;
  if (bashBuiltins.has(first)) return true;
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

// A hard-killed host cannot run its abort handler. Only this group leader
// and its watcher inherit the host pipe; the configured command never sees it.
const HOST_BOUND_CHECK = `( IFS= read -r _ <&3 || kill -KILL -- "-$$" ) &
watch=$!
bash --noprofile --norc -c "$1" 3<&-
status=$?
kill "$watch" 2>/dev/null
wait "$watch" 2>/dev/null
exit "$status"`;

function runCheck(
  root: string,
  command: string,
  check: HandoffCheck,
): Promise<Pick<Verification, 'outcome' | 'exitCode'>> {
  return new Promise((resolve) => {
    const { signal, timeoutMs = 60_000 } = check;
    const remaining = (check.deadline ?? Infinity) - Date.now();
    if (remaining <= 0) return resolve({ outcome: 'timed-out' });
    const limit = Math.min(remaining, Number.isFinite(timeoutMs) ? Math.max(1, Math.min(timeoutMs, 300_000)) : 60_000);
    const posix = process.platform !== 'win32';
    const args = posix ? [HOST_BOUND_CHECK, 'pi-verify', command] : [command];
    const child = spawn('bash', ['--noprofile', '--norc', '-c', ...args], {
      cwd: root,
      env: checkoutEnv(),
      detached: posix,
      stdio: posix ? ['ignore', 'ignore', 'ignore', 'pipe'] : 'ignore',
    });
    let stopped: 'cancelled' | 'timed-out' | 'failed' | undefined;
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
      // The shell exited but a background writer may still own the isolated group.
      if (!stopped && child.pid && process.platform !== 'win32') {
        try {
          process.kill(-child.pid, 0);
          stop('failed');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') stopped = 'failed';
        }
      }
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
  authorizeCapture: () => boolean = () => true,
): Promise<Handoff & { verification: Verification }> {
  const canCapture = () => {
    try {
      return authorizeCapture() === true;
    } catch {
      return false;
    }
  };
  const wt = { path: worktree.path, baseCommit: worktree.baseCommit, identity: { ...worktree.identity } };
  const verification: Verification = { baseCommit: wt.baseCommit, outcome: 'not-run', verdict: 'unverified' };
  const denied = () => {
    delete verification.exportSha256;
    return { status: '', patchPath: null, changedFiles: 0, error: 'Checkout authorization lost', verification };
  };
  if (!canCapture()) return denied();
  const input = captureHandoff(wt, patchPath);
  if (input.patchPath && input.patchSha256) verification.inputSha256 = verification.exportSha256 = input.patchSha256;
  const command = check?.command;
  const sha = input.patchSha256;
  if (!input.patchPath || !sha || !check || typeof command !== 'string' || !commandStart(wt.path, command))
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
    const backup = `${patchPath}.${sha}.input`;
    let fresh: boolean;
    try {
      fresh = preserveInput(patchPath, backup, sha);
      if (canCapture() && verifyWorktree(wt) && !check.signal?.aborted) {
        Object.assign(verification, await runCheck(wt.path, command, check).catch(() => ({ outcome: 'failed' })));
      }
      // Revalidate before overwriting the mutable handoff or advertising recovery.
      preserveInput(patchPath, backup, sha);
    } catch (err) {
      delete verification.exportSha256;
      return { status: '', patchPath: null, changedFiles: 0, error: errorMessage(err), verification };
    }
    if (!canCapture()) {
      verification.recoveryPath = backup;
      return denied();
    }
    const result = capture(wt, patchPath, verification);
    if (result.patchPath && result.patchSha256) verification.exportSha256 = result.patchSha256;
    else delete verification.exportSha256;
    if (result.patchSha256 !== sha || check.signal?.aborted) verification.recoveryPath = backup;
    else if (fresh) {
      try {
        fs.unlinkSync(backup);
      } catch {
        // A redundant recovery copy is harmless.
      }
    }
    const stillAllowed = verification.outcome === 'passed' && authorized();
    if (check.signal?.aborted) verification.outcome = 'cancelled';
    else if (stillAllowed && result.patchPath && canCapture() && verifyWorktree(wt)) {
      verification.verdict = input.patchSha256 === result.patchSha256 ? 'same-patch' : 'recheck-required';
    }
    return { ...result, verification };
  }
  return { ...input, verification };
}

/** Compare only Git state. A newer HEAD is not the original snapshot, even if the files match. */
export function compareHandoff(
  cwd: string,
  record: Pick<Verification, 'baseCommit' | 'exportSha256'>,
): 'same-snapshot' | 'changed' | 'unknown' {
  try {
    if (!validCommit(record.baseCommit) || !record.exportSha256 || !/^[a-f0-9]{64}$/.test(record.exportSha256))
      return 'unknown';
    const root = findRepoRoot(cwd);
    if (!root || !path.isAbsolute(root)) return 'unknown';
    const actual = fs.realpathSync(cwd);
    if (actual !== root && !actual.startsWith(root + path.sep)) return 'unknown';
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
