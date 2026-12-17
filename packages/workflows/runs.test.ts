import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { HOST_EXIT } from '@nicknisi/pi-shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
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

// Windows refuses to rename a directory over even an empty directory.
vi.mock('node:fs', async (load) => {
  const real = await load<typeof fs>();
  return {
    ...real,
    renameSync(from: fs.PathLike, to: fs.PathLike) {
      if (String(to).endsWith('.lock') && real.existsSync(to)) throw new Error('Destination exists');
      real.renameSync(from, to);
    },
  };
});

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

  it('invalidates at the first skipped lookup, not the next matching call', () => {
    const prior = [0, 1, 2].map((seq) => ({ seq, key: `k${seq}`, result: ok(`r${seq}`) }));
    const invalidated: number[] = [];
    const replay = createReplay(prior, undefined, (seq) => invalidated.push(seq));
    replay.take(0, 'k0');
    expect(replay.take(2, 'k2')).toBeUndefined();
    expect(invalidated).toEqual([1]);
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

  it('fails required evidence when a caught spawn rejection leaves a missing call', async () => {
    const run = startRun(new Map(), {
      root: tmpRoot(),
      label: 'missing',
      cwd: '.',
      args: {},
      script: `export const meta = { requiresJournal: true };
        try { await agent('missing'); } catch {}
        return await agent('present');`,
      spawn:
        () =>
        async ({ prompt }) => {
          if (prompt === 'missing') throw new Error('spawn rejected');
          return ok(prompt);
        },
    });
    await run.done;
    expect(run.status).toBe('failed');
    expect(run.summary).toMatch(/journal/);
  });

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

  it('rejects a required journal when a caught agent-key error skips sequence zero', async () => {
    const run = startRun(new Map(), {
      root: tmpRoot(),
      cwd: '.',
      label: 'missing',
      args: {},
      spawn: () => recordingSpawn([]),
      script: `export const meta={requiresJournal:true};
const schema={};schema.circular=schema;
try{await agent('missing',{schema});}catch{}
return await agent('second');`,
    });
    await run.done;
    expect(run.status).toBe('failed');
    expect(run.summary).toMatch(/journal/);
  });

  it('does not reuse a matching call when saved metadata points to another directory', async () => {
    const calls: string[] = [];
    const opts = {
      root: tmpRoot(),
      label: 'move',
      args: 1,
      cwd: tmpRoot(),
      script: "return await agent('read project');",
      spawn: () => recordingSpawn(calls),
    };
    const run = startRun(new Map(), opts);
    await run.done;
    const file = path.join(run.dir, 'run.json');
    const cwd = tmpRoot();
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), cwd }));
    await startRun(new Map(), { ...opts, relaunch: run.id, cwd }).done;
    expect(calls).toEqual(['read project', 'read project']);
  });

  it('recovers a truncated lock marker only for a dead process', async () => {
    const opts = {
      root: tmpRoot(),
      label: 'stale',
      args: 1,
      cwd: '.',
      script: "return 'ok';",
      spawn: () => recordingSpawn([]),
    };
    const run = startRun(new Map(), opts);
    await run.done;
    const lock = run.dir + '.lock';
    fs.mkdirSync(lock);
    const marker = path.join(lock, process.pid + '-' + run.attemptId);
    fs.writeFileSync(marker, '{');
    const retry = () => startRun(new Map(), { ...opts, relaunch: run.id });
    expect(retry).toThrow();
    fs.renameSync(marker, path.join(lock, '999999999-' + run.attemptId));
    const next = retry();
    await next.done;
    expect(next.status).toBe('completed');
  });

  it.each(['journal.jsonl', 'journal.sha256'])('preserves a parallel result after a torn %s append', async (broken) => {
    const calls: string[] = [];
    const opts = {
      root: tmpRoot(),
      label: 'torn',
      args: 1,
      cwd: '.',
      script: "return await parallel([()=>agent('slow'),()=>agent('fast')]);",
      spawn: () => recordingSpawn(calls),
    };
    const append = fs.appendFileSync;
    let injected = false;
    const fault = vi.spyOn(fs, 'appendFileSync').mockImplementation((file, data, flags) => {
      if (!injected && String(file).endsWith(broken)) {
        injected = true;
        append(file, String(data).slice(0, 4), flags);
        throw Error('partial');
      }
      append(file, data, flags);
    });
    const first = startRun(new Map(), {
      ...opts,
      spawn:
        () =>
        async ({ prompt }) => {
          if (prompt === 'slow') await new Promise((r) => setTimeout(r, 25));
          return ok(prompt);
        },
    });
    try {
      await first.done;
    } finally {
      fault.mockRestore();
    }
    expect(injected).toBe(true);
    await startRun(new Map(), { ...opts, relaunch: first.id }).done;
    expect(calls).toEqual(['fast']);
  });

  it('preserves a prior interrupted attempt when a replacement is pre-cancelled', async () => {
    const opts = {
      root: tmpRoot(),
      label: 'demo',
      args: 'old',
      cwd: '.',
      script: 'return args;',
      spawn: () => recordingSpawn([]),
    };
    const old = startRun(new Map(), opts);
    await old.done;
    const file = path.join(old.dir, 'run.json');
    const stored = {
      ...JSON.parse(fs.readFileSync(file, 'utf8')),
      interrupted: true,
      status: 'stopped',
      ownerSession: 'owner',
    };
    fs.writeFileSync(file, JSON.stringify(stored));
    const retry = startRun(new Map(), {
      ...opts,
      relaunch: old.id,
      signal: AbortSignal.abort(),
      args: 'cancelled',
      script: "throw Error('never')",
    });
    await retry.done;
    expect(retry.status).toBe('stopped');
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(stored);
    expect(findInterruptedRuns(opts.root, 'owner')).toEqual([old.id]);
  });

  it('finishes an ordinary partial replay before late descriptive metadata', async () => {
    const calls: string[] = [];
    const opts = {
      root: tmpRoot(),
      label: 'demo',
      cwd: '.',
      args: 1,
      script: "await agent('first'); await agent('second'); export const meta={ name: 'demo' };",
    };
    const old = startRun(new Map(), { ...opts, spawn: () => recordingSpawn(calls, new Set(['second'])) });
    await old.done;
    const retry = startRun(new Map(), { ...opts, relaunch: old.id, args: 2, spawn: () => recordingSpawn(calls) });
    await retry.done;
    expect(retry.status).toBe('completed');
    expect(calls).toEqual(['first', 'second', 'second']);
  });

  it('releases a pre-aborted foreground writer without starting the script', async () => {
    const opts = { root: tmpRoot(), label: 'cancelled', cwd: '.', args: {}, spawn: () => recordingSpawn([]) };
    const run = startRun(new Map(), {
      ...opts,
      script: "log('started');await new Promise(()=>{});",
      signal: AbortSignal.abort(),
    });
    await vi.waitFor(() => expect(run.status).toBe('stopped'));
    await run.done;
    expect(run.logs).toEqual([]);
    const retry = startRun(new Map(), { ...opts, relaunch: run.id, script: 'return 1;' });
    await retry.done;
    expect(retry.status).toBe('completed');
  });

  it('keeps an exact evidence prefix when a later call has a different input scope', async () => {
    const calls: string[] = [];
    const opts = {
      root: tmpRoot(),
      label: 'mixed',
      cwd: '.',
      args: 'A',
      script: "await agent('edit');",
      spawn: () => recordingSpawn(calls),
    };
    const first = startRun(new Map(), opts);
    await first.done;
    const second = { ...opts, relaunch: first.id, script: opts.script + "await agent('report');" };
    await startRun(new Map(), { ...second, args: 'B' }).done;
    const last = startRun(new Map(), {
      ...second,
      script: 'export const meta={requiresJournal:true};' + second.script,
    });
    await last.done;
    expect(last.status).toBe('completed');
    expect(calls).toEqual(['edit', 'report', 'report']);
  });

  it('can reuse a matching step from a review for an ordinary edited workflow', async () => {
    const calls: string[] = [];
    const opts = {
      root: tmpRoot(),
      label: 'ordinary',
      cwd: '.',
      args: 'A',
      script: "await agent('edit');",
      spawn: () => recordingSpawn(calls),
    };
    const first = startRun(new Map(), { ...opts, script: 'export const meta={requiresJournal:true};' + opts.script });
    await first.done;
    const next = startRun(new Map(), { ...opts, relaunch: first.id, args: 'B' });
    await next.done;
    expect(next.status).toBe('completed');
    expect(calls).toEqual(['edit']);
  });

  it('keeps a matching side-effecting call on a relaunch with an unrelated option', async () => {
    const calls: string[] = [];
    const opts = {
      root: tmpRoot(),
      label: 'edit',
      cwd: '.',
      args: { plan: 'run' },
      script: 'await agent(args.plan); return args.verify;',
      spawn: () => recordingSpawn(calls),
    };
    const first = startRun(new Map(), opts);
    await first.done;
    const retry = startRun(new Map(), { ...opts, relaunch: first.id, args: { ...opts.args, verify: true } });
    await retry.done;
    expect(retry.summary).toBe('true');
    expect(calls).toEqual(['run']);
    await startRun(new Map(), { ...opts, relaunch: first.id, args: { ...opts.args, verify: true } }).done;
    expect(calls).toEqual(['run']);
  });

  it('cannot certify a caught replay failure without the attempted journal row', async () => {
    const root = tmpRoot(),
      id = 'wf-01234567';
    const dir = path.join(root, id);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify({ id, args: {}, status: 'stopped' }));
    fs.writeFileSync(path.join(dir, 'script.js'), "await agent('edit');");
    const seed = startRun(new Map(), {
      root: tmpRoot(),
      label: 'seed',
      cwd: '.',
      args: {},
      script: "await agent('edit');",
      spawn: () => recordingSpawn([]),
    });
    await seed.done;
    fs.copyFileSync(path.join(seed.dir, 'journal.jsonl'), path.join(dir, 'journal.jsonl'));
    const run = startRun(new Map(), {
      root,
      relaunch: id,
      label: 'legacy',
      cwd: '.',
      args: {},
      script: `try { await agent('edit') } catch {}
export const meta={requiresJournal: typeof args !== 'undefined'};return {evidenceFile:null};`,
      spawn: () => recordingSpawn([]),
    });
    await run.done;
    expect(run.status).toBe('failed');
    expect(run.summary).toMatch(/journal/);
  });

  it.each(['', '// harmless edit\n'])('keeps completed legacy calls on relaunch with %j', async (edit) => {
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
      script: edit + SCRIPT,
      args: {},
      cwd: '/tmp',
      label: 'demo',
      spawn: () => recordingSpawn(calls),
    });
    await again.done;
    expect(again.status).toBe('completed');
    expect(calls).toEqual([]);
    const failed = startRun(new Map(), {
      root,
      relaunch: old.id,
      args: {},
      cwd: '/tmp',
      label: 'review',
      spawn: () => recordingSpawn(calls),
      script: "export const meta={requiresJournal:true};throw Error('before any call');",
    });
    await failed.done;
    expect(failed.status).toBe('failed');
    await startRun(new Map(), {
      root,
      relaunch: old.id,
      args: {},
      cwd: '/tmp',
      label: 'again',
      spawn: () => recordingSpawn(calls),
      script: SCRIPT,
    }).done;
    expect(calls).toEqual([]);
    const required = startRun(new Map(), {
      root,
      relaunch: old.id,
      args: {},
      cwd: '/tmp',
      label: 'review',
      spawn: () => recordingSpawn(calls),
      script: `export const meta = { requiresJournal: true }; return await agent('list files');`,
    });
    await required.done;
    expect(required.status).toBe('completed');
    expect(calls).toEqual(['list files']);
  });

  it.each([
    { required: true, pending: false },
    { required: true, pending: true },
    { required: false, pending: false },
    { required: false, pending: true },
  ])('checks runtime journal policy before legacy replay: %o', async ({ required, pending }) => {
    const calls: string[] = [];
    const opts = {
      root: tmpRoot(),
      label: 'legacy',
      cwd: '.',
      args: { required },
      script: `return await agent('first');`,
      spawn: () => recordingSpawn(calls),
    };
    const first = startRun(new Map(), { ...opts, spawn: () => async () => ok('unchecked') });
    await first.done;
    fs.writeFileSync(path.join(first.dir, 'run.json'), JSON.stringify({ id: first.id, args: opts.args }));
    fs.writeFileSync(path.join(first.dir, 'script.js'), opts.script);
    fs.rmSync(path.join(first.dir, 'journal.sha256'));
    const next = startRun(new Map(), {
      ...opts,
      relaunch: first.id,
      script: `const early = ${pending} && await agent('first');
        await Promise.resolve(); export const meta = { requiresJournal: args.required };
        return await agent(early || await agent('first'));`,
    });
    await next.done;
    expect(calls).toEqual(required ? ['first', 'did first'] : ['unchecked']);
    expect(next.status).toBe('completed');
  });

  it.each([
    ["{ name: 'late' }", '', 'completed'],
    ['{ name: first }', '', 'completed'],
    ['{ ...args }', 'await agent(first);', 'failed'],
    ['{ name: `demo` }', '', 'completed'],
    ["{ name: 'demo', tags: ['review'] }", '', 'completed'],
    ["{ name: 'late', version: 1 }", '', 'completed'],
    ['{ requiresJournal: args.required }', 'args.required = false;', 'completed'],
    ['{ requiresJournal: false }', '', 'completed'],
    ["{ requiresJournal: typeof args !== 'undefined' }", '', 'failed'],
    ["{ requiresJournal: first === 'unchecked' }", '', 'failed'],
    ['{ requiresJournal: args.required }', 'args.required = true;', 'failed'],
    ['{ requiresJournal: args.required }', 'await agent(first);', 'failed'],
  ])('does not repeat legacy edits or dispatch under unresolved policy: %s %s', async (meta, before, status) => {
    const calls: string[] = [];
    const opts = {
      root: tmpRoot(),
      label: 'legacy',
      cwd: '.',
      args: { required: before === 'args.required = false;' },
      script: `return await agent('edit');`,
    };
    const first = startRun(new Map(), { ...opts, spawn: () => async () => ok('unchecked') });
    await first.done;
    fs.writeFileSync(path.join(first.dir, 'run.json'), JSON.stringify({ id: first.id, args: opts.args }));
    fs.writeFileSync(path.join(first.dir, 'script.js'), opts.script);
    fs.rmSync(path.join(first.dir, 'journal.sha256'));
    const next = startRun(new Map(), {
      ...opts,
      relaunch: first.id,
      spawn: () => recordingSpawn(calls),
      script: `const first = await agent('edit'); ${before} export const meta = ${meta}; return await agent(first);`,
    });
    await next.done;
    expect(next.status).toBe(status);
    expect(calls).toEqual(status === 'failed' ? [] : ['unchecked']);
  });

  it.each(['comment', 'before agent', 'negative seq', 'newline'])(
    'reuses matching ordinary calls after changed args: %s',
    async (mode) => {
      const calls: string[] = [];
      const opts = {
        root: tmpRoot(),
        label: 'edit',
        cwd: '.',
        args: { verify: false, task: 'edit' },
        script: 'await agent(args.task);',
        spawn: () => recordingSpawn(calls),
      };
      const first = startRun(new Map(), opts);
      await first.done;
      if (mode === 'negative seq')
        fs.appendFileSync(
          path.join(first.dir, 'journal.jsonl'),
          JSON.stringify({ seq: -1, key: 'oops', result: ok('wrong') }) + '\n',
        );
      if (mode === 'newline') {
        const file = path.join(first.dir, 'journal.sha256');
        fs.truncateSync(file, fs.statSync(file).size - 1);
      }
      const next = {
        ...opts,
        relaunch: first.id,
        args: { ...opts.args, verify: true },
        script: mode === 'comment' ? '// edit\n' + opts.script : opts.script,
      };
      if (mode === 'before agent') {
        const stopped = startRun(new Map(), { ...next, script: "throw Error('stop');" + opts.script });
        await stopped.done;
        expect(stopped.status).toBe('failed');
      }
      for (let i = 0; i < 2; i++) {
        const retry = startRun(new Map(), next);
        await retry.done;
        expect(retry.status).toBe('completed');
        expect(retry.agents[0]?.status).toBe('cached');
      }
      expect(calls).toEqual(['edit']);
      const changed = startRun(new Map(), { ...next, args: { task: 'new' } });
      await changed.done;
      expect(calls).toEqual(['edit', 'new']);
    },
  );

  it.each(['key', 'row', 'input'])('cannot resurrect a stale suffix after repairing a changed %s', async (change) => {
    const calls: string[] = [];
    const opts = { root: tmpRoot(), label: 'test', cwd: '/tmp', args: 1, spawn: () => recordingSpawn(calls) };
    const tail = `return await agent('same');`;
    // Required evidence is input-specific, even if a prompt happens to be identical.
    const policy = change === 'input' ? 'export const meta = {requiresJournal:true};' : '';
    const first = startRun(new Map(), { ...opts, script: `${policy}await agent('first'); ${tail}` });
    await first.done;
    if (change === 'row') {
      const [row, second] = readJournal(first.dir);
      fs.writeFileSync(
        path.join(first.dir, 'journal.jsonl'),
        `${JSON.stringify({ ...row, result: ok('bad') })}\n${JSON.stringify(second)}\n`,
      );
    }
    const head = `${policy}await agent('${change === 'key' ? 'edited' : 'first'}');`;
    const retry = { ...opts, args: change === 'input' ? 2 : 1, relaunch: first.id };
    calls.length = 0;
    await startRun(new Map(), { ...retry, script: `${head} throw Error('stop');` }).done;
    expect(calls).toHaveLength(1);
    calls.length = 0;
    await startRun(new Map(), { ...retry, script: head + tail }).done;
    expect(calls).toEqual(['same']);
  });

  it('invalidates before dispatch even when the divergent call never settles', async () => {
    const calls: string[] = [];
    const opts = {
      root: tmpRoot(),
      label: 'test',
      cwd: '/tmp',
      args: 1,
      spawn: () => recordingSpawn(calls),
      script: `await agent('side effect');`,
    };
    const first = startRun(new Map(), opts);
    await first.done;
    calls.length = 0;
    const retry = startRun(new Map(), { ...opts, relaunch: first.id, script: `await agent('hang replacement');` });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toEqual(['hang replacement']);
    retry.controller.abort();
    await retry.done;
    await startRun(new Map(), { ...opts, relaunch: first.id }).done;
    expect(calls).toEqual(['hang replacement', 'side effect']);
  });

  it('does not reuse old required evidence when switching inputs back after a syntax error', async () => {
    const calls: string[] = [];
    const opts = {
      root: tmpRoot(),
      label: 'test',
      cwd: '/tmp',
      args: 1,
      script: `export const meta={requiresJournal:true};await agent('same');`,
      spawn: () => recordingSpawn(calls),
    };
    const first = startRun(new Map(), opts);
    await first.done;
    await startRun(new Map(), { ...opts, relaunch: first.id, script: '(', args: 2 }).done;
    await startRun(new Map(), { ...opts, relaunch: first.id, script: '(' }).done;
    await startRun(new Map(), { ...opts, relaunch: first.id }).done;
    expect(calls).toEqual(['same', 'same']);
  });

  it('appends a fresh result after torn journal and checksum tails', async () => {
    const calls: string[] = [];
    const opts = {
      root: tmpRoot(),
      label: 'test',
      cwd: '/tmp',
      args: 1,
      script: `export const meta = { requiresJournal: true }; await agent('one');`,
      spawn: () => recordingSpawn(calls),
    };
    const first = startRun(new Map(), opts);
    await first.done;
    fs.appendFileSync(path.join(first.dir, 'journal.jsonl'), '{"seq":1');
    fs.appendFileSync(path.join(first.dir, 'journal.sha256'), '1 ');
    const retry = { ...opts, relaunch: first.id, script: opts.script + `await agent('two');` };
    await startRun(new Map(), retry).done;
    const last = startRun(new Map(), retry);
    await last.done;
    expect(last.status).toBe('completed');
    expect(calls).toEqual(['one', 'two']);
  });

  it('keeps published checkpoints usable across a crash before replay starts', async () => {
    const calls: string[] = [];
    const opts = {
      root: tmpRoot(),
      label: 'test',
      cwd: '/tmp',
      args: 1,
      script: SCRIPT,
      spawn: () => recordingSpawn(calls),
    };
    const first = startRun(new Map(), opts);
    await first.done;
    const files = ['journal.sha256', 'journal.jsonl'].map((name) => path.join(first.dir, name));
    const original = files.map((file) => fs.readFileSync(file));
    const retry = { ...opts, relaunch: first.id };
    await startRun(new Map(), { ...retry, script: 'throw Error("before replay")' }).done;
    expect(files.map((file) => fs.readFileSync(file))).toEqual(original);
    calls.length = 0;
    const file = path.join(first.dir, 'run.json');
    const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(
      file,
      JSON.stringify({ ...stored, script: SCRIPT, status: 'running', hostPid: 999999999, ownerSession: 'session' }),
    );
    const lock = `${first.dir}.lock`;
    fs.mkdirSync(lock);
    const marker = (pid: number) => path.join(lock, `${pid}-${first.attemptId}`);
    fs.writeFileSync(marker(process.ppid), '');
    const resume = { ...retry, automatic: true, ownerSession: 'session', expectedAttempt: stored.attemptId };
    expect(() => startRun(new Map(), resume)).toThrow(/already running/);
    fs.renameSync(marker(process.ppid), marker(999999999));
    await startRun(new Map(), resume).done;
    expect(calls).toEqual([]);
    // A second scanner can arrive after the first resumed run already finished.
    expect(() => startRun(new Map(), resume)).toThrow(/changed/);
    const latest = readStoredRun(opts.root, first.id)!;
    expect(() => startRun(new Map(), { ...resume, expectedAttempt: latest.attemptId })).toThrow(/changed/);
  });

  it.each([process.pid, process.ppid])('protects a running legacy writer without a lock (pid %i)', (hostPid) => {
    const root = tmpRoot();
    const id = 'wf-abcdef12';
    const dir = path.join(root, id);
    fs.mkdirSync(dir);
    const metadata = JSON.stringify({ id, status: 'running', hostPid });
    fs.writeFileSync(path.join(dir, 'run.json'), metadata);
    fs.writeFileSync(path.join(dir, 'script.js'), 'return 1;');
    const opts = {
      root,
      relaunch: id,
      script: 'return 2;',
      args: {},
      cwd: '.',
      label: 'demo',
      spawn: () => recordingSpawn([]),
    };
    expect(() => startRun(new Map(), opts)).toThrow(/already running/);
    sweepWorkflowRuns(root, 0, Date.now() + 1000);
    expect(fs.readFileSync(path.join(dir, 'run.json'), 'utf8')).toBe(metadata);
    expect(fs.existsSync(path.join(dir, 'journal.sha256'))).toBe(false);
  });

  it('recovers a crashed writer even when its pid is reused by this process', async () => {
    const opts = {
      root: tmpRoot(),
      script: 'return 1;',
      args: {},
      cwd: '.',
      label: 'demo',
      ownerSession: 'session',
      spawn: () => recordingSpawn([]),
    };
    const first = startRun(new Map(), opts);
    await first.done;
    const file = path.join(first.dir, 'run.json');
    const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
    stored.status = 'running';
    stored.hostIdentity.origin -= 1;
    fs.writeFileSync(file, JSON.stringify(stored));
    const lock = `${first.dir}.lock`;
    fs.mkdirSync(lock);
    fs.writeFileSync(path.join(lock, `${process.pid}-${first.attemptId}`), JSON.stringify(stored.hostIdentity));
    expect(findInterruptedRuns(opts.root, opts.ownerSession)).toEqual([first.id]);
    const resumed = startRun(new Map(), { ...opts, relaunch: first.id, automatic: true });
    await resumed.done;
    expect(resumed.status).toBe('completed');
  });

  it('sweeps a reused foreign PID only when its process start can be distinguished', async () => {
    const opts = {
      root: tmpRoot(),
      script: 'return 1;',
      args: {},
      cwd: '.',
      label: 'demo',
      spawn: () => recordingSpawn([]),
    };
    const first = startRun(new Map(), opts);
    await first.done;
    const identity = readStoredRun(opts.root, first.id)!.hostIdentity!;
    const lock = `${first.dir}.lock`;
    fs.mkdirSync(lock);
    fs.writeFileSync(
      path.join(lock, `${process.ppid}-${first.attemptId}`),
      JSON.stringify({ ...identity, start: 'older process' }),
    );
    sweepWorkflowRuns(opts.root, 0, Date.now() + 1000);
    expect(fs.existsSync(first.dir)).toBe(!identity.start);
  });

  it('recovers an empty lock left after a dead marker was removed', async () => {
    const opts = {
      root: tmpRoot(),
      label: 'test',
      cwd: '.',
      args: {},
      script: 'return 1;',
      spawn: () => recordingSpawn([]),
    };
    const first = startRun(new Map(), opts);
    await first.done;
    fs.mkdirSync(`${first.dir}.lock`);
    await startRun(new Map(), { ...opts, relaunch: first.id }).done;
  });

  it('rejects a second writer without replacing the running attempt', async () => {
    const opts = {
      root: tmpRoot(),
      label: 'test',
      cwd: '/tmp',
      args: 1,
      script: `await agent('hang')`,
      spawn: () => recordingSpawn([]),
    };
    const first = startRun(new Map(), opts);
    try {
      expect(() => startRun(new Map(), { ...opts, relaunch: first.id })).toThrow(/already running/);
      expect(readStoredRun(opts.root, first.id)?.attemptId).toBe(first.attemptId);
    } finally {
      first.controller.abort();
      await first.done;
    }
  });

  it('reads legacy script.js until the first successful replacement publication', async () => {
    const root = tmpRoot();
    const id = 'wf-abcdef12';
    const dir = path.join(root, id);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'script.js'), 'return args;');
    fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify({ id, args: 'old', status: 'failed' }));
    const blocked = path.join(dir, `run.json.${process.pid}.tmp`);
    fs.mkdirSync(blocked);
    const same = startRun(new Map(), {
      root,
      relaunch: id,
      args: 'old',
      script: 'return args;',
      label: 'legacy',
      cwd: '/tmp',
      spawn: () => recordingSpawn([]),
    });
    await same.done;
    expect(formatRunResult(same)).toContain('Relaunch with');
    fs.rmdirSync(blocked);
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

  it('does not repair deleted checksums or dispatch siblings if prefix invalidation fails', async () => {
    const calls: string[] = [];
    const opts = {
      root: tmpRoot(),
      label: 'test',
      cwd: '/tmp',
      args: 1,
      spawn: () => recordingSpawn(calls),
      script: `export const meta = { requiresJournal: true }; await agent('one');`,
    };
    const first = startRun(new Map(), { ...opts, script: opts.script + `await agent('old');` });
    await first.done;
    calls.length = 0;
    const retry = startRun(new Map(), {
      ...opts,
      relaunch: first.id,
      script: opts.script + `await checkpoint(); return await parallel([() => agent('edit'), () => agent('other')]);`,
      ui: {
        confirm: async () => {
          fs.rmSync(path.join(first.dir, 'journal.sha256'));
          return true;
        },
        select: async () => undefined,
      },
    });
    await retry.done;
    expect(retry.status).toBe('failed');
    expect(retry.summary).toMatch(/journal/);
    expect(calls).toEqual([]);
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
  it('expires malformed metadata under the writer lock', () => {
    const root = tmpRoot();
    const dir = path.join(root, 'wf-abcdef01');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'run.json'), '{');
    fs.writeFileSync(path.join(dir, 'journal.jsonl'), 'private draft');
    sweepWorkflowRuns(root, 1000, Date.now() + 5000);
    expect(fs.existsSync(dir)).toBe(false);
  });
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

  it('recovers HOST_EXIT in the same process after a failed final metadata write', async () => {
    const root = tmpRoot();
    const run = start(root, new Map(), []);
    const blocker = path.join(run.dir, `run.json.${process.pid}.tmp`);
    fs.mkdirSync(blocker);
    run.controller.abort(HOST_EXIT);
    await run.done;
    fs.rmdirSync(blocker);
    expect(findInterruptedRuns(root, OWNER)).toEqual([run.id]);
    const resumed = startRun(new Map(), {
      root,
      label: 'resume',
      cwd: '.',
      args: {},
      script: 'return 1;',
      spawn: () => recordingSpawn([]),
      relaunch: run.id,
      ownerSession: OWNER,
      automatic: true,
      expectedAttempt: run.attemptId,
    });
    await resumed.done;
    expect(findInterruptedRuns(root, OWNER)).toEqual([]);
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
