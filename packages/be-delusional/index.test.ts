import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type Message } from '@earendil-works/pi-ai';
import {
  createAgentSession,
  DefaultResourceLoader,
  type ExtensionUIContext,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import { visibleWidth } from '@earendil-works/pi-tui';
import { expect, it, onTestFinished, vi } from 'vitest';
import beDelusional from './index.js';

const answer = {
  target: 'Cut startup from 500 ms to 50 ms.',
  invariant: 'Do not defer work until the first keypress.',
  proof: 'Compare 30 cold starts.',
  honestFloor: 'If blocked, measure the unavoidable startup cost and the gap to it.',
};
const reply = fauxAssistantMessage(JSON.stringify(answer));

async function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), 'be-delusional-'));
  vi.stubEnv('PI_CODING_AGENT_DIR', cwd);
  vi.stubEnv('PI_OFFLINE', '1');
  const faux = fauxProvider();
  const modelRuntime = await ModelRuntime.create();
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory();
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir: cwd,
    settingsManager,
    noExtensions: true,
    noContextFiles: true,
    noSkills: true,
    extensionFactories: [beDelusional],
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd,
    agentDir: cwd,
    resourceLoader,
    settingsManager,
    modelRuntime,
    model: faux.getModel(),
    sessionManager: SessionManager.inMemory(cwd),
  });
  onTestFinished(async () => {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    session.dispose();
    vi.unstubAllEnvs();
    rmSync(cwd, { recursive: true, force: true });
  });

  type WidgetFactory = NonNullable<Parameters<ExtensionUIContext['setWidget']>[1]>;
  let widget: ReturnType<WidgetFactory> | undefined;
  const requestRender = vi.fn();
  const theme = { fg: (_color: string, text: string) => text };
  const ui = {
    draft: '',
    getEditorText: () => ui.draft,
    setEditorText: (text: string) => {
      ui.draft = text;
    },
    notify: vi.fn(),
    requestRender,
    lines: (width = 80) => widget?.render(width) ?? [],
    setWidget: vi.fn((_key: string, factory?: WidgetFactory) => {
      widget?.dispose?.();
      widget = factory?.({ requestRender } as never, theme as never);
    }),
  };
  await session.bindExtensions({ mode: 'tui', uiContext: ui as unknown as ExtensionUIContext });
  const run = (args = '') => session.prompt(`/be-delusional ${args}`.trim());
  const done = () =>
    vi.waitFor(() => expect(ui.setWidget).toHaveBeenLastCalledWith('be-delusional', undefined), { timeout: 3000 });
  return { cwd, session, faux, ui, run, done };
}

it('reads project evidence in a separate session and returns an unsent draft', async () => {
  const { cwd, session, faux, ui, run, done } = await fixture();
  writeFileSync(join(cwd, 'timings.txt'), '500 ms cold');
  const calls: Message[][] = [];
  faux.setResponses([
    ({ messages }) => {
      calls.push(messages);
      return fauxAssistantMessage(fauxToolCall('read', { path: 'timings.txt' }));
    },
    ({ messages }) => {
      calls.push(messages);
      return reply;
    },
  ]);
  await run('speed up startup');
  expect(ui.draft).toBe('');
  await done();
  expect(calls).toHaveLength(2);
  const first = calls[0]!;
  const tools = first.flatMap((m) => (m.role === 'system' ? (m.toolsAdded ?? []).map((t) => t.name) : []));
  expect(tools.sort()).toEqual(['find', 'grep', 'ls', 'read']);
  expect(JSON.stringify(first)).toContain('Never invent numbers');
  expect(JSON.stringify(first)).toContain('JSON Schema');
  expect(JSON.stringify(first)).toContain('speed up startup');
  expect(JSON.stringify(calls[1])).toContain('500 ms cold');
  expect(ui.draft).toBe(
    `Target: ${answer.target}\n\nInvariant: ${answer.invariant}\n\nProof: ${answer.proof}\n\nHonest floor: ${answer.honestFloor}`,
  );
  expect(session.messages).toEqual([]);
  expect(ui.lines()).toEqual([]);
});

it('uses the latest request with conversation context, without clobbering new input or rerunning', async () => {
  const { session, faux, ui, run, done } = await fixture();
  let request = '';
  faux.setResponses([
    fauxAssistantMessage('The bottleneck is cold startup.'),
    ({ messages }) => {
      request = JSON.stringify(messages.at(-1));
      return reply;
    },
  ]);
  await session.prompt('make opening the app faster');
  await run();
  ui.draft = 'still typing';
  await done();
  expect(request).toContain('The bottleneck is cold startup.');
  expect(request).toContain('Task to rewrite:\\nmake opening the app faster');
  expect(ui.draft).toBe('still typing');
  ui.draft = '';
  await run();
  expect(ui.draft).toContain(answer.honestFloor);
  expect(faux.state.callCount).toBe(2);
});

it('asks for a missing task and avoids spawning outside the TUI', async () => {
  const { session, faux, ui, run } = await fixture();
  await run();
  expect(ui.notify).toHaveBeenCalledWith(expect.stringContaining('<task>'), 'warning');
  await session.bindExtensions({ mode: 'rpc', uiContext: ui as unknown as ExtensionUIContext });
  await run('do not run');
  expect(ui.notify).toHaveBeenLastCalledWith(expect.stringContaining('interactive'), 'warning');
  expect(faux.state.callCount).toBe(0);
});

it('animates a single line, shows recent activity and stops repainting on cancellation', async () => {
  const { cwd, faux, ui, run } = await fixture();
  writeFileSync(join(cwd, 'timings.txt'), '500 ms cold');
  let release!: () => void;
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall('ls', { path: '.' })),
    fauxAssistantMessage(fauxToolCall('read', { path: 'timings.txt' })),
    async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return reply;
    },
  ]);
  vi.useFakeTimers({ now: Date.now(), toFake: ['Date', 'setInterval', 'clearInterval'] });
  const startedAt = Date.now();
  try {
    await run('speed up startup');
    await vi.waitFor(() => expect(faux.state.callCount).toBe(3), { timeout: 3000 });
    const [first] = ui.lines();
    expect(first).toContain('Raising the bar');
    expect(first).toContain('ls → read');
    expect(first).toContain('/be-delusional --cancel');
    vi.advanceTimersByTime(200);
    expect(ui.lines()[0]?.slice(0, 6)).not.toBe(first?.slice(0, 6));
    vi.setSystemTime(startedAt + 61_000);
    expect(ui.lines(32)[0]).toContain('1:01');
    for (const width of [1, 8, 14, 24, 32, 56, 64, 80, 120]) {
      const lines = ui.lines(width);
      expect(lines).toHaveLength(1);
      expect(visibleWidth(lines[0]!)).toBeLessThanOrEqual(width);
      expect(lines[0]).not.toMatch(/\/(?!be-delusional --cancel)/);
    }
    await run('--cancel');
    expect(ui.lines()).toEqual([]);
    ui.requestRender.mockClear();
    vi.advanceTimersByTime(1_000);
    expect(ui.requestRender).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
    release?.();
  }
});

it('refuses a second run and cancels the active one without inserting a result', async () => {
  const { faux, ui, run } = await fixture();
  let signal: AbortSignal | undefined;
  let release!: () => void;
  faux.setResponses([
    async (_context, options) => {
      signal = options?.signal;
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return reply;
    },
  ]);
  await run('first');
  await vi.waitFor(() => expect(faux.state.callCount).toBe(1));
  await run('second');
  expect(ui.notify).toHaveBeenLastCalledWith(expect.stringContaining('Already rewriting'), 'warning');
  await run('--cancel');
  release();
  await vi.waitFor(() => expect(signal?.aborted).toBe(true));
  expect(ui.setWidget).toHaveBeenLastCalledWith('be-delusional', undefined);
  expect(ui.draft).toBe('');
});

it('does not put an incomplete rewrite in the editor', async () => {
  const { faux, ui, run, done } = await fixture();
  const incomplete = fauxAssistantMessage(JSON.stringify({ ...answer, honestFloor: '  ' }));
  faux.setResponses(Array(5).fill(incomplete));
  await run('speed up startup');
  await done();
  expect(ui.notify).toHaveBeenLastCalledWith(expect.stringContaining('Rewrite failed'), 'error');
  expect(ui.lines()).toEqual([]);
  expect(ui.draft).toBe('');
});
