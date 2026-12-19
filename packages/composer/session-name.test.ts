import {
  copyToClipboard,
  type KeybindingsManager,
  type ExtensionCommandContext,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionUIContext,
} from '@earendil-works/pi-coding-agent';
import { getKeybindings, type EditorTheme, type TUI, type TuiMouseEvent } from '@earendil-works/pi-tui';
import { expect, it, vi } from 'vitest';
import * as config from './config.js';
import { ansiTheme, runtimeFor, SCENARIOS } from './fixtures.js';
import composer from './index.js';
import { renderAbove, renderFooter, sessionNameClicks } from './render.js';
import { plainText } from './utils.js';

vi.mock(import('@earendil-works/pi-coding-agent'), async (original) => ({
  ...(await original()),
  copyToClipboard: vi.fn(async () => {}),
}));

async function mount() {
  vi.mocked(copyToClipboard).mockClear();
  const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => Promise<void>>();
  const registerCommand = vi.fn<ExtensionAPI['registerCommand']>();
  const setEditorComponent = vi.fn<ExtensionUIContext['setEditorComponent']>();
  const notify = vi.fn();
  const getSessionId = vi.fn(() => 'b5438b0b-76f6-4da2-a47b-3a2719805070');
  const ctx = {
    mode: 'tui',
    getContextUsage: () => undefined,
    sessionManager: { getSessionId },
    ui: {
      theme: ansiTheme,
      notify,
      setEditorComponent,
      setFooter: vi.fn(),
      setWidget: vi.fn(),
      setWorkingIndicator: vi.fn(),
      setWorkingMessage: vi.fn(),
    },
  } as unknown as ExtensionCommandContext;
  composer({
    on: handlers.set.bind(handlers),
    events: { on: vi.fn(), emit: vi.fn() },
    registerCommand,
    getSessionName: () => '界界 a long name',
  } as unknown as ExtensionAPI);
  const load = vi.spyOn(config, 'load').mockReturnValue(config.loadFrom({ box: { focusColor: null } }));
  await handlers.get('session_start')!({}, ctx);
  load.mockRestore();
  const factory = setEditorComponent.mock.calls[0]![0]!;
  const tui = { terminal: { rows: 24 }, requestRender: vi.fn() } as unknown as TUI;
  const editor = factory(tui, { borderColor: (s: string) => s } as EditorTheme, getKeybindings() as KeybindingsManager);
  const command = registerCommand.mock.calls[0]![1];
  return { editor, notify, getSessionId, command, ctx, handlers };
}

it('copies just the live session ID on a left click within the truncated name', async () => {
  const { editor, notify, getSessionId, ctx, handlers } = await mount();
  const click = (x: number, event: Partial<TuiMouseEvent> = {}) =>
    editor.handleMouse!({ type: 'click', button: 'left', width: 16, x, y: 0, ...event } as TuiMouseEvent);
  const line = plainText(editor.render(16)[0]!);
  expect(line).toBe('╭─── 界界 a … ─╮');
  click(4);
  click(13);
  click(5, { button: 'right' });
  click(5, { type: 'drag' });
  expect(click(5, { y: 1 })).toMatchObject({ focus: true });
  expect(copyToClipboard).not.toHaveBeenCalled();
  expect(click(5)).toEqual({ handled: true });
  await Promise.resolve();
  expect(copyToClipboard).toHaveBeenCalledWith('b5438b0b-76f6-4da2-a47b-3a2719805070');
  expect(notify).toHaveBeenCalledWith('Session ID copied', 'info');
  getSessionId.mockReturnValue('another-id');
  click(12);
  expect(copyToClipboard).toHaveBeenLastCalledWith('another-id');
  await handlers.get('session_info_changed')!({ name: '' }, ctx);
  editor.render(16);
  click(12);
  expect(copyToClipboard).toHaveBeenCalledTimes(2);
});

it('only activates actual session names, independently in each component', () => {
  const rt = runtimeFor(SCENARIOS.idle);
  rt.sessionName = 'test';
  const cfg = config.loadFrom({
    slots: { above: ['label'], footerLeft: ['text:test', 'label'], footerRight: ['label'] },
    items: { label: { prefix: '界', color: 'muted' } },
  }).config;
  const context = () => ({ rt, cfg, theme: ansiTheme });
  const copy = vi.fn();
  const above = sessionNameClicks(context, copy);
  const footer = sessionNameClicks(context, copy);
  const click = (x: number) => ({ type: 'click', button: 'left', x, y: 0 }) as TuiMouseEvent;
  renderAbove(above.context(), 24);
  const [line] = renderFooter(footer.context(), 24);
  expect(plainText(line!)).toBe(' test │ 界test   界test ');
  expect(footer.handleMouse(click(3))).toBeUndefined();
  expect(above.handleMouse(click(3))).toEqual({ handled: true });
  expect(footer.handleMouse(click(10))).toEqual({ handled: true });
  expect(footer.handleMouse(click(22))).toEqual({ handled: true });
  rt.labelOverride = 'test';
  renderAbove(above.context(), 24);
  expect(above.handleMouse(click(3))).toBeUndefined();
  expect(copy).toHaveBeenCalledTimes(3);
});

it('does not notify a closed session when a click finishes copying', async () => {
  const { editor, handlers, ctx, notify } = await mount();
  editor.render(16);
  editor.handleMouse!({ type: 'click', button: 'left', width: 16, x: 5, y: 0 } as TuiMouseEvent);
  expect(copyToClipboard).toHaveBeenCalledOnce();
  await handlers.get('session_shutdown')!({}, ctx);
  expect(notify).not.toHaveBeenCalled();
});

it('does not reject if Pi invalidates the UI while the clipboard is unavailable', async () => {
  const { command, ctx } = await mount();
  vi.mocked(copyToClipboard).mockRejectedValueOnce(new Error('unavailable'));
  const pending = command.handler('copy-id', ctx);
  Object.defineProperty(ctx, 'ui', {
    get() {
      throw new Error('stale context');
    },
  });
  await expect(pending).resolves.toBeUndefined();
});

it('reports clipboard failures from the keyboard path', async () => {
  const { command, notify, ctx } = await mount();
  vi.mocked(copyToClipboard).mockRejectedValueOnce(new Error('unavailable'));
  await command.handler('copy-id', ctx);
  expect(notify).toHaveBeenCalledWith('Could not copy session ID: unavailable', 'error');
});
