/** Helpers behind /patches: which patches to offer, single-hunk sub-patches, and decision persistence. */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ParsedPatch, PatchHunk, RunArtifact } from '@nicknisi/pi-shared';

export interface PatchState {
  version: 1;
  decisions: Record<string, { decision: 'applied' | 'discarded'; at: number }>;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Read `<dir>/state.json`; missing or corrupt state starts fresh, malformed entries are dropped. */
export function loadPatchState(dir: string): PatchState {
  try {
    const j: unknown = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
    if (isRecord(j) && isRecord(j.decisions)) {
      const decisions: PatchState['decisions'] = {};
      for (const [key, entry] of Object.entries(j.decisions)) {
        if (
          isRecord(entry) &&
          (entry.decision === 'applied' || entry.decision === 'discarded') &&
          typeof entry.at === 'number'
        ) {
          decisions[key] = { decision: entry.decision, at: entry.at };
        }
      }
      return { version: 1, decisions };
    }
  } catch {
    // missing/corrupt state — start fresh
  }
  return { version: 1, decisions: {} };
}

let tmpSeq = 0;

/**
 * Persist one decision as a read-modify-write of the CURRENT state.json
 * (re-read immediately before writing, then temp file + rename) so decisions
 * made concurrently by another pi process are merged, not overwritten.
 * Returns the merged state. Best-effort: a failed write just means the patch
 * re-appears next time.
 */
export function recordPatchDecision(
  dir: string,
  patchPath: string,
  decision: 'applied' | 'discarded',
  at: number = Date.now(),
): PatchState {
  const state = loadPatchState(dir);
  state.decisions[patchPath] = { decision, at };
  const file = path.join(dir, 'state.json');
  const tmp = `${file}.${process.pid}.${++tmpSeq}.tmp`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, file);
  } catch {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // ignore
    }
  }
  return state;
}

/** A resumed child can replace the export at the same path. */
export function patchDecisionKey(file: string, bytes: Buffer): string {
  return file + '#' + createHash('sha256').update(bytes).digest('hex');
}

function legacyDecisionApplies(file: string, decision: unknown): boolean {
  if (!decision) return false;
  if (!isRecord(decision) || typeof decision.at !== 'number') return true;
  try {
    return Math.floor(fs.statSync(file).mtimeMs) <= decision.at;
  } catch {
    return true;
  }
}

export interface PatchFileRef {
  runId: string;
  patchPath: string;
}

export interface PatchCandidate extends PatchFileRef {
  /** The run artifact, when one exists (orphan patches have none). */
  run: RunArtifact | undefined;
}

/**
 * Keep only patches worth stamping and offering: every patch without an
 * apply/discard decision, from any namespace or repository, orphans included.
 * Decided patches are skipped up front so they never pay for a pre-flight.
 */
export function selectPendingPatches(
  files: PatchFileRef[],
  artifacts: Map<string, RunArtifact>,
  decisions: Record<string, unknown>,
): PatchCandidate[] {
  return files
    .filter((file) => !legacyDecisionApplies(file.patchPath, decisions[file.patchPath]))
    .map((file) => ({ ...file, run: artifacts.get(file.runId) }))
    .filter(
      ({ run, patchPath }) =>
        !run?.worktree?.exportFailed && (!run?.worktree?.baseCommit || run.worktree.patchPath === patchPath),
    );
}

/** A standalone patch holding one hunk under its owning file's header, for `git apply`. */
export function buildHunkPatch(parsed: ParsedPatch, hunk: PatchHunk): string | undefined {
  const file = parsed.files[hunk.fileIndex];
  if (!file) return undefined;
  return [...file.header, hunk.header, ...hunk.body].join('\n') + '\n';
}

/** Map with at most `limit` calls in flight; results keep input order. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = Array.from({ length: items.length });
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker));
  return results;
}
