import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// pi isn't importable: only a bindPiSdk() binding can supply it.
vi.mock('@earendil-works/pi-coding-agent', () => {
  throw new Error('pi not installed');
});

import {
  bindPiSdk,
  createSubagentRuntime,
  HOST_EXIT,
  parentModelRuntime,
  readRunArtifacts,
  type PiSdk,
} from './subagents.js';

describe('pi SDK binding', () => {
  let artifactsDir: string;
  const saved = { depth: process.env.PI_SUBAGENT_DEPTH, child: process.env.PI_SUBAGENT_CHILD };

  beforeEach(() => {
    artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-sdk-test-'));
    delete process.env.PI_SUBAGENT_DEPTH;
    delete process.env.PI_SUBAGENT_CHILD;
  });

  afterEach(() => {
    fs.rmSync(artifactsDir, { recursive: true, force: true });
    if (saved.depth !== undefined) process.env.PI_SUBAGENT_DEPTH = saved.depth;
    if (saved.child !== undefined) process.env.PI_SUBAGENT_CHILD = saved.child;
  });

  // Runs first: nothing is bound yet.
  it('fails the run, and persists it as failed, when unbound and pi cannot be imported', async () => {
    const result = await createSubagentRuntime({ namespace: 'sdk-unbound', artifactsDir }).spawn({ prompt: 'hi' });
    expect(result).toMatchObject({ ok: false, kind: 'crashed' });
    expect(result.ok ? '' : result.error).toContain('Cannot load pi');
    expect(readRunArtifacts(artifactsDir)).toMatchObject([{ status: 'failed' }]);
  });

  it('uses the bound SDK instead of importing pi', async () => {
    const resolveCliModel = vi.fn(() => ({ error: 'bound sdk used' }));
    bindPiSdk({
      SessionManager: { inMemory: () => ({}) },
      ModelRuntime: { create: async () => ({}) },
      resolveCliModel,
    } as unknown as PiSdk);
    const result = await createSubagentRuntime({ namespace: 'sdk-bound', artifactsDir }).spawn({
      prompt: 'hi',
      model: 'any/model',
    });
    expect(result).toMatchObject({ ok: false, kind: 'crashed', error: 'bound sdk used' });
    expect(resolveCliModel).toHaveBeenCalledOnce();
  });

  it('disposes self-created fallback ModelRuntimes without touching a borrowed parent runtime', async () => {
    const parentDispose = vi.fn(async () => {});
    const fallbackDispose = vi.fn(async () => {});
    const parentlessDispose = vi.fn(async () => {});
    let created = 0;
    const createRuntime = vi.fn(async () => ({
      registerNativeProvider: () => {},
      registerProvider: () => {},
      dispose: created++ === 0 ? fallbackDispose : parentlessDispose,
    }));
    const resolveCliModel = vi.fn(() => ({ error: 'stop after acquire' }));
    bindPiSdk({
      SessionManager: { inMemory: () => ({}) },
      ModelRuntime: { create: createRuntime },
      resolveCliModel,
    } as unknown as PiSdk);

    // 1. Borrowed parent runtime is passed to resolveCliModel and must NOT be disposed.
    const borrowed = { streamSimple: () => {}, getModel: () => {}, dispose: parentDispose };
    await createSubagentRuntime({
      namespace: 'sdk-borrowed',
      artifactsDir,
      parent: () => ({ modelRegistry: { runtime: borrowed } as never, model: undefined }),
    }).spawn({ prompt: 'hi', model: 'any/model' });
    expect(resolveCliModel).toHaveBeenCalledWith({ cliModel: 'any/model', modelRuntime: borrowed });
    expect(createRuntime).not.toHaveBeenCalled();
    expect(parentDispose).not.toHaveBeenCalled();

    // 2. Fallback replay runtime (when private `.runtime` is missing) IS disposed.
    await createSubagentRuntime({
      namespace: 'sdk-fallback',
      artifactsDir,
      parent: () => ({
        modelRegistry: {
          getRegisteredProviderIds: () => [],
          getRegisteredNativeProvider: () => undefined,
          getRegisteredProviderConfig: () => undefined,
        } as never,
        model: undefined,
      }),
    }).spawn({ prompt: 'hi', model: 'any/model' });
    expect(fallbackDispose).toHaveBeenCalledOnce();

    // 3. Parentless cached runtime IS disposed via runtime.dispose().
    const rt = createSubagentRuntime({ namespace: 'sdk-parentless', artifactsDir });
    await rt.spawn({ prompt: 'hi', model: 'any/model' });
    expect(parentlessDispose).not.toHaveBeenCalled();
    await rt.dispose?.();
    expect(parentlessDispose).toHaveBeenCalledOnce();
  });

  it('preserves a completed child worktree if HOST_EXIT arrives while fallback ModelRuntime disposal is pending', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-sdk-wt-'));
    const subagentsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-sdk-sub-'));
    const prevSubagentsDir = process.env.PI_SUBAGENTS_DIR;
    process.env.PI_SUBAGENTS_DIR = subagentsRoot;
    try {
      execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' });
      fs.writeFileSync(path.join(repo, 'README.md'), 'hi\n');
      execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

      const controller = new AbortController();
      const dispose = vi.fn(async () => {
        // Simulate session_shutdown firing HOST_EXIT while disposal is still awaiting.
        controller.abort(HOST_EXIT);
        await Promise.resolve();
      });
      bindPiSdk({
        getAgentDir: () => artifactsDir,
        SettingsManager: { inMemory: () => ({}) },
        DefaultResourceLoader: class {
          async reload() {}
          getExtensions() {
            return undefined;
          }
        },
        SessionManager: { inMemory: () => ({ getSessionFile: () => undefined }) },
        ModelRuntime: {
          create: async () => ({
            registerNativeProvider: () => {},
            registerProvider: () => {},
            dispose,
          }),
        },
        createAgentSession: async () => ({
          session: {
            agent: { state: {} },
            messages: [{ role: 'assistant', content: [{ type: 'text', text: 'done' }], stopReason: 'stop' }],
            subscribe: () => () => {},
            prompt: async () => {},
            abort: async () => {},
            dispose: () => {},
          },
        }),
      } as unknown as PiSdk);

      const rt = createSubagentRuntime({
        namespace: 'sdk-wt-dispose',
        artifactsDir,
        parent: () => ({
          modelRegistry: {
            getRegisteredProviderIds: () => [],
            getRegisteredNativeProvider: () => undefined,
            getRegisteredProviderConfig: () => undefined,
          } as never,
          model: undefined,
        }),
      });

      const res = await rt.spawn({ prompt: 'hi', cwd: repo, worktree: true, signal: controller.signal });
      expect(res).toMatchObject({ ok: true, text: 'done' });
      expect(dispose).toHaveBeenCalledOnce();
      const run = rt.listRuns()[0];
      expect(run?.worktree?.path).toBeTruthy();
      expect(fs.existsSync(run!.worktree!.path)).toBe(true);
    } finally {
      if (prevSubagentsDir === undefined) delete process.env.PI_SUBAGENTS_DIR;
      else process.env.PI_SUBAGENTS_DIR = prevSubagentsDir;
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(subagentsRoot, { recursive: true, force: true });
    }
  });

  it('disposes the freshly created fallback runtime if provider replay throws', async () => {
    const dispose = vi.fn(async () => {});
    bindPiSdk({
      ModelRuntime: {
        create: async () => ({
          registerNativeProvider: () => {
            throw new Error('bad provider');
          },
          registerProvider: () => {},
          dispose,
        }),
      },
    } as unknown as PiSdk);

    await expect(
      parentModelRuntime({
        getRegisteredProviderIds: () => ['broken'],
        getRegisteredNativeProvider: () => ({ id: 'broken' }),
        getRegisteredProviderConfig: () => undefined,
      } as never),
    ).rejects.toThrow('bad provider');
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('waits for in-flight parentless spawns before disposing the cached ModelRuntime and rejects queued ones', async () => {
    let releasePrompt!: () => void;
    const promptStarted = new Promise<void>((resolve) => {
      releasePrompt = resolve;
    });
    let finishPrompt!: () => void;
    const promptGate = new Promise<void>((resolve) => {
      finishPrompt = resolve;
    });

    const createRuntime = vi.fn(async () => ({ dispose }));
    const dispose = vi.fn(async () => {});
    bindPiSdk({
      getAgentDir: () => artifactsDir,
      SettingsManager: { inMemory: () => ({}) },
      DefaultResourceLoader: class {
        async reload() {}
        getExtensions() {
          return undefined;
        }
      },
      SessionManager: { inMemory: () => ({ getSessionFile: () => undefined }) },
      ModelRuntime: { create: createRuntime },
      createAgentSession: async () => ({
        session: {
          agent: { state: {} },
          messages: [{ role: 'assistant', content: [{ type: 'text', text: 'ok' }], stopReason: 'stop' }],
          subscribe: () => () => {},
          prompt: async () => {
            releasePrompt();
            await promptGate;
          },
          abort: async () => {},
          dispose: () => {},
        },
      }),
    } as unknown as PiSdk);

    const rt = createSubagentRuntime({ namespace: 'sdk-dispose-race', maxConcurrent: 1, artifactsDir });
    const first = rt.spawn({ prompt: 'first' });
    const queued = rt.spawn({ prompt: 'queued' });
    await promptStarted;

    let disposedDone = false;
    const disposing = rt.dispose!().then(() => {
      disposedDone = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(dispose).not.toHaveBeenCalled();
    expect(disposedDone).toBe(false);

    finishPrompt();
    const [firstResult, queuedResult] = await Promise.all([first, queued]);
    await disposing;

    expect(firstResult).toMatchObject({ ok: true, text: 'ok' });
    expect(queuedResult).toMatchObject({ ok: false, kind: 'crashed', error: 'Subagent runtime is disposed' });
    expect(createRuntime).toHaveBeenCalledOnce();
    expect(dispose).toHaveBeenCalledOnce();
    expect(disposedDone).toBe(true);
  });

  it('settles resumed subscription errors as crashed without leaking prior reply/usage and releases cached runtime ownership', async () => {
    const dispose = vi.fn(async () => {});
    const sessionDispose = vi.fn();
    const sessionFile = path.join(artifactsDir, 'prior-attempt.jsonl');
    fs.writeFileSync(sessionFile, '{}\n');
    bindPiSdk({
      getAgentDir: () => artifactsDir,
      SettingsManager: { inMemory: () => ({}) },
      DefaultResourceLoader: class {
        async reload() {}
        getExtensions() {
          return undefined;
        }
      },
      SessionManager: {
        inMemory: () => ({ getSessionFile: () => undefined }),
        open: () => ({ getSessionFile: () => sessionFile }),
      },
      ModelRuntime: { create: async () => ({ dispose }) },
      createAgentSession: async () => ({
        session: {
          agent: { state: {} },
          // Seeded with a restored assistant reply from the reopened resumeFile.
          messages: [
            {
              role: 'assistant',
              content: [{ type: 'text', text: 'stale prior reply' }],
              usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, cost: { total: 0.5 } },
              stopReason: 'stop',
            },
          ],
          subscribe: () => {
            throw new Error('subscribe boom');
          },
          prompt: async () => {},
          abort: async () => {},
          dispose: sessionDispose,
        },
      }),
    } as unknown as PiSdk);

    const rt = createSubagentRuntime({ namespace: 'sdk-subscribe-throw', artifactsDir });
    const res = await rt.resumeDetached({
      runId: 'resume-sub-err',
      namespace: 'sdk-subscribe-throw',
      status: 'aborted',
      interrupted: true,
      promptPreview: 'boom',
      startedAt: Date.now(),
      sessionFile,
      resume: { prompt: 'boom', parentSession: path.join(artifactsDir, 'parent.jsonl'), cwd: artifactsDir },
    }).done;
    expect(res).toMatchObject({
      ok: false,
      kind: 'crashed',
      error: 'subscribe boom',
      text: '',
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    });
    expect(sessionDispose).toHaveBeenCalledOnce();
    expect(rt.listRuns()[0]?.status).toBe('failed');
    await rt.dispose!();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('settles session.dispose() errors as crashed, marks the run failed, and still releases cached runtime ownership', async () => {
    const dispose = vi.fn(async () => {});
    bindPiSdk({
      getAgentDir: () => artifactsDir,
      SettingsManager: { inMemory: () => ({}) },
      DefaultResourceLoader: class {
        async reload() {}
        getExtensions() {
          return undefined;
        }
      },
      SessionManager: { inMemory: () => ({ getSessionFile: () => undefined }) },
      ModelRuntime: { create: async () => ({ dispose }) },
      createAgentSession: async () => ({
        session: {
          agent: { state: {} },
          messages: [{ role: 'assistant', content: [{ type: 'text', text: 'done' }], stopReason: 'stop' }],
          subscribe: () => () => {},
          prompt: async () => {},
          abort: async () => {},
          dispose: () => {
            throw new Error('dispose boom');
          },
        },
      }),
    } as unknown as PiSdk);

    const rt = createSubagentRuntime({ namespace: 'sdk-dispose-throw', artifactsDir });
    const res = await rt.spawn({ prompt: 'boom' });
    expect(res).toMatchObject({ ok: false, kind: 'crashed', error: 'dispose boom' });
    expect(rt.listRuns()[0]?.status).toBe('failed');
    await rt.dispose!();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('preserves interrupted status for a queued durable run aborted with HOST_EXIT before disposal', async () => {
    let releasePrompt!: () => void;
    const promptStarted = new Promise<void>((resolve) => {
      releasePrompt = resolve;
    });
    let finishPrompt!: () => void;
    const promptGate = new Promise<void>((resolve) => {
      finishPrompt = resolve;
    });

    const dispose = vi.fn(async () => {});
    bindPiSdk({
      getAgentDir: () => artifactsDir,
      SettingsManager: { inMemory: () => ({}) },
      DefaultResourceLoader: class {
        async reload() {}
        getExtensions() {
          return undefined;
        }
      },
      SessionManager: {
        inMemory: () => ({ getSessionFile: () => undefined }),
        create: () => ({ getSessionFile: () => undefined }),
      },
      ModelRuntime: { create: async () => ({ dispose }) },
      createAgentSession: async () => ({
        session: {
          agent: { state: {} },
          messages: [{ role: 'assistant', content: [{ type: 'text', text: 'ok' }], stopReason: 'stop' }],
          subscribe: () => () => {},
          prompt: async () => {
            releasePrompt();
            await promptGate;
          },
          abort: async () => {},
          dispose: () => {},
        },
      }),
    } as unknown as PiSdk);

    const rt = createSubagentRuntime({ namespace: 'sdk-durable-dispose', maxConcurrent: 1, artifactsDir });
    const first = rt.spawn({ prompt: 'first' });
    const controller = new AbortController();
    const queued = rt.spawn({
      prompt: 'durable queued',
      parentSession: path.join(artifactsDir, 'parent.jsonl'),
      signal: controller.signal,
    });
    await promptStarted;

    controller.abort(HOST_EXIT);
    const disposing = rt.dispose!();
    finishPrompt();
    const [, queuedResult] = await Promise.all([first, queued]);
    await disposing;

    expect(queuedResult).toMatchObject({ ok: false, kind: 'aborted' });
    const persisted = readRunArtifacts(artifactsDir).find((r) => r.promptPreview === 'durable queued');
    expect(persisted).toMatchObject({ status: 'aborted', interrupted: true });
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('does not re-mark an explicitly cancelled queued resume as interrupted on disposal', async () => {
    let releasePrompt!: () => void;
    const promptStarted = new Promise<void>((resolve) => {
      releasePrompt = resolve;
    });
    let finishPrompt!: () => void;
    const promptGate = new Promise<void>((resolve) => {
      finishPrompt = resolve;
    });

    const dispose = vi.fn(async () => {});
    bindPiSdk({
      getAgentDir: () => artifactsDir,
      SettingsManager: { inMemory: () => ({}) },
      DefaultResourceLoader: class {
        async reload() {}
        getExtensions() {
          return undefined;
        }
      },
      SessionManager: { inMemory: () => ({ getSessionFile: () => undefined }) },
      ModelRuntime: { create: async () => ({ dispose }) },
      createAgentSession: async () => ({
        session: {
          agent: { state: {} },
          messages: [{ role: 'assistant', content: [{ type: 'text', text: 'ok' }], stopReason: 'stop' }],
          subscribe: () => () => {},
          prompt: async () => {
            releasePrompt();
            await promptGate;
          },
          abort: async () => {},
          dispose: () => {},
        },
      }),
    } as unknown as PiSdk);

    const rt = createSubagentRuntime({ namespace: 'sdk-cancel-resume-dispose', maxConcurrent: 1, artifactsDir });
    const first = rt.spawn({ prompt: 'first' });
    const controller = new AbortController();
    const queuedResume = rt.resumeDetached(
      {
        runId: 'cancelled-resume',
        namespace: 'sdk-cancel-resume-dispose',
        status: 'aborted',
        interrupted: true,
        promptPreview: 'cancelled resume',
        startedAt: Date.now(),
        resume: {
          prompt: 'cancelled resume',
          parentSession: path.join(artifactsDir, 'parent.jsonl'),
          cwd: artifactsDir,
        },
      },
      { signal: controller.signal },
    ).done;
    await promptStarted;

    // Explicit user cancellation (not HOST_EXIT) before disposal must stay non-resumable.
    controller.abort(new Error('user cancelled'));
    const disposing = rt.dispose!();
    finishPrompt();
    const [, resumeResult] = await Promise.all([first, queuedResume]);
    await disposing;

    expect(resumeResult).toMatchObject({ ok: false, kind: 'aborted' });
    const persisted = readRunArtifacts(artifactsDir).find((r) => r.runId === 'cancelled-resume');
    expect(persisted?.status).toBe('aborted');
    expect(persisted?.interrupted).toBeUndefined();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('does not leak parent history when a resumed fork is pre-aborted before prompting', async () => {
    const dispose = vi.fn(async () => {});
    const sessionFile = path.join(artifactsDir, 'fork-resume.jsonl');
    fs.writeFileSync(sessionFile, '{}\n');
    bindPiSdk({
      getAgentDir: () => artifactsDir,
      SettingsManager: { inMemory: () => ({}) },
      DefaultResourceLoader: class {
        async reload() {}
        getExtensions() {
          return undefined;
        }
      },
      SessionManager: { open: () => ({ getSessionFile: () => sessionFile }) },
      ModelRuntime: { create: async () => ({ dispose }) },
      createAgentSession: async () => ({
        session: {
          agent: { state: {} },
          messages: [
            {
              role: 'assistant',
              content: [{ type: 'text', text: 'parent history answer' }],
              usage: { input: 200, output: 80, cacheRead: 0, cacheWrite: 0, cost: { total: 0.9 } },
              stopReason: 'stop',
            },
          ],
          subscribe: () => () => {},
          prompt: async () => {},
          abort: async () => {},
          dispose: () => {},
        },
      }),
    } as unknown as PiSdk);

    const controller = new AbortController();
    controller.abort(HOST_EXIT);
    const rt = createSubagentRuntime({ namespace: 'sdk-fork-preabort', artifactsDir });
    const res = await rt.resumeDetached(
      {
        runId: 'fork-preabort',
        namespace: 'sdk-fork-preabort',
        status: 'aborted',
        interrupted: true,
        promptPreview: 'forked',
        startedAt: Date.now(),
        sessionFile,
        resume: {
          prompt: 'forked',
          fork: true,
          parentSession: path.join(artifactsDir, 'parent.jsonl'),
          cwd: artifactsDir,
        },
      },
      { signal: controller.signal },
    ).done;
    expect(res).toMatchObject({
      ok: false,
      kind: 'aborted',
      text: '',
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    });
    await rt.dispose!();
    expect(dispose).toHaveBeenCalledOnce();
  });
});
