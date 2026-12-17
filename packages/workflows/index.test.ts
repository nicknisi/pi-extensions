/**
 * Extension wiring tests: drive the factory with a stub ExtensionAPI/ctx and
 * cover the no-UI foreground default, session_shutdown → session_start
 * relaunch (in the original run's directory), and status/stop id lookup.
 * Scripts here never call agent(), so no child session is spawned.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import workflows, { type WorkflowsOptions } from './index.js';

type Handler = (event: unknown, ctx: unknown) => unknown;
type ToolResult = { content: Array<{ type: 'text'; text: string }>; details: Record<string, unknown> };
interface Tool {
  execute: (
    id: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: undefined,
    ctx: unknown,
  ) => Promise<ToolResult>;
}
interface Message {
  customType: string;
  content: string;
}

const dirs: string[] = [];
function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-wf-index-'));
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
});

function loadExtension(options?: WorkflowsOptions) {
  const handlers = new Map<string, Handler[]>();
  const tools = new Map<string, Tool & { name: string }>();
  const commands = new Map<string, unknown>();
  const messages: Message[] = [];
  let active: string[] = [];
  const pi = {
    on: (event: string, handler: Handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
    registerTool: (tool: Tool & { name: string }) => tools.set(tool.name, tool),
    registerCommand: (name: string, command: unknown) => commands.set(name, command),
    registerFlag: () => {},
    getFlag: () => undefined,
    getCommands: () => [...commands.keys()].map((name) => ({ name })),
    getActiveTools: () => active,
    setActiveTools: (names: string[]) => (active = names),
    getAllTools: () => [...tools.values()],
    sendMessage: (message: Message) => messages.push(message),
  };
  workflows(pi as unknown as ExtensionAPI, options);
  return {
    messages,
    tool: tools.get('workflow')!,
    wf: commands.get('wf') as { handler: Handler },
    async emit(event: string, ctx: unknown): Promise<void> {
      for (const handler of handlers.get(event) ?? []) await handler({ type: event }, ctx);
    },
  };
}

function fakeCtx(opts: { hasUI: boolean; cwd: string; sessionFile?: string; confirm?: () => Promise<boolean> }) {
  const notes: string[] = [];
  return {
    notes,
    hasUI: opts.hasUI,
    cwd: opts.cwd,
    mode: opts.hasUI ? 'tui' : 'print',
    isProjectTrusted: () => false,
    sessionManager: { getSessionFile: () => opts.sessionFile },
    ui: {
      notify: (text: string) => notes.push(text),
      setStatus: () => {},
      setWidget: () => {},
      confirm: opts.confirm ?? (async () => true),
      select: async () => undefined,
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

const runJson = (id: string) =>
  JSON.parse(fs.readFileSync(path.join(subagentsRoot, 'workflow-runs', id, 'run.json'), 'utf8')) as Record<
    string,
    unknown
  >;

describe('workflow tool wiring', () => {
  it('runs in the foreground by default without a UI', async () => {
    const ext = loadExtension();
    const ctx = fakeCtx({ hasUI: false, cwd: tmp() });
    await ext.emit('session_start', ctx);
    const res = await ext.tool.execute(
      't1',
      { action: 'run', script: "export const meta = { name: 'fg' };\nreturn 'value-' + args;", args: 7 },
      undefined,
      undefined,
      ctx,
    );
    expect(res.details.status).toBe('completed');
    expect(res.content[0]!.text).toContain('value-7');
    expect(ext.messages).toHaveLength(0);
  });

  it('runs in the background by default with a UI and delivers the result as a message', async () => {
    const ext = loadExtension();
    const ctx = fakeCtx({ hasUI: true, cwd: tmp() });
    await ext.emit('session_start', ctx);
    const res = await ext.tool.execute('t1', { action: 'run', script: "return 'bg-done';" }, undefined, undefined, ctx);
    expect(res.details.background).toBe(true);
    const msg = await waitFor(() => ext.messages.find((m) => m.customType === 'workflows:result'));
    expect(msg.content).toContain('bg-done');
  });

  it('status and stop resolve workflow ids, prefixes, and unknown agent run ids', async () => {
    const ext = loadExtension();
    const ctx = fakeCtx({ hasUI: false, cwd: tmp() });
    await ext.emit('session_start', ctx);
    const res = await ext.tool.execute('t1', { action: 'run', script: 'return 1;' }, undefined, undefined, ctx);
    const id = res.details.id as string;
    const call = (params: Record<string, unknown>) =>
      ext.tool.execute('t2', params, undefined, undefined, ctx).then((r) => r.content[0]!.text);

    expect(await call({ action: 'status', runId: id.slice(0, 6) })).toContain(`${id} inline`);
    expect(await call({ action: 'stop', runId: id })).toBe(`Workflow ${id} already completed.`);
    expect(await call({ action: 'status', runId: 'abcdef1234' })).toContain("No run 'abcdef1234'");
    expect(await call({ action: 'stop', runId: 'abcdef1234' })).toBe("No running workflow or agent 'abcdef1234'.");
    expect(await call({ action: 'stop' })).toBe('stop requires runId.');
  });
});

describe('session_shutdown → session_start relaunch', () => {
  const script = "export const meta = { name: 'gated' };\nawait checkpoint('hold');\nreturn 'ran in ' + cwd;";

  it('marks running workflows interrupted on shutdown and relaunches them in their original cwd', async () => {
    const sessionFile = path.join(tmp(), 'session.jsonl');
    const projectA = tmp();
    const first = loadExtension();
    // The checkpoint dialog never answers, so the run is still going at shutdown.
    const ctxA = fakeCtx({ hasUI: true, cwd: projectA, sessionFile, confirm: () => new Promise<boolean>(() => {}) });
    await first.emit('session_start', ctxA);
    const res = await first.tool.execute('t1', { action: 'run', script }, undefined, undefined, ctxA);
    const id = res.details.id as string;
    await waitFor(() => (runJson(id).status === 'running' ? true : undefined));

    await first.emit('session_shutdown', ctxA);
    expect(runJson(id)).toMatchObject({ status: 'stopped', interrupted: true, cwd: projectA });
    expect(first.messages).toHaveLength(0);

    // The session reopens in a different directory; the relaunch still works in projectA.
    const second = loadExtension();
    const ctxB = fakeCtx({ hasUI: true, cwd: tmp(), sessionFile });
    await second.emit('session_start', ctxB);
    expect(ctxB.notes.some((n) => n.startsWith('Relaunching 1 workflow'))).toBe(true);
    const msg = await waitFor(() => second.messages.find((m) => m.customType === 'workflows:result'));
    expect(msg.content).toContain('Resumed workflow');
    expect(msg.content).toContain(`ran in ${projectA}`);
  });

  it.each(['journal', 'metadata', 'lock'])(
    'blocks stale automatic recovery and saves after a replacement fails in %s',
    async (failure) => {
      const ext = loadExtension();
      const ctx = fakeCtx({ hasUI: true, cwd: tmp(), sessionFile: 'owner' });
      const initial = await ext.tool.execute(
        't',
        { action: 'run', script: 'return args;', args: 'old', background: false },
        undefined,
        undefined,
        ctx,
      );
      const id = initial.details.id as string;
      const dir = path.join(subagentsRoot, 'workflow-runs', id);
      const record = path.join(dir, 'run.json');
      fs.writeFileSync(record, JSON.stringify({ ...runJson(id), status: 'stopped', interrupted: true }));
      const blocker =
        failure === 'lock'
          ? dir + '.lock'
          : path.join(dir, failure === 'journal' ? 'journal.jsonl' : `run.json.${process.pid}.tmp`);
      if (failure === 'journal') fs.unlinkSync(blocker);
      fs.mkdirSync(blocker);
      if (failure === 'lock') fs.writeFileSync(path.join(blocker, 'busy'), '');
      await ext.tool.execute(
        't',
        { action: 'run', relaunch: id, script: 'return "new";', args: 'replacement', background: false },
        undefined,
        undefined,
        ctx,
      );
      if (failure === 'lock') fs.unlinkSync(path.join(blocker, 'busy'));
      fs.rmdirSync(blocker);
      await ext.wf.handler(`save ${id} old`, ctx);
      expect(ctx.notes.at(-1)).toContain('to save');
      await ext.emit('session_start', ctx);
      expect(ctx.notes.join(' ')).not.toContain('Relaunching');
      expect(runJson(id).interrupted).toBe(true);
    },
  );

  it.each(['', '   '])('refuses a blank replacement script without overwriting a saved run: %j', async (script) => {
    const ext = loadExtension(),
      ctx = fakeCtx({ hasUI: false, cwd: tmp() });
    const run = (args: Record<string, unknown>) =>
      ext.tool.execute('t', { action: 'run', ...args }, undefined, undefined, ctx);
    const initial = await run({ script: 'return args;', args: 'saved' });
    const relaunch = initial.details.id as string;
    const before = runJson(relaunch);
    const rejected = await run({ relaunch, script, args: 'changed' });
    expect(rejected.details.status).not.toBe('completed');
    expect(runJson(relaunch)).toEqual(before);
    expect((await run({ relaunch })).content[0]!.text).toContain('saved');
  });

  it.each([true, false])('blocks stale inputs after publish failure (same session: %s)', async (replace) => {
    const first = loadExtension();
    const other = loadExtension();
    const ctx = fakeCtx({ hasUI: false, cwd: tmp() });
    const run = (ext: ReturnType<typeof loadExtension>, params: Record<string, unknown>) =>
      ext.tool.execute('t', { action: 'run', ...params }, undefined, undefined, ctx);
    const initial = await run(first, { script: 'return args;', args: 'old' });
    const relaunch = initial.details.id as string;
    const blocker = path.join(subagentsRoot, 'workflow-runs', relaunch, `run.json.${process.pid}.tmp`);
    fs.mkdirSync(blocker);
    const failed = await run(first, {
      relaunch,
      script: 'export const meta = { requiresJournal: true }; return args;',
      args: 'unpublished',
    });
    expect(failed.details.status).toBe('failed');
    fs.rmdirSync(blocker);
    await first.wf.handler(`save ${relaunch} unpublished`, ctx);
    expect(ctx.notes.at(-1)).toContain('to save');
    expect(fs.existsSync(path.join(process.env.PI_CODING_AGENT_DIR!, 'workflows', 'unpublished.js'))).toBe(false);
    expect((await run(first, { relaunch })).content[0]!.text).toContain('No saved workflow attempt');
    if (replace) {
      const script = `return 'replacement ' + args;`;
      for (const partial of [{ script }, { args: 'newer' }]) {
        expect((await run(first, { relaunch, ...partial })).content[0]!.text).toContain('No saved workflow attempt');
      }
      expect((await run(first, { relaunch, script, args: 'newer' })).content[0]!.text).toContain('replacement newer');
    } else {
      expect((await run(other, { relaunch, args: 'newer' })).details.status).toBe('completed');
    }
    expect((await run(first, { relaunch })).content[0]!.text).toContain('newer');
    await run(other, { relaunch, args: 'latest' });
    expect((await run(first, { relaunch })).content[0]!.text).toContain('latest');
  });

  it.each(['tool', 'command', 'automatic'])(
    'reports a failed %s launch and allows an unchanged retry',
    async (source) => {
      const ext = loadExtension();
      const ctx = fakeCtx({ hasUI: true, cwd: tmp(), sessionFile: 'session' });
      const first = await ext.tool.execute(
        't',
        { action: 'run', script: 'return 1;', background: false },
        undefined,
        undefined,
        ctx,
      );
      const relaunch = first.details.id as string;
      const dir = path.join(subagentsRoot, 'workflow-runs', relaunch);
      const blocker = path.join(dir, `run.json.${process.pid}.tmp`);
      fs.mkdirSync(blocker);
      if (source === 'automatic') {
        fs.writeFileSync(
          path.join(dir, 'run.json'),
          JSON.stringify({ ...runJson(relaunch), status: 'stopped', interrupted: true }),
        );
        await ext.emit('session_start', ctx);
      } else if (source === 'command') {
        await ext.wf.handler(`relaunch ${relaunch}`, ctx);
      } else {
        const failed = await ext.tool.execute('t', { action: 'run', relaunch }, undefined, undefined, ctx);
        expect(failed.details.background).not.toBe(true);
        expect(failed.details).toMatchObject({ id: relaunch, status: 'failed' });
        expect(failed.content[0]!.text).toContain('Could not save workflow metadata');
      }
      if (source !== 'tool') expect(ctx.notes.join(' ')).toContain('Could not save workflow metadata');
      expect(ctx.notes.join(' ')).not.toMatch(/Started workflow|Relaunching/);
      expect(ext.messages).toHaveLength(0);
      fs.rmdirSync(blocker);
      await ext.wf.handler(`save ${relaunch} unchanged`, ctx);
      expect(ctx.notes.at(-1)).not.toContain('to save');
      await ext.wf.handler(`relaunch ${relaunch}`, ctx);
      const msg = await waitFor(() => ext.messages[0]);
      expect(msg.content).toContain('completed');
    },
  );

  it('refuses to relaunch a run whose directory is gone', async () => {
    const projectA = tmp();
    const ext = loadExtension();
    const ctx = fakeCtx({ hasUI: false, cwd: projectA });
    await ext.emit('session_start', ctx);
    const res = await ext.tool.execute('t1', { action: 'run', script: 'return 1;' }, undefined, undefined, ctx);
    const id = res.details.id as string;
    fs.rmSync(projectA, { recursive: true, force: true });
    const relaunch = await ext.tool.execute('t2', { action: 'run', relaunch: id }, undefined, undefined, ctx);
    expect(relaunch.content[0]!.text).toContain('no longer exists');
  });
});

describe('workflows extensionPaths option', () => {
  it('forwards extensionPaths to the subagent runtime and fails closed when the resolver throws', async () => {
    const ext = loadExtension({
      extensionPaths: () => {
        throw new Error('workflow guardrail missing');
      },
    });
    const ctx = fakeCtx({ hasUI: false, cwd: tmp() });
    await ext.emit('session_start', ctx);
    const res = await ext.tool.execute(
      't1',
      { action: 'run', script: "return await agent('hi');" },
      undefined,
      undefined,
      ctx,
    );
    expect(res.details.status).toBe('failed');
    expect(res.content[0]!.text).toContain('workflow guardrail missing');
  });
});
