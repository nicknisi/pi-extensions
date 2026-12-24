import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';

export { subagentsDir } from './subagents-dir.ts';

// Children are hermetic, but some host behavior must reach them (Fast mode's
// request hook). Extensions register an inline factory here and every child
// loads it. Process-global via Symbol.for: each extension loads its own copy
// of this module, so a module-level map would not be shared.

const CHILD_EXTENSIONS = Symbol.for('@nicknisi/pi-shared/child-extensions');

/** Inline extensions loaded into every subagent child, keyed by name (re-register to replace). */
export function childExtensions(): Map<string, ExtensionFactory> {
  const g = globalThis as { [CHILD_EXTENSIONS]?: Map<string, ExtensionFactory> };
  g[CHILD_EXTENSIONS] ??= new Map();
  return g[CHILD_EXTENSIONS];
}

/** Whether a process exists. shortcut: a pid reused after a reboot reads as alive, so that ghost waits for age GC; a boot id would fix it. */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}
