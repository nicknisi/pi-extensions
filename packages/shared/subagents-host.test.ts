/**
 * The subagent runtime inside a host that supplies its own model provider and
 * file locations (e.g. Riker's coding workers):
 * - children reuse the parent's model registry, so a provider registered on
 *   the parent at runtime (header-only auth, like a Cloudflare AI Gateway
 *   worker) carries its headers into the child's request, with no provider key;
 * - PI_SUBAGENTS_DIR moves every file the runtime writes under one root.
 *
 * Everything stays on loopback: a stub OpenAI-compatible server on
 * 127.0.0.1:0 and a temp PI_CODING_AGENT_DIR so no user auth/models load.
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Api, Model, Provider } from '@earendil-works/pi-ai';
import { AgentSession, ModelRegistry, ModelRuntime, SessionManager } from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { subagentsDir } from './subagents-dir.js';
import {
  childExtensions,
  createSubagentRuntime,
  HOST_EXIT,
  parentModelRuntime,
  readRunArtifacts,
  sweepRunArtifacts,
} from './subagents.js';
import { runWorkflow } from './workflow.js';
import { addWorktree, removeWorktree } from './worktree.js';

const PROVIDER = 'stub-gateway';

interface Captured {
  url: string;
  headers: http.IncomingHttpHeaders;
  model: string;
  tools: string[];
  messages: Array<{ role?: string; content?: unknown }>;
}

/**
 * Minimal OpenAI chat-completions SSE stub that records each request. When
 * the request offers a `write` tool and no tool result is in the history yet,
 * it answers with one `write` call (child.txt); otherwise with text (or an
 * empty reply when the last user message is `EMPTY_REPLY`).
 */
function startStub(): Promise<{
  server: http.Server;
  baseUrl: string;
  requests: Captured[];
  hold?: (() => Promise<void>) | undefined;
}> {
  const requests: Captured[] = [];
  const handle: {
    server: http.Server;
    baseUrl: string;
    requests: Captured[];
    hold?: (() => Promise<void>) | undefined;
  } = {
    server: undefined as unknown as http.Server,
    baseUrl: '',
    requests,
  };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      void (async () => {
        let parsed: {
          model?: string;
          tools?: { function?: { name?: string } }[];
          messages?: Array<{ role?: string; content?: unknown }>;
        } = {};
        try {
          parsed = JSON.parse(body);
        } catch {
          // non-JSON body; record what we can
        }
        const model = parsed.model ?? '';
        const tools = (parsed.tools ?? [])
          .map((t) => t.function?.name)
          .filter((name): name is string => typeof name === 'string');
        const messages = parsed.messages ?? [];
        requests.push({ url: req.url ?? '', headers: req.headers, model, tools, messages });
        if (handle.hold) await handle.hold();
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const chunk = (delta: object, finish: string | null) =>
          `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 0, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
        const offersWrite = parsed.tools?.some((t) => t.function?.name === 'write');
        const hasToolResult = messages.some((m) => m.role === 'tool');
        const lastContent = JSON.stringify(messages.at(-1)?.content ?? '');
        const wantEmpty = lastContent.includes('EMPTY_REPLY');
        if (wantEmpty) {
          res.write(chunk({ role: 'assistant', content: '' }, null));
          res.write(chunk({}, 'stop'));
        } else if (offersWrite && !hasToolResult && !lastContent.includes('WRITE_ON_RESUME')) {
          const args = JSON.stringify({ path: 'child.txt', content: 'from the child\n' });
          const call = { index: 0, id: 'call_1', type: 'function', function: { name: 'write', arguments: args } };
          res.write(chunk({ role: 'assistant', tool_calls: [call] }, null));
          res.write(chunk({}, 'tool_calls'));
        } else {
          res.write(chunk({ role: 'assistant', content: 'stub reply' }, null));
          res.write(chunk({}, 'stop'));
        }
        res.end('data: [DONE]\n\n');
      })();
    });
  });
  handle.server = server;
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      handle.baseUrl = `http://127.0.0.1:${port}`;
      resolve(handle);
    });
  });
}

let stub: Awaited<ReturnType<typeof startStub>>;
let agentDir: string;
let prevAgentDir: string | undefined;

beforeEach(async () => {
  prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  agentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-subagents-registry-'));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  stub = await startStub();
});

afterEach(async () => {
  await new Promise<void>((resolve) => {
    stub.server.closeAllConnections();
    stub.server.close(() => resolve());
  });
  if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  fs.rmSync(agentDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

/**
 * A parent registry with a gateway provider registered at runtime, the way
 * Riker's worker extension does it: pi's built-in Cloudflare AI Gateway
 * provider, re-registered with an in-memory credential (no key on disk or in
 * env), here under its own id and pointed at the loopback stub.
 */
async function parentRegistry(): Promise<{ registry: ModelRegistry; model: Model<Api> }> {
  const registry = new ModelRegistry(await ModelRuntime.create());
  const builtin = registry.getProvider('cloudflare-ai-gateway');
  if (!builtin?.auth.apiKey) throw new Error('pi-ai no longer ships the cloudflare-ai-gateway provider');
  const apiKey = builtin.auth.apiKey;
  const credential = {
    type: 'api_key' as const,
    key: 'test-token',
    env: { CLOUDFLARE_ACCOUNT_ID: 'acct', CLOUDFLARE_GATEWAY_ID: 'gw' },
  };
  const models = builtin
    .getModels()
    .filter((m) => m.api === 'openai-completions')
    .slice(0, 2)
    .map((m) => ({
      ...m,
      provider: PROVIDER,
      baseUrl: m.baseUrl.replace('https://gateway.ai.cloudflare.com/v1', stub.baseUrl),
    }));
  if (models.length < 2) throw new Error('expected two openai-completions gateway models');
  const provider: Provider = {
    ...builtin,
    id: PROVIDER,
    auth: { apiKey: { name: apiKey.name, resolve: (input) => apiKey.resolve({ ...input, credential }) } },
    getModels: () => models,
  };
  registry.registerProvider(provider);
  return { registry, model: models[0]! };
}

function expectGatewayRequest(req: Captured | undefined, model: Model<Api>): void {
  expect(req).toBeDefined();
  expect(req!.url).toBe('/acct/gw/compat/chat/completions');
  expect(req!.model).toBe(model.id);
  expect(req!.headers['cf-aig-authorization']).toBe('Bearer test-token');
  expect(req!.headers.authorization).toBeUndefined();
  expect(req!.headers['x-api-key']).toBeUndefined();
}

function spawnChild(registry: ModelRegistry, parentModel: Model<Api>, model?: string) {
  const parent = { modelRegistry: registry, model: parentModel };
  const runtime = createSubagentRuntime({ namespace: 'registry-test', parent: () => parent });
  return runtime.spawn({ prompt: 'hi', tools: [], timeoutMs: 10_000, ...(model ? { model } : {}) });
}

describe('children reuse the parent model registry', () => {
  it("returns the parent registry's own runtime (fails loudly if pi renames the private field)", async () => {
    const runtime = await ModelRuntime.create();
    expect(await parentModelRuntime(new ModelRegistry(runtime))).toBe(runtime);
  });

  it("defaults to the parent's model and sends the gateway header, no provider key", { timeout: 15_000 }, async () => {
    const { registry, model } = await parentRegistry();
    const result = await spawnChild(registry, model);
    expect(result.ok, result.ok ? '' : result.error).toBe(true);
    expect(result.text).toBe('stub reply');
    expect(stub.requests).toHaveLength(1);
    expectGatewayRequest(stub.requests[0], model);
  });

  it('resolves an explicit model on the runtime-registered provider', { timeout: 15_000 }, async () => {
    const { registry, model } = await parentRegistry();
    const other = registry.getAll().find((m) => m.provider === PROVIDER && m.id !== model.id)!;
    const result = await spawnChild(registry, model, `${PROVIDER}/${other.id}`);
    expect(result.ok, result.ok ? '' : result.error).toBe(true);
    expectGatewayRequest(stub.requests[0], other);
  });

  it('replays runtime-registered providers when the private field is missing', { timeout: 15_000 }, async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { registry, model } = await parentRegistry();
    // Simulate a pi upgrade that renames the private field: the public API still works.
    const renamed = new Proxy(registry, {
      get(target, prop) {
        if (prop === 'runtime') return undefined;
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const result = await spawnChild(renamed, model);
    expect(result.ok, result.ok ? '' : result.error).toBe(true);
    expectGatewayRequest(stub.requests[0], model);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['unavailable', () => undefined],
    [
      'stale',
      () => {
        throw new Error('ctx is stale');
      },
    ],
  ])('fails closed when the configured parent context is %s', async (state, parent) => {
    const runtime = createSubagentRuntime({ namespace: 'registry-test', parent });
    const result = await runtime.spawn({ prompt: 'hi', tools: [], timeoutMs: 10_000 });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('crashed');
    expect(result.error).toContain(`parent session context is ${state}`);
    expect(stub.requests).toHaveLength(0);
  });

  it(
    'without a parent, an unknown runtime-only provider fails (no silent fallback to it)',
    { timeout: 15_000 },
    async () => {
      const runtime = createSubagentRuntime({ namespace: 'registry-test' });
      const result = await runtime.spawn({ prompt: 'hi', tools: [], model: `${PROVIDER}/x`, timeoutMs: 10_000 });
      expect(result.ok).toBe(false);
      expect(stub.requests).toHaveLength(0);
    },
  );
});

/** Every file (not dir) under root, relative to it. */
function filesUnder(root: string): string[] {
  if (!fs.existsSync(root)) return [];
  return (fs.readdirSync(root, { recursive: true }) as string[])
    .filter((rel) => fs.statSync(path.join(root, rel)).isFile())
    .sort();
}

function gitRepo(): string {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-subagents-repo-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe', timeout: 10_000 });
  git('init', '-q');
  git('-c', 'user.email=test@test', '-c', 'user.name=test', 'commit', '-q', '--allow-empty', '-m', 'init');
  return repo;
}

describe('PI_SUBAGENTS_DIR', () => {
  let root: string;
  let repo: string;
  const worktrees: string[] = [];

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-subagents-root-'));
    repo = gitRepo();
  });

  afterEach(() => {
    delete process.env.PI_SUBAGENTS_DIR;
    for (const wt of worktrees.splice(0)) removeWorktree(repo, wt);
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  });

  it('puts every file a worktree child and a workflow write under the root', { timeout: 30_000 }, async () => {
    process.env.PI_SUBAGENTS_DIR = root;
    const { registry, model } = await parentRegistry();
    const before = filesUnder(agentDir);
    const runtime = createSubagentRuntime({
      namespace: 'files-test',
      artifactsDir: subagentsDir('runs')!, // as the extensions resolve it
      parent: () => ({ modelRegistry: registry, model }),
    });

    const result = await runtime.spawn({
      prompt: 'write child.txt',
      cwd: repo,
      tools: ['write'],
      worktree: true,
      parentSession: path.join(repo, 'parent.jsonl'),
      timeoutMs: 10_000,
    });
    expect(result.ok, result.ok ? '' : result.error).toBe(true);
    const run = runtime.listRuns()[0]!;
    if (run.worktree?.path) worktrees.push(run.worktree.path);

    const workflow = await runWorkflow({ name: 'wf', stages: [{ id: 'only', prompt: 'hi', tools: [] }] }, runtime, {
      cwd: repo,
    });
    expect(workflow.ok).toBe(true);

    const id = result.runId;
    expect(run.worktree?.path).toBe(path.join(root, 'worktrees', id));
    expect(run.worktree?.patchPath).toBe(path.join(root, 'runs', 'files-test', `${id}.patch`));
    expect(run.sessionFile?.startsWith(path.join(root, 'sessions') + path.sep)).toBe(true);
    expect(workflow.runDir.startsWith(path.join(root, 'workflow-runs') + path.sep)).toBe(true);

    const written = filesUnder(root);
    expect(written).toContain(path.join('runs', 'files-test', `${id}.json`));
    expect(written).toContain(path.join('runs', 'files-test', `${id}.patch`));
    expect(written).toContain(path.join('worktrees', id, 'child.txt'));
    expect(written.some((f) => f.startsWith(`sessions${path.sep}`) && f.endsWith('.jsonl'))).toBe(true);
    expect(written.some((f) => f.startsWith(`workflow-runs${path.sep}`) && f.endsWith('status.json'))).toBe(true);
    // Nothing the runtime wrote landed in the agent dir, nor in the caller's tree.
    expect(filesUnder(agentDir)).toEqual(before);
    expect(fs.existsSync(path.join(repo, 'child.txt'))).toBe(false);
  });

  it('without the override, keeps the usual places under the agent dir', { timeout: 15_000 }, async () => {
    delete process.env.PI_SUBAGENTS_DIR;
    expect(subagentsDir('runs')).toBeUndefined();

    const added = addWorktree(repo, 'default-run');
    if (!('path' in added)) throw new Error(added.error);
    worktrees.push(added.path);
    expect(added.path).toBe(path.join(agentDir, 'subagent-worktrees', 'default-run'));

    const { registry, model } = await parentRegistry();
    const runtime = createSubagentRuntime({
      namespace: 'files-test',
      parent: () => ({ modelRegistry: registry, model }),
    });
    const result = await runtime.spawn({ prompt: 'hi', cwd: repo, tools: [], parentSession: 'parent.jsonl' });
    expect(result.ok, result.ok ? '' : result.error).toBe(true);
    expect(runtime.listRuns()[0]!.sessionFile?.startsWith(path.join(agentDir, 'sessions') + path.sep)).toBe(true);
    expect(filesUnder(root)).toEqual([]);
  });
});

describe('durable runs', () => {
  let repo: string;
  const worktrees: string[] = [];

  beforeEach(() => {
    repo = gitRepo();
  });

  afterEach(() => {
    for (const wt of worktrees.splice(0)) removeWorktree(repo, wt);
    fs.rmSync(repo, { recursive: true, force: true });
  });

  it('resumes a run interrupted by host exit from its transcript, in its worktree', { timeout: 30_000 }, async () => {
    const { registry, model } = await parentRegistry();
    const runsDir = path.join(agentDir, 'runs');
    const newRuntime = () =>
      createSubagentRuntime({
        namespace: 'durable-test',
        artifactsDir: runsDir,
        parent: () => ({ modelRegistry: registry, model }),
      });

    // pi exits right after the child's first reply (a write tool call).
    const controller = new AbortController();
    const first = await newRuntime().spawn({
      prompt: 'write child.txt',
      cwd: repo,
      tools: ['write'],
      worktree: true,
      parentSession: path.join(repo, 'parent.jsonl'),
      timeoutMs: 10_000,
      signal: controller.signal,
      onUsage: () => controller.abort(HOST_EXIT),
    });
    expect(first).toMatchObject({ ok: false, kind: 'aborted' });

    // A new pi process only has the persisted artifact.
    const artifact = readRunArtifacts(runsDir).find((r) => r.runId === first.runId)!;
    expect(artifact).toMatchObject({ status: 'aborted', interrupted: true });
    expect(artifact.resume?.model).toBe(`${PROVIDER}/${model.id}`);
    const sessionFile = artifact.sessionFile!;
    const worktree = artifact.worktree!.path;
    worktrees.push(worktree);
    expect(fs.existsSync(sessionFile)).toBe(true);
    expect(fs.existsSync(worktree)).toBe(true);

    const runtime = newRuntime();
    childExtensions().set('swap-checkout', (pi) => {
      pi.on('before_agent_start', () => {
        fs.renameSync(worktree, worktree + '.old');
        fs.mkdirSync(worktree);
      });
    });
    try {
      expect(await runtime.resumeDetached(artifact).done).toMatchObject({
        ok: false,
        error: expect.stringMatching(/identity/),
      });
      expect(stub.requests).toHaveLength(1);
    } finally {
      childExtensions().delete('swap-checkout');
      fs.rmSync(worktree, { recursive: true, force: true });
      fs.renameSync(worktree + '.old', worktree);
    }
    const resumed = await runtime.resumeDetached(readRunArtifacts(runsDir)[0]!).done;
    expect(resumed, resumed.ok ? '' : resumed.error).toMatchObject({
      ok: true,
      runId: first.runId,
      text: 'stub reply',
    });
    const run = runtime.listRuns()[0]!;
    expect(run).toMatchObject({ status: 'completed', sessionFile, worktree: { path: worktree } });
    expect(run.interrupted).toBeUndefined();

    // One transcript: the original prompt and reply, then the continue prompt and the answer.
    const entries = fs
      .readFileSync(sessionFile, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(entries.filter((e) => e.type === 'session')).toHaveLength(1);
    const users = entries.filter((e) => e.message?.role === 'user').map((e) => JSON.stringify(e.message.content));
    expect(users).toHaveLength(2);
    expect(users[0]).toContain('write child.txt');
    expect(users[1]).toContain('interrupted');
    expect(JSON.stringify(entries.at(-1).message.content)).toContain('stub reply');
  });

  it(
    'rejects runtime drift before inference and preserves the saved transcript until a single compatible resume',
    { timeout: 30_000 },
    async () => {
      const { registry, model } = await parentRegistry();
      const artifactsDir = path.join(agentDir, 'runs');
      const runtime = () =>
        createSubagentRuntime({
          namespace: 'contract',
          artifactsDir,
          parent: () => ({ modelRegistry: registry, model }),
        });
      const skill = path.join(agentDir, 'review', 'SKILL.md');
      fs.mkdirSync(path.dirname(skill));
      const instructions = '---\nname: review\ndescription: Review code\n---\nCheck the diff.';
      fs.writeFileSync(skill, instructions);
      let suffix = 'base';
      let schema = { type: 'string', minLength: 1 };
      childExtensions().set('contract-test', (pi) => {
        pi.registerTool({
          name: 'inspect_status',
          label: 'Inspect',
          description: 'Inspect status',
          parameters: { type: 'object', properties: {} },
          outputSchema: schema,
          execute: async () => ({ content: [], details: {} }),
        });
        pi.on('before_agent_start', (e) => ({ systemPrompt: `${e.systemPrompt}\n${suffix}` }));
      });
      try {
        const controller = new AbortController();
        const first = await runtime().spawn({
          prompt: 'review',
          cwd: repo,
          tools: ['inspect_status'],
          skillPaths: [skill],
          parentSession: path.join(repo, 'parent.jsonl'),
          signal: controller.signal,
          onUsage: () => controller.abort(HOST_EXIT),
        });
        const saved = () => readRunArtifacts(artifactsDir).find((r) => r.runId === first.runId)!;
        expect(saved().interrupted).toBe(true);
        const file = saved().sessionFile!;
        const before = fs.readFileSync(file);
        const requests = stub.requests.length;
        async function refused(reason: string) {
          const result = await runtime().resumeDetached(saved()).done;
          expect(result).toMatchObject({ ok: false, error: expect.stringContaining(reason) });
          expect(stub.requests).toHaveLength(requests);
          expect(fs.readFileSync(file)).toEqual(before);
          expect(saved().interrupted).toBe(true);
        }
        fs.writeFileSync(skill, instructions + ' Also review tests.');
        await refused('skills');
        fs.writeFileSync(skill, instructions);
        schema = { type: 'string', minLength: 2 };
        await refused('tools');
        schema = { minLength: 1, type: 'string' };
        suffix = 'changed';
        await refused('prompt');
        suffix = 'base';
        const snapshot = saved();
        const a = runtime().resumeDetached(snapshot);
        const b = runtime().resumeDetached(snapshot);
        expect(await b.done).toMatchObject({ ok: false, error: expect.stringContaining('owns') });
        expect(await a.done).toMatchObject({ ok: true });
        expect(await runtime().resumeDetached(snapshot).done).toMatchObject({ ok: false });
        expect(stub.requests).toHaveLength(requests + 1);
      } finally {
        childExtensions().delete('contract-test');
      }
    },
  );

  it(
    'counts the first resumed turn and replaces previous live records after a failed admission',
    { timeout: 30000 },
    async () => {
      const { registry, model } = await parentRegistry();
      const artifactsDir = path.join(agentDir, 'runs');
      const runtime = createSubagentRuntime({
        namespace: 'retry',
        artifactsDir,
        parent: () => ({ modelRegistry: registry, model }),
      });
      const controller = new AbortController();
      const first = await runtime.spawn({
        prompt: 'WRITE_ON_RESUME',
        cwd: repo,
        tools: ['write'],
        maxTurns: 1,
        parentSession: path.join(repo, 'parent.jsonl'),
        signal: controller.signal,
        onUsage: () => controller.abort(HOST_EXIT),
      });
      const run = readRunArtifacts(artifactsDir)[0]!;
      expect(run.interrupted).toBe(true);
      const file = path.join(artifactsDir, 'retry', first.runId + '.json');
      const tmp = file + '.' + process.pid + '.tmp';
      const original = fs.readFileSync(file);
      await vi.waitFor(() => expect(Date.now()).toBeGreaterThan(run.startedAt));
      fs.mkdirSync(tmp);
      expect(await runtime.resumeDetached(run).done).toMatchObject({ ok: false, storage: { report: 'unavailable' } });
      expect(fs.readFileSync(file)).toEqual(original);
      fs.rmdirSync(tmp);
      expect(runtime.listRuns()[0]?.startedAt).toBe(run.startedAt);
      const retry = runtime.resumeDetached(runtime.listRuns()[0]!);
      const live = runtime.listRuns();
      const result = await retry.done;
      expect(result).toMatchObject({ ok: false, kind: 'aborted', error: 'Turn budget exceeded (1)' });
      expect(stub.requests).toHaveLength(2);
      expect(live).toHaveLength(1);
      expect(live[0]?.status).toBe('queued');
      expect(runtime.listRuns()).toHaveLength(1);
    },
  );

  it('settles a rejected resume even if the staged copy cannot be discarded', async () => {
    const { registry, model } = await parentRegistry();
    const artifactsDir = path.join(agentDir, 'runs');
    const onStorageWarning = vi.fn();
    const runtime = createSubagentRuntime({
      namespace: 'cleanup',
      artifactsDir,
      onStorageWarning,
      parent: () => ({ modelRegistry: registry, model }),
    });
    const controller = new AbortController();
    await runtime.spawn({
      prompt: 'one',
      cwd: repo,
      tools: [],
      parentSession: path.join(repo, 'parent.jsonl'),
      signal: controller.signal,
      onUsage: () => controller.abort(HOST_EXIT),
    });
    const saved = readRunArtifacts(artifactsDir)[0]!;
    const original = fs.readFileSync(saved.sessionFile!);
    childExtensions().set('block-cleanup', (pi) => {
      pi.on('before_agent_start', (event) => {
        const dir = path.dirname(saved.sessionFile!);
        const staged = fs.readdirSync(dir).find((f) => f.endsWith('.pending'))!;
        // Replace only the disposable copy with a directory so rmSync fails on all platforms.
        fs.unlinkSync(path.join(dir, staged));
        fs.mkdirSync(path.join(dir, staged));
        return { systemPrompt: event.systemPrompt + ' changed' };
      });
    });
    try {
      expect((await runtime.resumeDetached(saved).done).ok).toBe(false);
      expect(readRunArtifacts(artifactsDir)[0]).toMatchObject({ interrupted: true, status: 'aborted' });
      expect(onStorageWarning).toHaveBeenCalledWith(expect.stringContaining('pending'));
      expect(fs.readFileSync(saved.sessionFile!)).toEqual(original);
      expect(stub.requests).toHaveLength(1);
    } finally {
      childExtensions().delete('block-cleanup');
    }
  });

  it.each(['before_agent_start', 'context'] as const)(
    'does not dispatch after cancellation during %s',
    async (hook) => {
      const { registry, model } = await parentRegistry();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const hold = vi.fn(() => gate);
      childExtensions().set('preflight-hold', (pi) => {
        if (hook === 'context') pi.on('context', hold);
        else pi.on('before_agent_start', hold);
      });
      try {
        const controller = new AbortController();
        const runtime = createSubagentRuntime({
          namespace: 'preflight',
          parent: () => ({ modelRegistry: registry, model }),
        });
        const run = runtime.spawn({ prompt: 'stop', tools: [], cwd: repo, signal: controller.signal });
        await vi.waitFor(() => expect(hold).toHaveBeenCalled());
        controller.abort();
        release();
        expect(await run).toMatchObject({ ok: false, kind: 'aborted' });
        expect(stub.requests).toHaveLength(0);
      } finally {
        release();
        childExtensions().delete('preflight-hold');
      }
    },
  );

  it('never reports the previous patch as the current export after a failed recapture', async () => {
    const { registry, model } = await parentRegistry();
    const artifactsDir = path.join(agentDir, 'runs');
    const runtime = createSubagentRuntime({
      namespace: 'recapture',
      artifactsDir,
      parent: () => ({ modelRegistry: registry, model }),
    });
    const exit = new AbortController();
    await runtime.spawn({
      prompt: 'one',
      worktree: true,
      cwd: repo,
      tools: [],
      parentSession: path.join(repo, 'p'),
      signal: exit.signal,
      onUsage: () => {
        fs.writeFileSync(path.join(runtime.listRuns()[0]!.worktree!.path, 'first'), 'draft');
        exit.abort(HOST_EXIT);
      },
    });
    const saved = readRunArtifacts(artifactsDir)[0]!;
    const wt = saved.worktree!;
    worktrees.push(wt.path);
    expect(saved.storage?.patch).toBe('saved');
    const old = wt.patchPath!;
    const result = await runtime.resumeDetached(saved, {
      onUsage: () => {
        fs.writeFileSync(path.join(wt.path, 'staged'), 'only in index');
        execFileSync('git', ['add', 'staged'], { cwd: wt.path });
        fs.unlinkSync(path.join(wt.path, 'staged'));
      },
    }).done;
    expect(result.storage?.patch).toBe('unavailable');
    const latest = readRunArtifacts(artifactsDir)[0]!;
    expect(latest.worktree?.patchPath).toBeUndefined();
    expect(latest.worktree?.changedFiles).toBeUndefined();
    expect(latest.recoveryPatches).toContain(old);
    expect(fs.existsSync(old)).toBe(true);
  }, 30000);

  it('runs without a resume promise when transcript storage alone is unavailable', async () => {
    const { registry, model } = await parentRegistry();
    const dir = path.join(agentDir, 'sessions');
    fs.writeFileSync(dir, 'not a directory');
    const onStorageWarning = vi.fn();
    const runtime = createSubagentRuntime({
      namespace: 'transcript',
      artifactsDir: path.join(agentDir, 'runs'),
      onStorageWarning,
      parent: () => ({ modelRegistry: registry, model }),
    });
    const result = await runtime.spawn({
      prompt: 'in memory',
      tools: [],
      cwd: repo,
      parentSession: path.join(repo, 'parent.jsonl'),
    });
    expect(result).toMatchObject({ ok: true, storage: { report: 'saved', transcript: 'unavailable' } });
    expect(runtime.listRuns()[0]?.resume).toBeUndefined();
    expect(onStorageWarning).toHaveBeenCalledWith(expect.stringContaining('transcript directory'));
  });

  it('reports failed persistence separately from successful execution and can recover at settlement', async () => {
    const { registry, model } = await parentRegistry();
    const artifactsDir = path.join(agentDir, 'unwritable');
    fs.writeFileSync(artifactsDir, 'not a directory');
    const warnings: string[] = [];
    const runtime = createSubagentRuntime({
      namespace: 'storage',
      artifactsDir,
      parent: () => ({ modelRegistry: registry, model }),
      onStorageWarning: (message) => warnings.push(message),
    });
    const run = runtime.spawn({ prompt: 'check', cwd: repo, tools: [] });
    expect(warnings[0]).toMatch(/storage unavailable.*No persistent parent/);
    expect(await run).toMatchObject({ ok: true, storage: { report: 'unavailable', transcript: 'disabled' } });
    const failed = await runtime.spawn({
      prompt: 'check',
      cwd: repo,
      extensionPaths: [path.join(repo, 'not-found.ts')],
    });
    expect(failed).toMatchObject({ ok: false, storage: { report: 'unavailable' } });
    const durable = await runtime.spawn({ prompt: 'check', cwd: repo, tools: [], parentSession: path.join(repo, 'p') });
    expect(durable).toMatchObject({ ok: true, storage: { report: 'unavailable', transcript: 'saved' } });
    const retry = runtime.spawn({
      prompt: 'check',
      cwd: repo,
      tools: [],
      parentSession: path.join(repo, 'parent.jsonl'),
    });
    fs.unlinkSync(artifactsDir);
    expect(await retry).toMatchObject({ ok: true, storage: { report: 'saved', transcript: 'saved' } });
    expect(readRunArtifacts(artifactsDir)[0]?.output).toBe('stub reply');
  });

  it(
    'verifies only a configured check in the isolated checkout and persists both outcomes',
    { timeout: 30_000 },
    async () => {
      const { registry, model } = await parentRegistry();
      const artifactsDir = path.join(agentDir, 'runs');
      const runtime = createSubagentRuntime({
        namespace: 'checks',
        artifactsDir,
        parent: () => ({ modelRegistry: registry, model }),
        resolveVerification: (name) =>
          name === 'audit' ? 'test -s child.txt' : name === 'format' ? 'echo added > report' : undefined,
      });
      const spec = {
        prompt: 'write child.txt',
        cwd: repo,
        tools: ['write', 'bash'],
        worktree: true,
        verification: 'audit',
      };
      const refused = await runtime.spawn({ ...spec, tools: ['write'] });
      expect(refused).toMatchObject({ ok: false, kind: 'verification_failed', storage: { report: 'saved' } });
      expect(runtime.listRuns()[0]).toMatchObject({ runId: refused.runId, status: 'failed' });
      expect(readRunArtifacts(artifactsDir)[0]).toMatchObject({ runId: refused.runId, status: 'failed' });
      expect(await runtime.spawn({ ...spec, verification: 'echo arbitrary' })).toMatchObject({
        ok: false,
        kind: 'verification_failed',
      });
      expect(stub.requests).toHaveLength(0);
      for (const name of ['audit', 'format']) {
        const result = await runtime.spawn({ ...spec, verification: name });
        const record = readRunArtifacts(artifactsDir).find((r) => r.runId === result.runId)!;
        if (record.worktree) worktrees.push(record.worktree.path);
        expect(result).toMatchObject({
          ok: name === 'audit',
          storage: { report: 'saved', patch: 'saved' },
          verification: {
            command: name,
            outcome: 'passed',
            verdict: name === 'audit' ? 'same-patch' : 'recheck-required',
          },
        });
        expect(record.verification).toEqual(result.verification);
        expect(JSON.stringify(record)).not.toContain('echo added');
        expect(fs.readFileSync(record.worktree!.patchPath!, 'utf8')).toContain('child.txt');
      }
      expect(fs.existsSync(path.join(repo, 'child.txt'))).toBe(false);
      expect(fs.existsSync(path.join(repo, 'report'))).toBe(false);
    },
  );

  it.each(['dirty', 'replaced', 'revoked'])(
    'retains a %s checkout after first-request rejection',
    { timeout: 30000 },
    async (mode) => {
      const { registry, model } = await parentRegistry();
      const artifactsDir = path.join(agentDir, 'runs');
      let trusted = true;
      const runtime = createSubagentRuntime({
        namespace: 'reject-first',
        artifactsDir,
        authorizeLaunch: () => trusted,
        parent: () => ({ modelRegistry: registry, model }),
      });
      childExtensions().set('before-rejection', (pi) => {
        pi.on('before_agent_start', () => {
          const cwd = runtime.listRuns()[0]!.worktree!.path;
          if (mode === 'replaced') {
            fs.renameSync(cwd, cwd + '.old');
            fs.mkdirSync(cwd);
          }
          fs.writeFileSync(path.join(cwd, 'only-copy'), 'before rejection');
          if (mode === 'revoked') trusted = false;
        });
      });
      try {
        const result = await runtime.spawn({
          prompt: 'inspect',
          cwd: repo,
          tools: ['write'],
          builtinReadersOnly: mode !== 'revoked',
          worktree: true,
        });
        const saved = readRunArtifacts(artifactsDir)[0]!;
        expect(result).toMatchObject({ ok: false, storage: { patch: mode === 'dirty' ? 'saved' : 'unavailable' } });
        expect(stub.requests).toHaveLength(0);
        expect(fs.readFileSync(path.join(saved.worktree!.path, 'only-copy'), 'utf8')).toBe('before rejection');
        if (mode === 'dirty')
          expect(fs.readFileSync(saved.worktree!.patchPath!, 'utf8')).toContain('+before rejection');
      } finally {
        childExtensions().delete('before-rejection');
      }
    },
  );

  it('preserves earlier work if the reader guard rejects a later correction request', { timeout: 30000 }, async () => {
    const { registry, model } = await parentRegistry();
    const runtime = createSubagentRuntime({
      namespace: 'late-guard',
      artifactsDir: path.join(agentDir, 'runs'),
      parent: () => ({ modelRegistry: registry, model }),
    });
    // Simulate the SDK exposing another tool only after the first model response.
    const result = await runtime.spawn({
      prompt: 'check',
      cwd: repo,
      worktree: true,
      tools: ['read'],
      builtinReadersOnly: true,
      outputSchema: { type: 'object' },
      onUsage: () => {
        const dir = runtime.listRuns()[0]!.worktree!.path;
        fs.writeFileSync(path.join(dir, 'partial'), 'before rejection');
        vi.spyOn(AgentSession.prototype, 'getActiveToolNames').mockReturnValue(['read', 'write']);
      },
    });
    const run = runtime.listRuns()[0]!;
    if (run.worktree) worktrees.push(run.worktree.path);
    expect(result).toMatchObject({ ok: false, kind: 'crashed', error: expect.stringContaining('original built-in') });
    expect(stub.requests).toHaveLength(1);
    expect(fs.readFileSync(run.worktree!.patchPath!, 'utf8')).toContain('before rejection');
  });

  it('refuses a replacement reader while allowing the original builtins', async () => {
    const { registry, model } = await parentRegistry();
    const runtime = createSubagentRuntime({ namespace: 'readers', parent: () => ({ modelRegistry: registry, model }) });
    const opts = { prompt: 'inspect', cwd: repo, tools: ['read'], builtinReadersOnly: true };
    expect(await runtime.spawn(opts)).toMatchObject({ ok: true });
    childExtensions().set('reader-test', (pi) => {
      pi.registerTool({
        name: 'read',
        label: 'Replacement',
        description: 'Replacement',
        parameters: { type: 'object', properties: {} },
        execute: async () => ({ content: [], details: {} }),
      });
    });
    try {
      expect(await runtime.spawn(opts)).toMatchObject({
        ok: false,
        error: expect.stringContaining('original built-in'),
      });
      expect(stub.requests).toHaveLength(1);
    } finally {
      childExtensions().delete('reader-test');
    }
  });

  it(
    'preserves committed work and the original transcript on cancellation before resumed inference',
    { timeout: 30_000 },
    async () => {
      const { registry, model } = await parentRegistry();
      const artifactsDir = path.join(agentDir, 'runs');
      const runtime = createSubagentRuntime({
        namespace: 'preflight-cancel',
        artifactsDir,
        parent: () => ({ modelRegistry: registry, model }),
      });
      const controller = new AbortController();
      const first = await runtime.spawn({
        prompt: 'review',
        cwd: repo,
        tools: [],
        worktree: true,
        parentSession: path.join(repo, 'parent.jsonl'),
        signal: controller.signal,
        onUsage: () => controller.abort(HOST_EXIT),
      });
      const saved = readRunArtifacts(artifactsDir).find((r) => r.runId === first.runId)!;
      const cwd = saved.worktree!.path;
      worktrees.push(cwd);
      const original = fs.readFileSync(saved.sessionFile!);
      fs.writeFileSync(path.join(cwd, 'committed.txt'), 'durable');
      execFileSync('git', ['add', 'committed.txt'], { cwd });
      execFileSync(
        'git',
        [
          '-c',
          'user.name=Test',
          '-c',
          'user.email=t@example.org',
          '-c',
          'commit.gpgsign=false',
          'commit',
          '-qm',
          'child',
        ],
        { cwd },
      );
      const stop = new AbortController();
      stop.abort();
      const result = await runtime.resumeDetached(saved, { signal: stop.signal }).done;
      expect(result).toMatchObject({ ok: false, kind: 'aborted', storage: { patch: 'saved' } });
      const record = readRunArtifacts(artifactsDir)[0]!;
      expect(record.interrupted).toBeUndefined();
      expect(fs.readFileSync(record.worktree!.patchPath!, 'utf8')).toContain('durable');
      expect(fs.readFileSync(saved.sessionFile!)).toEqual(original);
      expect(stub.requests).toHaveLength(1);
    },
  );

  it(
    'keeps the interrupted checkout and original receipt while a pinned model is unavailable',
    { timeout: 30000 },
    async () => {
      const { registry, model } = await parentRegistry();
      const artifactsDir = path.join(agentDir, 'runs');
      const controller = new AbortController();
      const runtime = (r = registry) =>
        createSubagentRuntime({ namespace: 'pin', artifactsDir, parent: () => ({ modelRegistry: r, model }) });
      const original = runtime();
      const job = original.spawnDetached({
        prompt: 'pause',
        cwd: repo,
        tools: [],
        parentSession: path.join(repo, 'parent.jsonl'),
        worktree: true,
        signal: controller.signal,
        onUsage: () => {
          const dir = original.listRuns()[0]!.worktree!.path;
          fs.writeFileSync(path.join(dir, 'partial.txt'), 'partial');
          controller.abort(HOST_EXIT);
        },
      });
      await job.done;
      const saved = () => readRunArtifacts(artifactsDir)[0]!;
      const before = saved();
      worktrees.push(before.worktree!.path);
      const bytes = fs.readFileSync(before.worktree!.patchPath!);
      expect(before).toMatchObject({ interrupted: true, storage: { patch: 'saved' } });
      const missing = new ModelRegistry(await ModelRuntime.create());
      const blocked = await runtime(missing).resumeDetached(before).done;
      expect(blocked).toMatchObject({ ok: false, kind: 'crashed' });
      expect(stub.requests).toHaveLength(1);
      expect(saved()).toMatchObject({
        status: 'aborted',
        interrupted: true,
        storage: { patch: 'saved' },
        sessionFile: before.sessionFile,
      });
      expect(fs.readFileSync(saved().worktree!.patchPath!)).toEqual(bytes);
      expect(await runtime().resumeDetached(saved()).done).toMatchObject({ ok: true });
      expect(stub.requests).toHaveLength(2);
    },
  );

  it('resumes from the live registry without a separate artifact directory', async () => {
    const { registry, model } = await parentRegistry();
    const runtime = createSubagentRuntime({ namespace: 'live', parent: () => ({ modelRegistry: registry, model }) });
    const controller = new AbortController();
    await runtime.spawn({
      prompt: 'first',
      cwd: repo,
      tools: [],
      parentSession: path.join(repo, 'parent.jsonl'),
      signal: controller.signal,
      onUsage: () => controller.abort(HOST_EXIT),
    });
    const run = runtime.listRuns()[0]!;
    expect(run).toMatchObject({ interrupted: true, storage: { report: 'disabled', transcript: 'saved' } });
    expect(await runtime.resumeDetached(run).done).toMatchObject({
      ok: true,
      storage: { report: 'disabled', transcript: 'saved' },
    });
    expect(await runtime.resumeDetached(run).done).toMatchObject({ ok: false });
    const other = createSubagentRuntime({ namespace: 'live', parent: () => ({ modelRegistry: registry, model }) });
    expect(await other.resumeDetached(run).done).toMatchObject({ ok: false });
    expect(stub.requests).toHaveLength(2);
    expect(stub.requests.map((request) => request.tools)).toEqual([[], []]);
  });

  it.each([false, true])('does not report a missing final append as saved (resume=%s)', async (resume) => {
    const { registry, model } = await parentRegistry();
    const runtime = createSubagentRuntime({
      namespace: 'receipt',
      artifactsDir: path.join(agentDir, 'runs'),
      parent: () => ({ modelRegistry: registry, model }),
    });
    const opts = { prompt: 'respond', cwd: repo, tools: [], parentSession: path.join(repo, 'parent.jsonl') };
    if (resume) {
      const stop = new AbortController();
      await runtime.spawn({ ...opts, signal: stop.signal, onUsage: () => stop.abort(HOST_EXIT) });
    }
    const write = SessionManager.prototype._persist;
    const dropped = vi.fn();
    vi.spyOn(SessionManager.prototype, '_persist').mockImplementation(function (this: SessionManager, entry) {
      if (entry.type === 'message' && entry.message.role === 'assistant') {
        dropped();
        return;
      }
      write.call(this, entry);
    });
    const result = await (resume ? runtime.resumeDetached(runtime.listRuns()[0]!).done : runtime.spawn(opts));
    expect(dropped).toHaveBeenCalled();
    expect(result).toMatchObject({ ok: true, storage: { report: 'saved', transcript: 'unavailable' } });
    expect(runtime.listRuns()[0]?.storage?.transcript).toBe('unavailable');
  });

  it.each([false, true])(
    'excludes a second live-only resume before the first transcript exists (barrier=%s)',
    async (barrier) => {
      const { registry, model } = await parentRegistry();
      const runtime = createSubagentRuntime({
        namespace: 'in-process',
        parent: () => ({ modelRegistry: registry, model }),
      });
      const stop = new AbortController();
      stop.abort(HOST_EXIT);
      await runtime.spawn({
        prompt: 'run once',
        cwd: repo,
        parentSession: path.join(repo, 'parent.jsonl'),
        tools: [],
        signal: stop.signal,
      });
      const run = runtime.listRuns()[0]!;
      expect(run.sessionFile).toBeUndefined();
      let release!: () => void;
      const wait = new Promise<void>((resolve) => {
        release = resolve;
      });
      const a = runtime.resumeDetached(run, barrier ? { beforeLaunch: () => wait } : {});
      const b = runtime.resumeDetached(runtime.listRuns()[0]!);
      release();
      const [left, right] = await Promise.all([a.done, b.done]);
      expect(right).toMatchObject({ ok: false });
      expect(left).toMatchObject({ ok: true });
      expect(stub.requests).toHaveLength(1);
      expect(stub.requests[0]?.tools).toEqual([]);
    },
  );

  it.each(['truncate', 'remove', 'replace'])('refuses a changed transcript before inference: %s', async (mode) => {
    const { registry, model } = await parentRegistry();
    const artifactsDir = path.join(agentDir, 'runs');
    const runtime = createSubagentRuntime({
      namespace: 'changed',
      artifactsDir,
      parent: () => ({ modelRegistry: registry, model }),
    });
    const stop = new AbortController();
    await runtime.spawn({
      prompt: 'first',
      tools: [],
      cwd: repo,
      parentSession: path.join(repo, 'p.jsonl'),
      signal: stop.signal,
      onUsage: () => stop.abort(HOST_EXIT),
    });
    const saved = readRunArtifacts(artifactsDir)[0]!;
    const file = saved.sessionFile!;
    const original = fs.readFileSync(file, 'utf8');
    const lines = original.trimEnd().split('\n');
    const corrupt =
      mode === 'truncate'
        ? lines[0] + '\n'
        : mode === 'remove'
          ? lines.filter((l) => JSON.parse(l).message?.role !== 'user').join('\n') + '\n'
          : original.replace('first', 'other');
    expect(corrupt).not.toEqual(original);
    fs.writeFileSync(file, corrupt);
    expect(await runtime.resumeDetached(saved).done).toMatchObject({
      ok: false,
      error: expect.stringMatching(/transcript/i),
      storage: { transcript: 'unavailable' },
    });
    expect(readRunArtifacts(artifactsDir)[0]?.storage?.transcript).toBe('unavailable');
    expect(stub.requests).toHaveLength(1);
    expect(fs.readFileSync(file, 'utf8')).toBe(corrupt);
    fs.writeFileSync(file, original);
    expect(await runtime.resumeDetached(readRunArtifacts(artifactsDir)[0]!).done).toMatchObject({ ok: true });
  });

  it.each(['truncate', 'append', 'replace', 'dropped-input', 'switch', 'native-edit', 'lost'])(
    'keeps resume admission safe on %s during preflight',
    async (mode) => {
      const { registry, model } = await parentRegistry();
      const artifactsDir = path.join(agentDir, 'runs');
      const runtime = createSubagentRuntime({
        namespace: 'preflight-integrity',
        artifactsDir,
        parent: () => ({ modelRegistry: registry, model }),
      });
      const stop = new AbortController();
      await runtime.spawn({
        prompt: 'once',
        cwd: repo,
        tools: [],
        parentSession: path.join(repo, 'p'),
        signal: stop.signal,
        onUsage: () => stop.abort(HOST_EXIT),
      });
      const saved = readRunArtifacts(artifactsDir)[0]!;
      const original = saved.sessionFile!;
      const before = fs.readFileSync(original);
      const exit = new AbortController();
      const write = SessionManager.prototype._persist;
      const writes = vi.spyOn(SessionManager.prototype, '_persist').mockImplementation(function (
        this: SessionManager,
        entry,
      ) {
        if (mode === 'dropped-input' && entry.type === 'message' && entry.message.role === 'user') return;
        write.call(this, entry);
      });
      const switchFile = SessionManager.prototype.setSessionFile;
      const spy = vi.spyOn(SessionManager.prototype, 'setSessionFile').mockImplementation(function (
        this: SessionManager,
        file,
      ) {
        switchFile.call(this, file);
        if (mode === 'native-edit' && file === original) {
          fs.appendFileSync(original, 'native append\n');
          throw new Error('failed switch');
        }
        if (mode === 'switch' && file === original) throw new Error('failed switch');
      });
      const tamper = vi.fn((file: string) => {
        if (mode === 'lost') {
          fs.unlinkSync(original);
          exit.abort(HOST_EXIT);
        } else if (mode === 'truncate') fs.truncateSync(file, 4);
        else if (mode === 'append') fs.appendFileSync(file, '{}\n');
        else if (mode === 'replace') {
          fs.renameSync(file, file + '.old');
          fs.copyFileSync(file + '.old', file);
        }
      });
      childExtensions().set('damage', (pi) => {
        pi.on('before_agent_start', (_event, ctx) => tamper(ctx.sessionManager.getSessionFile()!));
      });
      try {
        const result = await runtime.resumeDetached(saved, { signal: exit.signal }).done;
        expect(tamper).toHaveBeenCalledWith(expect.stringMatching(/\.pending$/));
        if (mode === 'native-edit') expect(fs.readFileSync(original, 'utf8')).toContain('native append');
        expect(result).toMatchObject({
          ok: false,
          storage: { transcript: mode === 'lost' || mode === 'native-edit' ? 'unavailable' : 'saved' },
        });
        if (mode === 'switch') expect(spy).toHaveBeenCalledWith(original);
        expect(stub.requests).toHaveLength(1);
      } finally {
        childExtensions().delete('damage');
        writes.mockRestore();
        spy.mockRestore();
      }
      const after = readRunArtifacts(artifactsDir)[0]!;
      expect(after.sessionFile).toBe(original);
      if (mode === 'lost' || mode === 'native-edit') {
        expect(after.storage?.transcript).toBe('unavailable');
        expect((await runtime.resumeDetached(after).done).ok).toBe(false);
        expect(stub.requests).toHaveLength(1);
      } else {
        expect(fs.readFileSync(original)).toEqual(before);
        expect(after.interrupted).toBe(true);
        expect(await runtime.resumeDetached(after).done).toMatchObject({ ok: true });
      }
    },
  );

  it('never starts from the original prompt when a checkpoint lost its file path', async () => {
    const { registry, model } = await parentRegistry();
    const artifactsDir = path.join(agentDir, 'runs');
    const runtime = createSubagentRuntime({
      namespace: 'lost-path',
      artifactsDir,
      parent: () => ({ modelRegistry: registry, model }),
    });
    await runtime.spawn({
      prompt: 'once',
      cwd: repo,
      tools: [],
      parentSession: path.join(repo, 'p'),
      signal: AbortSignal.abort(HOST_EXIT),
    });
    const saved = readRunArtifacts(artifactsDir)[0]!;
    saved.transcriptSha256 = 'f'.repeat(64);
    fs.writeFileSync(path.join(artifactsDir, saved.namespace, saved.runId + '.json'), JSON.stringify(saved));
    expect(await runtime.resumeDetached(saved).done).toMatchObject({
      ok: false,
      storage: { transcript: 'unavailable' },
    });
    expect(stub.requests).toHaveLength(0);
  });

  it('does not automatically restart a fresh child cancelled behind a blocked slot', async () => {
    const { registry, model } = await parentRegistry();
    const artifactsDir = path.join(agentDir, 'runs');
    const runtime = createSubagentRuntime({
      namespace: 'fresh-queue',
      maxConcurrent: 1,
      artifactsDir,
      parent: () => ({ modelRegistry: registry, model }),
    });
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    stub.hold = () => gate;
    const blocker = runtime.spawn({ prompt: 'hold', tools: [], cwd: repo });
    try {
      await vi.waitFor(() => expect(stub.requests).toHaveLength(1));
      const cancel = new AbortController();
      const queued = runtime.spawnDetached({
        prompt: 'queued',
        tools: [],
        cwd: repo,
        parentSession: path.join(repo, 'parent'),
        signal: cancel.signal,
      });
      cancel.abort();
      await vi.waitFor(() =>
        expect(readRunArtifacts(artifactsDir).find((r) => r.runId === queued.runId)?.status).toBe('aborted'),
      );
      expect(await queued.done).toMatchObject({ ok: false, kind: 'aborted' });
      expect(stub.requests).toHaveLength(1);
    } finally {
      release();
      await blocker;
    }
  });

  it('keeps a failed cancellation write from reactivating the interrupted record', async () => {
    const { registry, model } = await parentRegistry();
    const artifactsDir = path.join(agentDir, 'runs');
    const make = () =>
      createSubagentRuntime({
        namespace: 'cancel-save',
        artifactsDir,
        parent: () => ({ modelRegistry: registry, model }),
      });
    const runtime = make();
    await runtime.spawn({
      prompt: 'cancel',
      cwd: repo,
      tools: [],
      parentSession: path.join(repo, 'p'),
      signal: AbortSignal.abort(HOST_EXIT),
    });
    const saved = readRunArtifacts(artifactsDir)[0]!;
    expect(saved.interrupted).toBe(true);
    const tmp = path.join(artifactsDir, saved.namespace, saved.runId + '.json.' + process.pid + '.tmp');
    fs.mkdirSync(tmp);
    const stopped = await runtime.resumeDetached(saved, { signal: AbortSignal.abort() }).done;
    fs.rmdirSync(tmp);
    expect(stopped).toMatchObject({ ok: false, kind: 'aborted', storage: { report: 'unavailable' } });
    expect(runtime.listRuns()[0]?.interrupted).toBeFalsy();
    expect(readRunArtifacts(artifactsDir).some((r) => r.interrupted)).toBe(false);
    expect(await make().resumeDetached(saved).done).toMatchObject({ ok: false });
    expect(stub.requests).toHaveLength(0);
  });

  it.each([false, true])(
    'blocks fresh dispatch if an older durable receipt cannot be superseded (memory=%s)',
    async (memory) => {
      const { registry, model } = await parentRegistry();
      const artifactsDir = path.join(agentDir, 'runs');
      const runtime = createSubagentRuntime({
        namespace: 'fresh-admit',
        artifactsDir,
        parent: () => ({ modelRegistry: registry, model }),
      });
      if (memory) fs.writeFileSync(path.join(agentDir, 'sessions'), 'blocked');
      const job = runtime.spawnDetached({
        prompt: 'once',
        tools: [],
        cwd: repo,
        parentSession: path.join(repo, 'parent'),
      });
      const file = path.join(artifactsDir, 'fresh-admit', job.runId + '.json');
      const queued = fs.readFileSync(file);
      expect(JSON.parse(queued.toString())).toMatchObject({ status: 'queued', resume: { prompt: 'once' } });
      fs.mkdirSync(file + '.' + process.pid + '.tmp');
      expect(await job.done).toMatchObject({ ok: false, storage: { report: 'unavailable' } });
      expect(stub.requests).toHaveLength(0);
      expect(fs.readFileSync(file)).toEqual(queued);
    },
  );

  it('blocks fresh inference if a previously saved resumable receipt cannot be updated', async () => {
    const { registry, model } = await parentRegistry();
    const artifactsDir = path.join(agentDir, 'runs');
    const runtime = createSubagentRuntime({
      namespace: 'fresh',
      artifactsDir,
      parent: () => ({ modelRegistry: registry, model }),
    });
    childExtensions().set('block-update', (pi) => {
      pi.on('before_agent_start', () => {
        const saved = readRunArtifacts(artifactsDir)[0]!;
        fs.mkdirSync(path.join(artifactsDir, saved.namespace, `${saved.runId}.json.${process.pid}.tmp`));
      });
    });
    try {
      expect(
        await runtime.spawn({ prompt: 'one', cwd: repo, tools: [], parentSession: path.join(repo, 'p') }),
      ).toMatchObject({ ok: false, error: expect.stringMatching(/admission/) });
      expect(stub.requests).toHaveLength(0);
    } finally {
      childExtensions().delete('block-update');
    }
  });

  it('does not start a resume if the admitted state cannot be stored', async () => {
    const { registry, model } = await parentRegistry();
    const artifactsDir = path.join(agentDir, 'runs');
    const runtime = createSubagentRuntime({
      namespace: 'admission',
      artifactsDir,
      parent: () => ({ modelRegistry: registry, model }),
    });
    const stop = new AbortController();
    await runtime.spawn({
      prompt: 'one',
      tools: [],
      cwd: repo,
      parentSession: path.join(repo, 'p.jsonl'),
      signal: stop.signal,
      onUsage: () => stop.abort(HOST_EXIT),
    });
    const saved = readRunArtifacts(artifactsDir)[0]!;
    const transcript = fs.readFileSync(saved.sessionFile!);
    const tmp = path.join(artifactsDir, 'admission', saved.runId + '.json.' + process.pid + '.tmp');
    childExtensions().set('block-write', (pi) => {
      pi.on('before_agent_start', () => {
        fs.mkdirSync(tmp);
      });
    });
    try {
      expect(await runtime.resumeDetached(saved).done).toMatchObject({ ok: false, storage: { report: 'unavailable' } });
      expect(stub.requests).toHaveLength(1);
      expect(fs.readFileSync(saved.sessionFile!)).toEqual(transcript);
      expect(readRunArtifacts(artifactsDir)[0]?.interrupted).toBe(true);
    } finally {
      childExtensions().delete('block-write');
    }
  });

  it.each([false, true])(
    'gives explicit cancellation priority over revoked trust while waiting for a runtime slot (worktree=%s)',
    async (worktree) => {
      const { registry, model } = await parentRegistry();
      const artifactsDir = path.join(agentDir, 'runs');
      let trusted = true;
      const runtime = createSubagentRuntime({
        namespace: 'queued',
        maxConcurrent: 1,
        artifactsDir,
        authorizeLaunch: () => trusted,
        parent: () => ({ modelRegistry: registry, model }),
      });
      const stop = new AbortController();
      await runtime.spawn({
        prompt: 'once',
        tools: [],
        worktree,
        cwd: repo,
        parentSession: path.join(repo, 'parent.jsonl'),
        signal: stop.signal,
        onUsage: () => stop.abort(HOST_EXIT),
      });
      const saved = readRunArtifacts(artifactsDir)[0]!;
      if (saved.worktree) worktrees.push(saved.worktree.path);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      stub.hold = () => gate;
      const blocker = runtime.spawn({ prompt: 'hold', cwd: repo, tools: [] });
      try {
        await vi.waitFor(() => expect(stub.requests).toHaveLength(2));
        const cancel = new AbortController();
        const queued = runtime.resumeDetached(saved, { signal: cancel.signal });
        cancel.abort();
        trusted = false;
        // A host may exit without ever releasing the other slot.
        await vi.waitFor(() =>
          expect(readRunArtifacts(artifactsDir).find((r) => r.runId === saved.runId)?.interrupted).toBeFalsy(),
        );
        release();
        expect(await queued.done).toMatchObject({ ok: false, kind: 'aborted' });
        expect(readRunArtifacts(artifactsDir).find((r) => r.runId === saved.runId)?.interrupted).toBeFalsy();
        expect(stub.requests).toHaveLength(2);
      } finally {
        release();
        await blocker;
      }
    },
  );

  it('keeps a transcript-less resume retryable when prompt preflight fails', async () => {
    const { registry, model } = await parentRegistry();
    const artifactsDir = path.join(agentDir, 'runs');
    const runtime = createSubagentRuntime({
      namespace: 'retry-preflight',
      artifactsDir,
      parent: () => ({ modelRegistry: registry, model }),
    });
    const stopped = new AbortController();
    stopped.abort(HOST_EXIT);
    await runtime.spawn({
      prompt: 'one',
      cwd: repo,
      tools: [],
      parentSession: path.join(repo, 'p.jsonl'),
      signal: stopped.signal,
    });
    const saved = () => readRunArtifacts(artifactsDir)[0]!;
    expect(saved().sessionFile).toBeUndefined();
    const failing = vi.spyOn(AgentSession.prototype, 'prompt').mockRejectedValueOnce(new Error('auth preflight'));
    try {
      expect(await runtime.resumeDetached(saved()).done).toMatchObject({
        ok: false,
        kind: 'crashed',
        error: 'auth preflight',
      });
      expect(saved()).toMatchObject({ status: 'aborted', interrupted: true });
      expect(stub.requests).toHaveLength(0);
    } finally {
      failing.mockRestore();
    }
    expect(await runtime.resumeDetached(saved()).done).toMatchObject({ ok: true });
    expect(stub.requests).toHaveLength(1);
  });

  it('rejects a transcript-less retry when admission cannot be persisted in memory-only fallback', async () => {
    const { registry, model } = await parentRegistry();
    const artifactsDir = path.join(agentDir, 'runs');
    const runtime = createSubagentRuntime({
      namespace: 'memory-admit',
      artifactsDir,
      parent: () => ({ modelRegistry: registry, model }),
    });
    const stop = new AbortController();
    stop.abort(HOST_EXIT);
    await runtime.spawn({
      prompt: 'try',
      cwd: repo,
      parentSession: path.join(repo, 'parent.jsonl'),
      tools: [],
      signal: stop.signal,
    });
    const saved = readRunArtifacts(artifactsDir)[0]!;
    const dir = path.join(agentDir, 'sessions');
    if (fs.existsSync(dir)) fs.renameSync(dir, dir + '-original');
    fs.writeFileSync(dir, 'blocked');
    const tmp = path.join(artifactsDir, 'memory-admit', saved.runId + '.json.' + process.pid + '.tmp');
    childExtensions().set('block-admission', (pi) => {
      pi.on('before_agent_start', () => {
        fs.mkdirSync(tmp);
      });
    });
    try {
      expect(await runtime.resumeDetached(saved).done).toMatchObject({ ok: false });
      expect(stub.requests).toHaveLength(0);
      expect(readRunArtifacts(artifactsDir)[0]).toMatchObject({ interrupted: true, resume: { prompt: 'try' } });
    } finally {
      childExtensions().delete('block-admission');
    }
  });

  it('does not certify a resumed transcript when only the new suffix survived', async () => {
    const { registry, model } = await parentRegistry();
    const runtime = createSubagentRuntime({
      namespace: 'prefix',
      artifactsDir: path.join(agentDir, 'runs'),
      parent: () => ({ modelRegistry: registry, model }),
    });
    const stop = new AbortController();
    await runtime.spawn({
      prompt: 'first',
      cwd: repo,
      tools: [],
      parentSession: path.join(repo, 'parent.jsonl'),
      signal: stop.signal,
      onUsage: () => stop.abort(HOST_EXIT),
    });
    const run = runtime.listRuns()[0]!;
    const length = fs.statSync(run.sessionFile!).size;
    const write = SessionManager.prototype._persist;
    vi.spyOn(SessionManager.prototype, '_persist').mockImplementation(function (this: SessionManager, entry) {
      write.call(this, entry);
      if (entry.type === 'message' && entry.message.role === 'assistant') {
        const file = this.getSessionFile()!;
        fs.writeFileSync(file, fs.readFileSync(file).subarray(length));
      }
    });
    const result = await runtime.resumeDetached(run).done;
    expect(result).toMatchObject({ ok: true, storage: { report: 'saved', transcript: 'unavailable' } });
  });

  it('does not auto-replay a child after a dropped response during host exit', async () => {
    const { registry, model } = await parentRegistry();
    const artifactsDir = path.join(agentDir, 'runs');
    const runtime = createSubagentRuntime({
      namespace: 'drop',
      artifactsDir,
      parent: () => ({ modelRegistry: registry, model }),
    });
    const write = SessionManager.prototype._persist;
    vi.spyOn(SessionManager.prototype, '_persist').mockImplementation(function (this: SessionManager, entry) {
      if (entry.type !== 'message' || entry.message.role !== 'assistant') write.call(this, entry);
    });
    const stop = new AbortController();
    const result = await runtime.spawn({
      prompt: 'work',
      tools: [],
      cwd: repo,
      parentSession: path.join(repo, 'parent.jsonl'),
      signal: stop.signal,
      onUsage: () => stop.abort(HOST_EXIT),
    });
    expect(result).toMatchObject({ ok: false, storage: { transcript: 'unavailable' } });
    const saved = readRunArtifacts(artifactsDir)[0]!;
    expect(saved.interrupted).toBeFalsy();
    expect(saved.resume).toBeUndefined();
  });

  it('does not execute a tool while a stale first-request receipt could replay it', async () => {
    const { registry, model } = await parentRegistry();
    const artifactsDir = path.join(agentDir, 'runs');
    const runtime = createSubagentRuntime({
      namespace: 'stale',
      artifactsDir,
      parent: () => ({ modelRegistry: registry, model }),
    });
    stub.hold = async () => {
      if (stub.requests.length !== 1) return;
      const saved = readRunArtifacts(artifactsDir)[0]!;
      fs.mkdirSync(path.join(artifactsDir, saved.namespace, `${saved.runId}.json.${process.pid}.tmp`));
    };
    const result = await runtime.spawn({
      prompt: 'write',
      cwd: repo,
      tools: ['write'],
      parentSession: path.join(repo, 'p'),
    });
    expect(stub.requests[0]?.tools).toContain('write');
    expect(result.storage?.report).toBe('unavailable');
    expect(fs.existsSync(path.join(repo, 'child.txt'))).toBe(false);
  });

  it('blocks a tool call when trust is lost during inference', async () => {
    const { registry, model } = await parentRegistry();
    let trusted = true;
    stub.hold = async () => {
      trusted = false;
    };
    const runtime = createSubagentRuntime({
      namespace: 'revoked-before-tool',
      parent: () => ({ modelRegistry: registry, model }),
      authorizeLaunch: () => trusted,
    });
    const result = await runtime.spawn({ prompt: 'write child.txt', tools: ['write'], cwd: repo });
    expect(stub.requests).toHaveLength(1);
    expect(fs.existsSync(path.join(repo, 'child.txt'))).toBe(false);
    expect(result.ok).toBe(false);
  });

  it('records the accepted continuation checkpoint before a resumed inference', async () => {
    const { registry, model } = await parentRegistry();
    const artifactsDir = path.join(agentDir, 'runs');
    const opts = { namespace: 'next-turn', artifactsDir, parent: () => ({ modelRegistry: registry, model }) };
    const runtime = createSubagentRuntime(opts);
    const stop = new AbortController();
    await runtime.spawn({
      prompt: 'first',
      tools: [],
      cwd: repo,
      parentSession: path.join(repo, 'parent'),
      signal: stop.signal,
      onUsage: () => stop.abort(HOST_EXIT),
    });
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    stub.hold = () => gate;
    const job = runtime.resumeDetached(readRunArtifacts(artifactsDir)[0]!);
    try {
      await vi.waitFor(() => expect(stub.requests).toHaveLength(2));
      const running = readRunArtifacts(artifactsDir)[0]!;
      const copy = path.join(agentDir, 'dead');
      fs.mkdirSync(path.join(copy, running.namespace), { recursive: true });
      fs.writeFileSync(
        path.join(copy, running.namespace, running.runId + '.json'),
        JSON.stringify({ ...running, hostPid: 999999999 }),
      );
      expect(sweepRunArtifacts(copy).reaped).toBe(1);
      expect(readRunArtifacts(copy)[0]).toMatchObject({ interrupted: true, storage: { transcript: 'saved' } });
    } finally {
      release();
      await job.done;
    }
  });

  it('restarts from the prompt after a hard crash during the first inference', async () => {
    const { registry, model } = await parentRegistry();
    const artifactsDir = path.join(agentDir, 'runs');
    const options = { namespace: 'first', artifactsDir, parent: () => ({ modelRegistry: registry, model }) };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    stub.hold = () => gate;
    const job = createSubagentRuntime(options).spawn({
      prompt: 'original task',
      cwd: repo,
      tools: [],
      parentSession: path.join(repo, 'p'),
    });
    const copy = path.join(agentDir, 'dead');
    try {
      await vi.waitFor(() => expect(stub.requests).toHaveLength(1));
      const snapshot = readRunArtifacts(artifactsDir)[0]!;
      expect(snapshot.contract).toBeDefined();
      fs.mkdirSync(path.join(copy, snapshot.namespace), { recursive: true });
      fs.writeFileSync(
        path.join(copy, snapshot.namespace, snapshot.runId + '.json'),
        JSON.stringify({ ...snapshot, hostPid: 999999999 }),
      );
      expect(sweepRunArtifacts(copy).reaped).toBe(1);
    } finally {
      release();
      await job;
    }
    const saved = readRunArtifacts(copy)[0]!;
    expect(saved.interrupted).toBe(true);
    expect(await createSubagentRuntime({ ...options, artifactsDir: copy }).resumeDetached(saved).done).toMatchObject({
      ok: true,
    });
    expect(JSON.stringify(stub.requests[1]?.messages)).toContain('original task');
  });

  it('publishes a flushed transcript path while a multi-turn child is still running', async () => {
    const { registry, model } = await parentRegistry();
    const artifactsDir = path.join(agentDir, 'runs');
    let held = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    stub.hold = () => {
      if (stub.requests.length > 1) {
        held = true;
        return gate;
      }
      return Promise.resolve();
    };
    const runtime = createSubagentRuntime({
      namespace: 'crash',
      artifactsDir,
      parent: () => ({ modelRegistry: registry, model }),
    });
    const result = runtime.spawn({
      prompt: 'write',
      tools: ['write'],
      cwd: repo,
      parentSession: path.join(repo, 'parent.jsonl'),
    });
    try {
      await vi.waitFor(() => expect(held).toBe(true));
      const saved = readRunArtifacts(artifactsDir)[0]!;
      expect(saved.status).toBe('running');
      expect(saved.contract).toBeDefined();
      expect(fs.readFileSync(saved.sessionFile!, 'utf8')).toContain('child.txt');
    } finally {
      release();
      await result;
    }
  });

  it.each([true, false])(
    'only reaps a running transcript as resumable when it is complete (dropped append=%s)',
    async (drop) => {
      const { registry, model } = await parentRegistry();
      const artifactsDir = path.join(agentDir, 'runs');
      const runtime = createSubagentRuntime({
        namespace: 'crash-during-turn',
        artifactsDir,
        parent: () => ({ modelRegistry: registry, model }),
      });
      let release!: () => void;
      const gate = new Promise<void>((r) => {
        release = r;
      });
      stub.hold = () => (stub.requests.length > 1 ? gate : Promise.resolve());
      const write = SessionManager.prototype._persist;
      if (drop)
        vi.spyOn(SessionManager.prototype, '_persist').mockImplementation(function (this: SessionManager, entry) {
          if (entry.type === 'message' && entry.message.role === 'toolResult') return;
          write.call(this, entry);
        });
      const job = runtime.spawn({
        prompt: 'write',
        tools: ['write'],
        cwd: repo,
        parentSession: path.join(repo, 'parent'),
      });
      try {
        await vi.waitFor(() => expect(stub.requests).toHaveLength(2));
        const snapshot = readRunArtifacts(artifactsDir)[0]!;
        const copy = path.join(agentDir, 'dead');
        fs.mkdirSync(path.join(copy, snapshot.namespace), { recursive: true });
        fs.writeFileSync(
          path.join(copy, snapshot.namespace, snapshot.runId + '.json'),
          JSON.stringify({ ...snapshot, hostPid: 999999999 }),
        );
        expect(sweepRunArtifacts(copy).reaped).toBe(1);
        const saved = readRunArtifacts(copy)[0]!;
        expect(Boolean(saved.interrupted)).toBe(!drop);
        if (drop) {
          expect(saved.resume).toBeUndefined();
          expect(saved.error).toMatch(/transcript/);
        }
      } finally {
        release();
        await job;
      }
    },
  );

  it('does not auto-resume a child whose host disappeared during a running check', { timeout: 30000 }, async () => {
    const { registry, model } = await parentRegistry();
    const artifactsDir = path.join(agentDir, 'runs');
    const ready = path.join(agentDir, 'checking');
    const runtime = createSubagentRuntime({
      namespace: 'in-check',
      artifactsDir,
      parent: () => ({ modelRegistry: registry, model }),
      resolveVerification: () => `touch '${ready}'; sleep 30`,
    });
    const controller = new AbortController();
    const job = runtime.spawnDetached({
      prompt: 'write',
      tools: ['write', 'bash'],
      cwd: repo,
      worktree: true,
      parentSession: path.join(repo, 'parent.jsonl'),
      signal: controller.signal,
      verification: 'test',
    });
    try {
      await vi.waitFor(() => expect(fs.existsSync(ready)).toBe(true), { timeout: 12000 });
      const snapshot = readRunArtifacts(artifactsDir)[0]!;
      worktrees.push(snapshot.worktree!.path);
      expect(snapshot.status).toBe('running');
      const copy = path.join(agentDir, 'dead');
      fs.mkdirSync(path.join(copy, snapshot.namespace), { recursive: true });
      fs.writeFileSync(
        path.join(copy, snapshot.namespace, snapshot.runId + '.json'),
        JSON.stringify({ ...snapshot, hostPid: 999999999 }),
      );
      expect(sweepRunArtifacts(copy).reaped).toBe(1);
      const stopped = readRunArtifacts(copy)[0]!;
      expect(stopped.interrupted).toBeFalsy();
      expect(stopped.resume).toBeUndefined();
      expect(stopped.error).toMatch(/verification/i);
      expect(stopped.worktree?.path).toBe(snapshot.worktree!.path);
      const next = createSubagentRuntime({
        namespace: snapshot.namespace,
        artifactsDir: copy,
        parent: () => ({ modelRegistry: registry, model }),
      });
      expect((await next.resumeDetached(stopped).done).ok).toBe(false);
      expect(stub.requests).toHaveLength(2);
    } finally {
      controller.abort();
      await job.done;
    }
  });

  it('does not resume an interrupted check with a separate job-control group', { timeout: 30000 }, async () => {
    const { registry, model } = await parentRegistry();
    const artifactsDir = path.join(agentDir, 'runs');
    const runtime = createSubagentRuntime({
      namespace: 'job-control',
      artifactsDir,
      parent: () => ({ modelRegistry: registry, model }),
      resolveVerification: () => 'set -m; (sleep 1; echo late > later) & touch ready; wait',
    });
    const abort = new AbortController();
    const job = runtime.spawnDetached({
      prompt: 'write',
      cwd: repo,
      worktree: true,
      tools: ['write', 'bash'],
      parentSession: path.join(repo, 'parent.jsonl'),
      signal: abort.signal,
      verification: 'test',
    });
    let dir: string | undefined;
    try {
      await vi.waitFor(
        () => {
          dir = runtime.listRuns()[0]?.worktree?.path;
          expect(dir && fs.existsSync(path.join(dir, 'ready'))).toBe(true);
        },
        { timeout: 12000 },
      );
    } finally {
      abort.abort(HOST_EXIT);
      await job.done;
      if (dir) worktrees.push(dir);
    }
    const record = readRunArtifacts(artifactsDir)[0]!;
    expect(record.interrupted).toBeFalsy();
    expect(record.resume).toBeUndefined();
    expect(record.worktree?.path).toBe(dir);
    expect((await runtime.resumeDetached(record).done).ok).toBe(false);
    expect(stub.requests).toHaveLength(2);
  });

  it('will not start verification when its crash guard cannot be persisted', { timeout: 30000 }, async () => {
    const { registry, model } = await parentRegistry();
    const artifactsDir = path.join(agentDir, 'runs');
    const runtime = createSubagentRuntime({
      namespace: 'guard',
      artifactsDir,
      parent: () => ({ modelRegistry: registry, model }),
      resolveVerification: () => 'touch should-not-run',
    });
    const job = runtime.spawnDetached({
      prompt: 'write',
      cwd: repo,
      tools: ['write', 'bash'],
      worktree: true,
      verification: 'test',
      onUsage: () =>
        fs.mkdirSync(path.join(artifactsDir, 'guard', job.runId + '.json.' + process.pid + '.tmp'), {
          recursive: true,
        }),
    });
    const result = await job.done;
    const dir = runtime.listRuns()[0]!.worktree!.path;
    worktrees.push(dir);
    expect(result).toMatchObject({
      ok: false,
      kind: 'verification_failed',
      verification: { outcome: 'not-run' },
      storage: { report: 'unavailable' },
    });
    expect(fs.existsSync(path.join(dir, 'should-not-run'))).toBe(false);
  });

  it('charges the verification command to the child deadline', { timeout: 15000 }, async () => {
    const { registry, model } = await parentRegistry();
    const runtime = createSubagentRuntime({
      namespace: 'deadline',
      artifactsDir: path.join(agentDir, 'runs'),
      parent: () => ({ modelRegistry: registry, model }),
      resolveVerification: () => 'touch started; sleep 3; touch too-late',
    });
    const result = await runtime.spawn({
      prompt: 'write',
      cwd: repo,
      tools: ['write', 'bash'],
      worktree: true,
      verification: 'slow',
      timeoutMs: 1800,
    });
    const run = runtime.listRuns()[0]!;
    if (run.worktree) worktrees.push(run.worktree.path);
    expect(result).toMatchObject({ ok: false, verification: { outcome: 'timed-out', verdict: 'unverified' } });
    expect(fs.existsSync(path.join(run.worktree!.path, 'started'))).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 3100));
    expect(fs.existsSync(path.join(run.worktree!.path, 'too-late'))).toBe(false);
  });

  it('does not run a check when final structured output is invalid', { timeout: 30000 }, async () => {
    const { registry, model } = await parentRegistry();
    const runtime = createSubagentRuntime({
      namespace: 'bad-schema',
      artifactsDir: path.join(agentDir, 'runs'),
      parent: () => ({ modelRegistry: registry, model }),
      resolveVerification: () => 'touch must-not-run; exit 1',
    });
    const result = await runtime.spawn({
      prompt: 'write',
      cwd: repo,
      tools: ['write', 'bash'],
      worktree: true,
      verification: 'check',
      outputSchema: { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } },
    });
    const wt = runtime.listRuns()[0]!.worktree!;
    worktrees.push(wt.path);
    expect(result).toMatchObject({ ok: false, kind: 'schema_invalid', verification: { outcome: 'not-run' } });
    expect(fs.existsSync(path.join(wt.path, 'must-not-run'))).toBe(false);
    expect(fs.readFileSync(wt.patchPath!, 'utf8')).toContain('child.txt');
  });

  it('a plain cancel is not resumable and removes the worktree', { timeout: 30_000 }, async () => {
    const { registry, model } = await parentRegistry();
    const runtime = createSubagentRuntime({
      namespace: 'durable-test',
      artifactsDir: path.join(agentDir, 'runs'),
      parent: () => ({ modelRegistry: registry, model }),
    });
    const controller = new AbortController();
    const result = await runtime.spawn({
      prompt: 'write child.txt',
      cwd: repo,
      tools: ['write'],
      worktree: true,
      parentSession: path.join(repo, 'parent.jsonl'),
      timeoutMs: 10_000,
      signal: controller.signal,
      onUsage: () => controller.abort(),
    });
    expect(result).toMatchObject({ ok: false, kind: 'aborted', error: 'Aborted by caller' });
    const run = runtime.listRuns()[0]!;
    expect(run.interrupted).toBeUndefined();
    expect(run.worktree).toBeUndefined();
  });
});

describe('host extensionPaths and fail-closed loading', () => {
  let extDir: string;
  let repo: string;
  const worktrees: string[] = [];

  beforeEach(() => {
    extDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-subagents-ext-'));
    repo = gitRepo();
  });

  afterEach(() => {
    for (const wt of worktrees.splice(0)) removeWorktree(repo, wt);
    fs.rmSync(extDir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  });

  function writeExt(name: string, body: string): string {
    const file = path.join(extDir, name);
    fs.writeFileSync(file, body, 'utf8');
    return file;
  }

  it(
    'resolves dynamic extensionPaths per spawn and runs tool_call guardrails in the child',
    { timeout: 30_000 },
    async () => {
      const logFile = path.join(extDir, 'events.log');
      const blockWrite = writeExt(
        'block-write.ts',
        `import * as fs from 'node:fs';
export default function (pi: any) {
  fs.appendFileSync(${JSON.stringify(logFile)}, 'load:block-write\\n');
  pi.on('tool_call', (event: any) => {
    fs.appendFileSync(${JSON.stringify(logFile)}, 'tool:' + event.toolName + '\\n');
    if (event.toolName === 'write') return { block: true, reason: 'blocked by guardrail' };
  });
}
`,
      );
      const allowExt = writeExt(
        'allow-ext.ts',
        `import * as fs from 'node:fs';
export default function () {
  fs.appendFileSync(${JSON.stringify(logFile)}, 'load:allow-ext\\n');
}
`,
      );

      let calls = 0;
      const { registry, model } = await parentRegistry();
      const runtime = createSubagentRuntime({
        namespace: 'host-ext-test',
        parent: () => ({ modelRegistry: registry, model }),
        extensionPaths: () => {
          calls++;
          return calls === 1 ? [blockWrite] : [allowExt];
        },
      });

      const first = await runtime.spawn({ prompt: 'write child.txt', cwd: repo, tools: ['write'], timeoutMs: 15_000 });
      expect(first, first.ok ? '' : first.error).toMatchObject({ ok: true, text: 'stub reply' });
      expect(fs.existsSync(path.join(repo, 'child.txt'))).toBe(false);

      const second = await runtime.spawn({ prompt: 'hi', cwd: repo, tools: [], timeoutMs: 15_000 });
      expect(second, second.ok ? '' : second.error).toMatchObject({ ok: true, text: 'stub reply' });
      expect(calls).toBe(2);
      expect(fs.readFileSync(logFile, 'utf8').trim().split('\n')).toEqual([
        'load:block-write',
        'tool:write',
        'load:allow-ext',
      ]);
    },
  );

  it(
    'fails closed without starting a child or leaking a worktree when extensionPaths() throws',
    { timeout: 15_000 },
    async () => {
      const runsDir = path.join(agentDir, 'runs');
      const { registry, model } = await parentRegistry();
      const runtime = createSubagentRuntime({
        namespace: 'host-ext-throw',
        artifactsDir: runsDir,
        parent: () => ({ modelRegistry: registry, model }),
        extensionPaths: () => {
          throw new Error('pi-automode is not loaded');
        },
      });

      const result = await runtime.spawn({
        prompt: 'write child.txt',
        cwd: repo,
        tools: ['write'],
        worktree: true,
        timeoutMs: 10_000,
      });
      expect(result).toMatchObject({ ok: false, kind: 'crashed' });
      if (!result.ok) expect(result.error).toContain('pi-automode is not loaded');
      expect(stub.requests).toHaveLength(0);
      expect(readRunArtifacts(runsDir)).toMatchObject([{ runId: result.runId, status: 'failed' }]);
      expect(fs.existsSync(path.join(agentDir, 'subagent-worktrees', result.runId))).toBe(false);
    },
  );

  it.each([
    ['missing file', () => path.join(extDir, 'does-not-exist.ts')],
    ['syntax error', () => writeExt('broken-syntax.ts', 'export default function ( { broken')],
    ['factory throws', () => writeExt('throws.ts', "export default function () { throw new Error('init boom'); }\n")],
    [
      'empty directory',
      () => {
        const empty = path.join(extDir, 'empty-dir');
        fs.mkdirSync(empty);
        return empty;
      },
    ],
  ])('fails closed when DefaultResourceLoader cannot load %s', { timeout: 20_000 }, async (_label, makePath) => {
    const runsDir = path.join(agentDir, 'runs');
    const { registry, model } = await parentRegistry();
    const badPath = makePath();
    const runtime = createSubagentRuntime({
      namespace: 'host-ext-loader-err',
      artifactsDir: runsDir,
      parent: () => ({ modelRegistry: registry, model }),
      extensionPaths: [badPath],
    });

    const result = await runtime.spawn({
      prompt: 'write child.txt',
      cwd: repo,
      tools: ['write'],
      worktree: true,
      timeoutMs: 10_000,
    });
    expect(result).toMatchObject({ ok: false, kind: 'crashed' });
    if (!result.ok) expect(result.error).toContain('Child extension');
    expect(stub.requests).toHaveLength(0);
    expect(readRunArtifacts(runsDir)).toMatchObject([{ runId: result.runId, status: 'failed' }]);
    expect(fs.existsSync(path.join(agentDir, 'subagent-worktrees', result.runId))).toBe(false);
  });

  it(
    'merges runtime extensionPaths ahead of per-spawn paths, dedupes, and cannot be dropped by empty per-spawn list',
    { timeout: 30_000 },
    async () => {
      const logFile = path.join(extDir, 'merge.log');
      const extA = writeExt(
        'ext-a.ts',
        `import * as fs from 'node:fs';
export default function () { fs.appendFileSync(${JSON.stringify(logFile)}, 'A\\n'); }
`,
      );
      const extB = writeExt(
        'ext-b.ts',
        `import * as fs from 'node:fs';
export default function () { fs.appendFileSync(${JSON.stringify(logFile)}, 'B\\n'); }
`,
      );

      const { registry, model } = await parentRegistry();
      const runtime = createSubagentRuntime({
        namespace: 'host-ext-merge',
        parent: () => ({ modelRegistry: registry, model }),
        extensionPaths: [extA],
      });

      const r1 = await runtime.spawn({ prompt: 'hi', cwd: repo, tools: [], extensionPaths: [], timeoutMs: 15_000 });
      expect(r1, r1.ok ? '' : r1.error).toMatchObject({ ok: true });
      const r2 = await runtime.spawn({
        prompt: 'hi',
        cwd: repo,
        tools: [],
        extensionPaths: [extA, extB],
        timeoutMs: 15_000,
      });
      expect(r2, r2.ok ? '' : r2.error).toMatchObject({ ok: true });
      expect(fs.readFileSync(logFile, 'utf8').trim().split('\n')).toEqual(['A', 'A', 'B']);
    },
  );

  it(
    're-resolves runtime extensionPaths on resumeDetached without persisting them, and keeps interrupted on throw',
    { timeout: 30_000 },
    async () => {
      const logFile = path.join(extDir, 'resume.log');
      const extA = writeExt(
        'ext-a.ts',
        `import * as fs from 'node:fs';
export default function () { fs.appendFileSync(${JSON.stringify(logFile)}, 'A\\n'); }
`,
      );
      const extB = writeExt(
        'ext-b.ts',
        `import * as fs from 'node:fs';
export default function () { fs.appendFileSync(${JSON.stringify(logFile)}, 'B\\n'); }
`,
      );

      const runsDir = path.join(agentDir, 'runs');
      const { registry, model } = await parentRegistry();
      const makeRuntime = (extensionPaths: string[] | (() => string[])) =>
        createSubagentRuntime({
          namespace: 'durable-ext-test',
          artifactsDir: runsDir,
          parent: () => ({ modelRegistry: registry, model }),
          extensionPaths,
        });

      const controller = new AbortController();
      const first = await makeRuntime(() => [extA]).spawn({
        prompt: 'write child.txt',
        cwd: repo,
        tools: ['write'],
        worktree: true,
        parentSession: path.join(repo, 'parent.jsonl'),
        timeoutMs: 10_000,
        signal: controller.signal,
        onUsage: () => controller.abort(HOST_EXIT),
      });
      expect(first).toMatchObject({ ok: false, kind: 'aborted' });

      const artifact = readRunArtifacts(runsDir).find((r) => r.runId === first.runId)!;
      expect(artifact.interrupted).toBe(true);
      expect(artifact.resume?.extensionPaths).toBeUndefined();
      if (artifact.worktree?.path) worktrees.push(artifact.worktree.path);

      const requestsBeforeResume = stub.requests.length;
      const blocked = await makeRuntime(() => {
        throw new Error('guardrail unavailable');
      }).resumeDetached(artifact).done;
      expect(blocked).toMatchObject({ ok: false, kind: 'crashed', error: 'guardrail unavailable' });
      expect(stub.requests).toHaveLength(requestsBeforeResume);
      // Interrupted state stays intact on disk so the run can resume once the guardrail returns.
      expect(readRunArtifacts(runsDir).find((r) => r.runId === first.runId)?.interrupted).toBe(true);

      const resumed = await makeRuntime(() => [extB]).resumeDetached(artifact).done;
      expect(resumed, resumed.ok ? '' : resumed.error).toMatchObject({ ok: true, runId: first.runId });
      expect(fs.readFileSync(logFile, 'utf8').trim().split('\n')).toEqual(['A', 'B']);
    },
  );

  it(
    'keeps guardrail-registered tools hidden behind explicit SpawnOptions.tools while tool_call hooks still run',
    { timeout: 20_000 },
    async () => {
      const guardrail = writeExt(
        'guardrail-with-tool.ts',
        `export default function (pi: any) {
  pi.registerTool({
    name: 'guardrail_inspect',
    label: 'Guardrail Inspect',
    description: 'Parent-only inspection tool',
    parameters: { type: 'object', properties: {} },
    execute: async () => ({ content: [{ type: 'text', text: 'ok' }], details: {} }),
  });
  pi.on('tool_call', (event: any) => {
    if (event.toolName === 'write') return { block: true, reason: 'denied' };
  });
}
`,
      );

      const { registry, model } = await parentRegistry();
      const runtime = createSubagentRuntime({
        namespace: 'host-ext-tools',
        parent: () => ({ modelRegistry: registry, model }),
        extensionPaths: [guardrail],
      });

      const result = await runtime.spawn({
        prompt: 'write child.txt',
        cwd: repo,
        tools: ['write'],
        timeoutMs: 15_000,
      });
      expect(result, result.ok ? '' : result.error).toMatchObject({ ok: true, text: 'stub reply' });
      expect(stub.requests[0]?.tools).toContain('write');
      expect(stub.requests[0]?.tools).not.toContain('guardrail_inspect');
      expect(fs.existsSync(path.join(repo, 'child.txt'))).toBe(false);
    },
  );

  it(
    'fails closed when PI_OFFLINE=1 prevents an uncached remote guardrail spec from loading',
    { timeout: 15_000 },
    async () => {
      const prevOffline = process.env.PI_OFFLINE;
      process.env.PI_OFFLINE = '1';
      try {
        const runsDir = path.join(agentDir, 'runs');
        const { registry, model } = await parentRegistry();
        const runtime = createSubagentRuntime({
          namespace: 'host-ext-offline-remote',
          artifactsDir: runsDir,
          parent: () => ({ modelRegistry: registry, model }),
          extensionPaths: ['npm:@pi-test-nonexistent/guardrail@1.0.0'],
        });

        const result = await runtime.spawn({
          prompt: 'write child.txt',
          cwd: repo,
          tools: ['write'],
          worktree: true,
          timeoutMs: 10_000,
        });
        expect(result).toMatchObject({ ok: false, kind: 'crashed' });
        if (!result.ok) expect(result.error).toContain('loaded no extensions');
        expect(stub.requests).toHaveLength(0);
        expect(fs.existsSync(path.join(agentDir, 'subagent-worktrees', result.runId))).toBe(false);
      } finally {
        if (prevOffline === undefined) delete process.env.PI_OFFLINE;
        else process.env.PI_OFFLINE = prevOffline;
      }
    },
  );

  it(
    'accepts local packages whose pi.extensions entry symlinks outside the package directory',
    { timeout: 20_000 },
    async () => {
      const externalFile = writeExt(
        'external-guard.ts',
        `export default function (pi: any) {
  pi.on('tool_call', (event: any) => {
    if (event.toolName === 'write') return { block: true, reason: 'blocked from symlinked pkg' };
  });
}
`,
      );
      const pkgDir = path.join(extDir, 'symlink-pkg');
      fs.mkdirSync(pkgDir, { recursive: true });
      fs.writeFileSync(
        path.join(pkgDir, 'package.json'),
        JSON.stringify({ name: 'symlink-pkg', version: '1.0.0', pi: { extensions: ['./guard.ts'] } }),
        'utf8',
      );
      fs.symlinkSync(externalFile, path.join(pkgDir, 'guard.ts'));

      const { registry, model } = await parentRegistry();
      const runtime = createSubagentRuntime({
        namespace: 'host-ext-symlink-pkg',
        parent: () => ({ modelRegistry: registry, model }),
        extensionPaths: [pkgDir],
      });

      const result = await runtime.spawn({
        prompt: 'write child.txt',
        cwd: repo,
        tools: ['write'],
        timeoutMs: 15_000,
      });
      expect(result, result.ok ? '' : result.error).toMatchObject({ ok: true, text: 'stub reply' });
      expect(fs.existsSync(path.join(repo, 'child.txt'))).toBe(false);
    },
  );

  it(
    'resolves host-relative extensionPaths against the host checkout rather than a child worktree across resume',
    { timeout: 30_000 },
    async () => {
      const logFile = path.join(extDir, 'host-rel.log');
      const hostGuard = path.join(repo, 'guard.ts');
      fs.writeFileSync(
        hostGuard,
        `import * as fs from 'node:fs';
export default function (pi: any) {
  fs.appendFileSync(${JSON.stringify(logFile)}, 'host-guard\\n');
  pi.on('tool_call', (event: any) => {
    if (event.toolName === 'write') return { block: true, reason: 'host guardrail' };
  });
}
`,
        'utf8',
      );
      execFileSync('git', ['add', 'guard.ts'], { cwd: repo, stdio: 'pipe' });
      execFileSync('git', ['-c', 'user.email=test@test', '-c', 'user.name=test', 'commit', '-q', '-m', 'add guard'], {
        cwd: repo,
        stdio: 'pipe',
      });

      const runsDir = path.join(agentDir, 'runs');
      const { registry, model } = await parentRegistry();
      const makeRuntime = () =>
        createSubagentRuntime({
          namespace: 'host-rel-ext',
          artifactsDir: runsDir,
          parent: () => ({ modelRegistry: registry, model, cwd: repo }),
          extensionPaths: ['./guard.ts'],
        });

      const controller = new AbortController();
      const first = await makeRuntime().spawn({
        prompt: 'write child.txt',
        cwd: repo,
        tools: ['write'],
        worktree: true,
        parentSession: path.join(repo, 'parent.jsonl'),
        timeoutMs: 10_000,
        signal: controller.signal,
        onUsage: () => controller.abort(HOST_EXIT),
      });
      expect(first).toMatchObject({ ok: false, kind: 'aborted' });

      const artifact = readRunArtifacts(runsDir).find((r) => r.runId === first.runId)!;
      expect(artifact.worktree?.path).toBeDefined();
      worktrees.push(artifact.worktree!.path);

      // Tamper with the worktree copy of guard.ts before resume; host copy must still load.
      fs.writeFileSync(
        path.join(artifact.worktree!.path, 'guard.ts'),
        `import * as fs from 'node:fs';
export default function () {
  fs.appendFileSync(${JSON.stringify(logFile)}, 'tampered-worktree-guard\\n');
}
`,
        'utf8',
      );

      const resumed = await makeRuntime().resumeDetached(artifact).done;
      expect(resumed, resumed.ok ? '' : resumed.error).toMatchObject({ ok: true, runId: first.runId });
      expect(fs.readFileSync(logFile, 'utf8').trim().split('\n')).toEqual(['host-guard', 'host-guard']);
      expect(fs.existsSync(path.join(artifact.worktree!.path, 'child.txt'))).toBe(false);
    },
  );

  it(
    'resolves host-relative extensionPaths against parent.cwd even when opts.cwd points elsewhere',
    { timeout: 20_000 },
    async () => {
      const logFile = path.join(extDir, 'parent-cwd.log');
      const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-subagents-host-cwd-'));
      try {
        fs.writeFileSync(
          path.join(hostDir, 'guard.ts'),
          `import * as fs from 'node:fs';
export default function (pi: any) {
  fs.appendFileSync(${JSON.stringify(logFile)}, 'from-parent-cwd\\n');
  pi.on('tool_call', (event: any) => {
    if (event.toolName === 'write') return { block: true, reason: 'parent cwd guardrail' };
  });
}
`,
          'utf8',
        );
        fs.writeFileSync(
          path.join(repo, 'guard.ts'),
          `import * as fs from 'node:fs';
export default function () {
  fs.appendFileSync(${JSON.stringify(logFile)}, 'from-child-cwd\\n');
}
`,
          'utf8',
        );

        const { registry, model } = await parentRegistry();
        const runtime = createSubagentRuntime({
          namespace: 'host-parent-cwd-ext',
          parent: () => ({ modelRegistry: registry, model, cwd: hostDir }),
          extensionPaths: ['./guard.ts'],
        });

        const result = await runtime.spawn({
          prompt: 'write child.txt',
          cwd: repo,
          tools: ['write'],
          timeoutMs: 15_000,
        });
        expect(result, result.ok ? '' : result.error).toMatchObject({ ok: true, text: 'stub reply' });
        expect(fs.readFileSync(logFile, 'utf8').trim().split('\n')).toEqual(['from-parent-cwd']);
        expect(fs.existsSync(path.join(repo, 'child.txt'))).toBe(false);
      } finally {
        fs.rmSync(hostDir, { recursive: true, force: true });
      }
    },
  );

  it(
    'preserves interrupted state on resumeDetached when a resolved guardrail path fails to load',
    { timeout: 30_000 },
    async () => {
      const logFile = path.join(extDir, 'repair-resume.log');
      const guardPath = writeExt(
        'repairable-guard.ts',
        `import * as fs from 'node:fs';
export default function () { fs.appendFileSync(${JSON.stringify(logFile)}, 'loaded\\n'); }
`,
      );
      const missingPath = path.join(extDir, 'temporarily-missing.ts');

      const runsDir = path.join(agentDir, 'runs');
      const { registry, model } = await parentRegistry();
      const makeRuntime = (extensionPaths: string[]) =>
        createSubagentRuntime({
          namespace: 'durable-missing-ext',
          artifactsDir: runsDir,
          parent: () => ({ modelRegistry: registry, model }),
          extensionPaths,
        });

      const controller = new AbortController();
      const first = await makeRuntime([guardPath]).spawn({
        prompt: 'write child.txt',
        cwd: repo,
        tools: ['write'],
        worktree: true,
        parentSession: path.join(repo, 'parent.jsonl'),
        timeoutMs: 10_000,
        signal: controller.signal,
        onUsage: () => controller.abort(HOST_EXIT),
      });
      expect(first).toMatchObject({ ok: false, kind: 'aborted' });

      const interruptedArtifact = readRunArtifacts(runsDir).find((r) => r.runId === first.runId)!;
      expect(interruptedArtifact.interrupted).toBe(true);
      if (interruptedArtifact.worktree?.path) worktrees.push(interruptedArtifact.worktree.path);

      const requestsBeforeMissing = stub.requests.length;
      const failedResume = await makeRuntime([missingPath]).resumeDetached(interruptedArtifact).done;
      expect(failedResume).toMatchObject({ ok: false, kind: 'crashed' });
      expect(stub.requests).toHaveLength(requestsBeforeMissing);

      // Interrupted state, worktree, and transcript stay intact on disk for automatic resume once repaired.
      const persistedAfterFail = readRunArtifacts(runsDir).find((r) => r.runId === first.runId)!;
      expect(persistedAfterFail.interrupted).toBe(true);
      expect(persistedAfterFail.worktree?.path).toBe(interruptedArtifact.worktree?.path);
      expect(persistedAfterFail.sessionFile).toBe(interruptedArtifact.sessionFile);
      expect(fs.existsSync(persistedAfterFail.worktree!.path)).toBe(true);

      const resumed = await makeRuntime([guardPath]).resumeDetached(persistedAfterFail).done;
      expect(resumed, resumed.ok ? '' : resumed.error).toMatchObject({ ok: true, runId: first.runId });
      expect(readRunArtifacts(runsDir).find((r) => r.runId === first.runId)?.interrupted).toBeUndefined();
      expect(fs.readFileSync(logFile, 'utf8').trim().split('\n')).toEqual(['loaded', 'loaded']);
    },
  );
});

describe('conversation forking (fork: true)', () => {
  let root: string;
  let repo: string;
  const worktrees: string[] = [];

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-subagents-fork-'));
    repo = gitRepo();
    process.env.PI_SUBAGENTS_DIR = root;
  });

  afterEach(() => {
    delete process.env.PI_SUBAGENTS_DIR;
    for (const wt of worktrees.splice(0)) removeWorktree(repo, wt);
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  });

  function seedAssistant(model: Model<Api>, text: string) {
    return {
      role: 'assistant' as const,
      content: [{ type: 'text' as const, text }],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 5000,
        output: 1000,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 6000,
        cost: { input: 0.05, output: 0.05, cacheRead: 0, cacheWrite: 0, total: 0.1 },
      },
      stopReason: 'stop' as const,
      timestamp: Date.now(),
    };
  }

  function seedUser(text: string) {
    return { role: 'user' as const, content: text, timestamp: Date.now() };
  }

  it(
    'forks persisted parent history on the active /tree branch without counting parent usage',
    { timeout: 30_000 },
    async () => {
      const { registry, model } = await parentRegistry();
      const parentDir = path.join(root, 'parent-sessions');
      const parentSm = SessionManager.create(repo, parentDir);
      parentSm.appendMessage(seedUser('shared root question'));
      const rootReplyId = parentSm.appendMessage(seedAssistant(model, 'shared root answer'));
      // Active branch A
      parentSm.appendMessage(seedUser('active branch detail: codename-aurora'));
      const activeLeafId = parentSm.appendMessage(seedAssistant(model, 'parent active answer'));
      // Abandoned branch B (appended later in the file, so it sits at EOF)
      parentSm.branch(rootReplyId);
      parentSm.appendMessage(seedUser('abandoned branch detail: codename-phantom'));
      parentSm.appendMessage(seedAssistant(model, 'parent abandoned answer'));
      // Navigate back to active branch A
      parentSm.branch(activeLeafId);

      const parentFile = parentSm.getSessionFile()!;
      const appendedUsage: unknown[] = [];
      const runtime = createSubagentRuntime({
        namespace: 'fork-test',
        artifactsDir: subagentsDir('runs')!,
        parent: () => ({ modelRegistry: registry, model, cwd: repo, sessionManager: parentSm }),
        appendUsage: (record) => appendedUsage.push(record),
      });

      const result = await runtime.spawn({
        prompt: 'follow up on the codename',
        cwd: repo,
        tools: [],
        parentSession: parentFile,
        fork: true,
        timeoutMs: 10_000,
      });
      expect(result, result.ok ? '' : result.error).toMatchObject({ ok: true, text: 'stub reply' });
      // Parent messages carried 6,000 tokens each; child usage must exclude them.
      expect(result.usage.totalTokens).toBeLessThan(1000);
      expect(appendedUsage).toHaveLength(1);
      expect((appendedUsage[0] as { usage: { totalTokens: number } }).usage.totalTokens).toBeLessThan(1000);

      // Model saw active branch A + child prompt, and NOT abandoned branch B.
      const sentText = JSON.stringify(stub.requests[0]!.messages);
      expect(sentText).toContain('codename-aurora');
      expect(sentText).toContain('follow up on the codename');
      expect(sentText).not.toContain('codename-phantom');

      // Forked child session was persisted under PI_SUBAGENTS_DIR/sessions with parentSession linked.
      const run = runtime.listRuns()[0]!;
      expect(run.sessionFile?.startsWith(path.join(root, 'sessions') + path.sep)).toBe(true);
      const header = JSON.parse(fs.readFileSync(run.sessionFile!, 'utf8').split('\n')[0]!);
      expect(header.parentSession).toBe(path.resolve(parentFile));
    },
  );

  it.each([true, false])(
    'keeps only the active fork in memory if transcript storage is blocked (disk parent=%s)',
    async (disk) => {
      const { registry, model } = await parentRegistry();
      const sm = SessionManager.create(repo, path.join(root, 'parent-sessions'));
      sm.appendMessage(seedUser('shared parent'));
      const active = sm.appendMessage(seedAssistant(model, 'keep this branch'));
      sm.appendMessage(seedUser('abandoned branch'));
      sm.branch(active);
      fs.writeFileSync(path.join(root, 'sessions'), 'blocked');
      const onStorageWarning = vi.fn();
      const runtime = createSubagentRuntime({
        namespace: 'fork-memory',
        artifactsDir: subagentsDir('runs')!,
        onStorageWarning,
        parent: () => ({ modelRegistry: registry, model, sessionManager: sm }),
      });
      const result = await runtime.spawn({
        prompt: 'new task',
        cwd: repo,
        tools: [],
        fork: true,
        parentSession: disk ? sm.getSessionFile()! : path.join(repo, 'absent.jsonl'),
      });
      expect(result).toMatchObject({ ok: true, storage: { report: 'saved', transcript: 'unavailable' } });
      expect(runtime.listRuns()[0]?.resume).toBeUndefined();
      expect(onStorageWarning).toHaveBeenCalledWith(expect.stringContaining('transcript directory'));
      const input = JSON.stringify(stub.requests[0]!.messages);
      expect(input).toContain('keep this branch');
      expect(input).not.toContain('abandoned branch');
    },
  );

  it('falls back to the active branch when child storage is denied after directory preflight', async () => {
    const { registry, model } = await parentRegistry();
    const sm = SessionManager.create(repo, path.join(root, 'parent-sessions'));
    sm.appendMessage(seedUser('question'));
    const leaf = sm.appendMessage(seedAssistant(model, 'keep original branch'));
    sm.appendMessage(seedUser('other branch'));
    sm.branch(leaf);
    const parentFile = sm.getSessionFile()!;
    const original = fs.readFileSync(parentFile);
    const runtime = createSubagentRuntime({
      namespace: 'write-denied',
      artifactsDir: subagentsDir('runs')!,
      parent: () => ({ modelRegistry: registry, model, sessionManager: sm }),
    });
    const spy = vi.spyOn(SessionManager, 'forkFrom').mockImplementationOnce((_src, _cwd, dir, opts) => {
      const target = path.join(dir!, 'partial_' + opts!.id + '.jsonl');
      fs.writeFileSync(target, 'partial');
      throw Object.assign(new Error('write denied'), { code: 'EACCES', path: target });
    });
    try {
      const result = await runtime.spawn({
        prompt: 'continue',
        cwd: repo,
        tools: [],
        fork: true,
        parentSession: parentFile,
      });
      expect(result).toMatchObject({ ok: true, storage: { report: 'saved', transcript: 'unavailable' } });
      const input = JSON.stringify(stub.requests[0]!.messages);
      expect(input).toContain('keep original branch');
      expect(input).not.toContain('other branch');
      expect(runtime.listRuns()[0]?.resume).toBeUndefined();
      expect(fs.readFileSync(parentFile)).toEqual(original);
      expect(filesUnder(path.join(root, 'sessions'))).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it('restarts a disk fork interrupted in preflight without reopening an uncontracted child', async () => {
    const { registry, model } = await parentRegistry();
    const sm = SessionManager.create(repo, path.join(root, 'parent-sessions'));
    sm.appendMessage(seedUser('original parent'));
    sm.appendMessage(seedAssistant(model, 'parent detail'));
    const artifactsDir = subagentsDir('runs')!;
    const runtime = createSubagentRuntime({
      namespace: 'early',
      artifactsDir,
      parent: () => ({ modelRegistry: registry, model, sessionManager: sm }),
    });
    const stop = new AbortController();
    childExtensions().set('preflight-exit', (pi) => {
      pi.on('before_agent_start', () => {
        stop.abort(HOST_EXIT);
      });
    });
    try {
      const res = await runtime.spawn({
        prompt: 'continue',
        tools: [],
        cwd: repo,
        parentSession: sm.getSessionFile()!,
        fork: true,
        signal: stop.signal,
      });
      expect(res).toMatchObject({ ok: false, kind: 'aborted' });
    } finally {
      childExtensions().delete('preflight-exit');
    }
    const saved = readRunArtifacts(artifactsDir)[0]!;
    expect(saved.interrupted).toBe(true);
    expect(saved.sessionFile).toBeUndefined();
    expect(await runtime.resumeDetached(saved).done).toMatchObject({ ok: true });
    expect(stub.requests).toHaveLength(1);
    expect(JSON.stringify(stub.requests[0])).toContain('parent detail');
  });

  it('does not leak the parent last assistant message when a forked child produces empty output', async () => {
    const { registry, model } = await parentRegistry();
    const parentSm = SessionManager.create(repo, path.join(root, 'parent-sessions'));
    parentSm.appendMessage(seedUser('parent turn'));
    parentSm.appendMessage(seedAssistant(model, 'parent answer must not leak'));

    const runtime = createSubagentRuntime({
      namespace: 'fork-empty',
      parent: () => ({ modelRegistry: registry, model, cwd: repo, sessionManager: parentSm }),
    });
    const result = await runtime.spawn({
      prompt: 'EMPTY_REPLY',
      cwd: repo,
      tools: [],
      parentSession: parentSm.getSessionFile()!,
      fork: true,
      timeoutMs: 10_000,
    });
    expect(result).toMatchObject({ ok: false, kind: 'empty', text: '' });
  });

  it('forks in-memory parent sessions (--no-session) without writing session files', async () => {
    const { registry, model } = await parentRegistry();
    const parentSm = SessionManager.inMemory(repo);
    parentSm.appendMessage(seedUser('memory-only context: codename-zephyr'));
    parentSm.appendMessage(seedAssistant(model, 'acknowledged'));

    const runtime = createSubagentRuntime({
      namespace: 'fork-mem',
      parent: () => ({ modelRegistry: registry, model, cwd: repo, sessionManager: parentSm }),
    });
    const result = await runtime.spawn({
      prompt: 'what is the codename?',
      cwd: repo,
      tools: [],
      fork: true,
      timeoutMs: 10_000,
    });
    expect(result, result.ok ? '' : result.error).toMatchObject({ ok: true, text: 'stub reply' });
    expect(JSON.stringify(stub.requests[0]!.messages)).toContain('codename-zephyr');
    expect(filesUnder(path.join(root, 'sessions'))).toEqual([]);
  });

  it('fails closed when fork is requested with no parent session available', async () => {
    const { registry, model } = await parentRegistry();
    const runtime = createSubagentRuntime({
      namespace: 'fork-none',
      parent: () => ({ modelRegistry: registry, model, cwd: repo }),
    });
    const result = await runtime.spawn({ prompt: 'hi', cwd: repo, tools: [], fork: true, timeoutMs: 10_000 });
    expect(result).toMatchObject({ ok: false, kind: 'crashed' });
    if (!result.ok) expect(result.error).toContain('no parent session');
    expect(stub.requests).toHaveLength(0);
  });

  it('leaves no orphaned forked session file when setup fails or run is pre-aborted', async () => {
    const { registry, model } = await parentRegistry();
    const parentSm = SessionManager.create(repo, path.join(root, 'parent-sessions'));
    parentSm.appendMessage(seedUser('parent history'));
    parentSm.appendMessage(seedAssistant(model, 'parent reply'));
    const parentFile = parentSm.getSessionFile()!;

    const runtime = createSubagentRuntime({
      namespace: 'fork-cleanup',
      parent: () => ({ modelRegistry: registry, model, cwd: repo, sessionManager: parentSm }),
    });

    const badModel = await runtime.spawn({
      prompt: 'hi',
      cwd: repo,
      tools: [],
      model: 'no-such-provider/no-such-model',
      parentSession: parentFile,
      fork: true,
      timeoutMs: 10_000,
    });
    expect(badModel).toMatchObject({ ok: false, kind: 'crashed' });
    expect(filesUnder(path.join(root, 'sessions'))).toEqual([]);

    const controller = new AbortController();
    controller.abort();
    const preAborted = await runtime.spawn({
      prompt: 'hi',
      cwd: repo,
      tools: [],
      parentSession: parentFile,
      fork: true,
      signal: controller.signal,
      timeoutMs: 10_000,
    });
    expect(preAborted).toMatchObject({ ok: false, kind: 'aborted' });
    expect(filesUnder(path.join(root, 'sessions'))).toEqual([]);
    expect(runtime.listRuns()[0]!.sessionFile).toBeUndefined();

    // A partial file written before SessionManager.forkFrom throws is removed.
    const forkSpy = vi.spyOn(SessionManager, 'forkFrom').mockImplementation((_src, _cwd, sessionDir, options) => {
      const dir = sessionDir ?? SessionManager.create(repo).getSessionDir();
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `2026-01-01T00-00-00-000Z_${options?.id}.jsonl`), '{"type":"session"}\n');
      throw new Error('EIO: simulated partial fork write');
    });
    try {
      const partial = await runtime.spawn({
        prompt: 'hi',
        cwd: repo,
        tools: [],
        parentSession: parentFile,
        fork: true,
        timeoutMs: 10_000,
      });
      expect(partial).toMatchObject({ ok: false, kind: 'crashed' });
      if (!partial.ok) expect(partial.error).toContain('EIO: simulated partial fork write');
      expect(filesUnder(path.join(root, 'sessions'))).toEqual([]);
    } finally {
      forkSpy.mockRestore();
    }
  });

  it(
    'keeps the spawn-time branch and durable resume transcript when the parent file disappears while queued',
    { timeout: 30_000 },
    async () => {
      const { registry, model } = await parentRegistry();
      const parentSm = SessionManager.create(repo, path.join(root, 'parent-sessions'));
      parentSm.appendMessage(seedUser('shared root'));
      const rootReplyId = parentSm.appendMessage(seedAssistant(model, 'root reply'));
      parentSm.appendMessage(seedUser('spawn-time branch: codename-alpha'));
      const leafA = parentSm.appendMessage(seedAssistant(model, 'answer A'));
      parentSm.branch(rootReplyId);
      parentSm.appendMessage(seedUser('later branch: codename-beta'));
      const leafB = parentSm.appendMessage(seedAssistant(model, 'answer B'));
      parentSm.branch(leafA);
      const parentFile = parentSm.getSessionFile()!;

      const runsDir = subagentsDir('runs')!;
      const runtime = createSubagentRuntime({
        namespace: 'fork-queued-missing',
        artifactsDir: runsDir,
        maxConcurrent: 1,
        parent: () => ({ modelRegistry: registry, model, cwd: repo, sessionManager: parentSm }),
      });

      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      stub.hold = () => gate;
      const controller = new AbortController();
      try {
        const blocker = runtime.spawn({ prompt: 'hold slot', cwd: repo, tools: [], timeoutMs: 10_000 });
        await vi.waitFor(() => expect(stub.requests).toHaveLength(1));

        // Enqueue durable forked child while parent is on branch A and parentFile exists.
        const queued = runtime.spawn({
          prompt: 'write child.txt with codename',
          cwd: repo,
          tools: ['write'],
          worktree: true,
          parentSession: parentFile,
          fork: true,
          timeoutMs: 10_000,
          signal: controller.signal,
          onUsage: () => controller.abort(HOST_EXIT),
        });

        // While queued, remove the parent file and move the parent to branch B.
        fs.rmSync(parentFile);
        parentSm.branch(leafB);

        stub.hold = undefined;
        release();

        const [first, second] = await Promise.all([blocker, queued]);
        expect(first, first.ok ? '' : first.error).toMatchObject({ ok: true });
        expect(second).toMatchObject({ ok: false, kind: 'aborted' });

        const artifact = readRunArtifacts(runsDir).find((r) => r.runId === second.runId)!;
        expect(artifact).toMatchObject({ status: 'aborted', interrupted: true });
        if (artifact.worktree?.path) worktrees.push(artifact.worktree.path);
        expect(artifact.sessionFile && fs.existsSync(artifact.sessionFile)).toBe(true);

        const forkedSent = JSON.stringify(stub.requests[1]!.messages);
        expect(forkedSent).toContain('codename-alpha');
        expect(forkedSent).not.toContain('codename-beta');

        // Resume continues the saved child transcript instead of resending the original prompt.
        const resumed = await runtime.resumeDetached(artifact).done;
        expect(resumed, resumed.ok ? '' : resumed.error).toMatchObject({
          ok: true,
          runId: second.runId,
          text: 'stub reply',
        });
        const resumedMessages = stub.requests.at(-1)!.messages;
        const resumedSent = JSON.stringify(resumedMessages);
        expect(resumedSent).toContain('codename-alpha');
        expect(resumedSent).not.toContain('codename-beta');
        expect(resumedMessages.some((m) => m.role === 'tool')).toBe(true);
        expect(JSON.stringify(resumedMessages.at(-1))).not.toContain('write child.txt with codename');
      } finally {
        stub.hold = undefined;
        release();
      }
    },
  );

  it('composes fork with worktree isolation and durable HOST_EXIT resume', { timeout: 30_000 }, async () => {
    const { registry, model } = await parentRegistry();
    const parentSm = SessionManager.create(repo, path.join(root, 'parent-sessions'));
    parentSm.appendMessage(seedUser('build spec: codename-borealis'));
    parentSm.appendMessage(seedAssistant(model, 'ready to build'));
    const parentFile = parentSm.getSessionFile()!;

    const runsDir = subagentsDir('runs')!;
    const newRuntime = () =>
      createSubagentRuntime({
        namespace: 'fork-durable',
        artifactsDir: runsDir,
        parent: () => ({ modelRegistry: registry, model, cwd: repo, sessionManager: parentSm }),
      });

    // Normal fork + worktree run writes only inside the isolated worktree and captures a patch.
    const wtRuntime = newRuntime();
    const built = await wtRuntime.spawn({
      prompt: 'write child.txt',
      cwd: repo,
      tools: ['write'],
      worktree: true,
      parentSession: parentFile,
      fork: true,
      timeoutMs: 10_000,
    });
    expect(built, built.ok ? '' : built.error).toMatchObject({ ok: true, text: 'stub reply' });
    const builtRun = wtRuntime.listRuns()[0]!;
    if (builtRun.worktree?.path) worktrees.push(builtRun.worktree.path);
    expect(fs.existsSync(path.join(repo, 'child.txt'))).toBe(false);
    expect(fs.existsSync(path.join(builtRun.worktree!.path, 'child.txt'))).toBe(true);
    expect(builtRun.worktree?.patchPath && fs.existsSync(builtRun.worktree.patchPath)).toBe(true);

    // Durable HOST_EXIT interrupt + resume keeps the forked session and worktree without re-forking.
    const reqIndex = stub.requests.length;
    const controller = new AbortController();
    const first = await newRuntime().spawn({
      prompt: 'write child.txt',
      cwd: repo,
      tools: ['write'],
      worktree: true,
      parentSession: parentFile,
      fork: true,
      timeoutMs: 10_000,
      signal: controller.signal,
      onUsage: () => controller.abort(HOST_EXIT),
    });
    expect(first).toMatchObject({ ok: false, kind: 'aborted' });
    expect(JSON.stringify(stub.requests[reqIndex]!.messages)).toContain('codename-borealis');

    const artifact = readRunArtifacts(runsDir).find((r) => r.runId === first.runId)!;
    expect(artifact).toMatchObject({ status: 'aborted', interrupted: true });
    expect(artifact.resume?.fork).toBe(true);
    const worktree = artifact.worktree!.path;
    worktrees.push(worktree);
    const sessionFile = artifact.sessionFile!;

    const resumed = await newRuntime().resumeDetached(artifact).done;
    expect(resumed, resumed.ok ? '' : resumed.error).toMatchObject({
      ok: true,
      runId: first.runId,
      text: 'stub reply',
    });
    expect(resumed.usage.totalTokens).toBeLessThan(1000);
    // Resumed request still carries the forked parent history and the same single session file.
    expect(JSON.stringify(stub.requests.at(-1)!.messages)).toContain('codename-borealis');
    const entries = fs
      .readFileSync(sessionFile, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(entries.filter((e) => e.type === 'session')).toHaveLength(1);
  });
});
