import * as fs from 'node:fs';
import * as path from 'node:path';
import { matchesFileDigest, type RunArtifact } from '@nicknisi/pi-shared';

export type FleetScope = 'current' | 'all';

/** On an explicit result lookup a failed report write need not hide the original input. */
function validLiveRecovery(root: string, run: RunArtifact, file: string): boolean {
  const digest = run.verification?.inputSha256;
  if (!digest || !/^[a-f0-9]{64}$/.test(digest) || !/^[\w-]+$/.test(run.runId) || !/^[\w-]+$/.test(run.namespace))
    return false;
  const patch = path.join(root, run.namespace, `${run.runId}.patch`);
  if (file !== `${patch}.${digest}.input` && (file !== patch || run.verification?.exportSha256)) return false;
  try {
    return fs.lstatSync(path.dirname(file)).isDirectory() && matchesFileDigest(file, digest);
  } catch {
    return false;
  }
}

/**
 * Merge persisted artifacts with this process's live run records, newest
 * first. Live wins for status/timing, but live records carry no output, so
 * the artifact's output is kept.
 */
export function mergeFleet(
  persisted: RunArtifact[],
  live: RunArtifact[],
  lookup?: { root: string; prefix: string },
): RunArtifact[] {
  const byId = new Map<string, RunArtifact>();
  for (const record of persisted) byId.set(record.runId, record);
  for (const record of live) {
    const stored = byId.get(record.runId);
    const merged = { ...stored, ...record, output: record.output ?? stored?.output };
    // Live receipts predate on-disk backup validation.
    const recovery = merged.verification?.recoveryPath;
    if (stored?.recoveryPatches) merged.recoveryPatches = stored.recoveryPatches;
    else delete merged.recoveryPatches;
    if (recovery && merged.verification && !merged.recoveryPatches?.includes(recovery)) {
      if (
        !stored &&
        lookup &&
        record.runId.startsWith(lookup.prefix) &&
        validLiveRecovery(lookup.root, record, recovery)
      ) {
        merged.recoveryPatches = [recovery];
      } else {
        const { recoveryPath: _stale, ...receipt } = merged.verification;
        merged.verification = receipt;
      }
    }
    byId.set(record.runId, merged);
  }
  return [...byId.values()].sort((a, b) => b.startedAt - a.startedAt);
}

/**
 * Scope the operational fleet to active runs owned by the current pi session.
 * Persisted machine-wide history is available only through the explicit `all`
 * scope. A session without a persisted file cannot own persisted run records.
 */
export function scopeFleetRuns(
  runs: RunArtifact[],
  scope: FleetScope,
  parentSession: string | undefined,
): RunArtifact[] {
  if (scope === 'all') return runs;
  if (!parentSession) return [];
  return runs.filter(
    (run) => (run.status === 'queued' || run.status === 'running') && run.ownerSession === parentSession,
  );
}
