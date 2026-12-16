import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ModelRegistry, ModelRuntime, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as shared from '@nicknisi/pi-shared';
import { readRunArtifacts, type SpawnOptions, type SpawnResult } from '@nicknisi/pi-shared';
import subagents, { type SubagentsOptions } from './index.js';

type Handler = (event: unknown, ctx: unknown) => unknown;
interface Tool {
  name: string;
  description: string;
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

function loadExtension(options?: SubagentsOptions, builtins: string[] = []) {
  const handlers = new Map<string, Handler[]>();
  const tools = new Map<string, Tool>();
  const commands = new Map<string, { handler: Handler }>();
  const messages: Array<{ customType?: string; content?: string }> = [];
  const entries: Array<{ customType: string; data: unknown }> = [];
  let active: string[] = [...builtins];
  const pi = {
    on: (event: string, handler: Handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
    registerTool: (tool: Tool) => tools.set(tool.name, tool),
    registerCommand: (name: string, command: { handler: Handler }) => commands.set(name, command),
    registerShortcut: () => {},
    registerMessageRenderer: () => {},
    getCommands: () => [],
    getActiveTools: () => active,
    setActiveTools: (names: string[]) => (active = names),
    getAllTools: () => [...tools.values(), ...builtins.map((name) => ({ name, sourceInfo: { source: 'builtin' } }))],
    sendMessage: (message: { customType?: string; content?: string }) => messages.push(message),
    appendEntry: (customType: string, data: unknown) => entries.push({ customType, data }),
  };
  subagents(pi as unknown as ExtensionAPI, options);
  return {
    messages,
    entries,
    get dispatch() {
      return tools.get('dispatch')!;
    },
    again: (ctx: unknown) => commands.get('again')!.handler('', ctx),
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
  branch?: unknown[];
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
      : {
          sessionManager: {
            getSessionFile: () => opts.sessionFile,
            getBranch: () => opts.branch ?? [],
            getLeafId: () => null,
          },
        }),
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

function controlledRuntime() {
  const started: SpawnOptions[] = [];
  const pending = new Map<string, () => void>();
  function spawn(opts: SpawnOptions, runId = opts.prompt) {
    started.push(opts);
    const done = new Promise<SpawnResult>((resolve) => {
      pending.set(opts.prompt, () =>
        resolve({
          ok: true,
          text: 'done',
          runId,
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
          durationMs: 1,
        }),
      );
    });
    return { runId, done };
  }
  vi.spyOn(shared, 'createSubagentRuntime').mockReturnValue({
    namespace: 'subagents',
    spawnDetached: spawn,
    spawn: (opts) => spawn(opts).done,
    resumeDetached: (run) => spawn(run.resume!, run.runId),
    listRuns: () => [],
    activeCount: () => 0,
  });
  return {
    started,
    finish: (prompt: string) => pending.get(prompt)!(),
    until: (prompt: string) => waitFor(() => started.find((s) => s.prompt === prompt)),
  };
}

function profile(dir: string, description: string, tools: string) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'reviewer.md'),
    `---\ndescription: ${description}\ntools: ${tools}\n---\n${description}`,
  );
}

describe('profile trust and admission', () => {
  it('requires a configured name, trusted host and explicit task shell grant for verification', async () => {
    const cwd = tmp();
    const configs = path.join(process.env.PI_CODING_AGENT_DIR!, 'configs');
    fs.mkdirSync(configs);
    fs.writeFileSync(path.join(configs, 'subagents.json'), JSON.stringify({ verificationCommands: { check: 'true' } }));
    profile(path.join(cwd, '.pi', 'agents'), 'builder', 'bash, write');
    const runtime = controlledRuntime();
    const ext = loadExtension(undefined, ['bash']);
    let trust = false;
    const ctx = { ...fakeCtx({ cwd, hasUI: false }), isProjectTrusted: () => trust };
    await ext.emit('session_start', {}, ctx);
    const spec = { task: 'verify', tools: ['bash'], verification: 'check', worktree: true };
    const call = (task: object) => ext.dispatch.execute('checks', { tasks: [task] }, undefined, undefined, ctx);
    expect((await call(spec)).content[0]?.text).toContain('refused');
    trust = true;
    for (const task of [
      { ...spec, worktree: false },
      { ...spec, verification: 'true' },
      { ...spec, tools: undefined, profile: 'reviewer' },
    ]) {
      expect((await call(task)).content[0]?.text).toContain('refused');
    }
    expect(runtime.started).toEqual([]);
    const allowed = call(spec);
    expect(await runtime.until('verify')).toMatchObject({ verification: 'check', worktree: true });
    runtime.finish('verify');
    await allowed;
  });

  it('filters before catalog, strict lookup and soft inline lookup, then rechecks trust and tools on /again', async () => {
    const cwd = tmp();
    profile(path.join(process.env.PI_CODING_AGENT_DIR!, 'agents'), 'user persona', 'read, bash');
    const project = path.join(cwd, '.pi', 'agents');
    profile(project, 'project persona', 'edit');
    fs.writeFileSync(path.join(project, 'hidden.md'), '---\ndescription: private\n---');
    const runtime = controlledRuntime();
    const ext = loadExtension();
    const branch: unknown[] = [];
    let trusted = false;
    const ctx = { ...fakeCtx({ cwd, hasUI: true, branch }), isProjectTrusted: () => trusted };
    try {
      await ext.emit('session_start', {}, ctx);
      expect(ext.dispatch.description).toContain('user persona');
      expect(ext.dispatch.description).not.toMatch(/project persona|private/);
      const call = ext.dispatch.execute(
        'trust',
        {
          tasks: [
            { task: 'audit', profile: 'reviewer' },
            { task: 'other', profile: 'hidden' },
          ],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(await runtime.until('audit')).toMatchObject({ systemPrompt: 'user persona', tools: ['read'] });
      runtime.finish('audit');
      expect((await call).content[0]!.text).toContain("unknown profile 'hidden'");
      await ext.emit('input', { text: '&reviewer inspect', source: 'user' }, ctx);
      expect(await runtime.until('inspect')).toMatchObject({ systemPrompt: 'user persona', tools: ['read'] });
      runtime.finish('inspect');
      branch.push({ type: 'custom', ...(await waitFor(() => ext.entries[0])) });
      trusted = true;
      await ext.again(ctx);
      profile(project, 'project persona', 'custom_tool');
      await ext.emit('input', { text: '&reviewer inspect', source: 'user' }, ctx);
      expect(ctx.notes.filter((n) => n.includes('allowTreeMutation'))).toHaveLength(2);
      expect(runtime.started).toHaveLength(2);
      await ext.emit('session_start', {}, ctx);
      expect(ext.dispatch.description).toContain('project persona');
      expect(ext.dispatch.description).not.toContain('user persona');
      const override = ext.dispatch.execute(
        'override',
        {
          tasks: [
            { task: 'review', profile: 'reviewer', tools: ['grep'] },
            { task: 'mutate', profile: 'reviewer' },
          ],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(await runtime.until('review')).toMatchObject({ systemPrompt: 'project persona', tools: ['grep'] });
      runtime.finish('review');
      expect((await override).content[0]!.text).toContain('allowTreeMutation');
      await ext.emit('input', { text: '&plain check', source: 'user' }, ctx);
      expect(await runtime.until('check')).toMatchObject({ agent: 'plain', tools: ['read', 'grep', 'find', 'ls'] });
      runtime.finish('check');
    } finally {
      await ext.emit('session_shutdown', {}, ctx);
    }
  });
});

describe('checkout scheduling', () => {
  it('does not strand writer reservations on cancellation or a failed parallel batch', async () => {
    const runtime = controlledRuntime();
    const ext = loadExtension();
    const ctx = fakeCtx({ cwd: tmp(), hasUI: false });
    const params = { tasks: [{ task: 'slow' }, { task: 'never', tools: ['edit'], allowTreeMutation: true }] };
    const controller = new AbortController();
    const abandoned = ext.dispatch.execute('cancel', params, controller.signal, undefined, ctx);
    await runtime.until('slow');
    controller.abort();
    await expect(
      ext.dispatch.execute(
        'fail',
        params,
        undefined,
        () => {
          throw new Error('update failed');
        },
        ctx,
      ),
    ).rejects.toThrow('update failed');
    const check = ext.dispatch.execute(
      'verify',
      { tasks: [{ task: 'inspect', freshVerifier: true }] },
      undefined,
      undefined,
      ctx,
    );
    await runtime.until('inspect');
    runtime.finish('inspect');
    await check;
    runtime.finish('slow');
    await expect(abandoned).rejects.toMatchObject({ name: 'AbortError' });
    expect(runtime.started.map((s) => s.prompt)).toEqual(['slow', 'inspect']);
  });

  it('requires the original trusted checkout before resuming a project persona', async () => {
    const cwd = tmp();
    const sessionFile = path.join(tmp(), 'parent.jsonl');
    const dir = path.join(subagentsRoot, 'runs', 'subagents');
    fs.mkdirSync(dir, { recursive: true });
    const runId = crypto.randomUUID();
    fs.writeFileSync(
      path.join(dir, runId + '.json'),
      JSON.stringify({
        namespace: 'subagents',
        runId,
        interrupted: true,
        status: 'aborted',
        startedAt: Date.now(),
        ownerSession: sessionFile,
        promptPreview: 'project',
        resume: { prompt: 'project', tools: ['read'], projectProfile: true, cwd, parentSession: sessionFile },
      }),
    );
    const runtime = controlledRuntime();
    const ext = loadExtension();
    for (const [trusted, activeCwd] of [
      [false, cwd],
      [true, tmp()],
    ] as const) {
      const ctx = { ...fakeCtx({ cwd: activeCwd, sessionFile, hasUI: true }), isProjectTrusted: () => trusted };
      await ext.emit('session_start', {}, ctx);
      expect(ctx.notes.join(' ')).toContain('not trusted');
      expect(runtime.started).toEqual([]);
      await ext.emit('session_shutdown', {}, ctx);
    }
  });

  it('coordinates resumed writers and fresh checks with new calls', async () => {
    const cwd = tmp();
    const sessionFile = path.join(tmp(), 'session.jsonl');
    const runsDir = path.join(subagentsRoot, 'runs', 'subagents');
    fs.mkdirSync(runsDir, { recursive: true });
    for (const resume of [
      { prompt: 'check', tools: ['read'], freshVerifier: true },
      { prompt: 'edit', tools: ['write'] },
    ]) {
      const runId = crypto.randomUUID();
      fs.writeFileSync(
        path.join(runsDir, `${runId}.json`),
        JSON.stringify({
          namespace: 'subagents',
          runId,
          interrupted: true,
          status: 'aborted',
          startedAt: Date.now(),
          endedAt: Date.now(),
          ownerSession: sessionFile,
          promptPreview: resume.prompt,
          resume: { ...resume, cwd, parentSession: sessionFile },
        }),
      );
    }
    const runtime = controlledRuntime();
    const ext = loadExtension();
    const ctx = fakeCtx({ cwd, hasUI: true, sessionFile });
    try {
      await ext.emit('session_start', {}, ctx);
      await runtime.until('edit');
      expect(runtime.started).toHaveLength(1);
      runtime.finish('edit');
      await runtime.until('check');
      const next = ext.dispatch.execute(
        'next',
        { tasks: [{ task: 'later', tools: ['write'], allowTreeMutation: true }] },
        undefined,
        undefined,
        ctx,
      );
      await new Promise((resolve) => setImmediate(resolve));
      expect(runtime.started).toHaveLength(2);
      runtime.finish('check');
      await runtime.until('later');
      runtime.finish('later');
      await next;
    } finally {
      await ext.emit('session_shutdown', {}, ctx);
    }
  });

  it('reserves writers before parallel work, holds detached verification until done and leaves readers and isolated writes independent', async () => {
    const runtime = controlledRuntime();
    const ext = loadExtension();
    const cwd = tmp();
    fs.mkdirSync(path.join(cwd, '.git'));
    fs.mkdirSync(path.join(cwd, 'src'));
    const call = (id: string, tasks: unknown[], dir = cwd) =>
      ext.dispatch.execute(id, { tasks }, undefined, undefined, fakeCtx({ cwd: dir, hasUI: false }));
    const writer = { tools: ['write'], allowTreeMutation: true };
    const first = call('one', [{ task: 'slow' }, { task: 'edit', ...writer }, { task: 'check', freshVerifier: true }]);
    const second = call('two', [{ task: 'detached', freshVerifier: true, background: true }], path.join(cwd, 'src'));
    const third = call('three', [{ task: 'edit2', ...writer }]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(runtime.started.map((s) => s.prompt)).toEqual(['slow']);
    runtime.finish('slow');
    await runtime.until('edit');
    expect(runtime.started).toHaveLength(2);
    runtime.finish('edit');
    await runtime.until('edit2');
    expect(runtime.started).toHaveLength(3);
    runtime.finish('edit2');
    await second;
    await runtime.until('check');
    runtime.finish('check');
    await Promise.all([first, third]);
    const later = call('four', [{ task: 'later', ...writer }]);
    const readers = call('five', [
      { task: 'reader', agent: 'verifier' },
      { task: 'builder', tools: ['custom'], worktree: true },
    ]);
    await runtime.until('reader');
    await runtime.until('builder');
    runtime.finish('reader');
    runtime.finish('builder');
    await readers;
    expect(runtime.started.some((s) => s.prompt === 'later')).toBe(false);
    runtime.finish('detached');
    await runtime.until('later');
    runtime.finish('later');
    await later;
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
