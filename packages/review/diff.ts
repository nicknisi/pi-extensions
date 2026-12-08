import { createHash } from 'node:crypto';

/** A hunk's range on the new side of the diff. */
export interface Hunk {
  start: number;
  lines: number;
}

export interface ChangedFile {
  /** The path after the change, or the old path of a deleted file. */
  path: string;
  deleted: boolean;
  hunks: Hunk[];
  /** This file's section of the diff, as given. */
  text: string;
  /** Covers the path, a mode change and the hunks with their line numbers, not blob ids, so it survives a rebase that leaves this file's hunks where they were. */
  hash: string;
}

const HUNK = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/;
const MODE = /^(old|new|new file|deleted file) mode /;

/** `a/src/x.ts` -> `src/x.ts`; `/dev/null` -> undefined. */
function sidePath(value: string): string | undefined {
  const path = value.split('\t')[0] ?? '';
  return path === '/dev/null' ? undefined : path.replace(/^[a-z]\//, '');
}

/**
 * Split a unified diff into its files.
 * shortcut: expects unquoted paths and the default a/ b/ prefixes, decode git's quoted paths if a host can't pass `-c core.quotePath=false`.
 */
export function parseDiff(diff: string): ChangedFile[] {
  const files: ChangedFile[] = [];
  for (const text of diff.split(/^(?=diff --git )/m)) {
    if (!text.startsWith('diff --git ')) continue;
    const lines = text.split('\n');
    const firstHunk = lines.findIndex((line) => HUNK.test(line));
    // Only the header names paths: a removed line that starts with `-- ` also renders as `--- `.
    const header = firstHunk === -1 ? lines : lines.slice(0, firstHunk);
    // `a/X b/X`: when both sides name the same path, the second half is that path, even if it contains " b/".
    const sides = (lines[0] ?? '').slice('diff --git '.length);
    const half = sides.slice((sides.length + 5) / 2);
    let path = sides === `a/${half} b/${half}` ? half : (sides.split(' b/').pop() ?? '');
    let oldPath: string | undefined;
    let deleted = false;
    for (const line of header) {
      if (line.startsWith('deleted file mode')) deleted = true;
      else if (line.startsWith('rename to ')) path = line.slice('rename to '.length);
      else if (line.startsWith('--- ')) oldPath = sidePath(line.slice(4));
      else if (line.startsWith('+++ ')) path = sidePath(line.slice(4)) ?? path;
    }
    if (deleted && oldPath !== undefined) path = oldPath;
    const hunks: Hunk[] = [];
    for (const line of firstHunk === -1 ? [] : lines.slice(firstHunk)) {
      const match = HUNK.exec(line);
      if (match) hunks.push({ start: Number(match[1]), lines: match[2] === undefined ? 1 : Number(match[2]) });
    }
    // With no hunks (a binary file, a pure rename) the header is all there is, blob ids included.
    // With hunks, the header's mode lines still count: losing the executable bit is a change with no hunk of its own.
    const modes = header.filter((line) => MODE.test(line));
    const body = firstHunk === -1 ? text : [...modes, ...lines.slice(firstHunk)].join('\n');
    const hash = createHash('sha256')
      .update(`${path}\0${deleted ? 'deleted' : ''}\0${body}`)
      .digest('hex');
    files.push({ path, deleted, hunks, text, hash });
  }
  return files;
}

/**
 * True when `line` is on or near a changed hunk, the only place a review comment can attach.
 * The default slack matches the recall eval, where every labelled bug sat within 10 lines of a hunk.
 */
export function anchored(file: ChangedFile, line: number, slack = 10): boolean {
  if (!Number.isInteger(line) || line < 1) return false;
  // A deleted file, a pure rename and a binary file show no line on the new side, so the file itself is the anchor.
  if (file.deleted || file.hunks.length === 0) return true;
  return file.hunks.some(
    (hunk) => line >= hunk.start - slack && line <= hunk.start + Math.max(hunk.lines, 1) - 1 + slack,
  );
}
