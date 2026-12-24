import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Type } from 'typebox';

// Each prompt() call runs the next scripted turn against a fake child session.
type Turn = (
  emit: (event: any) => void,
  reply: (text: string) => void,
  aborted: Promise<void>,
  push: (message: any) => void,
  messages: any[],
) => Promise<void>;

const harness = vi.hoisted(() => ({
  turns: [] as Turn[],
  prompts: [] as string[],
  loaderOptions: [] as any[],
  initialMessages: [] as any[],
  reloadError: undefined as Error | undefined,
}));

vi.mock('@earendil-works/pi-coding-agent', () => ({
  createAgentSession: vi.fn(async () => {
    const listeners: Array<(event: any) => void> = [];
    const messages: any[] = [...harness.initialMessages];
    let abort!: () => void;
    const aborted = new Promise<void>((resolve) => (abort = resolve));
    const emit = (event: any) => {
      for (const listener of listeners) listener(event);
    };
    const reply = (text: string) => {
      const message = {
        role: 'assistant',
        content: [{ type: 'text', text }],
        usage: { input: 1, output: 1, totalTokens: 2, cost: { total: 0 } },
        stopReason: 'stop',
      };
      messages.push(message);
      emit({ type: 'message_end', message });
    };
    return {
      session: {
        agent: { state: {} },
        messages,
        subscribe(listener: (event: any) => void) {
          listeners.push(listener);
          return () => {};
        },
        async prompt(text: string) {
          harness.prompts.push(text);
          const turn = harness.turns.shift();
          const push = (message: any) => {
            messages.push(message);
            emit({ type: 'message_end', message });
          };
          if (turn) await turn(emit, reply, aborted, push, messages);
        },
        abort: vi.fn(async () => abort()),
        dispose: vi.fn(),
      },
    };
  }),
  DefaultResourceLoader: class {
    constructor(options: any) {
      harness.loaderOptions.push(options);
    }
    async reload() {
      if (harness.reloadError) throw harness.reloadError;
    }
  },
  defineTool: vi.fn((tool) => tool),
  getAgentDir: vi.fn(() => '/tmp/pi-agent-test'),
  ModelRuntime: class {
    static async create() {
      return {};
    }
  },
  resolveCliModel: vi.fn(() => ({ model: {} })),
  SessionManager: { inMemory: vi.fn(() => ({})) },
  SettingsManager: { inMemory: vi.fn(() => ({})) },
}));

import { ModelRuntime, resolveCliModel } from '@earendil-works/pi-coding-agent';
import { childExtensions, createSubagentRuntime } from './subagents.ts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('subagent runtime robustness', () => {
  const saved = { depth: process.env.PI_SUBAGENT_DEPTH, child: process.env.PI_SUBAGENT_CHILD };

  beforeEach(() => {
    delete process.env.PI_SUBAGENT_DEPTH;
    delete process.env.PI_SUBAGENT_CHILD;
    harness.turns = [];
    harness.prompts = [];
    harness.loaderOptions = [];
    harness.initialMessages = [];
  });

  afterEach(() => {
    if (saved.depth !== undefined) process.env.PI_SUBAGENT_DEPTH = saved.depth;
    if (saved.child !== undefined) process.env.PI_SUBAGENT_CHILD = saved.child;
  });

  it("aborts a silent child with kind 'stalled'", async () => {
    harness.turns.push(async (_emit, _reply, aborted) => aborted);
    const result = await createSubagentRuntime({ namespace: 'stall-test' }).spawn({
      prompt: 'hang',
      timeoutMs: 0,
      stallMs: 30,
    });
    expect(result).toMatchObject({ ok: false, kind: 'stalled' });
    expect(result.ok ? undefined : result.executedTools).toBeUndefined();
  });

  it('reports distinct executedTools on failure so callers can avoid retrying side effects', async () => {
    harness.turns.push(async (emit) => {
      emit({ type: 'tool_execution_start', toolName: 'read' });
      emit({ type: 'tool_execution_end', toolName: 'read' });
      emit({ type: 'tool_execution_start', toolName: 'write' });
      emit({ type: 'tool_execution_end', toolName: 'write' });
      emit({ type: 'tool_execution_start', toolName: 'write' });
      emit({ type: 'tool_execution_end', toolName: 'write' });
    });
    const result = await createSubagentRuntime({ namespace: 'tool-fail-test' }).spawn({
      prompt: 'edit file',
      timeoutMs: 0,
    });
    expect(result).toMatchObject({ ok: false, kind: 'empty', executedTools: ['read', 'write'] });
  });

  it("doesn't count time inside the child's tool calls toward the stall window", async () => {
    harness.turns.push(async (emit, reply) => {
      emit({ type: 'tool_execution_start', toolName: 'bash' });
      await sleep(80);
      emit({ type: 'tool_execution_end', toolName: 'bash' });
      reply('done');
    });
    const result = await createSubagentRuntime({ namespace: 'stall-tool-test' }).spawn({
      prompt: 'run tests',
      timeoutMs: 0,
      stallMs: 30,
    });
    expect(result).toMatchObject({ ok: true, text: 'done' });
  });

  it('tells the child the schema and corrects an invalid answer in-session', async () => {
    harness.turns.push(async (_emit, reply) => reply('the answer is three'));
    harness.turns.push(async (_emit, reply) => reply('{"count": 3}'));
    const schema = Type.Object({ count: Type.Number() });
    const result = await createSubagentRuntime({ namespace: 'schema-test' }).spawn({
      prompt: 'count things',
      timeoutMs: 0,
      outputSchema: schema,
    });
    expect(result).toMatchObject({ ok: true, data: { count: 3 } });
    expect(harness.prompts).toHaveLength(2);
    expect(harness.prompts[1]).toContain('Final message did not contain parseable JSON');
    expect(harness.loaderOptions[0].appendSystemPrompt.join('\n')).toContain('"count"');
  });

  it('gives up after five schema attempts', async () => {
    for (let i = 0; i < 6; i++) harness.turns.push(async (_emit, reply) => reply('{"count": "many"}'));
    const result = await createSubagentRuntime({ namespace: 'schema-limit-test' }).spawn({
      prompt: 'count things',
      timeoutMs: 0,
      outputSchema: Type.Object({ count: Type.Number() }),
    });
    expect(result).toMatchObject({ ok: false, kind: 'schema_invalid' });
    expect(harness.prompts).toHaveLength(5);
  });

  it('keeps a forked child reply and schema validation working after auto-compaction shrinks session.messages', async () => {
    // Seed 6 parent messages, then simulate auto-compaction collapsing session.messages to 2 entries mid-run.
    harness.initialMessages = Array.from({ length: 6 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: [{ type: 'text', text: `parent ${i}` }],
      usage: { input: 1000, output: 1000, totalTokens: 2000, cost: { total: 0.1 } },
      stopReason: 'stop',
    }));
    harness.turns.push(async (_emit, reply, _aborted, _push, messages) => {
      messages.splice(0, messages.length, { role: 'compactionSummary', summary: 'compacted' });
      reply('not json yet');
    });
    harness.turns.push(async (_emit, reply) => reply('{"ok": true}'));

    const runtime = createSubagentRuntime({
      namespace: 'fork-compaction-test',
      parent: () => ({
        modelRegistry: { runtime: { streamSimple: () => {}, getModel: () => {} } } as never,
        model: undefined,
        sessionManager: { getBranch: () => [], getLeafId: () => null },
      }),
    });
    const result = await runtime.spawn({
      prompt: 'return ok',
      fork: true,
      timeoutMs: 0,
      outputSchema: Type.Object({ ok: Type.Boolean() }),
    });
    expect(result).toMatchObject({ ok: true, data: { ok: true }, usage: { totalTokens: 4 } });
    expect(harness.prompts).toHaveLength(2);
  });

  it("doesn't prompt a child that was aborted before it started", async () => {
    harness.turns.push(async (_emit, reply) => reply('should not run'));
    const controller = new AbortController();
    controller.abort();
    const result = await createSubagentRuntime({ namespace: 'pre-abort-test' }).spawn({
      prompt: 'too late',
      timeoutMs: 0,
      signal: controller.signal,
    });
    expect(result).toMatchObject({ ok: false, kind: 'aborted' });
    expect(harness.prompts).toEqual([]);
  });

  it("doesn't re-prompt for the schema after a provider error", async () => {
    harness.turns.push(async (_emit, reply, _aborted, push) => {
      reply('Let me look at the files first.');
      push({ role: 'assistant', content: [], stopReason: 'error', usage: { input: 0, output: 0, totalTokens: 0 } });
    });
    const result = await createSubagentRuntime({ namespace: 'schema-error-test' }).spawn({
      prompt: 'count',
      timeoutMs: 0,
      outputSchema: Type.Object({ count: Type.Number() }),
    });
    expect(result).toMatchObject({ ok: false });
    expect(harness.prompts).toHaveLength(1);
  });

  it('loads registered child extensions into every child', async () => {
    const factory = () => {};
    childExtensions().set('test-child-ext', factory);
    try {
      harness.turns.push(async (_emit, reply) => reply('ok'));
      await createSubagentRuntime({ namespace: 'child-ext-test' }).spawn({ prompt: 'hi', timeoutMs: 0 });
      expect(harness.loaderOptions[0].extensionFactories).toContainEqual({
        name: 'test-child-ext',
        factory,
        hidden: true,
      });
    } finally {
      childExtensions().delete('test-child-ext');
    }
  });

  it("doesn't cache a failed model runtime: the next spawn retries it", async () => {
    vi.spyOn(ModelRuntime, 'create').mockRejectedValueOnce(new Error('transient'));
    const runtime = createSubagentRuntime({ namespace: 'runtime-retry' });
    expect(await runtime.spawn({ prompt: 'one', timeoutMs: 0 })).toMatchObject({
      ok: false,
      kind: 'crashed',
      error: 'transient',
    });
    harness.turns.push(async (_emit, reply) => reply('ok'));
    expect(await runtime.spawn({ prompt: 'two', timeoutMs: 0 })).toMatchObject({ ok: true, text: 'ok' });
  });

  it('persists early validation failures so the artifact never stays queued', async () => {
    const artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-subagents-early-'));
    try {
      const runtime = createSubagentRuntime({ namespace: 'early', artifactsDir });
      const read = (runId: string) =>
        JSON.parse(fs.readFileSync(path.join(artifactsDir, 'early', `${runId}.json`), 'utf8'));

      const bad = await runtime.spawn({ prompt: 'x', thinkingLevel: 'galaxy-brain' as never });
      expect(bad).toMatchObject({ ok: false, kind: 'crashed' });
      expect(read(bad.runId).status).toBe('failed');

      const noRepo = await runtime.spawn({ prompt: 'x', cwd: artifactsDir, worktree: true, timeoutMs: 0 });
      expect(noRepo).toMatchObject({ ok: false, kind: 'crashed' });
      expect(read(noRepo.runId).status).toBe('failed');

      process.env.PI_SUBAGENT_DEPTH = '1';
      const nested = await runtime.spawn({ prompt: 'x' });
      delete process.env.PI_SUBAGENT_DEPTH;
      expect(nested).toMatchObject({ ok: false, kind: 'crashed' });
      expect(read(nested.runId).status).toBe('failed');
    } finally {
      delete process.env.PI_SUBAGENT_DEPTH;
      fs.rmSync(artifactsDir, { recursive: true, force: true });
    }
  });

  describe('worktree runs', () => {
    const savedDir = process.env.PI_SUBAGENTS_DIR;
    let root: string;
    let repo: string;

    beforeEach(() => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-subagents-robustness-'));
      repo = path.join(root, 'repo');
      fs.mkdirSync(repo);
      const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
      git('init', '-q');
      git('-c', 'user.email=test@test', '-c', 'user.name=test', 'commit', '-q', '--allow-empty', '-m', 'init');
      process.env.PI_SUBAGENTS_DIR = root;
      harness.reloadError = undefined;
    });

    afterEach(() => {
      if (savedDir === undefined) delete process.env.PI_SUBAGENTS_DIR;
      else process.env.PI_SUBAGENTS_DIR = savedDir;
      fs.rmSync(root, { recursive: true, force: true });
    });

    const worktreeDir = () => path.join(root, 'worktrees');
    const leftoverWorktrees = () => (fs.existsSync(worktreeDir()) ? fs.readdirSync(worktreeDir()) : []);
    // A child that edits its worktree, then hangs until aborted.
    const editThenHang = () =>
      harness.turns.push(async (_emit, _reply, aborted) => {
        fs.writeFileSync(path.join(harness.loaderOptions[0].cwd, 'work.txt'), 'progress');
        await aborted;
      });

    it.each([false, true])('exports child commits with later uncommitted edits: %s', async (mixed) => {
      const runtime = createSubagentRuntime({ namespace: 'handoff', artifactsDir: path.join(root, 'runs') });
      harness.turns.push(async (_emit, reply) => {
        const cwd = harness.loaderOptions[0].cwd;
        fs.writeFileSync(path.join(cwd, 'committed'), 'child commit');
        execFileSync('git', ['add', 'committed'], { cwd });
        execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@test', 'commit', '-qm', 'child'], { cwd });
        if (mixed) fs.writeFileSync(path.join(cwd, 'later'), 'uncommitted');
        reply('done');
      });
      expect(await runtime.spawn({ prompt: 'build', cwd: repo, worktree: true })).toMatchObject({ ok: true });
      const wt = runtime.listRuns()[0]!.worktree!;
      expect(wt.changedFiles).toBe(mixed ? 2 : 1);
      execFileSync('git', ['apply', wt.patchPath!], { cwd: repo });
      expect(fs.readFileSync(path.join(repo, 'committed'), 'utf8')).toBe('child commit');
      if (mixed) expect(fs.readFileSync(path.join(repo, 'later'), 'utf8')).toBe('uncommitted');
    });

    it('exports a cancelled run when committed filenames exceed the stdout limit', { timeout: 30000 }, async () => {
      const artifactsDir = path.join(root, 'runs');
      const runtime = createSubagentRuntime({ namespace: 'many', artifactsDir });
      const controller = new AbortController();
      const prefix = 'x'.repeat(215);
      const count = 5000;
      harness.turns.push(async (_emit, _reply, aborted) => {
        const cwd = harness.loaderOptions[0].cwd;
        for (let i = 0; i < count; i++) fs.writeFileSync(path.join(cwd, prefix + i), 'committed');
        execFileSync('git', ['add', '-A'], { cwd });
        execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@test', 'commit', '-qm', 'many'], { cwd });
        fs.writeFileSync(path.join(cwd, 'later'), 'uncommitted');
        controller.abort();
        await aborted;
      });
      const result = await runtime.spawn({ prompt: 'build', cwd: repo, worktree: true, signal: controller.signal });
      expect(result).toMatchObject({ ok: false, kind: 'aborted' });
      const patch = path.join(artifactsDir, 'many', result.runId + '.patch');
      expect(fs.existsSync(patch)).toBe(true);
      const diff = fs.readFileSync(patch, 'utf8');
      expect(diff.match(/^diff --git /gm)).toHaveLength(count + 1);
      expect(diff).toContain('+uncommitted');
      expect(leftoverWorktrees()).toEqual([]);
    });

    it('keeps a cancelled checkout if staging fails instead of treating it as empty', async () => {
      const controller = new AbortController();
      harness.turns.push(async (_emit, _reply, aborted) => {
        const cwd = harness.loaderOptions[0].cwd;
        const gitDir = execFileSync('git', ['rev-parse', '--absolute-git-dir'], { cwd, encoding: 'utf8' }).trim();
        fs.writeFileSync(path.join(cwd, 'only-copy'), 'progress');
        fs.writeFileSync(path.join(gitDir, 'index.lock'), '');
        controller.abort();
        await aborted;
      });
      const runtime = createSubagentRuntime({ namespace: 'locked', artifactsDir: path.join(root, 'runs') });
      const result = await runtime.spawn({ prompt: 'build', cwd: repo, worktree: true, signal: controller.signal });
      expect(result).toMatchObject({ ok: false, kind: 'aborted' });
      expect(fs.readFileSync(path.join(worktreeDir(), result.runId, 'only-copy'), 'utf8')).toBe('progress');
      expect(runtime.listRuns()[0]?.worktree?.changedFiles).toBeUndefined();
    });

    it('keeps the patch and worktree of a run that hits its timeout', async () => {
      editThenHang();
      const runtime = createSubagentRuntime({ namespace: 'wt-timeout', artifactsDir: path.join(root, 'runs') });
      const result = await runtime.spawn({ prompt: 'build', cwd: repo, worktree: true, timeoutMs: 50 });
      expect(result).toMatchObject({ ok: false, kind: 'aborted' });
      expect(result.ok ? '' : result.error).toMatch(/^Timed out after/);
      const run = runtime.listRuns()[0]!;
      expect(run.worktree?.changedFiles).toBe(1);
      expect(fs.readFileSync(run.worktree!.patchPath!, 'utf8')).toContain('work.txt');
      expect(fs.existsSync(run.worktree!.path)).toBe(true); // left for the normal sweep
    });

    it('captures the patch but removes the worktree when the caller cancels', async () => {
      const controller = new AbortController();
      harness.turns.push(async (_emit, _reply, aborted) => {
        fs.writeFileSync(path.join(harness.loaderOptions[0].cwd, 'work.txt'), 'progress');
        controller.abort();
        await aborted;
      });
      const runtime = createSubagentRuntime({ namespace: 'wt-cancel', artifactsDir: path.join(root, 'runs') });
      const result = await runtime.spawn({
        prompt: 'build',
        cwd: repo,
        worktree: true,
        timeoutMs: 0,
        signal: controller.signal,
      });
      expect(result).toMatchObject({ ok: false, kind: 'aborted', error: 'Aborted by caller' });
      expect(runtime.listRuns()[0]!.worktree).toBeUndefined();
      expect(leftoverWorktrees()).toEqual([]);
      expect(fs.readFileSync(path.join(root, 'runs', 'wt-cancel', `${result.runId}.patch`), 'utf8')).toContain(
        'work.txt',
      );
    });

    it('removes the worktree and marks the run failed for an unknown model', async () => {
      vi.mocked(resolveCliModel).mockReturnValueOnce({ error: 'Unknown model: nope' } as never);
      const runtime = createSubagentRuntime({ namespace: 'wt-model', artifactsDir: path.join(root, 'runs') });
      const result = await runtime.spawn({ prompt: 'build', cwd: repo, worktree: true, model: 'nope', timeoutMs: 0 });
      expect(result).toMatchObject({ ok: false, kind: 'crashed', error: 'Unknown model: nope' });
      expect(leftoverWorktrees()).toEqual([]);
      const run = runtime.listRuns()[0]!;
      expect(run).toMatchObject({ status: 'failed', worktree: undefined });
      const artifact = JSON.parse(fs.readFileSync(path.join(root, 'runs', 'wt-model', `${run.runId}.json`), 'utf8'));
      expect(artifact.status).toBe('failed');
    });

    it('removes the worktree and marks the run failed when session setup throws', async () => {
      harness.reloadError = new Error('loader exploded');
      const runtime = createSubagentRuntime({ namespace: 'wt-throw', artifactsDir: path.join(root, 'runs') });
      // spawn() never rejects: a setup throw resolves as a typed crash.
      const result = await runtime.spawn({ prompt: 'build', cwd: repo, worktree: true, timeoutMs: 0 });
      expect(result).toMatchObject({ ok: false, kind: 'crashed', error: 'loader exploded' });
      expect(leftoverWorktrees()).toEqual([]);
      const run = runtime.listRuns()[0]!;
      expect(run).toMatchObject({ status: 'failed', error: 'loader exploded', worktree: undefined });
      const artifact = JSON.parse(fs.readFileSync(path.join(root, 'runs', 'wt-throw', `${run.runId}.json`), 'utf8'));
      expect(artifact.status).toBe('failed');
    });
  });
});
