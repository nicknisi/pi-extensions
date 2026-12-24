import { existsSync, lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Replicated from pi utils/paths.js + core/tools/path-utils.js (not exported).
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
const NARROW_NO_BREAK_SPACE = '\u202F';

/**
 * True when running under Pi < 1.11, whose file tools stripped a leading `@`
 * and normalized Unicode spaces to ASCII before checking disk.
 */
export function isLegacyPathHost(version: string | undefined): boolean {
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

function normalizePath(input: string, legacyReadTool = false): string {
  let p = input;
  if (legacyReadTool) {
    p = p.replace(UNICODE_SPACES, ' ');
    if (p.startsWith('@')) p = p.slice(1);
  }
  if (process.platform === 'win32') p = normalizeWindowsShellPath(p);
  if (p === '~') return homedir();
  if (p.startsWith('~/') || (process.platform === 'win32' && p.startsWith('~\\'))) return join(homedir(), p.slice(2));
  if (p.startsWith('file://')) {
    try {
      return fileURLToPath(p);
    } catch {
      return p;
    }
  }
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
  const p = normalizePath(filePath);
  return isAbsolute(p) ? resolve(p) : resolve(normalizePath(cwd), p);
}

function entryExists(filePath: string): boolean {
  try {
    lstatSync(filePath);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code !== 'ENOENT';
  }
}

/**
 * Mirror of pi's `resolveReadPath` for the active host version (`pi < 1.11` vs `>= 1.11`):
 * returns the absolute path the host's `read` tool actually opens.
 */
export function resolvePiReadPath(filePath: string, cwd: string, version: string | undefined): string {
  if (isLegacyPathHost(version)) {
    const p = normalizePath(filePath, true);
    const resolved = isAbsolute(p) ? resolve(p) : resolve(normalizePath(cwd), p);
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
