/**
 * adr — inject the repo's ADR index into the system prompt.
 *
 * When any ancestor of cwd contains the ADR directory — `docs/decisions` by
 * default, or `adr.dir` from settings.json — its numbered filenames (the
 * "veto list") go into a `decision_records` system prompt section on
 * before_agent_start.
 * Full ADRs are read on demand by the agent; only paths ride the prompt.
 *
 * Conventions:
 *  - ADRs are NNNN-kebab-title.md directly in the configured directory
 *  - superseded ADRs move to <dir>/superseded/ (excluded by the non-recursive
 *    readdir — no status parsing)
 *  - template files (0000-*) are excluded
 *
 * Recomputed per prompt, so the index is never stale within a session.
 * No-ops when the configured directory does not exist.
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

const DEFAULT_ADR_DIR = join('docs', 'decisions');
const ADR_FILE = /^\d{4}-.+\.md$/;
const SECTION = 'decision_records';

/** True only for a stat-able directory; EACCES etc. count as unavailable. */
function isDirectory(path: string): boolean {
  try {
    return statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
  } catch {
    return false;
  }
}

/**
 * The ADR directory named by `adr.dir` in settings.json. A relative path is
 * resolved under each ancestor of cwd; an absolute path is probed as-is.
 * Unset, empty, or non-string values fall back to `docs/decisions`.
 */
export function readAdrDir(settings: unknown): string {
  const dir = (settings as { adr?: { dir?: unknown } } | null | undefined)?.adr?.dir;
  return typeof dir === 'string' && dir.trim() !== '' ? dir : DEFAULT_ADR_DIR;
}

/** Walk up from `start` to the repo root (or filesystem root); first match wins. */
export function findAdrDir(start: string, adrDir: string = DEFAULT_ADR_DIR): string | null {
  let dir = start;
  for (;;) {
    const candidate = join(dir, adrDir);
    if (isDirectory(candidate)) return candidate;
    // `.git` is a directory in a checkout and a file in a worktree; either marks the repo root.
    if (existsSync(join(dir, '.git'))) return null;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** Active ADR filenames, sorted by number. Templates excluded. Unreadable dirs yield []. */
export function listAdrs(dir: string): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  return entries.filter((f) => ADR_FILE.test(f) && !f.startsWith('0000-')).sort();
}

const framing = (adrDir: string) => `## Decision records

This repo has ADRs in ${adrDir.replace(/\\/g, '/')}/. These are settled decisions: read the relevant file before proposing or changing anything it touches, and do not contravene one without asking, unless the user explicitly overrides.`;

export default function (pi: ExtensionAPI) {
  // `getSettings` arrived in pi 0.99; older versions keep the default directory
  // instead of failing to load (peer range still starts at 0.86).
  const settings = typeof pi.getSettings === 'function' ? pi.getSettings() : undefined;
  const adrDir = readAdrDir(settings);
  // A named prompt section lets pi record a small transcript delta (cache-friendly)
  // instead of replacing the whole system prompt every run.
  pi.on('before_agent_start', (event, ctx) => {
    const dir = findAdrDir(ctx.cwd, adrDir);
    const adrs = dir ? listAdrs(dir) : [];
    const { sections } = event.systemPromptOptions;
    if (adrs.length === 0) {
      delete sections[SECTION];
      return;
    }
    // Relative to cwd, so the paths resolve when pi runs in a subdirectory.
    const list = adrs.map((f) => `- ${relative(ctx.cwd, join(dir!, f))}`).join('\n');
    sections[SECTION] = `${framing(adrDir)}\n\n${list}`;
  });
}
