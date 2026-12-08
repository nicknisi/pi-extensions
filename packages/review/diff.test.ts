import { describe, expect, it } from 'vitest';
import { anchored, parseDiff } from './diff.js';

const MODIFIED = `diff --git a/src/app.ts b/src/app.ts
index 1111111..2222222 100644
--- a/src/app.ts
+++ b/src/app.ts
@@ -10,4 +10,5 @@ export function run() {
 const a = 1;
--- a removed line that looks like a header
+const b = 2;
+const c = 3;
 return a;
@@ -40 +41,2 @@
-old();
+next();
+more();
`;

const ADDED = `diff --git a/src/new.ts b/src/new.ts
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/src/new.ts
@@ -0,0 +1,2 @@
+export const x = 1;
+export const y = 2;
`;

const DELETED = `diff --git a/src/gone.ts b/src/gone.ts
deleted file mode 100644
index 4444444..0000000
--- a/src/gone.ts
+++ /dev/null
@@ -1,2 +0,0 @@
-export const x = 1;
-export const y = 2;
`;

const RENAMED = `diff --git a/src/old name.ts b/src/new name.ts
similarity index 100%
rename from src/old name.ts
rename to src/new name.ts
`;

const BINARY = `diff --git a/logo.png b/logo.png
index 5555555..6666666 100644
Binary files a/logo.png and b/logo.png differ
`;

describe('parseDiff', () => {
  it('reads each file, its hunks on the new side, and its own section of the diff', () => {
    const files = parseDiff(MODIFIED + ADDED);
    expect(files.map((file) => file.path)).toEqual(['src/app.ts', 'src/new.ts']);
    expect(files[0]?.hunks).toEqual([
      { start: 10, lines: 5 },
      { start: 41, lines: 2 },
    ]);
    expect(files[1]?.hunks).toEqual([{ start: 1, lines: 2 }]);
    expect(files[0]?.text).toBe(MODIFIED);
  });

  it('does not take a removed line that starts with "-- " for a path', () => {
    expect(parseDiff(MODIFIED)[0]?.path).toBe('src/app.ts');
  });

  it('names a deleted file by its old path', () => {
    expect(parseDiff(DELETED)).toMatchObject([{ path: 'src/gone.ts', deleted: true }]);
  });

  it('names a renamed file by its new path, and handles files with no hunks', () => {
    expect(parseDiff(RENAMED + BINARY)).toMatchObject([
      { path: 'src/new name.ts', hunks: [] },
      { path: 'logo.png', hunks: [] },
    ]);
  });

  it('keeps a path that contains " b/" when no +++ line names it', () => {
    const mode = 'diff --git a/src/ b/run.sh b/src/ b/run.sh\nold mode 100644\nnew mode 100755\n';
    expect(parseDiff(mode)[0]?.path).toBe('src/ b/run.sh');
  });

  it('ignores text before the first file', () => {
    expect(parseDiff(`warning: something\n${ADDED}`)).toHaveLength(1);
    expect(parseDiff('')).toEqual([]);
  });

  it('keeps a hash through a rebase and changes it when a hunk changes', () => {
    const rebased = MODIFIED.replace('index 1111111..2222222', 'index aaaaaaa..bbbbbbb');
    const edited = MODIFIED.replace('+const c = 3;', '+const c = 4;');
    const hash = (diff: string): string | undefined => parseDiff(diff)[0]?.hash;
    expect(hash(rebased)).toBe(hash(MODIFIED));
    expect(hash(edited)).not.toBe(hash(MODIFIED));
    // A mode change has no hunk of its own, so the same hunks with a new mode are a different change.
    const chmod = MODIFIED.replace('index 1111111', 'old mode 100755\nnew mode 100644\nindex 1111111');
    expect(parseDiff(chmod)).toMatchObject([{ path: 'src/app.ts', hunks: [{ start: 10 }, { start: 41 }] }]);
    expect(hash(chmod)).not.toBe(hash(MODIFIED));
    // A binary file has no hunks, so its blob ids are all that tell two versions apart.
    expect(hash(BINARY.replace('6666666', '7777777'))).not.toBe(hash(BINARY));
  });
});

describe('anchored', () => {
  const [file] = parseDiff(MODIFIED);
  const [gone] = parseDiff(DELETED);

  it('accepts a line in or near a hunk and rejects one far from every hunk', () => {
    if (!file || !gone) throw new Error('fixture did not parse');
    expect(anchored(file, 12)).toBe(true);
    expect(anchored(file, 24)).toBe(true);
    expect(anchored(file, 25, 0)).toBe(false);
    expect(anchored(file, 200)).toBe(false);
    expect(anchored(gone, 1)).toBe(true);
  });

  it('rejects a line that is not a positive whole number, even on a new or deleted file', () => {
    const [added] = parseDiff(ADDED);
    if (!added || !gone) throw new Error('fixture did not parse');
    for (const line of [0, -3, 1.5, Number.NaN]) {
      expect(anchored(added, line)).toBe(false);
      expect(anchored(gone, line)).toBe(false);
    }
    expect(anchored(added, 1)).toBe(true);
  });

  it('accepts any line of a file the diff shows no lines of', () => {
    // A rename with no edits can still break whatever opens the old path, and there is no hunk to point at.
    for (const file of parseDiff(RENAMED + BINARY)) {
      expect(file.hunks).toEqual([]);
      expect(anchored(file, 7)).toBe(true);
      expect(anchored(file, 0)).toBe(false);
    }
  });
});
