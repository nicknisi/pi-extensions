import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';

function setup(scenario: string) {
  const cwd = mkdtempSync(join(tmpdir(), 'npm-trust-'));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, 'scripts'));
  mkdirSync(join(cwd, 'packages/shared'), { recursive: true });
  copyFileSync(new URL('./setup-trusted-publishing.sh', import.meta.url), join(cwd, 'scripts/setup.sh'));
  writeFileSync(join(cwd, 'packages/shared/package.json'), '{"name":"@test/shared","version":"1.0.0"}');
  const stub = (name: string, body: string) =>
    writeFileSync(join(cwd, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  stub('curl', 'exit 0');
  stub('pnpm', 'exit 1');
  stub('sleep', 'exit 0');
  stub(
    'npm',
    `
    [[ $1 == whoami ]] && exit 0
    [[ -t 0 && -t 1 ]] || { echo EOTP >&2; exit 1; }
    echo "interactive $2"
    case "$2:$SCENARIO" in
      list:existing) echo 'file: release.yml' ;;
      list:denied|github:failed) echo E403 >&2; exit 1 ;;
      github:conflict) echo E409 >&2; exit 1 ;;
    esac`,
  );

  // Give the outer script a terminal, just like running it from a shell.
  const args =
    process.platform === 'linux'
      ? ['-qec', 'bash scripts/setup.sh', '/dev/null']
      : ['-q', '/dev/null', 'bash', 'scripts/setup.sh'];
  return spawnSync('script', args, {
    cwd,
    env: { PATH: `${cwd}:${process.env.PATH}`, SCENARIO: scenario, SHELL: '/bin/bash' },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 4000,
  });
}

it.each([
  { scenario: 'missing', create: true, exit: 0, message: 'done:' },
  { scenario: 'existing', create: false, exit: 0, message: 'already trusts' },
  { scenario: 'denied', create: false, exit: 1, message: 'failed to list' },
  { scenario: 'conflict', create: true, exit: 0, message: 'already has a trusted publisher' },
  { scenario: 'failed', create: true, exit: 1, message: 'trust failed' },
])('keeps npm trust interactive: $scenario', ({ scenario, create, exit, message }) => {
  const { status, stdout, stderr } = setup(scenario);
  expect(stdout, stderr).toContain('interactive list');
  expect(stdout.includes('interactive github')).toBe(create);
  expect(status, stdout).toBe(exit);
  expect(stdout).toContain(message);
});
