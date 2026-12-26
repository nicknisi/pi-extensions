import {
  createBashToolDefinition,
  initTheme,
  ToolExecutionComponent,
  type ExtensionAPI,
  type ExtensionContext,
  type ToolRendererResolver,
} from '@earendil-works/pi-coding-agent';
import {
  getKeybindings,
  KeybindingsManager,
  setKeybindings,
  Text,
  visibleWidth,
  type TUI,
} from '@earendil-works/pi-tui';
import { stripVTControlCharacters } from 'node:util';
import { afterEach, expect, it, vi } from 'vitest';
import compactTools from './index.ts';

type Handler = (event: unknown, ctx: ExtensionContext) => void;
const originalKeybindings = getKeybindings();
initTheme('dark', false);
afterEach(() => {
  resolver = undefined;
  setKeybindings(originalKeybindings);
});

function install(mode: ExtensionContext['mode'] = 'tui') {
  setKeybindings(new KeybindingsManager({ 'app.tools.expand': { defaultKeys: 'ctrl+o' } }));
  const handlers = new Map<string, Handler>();
  const ctx = {
    mode,
    ui: {
      theme: {
        fg: (_color: string, text: string) => text,
        bg: vi.fn((_color: string, text: string) => text),
      },
      notify: vi.fn(),
      setToolsExpanded: vi.fn(),
      setStatus: vi.fn(),
    },
  } as unknown as ExtensionContext;
  compactTools({
    on: (name: string, handler: Handler) => handlers.set(name, handler),
    registerToolRenderer: (fn: ToolRendererResolver) => (resolver = fn),
  } as unknown as ExtensionAPI);
  handlers.get('session_start')!({}, ctx);
  return { handlers, ctx };
}

let resolver: ToolRendererResolver | undefined;

type Definition = NonNullable<ConstructorParameters<typeof ToolExecutionComponent>[4]>;

function row(name = 'bash', definition?: Definition) {
  return new ToolExecutionComponent(
    name,
    'call-1',
    { command: 'printf "first\\nsecond\\nthird"' },
    {},
    (resolver ? resolver(name, () => definition) : definition) as Definition,
    { requestRender: vi.fn() } as unknown as TUI,
    process.cwd(),
  );
}

const result = {
  content: [{ type: 'text', text: '\nfirst\nsecond\nthird' }],
  details: { untouched: true },
  isError: false,
};
const plain = (component: ToolExecutionComponent, width = 80) =>
  component.render(width).map((line) => stripVTControlCharacters(line).trimEnd());
const click = (component: ToolExecutionComponent, type = 'click', button = 'left', y = 1) =>
  (
    component as unknown as { handleMouse(event: { type: string; button: string; y: number; width: number }): unknown }
  ).handleMouse({
    width: 80,
    type,
    button,
    y,
  });

it('compacts built-in and unknown rows, preserves results, and matches native expanded rendering', () => {
  const native = row('bash', createBashToolDefinition(process.cwd()));
  native.updateResult(result);
  native.setExpanded(true);
  const expanded = native.render(80);
  native.setExpanded(false);
  const pending = row('bash', createBashToolDefinition(process.cwd()));
  pending.setExpanded(true);
  const expandedPending = pending.render(80);
  const { ctx, handlers } = install();

  expect([...handlers.keys()]).toEqual(['session_start']);
  expect(ctx.ui.setToolsExpanded).toHaveBeenCalledWith(false);
  expect(ctx.ui.setStatus).toHaveBeenCalledWith('compact-tools', undefined);
  const before = structuredClone(result);
  const bash = row('bash', createBashToolDefinition(process.cwd()));
  bash.setExpanded(true);
  expect(bash.render(80)).toEqual(expandedPending);
  bash.setExpanded(false);
  for (const component of [bash, row('mcp__test__query')]) {
    component.updateResult(result);
    expect(plain(component)).toEqual(['', expect.stringContaining('▸ '), '   first … [ctrl+o]']);
    component.setExpanded(true);
    expect(plain(component).join('\n')).toContain('third');
    component.setExpanded(false);
    expect(plain(component)).toHaveLength(3);
  }
  bash.setExpanded(true);
  expect(bash.render(80)).toEqual(expanded);
  expect(result).toEqual(before);
});

it('restores custom self-shell renderers and allows per-row clicks without sending input to hidden children', () => {
  const definition: Definition = {
    ...createBashToolDefinition(process.cwd()),
    name: 'custom',
    renderShell: 'self',
    renderCall: () => new Text('Original header\nExtra header', 0, 0),
    renderResult: () => new Text('Original result\nOriginal detail', 0, 0),
  };
  const native = row('custom', definition);
  native.updateResult(result);
  native.setExpanded(true);
  const expanded = native.render(80);
  install();
  const component = row('custom', definition);
  component.updateResult(result);
  expect(plain(component)).toHaveLength(3);
  expect(plain(component)[1]).toBe(' ▸ Original header');
  expect(plain(component)[2]).toBe('   Original result … [ctrl+o]');
  expect(click(component, 'click', 'right')).toBeUndefined();
  expect(click(component, 'wheel')).toBeUndefined();
  expect(click(component, 'drag')).toBeUndefined();
  expect(plain(component)).toHaveLength(3);
  expect(click(component)).toMatchObject({ handled: true });
  expect(component.render(80)).toEqual(expanded);
  component.setExpanded(false);
  expect(plain(component)).toHaveLength(3);
});

it('bounds pending, streaming, error, empty, and image displays, including narrow Unicode output', () => {
  install();
  const component = row('custom');
  expect(plain(component)).toHaveLength(2);
  expect(click(component)).toBeUndefined();
  component.updateResult({ content: [], isError: false }, true);
  expect(plain(component)[2]).toContain('Running');
  component.updateResult({ content: [], isError: false });
  expect(plain(component)[2]).toContain('Done');
  component.updateResult({
    content: [
      { type: 'text', text: '\x1b]52;c;ZXZpbA==\x07\x1b[31m失敗\x1b[0m\tmessage\nMore detail' },
      { type: 'image' },
    ],
    isError: true,
  });
  expect(plain(component)[2]).toContain('Error: 失敗 message … [1 image]');
  expect(plain(component).join('\n')).not.toContain('52;c;');
  for (const width of [0, 1, 2, 5, 12, 40, 80]) {
    expect(component.render(width)).toHaveLength(3);
    expect(component.render(width).every((line) => visibleWidth(line) <= width)).toBe(true);
  }
});

it('fills both compact lines with the native outcome background and never dumps JSON arguments', () => {
  install();
  const opener = (color: 'toolPendingBg' | 'toolSuccessBg' | 'toolErrorBg') => {
    let open = '';
    const probe: Definition = {
      ...createBashToolDefinition(process.cwd()),
      renderShell: 'self',
      renderCall: (_args, theme) => new Text((open = theme.bg(color, '\0').split('\0')[0]!), 0, 0),
      renderResult: () => new Text('', 0, 0),
    };
    row('probe', probe).render(10);
    return open;
  };
  const component = row('custom');
  component.updateArgs({ path: 'src/index.ts', content: 'private payload', extra: { nested: true } });
  expect(plain(component)[1]).toBe(' ▸ custom src/index.ts');
  for (const [isPartial, isError, background] of [
    [true, false, 'toolPendingBg'],
    [false, false, 'toolSuccessBg'],
    [false, true, 'toolErrorBg'],
  ] as const) {
    component.updateResult({ ...result, isError }, isPartial);
    const lines = component.render(80);
    expect(lines.slice(1).map(visibleWidth)).toEqual([80, 80]);
    expect(lines.slice(1).every((line) => line.startsWith(opener(background)))).toBe(true);
    expect(lines.join('\n')).not.toContain('private payload');
    expect(lines.join('\n')).not.toContain('{');
  }
});

it('summarizes JSON-only results instead of showing braces or serialized payloads', () => {
  install();
  const component = row('mcp__query');
  for (const [text, preview] of [
    ['{"ok":true,"items":[1,2]}', 'Structured result with 2 fields'],
    ['[{"id":1},{"id":2}]', '2 result items'],
    ['{\n  "partial":', 'Structured output …'],
  ]) {
    component.updateResult({ content: [{ type: 'text', text: text! }], isError: false });
    expect(plain(component)[2]).toBe(`   ${preview} [ctrl+o]`);
    component.setExpanded(true);
    expect(plain(component).join('\n')).toContain(text!.split('\n')[0]);
    component.setExpanded(false);
  }
});

it('previews long bash output instead of the truncation hint', () => {
  install();
  const component = row('bash', createBashToolDefinition(process.cwd()));
  const lines = Array.from({ length: 12 }, (_, index) => `line ${index + 1}`);
  component.updateResult({ content: [{ type: 'text', text: lines.join('\n') }], isError: false });
  const preview = plain(component)[2]!;
  expect(preview).toMatch(/^ {3}line \d+ … \[ctrl\+o\]$/);
  expect(preview).not.toContain('earlier lines');
});

it('marks truncated bash results in the collapsed line while keeping native expanded details', () => {
  const truncatedResult = {
    content: [
      {
        type: 'text',
        text: `${Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join('\n')}\n\n[Showing lines 501-2500 of 2500. Full output: /tmp/pi-bash-test.log]`,
      },
    ],
    details: {
      truncation: {
        content: 'line 12',
        truncated: true,
        truncatedBy: 'lines',
        totalLines: 2500,
        totalBytes: 80_000,
        outputLines: 2000,
        outputBytes: 40_000,
        lastLinePartial: false,
        firstLineExceedsLimit: false,
        maxLines: 2000,
        maxBytes: 51_200,
      },
      fullOutputPath: '/tmp/pi-bash-test.log',
    },
    isError: false,
  };
  const native = row('bash', createBashToolDefinition(process.cwd()));
  native.updateResult(truncatedResult);
  native.setExpanded(true);
  const expanded = native.render(80);

  install();
  const component = row('bash', createBashToolDefinition(process.cwd()));
  component.updateResult(truncatedResult);
  expect(plain(component)).toHaveLength(3);
  expect(plain(component)[2]).toMatch(/^ {3}line \d+ … \[truncated\] \[ctrl\+o\]$/);
  expect(plain(component)[2]).not.toContain('earlier lines');
  component.setExpanded(true);
  expect(component.render(80)).toEqual(expanded);
  expect(plain(component).join('\n')).toContain('Full output: /tmp/pi-bash-test.log');
  component.setExpanded(false);

  // Long truncated lines keep the [truncated] badge pinned and keep the row background unbroken.
  const longTruncated = {
    content: [{ type: 'text', text: `${'x'.repeat(120)}\nsecond` }],
    details: { truncation: { truncated: true } },
    isError: false,
  };
  component.updateResult(longTruncated);
  expect(plain(component)[2]).toMatch(/^ {3}x+… \[truncated\] \[ctrl\+o\]$/);
  for (const width of [0, 1, 2, 5, 8, 12, 20, 24, 28, 40, 80]) {
    const rendered = component.render(width);
    expect(rendered).toHaveLength(3);
    expect(rendered.every((line) => visibleWidth(line) <= width)).toBe(true);
    expect(rendered.slice(1).every((line) => !line.includes('\x1b[0m'))).toBe(true);
  }

  // Narrow rows preserve preview text and the complete expand hint, shortening or dropping the badge as needed.
  const shortTruncated = {
    content: [{ type: 'text', text: 'out' }],
    details: { truncation: { truncated: true } },
    isError: false,
  };
  component.updateResult(shortTruncated);
  expect(plain(component, 30)[2]).toBe('   out … [truncated] [ctrl+o]');
  expect(plain(component, 24)[2]).toBe('   ou… [trunc] [ctrl+o]');
  expect(plain(component, 20)[2]).toBe('   out … [ctrl+o]');
  for (const width of [20, 24, 30]) {
    const rendered = component.render(width);
    expect(rendered.slice(1).map(visibleWidth)).toEqual([width, width]);
    expect(rendered.slice(1).every((line) => !line.includes('\x1b[0m'))).toBe(true);
  }

  // Streaming truncation and fullOutputError also show the badge; truncated: false does not.
  component.updateResult(longTruncated, true);
  expect(plain(component)[2]).toContain('[truncated]');
  component.updateResult({
    content: [{ type: 'text', text: 'out' }],
    details: { fullOutputError: 'ENOSPC' },
    isError: false,
  });
  expect(plain(component)[2]).toContain('[truncated]');
  component.updateResult({
    content: [{ type: 'text', text: 'out' }],
    details: { truncation: { truncated: false } },
    isError: false,
  });
  expect(plain(component)[2]).toBe('   out [ctrl+o]');

  // Still works when the expand keybinding is unset.
  setKeybindings(new KeybindingsManager({ 'app.tools.expand': { defaultKeys: [] } }));
  component.updateResult(longTruncated);
  expect(plain(component)[2]).toMatch(/^ {3}x+… \[truncated\]$/);
});

it('indents collapsed rows by outputPad like the expanded shell', () => {
  install();
  const component = row('custom');
  component.updateResult(result);
  component.setOutputPad(0);
  expect(plain(component).slice(1)).toEqual(['▸ custom printf "first\\nsecond\\nthird"', '  first … [ctrl+o]']);
  component.setOutputPad(3);
  expect(plain(component).slice(1)).toEqual(['   ▸ custom printf "first\\nsecond\\nthird"', '     first … [ctrl+o]']);
  expect(component.render(80).slice(1).map(visibleWidth)).toEqual([80, 80]);
});

it('caps the text scanned for unrendered previews and caches per width', () => {
  install();
  const component = row('mcp__big');
  const big = JSON.stringify({ items: Array.from({ length: 20_000 }, (_, id) => ({ id })) });
  const parse = vi.spyOn(JSON, 'parse');
  component.updateResult({ content: [{ type: 'text', text: big }], isError: false });
  expect(plain(component)[2]).toBe('   Structured output [ctrl+o]');
  component.render(80);
  component.render(80);
  const calls = parse.mock.calls.filter(([text]) => typeof text === 'string' && text.startsWith('{"items"'));
  expect(calls.length).toBeLessThanOrEqual(1);
  expect(calls.every(([text]) => (text as string).length <= 64 * 1024)).toBe(true);
  parse.mockRestore();
});

it('does not touch the expansion state of print, JSON, and RPC runtimes', () => {
  for (const mode of ['print', 'json', 'rpc'] as const) {
    const { ctx } = install(mode);
    expect(ctx.ui.setToolsExpanded).not.toHaveBeenCalled();
  }
});

it('reuses expanded Frame lines across unchanged renders and drops them on invalidate', () => {
  const { ctx } = install();
  const base = createBashToolDefinition(process.cwd());
  const component = row('bash', base);
  component.updateResult(result);
  component.setExpanded(true);
  const first = component.render(80);
  const second = component.render(80);
  expect(second).toBe(first);

  // Invalidate the Frame instance directly (ToolExecutionComponent.invalidate() recreates it).
  const wrapped = resolver!('bash', () => base as unknown as ReturnType<Parameters<ToolRendererResolver>[1]>)!;
  const frame = wrapped.renderResult!(
    { content: [{ type: 'text', text: '\nfirst\nsecond\nthird' }], details: { untouched: true } },
    { expanded: true, isPartial: false },
    ctx.ui.theme,
    {
      args: { command: 'echo hi' },
      toolCallId: 'call-1',
      invalidate: () => {},
      lastComponent: undefined,
      state: {},
      cwd: process.cwd(),
      executionStarted: true,
      argsComplete: true,
      isPartial: false,
      expanded: true,
      showImages: true,
      isError: false,
      durationMs: undefined,
      outputPad: 1,
      keyText: () => 'ctrl+o',
      keyHint: () => 'ctrl+o',
    },
  )!;
  const frameFirst = frame.render(80);
  expect(frame.render(80)).toBe(frameFirst);
  // Resize produces freshly laid-out lines at the new width.
  const frameResized = frame.render(40);
  expect(frameResized).not.toBe(frameFirst);
  expect(frameResized.every((line) => visibleWidth(line) <= 40)).toBe(true);
  // Invalidating clears the cache even at the same width.
  frame.invalidate();
  const frameAfter = frame.render(40);
  expect(frameAfter).not.toBe(frameResized);
  expect(frameAfter).toEqual(frameResized);

  // Inner content mutation and call-frame bottom-padding state change both invalidate the cached output.
  const innerText = new Text('initial', 0, 0);
  const sharedState: Record<string, unknown> = {};
  const custom = resolver!('custom', () => ({
    renderCall: () => innerText,
    renderResult: () => new Text('done', 0, 0),
  }))!;
  const callFrame = custom.renderCall!({}, ctx.ui.theme, {
    args: {},
    toolCallId: 'call-2',
    invalidate: () => {},
    lastComponent: undefined,
    state: sharedState,
    cwd: process.cwd(),
    executionStarted: true,
    argsComplete: true,
    isPartial: true,
    expanded: true,
    showImages: true,
    isError: false,
    durationMs: undefined,
    outputPad: 1,
    keyText: () => 'ctrl+o',
    keyHint: () => 'ctrl+o',
  })!;
  const callPending = callFrame.render(40);
  expect(callFrame.render(40)).toBe(callPending);
  // Changing inner text produces updated lines.
  innerText.setText('updated');
  const callUpdated = callFrame.render(40);
  expect(callUpdated).not.toBe(callPending);
  expect(callUpdated.map((l) => stripVTControlCharacters(l).trim())).toContain('updated');
  // Recording a result flips the call frame's bottom blank padding off.
  custom.renderResult!(
    { content: [{ type: 'text', text: 'done' }], details: undefined },
    { expanded: true, isPartial: false },
    ctx.ui.theme,
    {
      args: {},
      toolCallId: 'call-2',
      invalidate: () => {},
      lastComponent: undefined,
      state: sharedState,
      cwd: process.cwd(),
      executionStarted: true,
      argsComplete: true,
      isPartial: false,
      expanded: true,
      showImages: true,
      isError: false,
      durationMs: undefined,
      outputPad: 1,
      keyText: () => 'ctrl+o',
      keyHint: () => 'ctrl+o',
    },
  );
  const callWithResult = callFrame.render(40);
  expect(callWithResult).not.toBe(callUpdated);
  expect(callWithResult).toHaveLength(callUpdated.length - 1);
});
