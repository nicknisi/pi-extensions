/**
 * Workflow runs: ids, background execution, the per-session registry the
 * progress view reads, and the on-disk journal that makes a run relaunchable.
 *
 * Layout: <root>/<wf-id>/{run.json, journal.jsonl, journal.sha256}. The journal
 * holds one line per settled agent (start order, replay key, result); a
 * relaunch replays it through engine.createReplay.
 */

import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { HOST_EXIT, pidAlive } from '@nicknisi/pi-shared';
import {
  createReplay,
  createRunGate,
  runScript,
  type AgentState,
  type EngineAskFn,
  type EngineSpawnFn,
  type EngineSpawnUsage,
  type JournalEntry,
  type RunGate,
  type ScriptMeta,
} from './engine.js';

export type WorkflowStatus = 'running' | 'completed' | 'failed' | 'stopped';

export interface WorkflowRun {
  id: string;
  attemptId: string | null;
  /** The specific saved attempt left behind by a failed publication (null for legacy runs). */
  staleAttemptId?: string | null;
  label: string;
  status: WorkflowStatus;
  meta?: ScriptMeta | undefined;
  gate: RunGate;
  controller: AbortController;
  /** phase() titles in first-seen order. */
  phases: string[];
  currentPhase?: string;
  agents: AgentState[];
  logs: string[];
  startedAt: number;
  endedAt?: number;
  dir: string;
  /** Stopped because its pi session ended (HOST_EXIT); it relaunches when that session reopens. */
  interrupted?: boolean;
  /** Formatted result (completed) or error (failed/stopped). */
  summary?: string;
  /** Settles when the run ends; never rejects. */
  done: Promise<void>;
}

export type WorkflowRuns = Map<string, WorkflowRun>;

interface StoredRun {
  id: string;
  attemptId?: string;
  /** Stable while the input stays the same, including across script edits. */
  replayId?: string;
  script?: string;
  label: string;
  args?: unknown;
  /** Directory the run's agents work in; a relaunch runs there too. Absent in runs saved before 0.7.5. */
  cwd?: string;
  status: WorkflowStatus;
  meta?: ScriptMeta | undefined;
  startedAt: number;
  endedAt?: number | undefined;
  agents?: number;
  /** Owning pi session file and host pid: how a reopened session finds its interrupted runs. */
  ownerSession?: string | undefined;
  hostPid?: number;
  hostIdentity?: HostIdentity;
  interrupted?: boolean | undefined;
}

export interface RunUi {
  confirm: (title: string, message: string) => Promise<boolean>;
  select: (title: string, options: string[]) => Promise<string | undefined>;
}

export interface StartRunOptions {
  root: string;
  script: string;
  args: unknown;
  label: string;
  cwd: string;
  /** Builds the spawn fn bound to this run's abort signal. */
  spawn: (runSignal: AbortSignal) => EngineSpawnFn;
  /** Relaunch this run id: completed agents replay from its journal. */
  relaunch?: string | undefined;
  /** Compare under the writer lock, after resolving a relaunch in the UI. */
  expectedAttempt?: string | null | undefined;
  automatic?: boolean | undefined;
  /** Default stall window for agents. */
  stallMs?: number | undefined;
  /** Optional wall-clock cap. Default none. */
  timeoutMs?: number | undefined;
  /** Abort source besides stop (e.g. a foreground tool call's signal). */
  signal?: AbortSignal | undefined;
  /** Owning pi session file; recorded so the session can relaunch the run if pi exits mid-run. */
  ownerSession?: string | undefined;
  ui?: RunUi | undefined;
  /** Called on every state change (agent start/settle, phase, end). */
  onChange?: () => void;
}

const MAX_RESULT_CHARS = 16 * 1024;
const MAX_LOG_LINES = 200;
const MAX_LOG_CHARS = 2000;

export function newRunId(): string {
  return `wf-${randomUUID().slice(0, 8)}`;
}

export function isWorkflowRunId(id: string): boolean {
  return /^wf-[0-9a-f]{8}$/.test(id);
}

function replaceFile(file: string, content: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, file);
}

export function readStoredRun(
  root: string,
  id: string,
  attemptId?: string | null,
): (StoredRun & { script: string }) | undefined {
  if (!isWorkflowRunId(id)) return undefined;
  try {
    const dir = path.join(root, id);
    const stored = JSON.parse(fs.readFileSync(path.join(dir, 'run.json'), 'utf8')) as StoredRun;
    if (attemptId !== undefined && (stored.attemptId ?? null) !== attemptId) return undefined;
    if (stored.attemptId && typeof stored.script !== 'string') return undefined;
    return { ...stored, script: stored.script ?? fs.readFileSync(path.join(dir, 'script.js'), 'utf8') };
  } catch {
    return undefined;
  }
}

/** Journal lines in file order; a later line for the same seq wins. */
export function readJournal(dir: string): JournalEntry[] {
  return parseJournal(journalText(path.join(dir, 'journal.jsonl')));
}

function journalText(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw new Error(`Could not read workflow journal ${file}`, { cause: error });
  }
}

function parseJournal(raw: string): JournalEntry[] {
  const bySeq = new Map<number, JournalEntry>();
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line) as JournalEntry;
      if (typeof entry.seq === 'number' && typeof entry.key === 'string' && entry.result) bySeq.set(entry.seq, entry);
    } catch {
      // a torn last line from a crash — ignore it
    }
  }
  return [...bySeq.values()];
}

function readHashes(file: string): Map<number, string> {
  const hashes = new Map<number, string>();
  for (const line of journalText(file).split('\n')) {
    const [seq, hash] = line.split(' ');
    if (hash) hashes.set(Number(seq), hash);
  }
  return hashes;
}

interface HostIdentity {
  origin: number;
  start?: string | undefined;
}

// Use the kernel's start stamp across processes. Never infer death from a
// failed lookup. The Node time origin also distinguishes rapid self-PID reuse
// and is shared by worker threads and extension reloads.
function processStart(pid: number): string | undefined {
  try {
    if (process.platform === 'linux') {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const ticks = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]; // field 22
      const boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      if (boot && ticks && /^\d+$/.test(ticks)) return `${boot}:${ticks}`;
    } else if (process.platform === 'darwin') {
      const start = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], {
        encoding: 'utf8',
        env: { LC_ALL: 'C', TZ: 'UTC' },
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (start) return start;
    }
  } catch {
    // Fall back to PID liveness on unsupported or restricted hosts.
  }
  return undefined;
}

let cachedIdentity: HostIdentity | undefined;
function hostIdentity(): HostIdentity {
  return (cachedIdentity ??= { origin: performance.timeOrigin, start: processStart(process.pid) });
}

function ownerAlive(pid: number, identity?: HostIdentity): boolean {
  if (!pidAlive(pid)) return false;
  if (pid === process.pid && Number.isFinite(identity?.origin)) return identity?.origin === performance.timeOrigin;
  if (!identity?.start || typeof identity.start !== 'string') return true;
  const start = processStart(pid);
  return !start || start === identity.start;
}

function liveLegacyWriter(stored: StoredRun): boolean {
  return (
    !stored.attemptId && stored.status === 'running' && typeof stored.hostPid === 'number' && pidAlive(stored.hostPid)
  );
}

/** A populated directory cannot be replaced by rename. A late reaper can
 * unlink only the dead owner's unique marker, never a successor's. */
function claimWriter(dir: string): () => void {
  const lock = `${dir}.lock`;
  const owner = `${process.pid}-${randomUUID()}`;
  const temp = `${lock}.${owner}`;
  fs.mkdirSync(temp, { mode: 0o700 });
  try {
    fs.writeFileSync(path.join(temp, owner), JSON.stringify(hostIdentity()), { flag: 'wx' });
    try {
      fs.renameSync(temp, lock);
    } catch (error) {
      if (!fs.lstatSync(lock).isDirectory()) throw error;
      const markers = fs.readdirSync(lock);
      const marker = markers[0];
      const pid = marker?.match(/^(\d+)-[\da-f-]{36}$/)?.[1];
      if (marker) {
        const content = pid && fs.readFileSync(path.join(lock, marker), 'utf8');
        const identity = content ? (JSON.parse(content) as HostIdentity) : undefined;
        if (markers.length !== 1 || !pid || ownerAlive(Number(pid), identity)) {
          throw new Error(`Workflow ${path.basename(dir)} is already running.`);
        }
        fs.unlinkSync(path.join(lock, marker));
      }
      // Windows cannot rename over an empty directory. Never remove recursively:
      // a competing claimant publishes its marker and directory together.
      fs.rmdirSync(lock);
      fs.renameSync(temp, lock);
    }
  } catch (error) {
    fs.rmSync(temp, { recursive: true, force: true });
    throw error;
  }
  return () => {
    try {
      fs.unlinkSync(path.join(lock, owner));
      fs.rmdirSync(lock);
    } catch {
      // The empty directory can already belong to another writer.
    }
  };
}

function interrupted(dir: string, stored: StoredRun, ownerSession: string): boolean {
  if (stored.ownerSession !== ownerSession) return false;
  if (stored.attemptId) {
    if (fs.existsSync(path.join(dir, `settled-${stored.attemptId}`))) return false;
    if (fs.existsSync(path.join(dir, `interrupted-${stored.attemptId}`))) return true;
  }
  return (
    stored.interrupted === true ||
    (stored.status === 'running' &&
      typeof stored.hostPid === 'number' &&
      !ownerAlive(stored.hostPid, stored.hostIdentity))
  );
}

/**
 * Ids of runs `ownerSession` owns that pi cut off: stopped with HOST_EXIT, or
 * still `running` under a host pid that is gone (a crash). Relaunching them
 * replays their finished agents from the journal.
 */
export function findInterruptedRuns(root: string, ownerSession: string): string[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(root);
  } catch {
    return [];
  }
  const ids: string[] = [];
  for (const name of names) {
    if (!isWorkflowRunId(name)) continue;
    let stored: StoredRun;
    try {
      stored = JSON.parse(fs.readFileSync(path.join(root, name, 'run.json'), 'utf8')) as StoredRun;
    } catch {
      continue;
    }
    if (interrupted(path.join(root, name), stored, ownerSession)) ids.push(name);
  }
  return ids;
}

/** Delete run dirs older than maxAgeMs. Best-effort. */
export function sweepWorkflowRuns(root: string, maxAgeMs: number, now = Date.now()): void {
  let names: string[] = [];
  try {
    names = fs.readdirSync(root);
  } catch {
    return;
  }
  for (const name of names) {
    if (!isWorkflowRunId(name)) continue;
    const dir = path.join(root, name);
    try {
      if (now - fs.statSync(dir).mtimeMs <= maxAgeMs) continue;
      const release = claimWriter(dir);
      try {
        if (now - fs.statSync(dir).mtimeMs <= maxAgeMs) continue;
        const metadata = path.join(dir, 'run.json');
        if (fs.existsSync(metadata)) {
          const json = fs.readFileSync(metadata, 'utf8');
          try {
            const stored = JSON.parse(json);
            if (stored && liveLegacyWriter(stored)) continue;
          } catch (error) {
            if (!(error instanceof SyntaxError)) throw error;
            // An expired corrupt record must not pin its drafts indefinitely.
          }
        }
        fs.rmSync(dir, { recursive: true, force: true });
      } finally {
        release();
      }
    } catch {
      // best-effort
    }
  }
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n…[truncated at ${max} chars]`;
}

function formatValue(value: unknown): string {
  if (typeof value === 'string') return truncate(value, MAX_RESULT_CHARS);
  if (value === undefined) return '(undefined — did the script forget to return a value?)';
  try {
    return truncate(JSON.stringify(value, null, 2) ?? String(value), MAX_RESULT_CHARS);
  } catch {
    return truncate(String(value), MAX_RESULT_CHARS);
  }
}

/** Tokens spent by this run's agents so far (replayed agents cost nothing). */
export function runUsage(run: WorkflowRun): EngineSpawnUsage {
  const usage: EngineSpawnUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  for (const a of run.agents) {
    usage.inputTokens += a.usage.inputTokens;
    usage.outputTokens += a.usage.outputTokens;
    usage.totalTokens += a.usage.totalTokens;
  }
  return usage;
}

export function agentCounts(run: WorkflowRun): { total: number; running: number; done: number; failed: number } {
  let running = 0;
  let done = 0;
  let failed = 0;
  for (const a of run.agents) {
    if (a.status === 'running' || a.status === 'waiting') running++;
    else if (a.status === 'failed') failed++;
    else done++;
  }
  return { total: run.agents.length, running, done, failed };
}

/** One-line run summary: id, label, status, agent counts, tokens, duration. */
export function formatRunLine(run: WorkflowRun): string {
  const c = agentCounts(run);
  const state = run.status === 'running' && run.gate.paused ? 'paused' : run.status;
  const secs = Math.round(((run.endedAt ?? Date.now()) - run.startedAt) / 1000);
  const name = run.meta?.name && run.meta.name !== run.label ? ` (${run.meta.name})` : '';
  const failed = c.failed > 0 ? `, ${c.failed} failed` : '';
  return `${run.id} ${run.label}${name} — ${state} · ${c.done}/${c.total} agents done${failed} · ${runUsage(run).totalTokens} tok · ${secs}s`;
}

/** Multi-line status: summary line plus per-phase agent counts. */
export function formatRunStatus(run: WorkflowRun): string {
  const lines = [formatRunLine(run)];
  const byPhase = new Map<string, AgentState[]>();
  for (const a of run.agents) {
    const key = a.phase ?? '(no phase)';
    byPhase.set(key, [...(byPhase.get(key) ?? []), a]);
  }
  for (const [phase, agents] of byPhase) {
    const done = agents.filter((a) => a.status === 'done' || a.status === 'cached').length;
    const failed = agents.filter((a) => a.status === 'failed').length;
    lines.push(`  ${phase}: ${done}/${agents.length} done${failed ? `, ${failed} failed` : ''}`);
  }
  return lines.join('\n');
}

/**
 * Start a workflow run in the background and register it. The returned run's
 * `done` settles when it ends (never rejects); await it for a foreground run.
 */
export function startRun(runs: WorkflowRuns, opts: StartRunOptions): WorkflowRun {
  const id = opts.relaunch ?? newRunId();
  if (!isWorkflowRunId(id)) throw new Error('Invalid workflow id');
  fs.mkdirSync(opts.root, { recursive: true });
  const dir = path.join(opts.root, id);
  const release = claimWriter(dir);
  try {
    const run = startClaimedRun(runs, opts, id, dir);
    if (run.status === 'failed') release();
    else run.done = run.done.finally(release);
    return run;
  } catch (error) {
    release();
    throw error;
  }
}

/** Only the verified successful prefix can survive into a new attempt. The
 * journal itself is append-only; the checksum file selects its live rows. */
function openJournal(run: WorkflowRun, previous: StoredRun | undefined, opts: StartRunOptions, changed: () => void) {
  const { dir, attemptId, controller } = run;
  if (!attemptId) throw new Error('Missing workflow attempt');
  const journalFile = path.join(dir, 'journal.jsonl');
  const checksumFile = path.join(dir, 'journal.sha256');
  const sameDirectory = previous && (!previous.cwd || previous.cwd === opts.cwd);
  const sameInput = sameDirectory && JSON.stringify(previous.args) === JSON.stringify(opts.args);
  // Keep matching calls in an unchanged ordinary script, but never treat
  // evidence from different arguments as a verified review of these inputs.
  const rebind =
    sameDirectory && !sameInput && previous.script === opts.script && previous.meta?.requiresJournal !== true;
  const priorId = previous?.replayId ?? previous?.attemptId ?? attemptId;
  const replayId = sameInput ? priorId : attemptId;
  const digestFor = (id: string, args: unknown) => {
    const inputs = createHash('sha256')
      .update(JSON.stringify({ args, cwd: opts.cwd }))
      .digest('hex');
    return (row: string) => createHash('sha256').update(id).update(inputs).update(row).digest('hex');
  };
  const hashRow = digestFor(replayId, opts.args);
  const priorHash = rebind ? digestFor(priorId, previous.args) : hashRow;
  const hashes = readHashes(checksumFile);
  const prior: JournalEntry[] = [];
  const raw = journalText(journalFile);
  let separator = raw && !raw.endsWith('\n') ? '\n' : '';
  if (sameInput || rebind) {
    const rows = parseJournal(raw).sort((a, b) => a.seq - b.seq);
    const allowLegacy =
      (!previous.attemptId && previous.meta?.requiresJournal !== true) || hashes.get(0)?.startsWith('legacy:');
    for (const row of rows) {
      if (row.seq !== prior.length || row.result.ok !== true) break;
      const hash = priorHash(JSON.stringify(row));
      if (!previous.attemptId && allowLegacy) hashes.set(row.seq, `legacy:${hash}`);
      const saved = hashes.get(row.seq);
      if (saved !== hash && !(allowLegacy && saved === `legacy:${hash}`)) break;
      prior.push(row);
    }
  }
  const savePrefix = (length: number) =>
    replaceFile(
      checksumFile,
      prior
        .slice(0, length)
        .map(({ seq }) => `${seq} ${hashes.get(seq)}\n`)
        .join(''),
    );
  // Legacy metadata doesn't consult checksums, so migration is safe before
  // publication. Never turn unchecked legacy responses into required evidence.
  if (!previous) fs.writeFileSync(journalFile, '');
  if (!previous?.attemptId) savePrefix(prior.length);
  const journalHashes = new Map<number, string>();
  let journalFailed = false;
  let replayLength = prior.length;

  function record(entry: JournalEntry): void {
    if (controller.signal.aborted) return;
    try {
      const row = JSON.stringify(entry);
      const hash = hashRow(row);
      if (entry.seq >= replayLength) {
        fs.appendFileSync(journalFile, separator + row + '\n');
        separator = '';
        fs.appendFileSync(checksumFile, `${entry.seq} ${hash}\n`);
      } else if (rebind) {
        // Bind only rows actually replayed, never an unvisited suffix.
        const inherited = 'legacy:' + hash;
        fs.appendFileSync(checksumFile, `${entry.seq} ${inherited}\n`);
        hashes.set(entry.seq, inherited);
      }
      journalHashes.set(entry.seq, hash);
    } catch {
      // Static metadata can disagree with the runtime declaration after an await.
      journalFailed = true;
    }
    changed();
  }

  function invalidate(seq: number): void {
    if (controller.signal.aborted) throw new Error('Stopped');
    replayLength = seq;
    if (!previous) return;
    // Drop the full suffix atomically before any replacement agent starts.
    // Do not silently repair evidence altered during this attempt.
    try {
      const current = readHashes(checksumFile);
      for (let i = 0; i < seq; i++) {
        if (current.get(i) !== hashes.get(i)) throw new Error('Workflow journal checksum changed');
      }
      savePrefix(seq);
    } catch (error) {
      journalFailed = true;
      throw error;
    }
  }

  function evidence(): JournalEntry[] {
    // An append can recreate a missing journal. Verify all started calls,
    // including replays, but not rows this attempt never reached.
    const saved = readHashes(checksumFile);
    const journal = readJournal(dir)
      .filter((row) => journalHashes.has(row.seq))
      .sort((a, b) => a.seq - b.seq);
    if (
      journalFailed ||
      journalHashes.size !== run.agents.length ||
      journal.length !== journalHashes.size ||
      journal.some(
        (row) =>
          journalHashes.get(row.seq) !== saved.get(row.seq) || saved.get(row.seq) !== hashRow(JSON.stringify(row)),
      )
    ) {
      throw new Error('Missing required workflow journal evidence.');
    }
    return journal;
  }
  const legacy = rebind || hashes.get(0)?.startsWith('legacy:');
  return { replayId, replay: createReplay(prior, record, invalidate, legacy), evidence };
}

function startClaimedRun(runs: WorkflowRuns, opts: StartRunOptions, id: string, dir: string): WorkflowRun {
  // Script globals are mutable. Persist the input, not the script's working copy.
  const inputArgs = structuredClone(opts.args);
  const previous = opts.relaunch ? readStoredRun(opts.root, id) : undefined;
  if (!opts.relaunch) fs.mkdirSync(dir);
  else if (
    !previous ||
    (opts.expectedAttempt !== undefined && opts.expectedAttempt !== (previous.attemptId ?? null)) ||
    (opts.automatic && (!opts.ownerSession || !interrupted(dir, previous, opts.ownerSession)))
  ) {
    throw new Error(`Workflow ${id} changed before it could be relaunched.`);
  }
  if (previous && liveLegacyWriter(previous)) throw new Error(`Workflow ${id} is already running.`);
  const attemptId = randomUUID();
  const controller = new AbortController();
  const gate = createRunGate();
  controller.signal.addEventListener('abort', () => gate.abort(), { once: true });
  const run: WorkflowRun = {
    id,
    attemptId,
    label: opts.label,
    status: 'running',
    gate,
    controller,
    phases: [],
    agents: [],
    logs: [],
    startedAt: Date.now(),
    dir,
    done: Promise.resolve(),
  };
  const changed = () => {
    try {
      opts.onChange?.();
    } catch {
      // UI refresh must never break a run
    }
  };
  function failedLaunch(summary: string) {
    if (previous) {
      if (previous.script !== opts.script || JSON.stringify(previous.args) !== JSON.stringify(inputArgs))
        run.staleAttemptId = previous.attemptId ?? null;
      else run.attemptId = previous.attemptId ?? null;
    }
    run.status = 'failed';
    run.summary = summary;
    run.endedAt = Date.now();
    runs.set(id, run);
    changed();
    return run;
  }
  let journalState: ReturnType<typeof openJournal>;
  try {
    journalState = openJournal(run, previous, opts, changed);
  } catch (error) {
    return failedLaunch(error instanceof Error ? error.message : 'Could not open workflow journal.');
  }
  const { replayId, replay, evidence } = journalState;
  const persist = () => {
    const stored: StoredRun = {
      id,
      attemptId,
      replayId,
      script: opts.script,
      label: run.label,
      args: inputArgs,
      cwd: opts.cwd,
      status: run.status,
      meta: run.meta,
      startedAt: run.startedAt,
      endedAt: run.endedAt,
      agents: run.agents.length,
      ownerSession: opts.ownerSession,
      hostPid: process.pid,
      hostIdentity: hostIdentity(),
      interrupted: run.interrupted,
    };
    try {
      replaceFile(path.join(dir, 'run.json'), JSON.stringify(stored, null, 2));
    } catch {
      return false;
    }
    return true;
  };
  const spawn = opts.spawn(controller.signal);
  if (!persist()) return failedLaunch('Could not save workflow metadata (run.json).');
  runs.set(id, run);
  const onExternalAbort = () => controller.abort();
  if (opts.signal) {
    if (opts.signal.aborted) controller.abort();
    else opts.signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  let timedOut = false;
  const timer =
    opts.timeoutMs !== undefined && opts.timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, opts.timeoutMs)
      : undefined;

  // Once the run has settled (stopped, failed, finished), a script still
  // unwinding in the background must not open dialogs or touch the journal.
  let closed = false;
  const checkpoint = opts.ui
    ? async (label?: string): Promise<void> => {
        if (closed || controller.signal.aborted) throw new Error('Stopped');
        const ok = await opts.ui!.confirm('Workflow checkpoint', label ? `${label} — continue?` : 'Continue?');
        if (!ok) throw new Error(`checkpoint${label ? ` '${label}'` : ''} rejected`);
      }
    : undefined;
  const ask: EngineAskFn | undefined = opts.ui
    ? async (question, options) => {
        if (closed || controller.signal.aborted) throw new Error('Stopped');
        return options && options.length > 0
          ? opts.ui!.select(question, options)
          : opts.ui!.confirm('Workflow', question);
      }
    : undefined;

  // Stopping the run must also unblock the script promise: in-flight agents
  // settle as aborted, but a script parked in checkpoint/ask would not.
  const stopped = new Promise<never>((_, reject) =>
    controller.signal.addEventListener(
      'abort',
      () => reject(new Error(timedOut ? `Timed out after ${opts.timeoutMs}ms` : 'Stopped')),
      { once: true },
    ),
  );
  stopped.catch(() => {});

  run.done = Promise.race([
    controller.signal.aborted
      ? Promise.reject(new Error('Stopped'))
      : runScript({
          script: opts.script,
          args: opts.args,
          spawn,
          cwd: opts.cwd,
          ...(opts.stallMs !== undefined ? { stallMs: opts.stallMs } : {}),
          gate,
          ...(checkpoint ? { checkpoint } : {}),
          ...(ask ? { ask } : {}),
          replay,
          onMeta: (meta) => {
            run.meta = meta;
            persist();
            changed();
          },
          onAgent: (state) => {
            run.agents.push(state);
            changed();
          },
          onLog: (line) => {
            if (line.startsWith('── ')) {
              const title = line.slice(3);
              run.currentPhase = title;
              if (!run.phases.includes(title)) run.phases.push(title);
            }
            if (run.logs.length < MAX_LOG_LINES) run.logs.push(truncate(line, MAX_LOG_CHARS));
            changed();
          },
        }),
    stopped,
  ])
    .then((result) => {
      run.meta = result.meta;
      let value = result.value;
      if (run.meta?.requiresJournal === true) {
        const journal = evidence();
        // Compact results get a snapshot independent of later relaunches.
        if (value && typeof value === 'object' && 'evidenceFile' in value && value.evidenceFile === null) {
          const evidenceFile = `evidence-${randomUUID()}.json`;
          fs.writeFileSync(path.join(dir, evidenceFile), JSON.stringify({ args: inputArgs, journal }), {
            flag: 'wx',
            mode: 0o600,
          });
          value = { ...value, evidenceFile };
        }
      }
      run.status = 'completed';
      run.summary = formatValue(value);
    })
    .catch((err: unknown) => {
      run.status = controller.signal.aborted ? 'stopped' : 'failed';
      run.summary = err instanceof Error ? err.message : String(err);
      if (controller.signal.reason === HOST_EXIT) {
        run.interrupted = true;
        run.summary = 'Interrupted when the pi session ended; it relaunches when the session reopens.';
      }
    })
    .finally(() => {
      closed = true;
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onExternalAbort);
      // Stop whatever is still in flight (a script that threw mid-fan-out).
      if (!controller.signal.aborted) controller.abort();
      for (const a of run.agents) {
        if (a.status === 'running' || a.status === 'waiting') a.stop();
      }
      run.endedAt = Date.now();
      if (!persist()) {
        // A session reload can leave the host pid alive after HOST_EXIT.
        const marker = run.interrupted ? 'interrupted' : 'settled';
        try {
          fs.writeFileSync(path.join(dir, `${marker}-${attemptId}`), '');
        } catch {
          // Best effort if the entire directory is unwritable.
        }
        if (run.meta?.requiresJournal === true && run.status === 'completed') {
          run.status = 'failed';
          run.summary = 'Could not save required workflow metadata (run.json).';
        }
      }
      changed();
    });
  return run;
}

/** Final message for a settled run: status line, result or error, and logs. */
export function formatRunResult(run: WorkflowRun): string {
  const desc = run.meta?.description ? `\n${run.meta.description}` : '';
  const body = run.summary ? `\n${run.summary}` : '';
  const logs = run.logs.filter((l) => !l.startsWith('── '));
  const logsBlock = logs.length > 0 ? `\n\nlogs (${logs.length}):\n${logs.map((l) => `  ${l}`).join('\n')}` : '';
  const relaunch =
    run.status === 'completed' || !readStoredRun(path.dirname(run.dir), run.id, run.attemptId)
      ? ''
      : `\n\nRelaunch with workflow run relaunch=${run.id} to replay completed agents.`;
  return `${formatRunLine(run)}${desc}${body}${logsBlock}${relaunch}`;
}
