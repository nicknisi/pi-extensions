import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { describe, expect, it } from 'vitest';
import type { Deps } from './cli.js';
import { argvOf, register } from './index.js';

type Handler = (args: string, ctx: unknown) => Promise<void>;

const DIFF = [
  'diff --git a/a.ts b/a.ts',
  'index 1111111..2222222 100644',
  '--- a/a.ts',
  '+++ b/a.ts',
  '@@ -1,1 +1,2 @@',
  ' one',
  '+two',
  '',
].join('\n');

function setup(git: Deps['git']) {
  const sent: { customType: string; content: string; display: boolean }[] = [];
  const options: unknown[] = [];
  const waited: number[] = [];
  const notices: string[] = [];
  const status: (string | undefined)[] = [];
  const seen: { cwd?: string; argv: string[][] } = { argv: [] };
  let handler: Handler | undefined;
  const pi = {
    registerCommand: (_name: string, options: { handler: Handler }) => (handler = options.handler),
    sendMessage: (message: (typeof sent)[number], how?: unknown) => {
      sent.push(message);
      options.push(how);
    },
  };
  // SAFETY: register() touches only registerCommand and sendMessage, and the test supplies both.
  register(pi as unknown as ExtensionAPI, (cwd) => {
    seen.cwd = cwd;
    return {
      git: async (args) => {
        seen.argv.push([...args]);
        return git(args);
      },
      session: async () => ({ text: '{"findings":[]}' }),
      write: () => {},
    };
  });
  const ctx = (hasUI: boolean) => ({
    cwd: '/work',
    hasUI,
    waitForIdle: async () => void waited.push(seen.argv.length),
    ui: { setStatus: (_key: string, text?: string) => status.push(text), notify: (text: string) => notices.push(text) },
  });
  const run = (args: string, hasUI = true): Promise<void> => {
    if (!handler) throw new Error('no command was registered');
    return handler(args, ctx(hasUI));
  };
  return { run, sent, options, waited, notices, status, seen };
}

const repo: Deps['git'] = async (args) => {
  if (args[0] === 'rev-parse') return args[1] === '--show-toplevel' ? '/work\n' : `${'a'.repeat(40)}\n`;
  if (args[0] === 'merge-base') return `${'b'.repeat(40)}\n`;
  if (args.includes('diff')) return DIFF;
  if (args[0] === 'status') return '';
  throw new Error("Command failed: git show\nfatal: path 'x' does not exist in 'b'");
};

describe('argvOf', () => {
  it('reads a first bare word as the base', () => {
    expect(argvOf('  main --no-tools ')).toEqual(['--base', 'main', '--no-tools']);
    expect(argvOf('--base main')).toEqual(['--base', 'main']);
    expect(argvOf('')).toEqual([]);
  });
});

describe('/review', () => {
  it('reviews in the session directory and puts the result in the transcript', async () => {
    const { run, sent, options, waited, status, seen } = setup(repo);
    await run('main');
    expect(seen.cwd).toBe('/work');
    expect(seen.argv).toContainEqual(['merge-base', 'main', 'a'.repeat(40)]);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ customType: 'review', display: true });
    expect(sent[0]?.content).toContain('Confidence  5/5  nothing blocking');
    // Without this a review that ends while the agent is busy is steered into that run.
    expect(options).toEqual([{ triggerTurn: false }]);
    // It waited for the turn to end before it looked at any file.
    expect(waited).toEqual([0]);
    expect(status).toEqual(['reviewing…', undefined]);
  });

  it('shows a failure as a notice, and sends nothing', async () => {
    const { run, sent, notices, status } = setup(async () => {
      throw new Error('fatal: not a git repository');
    });
    await run('');
    expect(notices).toEqual(['Review failed: fatal: not a git repository']);
    expect(sent).toHaveLength(0);
    expect(status.at(-1)).toBeUndefined();
  });

  it('lets the failure through when there is no UI to show it in', async () => {
    const { run, notices } = setup(async () => {
      throw new Error('fatal: not a git repository');
    });
    await expect(run('', false)).rejects.toThrow('not a git repository');
    expect(notices).toHaveLength(0);
  });
});
