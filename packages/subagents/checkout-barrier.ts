import * as fs from 'node:fs';
import * as path from 'node:path';

// A linked worktree has its own .git file. Collapse subdirectories and symlink
// aliases, but never key on the common repo shared by multiple checkouts.
export function checkout(cwd: string): string {
  let root = path.resolve(cwd);
  try {
    root = fs.realpathSync(root);
  } catch {
    // A missing cwd will fail at spawn/resume; still release its reservation.
  }
  for (let dir = root; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    if (path.dirname(dir) === dir) return root;
  }
}

type Lane = { writers: Set<Promise<void>>; verifiers: Set<Promise<void>> };
const lanes = new Map<string, Lane>();

function reserve(key: string, kind: keyof Lane) {
  const lane = lanes.get(key) ?? { writers: new Set<Promise<void>>(), verifiers: new Set<Promise<void>>() };
  lanes.set(key, lane);
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  lane[kind].add(promise);
  return () => {
    if (!lane[kind].delete(promise)) return;
    resolve();
    if (!lane.writers.size && !lane.verifiers.size) lanes.delete(key);
  };
}

async function waitFor(blockers: Promise<void>[], signal: AbortSignal) {
  signal.throwIfAborted();
  let cancel!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    cancel = () => reject(signal.reason);
  });
  signal.addEventListener('abort', cancel, { once: true });
  try {
    await Promise.race([Promise.all(blockers), aborted]);
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

/** Reserve synchronously, even while this dispatch is still running its parallel batch. */
export async function withWriters<T>(
  cwd: string,
  signal: AbortSignal,
  before: () => Promise<void>,
  write: () => Promise<T>,
): Promise<T> {
  const release = await acquireWriter(cwd, signal, before);
  try {
    signal.throwIfAborted();
    return await write();
  } finally {
    release();
  }
}

export async function acquireWriter(cwd: string, signal: AbortSignal, before?: () => Promise<void>) {
  const key = checkout(cwd);
  const lane = lanes.get(key);
  // Snapshot *all* predecessors: cancellation of a queued writer must not let
  // its successors skip a still-live run. Later writers queue behind us.
  const blockers = lane ? [...lane.writers, ...lane.verifiers] : [];
  const release = reserve(key, 'writers');
  try {
    signal.throwIfAborted();
    signal.addEventListener('abort', release, { once: true });
    try {
      if (before) await before();
      await waitFor(blockers, signal);
    } finally {
      signal.removeEventListener('abort', release);
    }
    signal.throwIfAborted();
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

/** Readers can verify together. Recheck after waking so a newly admitted
 * writer cannot slip into the gap between checking and reserving. */
export async function acquireVerifier(cwd: string, signal: AbortSignal): Promise<() => void> {
  const key = checkout(cwd);
  for (;;) {
    signal.throwIfAborted();
    const lane = lanes.get(key);
    if (!lane?.writers.size) return reserve(key, 'verifiers');
    await waitFor([...lane.writers], signal);
  }
}
