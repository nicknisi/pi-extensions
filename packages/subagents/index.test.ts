import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ModelRegistry, ModelRuntime, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as shared from '@nicknisi/pi-shared';
import { readRunArtifacts, type SpawnOptions, type SpawnResult } from '@nicknisi/pi-shared';
import subagents, { type SubagentsOptions } from './index.js';
import { acquireVerifier, withWriters } from './checkout-barrier.js';
import { loadPatchState, recordPatchDecision } from './patch-staging.js';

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
  vi.unstubAllEnvs();
});

function loadExtension(options?: SubagentsOptions, builtins: string[] = []) {
  const handlers = new Map<string, Handler[]>();
  const tools = new Map<string, Tool>();
  const commands = new Map<string, { handler: Handler }>();
  const messages: Array<{ customType?: string; content?: string }> = [];
  const entries: Array<{ customType: string; data: unknown }> = [];
  const skills: { name: string; source: 'skill'; sourceInfo: { path: string; scope: string } }[] = [];
  let active: string[] = [...builtins];
  const pi = {
    exec: vi.fn<ExtensionAPI['exec']>(),
    on: (event: string, handler: Handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
    registerTool: (tool: Tool) => tools.set(tool.name, tool),
    registerCommand: (name: string, command: { handler: Handler }) => commands.set(name, command),
    registerShortcut: () => {},
    registerMessageRenderer: () => {},
    getCommands: () => skills,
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
    skills,
    exec: pi.exec,
    command: (name: string, args: string, ctx: unknown) => commands.get(name)!.handler(args, ctx),
    fleet: (params: Record<string, unknown>, ctx: unknown) =>
      tools.get('fleet')!.execute('list', params, undefined, undefined, ctx),
    cancel: (runId: string, ctx: unknown) =>
      tools.get('fleet')!.execute('cancel', { action: 'cancel', runId }, undefined, undefined, ctx),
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

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function controlledRuntime() {
  const started: SpawnOptions[] = [];
  const pending = new Map<string, (result?: SpawnResult) => void>();
  function spawn(opts: SpawnOptions, runId = opts.prompt) {
    started.push(opts);
    const done = new Promise<SpawnResult>((resolve) => {
      pending.set(opts.prompt, (result) =>
        resolve(
          result ?? {
            ok: true,
            text: 'done',
            runId,
            usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
            durationMs: 1,
          },
        ),
      );
    });
    return { runId, done };
  }
  vi.spyOn(shared, 'createSubagentRuntime').mockReturnValue({
    namespace: 'subagents',
    spawnDetached: spawn,
    spawn: (opts) => spawn(opts).done,
    resumeDetached: (run, extra) => ({
      runId: run.runId,
      done: (extra?.beforeLaunch?.() ?? Promise.resolve()).then(
        () => spawn(run.resume!, run.runId).done,
        (error): SpawnResult => ({
          ok: false,
          runId: run.runId,
          kind: 'crashed',
          error: String(error),
          text: '',
          durationMs: 0,
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        }),
      ),
    }),
    listRuns: () => [],
    activeCount: () => 0,
  });
  return {
    started,
    finish: (prompt: string, result?: SpawnResult) => pending.get(prompt)!(result),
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
    await ext.emit('session_start', {}, ctx);
    expect(ext.dispatch.description).toContain('builder');
    for (const task of [
      { ...spec, worktree: false },
      { ...spec, verification: 'true' },
      { ...spec, tools: undefined, profile: 'reviewer' },
    ]) {
      expect((await call(task)).content[0]?.text).toContain('explicitly requested bash');
    }
    expect(runtime.started).toEqual([]);
    const allowed = call({ ...spec, profile: 'reviewer' });
    expect(await runtime.until('verify')).toMatchObject({
      verification: 'check',
      worktree: true,
      systemPrompt: 'builder',
    });
    const failed = {
      ok: false,
      runId: 'failed-check-123',
      kind: 'verification_failed',
      error: 'check changed export',
      text: '',
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      durationMs: 1,
      verification: { command: 'check', baseCommit: 'base', outcome: 'passed', verdict: 'recheck-required' },
    } as const;
    runtime.finish('verify', failed);
    const text = (await allowed).content[0]!.text;
    expect(text).toContain(failed.runId);
    expect(text).toContain('recheck-required');
    const success = call({ ...spec, task: 'second' });
    await runtime.until('second');
    runtime.finish('second', {
      ok: true,
      runId: 'passed-check-456',
      text: 'done',
      durationMs: 1,
      usage: failed.usage,
      verification: { ...failed.verification, verdict: 'same-patch' },
    });
    expect((await success).content[0]!.text).toContain('passed-check-456');
  });

  it.each(['project', 'checkout', 'user', 'home'])('checks %s skill trust for user profiles', async (source) => {
    const cwd = tmp();
    const userSkill = source === 'user' || source === 'home';
    if (source === 'home') {
      vi.stubEnv('HOME', cwd);
      vi.stubEnv('USERPROFILE', cwd);
      process.env.PI_CODING_AGENT_DIR = path.join(cwd, '.pi', 'agent');
    }
    const dir = path.join(process.env.PI_CODING_AGENT_DIR!, 'agents');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'reviewer.md'), '---\ndescription: reviewer\nskills: audit\n---\nreview');
    const file =
      source === 'home'
        ? path.join(process.env.PI_CODING_AGENT_DIR!, 'skills', 'audit', 'SKILL.md')
        : path.join(source === 'checkout' ? cwd : tmp(), 'SKILL.md');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'audit');
    const runtime = controlledRuntime();
    const ext = loadExtension();
    ext.skills.push({
      name: 'skill:audit',
      source: 'skill',
      sourceInfo: { path: file, scope: source === 'project' ? 'project' : 'user' },
    });
    let trusted = source !== 'home';
    const ctx = { ...fakeCtx({ cwd, hasUI: true }), isProjectTrusted: () => trusted };
    try {
      await ext.emit('session_start', {}, ctx);
      const call = ext.dispatch.execute(
        'review',
        { tasks: [{ task: 'inspect', profile: 'reviewer' }] },
        undefined,
        undefined,
        ctx,
      );
      const opts = await runtime.until('inspect');
      runtime.finish('inspect');
      await call;
      expect(opts).toMatchObject({ skillPaths: [file], projectProfile: !userSkill });
      const authorize = vi.mocked(shared.createSubagentRuntime).mock.calls.at(-1)![0]!.authorizeLaunch!;
      trusted = false;
      expect(authorize(opts)).toBe(userSkill);
      if (userSkill) {
        const target = path.join(cwd, 'retargeted.md');
        fs.writeFileSync(target, 'changed');
        fs.unlinkSync(file);
        fs.symlinkSync(target, file);
        expect(authorize(opts)).toBe(false);
      }
      await ext.emit('input', { text: '&reviewer blocked', source: 'user' }, ctx);
      expect(runtime.started).toHaveLength(1);
      expect(ctx.notes.join(' ')).toContain('not trusted');
    } finally {
      await ext.emit('session_shutdown', {}, ctx);
    }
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
      expect(await runtime.until('audit')).toMatchObject({
        systemPrompt: 'user persona',
        tools: ['read'],
        projectProfile: false,
      });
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

function saveRun(runId: string, fields: object) {
  const dir = path.join(subagentsRoot, 'runs', 'subagents');
  fs.mkdirSync(dir, { recursive: true });
  const run = {
    namespace: 'subagents',
    runId,
    status: 'completed',
    startedAt: Date.now(),
    promptPreview: runId,
    ...fields,
  };
  fs.writeFileSync(path.join(dir, `${runId}.json`), JSON.stringify(run));
  return path.join(dir, `${runId}.patch`);
}

describe('handoff commands', () => {
  it.each(['unavailable', 'empty', 'saved', 'legacy'])('presents only current exports (%s)', async (patch) => {
    const runId = 'recaptured';
    saveRun(runId, {
      endedAt: Date.now(),
      worktree: { path: '/wt', patchPath: '/previous.patch', changedFiles: 17 },
      ...(patch !== 'legacy' && { storage: { patch, report: 'saved', transcript: 'saved' } }),
    });
    const result = await loadExtension().fleet({ action: 'result', runId }, fakeCtx({ cwd: tmp(), hasUI: false }));
    const text = result.content[0]!.text;
    if (patch === 'saved' || patch === 'legacy') expect(text).toContain('patch: /previous.patch (17 files)');
    else {
      expect(text).toContain(patch === 'empty' ? 'no changes' : 'export unavailable');
      expect(text).not.toMatch(/previous\.patch|17 files/);
    }
  });

  it.each(['legacy', 'snapshot'])('honors a %s decision made while queued for the writer slot', async (key) => {
    const cwd = tmp();
    const patch = saveRun('queued', { worktree: { path: '/wt' } });
    const preview = 'diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1 +1 @@\n-before\n+after\n';
    fs.writeFileSync(patch, preview);
    const ext = loadExtension();
    ext.exec.mockResolvedValue({ code: 0, stdout: '', stderr: '', killed: false, truncated: false });
    const ctx = fakeCtx({ cwd, hasUI: true });
    Object.assign(ctx.ui, {
      custom(build: (...args: unknown[]) => { handleInput(key: string): void }) {
        const overlay = build({ requestRender() {} }, { fg: (_: string, t: string) => t }, {}, vi.fn());
        if (key === 'legacy') {
          overlay.handleInput('e');
          overlay.handleInput('s');
        } else overlay.handleInput('\r');
      },
    });
    const dir = path.join(subagentsRoot, 'patches');
    const decisionKey = key === 'legacy' ? patch : `${patch}#${createHash('sha256').update(preview).digest('hex')}`;
    const release = await acquireVerifier(cwd, new AbortController().signal);
    try {
      await ext.command('patches', '', ctx);
      expect(ctx.notes).toEqual([]);
      recordPatchDecision(dir, decisionKey, 'discarded', 42);
    } finally {
      release();
    }
    expect(await waitFor(() => ctx.notes[0])).toContain('already discarded');
    expect(ext.exec.mock.calls.map(([, args]) => args[1])).toEqual(['--check']);
    expect(loadPatchState(dir).decisions).toEqual({ [decisionKey]: { decision: 'discarded', at: 42 } });
  });

  it('checks and applies from the owning root only, including when opened in a subdirectory', async () => {
    const repoRoot = fs.realpathSync(tmp());
    const other = tmp();
    for (const cwd of [repoRoot, other]) execFileSync('git', ['init', '-q'], { cwd });
    const cwd = path.join(repoRoot, 'nested');
    fs.mkdirSync(cwd);
    fs.writeFileSync(saveRun('owned', { worktree: { path: '/wt', repoRoot } }), 'preview');
    const ext = loadExtension();
    ext.exec.mockResolvedValue({ code: 0, stdout: '', stderr: '', killed: false, truncated: false });
    const ctx = fakeCtx({ cwd, hasUI: true });
    Object.assign(ctx.ui, {
      custom(build: (...args: unknown[]) => { handleInput(key: string): void }) {
        build({ requestRender() {} }, { fg: (_: string, t: string) => t }, {}, vi.fn()).handleInput('\r');
      },
    });
    await ext.command('patches', '', ctx);
    await waitFor(() => ctx.notes[0]);
    expect(ext.exec.mock.calls.map(([, args, options]) => [args[1], options?.cwd])).toEqual([
      ['--check', repoRoot],
      ['--3way', repoRoot],
    ]);
    fs.writeFileSync(path.join(subagentsRoot, 'runs', 'subagents', 'owned.patch'), 'another');
    await ext.command('patches', '', fakeCtx({ cwd: other, hasUI: false }));
    expect(ext.exec).toHaveBeenCalledTimes(2);
  });

  it('never sends an export with a missing requested receipt to Git preflight', async () => {
    const patch = saveRun('lost', {
      worktree: { path: '/wt' },
      storage: { patch: 'saved', report: 'saved', transcript: 'saved' },
      resume: { prompt: 'check', worktree: true, tools: ['bash'], verification: 'test' },
    });
    fs.writeFileSync(patch, 'replacement');
    const ext = loadExtension();
    const ctx = fakeCtx({ cwd: tmp(), hasUI: true });
    await ext.command('patches', '', ctx);
    expect(ctx.notes).toEqual(['No pending patches.']);
    expect(ext.exec).not.toHaveBeenCalled();
  });

  it('uses the preview bytes for git even if the patch is replaced while waiting for a writer slot', async () => {
    const cwd = tmp();
    const preview = Buffer.concat([Buffer.from('diff --git a/f b/f\nGIT binary patch\n'), Buffer.from([0, 255, 128])]);
    const digest = createHash('sha256').update(preview).digest('hex');
    const checked = (digest: string) =>
      saveRun('snapshot', {
        worktree: { path: '/wt' },
        storage: { report: 'saved', transcript: 'disabled', patch: 'saved' },
        verification: { outcome: 'passed', verdict: 'same-patch', inputSha256: digest, exportSha256: digest },
      });
    const patch = checked(digest);
    fs.writeFileSync(patch, preview);
    const ext = loadExtension();
    const seen: Buffer[] = [];
    ext.exec.mockImplementation(async (_, args) => {
      seen.push(fs.readFileSync(args[2]!));
      return { code: 0, stdout: '', stderr: '', killed: false, truncated: false };
    });
    const ctx = fakeCtx({ cwd, hasUI: true });
    const release = await acquireVerifier(cwd, new AbortController().signal);
    try {
      Object.assign(ctx.ui, {
        custom(build: (tui: object, theme: object) => { handleInput(data: string): void }) {
          const overlay = build({ requestRender() {} }, { fg: (_: string, text: string) => text });
          overlay.handleInput('\r');
        },
      });
      await ext.command('patches', '', ctx);
      expect(seen).toEqual([preview]);
      fs.writeFileSync(patch, 'replacement');
    } finally {
      release();
    }
    await waitFor(() => ctx.notes[0]);
    expect(ctx.notes[0]).toContain('Applied patch');
    expect(seen).toEqual([preview, preview]);
    expect(ext.exec.mock.calls[1]?.[1][1]).toBe('--3way');
    // Replacement bytes must not even reach preflight until independently checked.
    Object.assign(ctx.ui, { custom: vi.fn() });
    await ext.command('patches', '', ctx);
    expect(seen).toEqual([preview, preview]);
    const replacement = createHash('sha256').update('replacement').digest('hex');
    checked(replacement);
    await ext.command('patches', '', ctx);
    expect(seen.at(-1)).toEqual(Buffer.from('replacement'));
    fs.writeFileSync(patch, preview);
    checked(digest);
    const count = seen.length;
    await ext.command('patches', '', ctx);
    expect(seen).toHaveLength(count);
  });

  it('does not open a stale overlay after the session changes during preflight', async () => {
    const ext = loadExtension();
    fs.writeFileSync(saveRun('slow', { worktree: { path: '/wt' } }), 'preview');
    const ctx = fakeCtx({ cwd: tmp(), hasUI: true });
    const custom = vi.fn();
    Object.assign(ctx.ui, { custom });
    const preflight = deferred<Awaited<ReturnType<ExtensionAPI['exec']>>>();
    ext.exec.mockReturnValue(preflight.promise);
    const command = ext.command('patches', '', ctx);
    await waitFor(() => ext.exec.mock.calls[0]);
    await ext.emit('session_shutdown', {}, ctx);
    await ext.emit('session_start', {}, fakeCtx({ cwd: tmp(), hasUI: false }));
    preflight.resolve({ code: 0, stdout: '', stderr: '', killed: false, truncated: false });
    await command;
    expect(custom).not.toHaveBeenCalled();
  });

  it('lets Escape dismiss a queued patch without applying it when the writer releases', async () => {
    const cwd = tmp();
    fs.writeFileSync(saveRun('blocked', { worktree: { path: '/wt' } }), 'preview');
    const ext = loadExtension();
    ext.exec.mockResolvedValue({ code: 0, stdout: '', stderr: '', killed: false, truncated: false });
    const close = vi.fn();
    const ctx = fakeCtx({ cwd, hasUI: true });
    Object.assign(ctx.ui, {
      custom(build: (...args: unknown[]) => { handleInput(key: string): void }) {
        const overlay = build({ requestRender() {} }, { fg: (_: string, t: string) => t }, {}, close);
        overlay.handleInput('\r');
        overlay.handleInput('\x1b');
      },
    });
    const release = await acquireVerifier(cwd, new AbortController().signal);
    try {
      await ext.command('patches', '', ctx);
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      release();
    }
    await withWriters(
      cwd,
      new AbortController().signal,
      async () => {},
      async () => {},
    );
    expect(ext.exec).toHaveBeenCalledTimes(1);
    expect(ext.exec.mock.calls[0]![1][1]).toBe('--check');
  });

  it.each([true, false])('retains only validated live recovery paths (persisted report: %s)', async (persisted) => {
    const runId = 'stale-copy';
    const digest = createHash('sha256').update('old').digest('hex');
    const backup = path.join(subagentsRoot, 'runs', 'subagents', runId + '.patch.' + digest + '.input');
    const run = {
      runId,
      namespace: 'subagents',
      status: 'failed' as const,
      startedAt: Date.now(),
      promptPreview: 'changed',
      verification: {
        command: 'run',
        outcome: 'passed' as const,
        verdict: 'recheck-required' as const,
        baseCommit: 'b'.repeat(40),
        inputSha256: digest,
        exportSha256: 'c'.repeat(64),
        recoveryPath: backup,
      },
    };
    saveRun(runId, run);
    fs.writeFileSync(backup, 'old');
    controlledRuntime();
    const ext = loadExtension();
    const live = vi.mocked(shared.createSubagentRuntime).mock.results.at(-1)!.value;
    live.listRuns = () => [run];
    const ctx = fakeCtx({ cwd: tmp(), hasUI: true });
    const inspect = () => ext.fleet({ action: 'result', runId }, ctx);
    if (!persisted) fs.unlinkSync(path.join(path.dirname(backup), runId + '.json'));
    expect((await inspect()).content[0]?.text).toContain(backup);
    fs.writeFileSync(backup, 'corrupt');
    const result = await inspect();
    expect(result.content[0]?.text).not.toContain(backup);
    expect(JSON.stringify(result.details)).not.toContain(backup);
    const unrelated = path.join(tmp(), 'unrelated');
    fs.writeFileSync(unrelated, 'old');
    run.verification.recoveryPath = unrelated;
    expect(JSON.stringify(await inspect())).not.toContain(unrelated);
  });

  it('reports an explicitly empty legacy export without assuming missing evidence means empty', async () => {
    const ext = loadExtension();
    const ctx = fakeCtx({ cwd: tmp(), hasUI: true });
    for (const [runId, changedFiles, label] of [
      ['empty', 0, 'no changes'],
      ['unknown', undefined, 'export unavailable'],
    ] as const) {
      saveRun(runId, { endedAt: Date.now(), worktree: { path: '/wt', changedFiles } });
      expect((await ext.fleet({ action: 'result', runId }, ctx)).content[0]?.text).toContain(label);
    }
  });

  it('does not authorize a missing run through a differently named JSON file', async () => {
    const ext = loadExtension();
    const patch = saveRun('orphan', { worktree: { path: '/wt' } });
    fs.renameSync(patch.replace('.patch', '.json'), path.join(path.dirname(patch), 'other.json'));
    fs.writeFileSync(patch.replace('.patch', '.json'), '{');
    fs.writeFileSync(patch, 'untrusted');
    await ext.command('patches', '', fakeCtx({ cwd: tmp(), hasUI: true }));
    expect(ext.exec).not.toHaveBeenCalled();
  });

  it('never preflights orphan, corrupt or unsettled history-limited handoffs', async () => {
    const ext = loadExtension();
    const patch = saveRun('broken', { worktree: { path: '/wt' } });
    fs.writeFileSync(patch, 'diff');
    fs.writeFileSync(patch.replace('.patch', '.json'), '{');
    fs.writeFileSync(path.join(path.dirname(patch), 'orphan.patch'), 'diff');
    // Don't depend on filesystem traversal order to decide which run falls outside the cap.
    const paths = Array.from({ length: 501 }, (_, i) =>
      saveRun(`run-${i}`, { worktree: { path: '/wt' }, verificationPending: true }),
    );
    const visible = new Set(readRunArtifacts(path.join(subagentsRoot, 'runs')).map((run) => run.runId));
    const hidden = paths.find((file) => !visible.has(path.basename(file, '.patch')));
    expect(hidden).toBeDefined();
    fs.writeFileSync(hidden!, 'diff');
    const ctx = fakeCtx({ cwd: tmp(), hasUI: true });
    await ext.command('patches', '', ctx);
    expect(ctx.notes).toEqual(['No pending patches.']);
    expect(ext.exec).not.toHaveBeenCalled();
  });

  it('targets settled patches, results and cancellations outside history', async () => {
    const ext = loadExtension();
    const patch = saveRun('target-old', { worktree: { path: '/wt' }, output: 'saved result' });
    fs.writeFileSync(patch, 'diff');
    fs.utimesSync(patch.replace('.patch', '.json'), 1, 1);
    for (let i = 0; i < 500; i++) saveRun(`other-${i}`, {});
    const root = path.join(subagentsRoot, 'runs');
    expect(readRunArtifacts(root).some((run) => run.runId === 'target-old')).toBe(false);
    const ctx = fakeCtx({ cwd: tmp(), hasUI: true });
    Object.assign(ctx.ui, { custom: vi.fn() });
    ext.exec.mockResolvedValue({ code: 0, stdout: '', stderr: '', killed: false, truncated: false });
    const read = vi.spyOn(shared, 'readRunArtifacts');
    expect((await ext.fleet({ action: 'result', runId: 'target' }, ctx)).content[0]?.text).toContain('saved result');
    expect((await ext.cancel('target', ctx)).content[0]?.text).toContain('already finished');
    await ext.command('patches', '', ctx);
    expect(ext.exec).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith(root, { prefix: 'target', recovery: true });
    expect(read).toHaveBeenCalledWith(root, { prefix: 'target', recovery: false });
    expect(read).toHaveBeenCalledWith(root, { runIds: new Set(['target-old']), recovery: false });
    await ext.command('fleet', 'target', ctx);
    expect(ctx.notes).toEqual([]);
  });

  it('compares only an exact or unique visible freshness prefix, never ambiguous or missing IDs', async () => {
    const ext = loadExtension(undefined, ['bash', 'read']);
    const ctx = { ...fakeCtx({ cwd: tmp(), hasUI: true }), isProjectTrusted: () => true };
    for (const runId of ['abcdef12-123', 'abcdef34-456']) {
      saveRun(runId, { verification: { outcome: 'passed', verdict: 'same-patch', baseCommit: runId } });
    }
    const compare = vi.spyOn(shared, 'compareHandoff').mockReturnValue('changed');
    for (const id of ['abcdef12', 'abcdef34-456', 'abcdef', 'missing', '']) {
      await ext.command('fleet', `freshness ${id}`, ctx);
    }
    expect(compare.mock.calls.map(([, receipt]) => receipt.baseCommit)).toEqual(['abcdef12-123', 'abcdef34-456']);
    expect(ctx.notes).toEqual([
      expect.stringContaining('Git export: changed'),
      expect.stringContaining('Git export: changed'),
      expect.stringContaining('Ambiguous'),
      expect.stringContaining('No run matches'),
      expect.stringContaining('Usage:'),
    ]);
  });
});

describe('checkout scheduling', () => {
  function queuedPair() {
    const cwd = tmp();
    const sessionFile = path.join(tmp(), 'parent.jsonl');
    for (const [runId, options] of [
      ['writer', { tools: ['edit'], allowTreeMutation: true }],
      ['verifier', { tools: ['read'], freshVerifier: true }],
    ] as const) {
      saveRun(runId, {
        status: 'aborted',
        interrupted: true,
        ownerSession: sessionFile,
        resume: { prompt: runId, projectProfile: true, cwd, parentSession: sessionFile, ...options },
      });
    }
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const blocker = withWriters(
      cwd,
      new AbortController().signal,
      async () => {},
      () => held,
    );
    return {
      ctx: { ...fakeCtx({ cwd, sessionFile, hasUI: true }), isProjectTrusted: () => true },
      unblock: () => {
        release();
        return blocker;
      },
    };
  }

  it.each(['trust', 'cwd'])('refuses queued writer and verifier resumes after a change of %s', async (change) => {
    const runtime = controlledRuntime();
    const ext = loadExtension();
    const { ctx, unblock } = queuedPair();
    try {
      await ext.emit('session_start', {}, ctx);
      expect(runtime.started).toEqual([]);
      if (change === 'trust') ctx.isProjectTrusted = () => false;
      else ctx.cwd = tmp();
      await unblock();
      await waitFor(() => ext.messages[1]);
      expect(ctx.notes.filter((note) => note.includes('not trusted'))).toHaveLength(2);
      expect(runtime.started).toEqual([]);
    } finally {
      await unblock();
      await ext.emit('session_shutdown', {}, ctx);
    }
  });

  it('lists and durably cancels waiting reservations outside history before launch', async () => {
    const ext = loadExtension();
    const { ctx, unblock } = queuedPair();
    try {
      const root = path.join(subagentsRoot, 'runs');
      for (const id of ['writer', 'verifier']) fs.utimesSync(path.join(root, 'subagents', id + '.json'), 1, 1);
      for (let i = 0; i < 500; i++) saveRun(`old-${i}`, {});
      expect(readRunArtifacts(root).some((r) => r.interrupted)).toBe(false);
      await ext.emit('session_start', {}, ctx);
      const list = await ext.fleet({ action: 'list' }, ctx);
      for (const runId of ['writer', 'verifier']) {
        expect(list.details.runs).toContainEqual(expect.objectContaining({ runId, status: 'queued' }));
        expect((await ext.cancel(runId.slice(0, 4), ctx)).content[0]?.text).toContain('Cancelled');
      }
      await ext.emit('session_shutdown', {}, ctx);
      expect(readRunArtifacts(root, { resumeOwner: ctx.sessionManager!.getSessionFile()! })).toEqual([]);
    } finally {
      await ext.emit('session_shutdown', {}, ctx);
      await unblock();
    }
  });

  it('does not advertise or cancel a checkout reservation claimed by a different runtime', async () => {
    const ext = loadExtension();
    const { ctx, unblock } = queuedPair();
    const artifactsDir = path.join(subagentsRoot, 'runs');
    const owner = shared.createSubagentRuntime({ namespace: 'subagents', artifactsDir });
    const stop = new AbortController();
    const held = deferred<void>();
    const run = readRunArtifacts(artifactsDir).find((r) => r.runId === 'writer')!;
    const { done } = owner.resumeDetached(run, { signal: stop.signal, beforeLaunch: () => held.promise });
    try {
      await ext.emit('session_start', {}, ctx);
      expect(ctx.notes.join(' ')).toContain('Resuming 1 subagent run ');
      expect((await ext.cancel('writer', ctx)).content[0]?.text).toContain('not cancellable');
      expect((await ext.fleet({ action: 'list' }, ctx)).details.runs).not.toContainEqual(
        expect.objectContaining({ runId: 'writer', status: 'queued' }),
      );
    } finally {
      stop.abort();
      held.resolve();
      await done;
      await ext.emit('session_shutdown', {}, ctx);
      await unblock();
    }
  });

  it('keeps one cancellable reservation when two instances reopen the same session', async () => {
    const first = loadExtension();
    const second = loadExtension();
    const { ctx, unblock } = queuedPair();
    try {
      await first.emit('session_start', {}, ctx);
      await second.emit('session_start', {}, ctx);
      expect(ctx.notes.filter((note) => note.includes('Resuming'))).toHaveLength(1);
      expect((await second.cancel('writer', ctx)).content[0]?.text).toContain('Cancelled');
      await waitFor(() => first.messages[0]);
      expect(second.messages).toHaveLength(0);
      await first.emit('session_shutdown', {}, ctx);
      const saved = readRunArtifacts(path.join(subagentsRoot, 'runs'));
      expect(saved.find((r) => r.runId === 'writer')).toMatchObject({ status: 'aborted' });
      expect(saved.find((r) => r.runId === 'writer')?.interrupted).toBeFalsy();
      expect(saved.find((r) => r.runId === 'verifier')?.interrupted).toBe(true);
    } finally {
      await second.emit('session_shutdown', {}, ctx);
      await unblock();
    }
  });

  it('retries both queued roles after host exit but durably cancels both before the next restart', async () => {
    const ext = loadExtension();
    const { ctx, unblock } = queuedPair();
    const saved = () => readRunArtifacts(path.join(subagentsRoot, 'runs'));
    try {
      await ext.emit('session_start', {}, ctx);
      await ext.emit('session_shutdown', {}, ctx);
      expect(saved().filter((run) => run.interrupted)).toHaveLength(2);
      await ext.emit('session_start', {}, ctx);
      const list = await ext.fleet({ action: 'list' }, ctx);
      expect(list.details.runs).toEqual(
        expect.arrayContaining(
          ['writer', 'verifier'].map((runId) => expect.objectContaining({ runId, status: 'queued' })),
        ),
      );
      for (const id of ['writer', 'verifier'])
        expect((await ext.cancel(id, ctx)).content[0]?.text).toContain('Cancelled');
      await ext.emit('session_shutdown', {}, ctx);
      expect(saved()).toHaveLength(2);
      for (const run of saved()) {
        expect(run.status).toBe('aborted');
        expect(run.interrupted).toBeFalsy();
      }
      ctx.notes.length = 0;
      await ext.emit('session_start', {}, ctx);
      expect(ctx.notes.join(' ')).not.toContain('Resuming');
    } finally {
      await ext.emit('session_shutdown', {}, ctx);
      await unblock();
    }
  });
  it.each(['writer', 'verifier'])('rechecks trust before launching a queued project %s', async (role) => {
    const cwd = tmp();
    const runtime = controlledRuntime();
    profile(path.join(cwd, '.pi', 'agents'), 'delayed', role === 'writer' ? 'write' : 'read');
    const ext = loadExtension();
    let trusted = true;
    const ctx = { ...fakeCtx({ cwd, hasUI: false }), isProjectTrusted: () => trusted };
    await ext.emit('session_start', {}, ctx);
    const delayed = {
      task: 'later',
      profile: 'reviewer',
      ...(role === 'writer' ? { allowTreeMutation: true } : { freshVerifier: true, background: true }),
    };
    const result = ext.dispatch.execute('wait', { tasks: [{ task: 'first' }, delayed] }, undefined, undefined, ctx);
    await runtime.until('first');
    trusted = false;
    runtime.finish('first');
    await vi.waitFor(() => expect(runtime.started).toHaveLength(1));
    await new Promise((resolve) => setImmediate(resolve));
    if (runtime.started.length > 1) runtime.finish('later');
    expect((await result).content[0]?.text).toMatch(/not trusted/);
    expect(runtime.started.map((s) => s.prompt)).toEqual(['first']);
  });

  it('ignores late usage and completion after a parallel progress callback fails', async () => {
    const runtime = controlledRuntime();
    const ext = loadExtension();
    const update = vi.fn(() => {
      if (runtime.started.length) throw new Error('sibling update failed');
    });
    await expect(
      ext.dispatch.execute(
        'late',
        { tasks: [{ task: 'first' }, { task: 'second' }] },
        undefined,
        update,
        fakeCtx({ cwd: tmp(), hasUI: false }),
      ),
    ).rejects.toThrow('sibling update failed');
    expect(runtime.started.map((opts) => opts.prompt)).toEqual(['first']);
    const calls = update.mock.calls.length;
    runtime.started[0]!.onUsage?.({ inputTokens: 1, outputTokens: 0, totalTokens: 1 });
    runtime.finish('first');
    await new Promise((resolve) => setImmediate(resolve));
    expect(update).toHaveBeenCalledTimes(calls);
  });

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

  it('blocks ambiguous legacy profiles but resumes explicit non-project personas as running during initialization', async () => {
    const cwd = tmp();
    const sessionFile = path.join(tmp(), 'parent.jsonl');
    const runtime = controlledRuntime();
    const ext = loadExtension();
    const ctx = { ...fakeCtx({ cwd, sessionFile, hasUI: true }), isProjectTrusted: () => false };
    const fields = { interrupted: true, status: 'aborted', ownerSession: sessionFile };
    const unknownSkill = path.join(tmp(), 'SKILL.md');
    fs.writeFileSync(unknownSkill, 'unknown origin');
    for (const [prompt, opts] of Object.entries({
      legacy: { agent: 'reviewer' },
      promptOnly: { systemPrompt: 'persona' },
      skills: { skillPaths: ['/untrusted'] },
      oldUser: { projectProfile: false, skillPaths: [unknownSkill] },
      corruptList: { projectProfile: false, projectSkills: false, skillPaths: 'bad' },
      corruptItem: { projectProfile: false, projectSkills: false, skillPaths: [null] },
      user: { agent: 'reviewer', systemPrompt: 'persona', projectProfile: false },
    })) {
      saveRun(prompt, { ...fields, resume: { prompt, cwd, tools: ['read'], parentSession: sessionFile, ...opts } });
    }
    try {
      await ext.emit('session_start', {}, ctx);
      expect(await runtime.until('user')).toMatchObject({ builtinReadersOnly: true });
      // Shared re-reads the original options after acquiring the durable lease.
      const reread = { prompt: 'user', cwd, tools: ['read'], projectProfile: false };
      const authorize = vi.mocked(shared.createSubagentRuntime).mock.calls.at(-1)![0]!.authorizeLaunch!;
      expect(authorize(reread)).toBe(true);
      expect(reread).toMatchObject({ builtinReadersOnly: true });
      const live = vi.mocked(shared.createSubagentRuntime).mock.results.at(-1)!.value;
      live.listRuns = () => [
        {
          ...fields,
          namespace: 'subagents',
          runId: 'user',
          status: 'running',
          startedAt: Date.now(),
          promptPreview: 'user',
        },
      ];
      expect(runtime.started.map((s) => s.prompt)).toEqual(['user']);
      expect((await ext.fleet({ action: 'list' }, ctx)).content[0]?.text).toContain('running');
      expect(ctx.notes.join(' ')).toContain('not trusted');
    } finally {
      for (const s of runtime.started) runtime.finish(s.prompt);
      await ext.emit('session_shutdown', {}, ctx);
    }
  });

  it('requests owner-specific resume discovery independently of the bounded fleet history', async () => {
    const read = vi.spyOn(shared, 'readRunArtifacts');
    const ext = loadExtension();
    const sessionFile = path.join(tmp(), 'parent.jsonl');
    const ctx = fakeCtx({ cwd: tmp(), sessionFile, hasUI: true });
    try {
      await ext.emit('session_start', {}, ctx);
      expect(read).toHaveBeenCalledWith(path.join(subagentsRoot, 'runs'), {
        recovery: false,
        resumeOwner: sessionFile,
      });
    } finally {
      await ext.emit('session_shutdown', {}, ctx);
    }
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

  it('carries explicit dispatch consent into resume but never upgrades unsafe legacy tools on trust alone', async () => {
    const cwd = tmp();
    const sessionFile = path.join(tmp(), 'parent.jsonl');
    const ctx = { ...fakeCtx({ cwd, sessionFile, hasUI: true }), isProjectTrusted: () => true };
    // Stop before SDK launch, after the real runtime writes the durable options.
    const original = loadExtension({
      extensionPaths: () => {
        throw new Error('stop before SDK launch');
      },
    });
    await original.dispatch.execute(
      'grant',
      { tasks: [{ task: 'allowed', tools: ['edit'], allowTreeMutation: true }] },
      undefined,
      undefined,
      ctx,
    );
    const grant = readRunArtifacts(path.join(subagentsRoot, 'runs'))[0]!.resume!;
    expect(grant).toMatchObject({ allowTreeMutation: true, parentSession: sessionFile, tools: ['edit'] });
    const runtime = controlledRuntime();
    const ext = loadExtension();
    const denied = {
      legacy: { agent: 'builder', tools: ['write'] },
      defaults: {},
      invalid: { tools: 'edit' },
      string: { tools: ['bash'], allowTreeMutation: 'true' },
      reader: { tools: ['extension'], builtinReadersOnly: true },
      conflict: { tools: ['write'], freshVerifier: true, allowTreeMutation: true },
    };
    const authorize = vi.mocked(shared.createSubagentRuntime).mock.calls[0]![0]!.authorizeLaunch!;
    for (const [prompt, opts] of Object.entries({
      ...denied,
      resumed: grant,
      isolated: { worktree: true, tools: ['write'] },
    })) {
      const resume = { cwd, parentSession: sessionFile, ...opts, prompt };
      saveRun(prompt, { status: 'aborted', interrupted: true, ownerSession: sessionFile, resume });
      if (prompt in denied) expect(authorize(resume as SpawnOptions)).toBe(false);
    }
    try {
      await ext.emit('session_start', {}, ctx);
      await runtime.until('resumed');
      await runtime.until('isolated');
      expect(runtime.started.map((o) => o.prompt).sort()).toEqual(['isolated', 'resumed']);
      expect(ctx.notes.filter((n) => n.includes('allowTreeMutation'))).toHaveLength(Object.keys(denied).length);
      runtime.finish('resumed');
      runtime.finish('isolated');
    } finally {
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
      { prompt: 'edit', tools: ['write'], allowTreeMutation: true },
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
          tools: ['read'],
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
          tools: ['read'],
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
