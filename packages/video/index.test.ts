import type { ExtensionAPI, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { describe, expect, it } from 'vitest';
import extension, { TOOL_NAMES } from './index.js';

describe('video extension', () => {
  function setup(active: string[]) {
    const tools = new Map<string, ToolDefinition>();
    const commands = new Map<string, unknown>();
    let start: (() => void) | undefined;
    const api = {
      registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
      registerCommand: (name: string, command: unknown) => commands.set(name, command),
      on: (event: string, handler: () => void) => {
        if (event === 'session_start') start = handler;
      },
      exec: () => Promise.reject(new Error('unused')),
      getActiveTools: () => active,
      getAllTools: () => [...tools.values()],
      setActiveTools: (names: string[]) => {
        active.splice(0, active.length, ...names);
      },
    };
    extension(api as unknown as ExtensionAPI);
    return { tools, commands, start, active };
  }

  it('registers deferred tools and /video-doctor', () => {
    const { tools, commands } = setup(['read']);
    expect([...tools.keys()]).toEqual([...TOOL_NAMES]);
    for (const name of TOOL_NAMES) expect(tools.get(name)?.exposure).toBe('deferred');
    expect(tools.get('elevenlabs_tts')?.parameters).toHaveProperty('required', expect.arrayContaining(['text']));
    expect(tools.get('elevenlabs_sfx')?.parameters).toHaveProperty('required', expect.arrayContaining(['prompt']));
    expect(tools.get('audio_waveform')?.parameters).toHaveProperty('required', expect.arrayContaining(['path']));
    expect(tools.get('contact_sheet')?.annotations).toMatchObject({ openWorldHint: false, readOnlyHint: false });
    expect(tools.get('elevenlabs_tts')?.annotations).toMatchObject({ openWorldHint: true });
    expect(commands.has('video-doctor')).toBe(true);
  });

  it('declares deferred tools when tool_search is off, and leaves them deferred when it is on', () => {
    const plain = setup(['read', 'bash']);
    plain.start?.();
    expect(plain.active).toEqual(['read', 'bash', ...TOOL_NAMES]);

    const searchable = setup(['read', 'tool_search']);
    searchable.start?.();
    expect(searchable.active).toEqual(['read', 'tool_search']);
  });
});
