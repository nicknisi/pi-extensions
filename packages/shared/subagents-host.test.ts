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
import { ModelRegistry, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { subagentsDir } from './subagents-dir.js';
import { createSubagentRuntime, HOST_EXIT, parentModelRuntime, readRunArtifacts } from './subagents.js';
import { runWorkflow } from './workflow.js';
import { addWorktree, removeWorktree } from './worktree.js';

const PROVIDER = 'stub-gateway';

interface Captured {
  url: string;
  headers: http.IncomingHttpHeaders;
  model: string;
  tools: string[];
}

/**
 * Minimal OpenAI chat-completions SSE stub that records each request. When
 * the request offers a `write` tool and no tool result is in the history yet,
 * it answers with one `write` call (child.txt); otherwise with text.
 */
function startStub(): Promise<{ server: http.Server; baseUrl: string; requests: Captured[] }> {
  const requests: Captured[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      let parsed: { model?: string; tools?: { function?: { name?: string } }[]; messages?: { role?: string }[] } = {};
      try {
        parsed = JSON.parse(body);
      } catch {
        // non-JSON body; record what we can
      }
      const model = parsed.model ?? '';
      const tools = (parsed.tools ?? [])
        .map((t) => t.function?.name)
        .filter((name): name is string => typeof name === 'string');
      requests.push({ url: req.url ?? '', headers: req.headers, model, tools });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = (delta: object, finish: string | null) =>
        `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 0, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      const offersWrite = parsed.tools?.some((t) => t.function?.name === 'write');
      const hasToolResult = parsed.messages?.some((m) => m.role === 'tool');
      if (offersWrite && !hasToolResult) {
        const args = JSON.stringify({ path: 'child.txt', content: 'from the child\n' });
        const call = { index: 0, id: 'call_1', type: 'function', function: { name: 'write', arguments: args } };
        res.write(chunk({ role: 'assistant', tool_calls: [call] }, null));
        res.write(chunk({}, 'tool_calls'));
      } else {
        res.write(chunk({ role: 'assistant', content: 'stub reply' }, null));
        res.write(chunk({}, 'stop'));
      }
      res.end('data: [DONE]\n\n');
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({ server, baseUrl: `http://127.0.0.1:${port}`, requests });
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
    const resumed = await runtime.resumeDetached(artifact).done;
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
