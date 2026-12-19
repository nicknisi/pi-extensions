import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, lstatSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Value } from 'typebox/value';
import {
  BorderedLoader,
  initTheme,
  SessionManager,
  type KeybindingsManager,
  type SessionContext,
  type ExtensionAPI,
  type ExtensionContext,
  type Theme,
} from '@earendil-works/pi-coding-agent';
import { CURSOR_MARKER, getKeybindings, visibleWidth, type TUI } from '@earendil-works/pi-tui';
import councilExtension, { selectRuntimeFallbacks } from './index.js';
import { councilConfigPath, loadCouncil, saveCouncilDefaults } from './config.js';
import { CouncilPicker, type PickerResult } from './picker.js';
import {
  applySelection,
  compareVersions,
  parseModelId,
  resolveCouncilLineup,
  resolveOverrides,
  restoreSelection,
  selectionFromCouncil,
  SELECTION_ENTRY,
  type CouncilSelection,
} from './selection.js';

const { spawn, runtimeOptions } = vi.hoisted(() => ({
  spawn: vi.fn(),
  runtimeOptions: [] as Array<{ parent?: () => unknown }>,
}));
vi.mock('@nicknisi/pi-shared', async (original) => ({
  ...(await original<typeof import('@nicknisi/pi-shared')>()),
  createSubagentRuntime: (options: { parent?: () => unknown }) => {
    runtimeOptions.push(options);
    return { spawn };
  },
}));

const fable = 'anthropic/claude-fable-5-1';
const astra = 'openai-codex/gpt-6-astra';
const apiAstra = 'openai/gpt-6-astra';
const selection: CouncilSelection = {
  models: [fable, astra],
  chairman: fable,
  memberThinking: 'high',
  chairmanThinking: 'medium',
};
const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as Theme;
let dir: string;

function writeConfig(value: unknown, path = councilConfigPath()): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}

function harness(mode: ExtensionContext['mode'] = 'tui') {
  const registerTool = vi.fn();
  const sendMessage = vi.fn();
  const sendUserMessage = vi.fn();
  const registerMessageRenderer = vi.fn();
  const messages: SessionContext['messages'] = [];
  const commands = new Map<string, (args: string, ctx: ExtensionContext) => Promise<void>>();
  const events = new Map<string, (event: unknown, ctx: ExtensionContext) => void>();
  const entries: { type: 'custom'; customType: string; data: unknown }[] = [];
  const appendEntry = vi.fn((customType: string, data: unknown) => {
    entries.push({ type: 'custom', customType, data });
  });
  const setStatus = vi.fn();
  const setWidget = vi.fn();
  const notify = vi.fn();
  const select = vi.fn<ExtensionContext['ui']['select']>();
  const custom = vi.fn<ExtensionContext['ui']['custom']>();
  const confirm = vi.fn(async () => true);
  const editor = vi.fn<ExtensionContext['ui']['editor']>().mockResolvedValue('Compare designs.');
  const models = [
    { provider: 'anthropic', id: 'claude-fable-5-1', name: 'Claude Fable 5.1' },
    { provider: 'openai-codex', id: 'gpt-6-astra', name: 'GPT-6 Astra' },
    { provider: 'openai', id: 'gpt-6-astra', name: 'GPT-6 Astra' },
  ];
  const ctx = {
    cwd: dir,
    isIdle: () => true,
    isProjectTrusted: () => true,
    mode,
    hasUI: mode === 'tui' || mode === 'rpc',
    modelRegistry: { getAvailable: () => models },
    scopedModels: [{ model: models[0] }],
    sessionManager: {
      getBranch: () =>
        [...messages.map((message) => ({ type: 'message', message })), ...entries].map((entry, i) => ({
          ...entry,
          id: String(i),
          parentId: i ? String(i - 1) : null,
        })),
    },
    ui: { setStatus, setWidget, notify, select, custom, confirm, editor, theme },
  } as unknown as ExtensionContext;
  const pi = {
    registerTool,
    sendMessage,
    sendUserMessage,
    registerMessageRenderer,
    registerCommand: (name: string, definition: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) =>
      commands.set(name, definition.handler),
    on: (name: string, handler: (event: unknown, ctx: ExtensionContext) => void) => events.set(name, handler),
    appendEntry,
    getActiveTools: () => ['llm_council'],
    getAllTools: () => [{ name: 'llm_council' }],
    setActiveTools: vi.fn(),
  } as unknown as ExtensionAPI;
  councilExtension(pi);
  const tool = registerTool.mock.calls[0]![0];
  const reviewTool = registerTool.mock.calls.find(([t]) => t.name === 'council_review')![0];
  const review = async (args = {}, signal?: AbortSignal, onUpdate = vi.fn()) => {
    const result = await reviewTool.execute(
      'round',
      { brief: 'Review the attached patch', ...args },
      signal,
      onUpdate,
      ctx,
    );
    messages.push({
      role: 'toolResult',
      toolCallId: 'round',
      toolName: 'council_review',
      timestamp: 1,
      isError: false,
      ...result,
    });
    return result;
  };
  const run = (args: { models?: string[]; chairman?: string } = {}) =>
    tool.execute('test', { question: 'Compare designs.', ...args }, undefined, vi.fn(), ctx);
  return {
    ctx,
    entries,
    appendEntry,
    setStatus,
    setWidget,
    notify,
    select,
    custom,
    confirm,
    editor,
    messages,
    sendMessage,
    sendUserMessage,
    review,
    reviewTool,
    registerMessageRenderer,
    commands,
    events,
    run,
    tool,
  };
}

function runProgressDialog(h: ReturnType<typeof harness>, cancel = false): void {
  h.custom.mockImplementationOnce(
    (factory) =>
      new Promise((resolve) => {
        const view = factory(
          { requestRender: vi.fn() } as unknown as TUI,
          theme,
          getKeybindings() as KeybindingsManager,
          (result) => {
            void Promise.resolve(view).then((component) => component.dispose?.());
            resolve(result);
          },
        );
        expect(view).toBeInstanceOf(BorderedLoader);
        if (cancel) void Promise.resolve(view).then((component) => component.handleInput?.('\x1b'));
      }),
  );
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pi-council-test-'));
  vi.stubEnv('PI_CODING_AGENT_DIR', dir);
  initTheme('dark', false);
  spawn
    .mockReset()
    .mockResolvedValue({ ok: true, text: 'Answer', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } });
  writeConfig({
    member: {
      council: [{ model: fable, systemPrompt: 'Be skeptical.', label: 'Skeptic' }],
      defaultSystemPrompt: 'Default persona.',
      tools: ['read'],
    },
    chairman: { model: fable, displayName: 'Fable' },
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe('council selection and execution', () => {
  it('keeps the tool schema free of keywords OpenAI strict mode rejects', () => {
    expect(JSON.stringify(harness().tool.parameters)).not.toContain('uniqueItems');
  });

  it('asks a question, runs the selected council with conversation context, and displays its answer', async () => {
    const h = harness();
    h.messages.push({ role: 'user', content: 'The existing design uses SQLite.', timestamp: 1 });
    h.editor.mockResolvedValue('Should we keep it?');
    h.entries.push({ type: 'custom', customType: SELECTION_ENTRY, data: selection });
    runProgressDialog(h);
    await h.commands.get('council')!('', h.ctx);
    expect(h.editor).toHaveBeenCalledTimes(1);
    expect(h.custom).toHaveBeenCalledTimes(1); // Progress only, no launch confirmation.
    expect(h.confirm).not.toHaveBeenCalled();
    expect(h.setWidget).toHaveBeenCalledWith(
      'llm-council-question',
      [
        `Members: ${fable} + ${astra}`,
        `Synthesizer: ${fable}`,
        'Conversation context included · /council settings to change models',
      ],
      { placement: 'belowEditor' },
    );
    expect(h.setWidget).toHaveBeenLastCalledWith('llm-council-question', undefined);
    expect(h.appendEntry).not.toHaveBeenCalled();
    expect(h.notify.mock.calls.filter(([, level]) => level === 'error')).toEqual([]);
    expect(spawn.mock.calls.map(([args]) => args.model)).toEqual([fable, astra, fable]);
    const [chairmanArgs] = spawn.mock.calls.at(-1)!;
    for (const [args] of spawn.mock.calls.slice(0, -1)) {
      expect(args.prompt).toContain('Should we keep it?');
      expect(args.prompt).toContain('The existing design uses SQLite.');
    }
    // The chairman gets the bare question plus member answers, not the conversation context.
    expect(chairmanArgs.agent).toBe('chairman');
    expect(chairmanArgs.prompt).toContain('Question: Should we keep it?\n');
    expect(chairmanArgs.prompt).not.toContain('The existing design uses SQLite.');
    expect(chairmanArgs.prompt).not.toContain('Conversation context');
    expect(h.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        customType: 'llm-council-result',
        content: expect.stringContaining('Answer'),
        display: true,
      }),
    );
  });

  it('runs explicit questions without prompting and forwards only the compacted active branch', async () => {
    const h = harness();
    const session = SessionManager.inMemory(dir);
    const first = session.appendMessage({ role: 'user', content: 'Old raw history', timestamp: 1 });
    const kept = session.appendMessage({ role: 'user', content: 'Kept context', timestamp: 2 });
    session.appendCompaction('Summary: we chose SQLite.', kept, 100);
    Object.assign(h.ctx, { sessionManager: session });
    runProgressDialog(h);
    await h.commands.get('council')!('Compare designs.', h.ctx);
    expect(h.editor).not.toHaveBeenCalled();
    expect(h.setWidget).not.toHaveBeenCalled();
    expect(h.confirm).not.toHaveBeenCalled();
    expect(h.custom).toHaveBeenCalledTimes(1);
    expect(spawn.mock.calls.map(([args]) => args.model)).toEqual([fable, fable]);
    expect(spawn.mock.calls[0]![0].prompt).toContain('Compare designs.');
    expect(spawn.mock.calls[0]![0].prompt).toContain('Summary: we chose SQLite.');
    expect(spawn.mock.calls[0]![0].prompt).toContain('Kept context');
    expect(spawn.mock.calls[0]![0].prompt).not.toContain('Old raw history');
    session.branch(first);
    spawn.mockClear();
    runProgressDialog(h);
    await h.commands.get('council')!('', h.ctx);
    expect(spawn.mock.calls[0]![0].prompt).toContain('Old raw history');
    expect(spawn.mock.calls[0]![0].prompt).not.toContain('Kept context');
  });

  it('does not persist or run when the question is cancelled or empty, and clears the lineup widget', async () => {
    const h = harness();
    h.editor.mockResolvedValueOnce(undefined).mockResolvedValueOnce('   ');
    await h.commands.get('council')!('', h.ctx);
    await h.commands.get('council')!('', h.ctx);
    expect(h.custom).not.toHaveBeenCalled();
    expect(h.setWidget).toHaveBeenLastCalledWith('llm-council-question', undefined);
    expect(h.appendEntry).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
    expect(h.sendMessage).not.toHaveBeenCalled();
  });

  it('cancels running members without starting synthesis or posting a late result', async () => {
    const h = harness();
    h.entries.push({ type: 'custom', customType: SELECTION_ENTRY, data: selection });
    runProgressDialog(h, true);
    spawn.mockImplementation(
      ({ signal }) =>
        new Promise((resolve) => {
          signal.addEventListener('abort', () => resolve({ ok: true, text: 'Late answer' }), { once: true });
        }),
    );
    await h.commands.get('council')!('', h.ctx);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(spawn.mock.calls.every(([args]) => args.signal.aborted)).toBe(true);
    expect(h.sendMessage).not.toHaveBeenCalled();
    expect(h.notify).toHaveBeenLastCalledWith('Council cancelled.', 'info');
  });

  it('displays failed member and synthesizer outcomes instead of claiming success', async () => {
    const h = harness();
    spawn.mockResolvedValue({ ok: false, text: '', error: 'Provider unavailable' });
    h.entries.push({ type: 'custom', customType: SELECTION_ENTRY, data: selection });
    runProgressDialog(h);
    await h.commands.get('council')!('', h.ctx);
    // astra retries on the other authenticated provider (openai/gpt-6-astra) before failing.
    expect(spawn.mock.calls.map(([args]) => args.model)).toEqual([fable, astra, apiAstra]);
    expect(h.sendMessage.mock.calls[0]![0].content).toContain('Council failed');
    expect(h.sendMessage.mock.calls[0]![0].details.members[0].error).toBe('Provider unavailable');
    spawn
      .mockClear()
      .mockResolvedValue({ ok: false, text: 'Partial synthesis', error: 'Connection lost' })
      .mockResolvedValueOnce({ ok: true, text: 'Member answer' });
    h.entries.push({ type: 'custom', customType: SELECTION_ENTRY, data: { ...selection, models: [fable] } });
    runProgressDialog(h);
    await h.commands.get('council')!('', h.ctx);
    expect(spawn).toHaveBeenCalledTimes(2);
    const message = h.sendMessage.mock.calls[1]![0];
    expect(message.content).toContain('Council synthesis failed: Connection lost');
    expect(message.content).toContain('Incomplete synthesis:');
    expect(message.content).toContain('Partial synthesis');
    const renderer = h.registerMessageRenderer.mock.calls[0]![1];
    expect(
      renderer(message, { expanded: false, keyText: () => 'ctrl+o' }, theme)
        .render(100)
        .join('\n'),
    ).toContain('Connection lost');
  });

  it('fails before starting when no configured member matches any available model', async () => {
    const h = harness();
    h.entries.push({
      type: 'custom',
      customType: SELECTION_ENTRY,
      data: { ...selection, models: ['openai-codex/gpt-6'] },
    });
    runProgressDialog(h);
    await h.commands.get('council')!('Compare designs.', h.ctx);
    expect(h.notify).toHaveBeenCalledWith(expect.stringContaining('/council settings'), 'error');
    expect(h.editor).not.toHaveBeenCalled();
    expect(h.custom).not.toHaveBeenCalled();
    expect(h.appendEntry).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

  it('marks failed councils as tool errors while keeping details for the UI', async () => {
    const h = harness();
    spawn.mockResolvedValue({ ok: false, text: '', error: 'Provider unavailable' });
    const allFailed = await h.run();
    expect(allFailed).toMatchObject({ isError: true, details: { stage: 'error' } });
    spawn.mockReset().mockResolvedValueOnce({ ok: true, text: 'Member answer' }).mockResolvedValue({
      ok: false,
      text: '',
      error: 'Connection lost',
    });
    expect(await h.run()).toMatchObject({ isError: true, details: { stage: 'complete' } });
    spawn.mockReset().mockResolvedValue({ ok: true, text: 'Answer' });
    expect((await h.run()).isError).toBeUndefined();

    const header = (isError: boolean) =>
      h.tool.renderCall({ question: 'Q' }, theme, { isPartial: false, isError, state: {} }).render(80).join('\n');
    expect(header(true)).toContain('✗');
    expect(header(false)).toContain('✓');
    const errorTree = h.tool
      .renderResult({ content: allFailed.content, details: allFailed.details }, { expanded: false }, theme, {
        state: {},
        keyText: () => '',
      })
      .render(100)
      .join('\n');
    expect(errorTree).toContain('Not run');
    expect(errorTree).not.toContain('Waiting for members');
  });

  it('stops the header spinner once its tool call is no longer running', async () => {
    vi.useFakeTimers();
    try {
      const h = harness();
      let finish!: (value: unknown) => void;
      spawn.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
      const renderCtx = { isPartial: true, toolCallId: 'test', state: {} as any, invalidate: vi.fn() };
      // Not running yet (e.g. a restored call with no result): no interval.
      h.tool.renderCall({ question: 'Q' }, theme, renderCtx);
      expect(renderCtx.state.spinnerInterval).toBeUndefined();
      const running = h.run();
      await vi.waitFor(() => expect(spawn).toHaveBeenCalled());
      h.tool.renderCall({ question: 'Q' }, theme, renderCtx);
      expect(renderCtx.state.spinnerInterval).toBeDefined();
      vi.advanceTimersByTime(200);
      expect(renderCtx.invalidate).toHaveBeenCalled();
      // The component is dropped without a final render; the interval must still stop.
      finish({ ok: true, text: 'Answer' });
      spawn.mockResolvedValue({ ok: true, text: 'Answer' });
      await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
      await running;
      vi.advanceTimersByTime(200);
      expect(renderCtx.state.spinnerInterval).toBeUndefined();
      renderCtx.invalidate.mockClear();
      vi.advanceTimersByTime(1000);
      expect(renderCtx.invalidate).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses configured defaults unchanged when no overrides are supplied', async () => {
    const h = harness();
    await h.run();
    expect(spawn.mock.calls.map(([args]) => args.model)).toEqual([fable, fable]);
    expect(spawn.mock.calls[0]![0]).toMatchObject({ tools: ['read'], systemPrompt: 'Be skeptical.' });
  });

  it('applies per-call overrides without persisting or changing the next run', async () => {
    const h = harness();
    await h.run({ models: [astra], chairman: astra });
    expect(spawn.mock.calls.map(([args]) => args.model)).toEqual([astra, astra]);
    expect(spawn.mock.calls[0]![0].systemPrompt).toBe('Default persona.');
    expect(h.appendEntry).not.toHaveBeenCalled();
    spawn.mockClear();
    await h.run();
    expect(spawn.mock.calls.map(([args]) => args.model)).toEqual([fable, fable]);
  });

  it('gives member runs the session context as their parent registry', () => {
    const h = harness();
    const { parent } = runtimeOptions.at(-1)!;
    expect(parent?.()).toBeUndefined();
    h.events.get('session_start')!({}, h.ctx);
    expect(parent?.()).toBe(h.ctx);
  });

  it('restores active-branch selections, clears them on branch navigation, and supports reset', async () => {
    const h = harness();
    h.entries.push({ type: 'custom', customType: SELECTION_ENTRY, data: selection });
    h.events.get('session_start')!({}, h.ctx);
    expect(h.setStatus).toHaveBeenLastCalledWith('llm-council', expect.stringContaining('Council:'));
    await h.run();
    expect(spawn.mock.calls.map(([args]) => args.model)).toEqual([fable, astra, fable]);
    expect(spawn.mock.calls[0]![0].thinkingLevel).toBe('high');
    await h.commands.get('council')!('reset', h.ctx);
    expect(restoreSelection(h.ctx)).toBeUndefined();
    expect(h.setStatus).toHaveBeenLastCalledWith('llm-council', undefined);
    h.entries.splice(0);
    h.events.get('session_tree')!({}, h.ctx);
    expect(h.setStatus).toHaveBeenLastCalledWith('llm-council', undefined);
  });

  it('resolves unique names, asks for ambiguous providers, and preserves the selected provider', async () => {
    const h = harness();
    h.select.mockResolvedValue(astra);
    expect(await resolveOverrides({ models: ['Fable 5.1', 'gpt-6-astra'] }, h.ctx)).toEqual({ models: [fable, astra] });
    expect(h.select).toHaveBeenCalledWith(expect.any(String), [astra, apiAstra], undefined);
  });

  it('fails before spawning on headless ambiguity, unknown names, or duplicate members', async () => {
    const h = harness('print');
    await expect(h.run({ models: ['gpt-6-astra'] })).rejects.toThrow('Ambiguous');
    await expect(h.run({ models: ['missing'] })).rejects.toThrow('/login');
    await expect(h.run({ models: [fable, 'Fable 5.1'] })).rejects.toThrow('distinct');
    expect(spawn).not.toHaveBeenCalled();
    expect(h.select).not.toHaveBeenCalled();
  });

  it('does not start a partial council when model selection is cancelled', async () => {
    const h = harness();
    h.select.mockResolvedValue(undefined);
    await expect(h.run({ models: [fable, 'gpt-6-astra'] })).rejects.toThrow('cancelled');
    expect(spawn).not.toHaveBeenCalled();
  });

  it('serializes ambiguity dialogs across parallel calls and recovers after cancellation', async () => {
    const h = harness();
    let resolveChoice!: (value: string | undefined) => void;
    const firstChoice = new Promise<string | undefined>((resolve) => {
      resolveChoice = resolve;
    });
    h.select.mockReturnValueOnce(firstChoice).mockResolvedValueOnce(astra);
    const first = h.run({ models: ['gpt-6-astra'] });
    const rejected = expect(first).rejects.toThrow('cancelled');
    const second = h.run({ models: ['gpt-6-astra'] });
    await vi.waitFor(() => expect(h.select).toHaveBeenCalledTimes(1));
    resolveChoice(undefined);
    await rejected;
    await second;
    expect(h.select).toHaveBeenCalledTimes(2);
    expect(spawn.mock.calls.map(([args]) => args.model)).toEqual([astra, fable]);
  });

  it('honors aborts before resolving and spawning', async () => {
    const h = harness();
    await expect(resolveOverrides({ models: [fable] }, h.ctx, AbortSignal.abort())).rejects.toThrow();
    expect(spawn).not.toHaveBeenCalled();
  });

  it('applies picker results only on Apply and leaves cancelled edits untouched', async () => {
    const h = harness();
    h.custom.mockResolvedValue(null);
    await h.commands.get('council')!('settings', h.ctx);
    expect(h.appendEntry).not.toHaveBeenCalled();
    h.custom.mockResolvedValue({ selection, saveDefault: false });
    await h.commands.get('council')!('settings', h.ctx);
    expect(h.editor).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
    expect(restoreSelection(h.ctx)).toEqual(selection);
    expect(loadCouncil(dir, true).member.council).toHaveLength(1);
  });

  it('requires explicit confirmation to save defaults and guards non-TUI modes', async () => {
    const h = harness();
    h.custom.mockResolvedValue({ selection, saveDefault: true });
    h.confirm.mockResolvedValue(false);
    await h.commands.get('council')!('settings', h.ctx);
    expect(h.appendEntry).not.toHaveBeenCalled();
    expect(loadCouncil(dir, true).member.council).toHaveLength(1);
    const rpc = harness('rpc');
    await rpc.commands.get('council')!('', rpc.ctx);
    expect(rpc.custom).not.toHaveBeenCalled();
  });
});

describe('Council review', () => {
  const clean = { score: 10, satisfied: true, summary: 'Looks good', findings: [] };
  const issue = { severity: 'blocking', location: 'parser.ts:7', finding: 'Drops zero', evidence: 'if (!n) return' };
  const answer = (data: unknown) => ({ ok: true, data, text: JSON.stringify(data) });

  it('routes review requests through the skill without granting implicit writes or breaking ordinary questions', async () => {
    const h = harness();
    const command = h.commands.get('council')!;
    await command('review 9', h.ctx);
    expect(h.sendUserMessage).toHaveBeenCalledWith(
      expect.stringMatching(/9\/10.*skills\/council\/SKILL.md.*No code changes.*Do not edit the PR/),
    );
    await command('review 9 --fix --pr', h.ctx);
    expect(h.sendUserMessage).toHaveBeenCalledWith(
      expect.stringMatching(/Fix verified.*Update the open PR description/),
    );
    await command('review 11', h.ctx);
    await command('review --force', h.ctx);
    expect(h.sendUserMessage).toHaveBeenCalledTimes(2);
    expect(h.notify).toHaveBeenCalledTimes(2);
    expect(spawn).not.toHaveBeenCalled();
    runProgressDialog(h);
    await command('review this design?', h.ctx);
    expect(spawn.mock.calls.at(-1)![0].agent).toBe('chairman');
  });

  it('runs isolated parallel reviewers, returning even a lone blocker without synthesis', async () => {
    const h = harness();
    writeConfig({
      member: { tools: ['bash', 'write'], extensions: ['danger'], skills: ['other'], contextFiles: true },
      review: { models: [fable, astra] },
    });
    let finish!: (result: unknown) => void;
    spawn
      .mockImplementationOnce(() => new Promise((done) => (finish = done)))
      .mockResolvedValueOnce(answer({ ...clean, findings: [issue] }));
    const update = vi.fn();
    const pending = h.review({ target: 9 }, undefined, update);
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
    expect(update.mock.calls.at(-1)![0].details.members[1].status).toBe('done');
    finish(answer(clean));
    const result = await pending;
    expect(spawn).toHaveBeenCalledTimes(2);
    for (const [opts] of spawn.mock.calls) {
      expect(opts).toMatchObject({
        tools: ['read', 'grep', 'find', 'ls'],
        extensionPaths: [],
        skillPaths: [],
        includeContextFiles: false,
        thinkingLevel: 'high',
        prompt: 'Review the attached patch',
      });
      expect(opts.systemPrompt).not.toContain('9/10');
      expect(Value.Check(opts.outputSchema, { ...clean, score: 11 })).toBe(false);
      expect(Value.Check(opts.outputSchema, { ...clean, score: null })).toBe(true);
      expect(Value.Check(opts.outputSchema, { ...clean, findings: [issue] })).toBe(true);
    }
    expect(result.details.passed).toBe(false);
    expect(result.content[0].text).toContain('Looks good');
    expect(result.content[0].text).toContain('parser.ts:7: Drops zero Evidence: if (!n) return');
  });

  it('pins the actual lineup on this branch, keeps history out of fresh prompts and enforces the cap', async () => {
    const h = harness();
    writeConfig({ review: { maxRounds: 2, thinking: 'medium' } });
    spawn.mockResolvedValueOnce(answer({ ...clean, score: 8 })).mockResolvedValue(answer(clean));
    const first = await h.review({ models: [fable, astra], target: 9 });
    expect(first.details.passed).toBe(false);
    const reviewId = first.details.history.id;
    writeConfig({ review: { models: [apiAstra] } });
    await expect(h.review({ reviewId, target: 7 })).rejects.toThrow(/fixed/);
    const second = await h.review({ reviewId, changes: 'Fixed zero handling', brief: 'Updated patch' });
    expect(second.details.passed).toBe(true);
    expect(second.content[0].text).toContain(`| ${fable} | 8/10 | 10/10 |`);
    expect(second.content[0].text).toContain('Fixed zero handling');
    expect(first.details.history.rounds).toHaveLength(1);
    for (const [opts] of spawn.mock.calls.slice(2)) {
      expect(opts).toMatchObject({ prompt: 'Updated patch', thinkingLevel: 'medium' });
      expect(opts.systemPrompt).not.toContain('Fixed zero handling');
    }
    const compact = h.reviewTool.renderResult(second, { expanded: false }, theme, {
      state: {},
      keyText: () => 'ctrl+o',
    });
    expect(compact.render(90).join('\n')).toContain('8/10 → 10/10');
    const expanded = h.reviewTool.renderResult(second, { expanded: true }, theme, {});
    expect(expanded.render(90).join('\n')).toContain('Fixed zero handling');
    await expect(h.review({ reviewId })).rejects.toThrow(/limit/);
    h.messages.length = 0;
    await expect(h.review({ reviewId })).rejects.toThrow(/not found/);
    expect(spawn).toHaveBeenCalledTimes(4);
  });

  it('never fabricates scores or drops failed reviewers and stops on cancellation', async () => {
    const h = harness();
    const noScore = { satisfied: true, findings: [], summary: 'OK' };
    spawn.mockResolvedValue(answer(noScore));
    const missing = await h.review({ models: [fable], target: 9 });
    expect(missing.content[0].text).toContain(`| ${fable} | no score |`);
    expect(missing.details.passed).toBe(false);
    expect((await h.review({ models: [fable] })).details.passed).toBe(true);
    spawn.mockResolvedValueOnce({ ok: false, kind: 'schema_invalid', error: 'Invalid answer' });
    const partial = await h.review({ models: [fable, astra] });
    expect(partial.details.passed).toBe(false);
    expect(partial.content[0].text).toContain('Invalid answer');
    expect(partial.content[0].text).toContain('satisfied: OK');
    spawn.mockRejectedValueOnce(new Error('Offline'));
    expect((await h.review({ models: [fable] })).isError).toBe(true);
    await expect(h.review({ models: [fable] }, AbortSignal.abort())).rejects.toThrow();
    expect(spawn).toHaveBeenCalledTimes(5);
  });

  it('prefers three flagship providers, warns on reduced diversity and keeps review settings independent', async () => {
    const h = harness();
    spawn.mockResolvedValue(answer(clean));
    expect((await h.review()).content[0].text).toContain('Reduced diversity');
    const catalog = h.ctx.modelRegistry.getAvailable();
    catalog.push(
      { ...catalog[0]!, provider: 'anthropic', id: 'claude-opus-5' },
      { ...catalog[0]!, provider: 'google', id: 'gemini-3-pro' },
    );
    const auto = await h.review();
    expect(auto.details.history.models).toEqual(
      expect.arrayContaining([fable, 'google/gemini-3-pro', expect.stringContaining('gpt-6-astra')]),
    );
    expect(auto.details.history.warnings).toEqual([]);
    writeConfig({ review: { models: [astra], maxRounds: 2 } });
    writeConfig(
      { review: { models: [apiAstra], maxRounds: 0, thinking: 'low' } },
      join(dir, '.pi/configs/llm-council.json'),
    );
    expect(loadCouncil(dir, false).review.models).toEqual([astra]);
    expect(loadCouncil(dir, true).review).toEqual({ models: [apiAstra], maxRounds: 2, thinking: 'low' });
    await saveCouncilDefaults({ ...selection, reviewModels: [fable] });
    expect(loadCouncil(dir, false).review).toEqual({ models: [fable], maxRounds: 2, thinking: 'high' });
  });

  it('saves automatic reviewers from a trusted project over an explicit global lineup', async () => {
    writeConfig({ review: { models: [astra], maxRounds: 2 } });
    writeConfig({ review: { models: [] } }, join(dir, '.pi/configs/llm-council.json'));
    await saveCouncilDefaults(selectionFromCouncil(loadCouncil(dir, true)));
    expect(loadCouncil(dir, false).review).toMatchObject({ models: [], maxRounds: 2 });
  });

  it('keeps small fractional scores in decimal notation for the PR table', async () => {
    const h = harness();
    spawn.mockResolvedValue(answer({ ...clean, score: 1e-7 }));
    const result = await h.review({ models: [astra] });
    expect(result.content[0].text).toContain(`| ${astra} | 0.0000001/10 |`);
  });

  it('saves a reviewer-only change even when the question lineup cannot run', async () => {
    const h = harness();
    writeConfig({ member: { council: [{ model: 'missing/ordinary' }] }, chairman: { model: 'missing/chair' } });
    h.custom.mockResolvedValue({
      selection: { ...selection, models: ['missing/ordinary'], chairman: 'missing/chair', reviewModels: [astra] },
      saveDefault: false,
    });
    await h.commands.get('council')!('settings', h.ctx);
    expect(restoreSelection(h.ctx)?.reviewModels).toEqual([astra]);
    expect(h.setStatus).toHaveBeenCalledWith('llm-council', expect.stringContaining('review: GPT-6 Astra'));
    spawn.mockResolvedValue(answer(clean));
    expect((await h.review()).details.history.models).toEqual([astra]);
  });

  it('selects reviewers independently in the native picker', () => {
    const h = harness();
    const done = vi.fn();
    const picker = new CouncilPicker(h.ctx, theme, selection, done);
    down(picker, 6);
    picker.handleInput('\r');
    expect(picker.render(120).join('\n')).toContain('Reviewers');
    picker.handleInput(' ');
    picker.handleInput('\r');
    picker.handleInput('\r');
    expect(done).toHaveBeenCalledWith({ selection: { ...selection, reviewModels: [fable] }, saveDefault: false });
  });
});

describe('config persistence', () => {
  it('reloads defaults immediately, preserves unrelated settings/personas, and respects project overrides', async () => {
    writeConfig({
      shared: { spinner: { interval: 100 } },
      extra: 'keep',
      member: {
        council: [{ model: fable, systemPrompt: 'Original persona.' }],
        tools: ['read'],
        defaultSystemPrompt: 'New persona.',
      },
      chairman: { model: fable, displayName: 'Old name', systemPrompt: 'Synthesize.' },
    });
    await saveCouncilDefaults({ ...selection, chairman: astra });
    const saved = JSON.parse(readFileSync(councilConfigPath(), 'utf8'));
    expect(saved).toMatchObject({
      extra: 'keep',
      shared: { spinner: { interval: 100 } },
      member: { tools: ['read'] },
      chairman: { systemPrompt: 'Synthesize.' },
    });
    expect(loadCouncil(dir, true).member.council.map((m) => m.systemPrompt)).toEqual([
      'Original persona.',
      'New persona.',
    ]);
    expect(loadCouncil(dir, true).chairman.displayName).toBeUndefined();
    writeConfig({ chairman: { model: apiAstra } }, join(dir, '.pi/configs/llm-council.json'));
    expect(loadCouncil(dir, true).chairman.model).toBe(apiAstra);
    expect(applySelection(loadCouncil(dir, true), selection).chairman.model).toBe(fable);
  });

  it('preserves personas and labels when a bare configured model ID becomes canonical', async () => {
    writeConfig({
      member: {
        council: [{ model: 'claude-fable-5-1', systemPrompt: 'Keep me.', label: 'Skeptic', displayName: 'Fable' }],
      },
      chairman: { model: 'claude-fable-5-1', displayName: 'Chair Fable' },
    });
    expect(applySelection(loadCouncil(dir, true), selection).member.council[0]).toMatchObject({
      model: fable,
      systemPrompt: 'Keep me.',
      label: 'Skeptic',
    });
    await saveCouncilDefaults(selection);
    expect(loadCouncil(dir, true).member.council[0]).toMatchObject({
      model: fable,
      systemPrompt: 'Keep me.',
      label: 'Skeptic',
      displayName: 'Fable',
    });
    expect(loadCouncil(dir, true).chairman.displayName).toBe('Chair Fable');
  });

  it('preserves default thinking when saving and reloading global or project settings', async () => {
    await saveCouncilDefaults({ ...selection, memberThinking: null, chairmanThinking: null });
    expect(loadCouncil(dir, true).member.thinking).toBeNull();
    expect(loadCouncil(dir, true).chairman.thinking).toBeNull();
    writeConfig({ member: { thinking: 'high' }, chairman: { thinking: 'high' } });
    writeConfig(
      { member: { thinking: null }, chairman: { thinking: null } },
      join(dir, '.pi/configs/llm-council.json'),
    );
    expect(loadCouncil(dir, true).member.thinking).toBeNull();
    expect(loadCouncil(dir, true).chairman.thinking).toBeNull();
  });

  it('ignores project config for untrusted projects', () => {
    writeConfig(
      { member: { council: [{ model: astra }], tools: ['bash', 'write'] }, chairman: { model: apiAstra } },
      join(dir, '.pi/configs/llm-council.json'),
    );
    expect(loadCouncil(dir, true)).toMatchObject({
      member: { council: [{ model: astra }], tools: ['bash', 'write'] },
      chairman: { model: apiAstra },
    });
    expect(loadCouncil(dir, false)).toMatchObject({
      member: { council: [{ model: fable }], tools: ['read'] },
      chairman: { model: fable },
    });
    const h = harness();
    Object.assign(h.ctx, { isProjectTrusted: () => false });
    return h.run().then(() => {
      expect(spawn.mock.calls[0]![0]).toMatchObject({ model: fable, tools: ['read'] });
    });
  });

  it('tolerates malformed config shapes instead of throwing', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const project = join(dir, '.pi/configs/llm-council.json');
    writeConfig(null, project);
    expect(loadCouncil(dir, true).member.council.map((m) => m.model)).toEqual([fable]);
    writeConfig({ member: { council: 'nope' } }, project);
    expect(loadCouncil(dir, true).member.council.map((m) => m.model)).toEqual([fable]);
    writeConfig({ member: { council: [null, { label: 'x' }, { model: '' }, { model: astra }] } }, project);
    expect(loadCouncil(dir, true).member.council).toEqual([expect.objectContaining({ model: astra, label: '1' })]);
    writeConfig({ member: { council: [null, { model: '' }] } }, project);
    expect(loadCouncil(dir, true).member.council.map((m) => m.model)).toEqual([fable]);
    writeConfig({ member: { council: [] } }, project);
    expect(loadCouncil(dir, true).member.council.map((m) => m.model)).toEqual([fable]);
    writeConfig({ member: { council: [astra] } }, project);
    expect(loadCouncil(dir, true).member.council.map((m) => m.model)).toEqual([fable]);
    writeConfig({ member: { council: [{ model: astra }] } }, project);
    writeConfig([1, 2]);
    expect(loadCouncil(dir, true).member.council.map((m) => m.model)).toEqual([astra]);
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });

  it('saves defaults over malformed member.council values, keeping metadata from valid entries', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    writeConfig({ member: { council: 'nope' } });
    await saveCouncilDefaults(selection);
    expect(loadCouncil(dir, true).member.council.map((m) => m.model)).toEqual(selection.models);
    writeConfig({ member: { council: [null, 'x', { model: fable, systemPrompt: 'Keep me.', label: 'Skeptic' }] } });
    await saveCouncilDefaults(selection);
    expect(loadCouncil(dir, true).member.council[0]).toMatchObject({
      model: fable,
      systemPrompt: 'Keep me.',
      label: 'Skeptic',
    });
    error.mockRestore();
  });

  it('updates symlink targets without replacing links and refuses to overwrite malformed config', async () => {
    const target = join(dir, 'real-config.json');
    writeFileSync(target, '{"extra":true}');
    rmSync(councilConfigPath());
    symlinkSync(target, councilConfigPath());
    await saveCouncilDefaults(selection);
    expect(lstatSync(councilConfigPath()).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(target, 'utf8')).extra).toBe(true);
    writeFileSync(target, '{ broken');
    await expect(saveCouncilDefaults(selection)).rejects.toThrow();
    expect(readFileSync(target, 'utf8')).toBe('{ broken');
  });
});

function down(picker: CouncilPicker, count: number): void {
  for (let i = 0; i < count; i++) picker.handleInput('\x1b[B');
}

function type(picker: CouncilPicker, text: string): void {
  for (const char of text) picker.handleInput(char);
}

function expectFits(picker: CouncilPicker): void {
  for (const width of [40, 80, 120])
    expect(picker.render(width).every((line) => visibleWidth(line) <= width)).toBe(true);
}

describe('native council picker keyboard behavior', () => {
  it('defaults to saving the lineup in settings, never removing a member', () => {
    const h = harness();
    const done = vi.fn<(result: PickerResult | null) => void>();
    const picker = new CouncilPicker(h.ctx, theme, selection, done);
    expectFits(picker);
    picker.handleInput('\r');
    expect(done).toHaveBeenCalledWith({ selection, saveDefault: false });
  });

  it('immediately searches all providers, keeps selected models visible, and toggles while searching', () => {
    const h = harness();
    const done = vi.fn<(result: PickerResult | null) => void>();
    const picker = new CouncilPicker(h.ctx, theme, { ...selection, models: [fable] }, done);
    down(picker, 1);
    picker.handleInput('\r'); // Members
    const initial = picker.render(120).join('\n');
    expect(initial).toContain('[x] Claude Fable 5.1');
    expect(initial).toContain('[ ] GPT-6 Astra · openai');
    expect(initial).toContain('[ ] GPT-6 Astra · openai-codex');
    expect(initial).not.toContain('Show all available models');
    type(picker, 'openai-codex');
    expect(picker.render(120).join('\n')).not.toContain('Claude Fable');
    picker.handleInput(' '); // Toggle without losing the query or selection
    picker.invalidate();
    const checked = picker.render(120).join('\n');
    expect(checked).toContain('[x] GPT-6 Astra · openai-codex');
    expect(checked).toContain('Members · 2 selected');
    expect(checked).toContain(astra);
    expect(checked).not.toContain('Claude Fable');
    expectFits(picker);
    picker.handleInput('\r'); // Keep choices, return to Apply
    expect(picker.render(120).join('\n')).toContain('Members (2)');
    expectFits(picker);
    expect(done).not.toHaveBeenCalled();
    picker.handleInput('\r'); // Apply
    expect(done).toHaveBeenCalledWith({ selection, saveDefault: false });
  });

  it('keeps the highlighted provider when only the search cursor moves', () => {
    const h = harness();
    const done = vi.fn();
    const picker = new CouncilPicker(h.ctx, theme, { ...selection, models: [fable] }, done);
    down(picker, 1);
    picker.handleInput('\r');
    type(picker, 'Astra');
    down(picker, 1); // Codex, not API
    picker.handleInput('\x1b[D'); // Move the search cursor without changing the query
    picker.handleInput(' ');
    picker.handleInput('\r');
    picker.handleInput('\r');
    expect(done).toHaveBeenCalledWith({ selection, saveDefault: false });
  });

  it('forwards focus to the active search input for IME cursor positioning', () => {
    const h = harness();
    const picker = Object.assign(new CouncilPicker(h.ctx, theme, selection, vi.fn()), { focused: true });
    down(picker, 1);
    picker.handleInput('\r');
    expect(picker.render(100).join('\n')).toContain(CURSOR_MARKER);
    picker.focused = false;
    expect(picker.render(100).join('\n')).not.toContain(CURSOR_MARKER);
    picker.focused = true;
    picker.handleInput('\x1b');
    expect(picker.render(100).join('\n')).not.toContain(CURSOR_MARKER);
  });

  it('cancels checklist edits on Escape and discards the whole draft on the main screen', () => {
    const h = harness();
    const done = vi.fn();
    const picker = new CouncilPicker(h.ctx, theme, selection, done);
    down(picker, 1);
    picker.handleInput('\r');
    picker.handleInput(' '); // Uncheck a member
    expect(picker.render(120).join('\n')).toContain('Members · 1 selected');
    picker.handleInput('\x1b'); // Cancel submenu
    expect(picker.render(120).join('\n')).toContain('Members (2)');
    picker.handleInput('\x1b'); // Cancel picker
    expect(done).toHaveBeenCalledWith(null);
    expect(selection.models).toEqual([fable, astra]);
  });

  it('prevents duplicate members and blocks applying an empty lineup', () => {
    const h = harness();
    const done = vi.fn();
    const picker = new CouncilPicker(h.ctx, theme, { ...selection, models: [fable] }, done);
    down(picker, 1);
    picker.handleInput('\r');
    type(picker, 'Fable');
    picker.handleInput(' '); // Remove
    picker.handleInput(' '); // Add once
    expect(picker.render(100).join('\n')).toContain('Members · 1 selected');
    picker.handleInput(' '); // Remove again
    picker.handleInput('\r'); // Keep choices
    picker.handleInput('\r'); // Apply
    expect(done).not.toHaveBeenCalled();
    expect(picker.render(100).join('\n')).toContain('Select at least one member');
    picker.handleInput('\x1b');
    expect(done).toHaveBeenCalledWith(null);
  });

  it('searches synthesizers across the full catalog without changing the members', () => {
    const h = harness();
    const done = vi.fn();
    const picker = new CouncilPicker(h.ctx, theme, selection, done);
    down(picker, 2);
    picker.handleInput('\r');
    type(picker, 'GPT 6 Astra'); // Spaces are search text in single-select mode
    expect(picker.render(120).join('\n')).toContain('GPT-6 Astra · openai-codex');
    expect(picker.render(120).join('\n')).not.toContain('Claude Fable');
    expectFits(picker);
    down(picker, 1); // Codex, not API
    picker.handleInput('\r');
    picker.handleInput('\r'); // Apply
    expect(done).toHaveBeenCalledWith({ selection: { ...selection, chairman: astra }, saveDefault: false });
  });

  it('keeps missing models visible and removable, and recognizes unique bare configured IDs', () => {
    const h = harness();
    const done = vi.fn();
    const picker = new CouncilPicker(
      h.ctx,
      theme,
      { ...selection, models: ['claude-fable-5-1', 'missing/model'] },
      done,
    );
    down(picker, 1);
    picker.handleInput('\r');
    expect(picker.render(120).join('\n')).toContain('[x] Claude Fable 5.1');
    type(picker, 'missing');
    expect(picker.render(120).join('\n')).toContain('[x] missing/model · unavailable or ambiguous');
    picker.handleInput(' ');
    picker.handleInput('\r');
    picker.handleInput('\r');
    expect(done).toHaveBeenCalledWith({ selection: { ...selection, models: [fable] }, saveDefault: false });
  });

  it('handles no search results without changing the selection', () => {
    const h = harness();
    const done = vi.fn();
    const picker = new CouncilPicker(h.ctx, theme, selection, done);
    down(picker, 1);
    picker.handleInput('\r');
    type(picker, 'no-such-model');
    expect(picker.render(80).join('\n')).toContain('No matching models');
    picker.handleInput(' ');
    picker.handleInput('\r');
    picker.handleInput('\r');
    expect(done).toHaveBeenCalledWith({ selection, saveDefault: false });
  });

  it('keeps global saving secondary and preserves default thinking', () => {
    const h = harness();
    const done = vi.fn();
    const defaults = { ...selection, memberThinking: null, chairmanThinking: null };
    const picker = new CouncilPicker(h.ctx, theme, defaults, done);
    expect(picker.render(120).join('\n')).toContain('default');
    down(picker, 5);
    picker.handleInput('\r');
    expect(done).toHaveBeenCalledWith({ selection: defaults, saveDefault: true });
  });
});

describe('portable model families', () => {
  const families = ['astra', 'fable', 'neon'];
  const native = ['openai-codex/gpt-6.3-astra', 'anthropic/claude-fable-5-2', 'google/gemini-4-neon'];
  const gateway = [
    'cloudflare-ai-gateway/gpt-6.3-astra',
    'cloudflare-ai-gateway/claude-fable-5-2',
    'cloudflare-google/gemini-4-neon',
  ];
  const catalog = (ids: string[]) =>
    ids.map((key) => {
      const i = key.indexOf('/');
      return { provider: key.slice(0, i), id: key.slice(i + 1), name: key.slice(i + 1) };
    });

  it.each([{ routes: native }, { routes: gateway }])(
    'runs fresh installs without a provider config: $routes',
    async ({ routes }) => {
      const h = harness('print');
      rmSync(councilConfigPath());
      vi.spyOn(h.ctx.modelRegistry, 'getAvailable').mockReturnValue(catalog(routes) as never);
      const result = await h.run();
      expect(result.details.members.map((m: { model: string }) => m.model)).toEqual(routes);
      expect((await h.review()).details.history.models).toEqual(routes);
      expect(h.select).not.toHaveBeenCalled();
    },
  );

  it('finds the newest exact family across providers without letting a related variant or a preferred older provider win', async () => {
    const h = harness('print');
    const models = catalog([
      'cloudflare-ai-gateway/gpt-6-astra',
      'cloudflare-ai-gateway/claude-fable-5-1',
      'cloudflare-google/gemini-3-neon',
      'openai/gpt-7-astra-healthcare',
      'openrouter/openai/gpt-7-astra-pro',
      'openrouter/google/gemini-5-neon:batch',
      'anthropic/claude-fable-6-20261201',
      'openrouter/anthropic/claude-fable-5.3',
      'google/gemini-6-pro',
      'openai/gpt-7-sol',
      ...native,
    ]);
    vi.spyOn(h.ctx.modelRegistry, 'getAvailable').mockReturnValue(models as never);
    Object.assign(h.ctx, { model: models[0] });
    const expected = [native[0], 'openrouter/anthropic/claude-fable-5.3', native[2]];
    expect(await resolveOverrides({ models: ['Astra', 'FABLE', 'neon'], chairman: 'astra' }, h.ctx)).toEqual({
      models: expected,
      chairman: native[0],
    });
    expect((await h.review()).details.history.models).toEqual(expected);
    expect((await h.review({ models: families })).details.history.models).toEqual(expected);
    expect(h.select).not.toHaveBeenCalled();
  });

  it('reconsiders the first provider when a greedy assignment would repeat it', async () => {
    const h = harness('print');
    const models = catalog([
      'a/gpt-6-astra',
      'b/gpt-6-astra',
      'a/claude-fable-5',
      'c/claude-fable-5',
      'a/gemini-4-neon',
      'c/gemini-4-neon',
    ]);
    vi.spyOn(h.ctx.modelRegistry, 'getAvailable').mockReturnValue(models as never);
    expect((await h.review()).details.history.models).toEqual(['b/gpt-6-astra', 'a/claude-fable-5', 'c/gemini-4-neon']);
  });

  it('spreads equal versions across providers, falling back only when the preferred family is absent', async () => {
    const h = harness('print');
    const models = catalog([...gateway, ...native]);
    vi.spyOn(h.ctx.modelRegistry, 'getAvailable').mockReturnValue(models as never);
    Object.assign(h.ctx, { model: models[0] });
    expect((await h.review()).details.history.models).toEqual([gateway[0], native[1], gateway[2]]);
    const substitutes = ['openai/gpt-6-sol', 'anthropic/claude-opus-5', 'google/gemini-4-pro'];
    models.splice(0, models.length, ...catalog([...substitutes, 'openai/gpt-7-astra-healthcare']));
    expect((await h.review()).details.history.models).toEqual(substitutes);
    await expect(h.review({ models: ['astra'] })).rejects.toThrow('No available council model');
  });

  it('keeps family selections portable when saving and resolves against the next machine at run time', async () => {
    const h = harness();
    const registry = vi.spyOn(h.ctx.modelRegistry, 'getAvailable').mockReturnValue(catalog(gateway) as never);
    h.custom.mockResolvedValue({
      selection: { ...selection, models: families, reviewModels: families, chairman: 'astra' },
      saveDefault: true,
    });
    await h.commands.get('council')!('settings', h.ctx);
    expect(restoreSelection(h.ctx)).toMatchObject({ models: families, reviewModels: families, chairman: 'astra' });
    expect(loadCouncil(dir, true).member.council.map((m) => m.model)).toEqual(families);
    expect(loadCouncil(dir, true).review.models).toEqual(families);
    registry.mockReturnValue(catalog(native) as never);
    await h.run();
    expect(spawn.mock.calls.map(([o]) => o.model)).toEqual([...native, native[0]]);
    expect((await h.review()).details.history.models).toEqual(native);
  });
});

describe('latest version resolution and fallbacks', () => {
  it('parses model families and compares versions across separator styles and non-semver decimals', () => {
    expect(parseModelId('claude-fable-5-1')).toEqual(parseModelId('claude-fable-5.1'));
    expect(parseModelId('claude-fable-5-2')).toMatchObject({ family: 'claude-fable', version: '5.2', dated: false });
    expect(parseModelId('accounts/fireworks/models/glm-5p2')).toMatchObject({ family: 'glm', version: '5.2' });
    expect(parseModelId('zai-org/GLM-5.3')).toMatchObject({ family: 'glm', version: '5.3' });
    expect(parseModelId('workers-ai/@cf/zai-org/glm-5.3')).toMatchObject({ family: 'glm', version: '5.3' });
    expect(parseModelId('claude-opus-4-5-20251101')).toMatchObject({
      family: 'claude-opus',
      version: '4.5',
      dated: true,
    });
    expect(parseModelId('anthropic/claude-fable-5.2:batch')).toMatchObject({
      family: 'claude-fable',
      version: '5.2',
      tag: ':batch',
    });
    expect(parseModelId('~anthropic/claude-fable-latest')).toBeNull();
    expect(parseModelId('gpt-4o')?.family).toBe('gpt-4o');
    expect(parseModelId('gpt-6-astra')?.family).toBe('gpt-astra');
    expect(parseModelId('gpt-6-astra-healthcare')?.family).toBe('gpt-astra-healthcare');
    expect(parseModelId('gpt-6-astra-pro')?.family).toBe('gpt-astra-pro');
    expect(parseModelId('gpt-6-sol')?.family).toBe('gpt-sol');

    expect(compareVersions('5.2', '5.1')).toBeGreaterThan(0);
    expect(compareVersions('6.2', '6')).toBeGreaterThan(0);
    expect(compareVersions('4.7', '4.20')).toBeGreaterThan(0);
    expect(compareVersions('4.3', '4.20')).toBeGreaterThan(0);
    expect(compareVersions('5.5', '5')).toBeGreaterThan(0);
    expect(compareVersions('4.0', null)).toBeGreaterThan(0);
  });

  it('auto-upgrades configured members and chairman to the latest version in each family, clearing stale labels', async () => {
    const h = harness();
    const catalog = [
      { provider: 'cloudflare-ai-gateway', id: 'gpt-6-astra', name: 'GPT-6 Astra' },
      { provider: 'cloudflare-ai-gateway', id: 'gpt-6.2-astra', name: 'GPT-6.2 Astra' },
      { provider: 'cloudflare-ai-gateway', id: 'gpt-6.2-astra-healthcare', name: 'GPT-6.2 Astra Healthcare' },
      { provider: 'cloudflare-ai-gateway', id: 'claude-fable-5-1', name: 'Claude Fable 5.1' },
      { provider: 'cloudflare-ai-gateway', id: 'claude-fable-5-2', name: 'Claude Fable 5.2' },
      { provider: 'cloudflare-ai-gateway', id: 'claude-fable-5-2-20260901', name: 'Claude Fable 5.2 Dated' },
      { provider: 'openrouter', id: 'anthropic/claude-fable-5.2:batch', name: 'Claude Fable 5.2 Batch' },
    ];
    vi.spyOn(h.ctx.modelRegistry, 'getAvailable').mockReturnValue(catalog as never);
    writeConfig({
      member: {
        council: [
          { model: 'cloudflare-ai-gateway/gpt-6-astra', displayName: 'Old Astra' },
          { model: 'cloudflare-ai-gateway/claude-fable-5.1', displayName: 'Old Fable' },
        ],
      },
      chairman: { model: 'cloudflare-ai-gateway/gpt-6-astra', displayName: 'Old Chair' },
    });

    const result = await h.run();
    expect(spawn.mock.calls.map(([args]) => args.model)).toEqual([
      'cloudflare-ai-gateway/gpt-6.2-astra',
      'cloudflare-ai-gateway/claude-fable-5-2',
      'cloudflare-ai-gateway/gpt-6.2-astra',
    ]);
    expect(result.details.members[0]).toMatchObject({
      model: 'cloudflare-ai-gateway/gpt-6.2-astra',
      displayName: 'GPT-6.2 Astra',
      note: 'latest for gpt-6-astra',
    });
    expect(result.details.members[1]).toMatchObject({
      model: 'cloudflare-ai-gateway/claude-fable-5-2',
      displayName: 'Claude Fable 5.2',
      note: 'latest for claude-fable-5.1',
    });
    expect(result.details.chairman).toMatchObject({
      model: 'cloudflare-ai-gateway/gpt-6.2-astra',
      displayName: 'GPT-6.2 Astra',
      note: 'latest for gpt-6-astra',
    });
    const rendered = h.tool
      .renderResult({ content: result.content, details: result.details }, { expanded: false }, theme, {
        state: {},
        keyText: () => 'ctrl+o',
      })
      .render(120)
      .join('\n');
    expect(rendered).toContain('GPT-6.2 Astra (latest for gpt-6-astra)');
    expect(rendered).toContain('Claude Fable 5.2 (latest for claude-fable-5.1)');
  });

  it('keeps explicit per-call overrides pinned when exact and falls back only when missing', async () => {
    const h = harness();
    const catalog = [
      { provider: 'cloudflare-ai-gateway', id: 'claude-fable-5-1', name: 'Claude Fable 5.1' },
      { provider: 'cloudflare-ai-gateway', id: 'claude-fable-5-2', name: 'Claude Fable 5.2' },
      { provider: 'cloudflare-ai-gateway', id: 'gpt-6-astra', name: 'GPT-6 Astra' },
      { provider: 'cloudflare-ai-gateway', id: 'gpt-6.2-astra', name: 'GPT-6.2 Astra' },
    ];
    vi.spyOn(h.ctx.modelRegistry, 'getAvailable').mockReturnValue(catalog as never);
    // Exact pinned per-call overrides stay pinned to the requested versions.
    await h.run({
      models: ['cloudflare-ai-gateway/claude-fable-5-1', 'cloudflare-ai-gateway/gpt-6-astra'],
      chairman: 'cloudflare-ai-gateway/gpt-6-astra',
    });
    expect(spawn.mock.calls.map(([args]) => args.model)).toEqual([
      'cloudflare-ai-gateway/claude-fable-5-1',
      'cloudflare-ai-gateway/gpt-6-astra',
      'cloudflare-ai-gateway/gpt-6-astra',
    ]);

    // Missing separator variant matches normalized version; completely missing version jumps to latest.
    spawn.mockClear();
    await h.run({
      models: ['cloudflare-ai-gateway/claude-fable-5.1', 'cloudflare-ai-gateway/gpt-5-astra'],
      chairman: 'cloudflare-ai-gateway/gpt-6-astra',
    });
    expect(spawn.mock.calls.map(([args]) => args.model)).toEqual([
      'cloudflare-ai-gateway/claude-fable-5-1',
      'cloudflare-ai-gateway/gpt-6.2-astra',
      'cloudflare-ai-gateway/gpt-6-astra',
    ]);
  });

  it('keeps distinct versions separate when both are configured in the same family', () => {
    const h = harness();
    const catalog = [
      { provider: 'anthropic', id: 'claude-fable-5-1', name: 'Claude Fable 5.1' },
      { provider: 'anthropic', id: 'claude-fable-5-2', name: 'Claude Fable 5.2' },
    ];
    vi.spyOn(h.ctx.modelRegistry, 'getAvailable').mockReturnValue(catalog as never);
    writeConfig({
      member: {
        council: [
          { model: 'anthropic/claude-fable-5-1', label: 'Older' },
          { model: 'anthropic/claude-fable-5-2', label: 'Newer' },
        ],
      },
      chairman: { model: 'anthropic/claude-fable-5-2' },
    });
    const lineup = resolveCouncilLineup(loadCouncil(dir, true), h.ctx);
    expect(lineup.member.council.map((m) => m.model)).toEqual([
      'anthropic/claude-fable-5-1',
      'anthropic/claude-fable-5-2',
    ]);
  });

  it('falls back across providers and explicit config fallbacks when a configured provider is unavailable', async () => {
    const h = harness();
    const catalog = [
      { provider: 'openrouter', id: 'z-ai/glm-5.3', name: 'GLM 5.3' },
      { provider: 'baseten', id: 'zai-org/GLM-5.3', name: 'GLM 5.3' },
      { provider: 'anthropic', id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
    ];
    vi.spyOn(h.ctx.modelRegistry, 'getAvailable').mockReturnValue(catalog as never);
    writeConfig({
      member: {
        council: [
          { model: 'fireworks/accounts/fireworks/models/glm-5p2' },
          { model: 'missing/custom-model', fallbacks: ['anthropic/claude-opus-5'] },
        ],
      },
      chairman: { model: 'missing/chair', fallbacks: ['anthropic/claude-opus-5'] },
    });

    const result = await h.run();
    // Direct provider (baseten) beats openrouter aggregator; explicit fallback auto-upgrades to 5-5.
    expect(spawn.mock.calls.map(([args]) => args.model)).toEqual([
      'baseten/zai-org/GLM-5.3',
      'anthropic/claude-opus-5-5',
      'anthropic/claude-opus-5-5',
    ]);
    expect(result.details.members[0]).toMatchObject({
      displayName: 'GLM 5.3 · baseten',
      note: 'fallback for glm-5p2',
    });
    expect(result.details.members[1]).toMatchObject({
      displayName: 'Claude Opus 5.5 · anthropic',
      note: 'fallback for custom-model',
    });
  });

  it('skips an unresolvable member while running remaining members and falls back the chairman to the session model', async () => {
    const h = harness();
    const sessionModel = { provider: 'openai-codex', id: 'gpt-6-astra', name: 'GPT-6 Astra' };
    Object.assign(h.ctx, { model: sessionModel });
    writeConfig({
      member: {
        council: [
          { model: fable, label: 'Member A' },
          { model: 'missing/model', label: 'Member B' },
        ],
      },
      chairman: { model: 'missing/chair' },
    });

    const result = await h.run();
    expect(result.isError).toBeUndefined();
    expect(spawn.mock.calls.map(([args]) => args.model)).toEqual([fable, astra]);
    expect(result.details.members[0]!.status).toBe('done');
    expect(result.details.members[1]).toMatchObject({
      status: 'error',
      model: 'missing/model',
      error: expect.stringContaining('missing/model'),
    });
    expect(result.details.chairman).toMatchObject({
      status: 'done',
      model: astra,
      note: 'session fallback for chair',
    });
  });

  it('retries failed members and chairman on fallbacks at runtime without retrying aborts', async () => {
    const h = harness();
    const catalog = [
      { provider: 'cloudflare-ai-gateway', id: 'gpt-6-astra', name: 'GPT-6 Astra' },
      { provider: 'cloudflare-ai-gateway', id: 'gpt-6.2-astra', name: 'GPT-6.2 Astra' },
      { provider: 'openai-codex', id: 'gpt-6.2-astra', name: 'GPT-6.2 Astra' },
      { provider: 'anthropic', id: 'claude-fable-5-2', name: 'Claude Fable 5.2' },
    ];
    vi.spyOn(h.ctx.modelRegistry, 'getAvailable').mockReturnValue(catalog as never);
    Object.assign(h.ctx, { model: catalog[3] });
    writeConfig({
      member: {
        council: [{ model: 'cloudflare-ai-gateway/gpt-6-astra' }],
      },
      chairman: { model: 'cloudflare-ai-gateway/gpt-6-astra' },
    });

    // Member fails on upgraded 6.2 -> falls back to original 6 on same provider -> fails -> succeeds on openai-codex.
    // Chairman fails on upgraded 6.2 -> succeeds on original 6 on same provider.
    spawn
      .mockResolvedValueOnce({
        ok: false,
        kind: 'crashed',
        text: '',
        error: '404 model not enabled on gateway',
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      })
      .mockResolvedValueOnce({
        ok: false,
        kind: 'crashed',
        text: '',
        error: '503 gateway outage',
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      })
      .mockResolvedValueOnce({
        ok: true,
        text: 'Member recovered',
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      })
      .mockResolvedValueOnce({
        ok: false,
        kind: 'empty',
        text: '',
        error: '410 deprecated',
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      })
      .mockResolvedValueOnce({
        ok: true,
        text: 'Synthesized after fallback',
        usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
      });

    const result = await h.run();
    expect(result.isError).toBeUndefined();
    expect(result.content[0]!.text).toBe('Synthesized after fallback');
    expect(spawn.mock.calls.map(([args]) => args.model)).toEqual([
      'cloudflare-ai-gateway/gpt-6.2-astra',
      'cloudflare-ai-gateway/gpt-6-astra',
      'openai-codex/gpt-6.2-astra',
      'cloudflare-ai-gateway/gpt-6.2-astra',
      'cloudflare-ai-gateway/gpt-6-astra',
    ]);
    expect(result.details.members[0]).toMatchObject({
      status: 'done',
      model: 'openai-codex/gpt-6.2-astra',
      displayName: 'GPT-6.2 Astra · openai-codex',
      note: 'retry fallback for gpt-6-astra',
    });
    expect(result.details.chairman).toMatchObject({
      status: 'done',
      model: 'cloudflare-ai-gateway/gpt-6-astra',
      note: 'retry fallback',
    });

    // Aborted spawns must never retry on fallbacks.
    spawn.mockReset().mockResolvedValue({ ok: false, kind: 'aborted', text: '', error: 'Aborted by caller' });
    const aborted = await h.run();
    expect(aborted.isError).toBe(true);
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it('falls back a failing chairman to the session model or a successful member so member answers are kept', async () => {
    const h = harness();
    const catalog = [
      { provider: 'anthropic', id: 'claude-fable-5-2', name: 'Claude Fable 5.2' },
      { provider: 'openai', id: 'gpt-6.2-astra', name: 'GPT-6.2 Astra' },
    ];
    vi.spyOn(h.ctx.modelRegistry, 'getAvailable').mockReturnValue(catalog as never);
    writeConfig({
      member: { council: [{ model: 'anthropic/claude-fable-5-2' }] },
      chairman: { model: 'openai/gpt-6.2-astra' },
    });
    spawn
      .mockResolvedValueOnce({ ok: true, text: 'Member answer' })
      .mockResolvedValueOnce({ ok: false, kind: 'crashed', text: '', error: 'Quota exceeded' })
      .mockResolvedValueOnce({ ok: true, text: 'Recovered via member model' });

    const result = await h.run();
    expect(result.isError).toBeUndefined();
    expect(result.content[0]!.text).toBe('Recovered via member model');
    expect(spawn.mock.calls.map(([args]) => args.model)).toEqual([
      'anthropic/claude-fable-5-2',
      'openai/gpt-6.2-astra',
      'anthropic/claude-fable-5-2',
    ]);
  });

  it('reserves the final chairman retry slot for the session model even when many same-family providers fail', async () => {
    const h = harness();
    const catalog = [
      { provider: 'cloudflare-ai-gateway', id: 'gpt-6-astra', name: 'GPT-6 Astra' },
      { provider: 'cloudflare-ai-gateway', id: 'gpt-6.2-astra', name: 'GPT-6.2 Astra' },
      { provider: 'openai', id: 'gpt-6.2-astra', name: 'GPT-6.2 Astra' },
      { provider: 'openai-codex', id: 'gpt-6.2-astra', name: 'GPT-6.2 Astra' },
      { provider: 'openrouter', id: 'openai/gpt-6.2-astra', name: 'GPT-6.2 Astra' },
      { provider: 'cloudflare-google', id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
    ];
    vi.spyOn(h.ctx.modelRegistry, 'getAvailable').mockReturnValue(catalog as never);
    Object.assign(h.ctx, { model: catalog[5] });
    writeConfig({
      member: { council: [{ model: 'cloudflare-google/gemini-4-neon' }] },
      chairman: { model: 'cloudflare-ai-gateway/gpt-6-astra' },
    });
    spawn
      .mockResolvedValueOnce({ ok: true, text: 'Member answer' })
      .mockResolvedValueOnce({ ok: false, kind: 'crashed', text: '', error: 'Outage 1' })
      .mockResolvedValueOnce({ ok: false, kind: 'crashed', text: '', error: 'Outage 2' })
      .mockResolvedValueOnce({ ok: false, kind: 'crashed', text: '', error: 'Outage 3' })
      .mockResolvedValueOnce({ ok: true, text: 'Synthesized on session model' });

    const result = await h.run();
    expect(result.isError).toBeUndefined();
    expect(result.content[0]!.text).toBe('Synthesized on session model');
    expect(spawn.mock.calls.at(-1)![0].model).toBe('cloudflare-google/gemini-4-neon');
  });

  it('upgrades duplicate-model personas together, supports -latest aliases, and collapses versions in overrides', async () => {
    const h = harness();
    const catalog = [
      { provider: 'anthropic', id: 'claude-fable-5-1', name: 'Claude Fable 5.1' },
      { provider: 'anthropic', id: 'claude-fable-5-2', name: 'Claude Fable 5.2' },
      { provider: 'cloudflare-google', id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
      { provider: 'cloudflare-google', id: 'gemini-flash-latest', name: 'Gemini Flash Latest' },
      { provider: 'openai-codex', id: 'gpt-6-astra', name: 'GPT-6 Astra' },
      { provider: 'openai-codex', id: 'gpt-6.2-astra', name: 'GPT-6.2 Astra' },
      { provider: 'openai', id: 'gpt-6-astra', name: 'GPT-6 Astra' },
      { provider: 'openai', id: 'gpt-6.2-astra', name: 'GPT-6.2 Astra' },
    ];
    vi.spyOn(h.ctx.modelRegistry, 'getAvailable').mockReturnValue(catalog as never);
    writeConfig({
      member: {
        council: [
          { model: 'anthropic/claude-fable-5-1', label: 'Optimist', systemPrompt: 'Argue for.' },
          { model: 'anthropic/claude-fable-5-1', label: 'Skeptic', systemPrompt: 'Argue against.' },
          { model: 'cloudflare-google/gemini-flash-latest', label: 'Fast' },
        ],
      },
      chairman: { model: 'anthropic/claude-fable-latest' },
    });
    const lineup = resolveCouncilLineup(loadCouncil(dir, true), h.ctx);
    expect(lineup.member.council.map((m) => m.model)).toEqual([
      'anthropic/claude-fable-5-2',
      'anthropic/claude-fable-5-2',
      'cloudflare-google/gemini-flash-latest',
    ]);
    // Virtual -latest ref not in catalog resolves to latest concrete version.
    expect(lineup.chairman.model).toBe('anthropic/claude-fable-5-2');

    // Unqualified override collapses multiple versions per provider to the latest per provider.
    expect(await resolveOverrides({ models: ['Claude Fable'] }, h.ctx)).toEqual({
      models: ['anthropic/claude-fable-5-2'],
    });
    h.select.mockResolvedValue('openai-codex/gpt-6.2-astra');
    expect(await resolveOverrides({ models: ['GPT'] }, h.ctx)).toEqual({
      models: ['openai-codex/gpt-6.2-astra'],
    });
    expect(h.select).toHaveBeenCalledWith(
      expect.any(String),
      ['openai-codex/gpt-6.2-astra', 'openai/gpt-6.2-astra'],
      undefined,
    );
  });

  it('preserves fallbacks across config loads, project overrides, and saveCouncilDefaults', async () => {
    writeConfig({
      member: {
        council: [{ model: fable, fallbacks: ['openai-codex/gpt-6-astra'], systemPrompt: 'Keep me.' }],
      },
      chairman: { model: fable, fallbacks: ['openai-codex/gpt-6-astra'] },
    });
    expect(loadCouncil(dir, true).member.council[0]!.fallbacks).toEqual(['openai-codex/gpt-6-astra']);
    expect(loadCouncil(dir, true).chairman.fallbacks).toEqual(['openai-codex/gpt-6-astra']);

    await saveCouncilDefaults({ ...selection, models: [fable], chairman: fable });
    expect(loadCouncil(dir, true).member.council[0]!.fallbacks).toEqual(['openai-codex/gpt-6-astra']);
    expect(loadCouncil(dir, true).chairman.fallbacks).toEqual(['openai-codex/gpt-6-astra']);

    // Saving a different global chairman clears stale fallbacks instead of keeping the old list.
    await saveCouncilDefaults({ ...selection, models: [fable], chairman: astra });
    expect(loadCouncil(dir, true).chairman.fallbacks).toEqual([]);

    // Project chairman model override without fallbacks resets global chairman fallbacks.
    writeConfig({ chairman: { model: fable, fallbacks: ['openai/gpt-6-astra'] } });
    writeConfig({ chairman: { model: astra } }, join(dir, '.pi/configs/llm-council.json'));
    expect(loadCouncil(dir, true).chairman.fallbacks).toEqual([]);
  });

  it('addresses review edge cases: retry budget reservation, write-tool retry guard, partial text, and deferred member chairman', async () => {
    // 1. selectRuntimeFallbacks keeps config-fallback for members and both session + member for chairman.
    const memberFallbacks = selectRuntimeFallbacks([
      { model: 'p1/m', reason: 'exact' },
      { model: 'p2/m', reason: 'provider-fallback' },
      { model: 'p3/m', reason: 'provider-fallback' },
      { model: 'p4/cfg', reason: 'config-fallback' },
    ]);
    expect(memberFallbacks.map((c) => c.model)).toEqual(['p1/m', 'p2/m', 'p4/cfg']);

    const chairFallbacks = selectRuntimeFallbacks([
      { model: 'p2/c', reason: 'provider-fallback' },
      { model: 'p3/cfg', reason: 'config-fallback' },
      { model: 'p4/sess', reason: 'session-fallback' },
      { model: 'p5/mem', reason: 'member-fallback' },
    ]);
    expect(chairFallbacks.map((c) => c.model)).toEqual(['p3/cfg', 'p4/sess', 'p5/mem']);

    // 2. Writable-tool execution stops runtime retries; read-only tool execution still retries.
    const h = harness();
    const catalog = [
      { provider: 'anthropic', id: 'claude-fable-5-2', name: 'Claude Fable 5.2' },
      { provider: 'openrouter', id: 'anthropic/claude-fable-5.2', name: 'Claude Fable 5.2' },
    ];
    vi.spyOn(h.ctx.modelRegistry, 'getAvailable').mockReturnValue(catalog as never);
    writeConfig({
      member: { council: [{ model: 'anthropic/claude-fable-5-2' }], tools: ['read', 'write'] },
      chairman: { model: 'anthropic/claude-fable-5-2' },
    });
    spawn.mockReset().mockResolvedValueOnce({
      ok: false,
      kind: 'crashed',
      text: '',
      error: 'Provider died after write',
      executedTools: ['read', 'write'],
    });
    const blocked = await h.run();
    expect(blocked.isError).toBe(true);
    expect(spawn).toHaveBeenCalledTimes(1);

    // Read-only tool execution is safe to retry on fallback.
    spawn
      .mockReset()
      .mockResolvedValueOnce({
        ok: false,
        kind: 'crashed',
        text: '',
        error: 'Provider died after read',
        executedTools: ['read'],
      })
      .mockResolvedValueOnce({ ok: true, text: 'Recovered after read' })
      .mockResolvedValueOnce({ ok: true, text: 'Synthesized' });
    const retried = await h.run();
    expect(retried.isError).toBeUndefined();
    expect(spawn.mock.calls.map(([args]) => args.model)).toEqual([
      'anthropic/claude-fable-5-2',
      'openrouter/anthropic/claude-fable-5.2',
      'anthropic/claude-fable-5-2',
    ]);

    // 3. Partial synthesis text from attempt A is not attributed to attempt B when B fails empty.
    spawn
      .mockReset()
      .mockResolvedValueOnce({ ok: true, text: 'Member answer' })
      .mockResolvedValueOnce({ ok: false, kind: 'crashed', text: 'Partial from A', error: 'Error A' })
      .mockResolvedValueOnce({ ok: false, kind: 'empty', text: '', error: 'Error B' });
    const partialCheck = await h.run();
    expect(partialCheck.isError).toBe(true);
    expect(partialCheck.details.chairman).toMatchObject({
      model: 'openrouter/anthropic/claude-fable-5.2',
      error: 'Error B',
      text: '',
    });
    expect(partialCheck.content[0]!.text).not.toContain('Partial from A');

    // 4. Deferred member-based chairman selects directly from successfulMembers, skipping failed members.
    const fiveModels = [
      { provider: 'p1', id: 'alpha', name: 'Alpha' },
      { provider: 'p2', id: 'beta', name: 'Beta' },
      { provider: 'p3', id: 'gamma', name: 'Gamma' },
      { provider: 'p4', id: 'delta', name: 'Delta' },
      { provider: 'p5', id: 'epsilon', name: 'Epsilon' },
    ];
    vi.spyOn(h.ctx.modelRegistry, 'getAvailable').mockReturnValue(fiveModels as never);
    writeConfig({
      member: {
        council: fiveModels.map((m) => ({ model: `${m.provider}/${m.id}` })),
      },
      chairman: { model: 'missing/chair' },
    });
    spawn.mockReset().mockImplementation(async ({ model }) => {
      if (model === 'p5/epsilon') return { ok: true, text: 'Working answer' };
      return { ok: false, kind: 'crashed', text: '', error: 'Down' };
    });
    const deferred = await h.run();
    expect(deferred.isError).toBeUndefined();
    expect(deferred.details.chairman?.model).toBe('p5/epsilon');
    // Only 5 member spawns + 1 chairman spawn on p5/epsilon (never tried failed p1..p4 as chairman).
    expect(spawn).toHaveBeenCalledTimes(6);
    expect(spawn.mock.calls.filter(([args]) => args.agent === 'chairman').map(([args]) => args.model)).toEqual([
      'p5/epsilon',
    ]);
  });

  it('excludes dated snapshots and tagged variants from automatic/fuzzy searches, reserves dot-spelled newer slots, and respects slash IDs & bare version pins', async () => {
    const h = harness();
    const catalog = [
      { provider: 'prov-a', id: 'claude-fable-5-2-20260901', name: 'Claude Fable 5.2 Dated' },
      { provider: 'prov-b', id: 'claude-fable-5-2', name: 'Claude Fable 5.2' },
      { provider: 'openrouter', id: 'z-ai/glm-5.3:free', name: 'GLM 5.3 Free' },
      { provider: 'openrouter', id: 'z-ai/glm-5.3', name: 'GLM 5.3' },
      { provider: 'baseten', id: 'zai-org/GLM-5.3', name: 'GLM 5.3' },
      { provider: 'cloudflare-ai-gateway', id: 'claude-fable-5-1', name: 'Claude Fable 5.1' },
      { provider: 'cloudflare-ai-gateway', id: 'claude-fable-5-2', name: 'Claude Fable 5.2' },
      { provider: 'atlas', id: 'atlas-5-1', name: 'Atlas 5.1' },
      { provider: 'atlas', id: 'atlas-5.1.2', name: 'Atlas 5.1.2' },
    ];
    vi.spyOn(h.ctx.modelRegistry, 'getAvailable').mockReturnValue(catalog as never);

    // 1. Dated snapshot excluded from automatic family search; crosses to non-dated prov-b, while explicit exact dated still works.
    writeConfig({
      member: {
        council: [{ model: 'prov-a/claude-fable-5-1' }, { model: 'prov-a/claude-fable-5-2-20260901' }],
      },
      chairman: { model: 'prov-b/claude-fable-5-2' },
    });
    const datedLineup = resolveCouncilLineup(loadCouncil(dir, true), h.ctx);
    expect(datedLineup.member.council[0]!.model).toBe('prov-b/claude-fable-5-2');
    expect(datedLineup.member.council[0]!.fallbacks.some((f) => f.model.includes('20260901'))).toBe(false);
    expect(datedLineup.member.council[1]!.model).toBe('prov-a/claude-fable-5-2-20260901');

    // 2. Fuzzy fallback rejects implicit :free variant in both overrides and configured lineups.
    vi.spyOn(h.ctx.modelRegistry, 'getAvailable').mockReturnValue([
      { provider: 'openrouter', id: 'z-ai/glm-5.3:free', name: 'GLM 5.3 Free' },
    ] as never);
    await expect(resolveOverrides({ models: ['glm-5.3'] }, h.ctx)).rejects.toThrow('/login');
    writeConfig({ member: { council: [{ model: 'glm-5.3' }] }, chairman: { model: 'glm-5.3' } });
    expect(() => resolveCouncilLineup(loadCouncil(dir, true), h.ctx)).toThrow('/login');
    expect(await resolveOverrides({ models: ['glm-5.3:free'] }, h.ctx)).toEqual({
      models: ['openrouter/z-ai/glm-5.3:free'],
    });

    // Restore full catalog for remaining checks.
    vi.spyOn(h.ctx.modelRegistry, 'getAvailable').mockReturnValue(catalog as never);

    // 3. Newer member spelled with '.' reserves its slot so older member does not collide onto it.
    writeConfig({
      member: {
        council: [
          { model: 'cloudflare-ai-gateway/claude-fable-5-1', label: 'Older' },
          { model: 'cloudflare-ai-gateway/claude-fable-5.2', label: 'Newer' },
        ],
      },
      chairman: { model: 'cloudflare-ai-gateway/claude-fable-5.2' },
    });
    const sepLineup = resolveCouncilLineup(loadCouncil(dir, true), h.ctx);
    expect(sepLineup.member.council.map((m) => m.model)).toEqual([
      'cloudflare-ai-gateway/claude-fable-5-1',
      'cloudflare-ai-gateway/claude-fable-5-2',
    ]);

    // 4. Exact registry model.id containing a slash resolves directly instead of falling back cross-provider,
    // both in explicit per-call overrides and in configured lineups.
    expect(await resolveOverrides({ models: ['z-ai/glm-5.3'] }, h.ctx)).toEqual({
      models: ['openrouter/z-ai/glm-5.3'],
    });
    writeConfig({
      member: { council: [{ model: 'z-ai/glm-5.3' }] },
      chairman: { model: 'z-ai/glm-5.3' },
    });
    const slashLineup = resolveCouncilLineup(loadCouncil(dir, true), h.ctx);
    expect(slashLineup.member.council[0]!.model).toBe('openrouter/z-ai/glm-5.3');
    expect(slashLineup.chairman.model).toBe('openrouter/z-ai/glm-5.3');

    // 5. Bare versioned override prefers normalized equivalent (atlas-5-1) over longer prefix match (atlas-5.1.2).
    expect(await resolveOverrides({ models: ['atlas-5.1'] }, h.ctx)).toEqual({
      models: ['atlas/atlas-5-1'],
    });
  });

  it('runs /council with upgraded and partially unavailable members, showing both in the question widget', async () => {
    const h = harness();
    const catalog = [{ provider: 'cloudflare-ai-gateway', id: 'claude-fable-5-2', name: 'Claude Fable 5.2' }];
    vi.spyOn(h.ctx.modelRegistry, 'getAvailable').mockReturnValue(catalog as never);
    writeConfig({
      member: {
        council: [{ model: 'cloudflare-ai-gateway/claude-fable-5.1' }, { model: 'missing/model' }],
      },
      chairman: { model: 'missing/chair' },
    });
    h.editor.mockResolvedValue('Should we ship?');
    runProgressDialog(h);

    await h.commands.get('council')!('', h.ctx);
    expect(h.setWidget).toHaveBeenCalledWith(
      'llm-council-question',
      [
        'Members: cloudflare-ai-gateway/claude-fable-5-2 + missing/model (unavailable)',
        'Synthesizer: cloudflare-ai-gateway/claude-fable-5-2',
        'Conversation context included · /council settings to change models',
      ],
      { placement: 'belowEditor' },
    );
    expect(spawn.mock.calls.map(([args]) => args.model)).toEqual([
      'cloudflare-ai-gateway/claude-fable-5-2',
      'cloudflare-ai-gateway/claude-fable-5-2',
    ]);
    expect(h.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        customType: 'llm-council-result',
        content: expect.stringContaining('1 member(s) failed'),
      }),
    );
  });
});
