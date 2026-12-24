import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ModelRegistry, ModelRuntime, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readRunArtifacts } from '@nicknisi/pi-shared';
import subagents, { type SubagentsOptions } from './index.ts';
import { loadPatchState, patchDecisionKey } from './patch-staging.ts';

type Handler = (event: unknown, ctx: unknown) => unknown;
interface Tool {
  name: string;
  execute: (
    id: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: ((u: unknown) => void) | undefined,
    ctx: unknown,
  ) => Promise<{ content: Array<{ type: 'text'; text: string }>; details: Record<string, unknown> }>;
}

const dirs: string[] = [];
function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-subagents-index-'));
  dirs.push(dir);
  return dir;
}

const savedEnv: Record<string, string | undefined> = {};
let subagentsRoot = '';

beforeEach(() => {
  for (const key of ['PI_CODING_AGENT_DIR', 'PI_SUBAGENTS_DIR']) savedEnv[key] = process.env[key];
  process.env.PI_CODING_AGENT_DIR = tmp();
  subagentsRoot = tmp();
  process.env.PI_SUBAGENTS_DIR = subagentsRoot;
});

afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function loadExtension(options?: SubagentsOptions) {
  const handlers = new Map<string, Handler[]>();
  const tools = new Map<string, Tool>();
  const commands = new Map<string, Handler>();
  const exec = vi.fn(async (_command: string, _args: string[]) => ({ code: 0, stdout: '', stderr: '' }));
  const messages: Array<{ customType?: string; content?: string }> = [];
  const entries: Array<{ customType: string; data: unknown }> = [];
  let active: string[] = [];
  const pi = {
    on: (event: string, handler: Handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
    registerTool: (tool: Tool) => tools.set(tool.name, tool),
    registerCommand: (name: string, command: { handler: Handler }) => commands.set(name, command.handler),
    exec,
    registerShortcut: () => {},
    registerMessageRenderer: () => {},
    getCommands: () => [],
    getActiveTools: () => active,
    setActiveTools: (names: string[]) => (active = names),
    getAllTools: () => [...tools.values()],
    sendMessage: (message: { customType?: string; content?: string }) => messages.push(message),
    appendEntry: (customType: string, data: unknown) => entries.push({ customType, data }),
  };
  subagents(pi as unknown as ExtensionAPI, options);
  return {
    messages,
    entries,
    dispatch: tools.get('dispatch')!,
    fleet: tools.get('fleet')!,
    patches: (ctx: unknown) => commands.get('patches')!('', ctx),
    exec,
    async emit(event: string, payload: unknown, ctx: unknown): Promise<unknown> {
      let last: unknown;
      for (const handler of handlers.get(event) ?? []) last = await handler(payload, ctx);
      return last;
    },
  };
}

function fakeCtx(opts: {
  hasUI: boolean;
  cwd: string;
  sessionFile?: string;
  modelRegistry?: ModelRegistry;
  noSessionManager?: boolean;
}) {
  const widgets = new Map<string, unknown>();
  const widgetCalls: Array<{ key: string; value: unknown }> = [];
  const notes: string[] = [];
  return {
    widgets,
    widgetCalls,
    notes,
    hasUI: opts.hasUI,
    cwd: opts.cwd,
    ...(opts.modelRegistry ? { modelRegistry: opts.modelRegistry } : {}),
    ...(opts.noSessionManager
      ? {}
      : { sessionManager: { getSessionFile: () => opts.sessionFile, getBranch: () => [], getLeafId: () => null } }),
    ui: {
      theme: undefined,
      notify: (text: string) => notes.push(text),
      setStatus: () => {},
      setWidget: (key: string, value: unknown) => {
        widgetCalls.push({ key, value });
        if (value === undefined) widgets.delete(key);
        else widgets.set(key, value);
      },
    },
  };
}

async function waitFor<T>(get: () => T | undefined, ms = 2000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const value = get();
    if (value !== undefined) return value;
    if (Date.now() > until) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('worktree handoffs', () => {
  it('distinguishes failed, empty and uncounted exports in fleet results', async () => {
    const ext = loadExtension();
    const dir = path.join(subagentsRoot, 'runs', 'subagents');
    fs.mkdirSync(dir, { recursive: true });
    for (const [runId, fields, status = 'completed'] of [
      ['failed', {}],
      ['queued', { changedFiles: 0 }, 'queued'],
      ['running', { patchPath: '/old.patch', changedFiles: 2 }, 'running'],
      ['clean', { changedFiles: 0 }],
      ['unknown', { patchPath: '/test.patch' }],
    ] as const) {
      fs.writeFileSync(
        path.join(dir, runId + '.json'),
        JSON.stringify({
          runId,
          namespace: 'subagents',
          startedAt: 1,
          endedAt: status === 'completed' ? 2 : undefined,
          status,
          promptPreview: 'build',
          worktree: { path: '/checkout', ...fields },
        }),
      );
    }
    const result = async (runId: string) =>
      (await ext.fleet.execute('test', { action: 'result', runId }, undefined, undefined, {})).content[0]!.text;
    expect(await result('clean')).toContain('no changes');
    expect(await result('failed')).toContain('export unavailable');
    expect(await result('unknown')).toContain('patch: /test.patch');
    expect(await result('unknown')).not.toContain('0 files');
    expect(await result('queued')).toContain('export pending');
    expect(await result('running')).toContain('export pending');
    expect(await result('running')).not.toContain('/old.patch');
  });

  it('checks, applies and records the reviewed bytes even when the export is replaced', async () => {
    const ext = loadExtension();
    const cwd = tmp();
    execFileSync('git', ['init', '-q'], { cwd });
    const dir = path.join(subagentsRoot, 'runs', 'subagents');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'child.patch');
    const header = 'diff --git a/note b/note\nnew file mode 100644\n--- /dev/null\n+++ b/note\n@@ -0,0 +1 @@\n+';
    const reviewed = Buffer.concat([Buffer.from(header), Buffer.from([0xff, 10])]);
    const replacement = Buffer.from(header + 'later\n');
    fs.writeFileSync(file, reviewed);
    const seen: Buffer[] = [];
    ext.exec.mockImplementation(async (command, args) => {
      if (args[1] === '--check') fs.writeFileSync(file, header + 'during preflight\n');
      seen.push(fs.readFileSync(args.at(-1)!));
      execFileSync(command, args, { cwd, stdio: 'pipe' });
      return { code: 0, stdout: '', stderr: '' };
    });
    const ctx = fakeCtx({ hasUI: true, cwd });
    Object.assign(ctx.ui, {
      custom(build: (...args: unknown[]) => { handleInput: (key: string) => void }) {
        const overlay = build({ requestRender() {} }, { fg: (_: string, s: string) => s }, {}, () => {});
        fs.writeFileSync(file, replacement);
        overlay.handleInput('\r');
      },
    });
    await ext.patches(ctx);
    expect(await waitFor(() => ctx.notes[0])).toContain('Applied patch');
    expect(seen).toEqual([reviewed, reviewed]);
    expect(fs.readFileSync(path.join(cwd, 'note'))).toEqual(Buffer.from([0xff, 10]));
    const { decisions } = loadPatchState(path.join(subagentsRoot, 'patches'));
    expect(decisions[patchDecisionKey(file, reviewed)]?.decision).toBe('applied');
    expect(decisions[patchDecisionKey(file, replacement)]).toBeUndefined();
  });

  it('offers changed bytes at a decided interrupted patch path after resume', async () => {
    const ext = loadExtension();
    const dir = path.join(subagentsRoot, 'runs', 'subagents');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'child.patch');
    const publish = (interrupted: boolean) => {
      fs.writeFileSync(
        path.join(dir, 'child.json'),
        JSON.stringify({
          runId: 'child',
          namespace: 'subagents',
          startedAt: 1,
          status: interrupted ? 'aborted' : 'completed',
          interrupted,
          promptPreview: 'build',
          worktree: { path: '/wt', patchPath: file },
        }),
      );
      fs.writeFileSync(
        file,
        'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-old\n+' + (interrupted ? 'first' : 'later') + '\n',
      );
    };
    const ctx = fakeCtx({ hasUI: true, cwd: tmp() });
    const discard = vi.fn((build: (...args: unknown[]) => { handleInput: (key: string) => void }) =>
      build({ requestRender() {} }, { fg: (_: string, s: string) => s }, {}, () => {}).handleInput('d'),
    );
    Object.assign(ctx.ui, { custom: discard });
    publish(true);
    await ext.patches(ctx);
    publish(true); // Rewriting identical bytes does not invalidate a decision.
    await ext.patches(ctx);
    expect(discard).toHaveBeenCalledTimes(1);
    publish(false);
    await ext.patches(ctx);
    expect(discard).toHaveBeenCalledTimes(2);
    expect(ext.exec).toHaveBeenCalledTimes(2);
  });
});

describe('subagents extensionPaths option', () => {
  it('isolates extensionPaths per factory instance (a second call without options does not clear the first)', async () => {
    const first = loadExtension({
      extensionPaths: () => {
        throw new Error('guardrail-from-first');
      },
    });
    const second = loadExtension();
    const ctx = fakeCtx({ hasUI: false, cwd: tmp() });
    await first.emit('session_start', { type: 'session_start' }, ctx);
    await second.emit('session_start', { type: 'session_start' }, ctx);

    const res1 = await first.dispatch.execute('t1', { tasks: [{ task: 'hi' }] }, undefined, undefined, ctx);
    expect(res1.content[0]!.text).toContain('guardrail-from-first');

    // Second instance has no extensionPaths, so it fails later on missing parent modelRegistry, not first's resolver.
    const res2 = await second.dispatch.execute('t2', { tasks: [{ task: 'hi' }] }, undefined, undefined, ctx);
    expect(res2.content[0]!.text).not.toContain('guardrail-from-first');
  });

  it('settles per-task failures inside a multi-task dispatch without aborting sibling tasks', async () => {
    let call = 0;
    const ext = loadExtension({
      extensionPaths: () => {
        call++;
        if (call === 2) throw new Error('second task missing guardrail');
        throw new Error('first task missing guardrail');
      },
    });
    const ctx = fakeCtx({ hasUI: false, cwd: tmp() });
    await ext.emit('session_start', { type: 'session_start' }, ctx);

    const res = await ext.dispatch.execute(
      't1',
      {
        tasks: [
          { task: 'one', agent: 'a' },
          { task: 'two', agent: 'b' },
        ],
      },
      undefined,
      undefined,
      ctx,
    );
    expect(res.details.settled).toBe(true);
    expect(res.content[0]!.text).toContain('first task missing guardrail');
    expect(res.content[0]!.text).toContain('second task missing guardrail');
  });

  it('cleans up the inline widget and posts an error message when extensionPaths throws on & dispatch', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    const ext = loadExtension({
      extensionPaths: () => {
        throw new Error('inline guardrail missing');
      },
    });
    try {
      const ctx = fakeCtx({ hasUI: true, cwd: tmp() });
      await ext.emit('session_start', { type: 'session_start' }, ctx);

      const handled = await ext.emit('input', { type: 'input', text: '&scout check this', source: 'user' }, ctx);
      expect(handled).toEqual({ action: 'handled' });

      const msg = await waitFor(() => ext.messages.find((m) => m.customType === 'subagents:inline'));
      expect(msg.content).toContain('inline guardrail missing');
      expect(ctx.widgets.has('subagents-inline')).toBe(false);
      // Confirm the widget cleared and no stray spinner ticks keep re-mounting it.
      const clears = ctx.widgetCalls.length;
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(ctx.widgetCalls.length).toBe(clears);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await ext.emit('session_shutdown', { type: 'session_shutdown' }, {});
    }
  });

  it('keeps interrupted intact when extensionPaths throws on session_start', async () => {
    const sessionFile = path.join(tmp(), 'session.jsonl');
    const runsDir = path.join(subagentsRoot, 'runs', 'subagents');
    fs.mkdirSync(runsDir, { recursive: true });
    const runId = '11111111-1111-1111-1111-111111111111';
    fs.writeFileSync(
      path.join(runsDir, `${runId}.json`),
      JSON.stringify({
        runId,
        namespace: 'subagents',
        agent: 'builder',
        status: 'aborted',
        interrupted: true,
        promptPreview: 'finish work',
        startedAt: Date.now() - 1000,
        endedAt: Date.now(),
        ownerSession: sessionFile,
        resume: {
          prompt: 'finish work',
          cwd: tmp(),
          parentSession: sessionFile,
          extensionPaths: ['/stale/old-guardrail.ts'],
        },
      }),
    );

    const ext = loadExtension({
      extensionPaths: () => {
        throw new Error('guardrail not loaded');
      },
    });
    const ctx = fakeCtx({ hasUI: true, cwd: tmp(), sessionFile });
    try {
      await ext.emit('session_start', { type: 'session_start' }, ctx);
      const msg = await waitFor(() => ext.messages.find((m) => m.customType === 'subagents:background'));
      expect(msg.content).toContain('guardrail not loaded');
      const persisted = readRunArtifacts(path.join(subagentsRoot, 'runs')).find((r) => r.runId === runId);
      expect(persisted?.interrupted).toBe(true);
    } finally {
      await ext.emit('session_shutdown', { type: 'session_shutdown' }, ctx);
    }
  });

  it('strips legacy resume.extensionPaths on session_start so stale on-disk paths are not loaded', async () => {
    const sessionFile = path.join(tmp(), 'session.jsonl');
    const runsDir = path.join(subagentsRoot, 'runs', 'subagents');
    fs.mkdirSync(runsDir, { recursive: true });
    const runId = '22222222-2222-2222-2222-222222222222';
    fs.writeFileSync(
      path.join(runsDir, `${runId}.json`),
      JSON.stringify({
        runId,
        namespace: 'subagents',
        agent: 'builder',
        status: 'aborted',
        interrupted: true,
        promptPreview: 'finish work',
        startedAt: Date.now() - 1000,
        endedAt: Date.now(),
        ownerSession: sessionFile,
        resume: {
          prompt: 'finish work',
          cwd: tmp(),
          parentSession: sessionFile,
          extensionPaths: ['/stale/missing-guardrail.ts'],
        },
      }),
    );

    // Loads only after spawn extensionPaths resolution succeeds, proving the stale
    // on-disk resume.extensionPaths was stripped without making any model call.
    const sentinelDir = tmp();
    const markerFile = path.join(sentinelDir, 'reached.txt');
    const sentinelExt = path.join(sentinelDir, 'sentinel.ts');
    fs.writeFileSync(
      sentinelExt,
      `import * as fs from 'node:fs';
export default function () {
  fs.writeFileSync(${JSON.stringify(markerFile)}, 'reached', 'utf8');
  throw new Error('sentinel-reached');
}
`,
      'utf8',
    );

    const modelRegistry = new ModelRegistry(await ModelRuntime.create());
    const ext = loadExtension({ extensionPaths: [sentinelExt] });
    const ctx = fakeCtx({ hasUI: true, cwd: tmp(), sessionFile, modelRegistry });
    try {
      await ext.emit('session_start', { type: 'session_start' }, ctx);
      const msg = await waitFor(() => ext.messages.find((m) => m.customType === 'subagents:background'));
      expect(msg.content).toContain('sentinel-reached');
      expect(msg.content).not.toContain('/stale/missing-guardrail.ts');
      expect(fs.existsSync(markerFile)).toBe(true);
      const persisted = readRunArtifacts(path.join(subagentsRoot, 'runs')).find((r) => r.runId === runId);
      expect(persisted?.resume?.extensionPaths).toBeUndefined();
    } finally {
      await ext.emit('session_shutdown', { type: 'session_shutdown' }, ctx);
    }
  });

  it('forwards fork: true on dispatch tasks and fails closed without a parent session', async () => {
    const modelRegistry = new ModelRegistry(await ModelRuntime.create());
    const ext = loadExtension();
    const ctx = fakeCtx({ hasUI: false, cwd: tmp(), modelRegistry, noSessionManager: true });
    await ext.emit('session_start', { type: 'session_start' }, ctx);

    const res = await ext.dispatch.execute(
      't-fork',
      { tasks: [{ task: 'hi', fork: true }] },
      undefined,
      undefined,
      ctx,
    );
    expect(res.content[0]!.text).toContain('no parent session');
  });
});
