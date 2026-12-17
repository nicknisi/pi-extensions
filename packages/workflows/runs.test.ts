import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { HOST_EXIT } from '@nicknisi/pi-shared';
import { afterEach, describe, expect, it } from 'vitest';
import { createReplay, type EngineSpawnFn, type EngineSpawnResult } from './engine.js';
import {
  findInterruptedRuns,
  formatRunResult,
  readJournal,
  readStoredRun,
  startRun,
  sweepWorkflowRuns,
  type WorkflowRuns,
} from './runs.js';

const roots: string[] = [];
function tmpRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-wf-runs-'));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const ok = (text: string): EngineSpawnResult => ({ ok: true, text, usage });

/** Records prompts; `fail` prompts fail, `hang` prompts wait for their abort signal. */
function recordingSpawn(prompts: string[], fail: Set<string> = new Set()): EngineSpawnFn {
  return async (opts) => {
    prompts.push(opts.prompt);
    if (opts.prompt.startsWith('hang')) {
      await new Promise<void>((resolve) => opts.signal?.addEventListener('abort', () => resolve(), { once: true }));
      return { ok: false, kind: 'aborted', error: 'Aborted by caller', text: '', usage };
    }
    if (fail.has(opts.prompt)) return { ok: false, kind: 'crashed', error: 'boom', text: '', usage };
    return ok(`did ${opts.prompt}`);
  };
}

const SCRIPT = `export const meta = { name: 'demo', description: 'demo run' };
phase('Find');
const found = await agent('list files');
phase('Audit');
const audits = await parallel(['a', 'b', 'c'].map((f) => () => agent('audit ' + f)));
return { found, audits };`;

describe('createReplay', () => {
  it('replays a matching prefix and re-runs from the first mismatch onward', () => {
    const prior = [0, 1, 2].map((seq) => ({ seq, key: `k${seq}`, result: ok(`r${seq}`) }));
    const replay = createReplay(prior);
    expect(replay.take(0, 'k0')).toMatchObject({ text: 'r0' });
    expect(replay.take(1, 'changed')).toBeUndefined();
    expect(replay.take(2, 'k2')).toBeUndefined(); // after a divergence everything re-runs
  });

  it('re-runs a failed agent and everything after it', () => {
    const failed: EngineSpawnResult = { ok: false, kind: 'crashed', error: 'x', text: '', usage };
    const replay = createReplay([
      { seq: 0, key: 'k0', result: failed },
      { seq: 1, key: 'k1', result: ok('r1') },
    ]);
    expect(replay.take(0, 'k0')).toBeUndefined();
    expect(replay.take(1, 'k1')).toBeUndefined();
  });
});

describe('startRun', () => {
  it('runs in the background, tracks phases and agents, and persists run + journal', async () => {
    const root = tmpRoot();
    const runs: WorkflowRuns = new Map();
    const prompts: string[] = [];
    const run = startRun(runs, {
      root,
      script: SCRIPT,
      args: { x: 1 },
      label: 'demo',
      cwd: '/tmp',
      spawn: () => recordingSpawn(prompts),
    });
    expect(run.status).toBe('running');
    expect(runs.get(run.id)).toBe(run);
    await run.done;
    expect(run.status).toBe('completed');
    expect(run.phases).toEqual(['Find', 'Audit']);
    expect(run.agents.map((a) => [a.seq, a.phase, a.status])).toEqual([
      [0, 'Find', 'done'],
      [1, 'Audit', 'done'],
      [2, 'Audit', 'done'],
      [3, 'Audit', 'done'],
    ]);
    expect(formatRunResult(run)).toContain('did audit b');
    expect(readStoredRun(root, run.id)).toMatchObject({ label: 'demo', args: { x: 1 }, status: 'completed' });
    expect(readJournal(run.dir)).toHaveLength(4);
  });

  it.each([true, false])(
    'honors a runtime requiresJournal=%s after an await when an append fails',
    async (required) => {
      const run = startRun(new Map(), {
        root: tmpRoot(),
        label: 'dynamic',
        cwd: '/tmp',
        args: { required },
        script: `await Promise.resolve();
export const meta = { requiresJournal: args.required };
return await agent('evidence');`,
        spawn: () => async () => {
          const file = path.join(run.dir, 'journal.jsonl');
          fs.rmSync(file);
          fs.mkdirSync(file);
          return ok('done');
        },
      });
      await run.done;
      expect(run.status).toBe(required ? 'failed' : 'completed');
      if (required) expect(run.summary).toMatch(/journal/);
    },
  );

  it('uses runtime opt-out even when the static initializer requires a journal', async () => {
    const run = startRun(new Map(), {
      root: tmpRoot(),
      label: 'dynamic',
      cwd: '/tmp',
      args: {},
      script: `await Promise.resolve();
export const meta = { requiresJournal: typeof args === 'undefined' };
return await agent('x');`,
      spawn: () => async () => {
        const file = path.join(run.dir, 'journal.jsonl');
        fs.rmSync(file);
        fs.mkdirSync(file);
        return ok('done');
      },
    });
    await run.done;
    expect(run.status).toBe('completed');
    expect(run.summary).toBe('done');
  });

  it('does not suggest relaunch with a previous attempt’s arguments after all metadata writes fail', async () => {
    const root = tmpRoot();
    const opts = {
      root,
      label: 'draft',
      cwd: '/tmp',
      script: 'export const meta = { requiresJournal: true }; return await agent(args.draft);',
      spawn: () => recordingSpawn([]),
    };
    const old = startRun(new Map(), { ...opts, args: { draft: 'old' } });
    await old.done;
    fs.mkdirSync(path.join(old.dir, `run.json.${process.pid}.tmp`));
    const next = startRun(new Map(), {
      ...opts,
      relaunch: old.id,
      args: { draft: 'replacement' },
      script: `export const meta = { requiresJournal: true }; return await agent('new ' + args.draft);`,
    });
    await next.done;
    expect(next.status).toBe('failed');
    expect(readStoredRun(root, next.id)?.args).toEqual({ draft: 'old' });
    expect(formatRunResult(next)).not.toContain('Relaunch with');
    fs.rmdirSync(path.join(old.dir, `run.json.${process.pid}.tmp`));
    const saved = readStoredRun(root, old.id)!;
    const restarted = startRun(new Map(), { ...opts, script: saved.script, args: saved.args, relaunch: old.id });
    await restarted.done;
    expect(restarted.summary).toBe('did old');
    expect(restarted.agents[0]?.status).toBe('cached');
  });

  it('keeps completed legacy calls on an unchanged relaunch', async () => {
    const root = tmpRoot();
    const old = startRun(new Map(), {
      root,
      script: SCRIPT,
      args: {},
      cwd: '/tmp',
      label: 'demo',
      spawn: () => recordingSpawn([]),
    });
    await old.done;
    const file = path.join(old.dir, 'run.json');
    const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
    delete stored.attemptId;
    delete stored.script;
    fs.writeFileSync(file, JSON.stringify(stored));
    fs.writeFileSync(path.join(old.dir, 'script.js'), SCRIPT);
    fs.rmSync(path.join(old.dir, 'journal.sha256'));
    const calls: string[] = [];
    const again = startRun(new Map(), {
      root,
      relaunch: old.id,
      script: SCRIPT,
      args: {},
      cwd: '/tmp',
      label: 'demo',
      spawn: () => recordingSpawn(calls),
    });
    await again.done;
    expect(again.status).toBe('completed');
    expect(calls).toEqual([]);
  });

  it('reads legacy script.js until the first successful replacement publication', async () => {
    const root = tmpRoot();
    const id = 'wf-abcdef12';
    const dir = path.join(root, id);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'script.js'), 'return args;');
    fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify({ id, args: 'old', status: 'failed' }));
    expect(readStoredRun(root, id)).toMatchObject({ script: 'return args;', args: 'old' });
    const opts = {
      root,
      relaunch: id,
      script: 'return args + 1;',
      args: 2,
      label: 'edited',
      cwd: '/tmp',
      spawn: () => recordingSpawn([]),
    };
    const blocker = path.join(dir, `run.json.${process.pid}.tmp`);
    fs.mkdirSync(blocker);
    await startRun(new Map(), opts).done;
    expect(readStoredRun(root, id)).toMatchObject({ script: 'return args;', args: 'old' });
    fs.rmdirSync(blocker);
    await startRun(new Map(), opts).done;
    expect(readStoredRun(root, id)).toMatchObject({ script: opts.script, args: 2 });
  });

  it('rejects a valid replacement journal row with the same sequence and key', async () => {
    const run = startRun(new Map(), {
      root: tmpRoot(),
      label: 'draft',
      cwd: '/tmp',
      args: {},
      script: "export const meta = { requiresJournal: true }; await agent('one'); return await agent('two');",
      spawn:
        () =>
        async ({ prompt }) => {
          if (prompt === 'two') {
            const [row] = readJournal(run.dir);
            fs.writeFileSync(
              path.join(run.dir, 'journal.jsonl'),
              JSON.stringify({ ...row, result: ok('replacement') }) + '\n',
            );
          }
          return ok(prompt);
        },
    });
    await run.done;
    expect(readJournal(run.dir).map((r) => r.result.text)).toEqual(['replacement', 'two']);
    expect(run.status).toBe('failed');
    expect(run.summary).toMatch(/journal/);
    const root = path.dirname(run.dir);
    const { script } = readStoredRun(root, run.id)!;
    const prompts: string[] = [];
    const retry = startRun(new Map(), {
      root,
      script,
      args: {},
      cwd: '/tmp',
      label: 'draft',
      relaunch: run.id,
      spawn: () => recordingSpawn(prompts),
    });
    await retry.done;
    expect(prompts).toEqual(['one', 'two']);
    expect(retry.status).toBe('completed');
  });

  it.each(['journal', 'args'])('does not reuse a successful approval after changing saved %s', async (change) => {
    const root = tmpRoot();
    const opts = {
      root,
      script: `export const meta = { requiresJournal: true }; return await agent('review');`,
      args: 'original',
      cwd: '/tmp',
      label: 'review',
    };
    const first = startRun(new Map(), { ...opts, spawn: () => async () => ok('approved') });
    await first.done;
    if (change === 'journal') {
      const [row] = readJournal(first.dir);
      fs.writeFileSync(
        path.join(first.dir, 'journal.jsonl'),
        JSON.stringify({ ...row, result: ok('substitution') }) + '\n',
      );
    } else {
      const file = path.join(first.dir, 'run.json');
      fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), args: 'replacement' }));
    }
    const saved = readStoredRun(root, first.id)!;
    const retry = startRun(new Map(), {
      ...opts,
      args: saved.args,
      relaunch: first.id,
      spawn: () => async () => ok('fresh review'),
    });
    await retry.done;
    expect(retry.summary).toBe('fresh review');
  });

  it('keeps the original nested inputs when a script mutates args', async () => {
    const root = tmpRoot();
    const run = startRun(new Map(), {
      root,
      label: 'draft',
      cwd: '/tmp',
      args: { input: { draft: 'original' } },
      script: `export const meta = { requiresJournal:true };
await agent(args.input.draft);
args.input.draft = 'changed';
return {evidenceFile:null};`,
      spawn: () => recordingSpawn([]),
    });
    await run.done;
    expect(run.status).toBe('completed');
    const { evidenceFile } = JSON.parse(run.summary!);
    const snapshot = JSON.parse(fs.readFileSync(path.join(run.dir, evidenceFile), 'utf8'));
    expect(snapshot.args.input.draft).toBe('original');
    expect(readStoredRun(root, run.id)?.args).toEqual(snapshot.args);
  });

  it('still offers relaunch when the last metadata write failed but the saved record is readable', async () => {
    const root = tmpRoot();
    const run = startRun(new Map(), {
      root,
      label: 'evidence',
      ownerSession: 'owner',
      cwd: '/tmp',
      args: {},
      script: `export const meta = { requiresJournal: true };
return await agent('draft');`,
      spawn: () => async () => {
        fs.mkdirSync(path.join(run.dir, `run.json.${process.pid}.tmp`));
        return ok('done');
      },
    });
    await run.done;
    expect(run.status).toBe('failed');
    expect(run.summary).toMatch(/metadata/);
    expect(readStoredRun(root, run.id)).toBeDefined();
    expect(formatRunResult(run)).toContain(`relaunch=${run.id}`);
    const file = path.join(run.dir, 'run.json');
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), hostPid: 999999999 }));
    expect(findInterruptedRuns(root, 'owner')).toEqual([]);
    fs.rmdirSync(path.join(run.dir, `run.json.${process.pid}.tmp`));
    const saved = readStoredRun(root, run.id)!;
    const retry = startRun(new Map(), {
      root,
      label: saved.label,
      cwd: '/tmp',
      args: saved.args,
      script: saved.script,
      relaunch: run.id,
      spawn: () => recordingSpawn([]),
    });
    await retry.done;
    expect(retry.summary).toBe('done');
  });

  it('relaunch replays completed agents and re-runs only failed ones and those after them', async () => {
    const root = tmpRoot();
    const runs: WorkflowRuns = new Map();
    const first: string[] = [];
    const run = startRun(runs, {
      root,
      script: SCRIPT,
      args: undefined,
      label: 'demo',
      cwd: '/tmp',
      spawn: () => recordingSpawn(first, new Set(['audit b'])),
    });
    await run.done;
    expect(run.agents.find((a) => a.prompt === 'audit b')?.status).toBe('failed');

    const second: string[] = [];
    const again = startRun(runs, {
      root,
      script: SCRIPT,
      args: undefined,
      label: 'demo',
      cwd: '/tmp',
      relaunch: run.id,
      spawn: () => recordingSpawn(second),
    });
    await again.done;
    expect(again.id).toBe(run.id);
    expect(second).toEqual(['audit b', 'audit c']);
    expect(again.agents.map((a) => a.status)).toEqual(['cached', 'cached', 'done', 'done']);
    // The rewritten journal is complete, so another relaunch replays everything.
    const third: string[] = [];
    await startRun(runs, {
      root,
      script: SCRIPT,
      args: undefined,
      label: 'demo',
      cwd: '/tmp',
      relaunch: run.id,
      spawn: () => recordingSpawn(third),
    }).done;
    expect(third).toEqual([]);
  });

  it('stop aborts in-flight agents and marks the run stopped', async () => {
    const runs: WorkflowRuns = new Map();
    const run = startRun(runs, {
      root: tmpRoot(),
      script: `return await parallel([() => agent('hang 1'), () => agent('hang 2')]);`,
      args: undefined,
      label: 'inline',
      cwd: '/tmp',
      spawn: (runSignal) => async (opts) =>
        recordingSpawn([])({ ...opts, signal: AbortSignal.any([runSignal, opts.signal!]) }),
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(run.agents.map((a) => a.status)).toEqual(['running', 'running']);
    run.controller.abort();
    await run.done;
    expect(run.status).toBe('stopped');
    expect(run.agents.every((a) => a.status === 'failed')).toBe(true);
  });

  it('stopping one agent fails just that agent (null in the wave)', async () => {
    const runs: WorkflowRuns = new Map();
    const run = startRun(runs, {
      root: tmpRoot(),
      script: `return await parallel([() => agent('hang 1'), () => agent('quick')]);`,
      args: undefined,
      label: 'inline',
      cwd: '/tmp',
      spawn: () => recordingSpawn([]),
    });
    await new Promise((r) => setTimeout(r, 10));
    run.agents[0]!.stop();
    await run.done;
    expect(run.status).toBe('completed');
    expect(run.summary).toContain('null');
    expect(run.summary).toContain('did quick');
  });

  it('restart re-runs one agent from the same prompt', async () => {
    const runs: WorkflowRuns = new Map();
    let calls = 0;
    const run = startRun(runs, {
      root: tmpRoot(),
      script: `return await agent('hang then finish');`,
      args: undefined,
      label: 'inline',
      cwd: '/tmp',
      spawn: () => async (opts) => (++calls === 1 ? recordingSpawn([])(opts) : ok('second attempt')),
    });
    await new Promise((r) => setTimeout(r, 10));
    run.agents[0]!.restart();
    await run.done;
    expect(run.summary).toBe('second attempt');
    expect(run.agents[0]!.attempts).toBe(2);
  });
});

describe('sweepWorkflowRuns', () => {
  it('deletes only old workflow run dirs', () => {
    const root = tmpRoot();
    fs.mkdirSync(path.join(root, 'wf-00000001'));
    fs.mkdirSync(path.join(root, 'wf-00000002'));
    fs.mkdirSync(path.join(root, 'keep-me'));
    const old = new Date(Date.now() - 10_000);
    fs.utimesSync(path.join(root, 'wf-00000001'), old, old);
    fs.utimesSync(path.join(root, 'keep-me'), old, old);
    sweepWorkflowRuns(root, 5_000);
    expect(fs.readdirSync(root).sort()).toEqual(['keep-me', 'wf-00000002']);
  });
});

describe('relaunch and stop edge cases', () => {
  it('a relaunch that fails before replaying keeps the saved journal', async () => {
    const root = tmpRoot();
    const runs: WorkflowRuns = new Map();
    const run = startRun(runs, {
      root,
      script: SCRIPT,
      args: undefined,
      label: 'demo',
      cwd: '/tmp',
      spawn: () => recordingSpawn([]),
    });
    await run.done;
    const broken = startRun(runs, {
      root,
      script: 'this is not javascript (',
      args: undefined,
      label: 'demo',
      cwd: '/tmp',
      relaunch: run.id,
      spawn: () => recordingSpawn([]),
    });
    await broken.done;
    expect(broken.status).toBe('failed');
    expect(readJournal(run.dir)).toHaveLength(4);
  });

  it('a stopped run neither spawns queued agents nor writes late journal lines', async () => {
    const root = tmpRoot();
    const runs: WorkflowRuns = new Map();
    const prompts: string[] = [];
    const run = startRun(runs, {
      root,
      script: `try { await agent('hang first'); } catch {} return await agent('never');`,
      args: undefined,
      label: 'inline',
      cwd: '/tmp',
      spawn: (runSignal) => async (opts) =>
        recordingSpawn(prompts)({ ...opts, signal: AbortSignal.any([runSignal, opts.signal!]) }),
    });
    await new Promise((r) => setTimeout(r, 10));
    run.controller.abort();
    await run.done;
    const atStop = readJournal(run.dir);
    await new Promise((r) => setTimeout(r, 10));
    expect(prompts).toEqual(['hang first']);
    expect(readJournal(run.dir)).toEqual(atStop);
    expect(atStop.every((e) => !e.result.ok)).toBe(true);
  });

  it('manual restarts never count toward the stall-restart limit', async () => {
    const runs: WorkflowRuns = new Map();
    let calls = 0;
    const run = startRun(runs, {
      root: tmpRoot(),
      script: `return await agent('hang until restarted');`,
      args: undefined,
      label: 'inline',
      cwd: '/tmp',
      spawn: () => async (opts) => (++calls <= 7 ? recordingSpawn([])(opts) : ok('finally')),
    });
    for (let i = 0; i < 7; i++) {
      await new Promise((r) => setTimeout(r, 5));
      run.agents[0]!.restart();
    }
    await run.done;
    expect(run.summary).toBe('finally');
    expect(run.agents[0]!.attempts).toBe(8);
  });
});

describe('interrupted runs', () => {
  const OWNER = '/sessions/parent.jsonl';
  // One agent finishes, then the next hangs until the run is stopped.
  const TWO_STEP = `const a = await agent('first');\nconst b = await agent('hang second');\nreturn [a, b];`;
  const start = (root: string, runs: WorkflowRuns, prompts: string[], relaunch?: string) =>
    startRun(runs, {
      root,
      script: TWO_STEP,
      args: undefined,
      label: 'two-step',
      cwd: '/tmp',
      ownerSession: OWNER,
      ...(relaunch ? { relaunch } : {}),
      spawn: (runSignal) => async (opts) =>
        recordingSpawn(prompts)({ ...opts, signal: AbortSignal.any([runSignal, opts.signal!]) }),
    });
  const waitFor = async (pred: () => boolean) => {
    for (let i = 0; i < 100 && !pred(); i++) await new Promise((r) => setTimeout(r, 5));
  };

  it('a host-exit stop marks the run interrupted; the session finds it and a relaunch replays', async () => {
    const root = tmpRoot();
    const runs: WorkflowRuns = new Map();
    const first: string[] = [];
    const run = start(root, runs, first);
    await waitFor(() => run.agents.length === 2);
    run.controller.abort(HOST_EXIT);
    await run.done;
    expect(run).toMatchObject({ status: 'stopped', interrupted: true });
    expect(readStoredRun(root, run.id)).toMatchObject({ interrupted: true, ownerSession: OWNER, hostPid: process.pid });
    expect(findInterruptedRuns(root, OWNER)).toEqual([run.id]);
    expect(findInterruptedRuns(root, '/sessions/other.jsonl')).toEqual([]);

    // Relaunch: the finished agent replays, the cut-off one runs again, and the mark clears.
    const second: string[] = [];
    const again = start(root, new Map(), second, run.id);
    await waitFor(() => second.length === 1);
    expect(second).toEqual(['hang second']);
    expect(findInterruptedRuns(root, OWNER)).toEqual([]);
    again.controller.abort();
    await again.done;
  });

  it('a plain stop is not interrupted', async () => {
    const root = tmpRoot();
    const run = start(root, new Map(), []);
    await waitFor(() => run.agents.length === 2);
    run.controller.abort();
    await run.done;
    expect(run.interrupted).toBeUndefined();
    expect(findInterruptedRuns(root, OWNER)).toEqual([]);
  });

  it('finds a run left running by a dead host, but not one a live host still owns', () => {
    const root = tmpRoot();
    const write = (id: string, hostPid: number) => {
      fs.mkdirSync(path.join(root, id), { recursive: true });
      const stored = { id, label: 'x', status: 'running', startedAt: 1, ownerSession: OWNER, hostPid };
      fs.writeFileSync(path.join(root, id, 'run.json'), JSON.stringify(stored));
    };
    write('wf-0000dead', 999999999);
    write('wf-0000a11e', process.ppid);
    write('wf-00000001', process.pid);
    expect(findInterruptedRuns(root, OWNER)).toEqual(['wf-0000dead']);
  });
});
