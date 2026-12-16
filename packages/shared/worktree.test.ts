import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addWorktree,
  captureHandoff,
  captureVerifiedHandoff,
  compareHandoff,
  verifyWorktree,
  type Worktree,
} from './worktree.js';

let dir: string;
let repo: string;
let wt: Worktree;
let patch: string;
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const write = (file: string, data = 'edited\n') => fs.writeFileSync(path.join(wt.path, file), data);
const sha = () => createHash('sha256').update(fs.readFileSync(patch)).digest('hex');
const authorized = () => true;

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pi-handoff-')));
  vi.stubEnv('PI_SUBAGENTS_DIR', path.join(dir, 'agent'));
  repo = path.join(dir, 'repo');
  patch = path.join(dir, 'result.patch');
  git(dir, 'init', '-q', repo);
  git(repo, 'config', 'user.name', 'test');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(repo, 'a'), 'initial\n');
  git(repo, 'add', 'a');
  git(repo, 'commit', '-qm', 'initial');
  const added = addWorktree(repo, 'run');
  if ('error' in added) throw new Error(added.error);
  wt = JSON.parse(JSON.stringify(added));
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('pinned worktree capture', () => {
  it.each(['newline', 'relative'])('supports %s worktree paths and administrative links', (mode) => {
    if (mode === 'newline') vi.stubEnv('PI_SUBAGENTS_DIR', path.join(dir, 'line\nbreak'));
    else git(repo, 'config', 'worktree.useRelativePaths', 'true');
    const added = addWorktree(repo, 'another');
    if ('error' in added) throw new Error(added.error);
    expect(verifyWorktree(added)).toBe(true);
  });

  it('captures unmerged contents and force-added files without resolving the real index', () => {
    write('a', 'left\n');
    git(wt.path, 'commit', '-qam', 'left');
    const left = git(wt.path, 'rev-parse', 'HEAD');
    git(wt.path, 'switch', '-q', '--detach', wt.baseCommit);
    write('a', 'right\n');
    git(wt.path, 'commit', '-qam', 'right');
    expect(() => execFileSync('git', ['cherry-pick', left], { cwd: wt.path, stdio: 'pipe' })).toThrow();
    expect(git(wt.path, 'ls-files', '--unmerged')).not.toBe('');
    write('.gitignore', 'ignored\n');
    write('ignored');
    git(wt.path, 'add', '-f', 'ignored');
    const index = git(wt.path, 'rev-parse', '--git-path', 'index');
    const before = fs.readFileSync(index);
    expect(captureHandoff(wt, patch)).toMatchObject({ changedFiles: 3, patchPath: patch });
    expect(fs.readFileSync(index)).toEqual(before);
    git(repo, 'apply', patch);
    expect(fs.readFileSync(path.join(repo, 'a'), 'utf8')).toContain('<<<<<<<');
    expect(fs.readFileSync(path.join(repo, 'ignored'), 'utf8')).toBe('edited\n');
  });

  it('refuses a truncated but still applicable diff even if Git reports success', async () => {
    write('a');
    expect(captureHandoff(wt, patch).changedFiles).toBe(1);
    const prior = sha();
    write('a', 'a later version\n');
    write('z');
    // Emulate a successful --output write that stopped at the next file boundary.
    const shim = path.join(dir, 'git');
    const real = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    fs.writeFileSync(
      shim,
      `#!/bin/sh
set -e
"${real}" "$@"
for arg; do
  case "$arg" in
    --output=*)
      file=\${arg#--output=}
      awk '/^diff --git / && ++seen == 2 {exit} {print}' "$file" > "$file.short"
      mv "$file.short" "$file" ;;
  esac
done
`,
      { mode: 0o700 },
    );
    vi.stubEnv('PATH', dir + path.delimiter + process.env.PATH);
    const auth = vi.fn(authorized);
    const result = await captureVerifiedHandoff(wt, patch, { command: 'true', authorized: auth });
    expect(result.error).toContain('Incomplete Git patch');
    expect(result.verification.verdict).toBe('unverified');
    expect(auth).not.toHaveBeenCalled();
    expect(sha()).toBe(prior);
  });

  it('retains commit-only edits on both the old string API and a resumed record', () => {
    write('a');
    git(wt.path, 'commit', '-qam', 'child commit');
    expect(wt.baseCommit).not.toBe(git(wt.path, 'rev-parse', 'HEAD'));
    expect(captureHandoff(wt.path, patch).changedFiles).toBe(1);
    const hash = sha();
    expect(captureHandoff(wt, patch)).toMatchObject({ changedFiles: 1, patchSha256: hash });
    git(repo, 'apply', '--check', patch);
  });

  it('combines commits, staged, dirty, large untracked and binary files without touching the index', () => {
    write('a');
    git(wt.path, 'commit', '-qam', 'commit');
    write('staged');
    git(wt.path, 'add', 'staged');
    write('staged', 'latest\n');
    write('big', '1234567890\n'.repeat(110_000));
    const bytes = Buffer.from([0, 128, 255]);
    fs.writeFileSync(path.join(wt.path, 'binary'), bytes);
    const index = git(wt.path, 'rev-parse', '--git-path', 'index');
    const before = fs.readFileSync(index);
    expect(captureHandoff(wt, patch)).toMatchObject({ changedFiles: 4, patchPath: patch });
    expect(fs.readFileSync(index)).toEqual(before);
    git(repo, 'apply', patch);
    expect(fs.readFileSync(path.join(repo, 'binary'))).toEqual(bytes);
    expect(fs.readFileSync(path.join(repo, 'staged'), 'utf8')).toBe('latest\n');
  });

  it('does not let index flags hide worktree edits or lose force-added files', () => {
    git(wt.path, 'update-index', '--assume-unchanged', 'a');
    write('a');
    write('.gitignore', 'ignored\n');
    write('ignored');
    git(wt.path, 'add', '-f', 'ignored');
    expect(captureHandoff(wt, patch).changedFiles).toBe(3);
    expect(git(wt.path, 'ls-files', '-v', 'a')).toBe('h a');
  });

  it('distinguishes a clean checkout from export failure and preserves the prior patch', async () => {
    const check = vi.fn(authorized);
    const clean = await captureVerifiedHandoff(wt, patch, { command: 'touch marker', authorized: check });
    expect(clean).toMatchObject({ changedFiles: 0, patchPath: null, verification: { outcome: 'not-run' } });
    expect(clean.error).toBeUndefined();
    expect(check).not.toHaveBeenCalled();
    write('a');
    captureHandoff(wt, patch);
    const hash = sha();
    expect(captureHandoff(wt, path.join(patch, 'bad')).error).toBeTruthy();
    expect(sha()).toBe(hash);
  });

  it('rejects a copied checkout with the original git link, an attached branch and a missing registration', () => {
    const old = `${wt.path}.old`;
    fs.renameSync(wt.path, old);
    fs.cpSync(old, wt.path, { recursive: true });
    expect(verifyWorktree(wt)).toBe(false);
    expect(captureHandoff(wt, patch).error).toBeTruthy();
    fs.rmSync(wt.path, { recursive: true });
    fs.renameSync(old, wt.path);
    git(wt.path, 'switch', '-qc', 'branch');
    expect(verifyWorktree(wt)).toBe(false);
    git(wt.path, 'switch', '-q', '--detach');
    fs.unlinkSync(git(wt.path, 'rev-parse', '--git-path', 'gitdir'));
    expect(verifyWorktree(wt)).toBe(false);
  });
});

describe('check evidence', () => {
  it('binds success to the exact export and compares a trusted checkout without staging or replay', async () => {
    write('a');
    const command = `test "$PWD" = '${wt.path}' && echo x >> '${dir}/calls'`;
    const { verification } = await captureVerifiedHandoff(wt, patch, { command, authorized });
    expect(verification).toMatchObject({
      outcome: 'passed',
      verdict: 'same-patch',
      inputSha256: sha(),
      exportSha256: sha(),
      baseCommit: wt.baseCommit,
    });
    const index = path.join(repo, '.git/index');
    const before = fs.readFileSync(index);
    expect(compareHandoff(repo, verification)).toBe('changed');
    fs.writeFileSync(path.join(repo, 'a'), 'edited\n');
    expect(compareHandoff(repo, verification)).toBe('same-snapshot');
    fs.writeFileSync(path.join(repo, 'extra'), 'extra');
    expect(compareHandoff(repo, verification)).toBe('changed');
    expect(compareHandoff(dir, verification)).toBe('unknown');
    expect(fs.readFileSync(index)).toEqual(before);
    expect(fs.readFileSync(path.join(dir, 'calls'), 'utf8')).toBe('x\n');
    fs.unlinkSync(path.join(repo, 'extra'));
    git(repo, 'commit', '--allow-empty', '-qm', 'new base');
    expect(compareHandoff(repo, verification)).toBe('changed');
  });

  it('exports post-command changes but does not attest them', async () => {
    write('a');
    const { verification } = await captureVerifiedHandoff(wt, patch, { command: 'echo changed > new', authorized });
    expect(verification).toMatchObject({ outcome: 'passed', verdict: 'recheck-required', exportSha256: sha() });
    expect(verification.inputSha256).not.toBe(sha());
    expect(createHash('sha256').update(fs.readFileSync(verification.recoveryPath!)).digest('hex')).toBe(
      verification.inputSha256,
    );
    expect(fs.readFileSync(patch, 'utf8')).toContain('+changed');
  });

  it('skips empty or unauthorized commands, and rechecks grants after success', async () => {
    write('a');
    const blank = await captureVerifiedHandoff(wt, patch, { command: '  ', authorized });
    expect(blank.verification.outcome).toBe('not-run');
    const prose = await captureVerifiedHandoff(wt, patch, { command: 'Please verify this; touch marker', authorized });
    expect(prose.verification.outcome).toBe('not-run');
    const denied = await captureVerifiedHandoff(wt, patch, { command: 'touch marker', authorized: () => false });
    expect(denied.verification.outcome).toBe('denied');
    expect(fs.existsSync(path.join(wt.path, 'marker'))).toBe(false);
    const grant = vi.fn(() => false).mockReturnValueOnce(true);
    const changed = await captureVerifiedHandoff(wt, patch, { command: 'true', authorized: grant });
    expect(changed.verification).toMatchObject({ outcome: 'passed', verdict: 'unverified' });
  });

  it('accepts leading environment assignments only on authorized checks', async () => {
    write('a');
    const command = 'CI=1 LABEL="a b" bash -c \'test "$CI:$LABEL" = "1:a b"\'';
    const allowed = await captureVerifiedHandoff(wt, patch, { command, authorized });
    expect(allowed.verification).toMatchObject({ outcome: 'passed', verdict: 'same-patch' });
    const blocked = await captureVerifiedHandoff(wt, patch, { command, authorized: () => false });
    expect(blocked.verification.outcome).toBe('denied');
  });

  it('never verifies an unchanged patch after command failure', async () => {
    write('a');
    const result = await captureVerifiedHandoff(wt, patch, { command: 'exit 1', authorized });
    expect(result.verification).toMatchObject({
      outcome: 'failed',
      exitCode: 1,
      verdict: 'unverified',
      exportSha256: sha(),
    });
  });

  it('keeps the original patch when a check removes the entire delta', async () => {
    write('a');
    const result = await captureVerifiedHandoff(wt, patch, { command: 'git restore a', authorized });
    expect(result.patchPath).toBeNull();
    expect(result.verification).toMatchObject({
      outcome: 'passed',
      verdict: 'unverified',
      recoveryPath: patch,
      inputSha256: sha(),
    });
  });

  it('captures a pre-cancelled run without starting the command', async () => {
    write('a');
    const result = await captureVerifiedHandoff(wt, patch, {
      command: 'touch marker',
      authorized,
      signal: AbortSignal.abort(),
    });
    expect(result.verification).toMatchObject({ outcome: 'cancelled', verdict: 'unverified', exportSha256: sha() });
    expect(fs.existsSync(path.join(wt.path, 'marker'))).toBe(false);
  });

  it('retains a recovery patch after identity loss during a passing check', async () => {
    write('a');
    const result = await captureVerifiedHandoff(wt, patch, { command: 'mv .git missing', authorized });
    expect(result.error).toBeTruthy();
    expect(result.verification).toMatchObject({
      outcome: 'passed',
      verdict: 'unverified',
      recoveryPath: patch,
      inputSha256: sha(),
    });
    expect(result.verification.exportSha256).toBeUndefined();
  });

  it.each(['cancelled', 'timed-out'] as const)(
    'terminates descendants and retains recovery data when %s',
    async (outcome) => {
      write('a');
      const controller = new AbortController();
      const pending = captureVerifiedHandoff(wt, patch, {
        command: `(sleep 0.5; touch '${dir}/orphan') & wait`,
        authorized,
        timeoutMs: outcome === 'timed-out' ? 75 : 3000,
        signal: controller.signal,
      });
      if (outcome === 'cancelled') setTimeout(() => controller.abort(), 75);
      const result = await pending;
      expect(result.verification).toMatchObject({ outcome, verdict: 'unverified', exportSha256: sha() });
      await new Promise((resolve) => setTimeout(resolve, 550));
      expect(fs.existsSync(path.join(dir, 'orphan'))).toBe(false);
    },
  );
});
