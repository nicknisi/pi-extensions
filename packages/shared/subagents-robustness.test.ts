import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as worktrees from './worktree.js';
import { claimRun, stageTranscript, transcriptCheckpoint } from './child-resume.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Type } from 'typebox';

vi.mock('node:fs', async (importOriginal) => ({ ...(await importOriginal<typeof fs>()) }));

describe('child recovery files', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'child-recovery-'));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it.each([true, false])('reclaims a Windows lease (dead marker=%s)', (marker) => {
    const file = path.join(dir, 'run');
    const lock = file + '.lease';
    fs.mkdirSync(lock);
    if (marker) fs.writeFileSync(path.join(lock, '99-' + 'a'.repeat(36)), '');
    const rename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (fs.existsSync(to)) throw new Error('destination exists');
      rename(from, to);
    });
    const release = claimRun(file, () => false);
    expect(() => claimRun(file, () => true)).toThrow(/owns/);
    release();
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('never overwrites a native append at transcript publication', () => {
    const file = path.join(dir, 'original');
    const header = { type: 'session', id: 'child' };
    const line = (entry: unknown) => JSON.stringify(entry) + '\n';
    const prior = line(header) + line({ id: 'first' });
    fs.writeFileSync(file, prior);
    const staged = stageTranscript(file, vi.fn());
    fs.appendFileSync(staged.file, line({ id: 'continue' }));
    let active = staged.file,
      injected = false;
    const manager = {
      getSessionFile: () => active,
      setSessionFile: (name: string) => {
        active = name;
      },
      getHeader: () => header,
      getEntries: () =>
        fs
          .readFileSync(active, 'utf8')
          .trim()
          .split('\n')
          .slice(1)
          .map((s) => JSON.parse(s)),
    };
    const rename = fs.renameSync,
      append = fs.appendFileSync;
    function concurrent() {
      if (!injected) append(file, line({ id: 'native' }));
      injected = true;
    }
    vi.spyOn(fs, 'renameSync').mockImplementation((src, dest) => {
      if (dest === file) concurrent();
      rename(src, dest);
    });
    vi.spyOn(fs, 'appendFileSync').mockImplementation((dest, data, options) => {
      if (dest === file || typeof dest === 'number') concurrent();
      append(dest, data, options);
    });
    try {
      expect(() => staged.accept(manager as never, createHash('sha256').update(prior).digest('hex'))).toThrow(
        /transcript/i,
      );
    } finally {
      staged.discard();
    }
    expect(injected).toBe(true);
    expect(fs.readFileSync(file, 'utf8')).toContain(line({ id: 'native' }));
  });

  it('removes the pending copy when its initial stat fails', () => {
    const file = path.join(dir, 'original');
    fs.writeFileSync(file, 'history');
    vi.spyOn(fs, 'lstatSync')
      .mockReturnValueOnce(fs.lstatSync(file, { bigint: true }))
      .mockImplementationOnce(() => {
        throw new Error('stat failed');
      });
    expect(() => stageTranscript(file, vi.fn())).toThrow('stat failed');
    expect(fs.readdirSync(dir)).toEqual(['original']);
  });

  it.each(['assistant', 'toolResult'])('rejects substituted %s contents in a checkpoint', (role) => {
    const messages = [
      { role: 'assistant', content: ['real'] },
      { role: 'toolResult', toolCallId: 'one', content: ['real'] },
    ];
    const manager = {
      getHeader: () => ({}),
      getEntries: () =>
        messages.map((message) => ({
          type: 'message',
          message: message.role === role ? { ...message, content: ['replacement'] } : message,
        })),
    };
    expect(transcriptCheckpoint(manager as never, 0, messages)).toBeUndefined();
  });

  it('rejects a checkpoint missing an observed tool result even when the assistant was saved', () => {
    const assistant = { role: 'assistant' };
    const result = { role: 'toolResult', toolCallId: 'call-1' };
    const entries = [{ type: 'message', message: assistant }];
    const manager = { getHeader: () => ({}), getEntries: () => entries };
    const checkpoint = () => transcriptCheckpoint(manager as never, 0, [assistant, result]);
    expect(checkpoint()).toBeUndefined();
    const other = { ...result, toolCallId: 'call-2' };
    entries.push({ type: 'message', message: other });
    expect(checkpoint()).toBeUndefined();
    other.toolCallId = result.toolCallId;
    expect(checkpoint()).toBeDefined();
  });
});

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
        agent: {
          state: {
            get errorMessage() {
              return messages.at(-1)?.errorMessage;
            },
          },
        },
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

import { DefaultResourceLoader, ModelRuntime, resolveCliModel } from '@earendil-works/pi-coding-agent';
import { childExtensions, createSubagentRuntime, readRunArtifacts } from './subagents.js';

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

  it('requires a nonempty final response instead of earlier progress', async () => {
    harness.turns.push(async (_emit, reply) => {
      reply('I am editing');
      reply('');
    });
    expect(await createSubagentRuntime({ namespace: 'empty-final' }).spawn({ prompt: 'edit' })).toMatchObject({
      ok: false,
      kind: 'empty',
    });
  });

  it('does not offer earlier progress as a successful result after a provider failure', async () => {
    harness.turns.push(async (_emit, reply, _abort, push) => {
      reply('Editing now');
      push({
        role: 'assistant',
        content: [],
        stopReason: 'error',
        errorMessage: 'provider offline',
        usage: { input: 0, output: 0 },
      });
    });
    const runtime = createSubagentRuntime({ namespace: 'later-error' });
    expect(await runtime.spawn({ prompt: 'build', tools: [] })).toMatchObject({
      ok: false,
      error: expect.stringContaining('provider offline'),
    });
    expect(runtime.listRuns()[0]?.status).toBe('failed');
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

    it('captures the patch and retains a dirty checkout on cancellation for safe recovery', async () => {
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
      const checkout = runtime.listRuns()[0]!.worktree!;
      expect(fs.readFileSync(path.join(checkout.path, 'work.txt'), 'utf8')).toBe('progress');
      expect(readRunArtifacts(path.join(root, 'runs'))[0]?.recoveryPatches).toContain(
        path.join(root, 'runs', 'wt-cancel', result.runId + '.patch'),
      );
      expect(leftoverWorktrees()).toEqual([result.runId]);
      expect(fs.readFileSync(path.join(root, 'runs', 'wt-cancel', `${result.runId}.patch`), 'utf8')).toContain(
        'work.txt',
      );
    });

    it('does not discard a new edit made between patch capture and cancellation cleanup', async () => {
      const controller = new AbortController();
      harness.turns.push(async (_emit, _reply, aborted) => {
        controller.abort();
        await aborted;
      });
      const original = worktrees.captureVerifiedHandoff;
      const late = vi.spyOn(worktrees, 'captureVerifiedHandoff').mockImplementation(async (wt, file, check) => {
        const result = await original(wt, file, check);
        expect(result).toMatchObject({ patchPath: null, changedFiles: 0 });
        fs.writeFileSync(path.join(wt.path, 'late'), 'only copy');
        return result;
      });
      try {
        const runtime = createSubagentRuntime({ namespace: 'cancel-late', artifactsDir: path.join(root, 'runs') });
        const result = await runtime.spawn({ prompt: 'work', cwd: repo, worktree: true, signal: controller.signal });
        expect(result).toMatchObject({ ok: false, kind: 'aborted', storage: { patch: 'empty' } });
        const wt = runtime.listRuns()[0]!.worktree!;
        expect(fs.readFileSync(path.join(wt.path, 'late'), 'utf8')).toBe('only copy');
        expect(wt.patchPath).toBeUndefined();
      } finally {
        late.mockRestore();
      }
    });

    it('removes a clean cancelled checkout even without artifact storage', async () => {
      const runtime = createSubagentRuntime({ namespace: 'no-artifacts' });
      const clean = new AbortController();
      harness.turns.push(async (_emit, _reply, aborted) => {
        expect(fs.existsSync(path.join(harness.loaderOptions[0].cwd, '.git'))).toBe(true);
        clean.abort();
        await aborted;
      });
      expect(await runtime.spawn({ cwd: repo, worktree: true, prompt: 'cancel', signal: clean.signal })).toMatchObject({
        kind: 'aborted',
      });
      expect(harness.prompts).toEqual(['cancel']);
      expect(leftoverWorktrees()).toEqual([]);
      harness.loaderOptions = [];
      editThenHang();
      const stop = new AbortController();
      const dirty = runtime.spawn({ cwd: repo, worktree: true, prompt: 'edit', signal: stop.signal });
      await vi.waitFor(() =>
        expect(fs.existsSync(path.join(runtime.listRuns()[0]?.worktree?.path ?? '', 'work.txt'))).toBe(true),
      );
      stop.abort();
      await dirty;
      expect(leftoverWorktrees()).toHaveLength(1);
    });

    it.each([true, false])('keeps hidden tracked edits without a usable export (storage=%s)', async (enabled) => {
      const original = path.join(repo, 'hidden');
      fs.writeFileSync(original, 'base');
      execFileSync('git', ['add', 'hidden'], { cwd: repo });
      execFileSync(
        'git',
        ['-c', 'commit.gpgsign=false', '-c', 'user.name=t', '-c', 'user.email=t@example.org', 'commit', '-qm', 'base'],
        { cwd: repo },
      );
      const artifactsDir = path.join(root, 'disabled');
      if (enabled) fs.writeFileSync(artifactsDir, 'not a directory');
      const stop = new AbortController();
      harness.turns.push(async (_emit, _reply, aborted) => {
        const cwd = harness.loaderOptions[0].cwd;
        execFileSync('git', ['update-index', '--assume-unchanged', 'hidden'], { cwd });
        fs.writeFileSync(path.join(cwd, 'hidden'), 'only copy');
        stop.abort();
        await aborted;
      });
      const runtime = createSubagentRuntime({ namespace: 'hidden', ...(enabled ? { artifactsDir } : {}) });
      expect(await runtime.spawn({ cwd: repo, worktree: true, prompt: 'cancel', signal: stop.signal })).toMatchObject({
        kind: 'aborted',
        storage: { patch: 'unavailable' },
      });
      const run = runtime.listRuns()[0]!;
      expect(run.worktree).toBeDefined();
      expect(fs.readFileSync(path.join(run.worktree!.path, 'hidden'), 'utf8')).toBe('only copy');
    });

    it('retains ignored work even when a separate patch was saved on cancellation', async () => {
      const controller = new AbortController();
      harness.turns.push(async (_emit, _reply, aborted) => {
        const dir = harness.loaderOptions[0].cwd;
        fs.writeFileSync(path.join(dir, '.gitignore'), 'private\n');
        fs.writeFileSync(path.join(dir, 'private'), 'only copy');
        controller.abort();
        await aborted;
      });
      const runtime = createSubagentRuntime({ namespace: 'ignored', artifactsDir: path.join(root, 'runs') });
      expect(
        await runtime.spawn({ cwd: repo, prompt: 'cancel', worktree: true, signal: controller.signal }),
      ).toMatchObject({ storage: { patch: 'saved' } });
      expect(fs.readFileSync(path.join(runtime.listRuns()[0]!.worktree!.path, 'private'), 'utf8')).toBe('only copy');
    });

    it('keeps a cancelled checkout when the index has the only copy of an edit', async () => {
      const controller = new AbortController();
      harness.turns.push(async (_emit, _reply, aborted) => {
        const cwd = harness.loaderOptions[0].cwd;
        fs.writeFileSync(path.join(cwd, 'in-index'), 'only copy');
        execFileSync('git', ['add', 'in-index'], { cwd });
        fs.unlinkSync(path.join(cwd, 'in-index'));
        controller.abort();
        await aborted;
      });
      const runtime = createSubagentRuntime({ namespace: 'wt-index', artifactsDir: path.join(root, 'runs') });
      const result = await runtime.spawn({ prompt: 'build', cwd: repo, worktree: true, signal: controller.signal });
      expect(result).toMatchObject({ ok: false, kind: 'aborted', storage: { patch: 'unavailable' } });
      const cwd = runtime.listRuns()[0]!.worktree!.path;
      expect(execFileSync('git', ['show', ':in-index'], { cwd, encoding: 'utf8' })).toBe('only copy');
    });

    it('skips capture and cleanup when a running child loses authorization', async () => {
      let trusted = true;
      const controller = new AbortController();
      harness.turns.push(async (_emit, _reply, aborted) => {
        const cwd = harness.loaderOptions[0].cwd;
        execFileSync('git', ['config', 'filter.trace.clean', 'touch ran; cat'], { cwd });
        fs.writeFileSync(path.join(cwd, '.gitattributes'), 'work filter=trace');
        fs.writeFileSync(path.join(cwd, 'work'), 'only copy');
        trusted = false;
        controller.abort();
        await aborted;
      });
      const artifactsDir = path.join(root, 'runs');
      const runtime = createSubagentRuntime({ namespace: 'revoked', artifactsDir, authorizeLaunch: () => trusted });
      expect(
        await runtime.spawn({ prompt: 'edit', cwd: repo, worktree: true, signal: controller.signal }),
      ).toMatchObject({ kind: 'aborted', storage: { patch: 'unavailable' } });
      const wt = readRunArtifacts(artifactsDir)[0]!.worktree!;
      expect(fs.readFileSync(path.join(wt.path, 'work'), 'utf8')).toBe('only copy');
      expect(fs.existsSync(path.join(wt.path, 'ran'))).toBe(false);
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

    it.each(['crash', 'cancel', 'revoke'])('keeps setup edits on loader %s without prompting', async (mode) => {
      const controller = new AbortController();
      const artifactsDir = path.join(root, 'runs');
      let trusted = true;
      const runtime = createSubagentRuntime({ namespace: 'loader', artifactsDir, authorizeLaunch: () => trusted });
      const reload = vi.spyOn(DefaultResourceLoader.prototype, 'reload').mockImplementationOnce(async () => {
        const cwd = harness.loaderOptions[0].cwd;
        fs.writeFileSync(path.join(cwd, 'partial'), 'setup edit');
        if (mode === 'cancel') controller.abort();
        else if (mode === 'revoke') trusted = false;
        else throw new Error('broken setup');
      });
      try {
        const result = await runtime.spawn({ cwd: repo, prompt: 'test', worktree: true, signal: controller.signal });
        expect(result).toMatchObject({
          ok: false,
          kind: mode === 'cancel' ? 'aborted' : 'crashed',
          storage: { patch: mode === 'revoke' ? 'unavailable' : 'saved' },
        });
        expect(harness.prompts).toEqual([]);
        const saved = readRunArtifacts(artifactsDir)[0]!;
        expect(saved.status).toBe(mode === 'cancel' ? 'aborted' : 'failed');
        expect(fs.readFileSync(path.join(saved.worktree!.path, 'partial'), 'utf8')).toBe('setup edit');
        if (mode !== 'revoke') expect(fs.readFileSync(saved.worktree!.patchPath!, 'utf8')).toContain('+setup edit');
      } finally {
        reload.mockRestore();
      }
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
