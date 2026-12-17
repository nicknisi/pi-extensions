import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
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
  removeCleanWorktree,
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

  it.each(['unexpected HEAD', 'attached HEAD', 'replacement'] as const)(
    'rolls back only its own checkout on %s',
    (mode) => {
      const target = path.join(path.dirname(wt.path), 'second');
      const before = git(repo, 'worktree', 'list', '--porcelain');
      const hooks = path.join(dir, 'hooks');
      fs.mkdirSync(hooks);
      git(repo, 'config', 'core.hooksPath', hooks);
      const action = {
        'unexpected HEAD': 'git commit --allow-empty -qm unexpected',
        'attached HEAD': 'git symbolic-ref HEAD refs/heads/other',
        replacement: 'mv "$PWD" "$PWD.old"; cp -R "$PWD.old" "$PWD"; touch "$PWD/keep"',
      }[mode];
      git(repo, 'branch', 'other');
      fs.writeFileSync(path.join(hooks, 'post-checkout'), `#!/bin/sh\nset -e\n${action}\n`, { mode: 0o700 });
      expect(addWorktree(repo, 'second')).toEqual({
        error: mode === 'attached HEAD' ? 'Not a registered detached worktree' : 'Unexpected checkout',
      });
      if (mode === 'replacement') {
        expect(fs.existsSync(path.join(target, 'keep'))).toBe(true);
        expect(git(repo, 'worktree', 'list', '--porcelain')).toContain(`worktree ${target}`);
      } else {
        expect(fs.existsSync(target)).toBe(false);
        expect(git(repo, 'worktree', 'list', '--porcelain')).toBe(before);
      }
    },
  );

  it('keeps ignored edits written by a failing setup hook', () => {
    const hooks = path.join(dir, 'failing-hooks');
    fs.mkdirSync(hooks);
    git(repo, 'config', 'core.hooksPath', hooks);
    fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '\nkeep\n');
    fs.writeFileSync(path.join(hooks, 'post-checkout'), '#!/bin/sh\necho progress > keep\nexit 1\n', { mode: 0o700 });
    const result = addWorktree(repo, 'dirty', { legacyPathLookup: false });
    const target = path.join(path.dirname(wt.path), 'dirty');
    expect(result).toMatchObject({ error: expect.any(String), retainedPath: target });
    expect(fs.readFileSync(path.join(target, 'keep'), 'utf8')).toBe('progress\n');
  });

  it('cleans a registered checkout even when post-checkout returns a failure', () => {
    const hooks = path.join(dir, 'failing-hooks');
    fs.mkdirSync(hooks);
    git(repo, 'config', 'core.hooksPath', hooks);
    fs.writeFileSync(path.join(hooks, 'post-checkout'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
    const before = git(repo, 'worktree', 'list', '--porcelain');
    expect(addWorktree(repo, 'retry')).toHaveProperty('error');
    expect(git(repo, 'worktree', 'list', '--porcelain')).toBe(before);
    expect(fs.existsSync(path.join(path.dirname(wt.path), 'retry'))).toBe(false);
  });

  it.each(['unstaged', 'staged', 'separate'])('rejects an embedded nested repository (%s)', (mode) => {
    const nested = path.join(wt.path, 'unique');
    const options = mode === 'separate' ? ['--separate-git-dir', path.join(dir, 'admin')] : [];
    git(wt.path, 'init', '-q', ...options, 'unique');
    fs.writeFileSync(path.join(nested, 'only-copy'), 'keep');
    git(nested, 'add', 'only-copy');
    git(
      nested,
      '-c',
      'commit.gpgsign=false',
      '-c',
      'user.email=t@example.org',
      '-c',
      'user.name=Test',
      'commit',
      '-qm',
      'only commit',
    );
    if (mode === 'separate') write('.gitmodules', '[submodule "other"]\npath = other\nurl = ../other\n');
    if (mode !== 'unstaged') git(wt.path, '-c', 'advice.addEmbeddedRepo=false', 'add', 'unique');
    expect(captureHandoff(wt, patch).error).toMatch(/nested repository/);
    expect(git(nested, 'show', 'HEAD:only-copy')).toBe('keep');
  });

  it('allows Git to remove an unchanged checkout with ordinary tracked files', () => {
    expect(removeCleanWorktree({ ...wt, repoRoot: repo })).toBe(true);
    expect(fs.existsSync(wt.path)).toBe(false);
    expect(git(repo, 'worktree', 'list', '--porcelain')).not.toContain(wt.path);
  });

  it('retains a clean checkout if a writer commits during the file scan', () => {
    const real = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    fs.writeFileSync(
      path.join(dir, 'git'),
      `#!/bin/sh
set -e
"${real}" "$@"
case "$*" in
  *'ls-files --stage '*)
    echo saved > late
    "${real}" add late
    "${real}" commit -qm late ;;
esac
`,
      { mode: 0o700 },
    );
    vi.stubEnv('PATH', dir + path.delimiter + process.env.PATH);
    expect(removeCleanWorktree({ ...wt, repoRoot: repo })).toBe(false);
    expect(git(wt.path, 'show', 'HEAD:late')).toBe('saved');
  });

  it('never removes bytes a Git clean filter would conceal', () => {
    git(repo, 'config', 'filter.normalize.clean', 'sed s/changed/initial/');
    fs.writeFileSync(path.join(repo, '.git', 'info', 'attributes'), 'a filter=normalize\n');
    write('a', 'changed\n');
    expect(git(wt.path, 'status', '--porcelain')).toBe('');
    expect(removeCleanWorktree({ ...wt, repoRoot: repo })).toBe(false);
    expect(fs.readFileSync(path.join(wt.path, 'a'), 'utf8')).toBe('changed\n');
  });

  it('leaves an existing checkout alone', () => {
    write('keep');
    expect(addWorktree(repo, 'run')).toEqual({ error: `Worktree already exists: ${wt.path}` });
    expect(verifyWorktree(wt)).toBe(true);
    expect(fs.existsSync(path.join(wt.path, 'keep'))).toBe(true);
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

  it('captures forced intent-to-add contents without staging other ignored files', () => {
    fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '\nignored*\n');
    write('ignored');
    write('ignored-other');
    git(wt.path, 'add', '-Nf', 'ignored');
    write('a');
    const index = git(wt.path, 'rev-parse', '--git-path', 'index');
    const before = fs.readFileSync(index);
    expect(captureHandoff(wt, patch)).toMatchObject({ changedFiles: 2, patchPath: patch });
    expect(fs.readFileSync(index)).toEqual(before);
    git(repo, 'apply', patch);
    expect(fs.readFileSync(path.join(repo, 'ignored'), 'utf8')).toBe('edited\n');
    expect(fs.existsSync(path.join(repo, 'ignored-other'))).toBe(false);
  });

  it.each(['a', 'late'])('rejects a write to %s immediately after disposable staging', (file) => {
    write('a');
    expect(captureHandoff(wt, patch).changedFiles).toBe(1);
    const prior = sha();
    const real = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    fs.writeFileSync(
      path.join(dir, 'git'),
      `#!/bin/sh
set -e
"${real}" "$@"
case "$*" in
  *'add -A '*) echo 'late edit' > ${file} ;;
esac
`,
      { mode: 0o700 },
    );
    vi.stubEnv('PATH', dir + path.delimiter + process.env.PATH);
    expect(captureHandoff(wt, patch).error).toMatch(/changed during capture/);
    expect(sha()).toBe(prior);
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

  it('does not certify a Git link when the nested working files are dirty', async () => {
    git(wt.path, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', repo, 'nested');
    git(wt.path, 'config', 'diff.submodule', 'log');
    const clean = await captureVerifiedHandoff(wt, patch, { command: 'true', authorized });
    expect(clean.verification.verdict).toBe('same-patch');
    git(wt.path, 'commit', '-qm', 'track submodule');
    write('nested/a', 'committed update\n');
    git(
      path.join(wt.path, 'nested'),
      '-c',
      'user.name=Test',
      '-c',
      'user.email=t@example.org',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-qam',
      'advance',
    );
    expect(captureHandoff(wt, patch)).toMatchObject({ patchPath: patch });
    write('nested/a', 'uncommitted\n');
    const dirty = await captureVerifiedHandoff(wt, patch, { command: 'true', authorized });
    expect(dirty.verification.verdict).toBe('unverified');
    expect(dirty.error).toMatch(/submodule/);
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

  it('verifies unrelated edits when working files undo an already committed change', async () => {
    write('a', 'committed\n');
    git(wt.path, 'commit', '-qam', 'change');
    write('a', 'initial\n');
    write('b', 'keep\n');
    const result = await captureVerifiedHandoff(wt, patch, { command: 'test -s b', authorized });
    expect(result).toMatchObject({ changedFiles: 1, verification: { verdict: 'same-patch' } });
    expect(fs.readFileSync(patch, 'utf8')).toContain('+keep');
    expect(git(wt.path, 'show', ':a')).toBe('committed');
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

  it('does not register structured-only checkouts for legacy path lookup', () => {
    const added = addWorktree(repo, 'structured', { legacyPathLookup: false });
    if ('error' in added) throw new Error(added.error);
    expect(captureHandoff(added.path, patch).error).toMatch(/identity/);
    expect(captureHandoff(added, patch).error).toBeUndefined();
  });

  it('pins portable patch context despite diff.context=0', () => {
    fs.writeFileSync(path.join(repo, 'a'), 'first\nmiddle\nlast\n');
    git(repo, 'commit', '-qam', 'multiline');
    git(repo, 'config', 'diff.context', '0');
    const added = addWorktree(repo, 'multiline');
    if ('error' in added) throw new Error(added.error);
    fs.writeFileSync(path.join(added.path, 'a'), 'first\nchanged\nlast\n');
    expect(captureHandoff(added, patch)).toMatchObject({ patchPath: patch, changedFiles: 1 });
    git(repo, 'apply', '--check', patch);
  });

  it('captures out-of-cone additions without deleting absent sparse files', () => {
    fs.mkdirSync(path.join(repo, 'outside'));
    fs.writeFileSync(path.join(repo, 'outside', 'kept'), 'original\n');
    git(repo, 'add', 'outside');
    git(repo, 'commit', '-qm', 'outside file');
    const added = addWorktree(repo, 'sparse');
    if ('error' in added) throw new Error(added.error);
    wt = added;
    git(wt.path, 'sparse-checkout', 'set', '--cone', '--sparse-index', 'inside');
    fs.mkdirSync(path.join(wt.path, 'outside'));
    write('outside/new');
    write('a');
    expect(captureHandoff(wt, patch)).toMatchObject({ changedFiles: 2, patchPath: patch });
    expect(fs.existsSync(path.join(wt.path, 'outside', 'kept'))).toBe(false);
    git(repo, 'apply', patch);
    expect(fs.readFileSync(path.join(repo, 'outside', 'new'), 'utf8')).toBe('edited\n');
    expect(fs.readFileSync(path.join(repo, 'outside', 'kept'), 'utf8')).toBe('original\n');
  });

  it('does not turn absent skip-worktree files into deletions or hide present changes', () => {
    git(wt.path, 'update-index', '--skip-worktree', 'a');
    fs.unlinkSync(path.join(wt.path, 'a'));
    write('b', 'added\n');
    expect(captureHandoff(wt, patch)).toMatchObject({ changedFiles: 1, patchPath: patch });
    expect(fs.readFileSync(patch, 'utf8')).not.toContain('deleted file');
    write('a');
    expect(captureHandoff(wt, patch)).toMatchObject({ changedFiles: 2, patchPath: patch });
    expect(git(wt.path, 'ls-files', '-v', 'a')).toBe('S a');
  });

  it('refuses an index-only path even when another change exports', async () => {
    write('other');
    expect(captureHandoff(wt, patch).changedFiles).toBe(1);
    const prior = sha();
    write('a', 'only staged\n');
    git(wt.path, 'add', 'a');
    write('a', 'initial\n');
    const auth = vi.fn(authorized);
    const result = await captureVerifiedHandoff(wt, patch, { command: 'true', authorized: auth });
    expect(result.error).toMatch(/Index-only/);
    expect(auth).not.toHaveBeenCalled();
    expect(sha()).toBe(prior);
    expect(git(wt.path, 'show', ':a')).toBe('only staged');
    write('a', 'latest\n');
    expect(captureHandoff(wt, patch).changedFiles).toBe(2);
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
  async function verifiedEdit() {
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
    return verification;
  }

  it('binds success to the exact export and compares a trusted checkout without staging or replay', async () => {
    const verification = await verifiedEdit();
    const index = path.join(repo, '.git/index');
    const before = fs.readFileSync(index);
    expect(compareHandoff(repo, verification)).toBe('changed');
    fs.writeFileSync(path.join(repo, 'a'), 'edited\n');
    expect(compareHandoff(repo, verification)).toBe('same-snapshot');
    expect(compareHandoff(dir, verification)).toBe('unknown');
    expect(fs.readFileSync(index)).toEqual(before);
    expect(fs.readFileSync(path.join(dir, 'calls'), 'utf8')).toBe('x\n');
    git(repo, 'commit', '--allow-empty', '-qm', 'new base');
    expect(compareHandoff(repo, verification)).toBe('changed');
  });

  it('compares the whole repository even when invoked from a subdirectory', async () => {
    const verification = await verifiedEdit();
    const index = path.join(repo, '.git/index');
    const before = fs.readFileSync(index);
    fs.writeFileSync(path.join(repo, 'a'), 'edited\n');
    const sub = path.join(repo, 'src');
    fs.mkdirSync(sub);
    expect(compareHandoff(sub, verification)).toBe('same-snapshot');
    fs.writeFileSync(path.join(repo, 'extra'), 'extra');
    expect(compareHandoff(repo, verification)).toBe('changed');
    expect(compareHandoff(sub, verification)).toBe('changed');
    expect(fs.readFileSync(index)).toEqual(before);
    expect(fs.readFileSync(path.join(dir, 'calls'), 'utf8')).toBe('x\n');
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

  it('does not open the checkout again when authorization expires during verification', async () => {
    write('a', 'original edit\n');
    const result = await captureVerifiedHandoff(
      wt,
      patch,
      { command: 'echo changed > a; touch revoked', authorized },
      () => !fs.existsSync(path.join(wt.path, 'revoked')),
    );
    expect(result).toMatchObject({
      patchPath: null,
      verification: { verdict: 'unverified', recoveryPath: expect.any(String) },
    });
    expect(fs.readFileSync(patch, 'utf8')).toContain('+original edit');
    expect(fs.readFileSync(result.verification.recoveryPath!, 'utf8')).toContain('+original edit');
  });

  it('skips empty or unauthorized commands, and rechecks grants after success', async () => {
    write('a');
    const blank = await captureVerifiedHandoff(wt, patch, { command: '  ', authorized });
    expect(blank.verification.outcome).toBe('not-run');
    const prose = await captureVerifiedHandoff(wt, patch, { command: 'Please verify this; touch marker', authorized });
    expect(prose.verification.outcome).toBe('not-run');
    const conditional = await captureVerifiedHandoff(wt, patch, {
      command: 'if possible, verify; touch marker',
      authorized,
    });
    expect(conditional.verification.outcome).toBe('not-run');
    const denied = await captureVerifiedHandoff(wt, patch, { command: 'touch marker', authorized: () => false });
    expect(denied.verification.outcome).toBe('denied');
    expect(fs.existsSync(path.join(wt.path, 'marker'))).toBe(false);
    const grant = vi.fn(() => false).mockReturnValueOnce(true);
    const changed = await captureVerifiedHandoff(wt, patch, { command: 'true', authorized: grant });
    expect(changed.verification).toMatchObject({ outcome: 'passed', verdict: 'unverified' });
  });

  it.each([
    'if test -f a; then true; else false; fi',
    '[[ -f a ]]',
    'source ./check.sh',
    '! grep -q TODO a',
    'export CI=1 && test "$CI" = 1',
  ])('accepts authorized Bash checks: %s', async (command) => {
    write('check.sh', 'test -f a\n');
    const denied = await captureVerifiedHandoff(wt, patch, { command, authorized: () => false });
    expect(denied.verification.outcome).toBe('denied');
    const allowed = await captureVerifiedHandoff(wt, patch, { command, authorized });
    expect(allowed.verification).toMatchObject({ outcome: 'passed', verdict: 'same-patch' });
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

  it.each(['empty', 'failed'])('preserves input through interrupted %s re-export and resumed capture', async (mode) => {
    write('a');
    const controller = new AbortController();
    const marker = path.join(dir, 'ready');
    const pending = captureVerifiedHandoff(wt, patch, {
      command: `git restore a && ${mode === 'failed' ? 'mv .git missing && ' : ''}touch '${marker}' && sleep 10`,
      authorized,
      signal: controller.signal,
    });
    const original = fs.readFileSync(patch);
    const hash = sha();
    const backup = `${patch}.${hash}.input`;
    try {
      await vi.waitFor(() => expect(fs.existsSync(marker)).toBe(true));
      expect(fs.readFileSync(backup)).toEqual(original);
    } finally {
      controller.abort('HOST_EXIT');
    }
    const result = await pending;
    expect(result.patchPath).toBeNull();
    expect(result.verification).toMatchObject({
      outcome: 'cancelled',
      verdict: 'unverified',
      recoveryPath: backup,
      inputSha256: hash,
    });
    expect(result.verification.exportSha256).toBeUndefined();
    expect(sha()).toBe(hash);
    if (mode === 'failed') {
      expect(result.error).toContain('Invalid worktree identity');
      expect(result.patchSha256).toBeUndefined();
      fs.renameSync(path.join(wt.path, 'missing'), path.join(wt.path, '.git'));
    } else {
      expect(result.error).toBeUndefined();
      expect(result.patchSha256).toBe(createHash('sha256').digest('hex'));
    }
    write('different');
    expect(captureHandoff(wt, patch)).toMatchObject({ changedFiles: 1, patchPath: patch });
    expect(sha()).not.toBe(hash);
    expect(fs.readFileSync(backup)).toEqual(original);
    // A later same-patch check must not unlink a previous attempt's backup.
    fs.unlinkSync(path.join(wt.path, 'different'));
    write('a');
    const retry = await captureVerifiedHandoff(wt, patch, { command: 'true', authorized });
    expect(retry.verification.verdict).toBe('same-patch');
    expect(fs.readFileSync(backup)).toEqual(original);
  });

  it('does not run a destructive check or claim recovery if the backup cannot be published', async () => {
    write('a');
    captureHandoff(wt, patch);
    const hash = sha();
    fs.mkdirSync(`${patch}.${hash}.input`);
    const result = await captureVerifiedHandoff(wt, patch, { command: 'git restore a', authorized });
    expect(result.error).toBeTruthy();
    expect(result.verification).toMatchObject({ outcome: 'not-run', verdict: 'unverified' });
    expect(result.verification.recoveryPath).toBeUndefined();
    expect(sha()).toBe(hash);
    expect(fs.readFileSync(path.join(wt.path, 'a'), 'utf8')).toBe('edited\n');
  });

  it('fails closed before replacing the handoff if the check corrupts its backup', async () => {
    write('a');
    captureHandoff(wt, patch);
    const hash = sha();
    const result = await captureVerifiedHandoff(wt, patch, {
      command: `echo different > a && echo broken > '${patch}.${hash}.input'`,
      authorized,
    });
    expect(result.error).toContain('Invalid recovery patch');
    expect(result.verification).toMatchObject({ outcome: 'passed', verdict: 'unverified' });
    expect(result.verification.recoveryPath).toBeUndefined();
    expect(result.verification.exportSha256).toBeUndefined();
    expect(sha()).toBe(hash);
    // A later attempt has no previous verification metadata.
    expect(captureHandoff(wt, patch).error).toContain('Invalid recovery patch');
    expect(sha()).toBe(hash);
  });

  it('preserves the sole previous patch during a clean recapture', () => {
    write('a');
    expect(captureHandoff(wt, patch).patchPath).toBe(patch);
    const original = fs.readFileSync(patch);
    const backup = patch + '.' + sha() + '.input';
    git(wt.path, 'restore', 'a');
    expect(captureHandoff(wt, patch)).toMatchObject({ changedFiles: 0, patchPath: null });
    expect(fs.readFileSync(backup)).toEqual(original);
  });

  it('keeps the original patch when a check removes the entire delta', async () => {
    write('a');
    const result = await captureVerifiedHandoff(wt, patch, { command: 'git restore a', authorized });
    expect(result.patchPath).toBeNull();
    expect(result.verification).toMatchObject({
      outcome: 'passed',
      verdict: 'unverified',
      recoveryPath: `${patch}.${sha()}.input`,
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
      recoveryPath: `${patch}.${sha()}.input`,
      inputSha256: sha(),
    });
    expect(result.verification.exportSha256).toBeUndefined();
  });

  it(
    'stops the foreground check if its host is killed without running shutdown handlers',
    { timeout: 15000 },
    async () => {
      write('a');
      const entry = new URL('./worktree.ts', import.meta.url).href;
      const host = spawn(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
      import { registerHooks } from 'node:module';
      registerHooks({resolve(s,c,next){return next(s === './subagents-dir.js' ? './subagents-dir.ts' : s,c)}});
      const {captureVerifiedHandoff} = await import(${JSON.stringify(entry)});
      await captureVerifiedHandoff(JSON.parse(process.argv[1]),process.argv[2],{
        command:'touch ready; sleep 1; touch late',authorized:()=>true,
      });
    `,
          JSON.stringify(wt),
          patch,
        ],
        { stdio: 'ignore' },
      );
      const ended = once(host, 'exit');
      try {
        await vi.waitFor(() => expect(fs.existsSync(path.join(wt.path, 'ready'))).toBe(true), { timeout: 9000 });
      } finally {
        host.kill('SIGKILL');
        await ended;
      }
      await new Promise((resolve) => setTimeout(resolve, 1200));
      expect(fs.existsSync(path.join(wt.path, 'late'))).toBe(false);
      expect(fs.readFileSync(patch, 'utf8')).toContain('+edited');
    },
  );

  it('does not certify a shell leaving a background writer in its process group', async () => {
    write('a');
    const late = path.join(dir, 'late');
    const result = await captureVerifiedHandoff(wt, patch, { command: `(sleep 0.7; touch '${late}') &`, authorized });
    await new Promise((resolve) => setTimeout(resolve, 850));
    expect(fs.existsSync(late)).toBe(false);
    expect(result.verification.verdict).toBe('unverified');
  });

  it.each(['cancelled', 'timed-out'] as const)(
    'terminates descendants and retains recovery data when %s',
    async (outcome) => {
      write('a');
      const controller = new AbortController();
      const pending = captureVerifiedHandoff(wt, patch, {
        command: `(touch '${dir}/started'; sleep 0.9; touch '${dir}/orphan') & wait`,
        authorized,
        timeoutMs: outcome === 'timed-out' ? 500 : 3000,
        signal: controller.signal,
      });
      await vi.waitFor(() => expect(fs.existsSync(path.join(dir, 'started'))).toBe(true));
      if (outcome === 'cancelled') controller.abort();
      const result = await pending;
      expect(result.verification).toMatchObject({ outcome, verdict: 'unverified', exportSha256: sha() });
      await new Promise((resolve) => setTimeout(resolve, 950));
      expect(fs.existsSync(path.join(dir, 'orphan'))).toBe(false);
    },
  );
});
