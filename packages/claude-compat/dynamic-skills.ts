/**
 * Dynamic Skills Extension
 *
 * Adds Claude Code-style !`command` support to pi skills. When a SKILL.md
 * contains !`command` placeholders, the shell commands are executed at
 * invocation time and the output is inlined before the model sees it.
 *
 * Example SKILL.md:
 *   ---
 *   name: pr-summary
 *   description: Summarize changes in a pull request
 *   ---
 *   - PR diff: !`gh pr diff`
 *   - Changed files: !`gh pr diff --name-only`
 *
 *   ```!
 *   gh pr view --json title,body
 *   ```
 *
 *   Summarize this pull request...
 *
 * Handles two invocation paths:
 *   1. /skill:name — intercepted at input, expanded with commands executed
 *   2. Agent reads SKILL.md via read tool — output patched in tool_result
 *
 * Security boundary: commands are only executed for SKILL.md files that pi has
 * actually registered as skills, i.e. files discovered under a configured skill
 * path. Reading an arbitrary SKILL.md — say, from a freshly cloned untrusted
 * repo — never executes anything, because that file is not a registered skill.
 * Without this guard, `read`ing a hostile SKILL.md is remote code execution.
 */

import { stripFrontmatter, VERSION, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { exec as execCb } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Matches both dynamic-command forms, mirroring Claude Code:
 *   - a fenced block opened with ```! for multi-line commands
 *   - inline !`command`, recognized only when ! starts a line or follows
 *     whitespace, so `KEY=!`cmd`` stays literal text and does not execute
 *
 * Group 1 is a fenced body, group 2 an inline command; exactly one is set.
 */
export const CMD_RE = /^```!\r?\n([\s\S]*?)\r?\n```[ \t]*$|(?<=^|\s)!`([^`]+)`/gm;
export const HAS_CMD = /^```!\r?\n|(?<=^|\s)!`[^`]+`/m;

function runCommand(command: string, cwd: string, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve) => {
    execCb(
      command,
      { cwd, timeout: 30_000, maxBuffer: 1024 * 512, encoding: 'utf-8', signal },
      (err, stdout, stderr) => {
        // Fenced blocks are multi-line; label with the first line only.
        const [first, ...rest] = command.split('\n');
        const label = rest.length > 0 ? `${first}…` : first;
        if (err && !stdout && !stderr) {
          resolve(`[!\`${label}\` failed: ${err.message}]`);
          return;
        }
        resolve((stdout || stderr || '').trim());
      },
    );
  });
}

export async function expandCommands(text: string, cwd: string, signal?: AbortSignal): Promise<string> {
  const matches = [...text.matchAll(CMD_RE)];
  if (matches.length === 0) return text;

  // Run all commands in parallel. Matches come from the original text and are
  // replaced by index, so command output is never re-scanned for placeholders.
  const outputs = await Promise.all(matches.map((m) => runCommand(m[1] ?? m[2] ?? '', cwd, signal)));

  // Replace in reverse to preserve indices
  let result = text;
  for (let i = matches.length - 1; i >= 0; i--) {
    // i is bounded by matches.length, and outputs is built from matches.
    const match = matches[i]!;
    const start = match.index!;
    const end = start + match[0].length;
    result = result.slice(0, start) + (outputs[i] ?? '') + result.slice(end);
  }
  return result;
}

/** Canonical form of a path for allowlist comparison (symlinks resolved when possible). */
function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

// Replicated from pi utils/paths.js + core/tools/path-utils.js (not exported).
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
const NARROW_NO_BREAK_SPACE = '\u202F';

function isLegacyPathHost(version: string | undefined = VERSION): boolean {
  const match = /^(\d+)\.(\d+)/.exec(version ?? '');
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major < 1 || (major === 1 && minor < 11);
}

function normalizeWindowsShellPath(filePath: string): string {
  if (!filePath.startsWith('/') || filePath.startsWith('//') || filePath.includes('\\')) return filePath;
  const match = filePath.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
  if (!match) return filePath;
  return `${match[1]!.toUpperCase()}:\\${match[2]?.replaceAll('/', '\\') ?? ''}`;
}

function piNormalizePath(input: string, legacyReadTool = false): string {
  let p = input;
  if (legacyReadTool) {
    p = p.replace(UNICODE_SPACES, ' ');
    if (p.startsWith('@')) p = p.slice(1);
  }
  if (process.platform === 'win32') p = normalizeWindowsShellPath(p);
  if (p === '~') return homedir();
  if (p.startsWith('~/') || (process.platform === 'win32' && p.startsWith('~\\'))) return join(homedir(), p.slice(2));
  if (p.startsWith('file://')) return fileURLToPath(p);
  return p;
}

function variants(filePath: string): string[] {
  const decomposed = filePath.normalize('NFD');
  return [
    filePath,
    filePath.replace(/ (AM|PM)\./gi, `${NARROW_NO_BREAK_SPACE}$1.`),
    decomposed,
    filePath.replace(/'/g, '\u2019'),
    decomposed.replace(/'/g, '\u2019'),
  ];
}

function forms(filePath: string): string[] {
  return [...variants(filePath), ...variants(filePath.replace(UNICODE_SPACES, ' '))];
}

function urlForms(href: string): string[] {
  let url: URL;
  let names: string[][];
  try {
    url = new URL(href);
    names = url.pathname.split('/').map((name) => forms(decodeURIComponent(name)));
  } catch {
    return [];
  }
  const changed = new Set<string>();
  const formCount = names[0]?.length ?? 0;
  for (let form = 1; form < formCount; form++) {
    if (names.every((name) => name[form] === name[0])) continue;
    const varied = new URL(url);
    varied.pathname = names.map((name) => encodeURIComponent(name[form]!).replace(/%3A/gi, ':')).join('/');
    changed.add(varied.href);
  }
  return [...changed];
}

function spellings(filePath: string): string[] {
  return filePath.startsWith('file://') ? [filePath, ...urlForms(filePath)] : forms(filePath);
}

function resolveToCwd(filePath: string, cwd: string): string {
  const p = piNormalizePath(filePath);
  return isAbsolute(p) ? resolve(p) : resolve(piNormalizePath(cwd), p);
}

function entryExists(filePath: string): boolean {
  try {
    lstatSync(filePath);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code !== 'ENOENT';
  }
}

/** Mirror of pi's resolveReadPath for the active host version (pi < 1.11 vs >= 1.11). */
function piResolveReadPath(filePath: string, cwd: string, legacy = isLegacyPathHost()): string {
  if (legacy) {
    const p = piNormalizePath(filePath, true);
    const resolved = isAbsolute(p) ? resolve(p) : resolve(piNormalizePath(cwd), p);
    for (const candidate of variants(resolved)) {
      if (existsSync(candidate)) return candidate;
    }
    return resolved;
  }
  const candidates: string[] = [];
  const seen = new Set<string>();
  for (const spelling of spellings(filePath)) {
    const absolutePath = resolveToCwd(spelling, cwd);
    if (!seen.has(absolutePath)) {
      seen.add(absolutePath);
      candidates.push(absolutePath);
    }
  }
  for (const candidate of candidates) {
    if (entryExists(candidate)) return candidate;
  }
  return candidates[0]!;
}

/**
 * Resolve a read-tool path as the active pi host's read tool does, then
 * canonicalize symlinks, so the allowlist checks the file actually opened.
 */
export function normalizeReadPath(path: string, cwd: string, version: string | undefined = VERSION): string {
  return canonical(piResolveReadPath(path, cwd, isLegacyPathHost(version)));
}

/**
 * Canonical SKILL.md paths of every skill pi registered in this session. This
 * is the allowlist for command expansion: a SKILL.md that pi did not load as a
 * skill is just an untrusted file on disk.
 */
export function registeredSkillPaths(pi: Pick<ExtensionAPI, 'getCommands'>): Set<string> {
  const paths = new Set<string>();
  for (const cmd of pi.getCommands()) {
    if (cmd.source !== 'skill') continue;
    const path = cmd.sourceInfo?.path;
    if (!path) continue;
    paths.add(canonical(resolve(path)));
  }
  return paths;
}

/**
 * Build the /skill: prompt exactly like pi's built-in expansion
 * (frontmatter stripped, wrapped in a <skill> block, args appended raw).
 */
export function buildSkillPrompt(name: string, filePath: string, body: string, args: string | undefined): string {
  const block = `<skill name="${name}" location="${filePath}">\nReferences are relative to ${dirname(filePath)}.\n\n${body}\n</skill>`;
  const trimmed = args?.trim();
  return trimmed ? `${block}\n\n${trimmed}` : block;
}

export default function (pi: ExtensionAPI) {
  // ── Path 1: /skill:name invocations ───────────────────────────────────
  pi.on('input', async (event, ctx) => {
    const match = event.text.match(/^\/skill:(\S+)(?:\s+([\s\S]*))?$/);
    if (!match) return { action: 'continue' as const };

    const [, skillName, args] = match;

    // Find the skill's SKILL.md path
    const skill = pi.getCommands().find((c) => c.source === 'skill' && c.name === `skill:${skillName}`);
    const skillPath = skill?.sourceInfo.path;
    if (!skillName || !skillPath) return { action: 'continue' as const };

    // Read and check for dynamic commands
    let body: string;
    try {
      body = stripFrontmatter(readFileSync(skillPath, 'utf-8')).trim();
    } catch {
      return { action: 'continue' as const };
    }

    if (!HAS_CMD.test(body)) return { action: 'continue' as const };

    // Execute commands in the project directory, as Claude Code does.
    ctx.ui.notify(`Expanding dynamic commands in ${skillName}…`, 'info');
    const expanded = await expandCommands(body, ctx.cwd, ctx.signal);

    return { action: 'transform' as const, text: buildSkillPrompt(skillName, skillPath, expanded, args) };
  });

  // ── Path 2: Agent reads a SKILL.md via the read tool ──────────────────
  pi.on('tool_result', async (event, ctx) => {
    if (event.toolName !== 'read') return;

    const input = event.input as { path?: string } | undefined;
    if (!input?.path?.endsWith('SKILL.md')) return;

    // Check if any text block contains dynamic commands
    const hasAny = event.content.some(
      (block) => block.type === 'text' && HAS_CMD.test((block as { text: string }).text),
    );
    if (!hasAny) return;

    // Only expand for SKILL.md files pi registered as skills. Reading some
    // other SKILL.md must never execute the commands embedded in it.
    if (!registeredSkillPaths(pi).has(normalizeReadPath(input.path, ctx.cwd))) {
      ctx.ui.notify(`Skipped !\`cmd\` expansion in unregistered ${input.path}`, 'warning');
      return;
    }

    const newContent = await Promise.all(
      event.content.map(async (block) => {
        if (block.type !== 'text') return block;
        const text = (block as { text: string }).text;
        if (!HAS_CMD.test(text)) return block;
        return { ...block, text: await expandCommands(text, ctx.cwd, ctx.signal) };
      }),
    );

    return { content: newContent };
  });
}
