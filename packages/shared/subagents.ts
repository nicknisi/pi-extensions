/**
 * In-process subagent runtime for pi extensions.
 *
 * Spawns focused child agent sessions through pi's SDK (`createAgentSession`)
 * — no subprocesses, no dependency on pi-subagents. Because pi's extension
 * loader aliases `@earendil-works/*` imports to the running host, children are
 * always version-matched to the pi that loaded the extension.
 *
 * Design rules baked in:
 * - Hermetic by default: no user extensions, skills, prompt templates, themes,
 *   or context files load into a child unless explicitly requested via
 *   `extensionPaths` / `skillPaths` / `includeContextFiles`.
 * - Tool scoping is by construction: a child gets exactly the allowlisted
 *   built-in tools plus the closure supervisor tool (when requested). A child
 *   cannot spawn children of its own — no spawn capability exists as a tool.
 * - `spawn()` never rejects. Failures are typed:
 *   'crashed' | 'empty' | 'schema_invalid' | 'aborted'.
 * - The ecosystem recursion guard is honored, not namespaced: when
 *   PI_SUBAGENT_DEPTH / PI_SUBAGENT_CHILD are present (we are inside a
 *   pi-subagents child), spawning is refused.
 *
 * Proven by spike before implementation: hermetic loader, tool allowlists,
 * closure supervisor round-trip, streaming, ~2ms abort, and model/auth
 * inheritance all verified against pi 0.84.1.
 */

import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { subagentsDir } from './subagents-dir.js';
import { childContract, claimRun, stageTranscript, transcriptCheckpoint, type ChildContract } from './child-resume.js';
import {
  addWorktree,
  captureHandoff,
  captureVerifiedHandoff,
  findRepoRoot,
  verifyWorktree,
  removeCleanWorktree,
  matchesFileDigest,
  type Worktree,
  type Verification,
} from './worktree.js';
import type * as PiSdkModule from '@earendil-works/pi-coding-agent';
import type {
  AgentSession,
  AgentSessionEvent,
  ExtensionContext,
  ExtensionFactory,
  ModelRegistry,
  ModelRuntime,
  SessionEntry,
  SessionManager,
  UsageRecord,
} from '@earendil-works/pi-coding-agent';
import { Type, type TSchema } from 'typebox';
import { Value } from 'typebox/value';

// ── Public types ───────────────────────────────────────────────────────────

/** The parts of pi's SDK the subagent runtime calls. */
export type PiSdk = Pick<
  typeof PiSdkModule,
  | 'createAgentSession'
  | 'DefaultResourceLoader'
  | 'defineTool'
  | 'getAgentDir'
  | 'ModelRuntime'
  | 'resolveCliModel'
  | 'SessionManager'
  | 'SettingsManager'
> &
  Partial<Pick<typeof PiSdkModule, 'DefaultPackageManager'>>;

let boundSdk: PiSdk | undefined;

/**
 * Hand the subagent runtime the running pi's SDK. pi loads this package with a
 * native import, which bypasses its module aliases, so importing pi here would
 * load a second copy of pi from disk (about 0.4s at startup, and its globals,
 * like keybindings, are not the running pi's). Extensions pass their own
 * import, which is the running pi. Unbound callers import pi on first use.
 */
export function bindPiSdk(sdk: PiSdk): void {
  boundSdk = sdk;
}

async function piSdk(): Promise<PiSdk> {
  if (boundSdk) return boundSdk;
  const imported = await import('@earendil-works/pi-coding-agent');
  // A bindPiSdk() that landed during the import wins.
  boundSdk ??= imported;
  return boundSdk;
}

export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export interface SupervisorRequest {
  message: string;
  reason?: string | undefined;
}

export type SupervisorHandler = (request: SupervisorRequest) => string | Promise<string>;

/**
 * Parse the editor `&` dispatch prefix: `&<agent> <prompt>`. The first token is
 * the agent type only when a prompt follows it (`&scout` alone is the prompt
 * 'scout', not an agent). Returns null when there is no dispatchable prompt.
 */
export function parseAmpDispatch(text: string): { agentType?: string; prompt: string } | null {
  if (!text.startsWith('&')) return null;
  const rest = text.slice(1);
  const sp = rest.search(/\s/);
  let agentType: string | undefined;
  let prompt: string;
  if (sp === -1) {
    prompt = rest.trim();
  } else {
    agentType = rest.slice(0, sp) || undefined; // `& foo` — no agent token
    prompt = rest.slice(sp + 1).trim();
  }
  if (!prompt && agentType) {
    prompt = agentType;
    agentType = undefined;
  }
  if (!prompt) return null;
  return agentType ? { agentType, prompt } : { prompt };
}

export interface SpawnOptions {
  /** The task prompt sent to the child. */
  prompt: string;
  /** Registry label (e.g. 'reviewer', 'member-A'). Purely informational. */
  agent?: string;
  /**
   * Model spec ('provider/id', optionally with a ':thinking' suffix) resolved
   * against the parent's model registry when the runtime has a `parent`, else
   * the user's configured models/auth. Omit to use the parent session's
   * current model (with a `parent`), else pi's default resolution (session
   * settings, else first available).
   */
  model?: string;
  /** Appended to pi's default system prompt (like --append-system-prompt). */
  systemPrompt?: string;
  /** Replace pi's default system prompt entirely instead of appending. */
  replaceSystemPrompt?: boolean;
  /**
   * Built-in tool allowlist. undefined = pi defaults (read, bash, edit,
   * write); [] = no tools; [...] = exactly those. The supervisor tool (when
   * `onSupervisorRequest` is set) is always added automatically.
   */
  tools?: string[];
  /** Thinking level: off | minimal | low | medium | high | xhigh | max. */
  thinkingLevel?: string;
  /** Explicit extension file paths to load into the child (hermetic otherwise). */
  extensionPaths?: string[];
  /** Explicit SKILL.md paths to load into the child (hermetic otherwise). */
  skillPaths?: string[];
  /** Load AGENTS.md / project context files. Default false. */
  includeContextFiles?: boolean;
  /**
   * TypeBox schema for the child's final message. The final text is parsed
   * as JSON (fences stripped) and validated; failures produce
   * kind: 'schema_invalid' — distinct from a schema-valid answer that
   * merely reports failure inside its fields.
   */
  outputSchema?: TSchema;
  /**
   * Parent-side supervisor channel. When set, the child gets a
   * `<namespace>_contact_supervisor` tool whose calls invoke this handler
   * and return its string as the tool result. In-process closure — no
   * filesystem, no polling.
   */
  onSupervisorRequest?: SupervisorHandler;
  /** Working directory for the child's tools. Default: process.cwd(). */
  cwd?: string;
  /** Wall-clock limit. Default 15 minutes; pass 0 to disable. */
  timeoutMs?: number;
  /**
   * Abort with kind 'stalled' after this many ms without any child output.
   * Time spent inside the child's own tool calls doesn't count. Default: off.
   */
  stallMs?: number;
  /** Aborts the child session (session.abort()) when fired. */
  signal?: AbortSignal;
  /** Receives cumulative usage after each completed assistant response. */
  onUsage?: (usage: SpawnUsage) => void;
  /** Called once, when the child's first model response starts arriving. */
  onResponseStart?: () => void;
  /** Abort after this many agent turns (budget exceeded → kind 'aborted'). */
  maxTurns?: number;
  /** Abort after this many tool executions (budget exceeded → kind 'aborted'). */
  maxToolCalls?: number;
  /**
   * Run the child in an isolated git worktree (~/.pi/agent/subagent-worktrees/<runId>,
   * or $PI_SUBAGENTS_DIR/worktrees/<runId>,
   * detached from HEAD at spawn time). The child's writes never touch the caller's
   * working tree; on settle, the full change set (INCLUDING untracked files, via
   * `git add -A` + `git diff --cached`) is captured to `<runId>.patch` next to the
   * run artifact and recorded on RunRecord.worktree. Merge-back is the caller's
   * decision — central integration, not auto-merge. Fails fast (kind 'crashed')
   * when cwd is not inside a git repository.
   */
  worktree?: boolean;
  /** A host-configured verification name, never a shell command. */
  verification?: string;
  /** Dispatch guards against extensions replacing a supposedly read-only builtin. */
  builtinReadersOnly?: boolean;
  /** Owning pi session file used to group the run in operational fleet views. */
  ownerSession?: string;
  /**
   * Owning pi session file path. When set, the run is ALSO persisted as a
   * standard pi session JSONL via the real `SessionManager` into the default
   * sessions dir (~/.pi/agent/sessions/<encoded-cwd>/, or $PI_SUBAGENTS_DIR/sessions/), with `parentSession`
   * set to this path — so the run is inspectable with pi's native /resume,
   * /tree, and --fork machinery. The bespoke run store (fleet/registry)
   * keeps working unchanged; this is an additive dual-write. Omit to disable
   * the mirror entirely (other shared-runtime consumers that don't pass an
   * owning session are unaffected).
   */
  parentSession?: string;
  /**
   * Start the child from a fork of the parent session's active conversation
   * branch instead of a fresh transcript. Uses `SessionManager.forkFrom` (at
   * the parent's current `/tree` leaf) when `parentSession` is persisted on
   * disk, or `SessionManager.inMemory` with the parent's branch entries in
   * memory-only sessions. Fails closed (`kind: 'crashed'`) if no parent
   * session is available.
   */
  fork?: boolean;
}

/**
 * The serializable spawn options a durable run persists (RunRecord.resume) so
 * resumeDetached() can rebuild the child after its host exits.
 */
export type ResumeSpec = Omit<
  SpawnOptions,
  'outputSchema' | 'onSupervisorRequest' | 'signal' | 'onUsage' | 'onResponseStart'
>;

/**
 * Abort reason meaning "the host pi session is ending", not "cancel": a durable
 * run aborted with it is marked interrupted and keeps its worktree, so it can
 * be resumed when the session reopens. Pass it to `AbortController.abort()`.
 */
export const HOST_EXIT = 'pi-host-exit';

const INTERRUPTED_ERROR = 'Interrupted when the pi session ended; it resumes when the session reopens.';
const RESUME_PROMPT =
  'You were interrupted before finishing (the pi session running you ended). Your earlier work is above. Continue the task from where you left off, then give your final answer.';

export interface SpawnUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cost?: number | undefined;
}

export type SpawnFailureKind = 'crashed' | 'empty' | 'schema_invalid' | 'aborted' | 'stalled' | 'verification_failed';

export type SpawnFailure = {
  ok: false;
  runId: string;
  kind: SpawnFailureKind;
  error: string;
  text: string;
  usage: SpawnUsage;
  durationMs: number;
  /** Distinct tool names that started executing before this failure, if any. */
  executedTools?: string[] | undefined;
};

export interface RunStorage {
  report: 'saved' | 'partial' | 'unavailable' | 'disabled';
  transcript: 'saved' | 'unavailable' | 'disabled';
  patch?: 'saved' | 'empty' | 'unavailable';
}

export type SpawnResult = (
  | { ok: true; runId: string; text: string; data?: unknown; usage: SpawnUsage; durationMs: number }
  | SpawnFailure
) & { storage?: RunStorage; verification?: Verification };

/** One line of a bounded child transcript, for post-hoc debugging. */
export interface TranscriptEntry {
  kind: 'turn' | 'tool';
  label: string;
}

/** Where a worktree-isolated run lived and what it changed. */
export interface WorktreeInfo extends Partial<Worktree> {
  /** Old records have a path but no trustworthy starting commit or checkout identity. */
  path: string;
  /** Main repo root the worktree belongs to, when known. */
  repoRoot?: string | undefined;
  /** Full delta from the initial commit, including any commits made by the child. */
  patchPath?: string | undefined;
  changedFiles?: number | undefined;
}

export interface RunRecord {
  runId: string;
  namespace: string;
  agent?: string | undefined;
  model?: string | undefined;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'aborted';
  promptPreview: string;
  startedAt: number;
  endedAt?: number | undefined;
  usage?: SpawnUsage | undefined;
  error?: string | undefined;
  /** Host pi process id — reaping distinguishes ghosts from live runs. */
  hostPid?: number | undefined;
  /** Owning pi session file, used to scope operational fleet views. */
  ownerSession?: string | undefined;
  /** Last N child events (turns/tool calls), bounded. */
  transcript?: TranscriptEntry[] | undefined;
  worktree?: WorktreeInfo | undefined;
  /**
   * Path to the run's standard pi session JSONL, written as the child runs
   * when SpawnOptions.parentSession is set. Additive to the bespoke run store
   * — the fleet/registry still read the .json artifact.
   */
  sessionFile?: string | undefined;
  /** Digest of a complete native session, never a prefix or an unflushed turn. */
  transcriptSha256?: string | undefined;
  storage?: RunStorage | undefined;
  verification?: Verification | undefined;
  /** Persisted before a verifier can start and cleared only on normal settlement. */
  verificationPending?: boolean | undefined;
  contract?: ChildContract | undefined;
  /** First inference admitted, but no reply or tool execution yet. */
  awaitingFirstReply?: boolean | undefined;
  /** Durable runs only (parentSession set, no schema/supervisor): what resumeDetached() needs. */
  resume?: ResumeSpec | undefined;
  /** The host exited mid-run; resumeDetached() continues it from sessionFile. */
  interrupted?: boolean | undefined;
}

type ResumeOptions = Pick<SpawnOptions, 'signal' | 'onUsage' | 'onResponseStart'> & {
  /** Invoked synchronously after claiming and validating the run. Wait for checkout admission here. */
  beforeLaunch?: () => Promise<void>;
};

export interface SubagentRuntime {
  readonly namespace: string;
  spawn(options: SpawnOptions): Promise<SpawnResult>;
  /** Launch without awaiting; track via listRuns()/artifacts or the returned promise. */
  spawnDetached(options: SpawnOptions): { runId: string; done: Promise<SpawnResult> };
  /**
   * Continue an interrupted durable run under the same runId: reopen its
   * session transcript (and worktree) and ask the child to finish. A run
   * interrupted before its first reply restarts from its prompt.
   */
  resumeDetached(run: RunRecord, extra?: ResumeOptions): { runId: string; done: Promise<SpawnResult> };
  /** Snapshot of recent runs, newest first. */
  listRuns(): RunRecord[];
  /** Currently executing (not queued) spawns. */
  activeCount(): number;
}

// ── Internals ──────────────────────────────────────────────────────────────

const DEFAULT_MAX_CONCURRENT = 4;
const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;
const MAX_RETAINED_RUNS = 200;
const MAX_ARTIFACT_OUTPUT_CHARS = 64 * 1024;
const MAX_ARTIFACT_FILES_READ = 500;
const MAX_TRANSCRIPT_ENTRIES = 20;
/** Attempts at a schema-valid final message (the first answer plus in-session corrections). */
const SCHEMA_ATTEMPTS = 5;
/** Expire artifacts after this age once their checkout is gone. */
export const ARTIFACT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

// ── Process-wide child budget ─────────────────────────────────────────────
// Module-level on purpose: every extension gets its own copy of this module
// under pi's loader, so a TRUE cross-extension budget would need a file lock
// (overkill). What this does cover is the realistic stacking case — multiple
// runtimes created inside ONE extension instance (e.g. codemode spawning a
// workflow that spawns children) — and it caps each runtime's own acquire()
// below it anyway, so 3 runtimes x 4 = 12 cannot stack within one extension.
// Cross-extension stacking is bounded by the per-runtime limit. A runtime
// that opts into a higher maxConcurrent (workflows) raises its own ceiling.
const GLOBAL_MAX_CHILDREN = 8;

/**
 * FIFO counting semaphore where each acquirer brings its own ceiling: the
 * head waiter is admitted once the shared active count drops below ITS limit.
 * Strict FIFO so a low-limit waiter can't be starved by high-limit arrivals.
 */
export function createSharedSlots() {
  let active = 0;
  const waiters: Array<{ limit: number; resolve: () => void }> = [];
  function admit() {
    while (waiters.length && active < waiters[0]!.limit) {
      active++;
      waiters.shift()!.resolve();
    }
  }
  return {
    acquire(limit: number, signal?: AbortSignal): Promise<void> {
      if (signal?.aborted) return Promise.reject(signal.reason);
      if (waiters.length === 0 && active < limit) {
        active++;
        return Promise.resolve();
      }
      return new Promise<void>((resolve, reject) => {
        const waiter = {
          limit,
          resolve: () => {
            signal?.removeEventListener('abort', cancel);
            resolve();
          },
        };
        function cancel() {
          const i = waiters.indexOf(waiter);
          if (i < 0) return;
          waiters.splice(i, 1);
          reject(signal?.reason);
          admit();
        }
        waiters.push(waiter);
        signal?.addEventListener('abort', cancel, { once: true });
      });
    },
    release() {
      active--;
      admit();
    },
    active: () => active,
  };
}

const globalSlots = createSharedSlots();

// ── Child extensions ──────────────────────────────────────────────────────
// Children are hermetic, but some host behavior must reach them (Fast mode's
// request hook). Extensions register an inline factory here and every child
// loads it. Process-global via Symbol.for: each extension loads its own copy
// of this module, so a module-level map would not be shared.

const CHILD_EXTENSIONS = Symbol.for('@nicknisi/pi-shared/child-extensions');

/** Inline extensions loaded into every subagent child, keyed by name (re-register to replace). */
export function childExtensions(): Map<string, ExtensionFactory> {
  const g = globalThis as { [CHILD_EXTENSIONS]?: Map<string, ExtensionFactory> };
  g[CHILD_EXTENSIONS] ??= new Map();
  return g[CHILD_EXTENSIONS];
}

function fail(runId: string, kind: SpawnFailureKind, error: string, startedAt: number): SpawnFailure {
  return {
    ok: false,
    runId,
    kind,
    error,
    text: '',
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    durationMs: Date.now() - startedAt,
  };
}

/** Mark a run record failed from an early (pre-spawn) failure result. */
function markFailed(record: RunRecord, result: SpawnFailure): SpawnFailure {
  record.status = 'failed';
  record.endedAt = Date.now();
  record.error = result.error;
  return result;
}

/**
 * The child session's terminal error, if its last turn failed or was aborted.
 * Typed through AgentSession so an SDK rename breaks the build, not silently.
 */
function childSessionError(session: AgentSession): string | undefined {
  return session.agent.state.errorMessage;
}

/** An empty final reply is not a successful earlier progress report. */
function lastAssistantText(messages: readonly any[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== 'assistant') continue;
    if (!Array.isArray(m.content)) return '';
    return m.content
      .filter((p: any) => p?.type === 'text' && typeof p.text === 'string')
      .map((p: any) => p.text)
      .join('')
      .trim();
  }
  return '';
}

function addMessageUsage(usage: SpawnUsage, message: any): void {
  if (message?.role !== 'assistant' || !message.usage) return;
  usage.inputTokens += message.usage.input ?? 0;
  usage.outputTokens += message.usage.output ?? 0;
  usage.totalTokens += message.usage.totalTokens ?? 0;
  if (typeof message.usage.cost?.total === 'number') {
    usage.cost = (usage.cost ?? 0) + message.usage.cost.total;
  }
}

/** Sum an assistant message's usage into its provider/model's record, for pi.appendUsage on settle. */
function addModelUsage(byModel: Map<string, UsageRecord>, kind: string, note: string, message: any): void {
  if (message?.role !== 'assistant' || !message.usage) return;
  const provider = String(message.provider);
  const model = String(message.responseModel ?? message.model);
  const prev = byModel.get(`${provider}/${model}`);
  if (!prev) {
    byModel.set(`${provider}/${model}`, { kind, note, provider, model, usage: structuredClone(message.usage) });
    return;
  }
  const sum = (into: Record<string, unknown>, from: Record<string, unknown>) => {
    for (const [k, v] of Object.entries(from)) if (typeof v === 'number') into[k] = Number(into[k] ?? 0) + v;
  };
  sum(prev.usage as unknown as Record<string, unknown>, message.usage);
  sum(prev.usage.cost as unknown as Record<string, unknown>, message.usage.cost ?? {});
}

function sumUsage(messages: readonly any[]): SpawnUsage {
  const usage: SpawnUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  for (const message of messages) addMessageUsage(usage, message);
  return usage;
}

/** Parse JSON out of a final message: fenced block, whole body, or outermost {...}/[...] slice. */
function extractJson(text: string): { ok: true; value: unknown } | { ok: false } {
  const candidates: string[] = [];
  const fenced = /```(?:json)?\s*\n?([\s\S]*?)```/.exec(text);
  if (fenced?.[1]) candidates.push(fenced[1]);
  candidates.push(text.trim());
  const start = text.search(/[{[]/);
  const end = Math.max(text.lastIndexOf('}'), text.lastIndexOf(']'));
  if (start !== -1 && end > start) candidates.push(text.slice(start, end + 1));
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      return { ok: true, value: JSON.parse(candidate) };
    } catch {
      // try next candidate
    }
  }
  return { ok: false };
}

function structuredOutput(schema: TSchema, text: string) {
  const parsed = extractJson(text);
  return parsed.ok
    ? validateOutput(schema, parsed.value)
    : { ok: false as const, error: 'Final message did not contain parseable JSON' };
}

function schemaInstructions(schema: TSchema): string {
  return [
    'When you finish, your final message must be only a JSON value (optionally in a ```json fence) that validates against this JSON Schema:',
    '```json',
    JSON.stringify(schema, null, 2),
    '```',
  ].join('\n');
}

function validateOutput(schema: TSchema, raw: unknown): { ok: true; data: unknown } | { ok: false; error: string } {
  if (Value.Check(schema, raw)) return { ok: true, data: raw };
  // One normalization pass: drop unknown properties, coerce convertible
  // scalars, then re-check. Keeps 'additionalProperties: false' schemas
  // tolerant of chatty models without engine-side string surgery.
  try {
    const normalized = Value.Convert(schema, Value.Clean(schema, structuredClone(raw)));
    if (Value.Check(schema, normalized)) return { ok: true, data: normalized };
  } catch {
    // fall through to error reporting
  }
  const errors = [...Value.Errors(schema, raw)]
    .slice(0, 3)
    .map((e) => `${e.instancePath || '/'}: ${e.message}`)
    .join('; ');
  return { ok: false, error: errors || 'output did not match schema' };
}

/**
 * Resolve a bare resource name under the agent dir to a contained absolute
 * path, or null if the name could escape. Untrusted config (e.g. project-local
 * config files) must never smuggle path separators or '..' into a path handed
 * to a child's loader.
 */
export function resolveContainedAgentResource(
  agentDir: string,
  kind: 'extensions' | 'skills',
  name: string,
  leaf: string,
): string | null {
  if (typeof name !== 'string' || name.length === 0) return null;
  if (name.includes('/') || name.includes('\\') || name === '..' || name === '.') return null;
  const baseDir = path.join(agentDir, kind);
  const resolved = path.resolve(baseDir, name, leaf);
  if (!resolved.startsWith(path.resolve(baseDir) + path.sep)) return null;
  return resolved;
}

/** A RunRecord persisted to disk, optionally carrying the run's output text. */
export interface RunArtifact extends RunRecord {
  output?: string | undefined;
  /** Recovery copies on disk can outlive the receipt for the most recent attempt. */
  recoveryPatches?: string[];
}

function recoveryFiles(dir: string, files: fs.Dirent[]) {
  const byRecord = new Map<string, string[]>();
  for (const file of files) {
    const match = /^([\w-]+)\.patch\.[a-f0-9]{64}\.input$/.exec(file.name);
    if (!match || !file.isFile()) continue;
    const record = match[1] + '.json';
    const paths = byRecord.get(record) ?? [];
    paths.push(path.join(dir, file.name));
    byRecord.set(record, paths);
  }
  return byRecord;
}

interface ArtifactQuery {
  recovery?: boolean;
  resumeOwner?: string;
  prefix?: string;
  runIds?: ReadonlySet<string>;
}

function artifactFiles(rootDir: string, { recovery = true, resumeOwner, prefix, runIds }: ArtifactQuery) {
  const out: { dir: string; name: string; backups?: string[] | undefined }[] = [];
  let namespaces: fs.Dirent[];
  try {
    namespaces = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ns of namespaces) {
    if (!ns.isDirectory()) continue;
    const dir = path.join(rootDir, ns.name);
    let files: fs.Dirent[];
    try {
      files = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    const backups = recovery ? recoveryFiles(dir, files) : undefined;
    for (const file of files) {
      if (!file.isFile() || !file.name.endsWith('.json')) continue;
      const id = file.name.slice(0, -5);
      if ((prefix && !id.startsWith(prefix)) || (runIds && !runIds.has(id))) continue;
      out.push({ dir, name: file.name, backups: backups?.get(file.name) });
    }
  }
  if (resumeOwner !== undefined || prefix || runIds || out.length <= MAX_ARTIFACT_FILES_READ) return out;
  // UUID order says nothing about recency. Rank by last persistence across
  // namespaces before spending the bounded JSON read and recovery budget.
  return out
    .map((file) => {
      try {
        return { ...file, time: fs.lstatSync(path.join(file.dir, file.name)).mtimeMs };
      } catch {
        return { ...file, time: -Infinity };
      }
    })
    .sort((a, b) => b.time - a.time)
    .slice(0, MAX_ARTIFACT_FILES_READ);
}

/**
 * Read persisted run artifacts from a shared root ("<root>/<namespace>/<runId>.json").
 * Cross-extension by design: every runtime persisting to the same root is
 * visible here, which is what a fleet view needs given pi's per-extension
 * module isolation. Targeted queries bypass the rolling history limit.
 */
export function readRunArtifacts(rootDir: string, query: ArtifactQuery = {}): RunArtifact[] {
  const { recovery = true, resumeOwner } = query;
  const out: RunArtifact[] = [];
  for (const { dir, name, backups } of artifactFiles(rootDir, query)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      if (
        parsed &&
        typeof parsed.runId === 'string' &&
        parsed.namespace === path.basename(dir) &&
        name === `${parsed.runId}.json` &&
        typeof parsed.status === 'string' &&
        typeof parsed.promptPreview === 'string'
      ) {
        if (
          resumeOwner !== undefined &&
          (parsed.ownerSession !== resumeOwner ||
            parsed.interrupted !== true ||
            !parsed.resume ||
            typeof parsed.resume.prompt !== 'string' ||
            parsed.verificationPending ||
            parsed.status !== 'aborted')
        )
          continue;
        delete parsed.recoveryPatches;
        if (!recovery) {
          if (parsed.verification?.recoveryPath) delete parsed.verification.recoveryPath;
          out.push(parsed as RunArtifact);
          continue;
        }
        const patch = path.join(dir, parsed.runId + '.patch');
        const paths = (backups ?? []).filter((f) => matchesFileDigest(f, f.slice(patch.length + 1, -'.input'.length)));
        const input = parsed.verification?.inputSha256;
        if (input && !parsed.verification.exportSha256 && matchesFileDigest(patch, input)) paths.push(patch);
        else if (
          ((parsed.storage?.patch === 'saved' && parsed.status === 'aborted') ||
            (parsed.storage?.patch === 'unavailable' && parsed.worktree)) &&
          fs.lstatSync(patch, { throwIfNoEntry: false })?.isFile()
        )
          paths.push(patch);
        if (parsed.verification?.recoveryPath && !paths.includes(parsed.verification.recoveryPath))
          delete parsed.verification.recoveryPath;
        if (paths.length) parsed.recoveryPatches = paths;
        out.push(parsed as RunArtifact);
      }
    } catch {
      // skip unreadable artifact
    }
  }
  return out.sort((a, b) => b.startedAt - a.startedAt);
}

/** Never truncate the only resume record, including when reaping a crashed host. */
function writeArtifact(file: string, record: RunArtifact): void {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(record, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* best effort */
    }
    throw error;
  }
}

/**
 * One GC + reaping pass over persisted run artifacts:
 * - records older than ARTIFACT_RETENTION_MS are deleted with their patches
 *   once the worktree is gone;
 * - records still 'queued'/'running' whose hostPid is not this process are
 *   ghosts of a dead host (in-process children cannot outlive it) — marked
 *   'aborted' with an explanatory error so /fleet shows the truth.
 *
 * Returns counts for observability. Never throws. Injectable `now` for tests.
 */
export function sweepRunArtifacts(
  rootDir: string,
  opts: { now?: number; retentionMs?: number } = {},
): { deleted: number; reaped: number } {
  const now = opts.now ?? Date.now();
  const retentionMs = opts.retentionMs ?? ARTIFACT_RETENTION_MS;
  let deleted = 0;
  let reaped = 0;
  let namespaces: fs.Dirent[];
  try {
    namespaces = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return { deleted, reaped };
  }
  for (const ns of namespaces) {
    if (!ns.isDirectory()) continue;
    const dir = path.join(rootDir, ns.name);
    let files: fs.Dirent[];
    try {
      files = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    const backups = recoveryFiles(dir, files);
    for (const file of files) {
      if (!file.isFile() || !file.name.endsWith('.json')) continue;
      const filePath = path.join(dir, file.name);
      let record: RunArtifact;
      try {
        record = JSON.parse(fs.readFileSync(filePath, 'utf8')) as RunArtifact;
      } catch {
        continue; // unreadable — left for retention GC by mtime another day
      }
      if (!record || typeof record.runId !== 'string') continue;

      const active = record.status === 'running' || record.status === 'queued';
      if (active && (typeof record.hostPid !== 'number' || pidAlive(record.hostPid))) continue;
      if (!active && now - (record.endedAt ?? record.startedAt ?? 0) <= retentionMs) continue;
      let unlock: (() => void) | undefined;
      try {
        unlock = claimRun(filePath, pidAlive);
        // A concurrent sweep or resume may have replaced this snapshot before admission.
        const latest = JSON.parse(fs.readFileSync(filePath, 'utf8')) as RunArtifact;
        if (
          latest.startedAt !== record.startedAt ||
          latest.status !== record.status ||
          latest.hostPid !== record.hostPid
        )
          continue;
        if (active) {
          try {
            record.status = 'aborted';
            record.endedAt = now;
            record.error =
              'Host pi process exited while this run was active (in-process children cannot outlive their host).';
            if (record.verificationPending) {
              // No proof of shutdown: never run another writer in this checkout.
              record.interrupted = undefined;
              record.resume = undefined;
              record.error =
                'Host exited during verification. Check for running processes and recover the checkout manually.';
            } else if (
              record.resume &&
              ((record.contract && !record.awaitingFirstReply) || record.sessionFile || record.transcriptSha256) &&
              (!record.sessionFile ||
                !record.transcriptSha256 ||
                !matchesFileDigest(record.sessionFile, record.transcriptSha256))
            ) {
              record.interrupted = undefined;
              record.resume = undefined;
              if (record.storage) record.storage.transcript = 'unavailable';
              record.error = 'Host exited without a verified transcript checkpoint. Recover the run manually.';
            } else if (record.resume) {
              record.interrupted = true;
              if (record.storage && record.sessionFile) record.storage.transcript = 'saved';
              record.error += ' It resumes when its session reopens.';
            } else if (record.worktree?.path) {
              // No prior proof of export or current project trust. Even Git status
              // can run the abandoned repository's filters or monitor hook.
              record.error += ' Checkout retained for manual recovery.';
            }
            writeArtifact(filePath, record);
            reaped++;
          } catch {
            // best-effort
          }
          continue;
        }

        // Startup has no current project authorization, and a saved export
        // cannot establish that the checkout still contains the same bytes.
        if (record.worktree?.path && fs.lstatSync(record.worktree.path, { throwIfNoEntry: false })) continue;
        for (const backup of backups.get(file.name) ?? []) fs.rmSync(backup, { force: true });
        fs.rmSync(filePath.replace(/\.json$/, '.patch'), { force: true });
        fs.rmSync(filePath, { force: true });
        deleted++;
      } catch {
        // Busy or unavailable records must not be swept.
      } finally {
        unlock?.();
      }
    }
  }
  return { deleted, reaped };
}

/** Whether a process exists. shortcut: a pid reused after a reboot reads as alive, so that ghost waits for age GC; a boot id would fix it. */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

let sweptThisProcess = false;
/** Run sweepRunArtifacts once per host process (each extension loads its own copy; cheap and idempotent). */
export function sweepRunArtifactsOnce(rootDir: string): void {
  if (sweptThisProcess) return;
  sweptThisProcess = true;
  try {
    sweepRunArtifacts(rootDir);
  } catch {
    // never block startup on GC
  }
}

// ── Parent model runtime ───────────────────────────────────────────────────

/** The parent session's model state (and optional host cwd / session manager). An ExtensionContext satisfies it. */
export type SubagentParent = Pick<ExtensionContext, 'modelRegistry' | 'model'> & {
  cwd?: string;
  sessionManager?: Pick<ExtensionContext['sessionManager'], 'getBranch' | 'getLeafId'>;
};

let warnedReplay = false;

/**
 * The model runtime children share with the parent registry, so providers the
 * parent registered at runtime (pi.registerProvider), with their auth and
 * header handling, reach the child.
 *
 * PRIVATE REACH: pi exposes no public way to get a ModelRegistry's runtime,
 * and createAgentSession only takes a ModelRuntime. `runtime` is a private
 * field of ModelRegistry (checked against pi-coding-agent 0.84, 0.87 and 1.1). A
 * public accessor upstream would remove this helper.
 *
 * Fallback when the field is gone: replay the parent's runtime-registered
 * providers into a fresh runtime via the public registry API. That keeps
 * gateway-style providers and their headers, but loses runtime API keys
 * (--api-key) and any host-supplied credential store.
 */
export async function parentModelRuntime(registry: ModelRegistry): Promise<ModelRuntime> {
  const runtime = (registry as unknown as { runtime?: Partial<ModelRuntime> }).runtime;
  if (typeof runtime?.streamSimple === 'function' && typeof runtime.getModel === 'function') {
    return runtime as ModelRuntime;
  }
  if (!warnedReplay) {
    warnedReplay = true;
    console.warn('[subagents] ModelRegistry runtime not reachable; replaying parent providers into a fresh runtime');
  }
  const child = await (await piSdk()).ModelRuntime.create();
  for (const id of registry.getRegisteredProviderIds()) {
    const native = registry.getRegisteredNativeProvider(id);
    const config = registry.getRegisteredProviderConfig(id);
    if (native) child.registerNativeProvider(native);
    else if (config) child.registerProvider(id, config);
  }
  return child;
}

function mergeExtensionPaths(hostPaths: readonly string[], spawnPaths?: readonly string[]): string[] {
  if (!spawnPaths?.length) return [...hostPaths];
  if (hostPaths.length === 0) return [...spawnPaths];
  const seen = new Set(hostPaths);
  const merged = [...hostPaths];
  for (const p of spawnPaths) {
    if (seen.has(p)) continue;
    seen.add(p);
    merged.push(p);
  }
  return merged;
}

function resolveLocalExtensionPath(spec: string, cwd: string): string {
  const trimmed = spec.trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || (process.platform === 'win32' && trimmed.startsWith('~\\'))) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  if (/^file:\/\//i.test(trimmed)) return fileURLToPath(trimmed);
  return path.resolve(cwd, trimmed);
}

function isLocalExtensionSpec(spec: string): boolean {
  return !/^(?:npm|git|github|https?|ssh|builtin):/i.test(spec.trim());
}

/**
 * Resolve every requested extension spec through pi's DefaultPackageManager so
 * missing local paths, uncached remote specs under PI_OFFLINE=1, and packages
 * without extensions fail closed before createAgentSession() — while symlinked
 * package entries resolve cleanly to their declared entry paths.
 */
async function resolveExtensionSpecs(
  sdk: PiSdk,
  specs: readonly string[],
  cwd: string,
  agentDir: string,
  settingsManager: ReturnType<PiSdk['SettingsManager']['inMemory']>,
): Promise<{ paths: string[]; error?: string }> {
  if (specs.length === 0) return { paths: [] };
  for (const spec of specs) {
    if (typeof spec !== 'string' || spec.trim().length === 0) {
      return { paths: [], error: 'extensionPaths entries must be non-empty strings' };
    }
  }
  if (typeof sdk.DefaultPackageManager !== 'function') {
    return {
      paths: specs.map((spec) => (isLocalExtensionSpec(spec) ? resolveLocalExtensionPath(spec, cwd) : spec.trim())),
    };
  }
  const packageManager = new sdk.DefaultPackageManager({ cwd, agentDir, settingsManager });
  const resolvedPaths: string[] = [];
  const seen = new Set<string>();
  for (const rawSpec of specs) {
    const spec = rawSpec.trim();
    const result = await packageManager.resolveExtensionSources([spec], { temporary: true });
    if (result.installFailures && result.installFailures.length > 0) {
      const summary = result.installFailures.map((f) => `${f.source}: ${f.message}`).join('; ');
      return { paths: [], error: `Child extension failed to load: ${summary}` };
    }
    const enabled = result.extensions.filter((entry) => entry.enabled).map((entry) => entry.path);
    if (enabled.length === 0) {
      return { paths: [], error: `Child extension path loaded no extensions: ${spec}` };
    }
    for (const entryPath of enabled) {
      if (seen.has(entryPath)) continue;
      seen.add(entryPath);
      resolvedPaths.push(entryPath);
    }
  }
  return { paths: resolvedPaths };
}

function normalizeLoadedExtensionPath(entryPath: string): string {
  return entryPath.startsWith('builtin:') ? entryPath : path.resolve(entryPath);
}

/**
 * DefaultResourceLoader.reload() collects extension errors instead of throwing.
 * Check them (and confirm every resolved extension path actually loaded) so a
 * missing or broken guardrail never runs a child unguarded.
 */
function extensionLoadError(
  loaded:
    | {
        extensions: ReadonlyArray<{ path: string; resolvedPath: string }>;
        errors: ReadonlyArray<{ path: string; error: string }>;
        warnings?: ReadonlyArray<{ path: string; warning: string }>;
      }
    | undefined,
  expectedPaths: readonly string[],
): string | undefined {
  if (!loaded) return undefined;
  if (loaded.errors.length > 0) {
    const summary = loaded.errors.map((e) => `${e.path}: ${e.error}`).join('; ');
    return `Child extension failed to load: ${summary}`;
  }
  if (expectedPaths.length === 0) return undefined;
  const expectedSet = new Set(expectedPaths);
  const installFailure = loaded.warnings?.find(
    (w) => expectedSet.has(w.path) && w.warning.startsWith('failed to install'),
  );
  if (installFailure) return `Child extension failed to load: ${installFailure.path}: ${installFailure.warning}`;
  const loadedPaths = new Set<string>();
  for (const ext of loaded.extensions) {
    loadedPaths.add(ext.path);
    loadedPaths.add(ext.resolvedPath);
    loadedPaths.add(normalizeLoadedExtensionPath(ext.path));
    loadedPaths.add(normalizeLoadedExtensionPath(ext.resolvedPath));
  }
  for (const expected of expectedPaths) {
    if (!loadedPaths.has(expected) && !loadedPaths.has(normalizeLoadedExtensionPath(expected))) {
      return `Child extension path loaded no extensions: ${expected}`;
    }
  }
  return undefined;
}

// ── Runtime ────────────────────────────────────────────────────────────────

export function createSubagentRuntime(options: {
  namespace: string;
  maxConcurrent?: number;
  /** When set, run records (plus bounded output) persist to "<dir>/<namespace>/<runId>.json". */
  artifactsDir?: string;
  /** Warn before inference; actual persistence is reported separately at settlement. */
  onStorageWarning?: (message: string) => void;
  /** Revalidate the owner's current grants, including after waiting for a runtime slot. */
  authorizeLaunch?: (options: SpawnOptions) => boolean;
  /** Return a trusted command only if the owning host still authorizes this check. */
  resolveVerification?: (name: string, cwd: string) => string | undefined;
  /**
   * The parent session's model state, read at each spawn (pass the latest
   * ExtensionContext). Children then share the parent's model runtime and
   * default to its current model. Omit to resolve models from a fresh
   * runtime over the user's auth/models config.
   */
  parent?: () => SubagentParent | undefined;
  /**
   * Receives each run's usage, one record per provider/model, when the run settles.
   * Pass `(record) => pi.appendUsage?.(record)` so the parent session's cost counts it (pi >= 1.8).
   */
  appendUsage?: (record: UsageRecord) => void;
  /**
   * Host-configured extension files loaded into every child spawned or resumed
   * through this runtime. A function is called fresh for each child; if it
   * throws, that child does not start (and a resumed run keeps its `interrupted`
   * state on disk). Never persisted into `RunRecord.resume`.
   */
  extensionPaths?: string[] | (() => string[]);
}): SubagentRuntime {
  const namespace = options.namespace;
  const maxConcurrent = options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT;
  const globalLimit = Math.max(GLOBAL_MAX_CHILDREN, maxConcurrent);
  const artifactsDir = options.artifactsDir;
  const toolNamespace = namespace.replace(/[^a-zA-Z0-9]/g, '_');

  const runs: RunRecord[] = [];
  const localSlots = createSharedSlots();
  let modelRuntimePromise: Promise<ModelRuntime> | undefined;

  function modelRuntime(): Promise<ModelRuntime> {
    // Don't cache a rejection: one transient failure must not poison every later spawn.
    modelRuntimePromise ??= piSdk()
      .then((sdk) => sdk.ModelRuntime.create())
      .catch((err: unknown) => {
        modelRuntimePromise = undefined;
        throw err;
      });
    return modelRuntimePromise;
  }

  /**
   * Snapshot the parent's model state. With a configured `parent`, an
   * unavailable or stale context (a stale ExtensionContext throws on access)
   * is an error: falling back to a fresh runtime would silently use the
   * user's default provider instead of the host's registry.
   */
  function parentState(): { parent?: SubagentParent; error?: string } {
    if (!options.parent) return {};
    try {
      const parent = options.parent();
      if (!parent) return { error: 'parent session context is unavailable' };
      return {
        parent: {
          modelRegistry: parent.modelRegistry,
          model: parent.model,
          ...(parent.cwd ? { cwd: parent.cwd } : {}),
          ...(parent.sessionManager ? { sessionManager: parent.sessionManager } : {}),
        },
      };
    } catch (err) {
      return { error: `parent session context is stale: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  function resolveHostExtensionPaths(): { paths: string[]; error?: string } {
    if (options.extensionPaths === undefined) return { paths: [] };
    try {
      const raw = typeof options.extensionPaths === 'function' ? options.extensionPaths() : options.extensionPaths;
      if (!Array.isArray(raw) || raw.some((p) => typeof p !== 'string' || p.trim().length === 0)) {
        return { paths: [], error: 'extensionPaths must resolve to an array of non-empty strings' };
      }
      return { paths: [...raw] };
    } catch (err) {
      return { paths: [], error: err instanceof Error ? err.message : String(err) };
    }
  }

  function warnStorage(message: string) {
    try {
      options.onStorageWarning?.(message);
    } catch {
      /* Observers cannot prevent execution. */
    }
  }

  // A failed update can leave an older restartable receipt behind. A first write failure cannot.
  const persistedResumable = new WeakSet<RunRecord>();
  function persist(record: RunRecord, output?: string): void {
    if (!artifactsDir || !record.storage) return;
    const dir = path.join(artifactsDir, namespace);
    const file = path.join(dir, `${record.runId}.json`);
    try {
      fs.mkdirSync(dir, { recursive: true });
      record.storage.report = output && output.length > MAX_ARTIFACT_OUTPUT_CHARS ? 'partial' : 'saved';
      const artifact: RunArtifact = { ...record };
      if (output !== undefined) artifact.output = output.slice(0, MAX_ARTIFACT_OUTPUT_CHARS);
      writeArtifact(file, artifact);
      if (record.resume) persistedResumable.add(record);
    } catch {
      record.storage.report = 'unavailable';
      // An older queued/interrupted receipt must not resurrect an explicit
      // cancellation. Quarantine it without needing space for another JSON file.
      if (record.status === 'aborted' && !record.interrupted && record.resume) {
        try {
          fs.renameSync(file, file + '.cancelled');
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT')
            warnStorage('Could not persist cancellation. Check the run record before reopening this session: ' + file);
        }
      }
    }
  }

  /** Fail a run and persist it, so its artifact never stays 'queued'/'running' on disk. */
  function failRun(record: RunRecord, result: SpawnFailure): SpawnResult {
    markFailed(record, result);
    if (record.interrupted) {
      record.status = 'aborted';
      refreshTranscript(record);
    }
    persist(record);
    return { ...result, ...(record.storage && { storage: record.storage }) };
  }

  function rememberRun(record: RunRecord): void {
    const previous = runs.findIndex((run) => run.runId === record.runId);
    if (previous >= 0) runs.splice(previous, 1);
    runs.unshift(record);
    if (runs.length > MAX_RETAINED_RUNS) runs.length = MAX_RETAINED_RUNS;
  }

  const requiresAuthorization = options.authorizeLaunch !== undefined;
  function authorized(opts: SpawnOptions) {
    try {
      return options.authorizeLaunch === undefined ? !requiresAuthorization : options.authorizeLaunch(opts) === true;
    } catch {
      return false;
    }
  }

  function resolveCheck(opts: SpawnOptions) {
    if (!opts.verification || !opts.worktree || !opts.tools?.includes('bash') || !artifactsDir) return;
    try {
      const command = options.resolveVerification?.(opts.verification, opts.cwd ?? process.cwd());
      return typeof command === 'string' && command.trim() ? command : undefined;
    } catch {
      return undefined;
    }
  }

  function refreshTranscript(record: RunRecord) {
    if (record.storage && (record.sessionFile || record.transcriptSha256 || record.contract)) {
      record.storage.transcript =
        record.sessionFile && record.transcriptSha256 && matchesFileDigest(record.sessionFile, record.transcriptSha256)
          ? 'saved'
          : 'unavailable';
    }
  }

  function capturePartial(record: RunRecord, allowed: boolean) {
    const wt = record.worktree;
    if (!wt || !record.storage) return;
    record.storage.patch = 'unavailable';
    wt.patchPath = undefined;
    wt.changedFiles = undefined;
    record.verification = undefined;
    if (!allowed || !artifactsDir || !wt.identity || !wt.baseCommit) return;
    const handoff = captureHandoff(
      { path: wt.path, identity: wt.identity, baseCommit: wt.baseCommit },
      path.join(artifactsDir, namespace, `${record.runId}.patch`),
    );
    if (handoff.error) return;
    wt.patchPath = handoff.patchPath ?? undefined;
    wt.changedFiles = handoff.changedFiles;
    record.storage.patch = handoff.patchPath ? 'saved' : 'empty';
  }

  function spawn(opts: SpawnOptions): Promise<SpawnResult> {
    return spawnDetached(opts).done;
  }

  function spawnDetached(opts: SpawnOptions): { runId: string; done: Promise<SpawnResult> } {
    const runId = randomUUID();
    return { runId, done: spawnChild(runId, opts) };
  }

  function cancelWaiting(record: RunRecord, signal: AbortSignal): SpawnResult {
    const interrupted = record.resume !== undefined && signal.reason === HOST_EXIT;
    const stopped = fail(record.runId, 'aborted', interrupted ? INTERRUPTED_ERROR : 'Aborted by caller', Date.now());
    record.status = 'aborted';
    record.interrupted = interrupted || undefined;
    record.endedAt = Date.now();
    record.error = stopped.error;
    // Cancellation wins over launch authorization. Never open an untrusted
    // checkout, but preserve any new edits in a still-authorized one.
    record.storage ??= {
      report: artifactsDir ? 'unavailable' : 'disabled',
      transcript: record.resume?.parentSession ? 'unavailable' : 'disabled',
    };
    refreshTranscript(record);
    if (!interrupted && record.worktree) {
      const spec = record.resume;
      capturePartial(
        record,
        spec?.worktree === true && authorized(spec) && (!spec.verification || !!resolveCheck(spec)),
      );
    }
    persist(record);
    rememberRun(record);
    return { ...stopped, ...(record.storage && { storage: record.storage }) };
  }

  const liveClaims = new Set<string>();
  function resumeDetached(
    run: RunRecord,
    { beforeLaunch, ...extra }: ResumeOptions = {},
  ): { runId: string; done: Promise<SpawnResult> } {
    const { runId } = run;
    const resume = async (): Promise<SpawnResult> => {
      if (!run.resume || !run.interrupted || run.namespace !== namespace || !/^[\w-]+$/.test(runId)) {
        return fail(runId, 'crashed', 'Not an interrupted durable run.', Date.now());
      }
      let unlock: (() => void) | undefined;
      try {
        const file = artifactsDir ? path.join(artifactsDir, namespace, `${runId}.json`) : undefined;
        // Hosts without a report directory still own their live records and native transcripts.
        const live = runs.find((r) => r.runId === runId);
        if (!file && !live) throw new Error('Interrupted child is not in this runtime');
        const lease = file ?? live?.sessionFile;
        if (lease) unlock = claimRun(lease, pidAlive);
        else {
          if (liveClaims.has(runId)) throw new Error('Child resume already claimed');
          liveClaims.add(runId);
          unlock = () => liveClaims.delete(runId);
        }
        const current: RunRecord = file ? JSON.parse(fs.readFileSync(file, 'utf8')) : { ...live! };
        if (
          !current.interrupted ||
          current.verificationPending ||
          (!file && (current.status === 'queued' || current.status === 'running')) ||
          current.runId !== runId ||
          current.namespace !== namespace ||
          current.ownerSession !== run.ownerSession ||
          current.sessionFile !== run.sessionFile ||
          current.startedAt !== run.startedAt ||
          !current.resume ||
          current.resume.cwd !== run.resume.cwd ||
          current.resume.worktree !== run.resume.worktree ||
          JSON.stringify(current.resume.tools) !== JSON.stringify(run.resume.tools) ||
          ('freshVerifier' in current.resume && current.resume.freshVerifier) !==
            ('freshVerifier' in run.resume && run.resume.freshVerifier)
        ) {
          throw new Error('Child already resumed or saved run changed');
        }
        // Settle a cancelled checkout reservation under the same lease, without an SDK launch.
        if (extra.signal?.aborted) return cancelWaiting(current, extra.signal);
        if (!authorized(current.resume)) throw new Error('Child resume is no longer authorized');
        if (beforeLaunch) {
          try {
            await beforeLaunch();
          } catch (error) {
            if (!extra.signal?.aborted) throw error;
          }
          if (extra.signal?.aborted) return cancelWaiting(current, extra.signal);
          if (!authorized(current.resume)) throw new Error('Child resume is no longer authorized');
        }
        // Session-start callers deliberately strip stale per-run extension paths.
        if (run.resume.extensionPaths === undefined) delete current.resume.extensionPaths;
        return await spawnChild(runId, { ...current.resume, ...extra }, current);
      } catch (err) {
        return fail(runId, 'crashed', `Cannot resume: ${err instanceof Error ? err.message : String(err)}`, Date.now());
      } finally {
        unlock?.();
      }
    };
    return { runId, done: resume() };
  }

  async function spawnChild(runId: string, opts: SpawnOptions, resumed?: RunRecord): Promise<SpawnResult> {
    const startedAt = Date.now();
    const { paths: hostExtensionPaths, error: hostExtensionError } = resolveHostExtensionPaths();
    // On resume, fail before clearing `interrupted` on disk so reopening once
    // the guardrail is available can still resume the run.
    if (hostExtensionError !== undefined && resumed) {
      return fail(runId, 'crashed', hostExtensionError, startedAt);
    }
    if (resumed?.worktree && !opts.worktree) {
      return fail(
        runId,
        'crashed',
        'Cannot resume: isolated checkout identity or Git registration changed.',
        startedAt,
      );
    }
    const verification = opts.verification;
    const command = resolveCheck(opts);
    let record: RunRecord;
    if (resumed) {
      // The lease excludes other writers. Keep the previous receipt retryable until admission.
      record = {
        ...resumed,
        status: 'queued',
        startedAt,
        endedAt: undefined,
        error: undefined,
        interrupted: true,
      };
      delete (record as RunArtifact).output;
    } else {
      record = {
        runId,
        namespace,
        status: 'queued',
        promptPreview: opts.prompt.replace(/\s+/g, ' ').trim().slice(0, 80),
        startedAt,
      };
      if (opts.agent) record.agent = opts.agent;
      if (opts.model) record.model = opts.model;
      const ownerSession = opts.ownerSession ?? opts.parentSession;
      if (ownerSession) record.ownerSession = ownerSession;
      // A schema or supervisor closure can't be persisted, so those runs aren't resumable.
      if (opts.parentSession !== undefined && !opts.outputSchema && !opts.onSupervisorRequest) {
        const { signal: _signal, onUsage: _onUsage, onResponseStart: _onResponseStart, ...resume } = opts;
        record.resume = { ...resume, cwd: opts.cwd ?? process.cwd() };
      }
    }
    // Set while still queued too, so a run queued when the host dies is reaped (and resumable).
    record.hostPid = process.pid;
    record.storage = {
      report: artifactsDir ? 'unavailable' : 'disabled',
      transcript: resumed?.sessionFile ? 'saved' : opts.parentSession ? 'unavailable' : 'disabled',
      ...(resumed?.storage?.patch && { patch: resumed.storage.patch }),
    };
    refreshTranscript(record);
    if (
      resumed &&
      (record.sessionFile || (record.contract && !record.awaitingFirstReply) || record.transcriptSha256) &&
      record.storage.transcript !== 'saved'
    ) {
      rememberRun(record);
      return failRun(
        record,
        fail(runId, 'crashed', 'Cannot resume: saved transcript is missing, changed or lacks a checkpoint.', startedAt),
      );
    }
    persist(record);
    const admissionFailed = resumed && artifactsDir && record.storage.report !== 'saved';
    rememberRun(admissionFailed ? resumed : record);
    const warnings = [];
    if (record.storage.report === 'unavailable')
      warnings.push('Run storage unavailable; reports and patches may not be saved.');
    if (!opts.parentSession) warnings.push('No persistent parent session; child transcript will not be saved.');
    if (warnings.length) warnStorage(warnings.join(' '));
    if (admissionFailed) {
      const result = fail(runId, 'crashed', 'Cannot record exclusive resume; saved run left intact.', startedAt);
      return { ...result, storage: record.storage };
    }

    if (opts.signal?.aborted) return cancelWaiting(record, opts.signal);
    if (verification !== undefined && !command) {
      return failRun(
        record,
        fail(
          runId,
          'verification_failed',
          'Verification requires a configured check, trusted project, worktree and explicit bash access.',
          startedAt,
        ),
      );
    }

    if (hostExtensionError !== undefined) {
      return failRun(record, fail(runId, 'crashed', hostExtensionError, startedAt));
    }

    // Ecosystem recursion guard — honored, not namespaced. See header.
    if (process.env.PI_SUBAGENT_DEPTH || process.env.PI_SUBAGENT_CHILD) {
      return failRun(
        record,
        fail(
          runId,
          'crashed',
          'Refusing to spawn: PI_SUBAGENT_DEPTH/PI_SUBAGENT_CHILD present (nested orchestration is an ecosystem-level guard).',
          startedAt,
        ),
      );
    }

    if (
      opts.thinkingLevel !== undefined &&
      !THINKING_LEVELS.includes(opts.thinkingLevel as (typeof THINKING_LEVELS)[number])
    ) {
      return failRun(
        record,
        fail(
          runId,
          'crashed',
          `Invalid thinkingLevel ${JSON.stringify(opts.thinkingLevel)}; expected one of ${THINKING_LEVELS.join(', ')}.`,
          startedAt,
        ),
      );
    }

    // Snapshot the parent's active /tree leaf and branch entries before queueing, so a
    // child waiting for a slot forks from spawn time even if the parent file disappears.
    let forkSnapshot: { leafId: string | null; entries: SessionEntry[] } | undefined;
    if (opts.fork && !resumed && options.parent) {
      try {
        const sm = options.parent()?.sessionManager;
        if (sm) {
          forkSnapshot = { leafId: sm.getLeafId(), entries: sm.getBranch() };
        }
      } catch {
        // Stale parent context is reported uniformly by parentState() in runChild().
      }
    }

    // Cancellation must settle queued artifacts even if no slot is ever freed.
    const waiting = opts.signal;
    let local = false;
    let global = false;
    try {
      try {
        await localSlots.acquire(maxConcurrent, waiting);
        local = true;
        await globalSlots.acquire(globalLimit, waiting);
        global = true;
      } catch (error) {
        if (waiting?.aborted) return cancelWaiting(record, waiting);
        throw error;
      }
      record.status = 'running';
      persist(record);
      return await runChild(
        runId,
        opts,
        startedAt,
        record,
        resumed !== undefined,
        hostExtensionPaths,
        forkSnapshot,
        command ? { command, authorized: () => authorized(opts) && resolveCheck(opts) === command } : undefined,
      );
    } finally {
      if (global) globalSlots.release();
      if (local) localSlots.release();
    }
  }

  async function runChild(
    runId: string,
    opts: SpawnOptions,
    startedAt: number,
    record: RunRecord,
    resumed: boolean,
    hostExtensionPaths: readonly string[],
    forkSnapshot?: { leafId: string | null; entries: SessionEntry[] },
    check?: { command: string; authorized: () => boolean },
  ): Promise<SpawnResult> {
    if (opts.signal?.aborted) return cancelWaiting(record, opts.signal);
    // Once a gate closes, settlement must not reopen the checkout on a later probe.
    let revoked = false;
    const allowed = () => {
      if (!revoked && !(check ? check.authorized() : authorized(opts))) revoked = true;
      return !revoked;
    };
    if (!allowed()) return failRun(record, fail(runId, 'crashed', 'Child launch is no longer authorized', startedAt));
    // Before any worktree exists, so a failed import leaves nothing to clean up.
    let sdk: PiSdk;
    try {
      sdk = await piSdk();
    } catch (err) {
      return failRun(
        record,
        fail(runId, 'crashed', `Cannot load pi: ${err instanceof Error ? err.message : String(err)}`, startedAt),
      );
    }
    if (opts.signal?.aborted) return cancelWaiting(record, opts.signal);
    if (!allowed()) return failRun(record, fail(runId, 'crashed', 'Child launch is no longer authorized', startedAt));
    let cwd = opts.cwd ?? process.cwd();
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

    const { parent, error: parentError } = parentState();
    if (parentError) {
      return failRun(
        record,
        fail(runId, 'crashed', `${parentError}; refusing to fall back to the default provider`, startedAt),
      );
    }
    // Capture before any worktree override so host-relative extensionPaths load
    // from the host checkout rather than a child-writable worktree.
    const hostCwd = parent?.cwd || cwd;

    // Worktree isolation: the child writes into a detached worktree, never
    // the caller's tree. Handoff (full patch incl. untracked files) is
    // captured at settle; merge-back is the caller's decision.
    let createdWorktree = false;
    if (opts.worktree && record.worktree) {
      // Admission can wait for slots. Revalidate after queueing, before loading any resource there.
      if (!verifyWorktree(record.worktree)) {
        const result = fail(
          runId,
          'crashed',
          'Cannot resume: isolated checkout identity or Git registration changed.',
          startedAt,
        );
        return failRun(record, result);
      }
      cwd = record.worktree.path;
    } else if (opts.worktree) {
      const repoRoot = findRepoRoot(cwd);
      if (!repoRoot) {
        return failRun(
          record,
          fail(runId, 'crashed', `worktree requested but ${cwd} is not inside a git repository`, startedAt),
        );
      }
      const added = addWorktree(repoRoot, runId, { legacyPathLookup: false });
      if ('error' in added) {
        if (added.retainedPath) {
          record.worktree = { path: added.retainedPath, repoRoot };
          if (record.storage) record.storage.patch = 'unavailable';
        }
        return failRun(record, fail(runId, 'crashed', `worktree setup failed: ${added.error}`, startedAt));
      }
      record.worktree = { ...added, repoRoot };
      persist(record);
      createdWorktree = true;
      cwd = added.path;
    }

    // Setup hooks may already have edited or replaced the checkout. Retain its
    // receipt unless we positively identify and remove a clean, new checkout.
    let createdForkFile: string | undefined;
    const setupFailure = (error: string, kind: SpawnFailureKind = 'crashed'): SpawnResult => ({
      ...fail(runId, kind, error, startedAt),
      ...(record.storage && { storage: record.storage }),
    });
    const cleanupFailedSetup = (error: string): void => {
      if (createdForkFile) {
        try {
          fs.rmSync(createdForkFile, { force: true });
        } catch {
          // best-effort
        }
        createdForkFile = undefined;
      }
      refreshTranscript(record);
      const hostExit = opts.signal?.aborted && opts.signal.reason === HOST_EXIT && record.resume;
      if (record.worktree) {
        capturePartial(record, allowed());
        if (
          createdWorktree &&
          !hostExit &&
          (!artifactsDir || record.storage?.patch === 'empty') &&
          allowed() &&
          removeCleanWorktree(record.worktree)
        )
          record.worktree = undefined;
      }
      if (hostExit || (record.interrupted && !opts.signal?.aborted)) {
        record.status = 'aborted';
        record.endedAt = Date.now();
        record.error = error;
        record.interrupted = true;
      } else {
        record.interrupted = undefined;
        markFailed(record, fail(runId, 'crashed', error, startedAt));
        if (opts.signal?.aborted) record.status = 'aborted';
      }
      persist(record);
    };
    if (resumed && !fs.existsSync(cwd)) {
      const error = `Cannot resume: ${cwd} no longer exists`;
      cleanupFailedSetup(error);
      return setupFailure(error);
    }

    // Supervisor channel: a closure tool, not a protocol.
    const customTools = [];
    let supervisorToolName: string | undefined;
    if (opts.onSupervisorRequest) {
      const handler = opts.onSupervisorRequest;
      supervisorToolName = `${toolNamespace}_contact_supervisor`;
      customTools.push(
        sdk.defineTool({
          name: supervisorToolName,
          label: 'Contact Supervisor',
          description:
            'Contact the parent/supervisor session for a decision, clarification, or progress update. The reply arrives as the tool result.',
          parameters: Type.Object({
            message: Type.String({ description: 'What you need from the supervisor' }),
            reason: Type.Optional(Type.String({ description: 'e.g. need_decision, progress_update' })),
          }),
          execute: async (_id, params) => {
            const request: SupervisorRequest = { message: params.message };
            if (params.reason !== undefined) request.reason = params.reason;
            const reply = await handler(request);
            return { content: [{ type: 'text' as const, text: String(reply) }], details: {} };
          },
        }),
      );
    }

    // Tool allowlist: undefined → pi defaults; array → exactly those (+ supervisor tool).
    let tools: string[] | undefined;
    if (opts.tools !== undefined) {
      tools = [...opts.tools];
      if (supervisorToolName && !tools.includes(supervisorToolName)) tools.push(supervisorToolName);
    }

    // With an owning session, the child's own session is a standard pi JSONL
    // written as it runs (pi flushes it at the first reply), so its transcript
    // survives a host crash and resumeDetached() can reopen it.
    const resumeFile = resumed ? record.sessionFile : undefined;
    let staged: ReturnType<typeof stageTranscript> | undefined;
    let memoryOnly = false;
    let sessionManager: SessionManager;
    let session: Awaited<ReturnType<PiSdk['createAgentSession']>>['session'];
    try {
      const guardSetup = () => {
        opts.signal?.throwIfAborted();
        if (!allowed()) throw new Error('Child launch is no longer authorized');
      };
      const runtime = parent ? await parentModelRuntime(parent.modelRegistry) : await modelRuntime();
      guardSetup();

      let model: ReturnType<PiSdk['resolveCliModel']>['model'];
      let thinkingLevel = opts.thinkingLevel;
      if (opts.model !== undefined) {
        const resolved = sdk.resolveCliModel({ cliModel: opts.model, modelRuntime: runtime });
        if (resolved.error || !resolved.model) {
          const error = resolved.error ?? `Unknown model: ${opts.model}`;
          cleanupFailedSetup(error);
          return setupFailure(error);
        }
        model = resolved.model;
        thinkingLevel ??= resolved.thinkingLevel;
      } else if (parent?.model) {
        model = parent.model;
        // Pin it: a resumed run continues on this model, not whatever the parent uses by then.
        if (record.resume) record.resume.model = `${model.provider}/${model.id}`;
      }

      const agentDir = sdk.getAgentDir();
      const settingsManager = sdk.SettingsManager.inMemory();
      const hostResolved = await resolveExtensionSpecs(sdk, hostExtensionPaths, hostCwd, agentDir, settingsManager);
      guardSetup();
      if (hostResolved.error) {
        cleanupFailedSetup(hostResolved.error);
        return setupFailure(hostResolved.error);
      }
      const spawnResolved = await resolveExtensionSpecs(sdk, opts.extensionPaths ?? [], cwd, agentDir, settingsManager);
      guardSetup();
      if (spawnResolved.error) {
        cleanupFailedSetup(spawnResolved.error);
        return setupFailure(spawnResolved.error);
      }
      const extensionPaths = mergeExtensionPaths(hostResolved.paths, spawnResolved.paths);
      const loader = new sdk.DefaultResourceLoader({
        cwd,
        agentDir,
        settingsManager,
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: !opts.includeContextFiles,
        additionalExtensionPaths: extensionPaths,
        extensionFactories: [...childExtensions()].map(([name, factory]) => ({ name, factory, hidden: true })),
        additionalSkillPaths: opts.skillPaths ?? [],
        ...(opts.systemPrompt !== undefined && opts.replaceSystemPrompt ? { systemPrompt: opts.systemPrompt } : {}),
        appendSystemPrompt: [
          ...(opts.systemPrompt !== undefined && !opts.replaceSystemPrompt ? [opts.systemPrompt] : []),
          ...(opts.outputSchema ? [schemaInstructions(opts.outputSchema)] : []),
        ],
      });
      await loader.reload();
      guardSetup();
      const loadError = extensionLoadError(
        typeof loader.getExtensions === 'function' ? loader.getExtensions() : undefined,
        extensionPaths,
      );
      if (loadError) {
        cleanupFailedSetup(loadError);
        return setupFailure(loadError);
      }

      // Check the destination before either forkFrom or the manual branch seed writes.
      const fresh =
        !resumeFile && opts.parentSession !== undefined
          ? sdk.SessionManager.create(cwd, subagentsDir('sessions'), {
              parentSession: path.resolve(opts.parentSession),
            })
          : undefined;
      const useMemory = () => {
        // Retain the admission gate until we supersede any durable queued receipt.
        memoryOnly = true;
        warnStorage('Child transcript directory unavailable; running in memory without automatic resume.');
      };
      if (fresh) {
        try {
          const dir = fresh.getSessionDir();
          fs.mkdirSync(dir, { recursive: true });
          fs.accessSync(dir, fs.constants.W_OK | fs.constants.X_OK);
        } catch {
          useMemory();
        }
      }
      if (resumeFile) {
        if (!record.contract) throw new Error('Saved child has no runtime contract; start a fresh task instead.');
        staged = stageTranscript(resumeFile, warnStorage);
        if (!record.transcriptSha256 || !matchesFileDigest(staged.file, record.transcriptSha256))
          throw new Error('Saved child transcript changed or lacks a checkpoint; recover manually.');
        sessionManager = sdk.SessionManager.open(staged.file);
      } else if (opts.fork) {
        const memoryFork = (error?: unknown) => {
          if (error) {
            const { code, path: failedPath } = error as NodeJS.ErrnoException;
            // A writable preflight does not guarantee that creating the file succeeds.
            // Never hide a failure to read the parent, or an invalid parent transcript.
            if (
              !fresh ||
              !code ||
              !['EACCES', 'EPERM', 'ENOSPC', 'EROFS', 'EDQUOT'].includes(code) ||
              (failedPath && path.resolve(failedPath) === path.resolve(opts.parentSession!))
            )
              throw error;
            useMemory();
          }
          const branch =
            forkSnapshot?.entries ??
            parent?.sessionManager?.getBranch() ??
            (opts.parentSession && fs.existsSync(opts.parentSession)
              ? sdk.SessionManager.open(opts.parentSession).getBranch()
              : undefined);
          if (!branch) throw new Error('fork requested but no parent session is available');
          return sdk.SessionManager.inMemory(cwd, undefined, [...branch]);
        };
        if (memoryOnly) {
          sessionManager = memoryFork();
        } else if (opts.parentSession !== undefined && fs.existsSync(opts.parentSession)) {
          const sessionsDir = subagentsDir('sessions');
          const forkId = randomUUID();
          try {
            sessionManager = sdk.SessionManager.forkFrom(opts.parentSession, cwd, sessionsDir, { id: forkId });
            createdForkFile = sessionManager.getSessionFile();
          } catch (err) {
            // forkFrom creates its destination before copying entries and leaves partial
            // files on disk if a write fails; remove any matching _<forkId>.jsonl file.
            try {
              const dir = sessionsDir ?? sdk.SessionManager.create(cwd).getSessionDir();
              for (const entry of fs.readdirSync(dir)) {
                if (entry.endsWith(`_${forkId}.jsonl`)) {
                  fs.rmSync(path.join(dir, entry), { force: true });
                }
              }
            } catch {
              // best-effort
            }
            sessionManager = memoryFork(err);
          }
          const leafId = forkSnapshot !== undefined ? forkSnapshot.leafId : parent?.sessionManager?.getLeafId();
          if (leafId === null) {
            sessionManager.resetLeaf();
          } else if (leafId && sessionManager.getLeafId() !== leafId && sessionManager.getEntry(leafId)) {
            sessionManager.branch(leafId);
          }
        } else if (forkSnapshot !== undefined || parent?.sessionManager) {
          const branch = forkSnapshot ? forkSnapshot.entries : parent!.sessionManager!.getBranch();
          if (fresh) {
            const sessionsDir = subagentsDir('sessions');
            const seed = fresh;
            if (branch.length === 0) {
              sessionManager = seed;
            } else {
              const dest = seed.getSessionFile();
              const header = seed.getHeader();
              if (!dest || !header) throw new Error('SessionManager.create did not initialize a persisted session');
              const tmp = `${dest}.${randomUUID()}.tmp`;
              const lines = `${[header, ...branch].map((e) => JSON.stringify(e)).join('\n')}\n`;
              try {
                fs.mkdirSync(path.dirname(dest), { recursive: true });
                fs.writeFileSync(tmp, lines, { flag: 'wx' });
                fs.renameSync(tmp, dest);
                createdForkFile = dest;
                sessionManager = sdk.SessionManager.open(dest, sessionsDir);
              } catch (err) {
                try {
                  fs.rmSync(tmp, { force: true });
                } catch {
                  // best-effort
                }
                if (createdForkFile) throw err;
                sessionManager = memoryFork(err);
              }
            }
          } else {
            sessionManager = sdk.SessionManager.inMemory(cwd, undefined, [...branch]);
          }
        } else {
          const error = 'fork requested but no parent session is available';
          cleanupFailedSetup(error);
          return setupFailure(error);
        }
      } else {
        sessionManager = fresh && !memoryOnly ? fresh : sdk.SessionManager.inMemory(cwd);
      }

      ({ session } = await sdk.createAgentSession({
        cwd,
        agentDir,
        modelRuntime: runtime,
        ...(model !== undefined ? { model } : {}),
        ...(thinkingLevel !== undefined ? { thinkingLevel: thinkingLevel as never } : {}),
        ...(tools !== undefined ? { tools } : {}),
        customTools,
        resourceLoader: loader,
        sessionManager,
        settingsManager,
      }));
    } catch (err) {
      // spawn() never rejects: a setup throw settles as a typed crash.
      const error = err instanceof Error ? err.message : String(err);
      staged?.discard();
      cleanupFailedSetup(error);
      return setupFailure(error, opts.signal?.aborted ? 'aborted' : 'crashed');
    }

    let abortReason: string | undefined;
    let pendingAbort: Promise<void> | undefined;
    const abortOnce = (reason: string) => {
      if (abortReason !== undefined) return;
      abortReason = reason;
      pendingAbort = session.abort().catch(() => {
        abortReason = `${reason}; child abort failed`;
      });
    };
    // Host exit (not a cancel) interrupts a durable run: it keeps its worktree and resumes later.
    let interrupted = false;
    const onSignalAbort = () => {
      interrupted = record.resume !== undefined && opts.signal?.reason === HOST_EXIT && abortReason === undefined;
      abortOnce(interrupted ? INTERRUPTED_ERROR : 'Aborted by caller');
    };
    if (opts.signal) {
      if (opts.signal.aborted) onSignalAbort();
      else opts.signal.addEventListener('abort', onSignalAbort, { once: true });
    }
    const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : Infinity;
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            abortOnce(`Timed out after ${timeoutMs}ms`);
          }, timeoutMs)
        : undefined;

    // Stall watchdog: re-armed on every child event, paused while a tool runs.
    const stallMs = opts.stallMs ?? 0;
    let stalled = false;
    let settled = false;
    let toolsRunning = 0;
    let stallTimer: ReturnType<typeof setTimeout> | undefined;
    const armStall = () => {
      if (stallMs <= 0 || settled || abortReason !== undefined) return;
      clearTimeout(stallTimer);
      stallTimer =
        toolsRunning > 0
          ? undefined
          : setTimeout(() => {
              // Already aborting for another reason (timeout, caller): not a stall.
              if (abortReason !== undefined) return;
              stalled = true;
              abortOnce(`Stalled: no output for ${stallMs}ms`);
            }, stallMs);
    };
    armStall();

    const previousEntries = opts.parentSession ? sessionManager.getEntryCount() : 0;
    let turnCount = 0;
    let toolCallCount = 0;
    let responseStarted = false;
    const executedTools = new Set<string>();
    const transcript: TranscriptEntry[] = [];
    // Collected from message_end (not sliced from session.messages) so auto-compaction
    // shrinking session.messages mid-run never drops a forked child's own replies.
    const ownMessages: any[] = [];
    const liveUsage: SpawnUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
    // From message_end, not session.messages, so a resumed run doesn't count its first attempt again.
    const modelUsage = new Map<string, UsageRecord>();
    const usageNote = opts.agent ? `${namespace}: ${opts.agent}` : namespace;
    let rejected: string | undefined;
    const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
      // Pi emits turn_start before prepareRequest admits the staged transcript.
      if (rejected || (staged && event.type !== 'turn_start')) return;
      // Typed narrowing: a pi event rename fails the build here instead of
      // silently disabling budget enforcement.
      switch (event.type) {
        case 'turn_start': {
          turnCount++;
          transcript.push({ kind: 'turn', label: `turn ${turnCount}` });
          if (opts.maxTurns !== undefined && turnCount > opts.maxTurns) {
            abortOnce(`Turn budget exceeded (${opts.maxTurns})`);
          }
          break;
        }
        case 'tool_execution_end': {
          toolsRunning = Math.max(0, toolsRunning - 1);
          break;
        }
        case 'tool_execution_start': {
          toolsRunning++;
          toolCallCount++;
          const toolName =
            typeof (event as { toolName?: unknown }).toolName === 'string'
              ? ((event as { toolName?: string }).toolName as string)
              : 'tool';
          executedTools.add(toolName);
          transcript.push({ kind: 'tool', label: toolName });
          if (opts.maxToolCalls !== undefined && toolCallCount > opts.maxToolCalls) {
            abortOnce(`Tool-call budget exceeded (${opts.maxToolCalls})`);
          }
          break;
        }
        case 'message_start': {
          if (event.message.role === 'assistant' && !responseStarted) {
            responseStarted = true;
            try {
              opts.onResponseStart?.();
            } catch {
              // Progress observers must never fail the child run.
            }
          }
          break;
        }
        case 'message_end': {
          ownMessages.push(event.message);
          addMessageUsage(liveUsage, event.message);
          addModelUsage(modelUsage, 'subagent', usageNote, event.message);
          if (event.message.role === 'assistant') {
            record.usage = { ...liveUsage };
            // A tool can run before the SDK persists its call or result.
            record.awaitingFirstReply = undefined;
            record.transcriptSha256 = undefined;
            if (record.storage && opts.parentSession) record.storage.transcript = 'unavailable';
            if (opts.parentSession !== undefined) record.sessionFile ??= sessionManager.getSessionFile();
            persist(record);
            try {
              opts.onUsage?.({ ...liveUsage });
            } catch {
              // Progress observers must never fail the child run.
            }
          }
          break;
        }
      }
      if (transcript.length > MAX_TRANSCRIPT_ENTRIES) transcript.splice(0, transcript.length - MAX_TRANSCRIPT_ENTRIES);
      // Mirror onto the record so /fleet can show live activity mid-run
      // (transcript/usage otherwise only exist after settle).
      record.transcript = [...transcript];
      armStall();
    });

    // Pi may still be in prompt/auth preflight when abort() sees an idle agent.
    // Guard the actual request after extension loadout and prompt hooks have run.
    const checkAbort = (signal?: AbortSignal) => {
      if (abortReason) throw new Error(abortReason);
      signal?.throwIfAborted();
    };
    const builtinActive = (name: string) =>
      session.getActiveToolNames().includes(name) &&
      session.getAllTools().some((t) => t.name === name && t.sourceInfo.source === 'builtin');
    // _prepareRun can otherwise compact saved context before the contract check.
    const restoreCompaction = staged && session.autoCompactionEnabled;
    if (restoreCompaction) session.setAutoCompactionEnabled(false);
    const checkAdmission = () => {
      if (!allowed()) return 'Child launch is no longer authorized';
      if (record.worktree && !verifyWorktree(record.worktree))
        return 'Child isolated checkout identity or Git registration changed.';
    };
    const beforeToolCall = session.agent.beforeToolCall;
    session.agent.beforeToolCall = async (context, signal) => {
      rejected ??= checkAdmission();
      if (rejected) return { block: true, reason: rejected };
      // Never execute against a stale restart-from-prompt or earlier turn receipt.
      if (persistedResumable.has(record) && (record.awaitingFirstReply || record.storage?.report !== 'saved'))
        return { block: true, reason: 'Cannot persist child reply before tool execution' };
      const decision = await beforeToolCall?.(context, signal);
      rejected ??= checkAdmission();
      return rejected ? { block: true, reason: rejected } : decision;
    };
    const prepare = session.agent.prepareRequest;
    let firstRequest = true;
    session.agent.prepareRequest = async (request, signal) => {
      checkAbort(signal);
      if (rejected) throw new Error(rejected);
      const prepared = await prepare?.(request, signal);
      checkAbort(signal);
      rejected = checkAdmission();
      if (rejected) throw new Error(rejected);
      if (
        opts.builtinReadersOnly &&
        session
          .getActiveToolNames()
          .some((name) => !['read', 'grep', 'find', 'ls'].includes(name) || !builtinActive(name))
      ) {
        rejected = 'Read-only dispatch requires the original built-in readers.';
        throw new Error(rejected);
      }
      if (record.resume && firstRequest) {
        try {
          const contract = childContract(session);
          const previous = record.contract;
          if (previous) {
            const changed = (Object.keys(contract) as (keyof ChildContract)[]).filter(
              (k) => contract[k] !== previous[k],
            );
            if (changed.length) throw new Error(`Child configuration changed: ${changed.join(', ')}`);
          }
          // Publish the non-retryable state before changing the old transcript or sending a request.
          const priorCheck = record.verification;
          const priorSpec = record.resume;
          if (memoryOnly) record.resume = undefined;
          record.contract = contract;
          if (record.resume && !resumeFile) record.awaitingFirstReply = true;
          if (record.storage && staged) record.storage.transcript = 'unavailable';
          record.interrupted = undefined;
          record.verification = undefined;
          persist(record);
          try {
            if (persistedResumable.has(record) && record.storage?.report !== 'saved')
              throw new Error('Cannot persist durable child admission');
            if (staged) {
              record.transcriptSha256 = staged.accept(sessionManager, record.transcriptSha256!);
              staged = undefined;
              refreshTranscript(record);
              persist(record);
              if (record.storage?.transcript !== 'saved' || (artifactsDir && record.storage?.report !== 'saved'))
                throw new Error('Cannot persist resumed transcript checkpoint');
            }
          } catch (error) {
            if (resumed) {
              record.interrupted = true;
              record.contract = previous;
              record.verification = priorCheck;
              record.resume = priorSpec;
            }
            throw error;
          }
          if (restoreCompaction) session.setAutoCompactionEnabled(true);
        } catch (error) {
          rejected = error instanceof Error ? error.message : String(error);
          throw error;
        }
      }
      if (!firstRequest && record.resume && record.sessionFile) {
        // Record what should have flushed, not what happens to be on disk.
        record.transcriptSha256 = transcriptCheckpoint(sessionManager, previousEntries, ownMessages);
        refreshTranscript(record);
        persist(record);
      }
      firstRequest = false;
      return prepared ?? undefined;
    };
    const transform = session.agent.transformContext;
    session.agent.transformContext = async (messages, signal) => {
      checkAbort(signal);
      const result = transform ? await transform(messages, signal) : messages;
      checkAbort(signal);
      return result;
    };
    let promptError: unknown;
    let prompted = false;
    try {
      // session.abort() is a no-op on an idle session, so a child aborted
      // before it started (stopped while queued) must not prompt at all.
      if (abortReason === undefined) {
        if (!allowed()) {
          rejected = 'Child launch is no longer authorized';
          throw new Error(rejected);
        }
        prompted = true;
        await session.prompt(resumeFile ? RESUME_PROMPT : opts.prompt);
      }
      // A non-empty answer that fails the schema gets corrected in-session
      // (the context is already cached) instead of failing the run outright.
      for (let attempt = 1; opts.outputSchema && attempt < SCHEMA_ATTEMPTS && abortReason === undefined; attempt++) {
        const candidateMessages = opts.fork ? ownMessages : (session.messages as readonly any[]);
        const last = candidateMessages.at(-1);
        // A provider error or abort isn't a schema problem; don't re-prompt into it.
        if (childSessionError(session)) break;
        if (last?.role === 'assistant' && (last.stopReason === 'error' || last.stopReason === 'aborted')) break;
        const text = lastAssistantText(candidateMessages);
        if (!text) break;
        const candidate = structuredOutput(opts.outputSchema, text);
        if (candidate.ok) break;
        await session.prompt(
          `Your final message must be only JSON that validates against the required schema. Problem: ${candidate.error}. Reply with only the corrected JSON.`,
        );
      }
    } catch (err) {
      promptError = err;
    } finally {
      if (timer) clearTimeout(timer);
      settled = true;
      clearTimeout(stallTimer);
      opts.signal?.removeEventListener('abort', onSignalAbort);
    }

    await pendingAbort;
    const dispose = () => {
      try {
        unsubscribe();
        session.dispose();
      } catch {
        warnStorage('Child session disposal failed. Check retained resources.');
      } finally {
        staged?.discard();
      }
    };
    if (firstRequest && (rejected || (resumed && !abortReason))) {
      dispose();
      const error =
        rejected ??
        abortReason ??
        (promptError instanceof Error ? promptError.message : String(promptError ?? 'Resume ended before inference'));
      cleanupFailedSetup(error);
      return setupFailure(error, abortReason ? 'aborted' : 'crashed');
    }
    const messages = session.messages as readonly any[];
    const text = lastAssistantText(opts.fork || resumed ? ownMessages : messages);
    const usage = opts.fork || resumed ? { ...liveUsage } : sumUsage(messages);
    const stateError = childSessionError(session);
    if (rejected) promptError = new Error(rejected);
    const structured =
      opts.outputSchema && text && !abortReason && !promptError ? structuredOutput(opts.outputSchema, text) : undefined;
    const canCheck =
      !firstRequest &&
      check &&
      !abortReason &&
      !promptError &&
      !stateError &&
      text &&
      structured?.ok !== false &&
      builtinActive('bash');
    dispose();
    // If a forked child never prompted (e.g. aborted before prompt()), drop the
    // untouched fork file so neither cancels nor pre-prompt interrupts leave an
    // unused copy of the parent (an interrupted run restarts from opts.prompt instead).
    if (createdForkFile && firstRequest) {
      try {
        fs.rmSync(createdForkFile, { force: true });
      } catch {
        // best-effort
      }
    }
    // Capture partial work even when the worker fails. Never run a check against
    // a failed worker or use its prose as verification evidence.
    if (record.worktree && record.storage) {
      const wt = record.worktree;
      record.storage.patch = 'unavailable';
      wt.patchPath = undefined;
      wt.changedFiles = undefined;
      record.verification = undefined;
      if (artifactsDir && wt.baseCommit && wt.identity && allowed()) {
        const patchPath = path.join(artifactsDir, namespace, `${runId}.patch`);
        if (canCheck) {
          record.verificationPending = true;
          persist(record);
        }
        const handoff = await captureVerifiedHandoff(
          { path: wt.path, baseCommit: wt.baseCommit, identity: wt.identity },
          patchPath,
          canCheck && check && record.storage.report === 'saved'
            ? { ...check, deadline, ...(opts.signal ? { signal: opts.signal } : {}) }
            : undefined,
          allowed,
        );
        // A command can start jobs outside its own process group. A forced
        // stop is not proof that another writer can reuse this checkout.
        if (handoff.verification.outcome === 'cancelled' || handoff.verification.outcome === 'timed-out') {
          record.resume = undefined;
          record.verificationPending = true;
        } else {
          record.verificationPending = undefined;
        }
        if (!handoff.error) {
          wt.patchPath = handoff.patchPath ?? undefined;
          wt.changedFiles = handoff.changedFiles;
          record.storage.patch = handoff.patchPath ? 'saved' : 'empty';
        }
        if (opts.verification) {
          if (canCheck && Date.now() >= deadline && !opts.signal?.aborted) {
            abortReason = `Timed out after ${timeoutMs}ms`;
            handoff.verification.verdict = 'unverified';
          }
          // Keep only the name, never the user-configured shell source, in public artifacts.
          const { command: _command, ...evidence } = handoff.verification;
          record.verification = { ...evidence, command: opts.verification };
        }
      }
      if (opts.signal?.aborted && !abortReason) {
        interrupted = record.resume !== undefined && opts.signal.reason === HOST_EXIT;
        abortReason = record.verificationPending
          ? 'Verification interrupted. Check for running processes and recover the checkout manually.'
          : interrupted
            ? INTERRUPTED_ERROR
            : 'Aborted by caller';
      }
      if (
        opts.signal?.aborted &&
        !interrupted &&
        !record.verificationPending &&
        allowed() &&
        (!artifactsDir || record.storage.patch === 'empty') &&
        removeCleanWorktree(wt)
      ) {
        record.worktree = undefined;
      }
    }

    const durationMs = Date.now() - startedAt;
    record.endedAt = Date.now();
    record.usage = usage;
    if (transcript.length > 0) record.transcript = [...transcript];

    // A missing saved path is evidence of lost history, not a fresh launch.
    const sessionFile = opts.parentSession !== undefined ? sessionManager.getSessionFile() : undefined;
    record.sessionFile = resumeFile ?? (sessionFile && fs.existsSync(sessionFile) ? sessionFile : undefined);
    if (record.storage && opts.parentSession) {
      if (!staged && prompted) {
        const expected = transcriptCheckpoint(sessionManager, previousEntries, ownMessages);
        record.transcriptSha256 =
          expected && record.sessionFile && matchesFileDigest(record.sessionFile, expected) ? expected : undefined;
      }
      record.storage.transcript = record.transcriptSha256 ? 'saved' : 'unavailable';
      if (staged) refreshTranscript(record);
      if (interrupted && record.awaitingFirstReply && !resumeFile && executedTools.size === 0) {
        // There is no completed reply or side effect to continue from.
        record.sessionFile = undefined;
        record.transcriptSha256 = undefined;
        record.storage.transcript = 'unavailable';
      } else if (record.storage.transcript !== 'saved' && interrupted && (!firstRequest || resumeFile)) {
        // An incomplete transcript cannot tell us which tools already ran.
        record.resume = undefined;
        interrupted = false;
        abortReason = 'Interrupted; transcript incomplete. Inspect the run before retrying.';
      }
    }

    const finish = (result: SpawnResult): SpawnResult => {
      if (result.ok) {
        record.status = 'completed';
      } else {
        if (executedTools.size > 0 && result.executedTools === undefined) {
          result = { ...result, executedTools: [...executedTools] };
        }
        record.status = result.kind === 'aborted' ? 'aborted' : 'failed';
        record.error = result.error;
      }
      record.interrupted = interrupted || undefined;
      persist(record, result.text);
      for (const usage of modelUsage.values()) {
        try {
          options.appendUsage?.(usage);
        } catch {
          // shortcut: a run that settles after its session was replaced (stale pi) goes unrecorded.
        }
      }
      return {
        ...result,
        ...(record.storage && { storage: record.storage }),
        ...(record.verification && { verification: record.verification }),
      };
    };

    if (abortReason !== undefined) {
      return finish({
        ok: false,
        runId,
        kind: stalled ? 'stalled' : 'aborted',
        error: abortReason,
        text,
        usage,
        durationMs,
      });
    }
    if (!promptError && stateError && text) promptError = new Error(stateError);
    if (promptError) {
      return finish({
        ok: false,
        runId,
        kind: 'crashed',
        error: promptError instanceof Error ? promptError.message : String(promptError),
        text,
        usage,
        durationMs,
      });
    }
    if (!text) {
      return finish({
        ok: false,
        runId,
        kind: 'empty',
        error: stateError ? `Child produced no output (session error: ${stateError})` : 'Child produced no output',
        text: '',
        usage,
        durationMs,
      });
    }
    if (structured && !structured.ok) {
      return finish({ ok: false, runId, kind: 'schema_invalid', error: structured.error, text, usage, durationMs });
    }
    if (check && record.verification?.verdict !== 'same-patch') {
      const v = record.verification;
      return finish({
        ok: false,
        runId,
        kind: 'verification_failed',
        text,
        usage,
        durationMs,
        error: `Verification ${v?.outcome ?? 'not-run'}; export ${v?.verdict ?? 'unverified'}`,
      });
    }
    if (structured) return finish({ ok: true, runId, text, data: structured.data, usage, durationMs });
    return finish({ ok: true, runId, text, usage, durationMs });
  }

  return {
    namespace,
    spawn,
    spawnDetached,
    resumeDetached,
    listRuns: () => runs.map((r) => ({ ...r })),
    activeCount: localSlots.active,
  };
}
