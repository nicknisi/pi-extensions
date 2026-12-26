import type { Api, AssistantMessage, Model } from '@earendil-works/pi-ai';
import { initTheme, type ExtensionAPI, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { visibleWidth } from '@earendil-works/pi-tui';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import recap from './index.ts';

type EventHandler = (event: unknown, ctx: ExtensionContext) => Promise<unknown> | unknown;
type CommandHandler = (args: string, ctx: ExtensionContext) => Promise<void> | void;

type BranchEntry = { type: string; [key: string]: unknown };

function messages(count: number): BranchEntry[] {
  return Array.from({ length: count }, (_, index) => ({
    type: 'message',
    message: {
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: [{ type: 'text', text: `message ${index}` }],
    },
  }));
}

// Link entries into a parent chain, as pi's session tree does.
function chain(entries: BranchEntry[]) {
  return entries.map((entry, index) => ({
    id: `e${index}`,
    parentId: index === 0 ? null : `e${index - 1}`,
    timestamp: new Date(0).toISOString(),
    ...entry,
  }));
}

function promptText(complete: ReturnType<typeof harness>['complete']): string {
  const context = complete.mock.calls[0]![1];
  const content = context.messages[0]!.content as { text: string }[];
  return content[0]!.text;
}

function harness(entries: BranchEntry[] = messages(4)) {
  const handlers = new Map<string, EventHandler>();
  const commands = new Map<string, CommandHandler>();
  const appendEntry = vi.fn();
  const registerEntryRenderer = vi.fn();
  const notify = vi.fn();
  const model = {
    provider: 'custom-provider',
    id: 'custom-model',
    api: 'custom-stream-api',
  } as Model<Api>;
  // generateSummary uses streamSimple(...).result(); `complete` stands in for the result.
  const complete =
    vi.fn<
      (
        model: Model<Api>,
        context: Parameters<ExtensionContext['modelRegistry']['complete']>[1],
        options?: { signal?: AbortSignal },
      ) => Promise<AssistantMessage>
    >();
  const streamSimple = vi.fn((m: Model<Api>, c: Parameters<typeof complete>[1], o?: { signal?: AbortSignal }) => ({
    result: () => complete(m, c, o),
  }));
  const branch = chain(entries);
  const pi = {
    appendEntry,
    on(name: string, handler: EventHandler) {
      handlers.set(name, handler);
    },
    registerCommand(name: string, command: { handler: CommandHandler }) {
      commands.set(name, command.handler);
    },
    registerEntryRenderer,
  } as unknown as ExtensionAPI;
  const ctx = {
    mode: 'tui',
    model,
    isIdle: () => true,
    modelRegistry: { streamSimple, find: () => undefined, getAvailableOfType: vi.fn(async () => []) },
    sessionManager: { getBranch: () => branch },
    ui: { notify },
  } as unknown as ExtensionContext;

  recap(pi);
  return { appendEntry, commands, complete, ctx, handlers, model, notify, registerEntryRenderer };
}

let agentDir: string;

beforeEach(() => {
  // Hermetic: never read the real ~/.pi/agent/configs/recap.json.
  agentDir = mkdtempSync(join(tmpdir(), 'recap-'));
  vi.stubEnv('PI_CODING_AGENT_DIR', agentDir);
  vi.useFakeTimers();
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(agentDir, { recursive: true, force: true });
});

async function idleTick(ctx: ExtensionContext, handlers: Map<string, EventHandler>) {
  await handlers.get('session_start')!({}, ctx);
  await vi.advanceTimersByTimeAsync(180_000);
  await handlers.get('session_shutdown')!({}, ctx);
}

describe('recap extension', () => {
  it.each(['unavailable', 'rejects', 'usable'])('selects recap model when preference %s', async (mode) => {
    mkdirSync(join(agentDir, 'configs'));
    writeFileSync(
      join(agentDir, 'configs/recap.json'),
      JSON.stringify({ model: { provider: 'optional', id: 'org/model' } }),
    );
    const h = harness();
    const preferred = { ...h.model, provider: 'optional', id: 'org/model' };
    h.ctx.modelRegistry.find = () => preferred;
    vi.mocked(h.ctx.modelRegistry.getAvailableOfType).mockImplementation(async () => {
      if (mode === 'rejects') throw new Error('lookup failed');
      return mode === 'usable' ? [preferred] : [];
    });
    h.complete.mockResolvedValue({ content: [] } as unknown as AssistantMessage);
    await h.commands.get('recap')!('', h.ctx);
    expect(h.complete.mock.calls.at(-1)![0]).toBe(mode === 'usable' ? preferred : h.model);
    h.ctx.model = { ...h.model, id: 'changed' };
    await h.commands.get('recap')!('', h.ctx);
    expect(h.complete.mock.calls.at(-1)![0]).toBe(mode === 'usable' ? preferred : h.ctx.model);
    h.ctx.model = undefined;
    h.complete.mockClear();
    await h.commands.get('recap')!('', h.ctx);
    if (mode === 'usable') expect(h.complete.mock.calls[0]![0]).toBe(preferred);
    else expect(h.complete).not.toHaveBeenCalled();
  });

  it('falls back to the session model when the configured model fails at request time', async () => {
    mkdirSync(join(agentDir, 'configs'));
    writeFileSync(
      join(agentDir, 'configs/recap.json'),
      JSON.stringify({ model: { provider: 'optional', id: 'org/deprecated' } }),
    );
    const h = harness();
    const preferred = { ...h.model, provider: 'optional', id: 'org/deprecated' };
    vi.mocked(h.ctx.modelRegistry.getAvailableOfType).mockResolvedValue([preferred]);
    h.complete.mockImplementation(async (m) =>
      m === preferred
        ? ({
            stopReason: 'error',
            errorMessage: '410: Model has been deprecated',
            content: [],
          } as unknown as AssistantMessage)
        : ({ stopReason: 'stop', content: [{ type: 'text', text: 'Fallback recap' }] } as AssistantMessage),
    );
    await h.commands.get('recap')!('', h.ctx);
    expect(h.complete.mock.calls.map((c) => c[0])).toEqual([preferred, h.model]);
    expect(h.appendEntry).toHaveBeenCalledWith('recap', expect.objectContaining({ summary: 'Fallback recap' }));
    expect(h.notify).not.toHaveBeenCalledWith(expect.stringContaining('deprecated'), 'warning');
  });

  it('tracks idle model changes but never carries a model across shutdown or extension instances', async () => {
    const h = harness();
    h.complete.mockResolvedValue({ content: [] } as unknown as AssistantMessage);
    await h.handlers.get('session_start')!({}, h.ctx);
    const changed = { ...h.model, id: 'changed-while-idle' };
    await h.handlers.get('model_select')!({ model: changed }, h.ctx);
    h.ctx.model = undefined;
    await h.commands.get('recap')!('', h.ctx);
    expect(h.complete.mock.calls.at(-1)![0]).toBe(changed);
    const other = harness();
    other.ctx.model = undefined;
    await other.commands.get('recap')!('', other.ctx);
    expect(other.complete).not.toHaveBeenCalled();
    await h.handlers.get('session_shutdown')!({}, h.ctx);
    h.complete.mockClear();
    await h.handlers.get('session_start')!({}, h.ctx);
    await h.commands.get('recap')!('', h.ctx);
    expect(h.complete).not.toHaveBeenCalled();
    await h.handlers.get('session_shutdown')!({}, h.ctx);
  });

  it('completes custom-provider models through the model registry', async () => {
    const { appendEntry, commands, complete, ctx, model } = harness();
    complete.mockResolvedValue({
      content: [{ type: 'text', text: 'Current recap' }],
    } as AssistantMessage);

    await commands.get('recap')!('', ctx);

    expect(complete).toHaveBeenCalledWith(model, expect.any(Object), expect.any(Object));
    expect(appendEntry).toHaveBeenCalledWith('recap', expect.objectContaining({ summary: 'Current recap' }));
  });

  it('reports background recap failures without an unhandled rejection', async () => {
    const { complete, ctx, handlers, notify } = harness();
    complete.mockRejectedValue(new Error('provider unavailable'));
    notify.mockImplementation((msg: string) => {
      if (msg.startsWith('recap:')) throw new Error('stale ctx');
    });

    await handlers.get('session_start')!({}, ctx);
    await vi.advanceTimersByTimeAsync(180_000);

    expect(notify).toHaveBeenCalledWith('recap: provider unavailable', 'warning');
    await handlers.get('session_shutdown')!({}, ctx);
  });

  it('reports provider errors returned as stopReason error', async () => {
    const { appendEntry, complete, ctx, handlers, notify } = harness();
    complete.mockResolvedValue({
      stopReason: 'error',
      errorMessage: 'provider unavailable',
      content: [],
    } as unknown as AssistantMessage);

    await handlers.get('session_start')!({}, ctx);
    await vi.advanceTimersByTimeAsync(180_000);

    expect(notify).toHaveBeenCalledWith('recap: provider unavailable', 'warning');
    expect(appendEntry).not.toHaveBeenCalled();
    await handlers.get('session_shutdown')!({}, ctx);
  });

  it('warns when the model returns an empty summary', async () => {
    const { appendEntry, commands, complete, ctx, notify } = harness();
    complete.mockResolvedValue({ stopReason: 'stop', content: [] } as unknown as AssistantMessage);

    await commands.get('recap')!('', ctx);

    expect(notify).toHaveBeenCalledWith('recap: model returned an empty summary', 'warning');
    expect(appendEntry).not.toHaveBeenCalled();
  });

  it('does not warn about an empty summary when generation is skipped', async () => {
    const noModel = harness();
    noModel.ctx.model = undefined;
    await noModel.commands.get('recap')!('', noModel.ctx);
    expect(noModel.notify).toHaveBeenCalledWith('recap: no model available', 'warning');
    expect(noModel.notify).not.toHaveBeenCalledWith('recap: model returned an empty summary', 'warning');

    const empty = harness([]);
    await empty.commands.get('recap')!('', empty.ctx);
    expect(empty.notify).toHaveBeenCalledWith('recap: nothing to summarize yet', 'info');
    expect(empty.notify).not.toHaveBeenCalledWith('recap: model returned an empty summary', 'warning');
    expect(empty.complete).not.toHaveBeenCalled();
  });

  it('passes provider-neutral low reasoning', async () => {
    const { commands, complete, ctx } = harness();
    complete.mockResolvedValue({ content: [{ type: 'text', text: 'r' }] } as AssistantMessage);

    await commands.get('recap')!('', ctx);

    expect(complete.mock.calls[0]![2]).toMatchObject({ reasoning: 'low', cacheRetention: 'none' });
  });

  it.each(['session_shutdown', 'before_agent_start'])('aborts an in-flight recap on %s', async (event) => {
    const { appendEntry, commands, complete, ctx, handlers, notify } = harness();
    let resolve!: (m: AssistantMessage) => void;
    complete.mockImplementation(() => new Promise((r) => (resolve = r)));

    const pending = commands.get('recap')!('', ctx);
    await vi.waitFor(() => expect(complete).toHaveBeenCalled());
    const signal = complete.mock.calls[0]![2]!.signal!;
    await handlers.get(event)!({}, ctx);
    expect(signal.aborted).toBe(true);
    resolve({ stopReason: 'aborted', errorMessage: 'aborted', content: [] } as unknown as AssistantMessage);
    await pending;

    expect(appendEntry).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalledWith(expect.stringContaining('aborted'), expect.anything());
  });

  it('stops silently when aborted during model selection', async () => {
    mkdirSync(join(agentDir, 'configs'));
    writeFileSync(join(agentDir, 'configs/recap.json'), JSON.stringify({ model: { provider: 'opt', id: 'm' } }));
    const h = harness();
    let release!: () => void;
    let lookupSignal: AbortSignal | undefined;
    vi.mocked(h.ctx.modelRegistry.getAvailableOfType).mockImplementation(
      async (_type: unknown, _provider: unknown, options?: { signal?: AbortSignal }) => {
        lookupSignal = options?.signal;
        await new Promise<void>((r) => (release = r));
        return [];
      },
    );

    const pending = h.commands.get('recap')!('', h.ctx);
    await vi.waitFor(() => expect(lookupSignal).toBeDefined());
    await h.handlers.get('before_agent_start')!({}, h.ctx);
    expect(lookupSignal!.aborted).toBe(true);
    release();
    await pending;

    expect(h.complete).not.toHaveBeenCalled();
    expect(h.notify).not.toHaveBeenCalledWith(expect.stringMatching(/^recap:/), expect.anything());
    expect(h.appendEntry).not.toHaveBeenCalled();
  });

  it('summarizes the compacted context, not history before compaction', async () => {
    const { commands, complete, ctx } = harness([
      { type: 'message', message: { role: 'user', content: 'old pre-compaction message' } },
      { type: 'compaction', summary: 'compacted summary text', firstKeptEntryId: 'e2', tokensBefore: 1 },
      ...messages(2),
    ]);
    complete.mockResolvedValue({ content: [{ type: 'text', text: 'r' }] } as AssistantMessage);

    await commands.get('recap')!('', ctx);

    const text = promptText(complete);
    expect(text).toContain('compacted summary text');
    expect(text).toContain('message 1');
    expect(text).not.toContain('old pre-compaction message');
  });

  it('caps tool call arguments in the transcript', async () => {
    const body = 'x'.repeat(5_000);
    const { commands, complete, ctx } = harness([
      { type: 'message', message: { role: 'user', content: 'write it' } },
      {
        type: 'message',
        message: {
          role: 'assistant',
          content: [{ type: 'toolCall', id: 't1', name: 'write', arguments: { path: 'a.ts', content: body } }],
        },
      },
    ]);
    complete.mockResolvedValue({ content: [{ type: 'text', text: 'r' }] } as AssistantMessage);

    await commands.get('recap')!('', ctx);

    const text = promptText(complete);
    expect(text).toContain('Tool write called with {"path":"a.ts"');
    expect(text).not.toContain(body);
    expect(text.length).toBeLessThan(1_000);
  });

  it('distinguishes a failed check from the same call returning without error', async () => {
    const prompts: string[] = [];
    for (const isError of [true, false]) {
      const h = harness([
        ...messages(2),
        {
          type: 'message',
          message: {
            role: 'assistant',
            content: [{ type: 'toolCall', name: 'bash', id: 'check', arguments: { command: 'run-checks' } }],
          },
        },
        {
          type: 'message',
          message: {
            role: 'toolResult',
            toolCallId: 'check',
            toolName: 'bash',
            isError,
            content: [{ type: 'text', text: isError ? '1 failed\nCommand exited with code 1' : '1 passed' }],
          },
        },
      ]);
      h.complete.mockResolvedValue({ content: [{ type: 'text', text: 'brief' }] } as AssistantMessage);
      await idleTick(h.ctx, h.handlers);
      expect(h.complete).toHaveBeenCalledTimes(1);
      prompts.push(promptText(h.complete));
    }

    expect(prompts[0]).toContain('result: tool error, exit 1, output mentions 1 failed');
    expect(prompts[1]).toContain('result: returned, output mentions 1 passed');
    expect(prompts[1]).toContain('not proof');
    expect(prompts[1]).toContain('not rechecked');
  });

  it('pairs parallel results by ID and name without exposing logs or borrowing evidence from another turn', async () => {
    const call = (id: string, command: string) => ({ type: 'toolCall', name: 'bash', id, arguments: { command } });
    const result = (toolCallId: string, toolName: string, isError: boolean, exitCode: number) => ({
      type: 'message',
      message: {
        role: 'toolResult',
        toolCallId,
        toolName,
        isError,
        content: [{ type: 'text', text: 'private log 99 failed' + 'x'.repeat(5000) }],
        details: { exitCode, secret: 'private metadata' },
      },
    });
    const h = harness([
      {
        type: 'message',
        message: {
          role: 'assistant',
          content: [call('a', 'first'), call('b', 'second'), call('c', 'missing'), call('d', 'mismatch')],
        },
      },
      result('b', 'bash', true, 2),
      result('a', 'bash', false, 0),
      result('d', 'read', false, 9),
      { type: 'message', message: { role: 'user', content: 'Next question' } },
      result('c', 'bash', false, 7),
      { type: 'message', message: { role: 'assistant', content: [call('a', 'retry')] } },
    ]);
    h.complete.mockResolvedValue({ content: [{ type: 'text', text: 'brief' }] } as AssistantMessage);
    await h.commands.get('recap')!('', h.ctx);

    const prompt = promptText(h.complete);
    expect(prompt).toContain('{"command":"first"} | result: returned, exit 0');
    expect(prompt).toContain('{"command":"second"} | result: tool error, exit 2');
    expect(prompt.match(/\| result:/g)).toHaveLength(2);
    expect(prompt).not.toMatch(/private|99 failed|xxx/);
  });

  it('keeps five content rows even at narrow widths, with details available on expansion', async () => {
    initTheme('dark', false);
    const h = harness();
    await h.handlers.get('session_start')!({}, h.ctx);
    const render = h.registerEntryRenderer.mock.calls[0]![1];
    const data = {
      summary: ['Goal ' + 'wide '.repeat(20), 'Change', 'Evidence', 'Blocker', 'Next', 'Detail'].join('\n'),
      ts: 0,
    };
    const theme = { bold: String, fg: (_: string, text: string) => text, bg: (_: string, text: string) => text };
    const collapsed = render({ data }, { expanded: false }, theme).render(32);
    expect(collapsed).toHaveLength(6); // Header and five rows
    expect(collapsed[5]).toContain('Next');
    expect(collapsed.join('')).not.toContain('Detail');
    const expanded = render({ data }, { expanded: true }, theme).render(32);
    expect(expanded.join('')).toContain('Detail');
    await h.handlers.get('session_shutdown')!({}, h.ctx);
  });

  it('wraps long collapsed lines when wrap is enabled in recap.json', async () => {
    mkdirSync(join(agentDir, 'configs'));
    writeFileSync(join(agentDir, 'configs/recap.json'), JSON.stringify({ wrap: true }));
    initTheme('dark', false);
    const h = harness();
    await h.handlers.get('session_start')!({}, h.ctx);
    const render = h.registerEntryRenderer.mock.calls[0]![1];
    const data = {
      summary: [
        'Goal: ship the wrap option for narrow terminals without cutting off the tail',
        'Change',
        'Evidence',
        'Blocker',
        'Next: verify narrow output and keep the fifth item intact',
        'Detail',
      ].join('\n'),
      ts: 0,
    };
    const theme = { bold: String, fg: (_: string, text: string) => text, bg: (_: string, text: string) => text };
    const collapsed: string[] = render({ data }, { expanded: false }, theme).render(32);
    expect(collapsed.length).toBeGreaterThan(6);
    for (const row of collapsed) expect(visibleWidth(row)).toBe(32);
    const body = collapsed
      .slice(1)
      .map((row) => row.trim())
      .join(' ');
    expect(body).toContain('Goal: ship the wrap option for narrow terminals without cutting off the tail');
    expect(body).toContain('Next: verify narrow output and keep the fifth item intact …');
    expect(body).not.toContain('Detail');

    // Explicit false and non-boolean values keep the default truncated behavior.
    for (const wrap of [false, 'yes']) {
      writeFileSync(join(agentDir, 'configs/recap.json'), JSON.stringify({ wrap }));
      expect(render({ data }, { expanded: false }, theme).render(32)).toHaveLength(6);
    }

    await h.handlers.get('session_shutdown')!({}, h.ctx);
  });

  it('preserves wrap when /recap-idle updates recap.json', async () => {
    mkdirSync(join(agentDir, 'configs'));
    writeFileSync(join(agentDir, 'configs/recap.json'), JSON.stringify({ wrap: true }));
    const h = harness();

    await h.commands.get('recap-idle')!('5', h.ctx);

    const saved = JSON.parse(readFileSync(join(agentDir, 'configs/recap.json'), 'utf8'));
    expect(saved).toEqual({ idleMinutes: 5, wrap: true });
  });

  it('does not re-fire when the branch already ends with a recap', async () => {
    const { complete, ctx, handlers } = harness([
      ...messages(4),
      { type: 'custom', customType: 'recap', data: { summary: 'earlier', ts: 0 } },
      { type: 'label', targetId: 'e0', label: 'x' },
    ]);
    complete.mockResolvedValue({ content: [{ type: 'text', text: 'r' }] } as AssistantMessage);

    await idleTick(ctx, handlers);

    expect(complete).not.toHaveBeenCalled();
  });

  it('counts only message entries toward the minimum branch length', async () => {
    const { complete, ctx, handlers } = harness([
      { type: 'model_change', provider: 'p', modelId: 'm' },
      { type: 'thinking_level_change', thinkingLevel: 'high' },
      ...messages(2),
    ]);
    complete.mockResolvedValue({ content: [{ type: 'text', text: 'r' }] } as AssistantMessage);

    await idleTick(ctx, handlers);

    expect(complete).not.toHaveBeenCalled();
  });
});
