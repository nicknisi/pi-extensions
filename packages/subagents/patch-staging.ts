/** Helpers behind /patches: which patches to offer, single-hunk sub-patches, and decision persistence. */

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

export interface PatchFileRef {
  runId: string;
  patchPath: string;
}

export interface PatchCandidate extends PatchFileRef {
  run: RunArtifact;
}

/**
 * Only a completed worktree run can attest to a settled export. Missing
 * records are not permission.
 */
export function selectPendingPatches(
  files: PatchFileRef[],
  artifacts: RunArtifact[],
  decisions: Record<string, unknown>,
): PatchCandidate[] {
  const runs = new Map<string, RunArtifact | undefined>();
  for (const run of artifacts) {
    if (typeof run.namespace !== 'string') continue;
    const key = `${run.namespace}/${run.runId}`;
    // Conflicting records cannot establish which snapshot is final.
    runs.set(key, runs.has(key) ? undefined : run);
  }
  const pending: PatchCandidate[] = [];
  for (const file of files) {
    if (decisions[file.patchPath]) continue;
    const namespace = path.basename(path.dirname(file.patchPath));
    const run = runs.get(`${namespace}/${file.runId}`);
    if (
      !run ||
      run.status !== 'completed' ||
      run.interrupted ||
      run.verificationPending ||
      !Number.isFinite(run.startedAt)
    )
      continue;
    if (typeof run.worktree?.path !== 'string' || !run.worktree.path) continue;
    if (run.worktree.changedFiles === 0) continue;
    if (run.worktree.patchPath !== undefined && run.worktree.patchPath !== file.patchPath) continue;
    // Legacy runs have no storage record. A new, incomplete record is not legacy.
    const { storage, verification } = run;
    if (
      storage !== undefined &&
      (storage?.patch !== 'saved' ||
        !['saved', 'partial'].includes(storage.report) ||
        !['saved', 'unavailable', 'disabled'].includes(storage.transcript))
    )
      continue;
    const requested = run.resume?.verification;
    if (
      requested !== undefined &&
      (typeof requested !== 'string' || !requested.trim() || verification?.command !== requested)
    )
      continue;
    if (verification !== undefined && (verification?.outcome !== 'passed' || verification.verdict !== 'same-patch'))
      continue;
    pending.push({ ...file, run });
  }
  return pending;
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
