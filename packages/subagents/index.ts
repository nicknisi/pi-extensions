/**
 * First-party subagent dispatch + fleet for pi.
 *
 * `dispatch` — model-facing fan-out: run N focused child agents in parallel
 *   with per-task tool allowlists, models, and prompts; typed results
 *   aggregate back. Children are hermetic in-process sessions spawned through
 *   @nicknisi/pi-shared's runtime — no pi-subagents dependency, and children
 *   cannot themselves spawn. Live progress streams via renderCall/renderResult
 *   (✓/✗ rows, └─ sub-lines, spinner), matching llm-council's vocabulary.
 * `fleet` (tool) / `/fleet` (command) — inspect live and persisted runs,
 *   including background ones. Run records persist to
 *   <agentDir>/subagent-runs/<namespace>/<runId>.json (or $PI_SUBAGENTS_DIR/runs/…), so runs from other
 *   extensions using the shared runtime show up here too. In TUI mode `/fleet`
 *   opens an interactive overlay (searchable list → run detail); otherwise it
 *   falls back to a plain-text transcript entry.
 * Background dispatches surface in a one-line widget above the editor while
 *   any are in flight.
 */

import { createHash } from 'node:crypto';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  ExtensionUIContext,
  KeybindingHints,
  Theme,
} from '@earendil-works/pi-coding-agent';
import * as piSdk from '@earendil-works/pi-coding-agent';
import { getAgentDir, getSelectListTheme } from '@earendil-works/pi-coding-agent';
import {
  Key,
  matchesKey,
  SelectList,
  Text,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
  type Focusable,
  type SelectItem,
  type TUI,
} from '@earendil-works/pi-tui';
import {
  bindPiSdk,
  createSubagentRuntime,
  compareHandoff,
  subagentsDir,
  readRunArtifacts,
  sweepRunArtifactsOnce,
  sanitizeTerminalLabel,
  parseAmpDispatch,
  parseUnifiedDiff,
  type ParsedPatch,
  type RunArtifact,
  type SpawnOptions,
  type SpawnResult,
  type SubagentRuntime,
  type SpawnUsage,
  declareUnlessSearchable,
  HOST_EXIT,
  THINKING_LEVELS,
  type ThinkingLevel,
} from '@nicknisi/pi-shared';
import { SearchableSelectList } from './searchable-select-list.js';
import { Type } from 'typebox';
import { backgroundNotice, MAX_TASK_OUTPUT_CHARS, runEvidence } from './background.js';
import { mergeFleet, scopeFleetRuns, type FleetScope } from './fleet.js';
import { createCachedArtifactReader } from './artifact-cache.js';
import { DEFAULT_TOOLS, findLastDispatch, planDispatch, wantsTreeMutation } from './dispatch-plan.js';
import { acquireVerifier, acquireWriter, checkout, withWriters } from './checkout-barrier.js';
import {
  buildHunkPatch,
  loadPatchState,
  mapLimit,
  recordPatchDecision,
  selectPendingPatches,
  type PatchFileRef,
  type PatchState,
} from './patch-staging.js';
import {
  applyProfile,
  discoverProfiles,
  profileSearchDirs,
  resolveProfileSkills,
  type AgentProfile,
  type DiscoveredProfiles,
} from './profiles.js';

export type { AgentProfile } from './profiles.js';

export interface SubagentsOptions {
  /**
   * Extra profile directories, searched after the project (`.pi/agents/`) and
   * user (`<agentDir>/agents/`) dirs — the hook for a distribution's bundled
   * default personas.
   */
  profileDirs?: string[];
  /**
   * Host-configured extension files loaded into every child spawned or resumed
   * by this extension (dispatch, `&`, `/again`, and `session_start` resume).
   * A function is called fresh for each child; if it throws, that child does
   * not start.
   */
  extensionPaths?: string[] | (() => string[]);
}

// Resolved at use: PI_SUBAGENTS_DIR (see @nicknisi/pi-shared) relocates every runtime write.
const artifactsRoot = () => subagentsDir('runs') ?? path.join(getAgentDir(), 'subagent-runs');
const patchesStateDir = () => subagentsDir('patches') ?? path.join(getAgentDir(), 'subagent-patches');
const STATUS_KEY = 'subagents';
const INLINE_WIDGET_KEY = 'subagents-inline';
/** Toggle the fleet radar overlay. Rebind via ~/.pi/agent/keybindings.json. */
const RADAR_SHORTCUT = 'alt+ctrl+f';
const STATUS_INTERVAL = 2000;
const MAX_TASKS = 8;
const MAX_FLEET_LIST = 20;
/** How long session_shutdown waits for aborted runs to settle before letting pi exit. */
const SHUTDOWN_SETTLE_MS = 5000;

// ── Render vocabulary (mirrors llm-council's defaults) ───────────────────

const SPINNER_CHARS = ['·', '✢', '✳', '✶', '✻', '✽'];
const SPINNER_FRAMES = [...SPINNER_CHARS, ...[...SPINNER_CHARS].reverse()];
const SPINNER_INTERVAL = 80;
const BRANCH_PREFIX = '└─';
const TREE_INDENT = '   '; // visibleWidth('└─') + 1
const EXPANDED_PREVIEW_LINES = 8;
const BG_WIDGET_KEY = 'subagents-bg';

interface TaskSpec {
  task: string;
  agent?: string | undefined;
  profile?: string | undefined;
  model?: string | undefined;
  thinking?: ThinkingLevel | undefined;
  tools?: string[] | undefined;
  systemPrompt?: string | undefined;
  background?: boolean | undefined;
  allowTreeMutation?: boolean | undefined;
  freshVerifier?: boolean | undefined;
  verification?: string | undefined;
  worktree?: boolean | undefined;
  fork?: boolean | undefined;
  projectProfile?: boolean;
  projectSkills?: boolean;
  /** Resolved by profile merging — not part of the tool schema. */
  skillPaths?: string[] | undefined;
  replaceSystemPrompt?: boolean | undefined;
}

type TaskStatus = 'pending' | 'working' | 'done' | 'error' | 'background';

type TaskProgress = {
  label: string;
  model?: string | undefined;
  status: TaskStatus;
  startedAt?: number | undefined;
  doneAt?: number | undefined;
  error?: string | undefined;
  text?: string | undefined;
  tokens?: SpawnUsage | undefined;
  evidence?: string;
  runId?: string | undefined;
};

type DispatchDetails = {
  tasks: TaskProgress[];
  settled: boolean;
};

// The runtime copies serializable options into resume. Keep scheduling metadata
// there without changing the shared SDK or inferring intent from a role label.
type ManagedOptions = SpawnOptions & {
  allowTreeMutation?: boolean;
  freshVerifier?: boolean;
  projectProfile?: boolean;
  projectSkills?: boolean;
};

function hasToolConsent(opts: ManagedOptions): boolean {
  if (opts.worktree === true) return true;
  if (opts.worktree !== undefined && opts.worktree !== false) return false;
  // Missing tools on a legacy resume mean SDK defaults, not our read-only list.
  if (!Array.isArray(opts.tools) || opts.tools.some((tool) => typeof tool !== 'string')) return false;
  return !wantsTreeMutation(opts) || (opts.allowTreeMutation === true && opts.freshVerifier !== true);
}

function toSpawnOptions(spec: TaskSpec, cwd: string, parentSession: string | undefined): ManagedOptions {
  const opts: ManagedOptions = {
    prompt: spec.task,
    tools: spec.tools ?? DEFAULT_TOOLS,
    cwd,
  };
  if (spec.agent) opts.agent = spec.agent;
  if (spec.model) opts.model = spec.model;
  if (spec.thinking) opts.thinkingLevel = spec.thinking;
  if (spec.systemPrompt) opts.systemPrompt = spec.systemPrompt;
  if (spec.replaceSystemPrompt) opts.replaceSystemPrompt = true;
  if (spec.skillPaths?.length) {
    opts.skillPaths = spec.skillPaths;
    // Older projectProfile: false only attested to the profile file, not its skills.
    opts.projectSkills = spec.projectSkills !== false;
  }
  if (spec.worktree) opts.worktree = true;
  else if (wantsTreeMutation(spec)) {
    if (spec.allowTreeMutation === true) opts.allowTreeMutation = true;
  } else {
    opts.builtinReadersOnly = true;
    if (spec.freshVerifier === true) opts.freshVerifier = true;
  }
  // Persist negative provenance too, so a user persona is distinct from a legacy unknown.
  opts.projectProfile = spec.projectProfile === true;
  if (spec.verification !== undefined) opts.verification = spec.verification;
  if (spec.fork) opts.fork = true;
  if (parentSession) opts.parentSession = parentSession;
  return opts;
}

// ── Profiles ─────────────────────────────────────────────────────────────────

/** Skill name -> SKILL.md path, from the parent session's discovered catalog. */
function skillRegistry(pi: ExtensionAPI) {
  const paths = new Map<string, string>();
  const projectPaths = new Set<string>();
  for (const cmd of pi.getCommands()) {
    if (cmd.source !== 'skill') continue;
    const name = cmd.name.startsWith('skill:') ? cmd.name.slice('skill:'.length) : cmd.name;
    const skillPath = cmd.sourceInfo?.path;
    if (!skillPath) continue;
    if (!paths.has(name)) paths.set(name, skillPath);
    if (cmd.sourceInfo.scope === 'project') projectPaths.add(skillPath);
  }
  return { paths, projectPaths };
}

// Relative profile entries and symlinks can also lead into the checkout.
function projectSkill(file: string, cwd: string): boolean {
  const inside = (root: string, target: string) => {
    const rel = path.relative(root, target);
    return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  };
  if (!path.isAbsolute(file)) return true;
  try {
    const target = fs.realpathSync(file);
    const root = checkout(cwd);
    if (!inside(cwd, file) && !inside(root, target)) return false;
    // Home can itself be the working directory. Only exempt user skill
    // roots, and check the destination too in case the skill was relinked.
    const home = fs.realpathSync(os.homedir());
    if (fs.realpathSync(cwd) !== home) return true;
    return ![path.join(getAgentDir(), 'skills'), path.join(os.homedir(), '.agents', 'skills')].some((skills) => {
      const canonical = path.resolve(home, path.relative(os.homedir(), skills));
      return (inside(skills, file) || inside(canonical, file)) && inside(canonical, target);
    });
  } catch {
    return true; // Cannot establish non-project provenance.
  }
}

// Recheck the path at admission too: a user skill may have been retargeted while queued.
function needsSkillTrust(spec: Pick<TaskSpec, 'skillPaths' | 'projectSkills'>, cwd: string | undefined) {
  if (!spec.skillPaths?.length) return false;
  return spec.projectSkills !== false || !cwd || spec.skillPaths.some((file) => projectSkill(file, cwd));
}

/**
 * Rescan profile dirs (cheap: a few readdirs) so edits apply without a restart.
 * Filter before discovery: untrusted files cannot shadow profiles or leak diagnostics.
 */
function loadProfiles(ctx: ExtensionContext | undefined, extraDirs: string[]): DiscoveredProfiles {
  const projectCwd = ctx?.isProjectTrusted?.() === true ? ctx.cwd : undefined;
  return discoverProfiles(profileSearchDirs(projectCwd, getAgentDir(), extraDirs));
}

type ProfileMerge =
  | { ok: true; spec: TaskSpec; missingSkills: string[]; profile: AgentProfile }
  | { ok: false; error: string };

/** Strict profile resolution + merge: unknown profile names fail loudly. */
function mergeProfile(
  spec: TaskSpec,
  discovered: DiscoveredProfiles,
  registry: ReturnType<typeof skillRegistry>,
  cwd: string,
): ProfileMerge {
  const profile = discovered.profiles.get(spec.profile!);
  if (!profile) {
    const known = [...discovered.profiles.keys()];
    const knownText = known.length > 0 ? `Known profiles: ${known.join(', ')}.` : 'No profiles are defined.';
    const parseErrors =
      discovered.errors.length > 0 ? ` Unloadable profile files: ${discovered.errors.join('; ')}` : '';
    return { ok: false, error: `unknown profile '${spec.profile}'. ${knownText}${parseErrors}` };
  }
  const { skillPaths, missing } = resolveProfileSkills(profile, registry.paths);
  const merged = applyProfile(spec, profile, skillPaths);
  if (skillPaths.length)
    merged.projectSkills = skillPaths.some((file) => registry.projectPaths.has(file) || projectSkill(file, cwd));
  if (profile.scope === 'project' || merged.projectSkills) merged.projectProfile = true;
  return { ok: true, spec: merged, missingSkills: missing, profile };
}

function profileCatalogLine(profiles: Map<string, AgentProfile>): string {
  if (profiles.size === 0) return '';
  const items = [...profiles.values()].map((p) => `${p.name} (${short(p.description, 60)})`);
  return ` Available profiles: ${items.join('; ')}.`;
}

function short(text: string, max: number): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length <= max ? oneLine : `${oneLine.slice(0, max - 1)}…`;
}

function formatTokenCount(usage: { totalTokens: number } | undefined): string {
  if (!usage) return '';
  const k = usage.totalTokens / 1000;
  return `${k >= 10 ? Math.round(k) : k.toFixed(1)}k tok`;
}

function formatTokens(usage: { totalTokens: number } | undefined): string {
  const count = formatTokenCount(usage);
  return count ? `, ${count}` : '';
}

function formatSeconds(startedAt: number, endedAt?: number): string {
  const end = endedAt ?? Date.now();
  return `${((end - startedAt) / 1000).toFixed(1)}s`;
}

function relativeTime(timestamp: number): string {
  const seconds = Math.max(0, Math.round((Date.now() - timestamp) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

function formatWorktree({ worktree, storage, endedAt }: RunArtifact): string | undefined {
  if (!worktree) return undefined;
  const label = `worktree: ${worktree.path}`;
  if (worktree.patchPath && (storage === undefined || storage?.patch === 'saved'))
    return `${label} · patch: ${worktree.patchPath} (${worktree.changedFiles ?? 0} files)`;
  if (storage?.patch === 'empty' || (storage === undefined && worktree.changedFiles === 0))
    return `${label} · no changes`;
  return `${label} · export ${storage?.patch === 'unavailable' || endedAt ? 'unavailable' : 'pending'}`;
}

function formatRunLine(run: RunArtifact): string {
  const bits = [
    run.interrupted ? 'interrupted' : run.status,
    formatSeconds(run.startedAt, run.endedAt) + (run.endedAt ? '' : '…'),
  ];
  if (run.endedAt && runEvidence(run)) bits.push(runEvidence(run));
  const tokens = formatTokens(run.usage);
  return `- ${run.runId.slice(0, 8)} [${run.namespace}]${run.agent ? ` ${run.agent}` : ''} — ${bits.join(', ')}${tokens} · ${short(run.promptPreview ?? '', 60)}`;
}

const readArtifactsCached = createCachedArtifactReader();

function collectFleet(live: RunArtifact[], prefix?: string, recovery = false): RunArtifact[] {
  const root = artifactsRoot();
  const stored = prefix ? readRunArtifacts(root, { prefix, recovery }) : readArtifactsCached(root);
  const lookup = prefix && recovery ? { root, prefix } : undefined;
  const runs = mergeFleet([...reservations.values(), ...stored], live, lookup);
  return (prefix ? runs.filter((run) => run.runId.startsWith(prefix)) : runs).map((run) => {
    // A checkout reservation is already cancellable, before the runtime starts.
    if (run.interrupted && cancellables.has(run.runId))
      return {
        ...run,
        status: run.status === 'running' ? 'running' : 'queued',
        endedAt: undefined,
        interrupted: undefined,
      };
    return run;
  });
}

function collectFleetForScope(
  runtime: SubagentRuntime,
  scope: FleetScope,
  parentSession: string | undefined,
): RunArtifact[] {
  return scopeFleetRuns(collectFleet(runtime.listRuns() as RunArtifact[]), scope, parentSession);
}

function postText(pi: ExtensionAPI, text: string) {
  pi.sendMessage({
    customType: 'subagents:fleet',
    content: text,
    display: true,
    details: { kind: 'subagents-fleet' },
  });
}

function toolResult(text: string, details: Record<string, unknown> = {}) {
  return { content: [{ type: 'text' as const, text }], details };
}

// ── Dispatch tree rendering ──────────────────────────────────────────────

function makeText(lastComponent: unknown, text: string): Text {
  const comp = lastComponent instanceof Text ? lastComponent : new Text('', 0, 0);
  comp.setText(text);
  return comp;
}

function indentLine(text: string): string {
  return `${TREE_INDENT}${text}`;
}

function branchLine(text: string, theme: Theme): string {
  return `${theme.fg('dim', BRANCH_PREFIX)} ${text}`;
}

function expandHint(theme: Theme, keyText: KeybindingHints['keyText']): string {
  const key = keyText('app.tools.expand');
  return key ? theme.fg('dim', ` • ${key} to expand`) : '';
}

function dispatchHeader(summary: string, theme: Theme, dot?: string): string {
  const prefix = dot ?? `${theme.fg('success', '✓')} `;
  return `${prefix}${theme.fg('toolTitle', theme.bold('Dispatch'))} ${theme.fg('dim', summary)}`;
}

function taskIcon(status: TaskStatus, theme: Theme, frame: number): string {
  switch (status) {
    case 'done':
      return theme.fg('success', '✓');
    case 'error':
      return theme.fg('error', '✗');
    case 'working':
      return theme.fg('muted', SPINNER_FRAMES[frame % SPINNER_FRAMES.length]!);
    case 'background':
      return theme.fg('accent', '◦');
    default:
      return theme.fg('muted', '↪');
  }
}

function taskSubLine(task: TaskProgress, theme: Theme): string {
  const elapsed = task.startedAt ? theme.fg('dim', ` (${formatSeconds(task.startedAt, task.doneAt)})`) : '';
  switch (task.status) {
    case 'done':
      return `${theme.fg('success', 'done')}${elapsed}${theme.fg('dim', formatTokens(task.tokens))}`;
    case 'error':
      return `${theme.fg('error', short(task.error ?? 'failed', 60))}${elapsed}`;
    case 'working': {
      const tokens = formatTokenCount(task.tokens);
      return theme.fg('dim', `working…${tokens ? ` · ${tokens}` : ''}`);
    }
    case 'background':
      return theme.fg('dim', `launched · run ${task.runId?.slice(0, 8) ?? '?'}`);
    default:
      return theme.fg('dim', 'waiting');
  }
}

function renderTaskTree(tasks: TaskProgress[], theme: Theme, frame: number): string[] {
  const lines: string[] = [];
  for (let i = 0; i < tasks.length; i++) {
    const task = tasks[i]!;
    const model = task.model ? ` ${theme.fg('dim', task.model)}` : '';
    lines.push(indentLine(`${taskIcon(task.status, theme, frame)} ${theme.fg('accent', task.label)}${model}`));
    lines.push(indentLine(branchLine(taskSubLine(task, theme), theme)));
    if (task.evidence) lines.push(indentLine(theme.fg('muted', sanitizeTerminalLabel(task.evidence))));
    if (i < tasks.length - 1) lines.push('');
  }
  return lines;
}

/** Expanded view: settled rows plus a short output preview per task. */
function createExpandedDispatchView(tasks: TaskProgress[], theme: Theme) {
  let cachedWidth: number | undefined;
  let cachedLines: string[] | undefined;
  return {
    render(width: number): string[] {
      if (cachedLines && cachedWidth === width) return cachedLines;
      const contentWidth = Math.max(1, width - TREE_INDENT.length * 2);
      const lines: string[] = [''];
      for (const task of tasks) {
        const model = task.model ? ` ${theme.fg('dim', task.model)}` : '';
        lines.push(indentLine(`${taskIcon(task.status, theme, 0)} ${theme.fg('accent', task.label)}${model}`));
        lines.push(indentLine(branchLine(taskSubLine(task, theme), theme)));
        if (task.evidence) lines.push(indentLine(theme.fg('muted', sanitizeTerminalLabel(task.evidence))));
        if (task.status === 'error' && task.error) {
          lines.push(indentLine(indentLine(theme.fg('error', short(task.error, 200)))));
        }
        const body = task.text?.trim();
        if (body) {
          const bodyLines = body.split('\n');
          for (const raw of bodyLines.slice(0, EXPANDED_PREVIEW_LINES)) {
            lines.push(indentLine(indentLine(truncateToWidth(sanitizeTerminalLabel(raw), contentWidth, '…'))));
          }
          if (bodyLines.length > EXPANDED_PREVIEW_LINES) {
            lines.push(
              indentLine(indentLine(theme.fg('dim', `… ${bodyLines.length - EXPANDED_PREVIEW_LINES} more lines`))),
            );
          }
        }
        lines.push('');
      }
      cachedWidth = width;
      cachedLines = lines;
      return lines;
    },
    invalidate() {
      cachedWidth = undefined;
      cachedLines = undefined;
    },
  };
}

// ── Live progress bridge (renderCall workaround for isPartial bug) ───────
// Keyed by toolCallId so two concurrent dispatch calls never cross-wire.

const liveDispatches = new Map<string, DispatchDetails>();

// ── Background-runs widget ───────────────────────────────────────────────

const backgroundRuns = new Map<string, string>(); // runId → label
let widgetUi: ExtensionUIContext | null = null;
let widgetTheme: Theme | null = null; // renderers/overlay capture the live theme

function refreshBackgroundWidget(): void {
  if (!widgetUi) return;
  try {
    if (backgroundRuns.size === 0) {
      widgetUi.setWidget(BG_WIDGET_KEY, undefined);
      return;
    }
    const count = backgroundRuns.size;
    const names = [...backgroundRuns.values()].map((name) => short(name, 24)).join(', ');
    const line = widgetTheme
      ? `${widgetTheme.fg('dim', '◦ ')}${widgetTheme.fg('accent', String(count))}${widgetTheme.fg('dim', ` background run${count === 1 ? '' : 's'}: ${names}`)}`
      : `◦ ${count} background run${count === 1 ? '' : 's'}: ${names}`;
    widgetUi.setWidget(BG_WIDGET_KEY, [line], { placement: 'aboveEditor' });
  } catch {
    // The completion callback can fire while the session is ending; a lost
    // widget update is harmless and must not become an unhandled rejection.
  }
}

/** Track a detached run in the background widget and post a transcript notice when it settles. */
function watchBackground(
  pi: ExtensionAPI,
  runId: string,
  label: string,
  done: Promise<SpawnResult>,
  resumed = false,
): void {
  backgroundRuns.set(runId, label);
  refreshBackgroundWidget();
  // The run's cancel signal (a fleet/radar cancel, or HOST_EXIT on quit/reload/session switch).
  // Captured now: the registry entry is gone by the time `done` settles.
  const stopSignal = cancellables.get(runId)?.signal;
  // Deliberately no AbortSignal here: pi may abort tool signals after execute returns, which
  // would kill the background child. Swallow late failures — sendMessage throws once the
  // session is ending, and an unhandled rejection is worse than a lost notification.
  void done
    .then((result) => {
      backgroundRuns.delete(runId);
      refreshBackgroundWidget();
      const { message, options } = backgroundNotice(runId, label, result, {
        resumed,
        stopped: stopSignal?.aborted === true,
      });
      pi.sendMessage(message, options);
    })
    .catch((err) => {
      backgroundRuns.delete(runId);
      refreshBackgroundWidget();
      console.error(`[subagents] background run ${runId.slice(0, 8)} completion notice failed:`, err);
    });
}

// ── /fleet overlay ───────────────────────────────────────────────────────

function runTitle(run: RunArtifact): string {
  return `[${run.namespace}]${run.agent ? ` ${run.agent}` : ''}`;
}

function runIcon(run: RunArtifact, theme: Theme): string {
  switch (run.status) {
    case 'completed':
      return theme.fg('success', '✓');
    case 'failed':
    case 'aborted':
      return theme.fg('error', '✗');
    case 'running':
      return theme.fg('accent', '●');
    default:
      return theme.fg('dim', '◦');
  }
}

/** Most recent transcript entry (turn N or tool name) — the run's "current tool" / last activity. */
function lastActivity(run: RunArtifact): { kind: 'turn' | 'tool'; label: string } | undefined {
  const t = run.transcript;
  if (!t || t.length === 0) return undefined;
  return t[t.length - 1];
}

/**
 * Per-run radar lane: status icon + identity in the label, and a one-line
 * digest (model · current tool · token burn · last activity) in the
 * description — the tmux-choose-tree row analogue.
 */
function runLane(run: RunArtifact, theme: Theme): { label: string; description: string } {
  const model = run.model ? ` ${theme.fg('dim', run.model)}` : '';
  const activity = lastActivity(run);
  const tool = activity?.kind === 'tool' ? `${theme.fg('muted', '⚙')} ${activity.label}` : '';
  const tokens = run.usage ? `${(run.usage.totalTokens / 1000).toFixed(1)}k tok` : '';
  const bits = [tool, tokens, relativeTime(run.startedAt)].filter(Boolean).join(theme.fg('dim', ' · '));
  const prompt = short(sanitizeTerminalLabel(run.promptPreview ?? ''), 56);
  return {
    label: `${runIcon(run, theme)} ${sanitizeTerminalLabel(runTitle(run))}${model}`,
    description: `${bits ? `${bits}${theme.fg('dim', ' · ')}${prompt}` : prompt}`,
  };
}

class FleetOverlay implements Component, Focusable {
  focused = false;

  private mode: 'list' | 'detail' = 'list';
  private readonly list: SearchableSelectList;
  private detail: RunArtifact | null = null;
  private scrollTop = 0;
  private viewport = 10;
  private contentTotal = 0;
  private cachedWidth: number | undefined;
  private cachedLines: string[] | undefined;
  private readonly tick: ReturnType<typeof setInterval>;

  constructor(
    private readonly runs: RunArtifact[],
    initial: RunArtifact | undefined,
    private readonly tui: TUI,
    private readonly theme: Theme,
    private readonly refresh: () => RunArtifact[],
    private readonly close: () => void,
    private readonly cancelRun: (runId: string) => void,
  ) {
    const items: SelectItem[] = runs.map((run) => ({ value: run.runId, ...runLane(run, theme) }));
    this.list = new SearchableSelectList(items, 12, getSelectListTheme());
    this.list.onSelect = (item) => {
      const run = this.runs.find((r) => r.runId === item.value);
      if (run) this.openDetail(run);
    };
    this.list.onCancel = () => this.dismiss();
    // Live runs mutate underneath the overlay — re-collect once a second so
    // an open detail view tracks current activity instead of a frozen snapshot.
    this.tick = setInterval(() => {
      const fresh = this.refresh();
      this.runs.length = 0;
      this.runs.push(...fresh);
      this.list.setItems(fresh.map((run) => ({ value: run.runId, ...runLane(run, this.theme) })));
      if (this.mode === 'detail' && this.detail) {
        this.detail = fresh.find((r) => r.runId === this.detail!.runId) ?? this.detail;
      }
      this.invalidate();
      this.tui.requestRender();
    }, 1000);
    if (initial) this.openDetail(initial);
  }

  private dismiss(): void {
    clearInterval(this.tick);
    this.close();
  }

  /** pi disposes custom components on every teardown path (reload, session replacement), not just Esc. */
  dispose(): void {
    clearInterval(this.tick);
  }

  private openDetail(run: RunArtifact): void {
    this.detail = run;
    this.mode = 'detail';
    this.scrollTop = 0;
    this.invalidate();
    this.tui.requestRender();
  }

  /** Cancel the run under the cursor (list) or the open one (detail). */
  private cancelCurrent(): void {
    let run: RunArtifact | null = null;
    if (this.mode === 'detail') run = this.detail;
    else {
      const item = this.list.selectList.getSelectedItem();
      if (item) run = this.runs.find((r) => r.runId === item.value) ?? null;
    }
    if (!run) return;
    this.cancelRun(run.runId);
    this.tui.requestRender();
  }

  handleInput(data: string): void {
    if (this.mode === 'detail') {
      if (matchesKey(data, Key.escape) || matchesKey(data, Key.left)) {
        this.mode = 'list';
        this.detail = null;
      } else if (matchesKey(data, Key.up)) {
        this.scrollTop = Math.max(0, this.scrollTop - 1);
      } else if (matchesKey(data, Key.down)) {
        this.scrollTop = Math.min(Math.max(0, this.contentTotal - this.viewport), this.scrollTop + 1);
      } else if (matchesKey(data, Key.pageUp)) {
        this.scrollTop = Math.max(0, this.scrollTop - this.viewport);
      } else if (matchesKey(data, Key.pageDown)) {
        this.scrollTop = Math.min(Math.max(0, this.contentTotal - this.viewport), this.scrollTop + this.viewport);
      } else if (matchesKey(data, 'c')) {
        this.cancelCurrent();
      } else {
        return;
      }
      this.invalidate();
      this.tui.requestRender();
      return;
    }
    // 'c' cancels only when the filter is empty — otherwise the keystroke
    // belongs to the SearchableSelectList's type-to-filter input.
    if (matchesKey(data, 'c') && this.list.filterValue === '') {
      this.cancelCurrent();
      this.invalidate();
      this.tui.requestRender();
      return;
    }
    this.list.handleInput(data);
    this.list.invalidate();
    this.invalidate();
    this.tui.requestRender();
  }

  private border(text: string): string {
    return this.theme.fg('border', text);
  }

  /** Full (unclipped) content lines for the detail view. */
  private detailLines(run: RunArtifact, contentWidth: number): string[] {
    const theme = this.theme;
    const lines: string[] = [];
    lines.push(`${runIcon(run, theme)} ${theme.bold(sanitizeTerminalLabel(runTitle(run)))}`);
    const meta = [
      run.status,
      formatSeconds(run.startedAt, run.endedAt) + (run.endedAt ? '' : '…'),
      relativeTime(run.startedAt),
    ];
    if (run.usage) meta.push(`${(run.usage.totalTokens / 1000).toFixed(1)}k tok`);
    const turns = run.transcript?.filter((e) => e.kind === 'turn').length ?? 0;
    const tools = run.transcript?.filter((e) => e.kind === 'tool').length ?? 0;
    if (turns + tools > 0) meta.push(`${turns} turn${turns === 1 ? '' : 's'} · ${tools} tool${tools === 1 ? '' : 's'}`);
    lines.push(theme.fg('muted', meta.join(' · ')));
    if (run.model) lines.push(theme.fg('muted', `model: ${run.model}`));
    if (run.endedAt && runEvidence(run)) lines.push(theme.fg('muted', sanitizeTerminalLabel(runEvidence(run))));
    if (run.verification?.command)
      lines.push(theme.fg('dim', `Check: ${sanitizeTerminalLabel(run.verification.command)}`));
    lines.push(theme.fg('dim', short(sanitizeTerminalLabel(run.promptPreview ?? ''), Math.max(20, contentWidth))));
    if (run.error) lines.push(theme.fg('error', `error: ${short(sanitizeTerminalLabel(run.error), 200)}`));
    lines.push(theme.fg('borderMuted', '─'.repeat(Math.max(1, contentWidth))));
    const output = run.output?.trim();
    if (output) {
      for (const raw of output.split('\n')) {
        const clean = sanitizeTerminalLabel(raw);
        if (!clean) {
          lines.push('');
          continue;
        }
        for (const wrapped of wrapTextWithAnsi(clean, contentWidth)) lines.push(wrapped);
      }
    } else if (run.status === 'running' || run.status === 'queued') {
      lines.push(theme.fg('dim', '(running — final answer not ready yet)'));
    } else {
      lines.push(theme.fg('dim', '(no output recorded)'));
    }
    if (run.transcript && run.transcript.length > 0) {
      lines.push(theme.fg('borderMuted', '─'.repeat(Math.max(1, contentWidth))));
      lines.push(theme.fg('muted', run.endedAt ? 'activity' : 'activity (live)'));
      for (const entry of run.transcript.slice(-10)) {
        const text = entry.kind === 'turn' ? theme.fg('accent', entry.label) : theme.fg('dim', `→ ${entry.label}`);
        lines.push(truncateToWidth(text, contentWidth, '…'));
      }
    }
    return lines;
  }

  render(width: number): string[] {
    if (this.cachedLines && this.cachedWidth === width) return this.cachedLines;
    const boxWidth = Math.min(Math.max(width, 20), 120);
    const innerWidth = Math.max(1, boxWidth - 2);
    const contentWidth = Math.max(1, innerWidth - 2);
    const lines: string[] = [];
    const pushBoxLine = (content = '') => {
      const line = truncateToWidth(content, innerWidth, '…');
      const padding = Math.max(0, innerWidth - visibleWidth(line));
      lines.push(this.border('│') + line + ' '.repeat(padding) + this.border('│'));
    };

    lines.push(this.border(`╭${'─'.repeat(innerWidth)}╮`));

    if (this.mode === 'list') {
      const working = this.runs.filter((r) => r.status === 'running' || r.status === 'queued').length;
      const done = this.runs.filter((r) => r.status === 'completed').length;
      const failed = this.runs.filter((r) => r.status === 'failed' || r.status === 'aborted').length;
      const counts =
        working + done + failed > 0
          ? this.theme.fg(
              'dim',
              `  ${this.theme.fg('accent', String(working))} working · ${this.theme.fg('success', String(done))} done · ${this.theme.fg('error', String(failed))} failed`,
            )
          : '';
      pushBoxLine(
        ` ${this.theme.fg('accent', this.theme.bold('Fleet'))}${this.theme.fg('dim', ` — ${this.runs.length} run${this.runs.length === 1 ? '' : 's'}`)}${counts}`,
      );
      for (const line of this.list.render(contentWidth)) pushBoxLine(` ${line}`);
      pushBoxLine();
      pushBoxLine(
        this.theme.fg('dim', ' type to filter (agent, model, prompt, id) • Enter inspect • c cancel • Esc close'),
      );
    } else if (this.detail) {
      pushBoxLine(
        ` ${this.theme.fg('accent', this.theme.bold('Run'))}${this.theme.fg('dim', ` ${this.detail.runId.slice(0, 8)}`)}`,
      );
      const all = this.detailLines(this.detail, contentWidth);
      const maxViewport = Math.max(4, Math.floor(this.tui.terminal.rows * 0.7) - 6);
      const viewport = Math.min(maxViewport, all.length);
      this.contentTotal = all.length;
      this.viewport = viewport;
      this.scrollTop = Math.min(this.scrollTop, Math.max(0, all.length - viewport));
      const slice = all.slice(this.scrollTop, this.scrollTop + viewport);
      for (const line of slice) pushBoxLine(` ${line}`);
      for (let i = slice.length; i < viewport; i++) pushBoxLine();
      const scrollInfo =
        all.length > viewport
          ? ` ${this.scrollTop + 1}–${Math.min(all.length, this.scrollTop + viewport)}/${all.length} •`
          : '';
      pushBoxLine(this.theme.fg('dim', `${scrollInfo} ↑↓ scroll • PgUp/PgDn page • c cancel • Esc back`));
    }

    lines.push(this.border(`╰${'─'.repeat(innerWidth)}╯`));
    this.cachedWidth = width;
    this.cachedLines = lines;
    return lines;
  }

  invalidate(): void {
    this.cachedWidth = undefined;
    this.cachedLines = undefined;
  }
}

// ── /patches staging area ─────────────────────────────────────────────────
//
// Worktree subagents hand back .patch files beside their run artifacts. This
// is the central integration surface: a keyboard-driven overlay over every
// pending patch with diffstat, a clean/conflicts/stale pre-flight (checked
// WITHOUT applying, via `git apply --check`), apply / apply-selected-hunk /
// discard, and an expandable full-diff view. Apply/discard decisions persist
// to ~/.pi/agent/subagent-patches/state.json (or $PI_SUBAGENTS_DIR/patches/) so
// /patches survives restart.

interface PatchEntry {
  runId: string;
  patchPath: string;
  diff: Buffer;
  decisionKey: string;
  parsed: ParsedPatch;
  stamp: 'clean' | 'conflicts' | 'stale';
  coverage: string;
  promptPreview: string;
  agent?: string | undefined;
  changedFiles: number;
  startedAt: number;
}

const PATCH_DIFF_CAP = 2000;

/** Pre-flight WITHOUT applying: `git apply --check`. Stale = a modified (non-created) target no longer exists in the working tree. */
async function stampPatch(
  pi: ExtensionAPI,
  cwd: string,
  parsed: ParsedPatch,
  diff: Buffer,
): Promise<'clean' | 'conflicts' | 'stale'> {
  try {
    const check = await gitApply(pi, cwd, '--check', diff);
    if (check.code === 0) return 'clean';
  } catch {
    // git unavailable / error — treat as conflicts so the user inspects manually
    return 'conflicts';
  }
  for (const f of parsed.files) {
    if (f.created) continue;
    if (!f.path) continue;
    // Deletions carry their source path, so an already-deleted target reads stale.
    if (!fs.existsSync(path.resolve(cwd, f.path))) return 'stale';
  }
  return 'conflicts';
}

/** Concurrent `git apply --check` pre-flights while collecting /patches. */
const PATCH_CHECK_CONCURRENCY = 4;

/**
 * Pre-flight undecided, completed handoffs with bounded parallelism.
 */
async function collectPatches(pi: ExtensionAPI, cwd: string, state: PatchState): Promise<PatchEntry[]> {
  const root = artifactsRoot();
  let namespaces: fs.Dirent[];
  try {
    namespaces = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: PatchFileRef[] = [];
  for (const ns of namespaces) {
    if (!ns.isDirectory()) continue;
    const dir = path.join(root, ns.name);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    const siblings = new Set(entries.filter((f) => f.isFile()).map((f) => f.name));
    for (const name of siblings) {
      if (!name.endsWith('.patch')) continue;
      const runId = name.slice(0, -'.patch'.length);
      if (siblings.has(`${runId}.json`)) files.push({ runId, patchPath: path.join(dir, name) });
    }
  }
  if (files.length === 0) return [];
  const runIds = new Set(files.map((file) => file.runId));
  const candidates = selectPendingPatches(files, readRunArtifacts(root, { recovery: false, runIds }), state.decisions);
  const entries = await mapLimit(candidates, PATCH_CHECK_CONCURRENCY, async ({ runId, patchPath, run }) => {
    let diff: Buffer;
    try {
      const owner = run.worktree?.repoRoot;
      if (
        owner !== undefined &&
        (!path.isAbsolute(owner) || fs.realpathSync(owner) !== cwd || !fs.existsSync(path.join(cwd, '.git')))
      )
        return undefined;
      diff = fs.readFileSync(patchPath);
    } catch {
      return undefined;
    }
    const digest = createHash('sha256').update(diff).digest('hex');
    // A checked export cannot silently become an unchecked one after replacement.
    if (run.verification && (run.verification.inputSha256 !== digest || run.verification.exportSha256 !== digest))
      return undefined;
    const decisionKey = `${patchPath}#${digest}`;
    if (state.decisions[decisionKey]) return undefined;
    const parsed = parseUnifiedDiff(diff.toString('utf8'));
    const stamp = await stampPatch(pi, cwd, parsed, diff);
    const entry: PatchEntry = {
      runId,
      patchPath,
      diff,
      decisionKey,
      parsed,
      stamp,
      coverage: run.verification ? sanitizeTerminalLabel(runEvidence(run)) : 'unverified',
      promptPreview: run.promptPreview,
      agent: run.agent,
      changedFiles: run.worktree?.changedFiles ?? parsed.files.length,
      startedAt: run.startedAt,
    };
    return entry;
  });
  return entries.filter((e): e is PatchEntry => e !== undefined).sort((a, b) => b.startedAt - a.startedAt);
}

/** Never reopen the mutable handoff after preview, even after a writer wait. */
async function gitApply(pi: ExtensionAPI, cwd: string, mode: '--check' | '--3way', diff: Buffer | string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-patch-'));
  const tmp = path.join(dir, 'snapshot.patch');
  try {
    fs.writeFileSync(tmp, diff, { flag: 'wx', mode: 0o600 });
    return await pi.exec('git', ['apply', mode, tmp], { cwd, timeout: mode === '--check' ? 5000 : 30000 });
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // best-effort temp cleanup
    }
  }
}

function stampIcon(stamp: PatchEntry['stamp'], theme: Theme): string {
  switch (stamp) {
    case 'clean':
      return theme.fg('success', '✓');
    case 'conflicts':
      return theme.fg('warning', '!');
    case 'stale':
      return theme.fg('dim', '⊘');
  }
}

function diffstatLine(parsed: ParsedPatch, theme: Theme): string {
  const plus = theme.fg('success', `+${parsed.totalAdded}`);
  const minus = theme.fg('error', `-${parsed.totalRemoved}`);
  const files = `${parsed.files.length} file${parsed.files.length === 1 ? '' : 's'}`;
  return `${plus} ${minus} ${theme.fg('dim', files)}`;
}

class PatchesOverlay implements Component, Focusable {
  focused = false;

  private mode: 'list' | 'diff' = 'list';
  private list: SelectList;
  private diff: PatchEntry | null = null;
  private diffLines: string[] = [];
  private hunkStarts: number[] = [];
  private focusedHunk = 0;
  private scrollTop = 0;
  private viewport = 10;
  private contentTotal = 0;
  private status: string | null = null;
  private busy = false;
  private waiting?: AbortController | undefined;
  private cachedWidth: number | undefined;
  private cachedLines: string[] | undefined;

  constructor(
    private patches: PatchEntry[],
    private state: PatchState,
    private readonly theme: Theme,
    private readonly tui: TUI,
    private readonly pi: ExtensionAPI,
    private readonly cwd: string,
    private readonly signal: AbortSignal,
    private readonly notify: (message: string, type?: 'info' | 'warning' | 'error') => void,
    private readonly close: () => void,
  ) {
    const items: SelectItem[] = patches.map((p) => ({
      value: p.patchPath,
      label: `${stampIcon(p.stamp, theme)} ${p.runId.slice(0, 8)}${p.agent ? ` ${theme.fg('dim', p.agent)}` : ''} ${diffstatLine(p.parsed, theme)}`,
      description: `${p.stamp} · ${p.coverage} · ${p.changedFiles} changed · ${relativeTime(p.startedAt)} · ${short(sanitizeTerminalLabel(p.promptPreview), 48)}`,
    }));
    this.list = new SelectList(items, Math.min(Math.max(items.length, 1), 12), getSelectListTheme());
    this.list.onSelect = (item) => {
      const entry = this.patches.find((p) => p.patchPath === item.value);
      if (entry) this.openDiff(entry);
    };
    this.list.onCancel = () => this.close();
  }

  private selected(): PatchEntry | null {
    const item = this.list.getSelectedItem();
    if (!item) return null;
    return this.patches.find((p) => p.patchPath === item.value) ?? null;
  }

  private openDiff(entry: PatchEntry): void {
    this.diff = entry;
    this.mode = 'diff';
    this.buildDiffLines(entry);
    this.focusedHunk = 0;
    this.scrollTop = 0;
    this.invalidate();
    this.tui.requestRender();
  }

  private buildDiffLines(entry: PatchEntry): void {
    const theme = this.theme;
    const lines: string[] = [];
    this.hunkStarts = [];
    let lastFile = -1;
    for (const h of entry.parsed.hunks) {
      if (h.fileIndex !== lastFile) {
        const file = entry.parsed.files[h.fileIndex];
        if (file) for (const h2 of file.header) lines.push(theme.fg('dim', h2));
        lastFile = h.fileIndex;
      }
      this.hunkStarts.push(lines.length);
      lines.push(theme.fg('accent', h.header));
      for (const raw of h.body) {
        if (raw.startsWith('+') && !raw.startsWith('+++')) lines.push(theme.fg('toolDiffAdded', raw));
        else if (raw.startsWith('-') && !raw.startsWith('---')) lines.push(theme.fg('toolDiffRemoved', raw));
        else if (raw.startsWith('\\')) lines.push(theme.fg('dim', raw));
        else lines.push(raw);
      }
    }
    if (lines.length > PATCH_DIFF_CAP) {
      this.diffLines = lines.slice(0, PATCH_DIFF_CAP);
      this.diffLines.push(theme.fg('dim', `… ${lines.length - PATCH_DIFF_CAP} more lines (truncated)`));
    } else {
      this.diffLines = lines;
    }
  }

  private setDecision(entry: PatchEntry, decision: 'applied' | 'discarded'): void {
    this.state = recordPatchDecision(patchesStateDir(), entry.decisionKey, decision);
    this.patches = this.patches.filter((p) => p.patchPath !== entry.patchPath);
    if (this.diff?.patchPath === entry.patchPath) this.diff = null;
  }

  private async apply(entry: PatchEntry, diff: Buffer | string | undefined) {
    if (diff === undefined) return { ok: false, message: 'hunk has no owning file' };
    try {
      const waiting = new AbortController();
      this.waiting = waiting;
      const res = await withWriters(
        this.cwd,
        AbortSignal.any([this.signal, waiting.signal]),
        async () => {},
        () => {
          this.waiting = undefined;
          this.state = loadPatchState(patchesStateDir());
          const prior = this.state.decisions[entry.patchPath] ?? this.state.decisions[entry.decisionKey];
          if (prior) throw new Error(`Patch already ${prior.decision}`);
          return gitApply(this.pi, this.cwd, '--3way', diff);
        },
      );
      if (res.code === 0) return { ok: true, message: '' };
      return { ok: false, message: (res.stderr || res.stdout || `git apply exited ${res.code}`).trim() };
    } catch (error) {
      if (this.waiting?.signal.aborted || this.signal.aborted) return;
      return { ok: false, message: String(error) };
    } finally {
      this.waiting = undefined;
    }
  }

  private async applyWhole(entry: PatchEntry): Promise<void> {
    this.busy = true;
    this.status = `applying ${entry.runId.slice(0, 8)}…`;
    this.tui.requestRender();
    const res = await this.apply(entry, entry.diff);
    this.busy = false;
    if (!res) return;
    if (res.ok) {
      this.setDecision(entry, 'applied');
      this.status = `applied ${entry.runId.slice(0, 8)}`;
      this.notify(`Applied patch ${entry.runId.slice(0, 8)}`, 'info');
      this.mode = 'list';
    } else {
      this.status = `apply failed: ${short(res.message, 80)}`;
      this.notify(`Apply failed: ${res.message}`, 'error');
    }
    this.rebuildList();
    this.invalidate();
    this.tui.requestRender();
  }

  private async applyHunk(entry: PatchEntry): Promise<void> {
    const hunk = entry.parsed.hunks[this.focusedHunk];
    if (!hunk) {
      this.notify('No hunk focused (use n/p to move).', 'warning');
      return;
    }
    this.busy = true;
    this.status = `applying hunk ${this.focusedHunk + 1}…`;
    this.tui.requestRender();
    const res = await this.apply(entry, buildHunkPatch(entry.parsed, hunk));
    this.busy = false;
    if (!res) return;
    if (res.ok) {
      this.status = `applied hunk ${this.focusedHunk + 1} of ${entry.parsed.hunks.length}`;
      this.notify(`Applied hunk ${this.focusedHunk + 1} (other hunks remain pending).`, 'info');
    } else {
      this.status = `hunk failed: ${short(res.message, 80)}`;
      this.notify(`Hunk apply failed: ${res.message}`, 'error');
    }
    this.invalidate();
    this.tui.requestRender();
  }

  private rebuildList(): void {
    const items: SelectItem[] = this.patches.map((p) => ({
      value: p.patchPath,
      label: `${stampIcon(p.stamp, this.theme)} ${p.runId.slice(0, 8)}${p.agent ? ` ${this.theme.fg('dim', p.agent)}` : ''} ${diffstatLine(p.parsed, this.theme)}`,
      description: `${p.stamp} · ${p.coverage} · ${p.changedFiles} changed · ${relativeTime(p.startedAt)} · ${short(sanitizeTerminalLabel(p.promptPreview), 48)}`,
    }));
    this.list = new SelectList(items, Math.min(Math.max(items.length, 1), 12), getSelectListTheme());
    this.list.onSelect = (item) => {
      const entry = this.patches.find((p) => p.patchPath === item.value);
      if (entry) this.openDiff(entry);
    };
    this.list.onCancel = () => this.close();
  }

  handleInput(data: string): void {
    if (this.busy) {
      if (this.waiting && matchesKey(data, Key.escape)) {
        this.waiting.abort();
        this.close();
      }
      return;
    }
    if (this.mode === 'diff' && this.diff) {
      const entry = this.diff;
      if (matchesKey(data, Key.escape) || matchesKey(data, 'e')) {
        this.mode = 'list';
        this.diff = null;
      } else if (matchesKey(data, Key.up)) {
        this.scrollTop = Math.max(0, this.scrollTop - 1);
      } else if (matchesKey(data, Key.down)) {
        this.scrollTop = Math.min(Math.max(0, this.contentTotal - this.viewport), this.scrollTop + 1);
      } else if (matchesKey(data, Key.pageUp)) {
        this.scrollTop = Math.max(0, this.scrollTop - this.viewport);
      } else if (matchesKey(data, Key.pageDown)) {
        this.scrollTop = Math.min(Math.max(0, this.contentTotal - this.viewport), this.scrollTop + this.viewport);
      } else if (matchesKey(data, 'n')) {
        this.focusedHunk = Math.min(entry.parsed.hunks.length - 1, this.focusedHunk + 1);
        this.scrollToHunk();
      } else if (matchesKey(data, 'p')) {
        this.focusedHunk = Math.max(0, this.focusedHunk - 1);
        this.scrollToHunk();
      } else if (matchesKey(data, 's')) {
        void this.applyHunk(entry);
      } else if (matchesKey(data, Key.enter)) {
        void this.applyWhole(entry);
      } else {
        return;
      }
      this.invalidate();
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, 'e')) {
      const entry = this.selected();
      if (entry) this.openDiff(entry);
      return;
    }
    if (matchesKey(data, 'd')) {
      const entry = this.selected();
      if (entry) {
        this.setDecision(entry, 'discarded');
        this.notify(`Discarded patch ${entry.runId.slice(0, 8)}`, 'info');
        this.rebuildList();
        this.invalidate();
        this.tui.requestRender();
      }
      return;
    }
    if (matchesKey(data, Key.enter)) {
      const entry = this.selected();
      if (entry) void this.applyWhole(entry);
      return;
    }
    this.list.handleInput(data);
    this.list.invalidate();
    this.invalidate();
    this.tui.requestRender();
  }

  private scrollToHunk(): void {
    const start = this.hunkStarts[this.focusedHunk] ?? 0;
    this.scrollTop = Math.min(start, Math.max(0, this.contentTotal - this.viewport));
  }

  private border(text: string): string {
    return this.theme.fg('border', text);
  }

  render(width: number): string[] {
    if (this.cachedLines && this.cachedWidth === width) return this.cachedLines;
    const boxWidth = Math.min(Math.max(width, 20), 120);
    const innerWidth = Math.max(1, boxWidth - 2);
    const contentWidth = Math.max(1, innerWidth - 2);
    const lines: string[] = [];
    const pushBoxLine = (content = '') => {
      const line = truncateToWidth(content, innerWidth, '…');
      const padding = Math.max(0, innerWidth - visibleWidth(line));
      lines.push(this.border('│') + line + ' '.repeat(padding) + this.border('│'));
    };

    lines.push(this.border(`╭${'─'.repeat(innerWidth)}╮`));
    const applied = Object.values(this.state.decisions).filter((d) => d.decision === 'applied').length;
    const discarded = Object.values(this.state.decisions).filter((d) => d.decision === 'discarded').length;
    const title = ` ${this.theme.fg('accent', this.theme.bold('Patches'))}${this.theme.fg('dim', ` — ${this.patches.length} pending`)}${this.theme.fg('dim', ` · ${applied} applied · ${discarded} discarded`)}`;
    pushBoxLine(title);

    if (this.mode === 'list') {
      if (this.patches.length === 0) {
        pushBoxLine(` ${this.theme.fg('dim', 'No pending patches.')}`);
      } else {
        for (const line of this.list.render(contentWidth)) pushBoxLine(` ${line}`);
      }
      pushBoxLine();
      if (this.status) pushBoxLine(` ${this.theme.fg('muted', this.status)}`);
      pushBoxLine(this.theme.fg('dim', ' ↑↓ select • Enter apply • e expand • d discard • Esc close'));
    } else if (this.diff) {
      const all = this.diffLines;
      const maxViewport = Math.max(4, Math.floor(this.tui.terminal.rows * 0.7) - 6);
      const viewport = Math.min(maxViewport, all.length);
      this.contentTotal = all.length;
      this.viewport = viewport;
      this.scrollTop = Math.min(this.scrollTop, Math.max(0, all.length - viewport));
      const slice = all.slice(this.scrollTop, this.scrollTop + viewport);
      for (let i = 0; i < slice.length; i++) {
        const abs = this.scrollTop + i;
        const hunkIdx = this.hunkStarts.indexOf(abs);
        const marker = hunkIdx === this.focusedHunk ? this.theme.fg('accent', '▶ ') : '  ';
        pushBoxLine(` ${marker}${slice[i]}`);
      }
      for (let i = slice.length; i < viewport; i++) pushBoxLine();
      const scrollInfo =
        all.length > viewport
          ? ` ${this.scrollTop + 1}–${Math.min(all.length, this.scrollTop + viewport)}/${all.length} •`
          : '';
      pushBoxLine(
        this.theme.fg(
          'dim',
          `${scrollInfo} hunk ${this.focusedHunk + 1}/${this.diff.parsed.hunks.length} • n/p hunk • s apply hunk • Enter apply all • e/Esc back`,
        ),
      );
    }

    lines.push(this.border(`╰${'─'.repeat(innerWidth)}╯`));
    this.cachedWidth = width;
    this.cachedLines = lines;
    return lines;
  }

  invalidate(): void {
    this.cachedWidth = undefined;
    this.cachedLines = undefined;
  }
}

// ── Extension ────────────────────────────────────────────────────────────

/** Live runId → AbortController, so the fleet tool can cancel in-flight runs. */
const cancellables = new Map<string, AbortController>();
// Keep claimed resumes discoverable even while waiting outside runtime.listRuns.
const reservations = new Map<string, RunArtifact>();
/** In-flight runs, so session_shutdown can wait for them to record themselves interrupted. */
const inFlight = new Set<Promise<SpawnResult>>();

function spawnCancellable(
  runtime: SubagentRuntime,
  opts: SpawnOptions,
  toolSignal: AbortSignal | undefined,
): Promise<SpawnResult> {
  const controller = new AbortController();
  const onToolAbort = () => controller.abort();
  if (toolSignal) {
    if (toolSignal.aborted) controller.abort();
    else toolSignal.addEventListener('abort', onToolAbort, { once: true });
  }
  try {
    const { runId, done } = runtime.spawnDetached({ ...opts, signal: controller.signal });
    return trackCancellable(runId, done, controller, () => toolSignal?.removeEventListener('abort', onToolAbort));
  } catch (error) {
    toolSignal?.removeEventListener('abort', onToolAbort);
    throw error;
  }
}

function trackCancellable(runId: string, done: Promise<SpawnResult>, controller: AbortController, dispose: () => void) {
  cancellables.set(runId, controller);
  inFlight.add(done);
  const cleanup = () => {
    if (cancellables.get(runId) === controller) cancellables.delete(runId);
    inFlight.delete(done);
    dispose();
  };
  void done.then(cleanup, cleanup);
  // Attach the runId so callers can report it without racing the registry.
  return Object.assign(done, { runId }) as Promise<SpawnResult>;
}

// ── Fleet radar: shared overlay opener + ambient statusline ─────────────

/**
 * Open the fleet radar overlay (the /fleet and the keyboard shortcut share
 * this path). The overlay lists every run as a per-child lane — status,
 * model, current tool, token burn, last activity — with `c` cancelling the
 * focused run via the cascading-cancellation registry and Enter drilling
 * into the live transcript.
 */
function openFleetOverlay(
  ctx: ExtensionCommandContext | ExtensionContext,
  runtime: SubagentRuntime,
  initial: RunArtifact | undefined,
  scope: FleetScope,
  parentSession: string | undefined,
): Promise<void> {
  const getRuns = () => collectFleetForScope(runtime, scope, parentSession);
  const all = getRuns();
  const cancelRun = (runId: string) => {
    const controller = cancellables.get(runId);
    if (!controller) {
      const fresh = collectFleet(runtime.listRuns() as RunArtifact[], runId);
      const run = fresh.find((r) => r.runId === runId);
      ctx.ui.notify(
        run && (run.interrupted || run.status === 'running' || run.status === 'queued')
          ? `Run ${runId.slice(0, 8)} isn't cancellable from here (this host does not own it).`
          : `Run ${runId.slice(0, 8)} already finished.`,
        'warning',
      );
      return;
    }
    controller.abort();
    ctx.ui.notify(`Cancelled run ${runId.slice(0, 8)}`, 'info');
  };
  return ctx.ui.custom<void>(
    (tui, theme, _kb, done) => {
      widgetTheme = theme;
      return new FleetOverlay(all, initial, tui, theme, getRuns, () => done(undefined), cancelRun);
    },
    { overlay: true, overlayOptions: { width: '80%', maxHeight: '70%', anchor: 'center' } },
  );
}

/** Reflect active runs owned by this pi session in the footer statusline. */
function refreshStatusline(
  ui: ExtensionUIContext,
  theme: Theme | null,
  runtime: SubagentRuntime,
  parentSession: string | undefined,
): void {
  let active: RunArtifact[];
  try {
    active = collectFleetForScope(runtime, 'current', parentSession);
  } catch {
    return;
  }
  if (active.length === 0) {
    ui.setStatus(STATUS_KEY, undefined);
    return;
  }
  const text = theme
    ? `${theme.fg('accent', '●')} ${theme.fg('dim', 'fleet ')}${theme.fg('accent', String(active.length))}${theme.fg('dim', ' working')}`
    : `fleet ${active.length} working`;
  ui.setStatus(STATUS_KEY, text);
}

let statusTimer: ReturnType<typeof setInterval> | undefined;
let statusUi: ExtensionUIContext | null = null;
let statusTheme: Theme | null = null;
let statusParentSession: string | undefined;

// ── & dispatch prefix: inline single-subagent runs ────────────────────────
//
// `&scout how does auth work` at position zero intercepts the input, dispatches
// ONE child inline (reusing the same spawnCancellable path as the dispatch
// tool), surfaces live progress as a widget above the editor, and lands the
// final result as a collapsible `subagents:inline` custom message that uses
// the same render vocabulary as a dispatch tool result. Each dispatch is also
// captured as a `subagents:dispatch` custom entry so `/again` can re-fire it.

function inlineComponent(getLines: (width: number) => string[]): Component {
  return {
    render: (width: number) => getLines(width).map((l) => truncateToWidth(l, width)),
    invalidate: () => {},
  };
}

/**
 * Returns false once the ctx is unusable (pi invalidates it after the session
 * ends, and even `ctx.hasUI` then throws), so timer callers can stop.
 */
function renderInlineWidget(ctx: ExtensionContext, details: DispatchDetails, frame: number): boolean {
  try {
    if (!ctx.hasUI) return true;
    const theme = (ctx.ui as ExtensionUIContext).theme;
    const task = details.tasks[0];
    if (!task) return true;
    const spinner = theme
      ? theme.fg('muted', SPINNER_FRAMES[frame % SPINNER_FRAMES.length]!)
      : SPINNER_FRAMES[frame % SPINNER_FRAMES.length]!;
    const header = theme ? dispatchHeader(task.label, theme, `${spinner} `) : `${spinner} ${task.label}`;
    const lines = [header, ''];
    if (theme) lines.push(...renderTaskTree(details.tasks, theme, frame));
    ctx.ui.setWidget(INLINE_WIDGET_KEY, lines, { placement: 'aboveEditor' });
    return true;
  } catch {
    // stale ctx during/after shutdown — a lost widget update is harmless
    return false;
  }
}

async function dispatchInline(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  runtime: SubagentRuntime,
  spec: TaskSpec,
): Promise<void> {
  if ((spec.projectProfile || needsSkillTrust(spec, ctx.cwd)) && ctx.isProjectTrusted?.() !== true) {
    ctx.ui.notify('Original project profile or skill is not trusted.', 'error');
    return;
  }
  // Inline syntax carries no shared-write consent, including on /again.
  const refusal = planDispatch([spec], new Map()).refused[0];
  if (refusal) {
    ctx.ui.notify(`Refused ${spec.agent ?? 'inline task'}: ${refusal.error} Use dispatch for shared writes.`, 'error');
    return;
  }
  const parentSession = ctx.sessionManager?.getSessionFile();
  const task: TaskProgress = { label: spec.agent ?? short(spec.task, 40), status: 'pending' };
  if (spec.model) task.model = spec.model;
  const details: DispatchDetails = { tasks: [task], settled: false };

  let frame = 0;
  const widgetTimer = setInterval(() => {
    frame = (frame + 1) % SPINNER_FRAMES.length;
    if (!renderInlineWidget(ctx, details, frame)) clearInterval(widgetTimer);
  }, SPINNER_INTERVAL);
  task.status = 'working';
  task.startedAt = Date.now();
  renderInlineWidget(ctx, details, 0);

  const done = spawnCancellable(
    runtime,
    {
      ...toSpawnOptions(spec, ctx.cwd, parentSession),
      onUsage: (usage) => {
        task.tokens = usage;
        renderInlineWidget(ctx, details, frame);
      },
    },
    undefined,
  );
  const runId = (done as Promise<SpawnResult> & { runId: string }).runId;
  task.runId = runId;

  let result: SpawnResult;
  try {
    result = await done;
  } catch (err) {
    result = {
      ok: false,
      runId,
      kind: 'crashed',
      error: err instanceof Error ? err.message : String(err),
      text: '',
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      durationMs: 0,
    };
  }
  clearInterval(widgetTimer);
  try {
    ctx.ui.setWidget(INLINE_WIDGET_KEY, undefined);
  } catch {
    // best-effort
  }

  task.doneAt = Date.now();
  task.evidence = runEvidence(result);
  task.tokens = result.usage;
  if (result.ok) {
    task.status = 'done';
    task.text = result.text;
  } else {
    task.status = 'error';
    task.error = result.error;
    if (result.text) task.text = result.text;
  }
  details.settled = true;

  const content = result.ok
    ? `## ${task.label} — ${formatSeconds(task.startedAt, task.doneAt)}${formatTokens(result.usage)}\n\n${result.text.slice(0, MAX_TASK_OUTPUT_CHARS)}`
    : `## ✗ ${task.label} — ${result.kind} (${formatSeconds(task.startedAt, task.doneAt)})\n\n${result.error}${result.text ? `\n\nPartial output:\n${result.text.slice(0, 1000)}` : ''}`;
  try {
    pi.sendMessage({
      customType: 'subagents:inline',
      content: [task.evidence, content].filter(Boolean).join('\n'),
      display: true,
      details,
    });
  } catch {
    // sending into a dying session is best-effort
  }
  try {
    pi.appendEntry('subagents:dispatch', {
      prompt: spec.task,
      agentType: spec.agent,
      worktree: !!spec.worktree,
      runId,
      at: Date.now(),
    });
  } catch {
    // best-effort persistence
  }
}

// Only the user's agent directory can define executable checks.
function verificationCommands(): Record<string, string> {
  try {
    const file = path.join(getAgentDir(), 'configs', 'subagents.json');
    const checks = JSON.parse(fs.readFileSync(file, 'utf8')).verificationCommands;
    if (checks && typeof checks === 'object' && !Array.isArray(checks)) {
      return Object.fromEntries(
        Object.entries(checks).filter(
          ([key, value]) =>
            /^[\w-]{1,64}$/.test(key) && typeof value === 'string' && value.trim() && value.length <= 8192,
        ),
      ) as Record<string, string>;
    }
  } catch {
    /* Absent or invalid verification config grants nothing. */
  }
  return {};
}

export default function subagents(pi: ExtensionAPI, options: SubagentsOptions = {}) {
  // shared loads natively and can't see pi's module aliases; hand it this pi.
  bindPiSdk(piSdk);
  // Children share the parent session's model registry and default model.
  let parentCtx: ExtensionContext | undefined;
  const configured = verificationCommands();
  const trustedBash = (ctx: ExtensionContext) =>
    ctx.isProjectTrusted?.() === true &&
    pi.getActiveTools().includes('bash') &&
    pi.getAllTools().some((t) => t.name === 'bash' && t.sourceInfo.source === 'builtin');
  const authorizeLaunch = (opts?: ManagedOptions) => {
    if (!opts) return true;
    if (!hasToolConsent(opts)) return false;
    if (
      opts.skillPaths !== undefined &&
      (!Array.isArray(opts.skillPaths) || opts.skillPaths.some((file) => typeof file !== 'string' || !file.trim()))
    )
      return false;
    // The runtime authorizes its own lease-protected disk copy, not just the
    // scheduling snapshot. Upgrade legacy readers on both before first use.
    if (!opts.worktree && Array.isArray(opts.tools) && !wantsTreeMutation(opts)) opts.builtinReadersOnly = true;
    // Legacy profiles were flattened into spawn options without recording their source.
    if (opts.projectProfile === false && !needsSkillTrust(opts, opts.cwd)) return true;
    if (opts.projectProfile === undefined && !opts.agent && !opts.systemPrompt && !opts.skillPaths?.length) return true;
    return parentCtx?.isProjectTrusted?.() === true && opts.cwd === parentCtx.cwd;
  };
  const runtime = createSubagentRuntime({
    authorizeLaunch,
    namespace: 'subagents',
    artifactsDir: artifactsRoot(),
    parent: () => parentCtx,
    appendUsage: (record) => pi.appendUsage?.(record),
    onStorageWarning: (message) => parentCtx?.ui.notify(message, 'warning'),
    resolveVerification(name, cwd) {
      if (!parentCtx || parentCtx.cwd !== cwd || !trustedBash(parentCtx) || !Object.hasOwn(configured, name)) return;
      const command = configured[name];
      return command === verificationCommands()[name] ? command : undefined;
    },
    ...(options.extensionPaths !== undefined ? { extensionPaths: options.extensionPaths } : {}),
  });
  const extraProfileDirs = options.profileDirs ?? [];
  let lifetime = new AbortController();

  // Soft profile resolution for `&<name>` / `/again`: a matching profile is
  // applied; a non-matching name stays a plain label (back-compat with
  // `&scout`-style ad-hoc labels).
  const resolveInlineSpec = (ctx: ExtensionContext, spec: TaskSpec): TaskSpec => {
    if (!spec.agent) return spec;
    const discovered = loadProfiles(ctx, extraProfileDirs);
    if (!discovered.profiles.has(spec.agent)) {
      if (discovered.profiles.size > 0 && ctx.hasUI) {
        ctx.ui.notify(`No profile '${spec.agent}' — running as a plain label`, 'info');
      }
      return spec;
    }
    const merged = mergeProfile({ ...spec, profile: spec.agent }, discovered, skillRegistry(pi), ctx.cwd);
    if (!merged.ok) return spec; // unreachable after the has() check; stay safe
    if (merged.missingSkills.length > 0 && ctx.hasUI) {
      ctx.ui.notify(`Profile '${spec.agent}': skipped unresolved skills ${merged.missingSkills.join(', ')}`, 'warning');
    }
    return merged.spec;
  };
  // Expire old artifacts without surviving worktrees and reap
  // ghost 'running' records left by dead host processes. Once per process.
  sweepRunArtifactsOnce(artifactsRoot());

  pi.on('session_start', (_event, ctx) => {
    parentCtx = ctx;
    if (lifetime.signal.aborted) lifetime = new AbortController();
    const catalog = profileCatalogLine(loadProfiles(ctx, extraProfileDirs).profiles);
    if (catalog !== registeredCatalog) registerDispatch(catalog);
    declareUnlessSearchable(pi, ['fleet']);
    if (!ctx.hasUI) return;
    statusUi = ctx.ui;
    statusTheme = (ctx.ui as ExtensionUIContext).theme ?? null;
    statusParentSession = ctx.sessionManager.getSessionFile();
    refreshStatusline(statusUi, statusTheme, runtime, statusParentSession);
    if (statusTimer) clearInterval(statusTimer);
    statusTimer = setInterval(() => {
      if (statusUi) refreshStatusline(statusUi, statusTheme ?? widgetTheme, runtime, statusParentSession);
    }, STATUS_INTERVAL);

    // Durable runs: continue this session's subagents that pi exiting, crashing,
    // or reloading cut off, from their transcripts, as background runs.
    const sessionFile = statusParentSession;
    if (!sessionFile) return;
    const interrupted = readRunArtifacts(artifactsRoot(), { recovery: false, resumeOwner: sessionFile }).filter(
      (run) => {
        if (
          run.namespace !== runtime.namespace ||
          !run.interrupted ||
          run.ownerSession !== sessionFile ||
          !run.resume ||
          run.verificationPending ||
          cancellables.has(run.runId)
        )
          return false;
        if (!hasToolConsent(run.resume)) {
          ctx.ui.notify(
            `Cannot resume ${run.runId.slice(0, 8)}: no valid shared tool grant (allowTreeMutation). Recover manually.`,
            'warning',
          );
          return false;
        }
        if (!authorizeLaunch(run.resume)) {
          ctx.ui.notify(`Cannot resume ${run.runId.slice(0, 8)}: original project profile is not trusted.`, 'warning');
          return false;
        }
        return true;
      },
    );
    if (interrupted.length === 0) return;
    widgetUi = ctx.ui;
    // Admit interrupted writers before any fresh readers from this same batch.
    const fresh = (run: RunArtifact) => (run.resume as ManagedOptions | undefined)?.freshVerifier === true;
    let claimed = 0;
    for (const run of interrupted.sort((a, b) => Number(fresh(a)) - Number(fresh(b)))) {
      // Drop any legacy per-run extensionPaths from disk so host extensions always resolve fresh.
      let resumable = run;
      if (run.resume?.extensionPaths !== undefined) {
        const { extensionPaths: _, ...resume } = run.resume;
        resumable = { ...run, resume };
      }
      const controller = new AbortController();
      const { signal } = controller;
      let release: (() => void) | undefined;
      const { done } = runtime.resumeDetached(resumable, {
        signal,
        async beforeLaunch() {
          // Called synchronously under the durable lease, preserving discovery order.
          reservations.set(run.runId, run);
          const opts = resumable.resume!;
          if (!opts.worktree) {
            const cwd = opts.cwd ?? process.cwd();
            if (wantsTreeMutation(opts)) release = await acquireWriter(cwd, signal);
            else if (fresh(run)) release = await acquireVerifier(cwd, signal);
          }
          signal.throwIfAborted();
          if (!authorizeLaunch(opts)) {
            const message = `Cannot resume ${run.runId.slice(0, 8)}: original project profile is not trusted.`;
            ctx.ui.notify(message, 'warning');
            throw new Error(message);
          }
        },
      });
      if (reservations.get(run.runId) !== run) {
        void done.then((result) => {
          if (!result.ok) ctx.ui.notify(result.error, 'warning');
        });
        continue;
      }
      claimed++;
      trackCancellable(run.runId, done, controller, () => {
        reservations.delete(run.runId);
        release?.();
      });
      watchBackground(pi, run.runId, run.agent ?? short(run.promptPreview, 40), done, true);
    }
    if (!claimed) return;
    ctx.ui.notify(
      `Resuming ${claimed} subagent run${claimed === 1 ? '' : 's'} interrupted when pi last exited`,
      'info',
    );
  });

  // Deterministic cascading cancellation: quit/reload/session-replacement
  // must not orphan in-process children. Background runs deliberately carry no
  // tool signal (pi aborts tool signals after execute returns, which would kill
  // them prematurely), so they only stop here. Aborting with HOST_EXIT (not a
  // plain cancel) marks durable runs interrupted: each keeps its worktree and
  // resumes when this session reopens (see session_start). We wait briefly so
  // every run records that before pi moves on. A hard exit (SIGKILL/crash)
  // that skips this handler is caught on the next host startup by
  // sweepRunArtifactsOnce, which marks the same runs interrupted.
  pi.on('session_shutdown', async () => {
    lifetime.abort(HOST_EXIT);
    if (statusTimer) {
      clearInterval(statusTimer);
      statusTimer = undefined;
    }
    statusUi?.setStatus(STATUS_KEY, undefined);
    statusUi = null;
    statusParentSession = undefined;
    for (const controller of cancellables.values()) {
      try {
        controller.abort(HOST_EXIT);
      } catch {
        // best-effort; one failing abort must not skip the rest
      }
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled(inFlight),
      new Promise((resolve) => (timer = setTimeout(resolve, SHUTDOWN_SETTLE_MS))),
    ]);
    clearTimeout(timer);
  });

  // Registered at load with a catalog of user + bundled profiles (no ctx yet,
  // so project trust is unknown), then re-registered on session_start when
  // the session's catalog differs. Re-registering replaces the definition in
  // place without changing whether the tool is active.
  let registeredCatalog: string | undefined;
  const registerDispatch = (catalog: string) => {
    registeredCatalog = catalog;
    pi.registerTool({
      name: 'dispatch',
      label: 'Dispatch Subagents',
      // Children may run bash/edit/write (or builders in worktrees) and reach the network.
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
      description: [
        'Fan out focused child agents in parallel: independent research questions, parallel reviews,',
        'second opinions, or scoped file investigations. Each child runs hermetically (no user',
        'extensions/skills/context files) with a read-only tool allowlist unless overridden, and',
        'returns its final answer. Children cannot spawn children. Not for trivial questions or',
        'sequential work — dispatch only when tasks are independent and parallel.',
        'Set freshVerifier: true for a read-only check after shared writers. Tools outside read/grep/find/ls require',
        'allowTreeMutation: true and run sequentially after the parallel batch. Prefer worktree: true',
        'for builders instead — isolated worktrees stay parallel and hand off a patch for central integration.',
        'A task may name a profile — a persona file bundling a skill basket, tool allowlist, model, and',
        'system prompt — instead of assembling those per task; explicit task fields override profile values.',
        catalog,
      ]
        .filter(Boolean)
        .join(' '),
      promptSnippet: 'Fan out parallel child agents for independent subtasks',
      promptGuidelines: [
        `Use dispatch for independent parallel subtasks (max ${MAX_TASKS}); never for sequential work or trivial questions.`,
        'Children default to read-only tools (read, grep, find, ls). Pass tools explicitly for builders.',
        'Prefer profile: "<name>" when a defined profile matches the work — it attaches the persona\'s skills, tools, and prompt.',
        'Set background: true for long-running tasks; the result arrives as a message when the child finishes (starting a turn if idle), so do other work or end the turn instead of polling fleet.',
        'Tools outside read/grep/find/ls need allowTreeMutation: true and serialize after the parallel batch — or set worktree: true to isolate them and keep them parallel.',
      ],
      parameters: Type.Object({
        tasks: Type.Array(
          Type.Object({
            task: Type.String({ description: 'The full prompt for this child agent' }),
            agent: Type.Optional(Type.String({ description: 'Label, e.g. "reviewer"' })),
            profile: Type.Optional(
              Type.String({
                description:
                  'Profile (persona) name to launch as — attaches its skill basket, tools, model, and system prompt. Unknown names fail the task. Explicit task fields override profile values.',
              }),
            ),
            model: Type.Optional(Type.String({ description: 'Model spec, e.g. "anthropic/claude-haiku-4-5"' })),
            thinking: Type.Optional(
              Type.Union(
                THINKING_LEVELS.map((level) => Type.Literal(level)),
                {
                  description:
                    'Thinking level for this child only, e.g. "low" for a quick scout. Works with or without model; omit for the model\'s default.',
                },
              ),
            ),
            tools: Type.Optional(
              Type.Array(Type.String(), { description: 'Tool allowlist; default read-only (read, grep, find, ls)' }),
            ),
            systemPrompt: Type.Optional(Type.String({ description: 'Appended to the child system prompt' })),
            background: Type.Optional(
              Type.Boolean({ description: 'Run detached; the result arrives as a message when the child finishes' }),
            ),
            verification: Type.Optional(
              Type.String({
                pattern: '^[A-Za-z0-9_-]{1,64}$',
                description:
                  'Named check from user configs/subagents.json. Requires a trusted project, worktree: true and explicit bash in tools. Never pass shell text.',
              }),
            ),
            freshVerifier: Type.Optional(
              Type.Boolean({
                description:
                  'Shared read-only check: wait for admitted shared writers and block later writers until completion. Not inferred from agent names.',
              }),
            ),
            allowTreeMutation: Type.Optional(
              Type.Boolean({
                description:
                  'Required for shared tools outside read/grep/find/ls; such tasks serialize after the parallel batch',
              }),
            ),
            worktree: Type.Optional(
              Type.Boolean({
                description:
                  'Run in an isolated git worktree; writes never touch your tree. The full change set (incl. new files) lands as a .patch next to the run artifact — integrate centrally. Mutating tools stay parallel and need no allowTreeMutation.',
              }),
            ),
            fork: Type.Optional(
              Type.Boolean({
                description:
                  'Start from a copy of this conversation instead of a fresh context. Omit unless the task genuinely needs prior chat history (costs more tokens).',
              }),
            ),
          }),
        ),
      }),

      async execute(toolCallId, params, signal, onUpdate, ctx) {
        const rawSpecs = params.tasks as TaskSpec[];
        if (rawSpecs.length === 0) {
          return toolResult('dispatch requires at least one task.');
        }
        if (rawSpecs.length > MAX_TASKS) {
          return toolResult(
            `Too many tasks (${rawSpecs.length}); max is ${MAX_TASKS}. Split into multiple dispatch calls.`,
          );
        }

        // Strict profile resolution first, so progress rows, labels, and the
        // mutation rules all see the merged spec. Unknown profile → that task
        // is refused (like an undeclared mutating task); unresolved skills
        // warn but never fail.
        const profileFailures = new Map<TaskSpec, string>();
        const profileWarnings: string[] = [];
        let specs = rawSpecs;
        if (rawSpecs.some((spec) => spec.profile !== undefined)) {
          const discovered = loadProfiles(ctx, extraProfileDirs);
          const registry = skillRegistry(pi);
          specs = rawSpecs.map((raw) => {
            if (raw.profile === undefined) return raw;
            const merged = mergeProfile(raw, discovered, registry, ctx.cwd);
            if (!merged.ok) {
              profileFailures.set(raw, merged.error);
              return raw;
            }
            if (merged.missingSkills.length > 0) {
              profileWarnings.push(
                `profile '${merged.profile.name}': skipped unresolved skills ${merged.missingSkills.join(', ')}`,
              );
            }
            return merged.spec;
          });
        }

        for (const [i, spec] of specs.entries()) {
          if (spec.verification === undefined || profileFailures.has(spec)) continue;
          if (
            !spec.worktree ||
            !rawSpecs[i]?.tools?.includes('bash') ||
            !trustedBash(ctx) ||
            !Object.hasOwn(configured, spec.verification)
          ) {
            profileFailures.set(
              spec,
              'Verification needs a trusted checkout, an enabled host bash tool, worktree: true, explicitly requested bash and a named user-configured check.',
            );
          }
        }
        if (ctx.hasUI) widgetUi = ctx.ui;

        // Owning pi session file path, for parentSession linkage on the
        // dual-written standard session JSONL mirror. undefined in print /
        // in-memory hosts use a non-resumable, in-memory child transcript.
        const parentSession = ctx.sessionManager?.getSessionFile();

        const progress = new Map<TaskSpec, TaskProgress>();
        const details: DispatchDetails = { tasks: [], settled: false };
        for (const spec of specs) {
          const task: TaskProgress = { label: spec.agent ?? short(spec.task, 40), status: 'pending' };
          if (spec.model) task.model = spec.model;
          progress.set(spec, task);
          details.tasks.push(task);
        }

        const emit = () => {
          if (details.settled) return;
          liveDispatches.set(toolCallId, details);
          const settledCount = details.tasks.filter((t) => t.status !== 'pending' && t.status !== 'working').length;
          onUpdate?.({
            content: [{ type: 'text', text: `[Dispatch] ${settledCount}/${details.tasks.length} done` }],
            details,
          });
        };

        const settle = (task: TaskProgress, result: SpawnResult) => {
          task.doneAt = Date.now();
          task.runId = result.runId;
          task.evidence = runEvidence(result);
          task.tokens = result.usage;
          if (result.ok) {
            task.status = 'done';
            task.text = result.text;
          } else {
            task.status = 'error';
            task.error = result.error;
            if (result.text) task.text = result.text;
          }
        };

        const lines: string[] = [];
        if (!parentSession && !ctx.hasUI)
          lines.push('No persistent parent session; child transcripts will not be saved.');
        if (profileWarnings.length > 0) {
          lines.push(profileWarnings.map((w) => `> ⚠ ${w}`).join('\n'));
        }

        // Refuse undeclared tree-mutating tasks outright; declared ones serialize after the parallel batch.
        const { refused, background, foreground, mutating, verifiers } = planDispatch(specs, profileFailures);
        const stop = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
        for (const { spec, error } of refused) {
          const task = progress.get(spec)!;
          task.status = 'error';
          task.error = error;
          task.doneAt = Date.now();
          lines.push(`## ✗ ${task.label} — refused\n\n${error}`);
        }

        const checkout = ctx.cwd;
        const stillTrusted = (spec: TaskSpec) => {
          if (!spec.projectProfile && !needsSkillTrust(spec, checkout)) return true;
          if (ctx.cwd === checkout && ctx.isProjectTrusted?.() === true) return true;
          const task = progress.get(spec)!;
          task.status = 'error';
          task.doneAt = Date.now();
          task.error = 'Original project profile is not trusted.';
          lines.push(`## ✗ ${task.label} refused: ${task.error}`);
          return false;
        };
        const detach = (spec: TaskSpec, release?: () => void) => {
          if (!stillTrusted(spec)) {
            release?.();
            return;
          }
          const task = progress.get(spec)!;
          // Deliberately no tool signal for background runs: pi may abort tool
          // signals after execute returns, which would kill the child.
          const done = spawnCancellable(runtime, toSpawnOptions(spec, checkout, parentSession), undefined);
          if (release) void done.then(release, release);
          const runId = (done as Promise<SpawnResult> & { runId: string }).runId;
          task.status = 'background';
          task.runId = runId;
          task.startedAt = Date.now();
          lines.push(
            `⏳ ${task.label} — background run ${runId.slice(0, 8)} (its result arrives as a message when it finishes)`,
          );
          watchBackground(pi, runId, task.label, done);
        };

        const run = async (spec: TaskSpec) => {
          stop.throwIfAborted();
          if (!stillTrusted(spec)) return '';
          const task = progress.get(spec)!;
          task.status = 'working';
          task.startedAt = Date.now();
          emit();
          const result = await spawnCancellable(
            runtime,
            {
              ...toSpawnOptions(spec, checkout, parentSession),
              onUsage: (usage) => {
                task.tokens = usage;
                emit();
              },
            },
            signal ?? undefined,
          );
          settle(task, result);
          emit();
          const summary = result.ok
            ? `## ✓ ${task.label} — ${formatSeconds(0, result.durationMs)}${formatTokens(result.usage)}\n\n${result.text.slice(0, MAX_TASK_OUTPUT_CHARS)}`
            : `## ✗ ${task.label} — ${result.kind} (${formatSeconds(0, result.durationMs)})\n\n${result.error}${result.text ? `\n\nPartial output:\n${result.text.slice(0, 1000)}` : ''}`;
          return [spec.worktree ? `Run: ${result.runId}` : undefined, task.evidence, summary]
            .filter(Boolean)
            .join('\n');
        };

        const parallel = async () => {
          emit();
          for (const spec of background) {
            stop.throwIfAborted();
            detach(spec);
            emit();
          }
          lines.push(...(await Promise.all(foreground.map(run))));
        };
        const verify = async (spec: TaskSpec) => {
          let release: (() => void) | undefined = await acquireVerifier(checkout, stop);
          try {
            stop.throwIfAborted();
            if (spec.background) {
              detach(spec, release);
              release = undefined; // detached completion now owns the lease
              emit();
            } else lines.push(await run(spec));
          } finally {
            release?.();
          }
        };
        try {
          if (mutating.length) {
            await withWriters(checkout, stop, parallel, async () => {
              for (const spec of mutating) lines.push(await run(spec));
            });
          } else await parallel();
          await Promise.all(verifiers.map(verify));
          return toolResult(lines.join('\n\n'), details);
        } finally {
          details.settled = true;
          liveDispatches.delete(toolCallId);
        }
      },

      renderCall(args, theme, ctx) {
        widgetTheme = theme;
        const count = Array.isArray(args?.tasks) ? args.tasks.length : 0;

        if (!ctx?.isPartial) {
          clearSpinner(ctx);
          liveDispatches.delete(ctx?.toolCallId ?? '');
          return makeText(ctx?.lastComponent, dispatchHeader(`${count} task${count === 1 ? '' : 's'}`, theme));
        }

        const frame = ensureSpinner(ctx);
        const details = liveDispatches.get(ctx.toolCallId) ?? null;
        const settled = details
          ? details.tasks.filter((t) => t.status !== 'pending' && t.status !== 'working').length
          : 0;
        const summary = details
          ? `${settled}/${details.tasks.length} done`
          : count > 0
            ? `${count} task${count === 1 ? '' : 's'}`
            : '...';
        const spinner = `${theme.fg('muted', SPINNER_FRAMES[frame % SPINNER_FRAMES.length]!)} `;
        // Header only — the tree is rendered solely by renderResult. pi keeps
        // the renderCall component on screen alongside renderResult once the
        // first onUpdate fires, and emit() populates liveDispatches and fires
        // onUpdate together — so rendering the tree here too shows it twice.
        return makeText(ctx.lastComponent, dispatchHeader(summary, theme, spinner));
      },

      renderResult(result, options, theme, ctx) {
        widgetTheme = theme;
        const details = result.details as DispatchDetails | undefined;

        // No tracked tasks (validation failures) — plain text fallback.
        if (!details?.tasks || details.tasks.length === 0) {
          const text = result.content[0];
          return makeText(ctx?.lastComponent, text?.type === 'text' ? text.text : '(no output)');
        }

        const frame = ctx?.state?.spinnerFrame ?? 0;

        if (!options?.expanded) {
          const tree = renderTaskTree(details.tasks, theme, frame);
          tree[tree.length - 1] += expandHint(theme, ctx.keyText);
          return makeText(ctx?.lastComponent, ['', ...tree].join('\n'));
        }

        return createExpandedDispatchView(details.tasks, theme);
      },
    });
  };
  registerDispatch(profileCatalogLine(loadProfiles(undefined, extraProfileDirs).profiles));

  pi.registerTool({
    name: 'fleet',
    label: 'Subagent Fleet',
    description:
      "Inspect subagent runs: list active runs owned by the current pi session by default, list persisted machine-wide history with scope='all', or fetch a specific run result by runId. Use to check background dispatch results.",
    promptSnippet: 'List or inspect subagent runs',
    exposure: 'deferred',
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    parameters: Type.Object({
      action: Type.Union([Type.Literal('list'), Type.Literal('result'), Type.Literal('cancel')], {
        description: 'list runs, fetch one result, or cancel a running run',
      }),
      runId: Type.Optional(Type.String({ description: 'Run id (or unique prefix) for action=result/cancel' })),
      scope: Type.Optional(
        Type.Union([Type.Literal('current'), Type.Literal('all')], {
          description:
            "List scope: active runs for the current session (default) or persisted machine-wide history ('all').",
        }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      if (params.action === 'list') {
        const scope = (params.scope ?? 'current') as FleetScope;
        const runs = collectFleetForScope(runtime, scope, ctx.sessionManager.getSessionFile());
        if (runs.length === 0) {
          return toolResult(
            scope === 'current'
              ? "No active subagent runs for the current session. Use scope='all' for persisted history."
              : 'No persisted subagent runs found.',
          );
        }
        const text = runs.slice(0, MAX_FLEET_LIST).map(formatRunLine).join('\n');
        return toolResult(text, { scope, runs: runs.slice(0, MAX_FLEET_LIST) });
      }
      if (!params.runId) {
        return toolResult(`action=${params.action} requires a runId (or prefix).`);
      }
      const matches = collectFleet(runtime.listRuns(), params.runId, params.action === 'result');
      if (matches.length === 0) return toolResult(`No run matches '${params.runId}'.`);
      if (matches.length > 1) {
        return toolResult(`Ambiguous runId prefix; matches: ${matches.map((m) => m.runId.slice(0, 8)).join(', ')}`);
      }
      const run = matches[0]!;

      if (params.action === 'cancel') {
        const controller = cancellables.get(run.runId);
        if (!controller) {
          return toolResult(
            run.interrupted || run.status === 'running' || run.status === 'queued'
              ? `Run ${run.runId.slice(0, 8)} is not cancellable from here. This host has no active cancellation handle for it.`
              : `Run ${run.runId.slice(0, 8)} already finished (${run.status}).`,
          );
        }
        controller.abort();
        return toolResult(`Cancelled run ${run.runId.slice(0, 8)} (${short(run.promptPreview ?? '', 60)}).`);
      }

      const text = [
        formatRunLine(run),
        run.error ? `error: ${run.error}` : undefined,
        run.verification
          ? `check: ${run.verification.command} · exit: ${run.verification.exitCode ?? 'none'} · base: ${run.verification.baseCommit} · input: ${run.verification.inputSha256 ?? 'none'} · export: ${run.verification.exportSha256 ?? 'none'}`
          : undefined,
        ...(run.recoveryPatches ?? []).map((file) => `original patch: ${file}`),
        run.endedAt && run.storage
          ? `storage: report ${run.storage.report}, transcript ${run.storage.transcript}${run.storage.patch ? ', patch ' + run.storage.patch : ''}`
          : undefined,
        formatWorktree(run),
        run.sessionFile ? `session: ${run.sessionFile} (pi /resume, /tree, --fork)` : undefined,
        run.transcript && run.transcript.length > 0
          ? `transcript (last ${run.transcript.length}): ${run.transcript.map((t) => (t.kind === 'tool' ? `⚙${t.label}` : t.label)).join(' → ')}`
          : undefined,
        run.output
          ? `\n${run.output}`
          : run.status === 'running' || run.status === 'queued'
            ? '\n(still running — no output yet)'
            : '\n(no output recorded)',
      ]
        .filter(Boolean)
        .join('\n');
      return toolResult(text, { run });
    },
  });

  pi.registerCommand('fleet', {
    description: 'Show active subagents, `all` for history, or `freshness <runId>` to compare a verified export',
    handler: async (args, ctx) => {
      const query = args.trim();
      if (/^freshness(?:\s|$)/u.test(query)) {
        const id = query.slice('freshness'.length).trim();
        const matches = id ? collectFleet(runtime.listRuns(), id) : [];
        const run = matches.find((r) => r.runId === id) ?? (matches.length === 1 ? matches[0] : undefined);
        if (!run) {
          const message = !id
            ? 'Usage: /fleet freshness <runId or unique prefix>'
            : matches.length
              ? 'Ambiguous runId prefix; use a longer prefix.'
              : 'No run matches that runId or prefix.';
          if (ctx.hasUI) ctx.ui.notify(message, 'warning');
          else postText(pi, message);
          return;
        }
        const receipt = run.verification;
        const state =
          receipt && trustedBash(ctx) && pi.getActiveTools().includes('read')
            ? compareHandoff(ctx.cwd, receipt)
            : 'unknown';
        const message = `Git export: ${state}. Historical: ${receipt ? runEvidence(run) : 'no receipt'}. No check was rerun.`;
        if (ctx.hasUI) ctx.ui.notify(sanitizeTerminalLabel(message), state === 'same-snapshot' ? 'info' : 'warning');
        else postText(pi, message);
        return;
      }
      const scope: FleetScope = query === 'all' || (query !== '' && query !== 'current') ? 'all' : 'current';
      const parentSession = ctx.sessionManager.getSessionFile();
      const prefix = query && query !== 'all' && query !== 'current' ? query : undefined;
      const runs = prefix
        ? collectFleet(runtime.listRuns(), prefix)
        : collectFleetForScope(runtime, scope, parentSession);

      if (!ctx.hasUI) {
        postText(
          pi,
          runs.length === 0
            ? scope === 'current'
              ? 'No active subagent runs for the current session. Use `/fleet all` for persisted history.'
              : 'No persisted subagent runs found.'
            : runs.slice(0, MAX_FLEET_LIST).map(formatRunLine).join('\n'),
        );
        return;
      }

      if (!prefix && runs.length === 0) {
        ctx.ui.notify(
          scope === 'current'
            ? 'No active subagent runs for the current session. Use /fleet all for persisted history.'
            : 'No persisted subagent runs found.',
          'info',
        );
        return;
      }

      // `/fleet <runId-prefix>` explicitly searches persisted history and
      // jumps straight to that run's detail view. `/fleet all` opens history.
      let initial: RunArtifact | undefined;
      if (prefix) {
        if (runs.length === 1) {
          initial = runs[0];
        } else if (runs.length > 1) {
          ctx.ui.notify(`Ambiguous run id '${query}' (${runs.length} matches); showing history`, 'warning');
        } else {
          ctx.ui.notify(`No run matches '${query}'; showing history`, 'warning');
        }
      }

      await openFleetOverlay(ctx, runtime, initial, scope, parentSession);
    },
  });

  // Fleet radar overlay — one keyboard shortcut (rebind via keybindings.json).
  pi.registerShortcut(RADAR_SHORTCUT, {
    description: 'Open the subagent fleet radar overlay',
    handler: async (ctx) => {
      if (!ctx.hasUI) {
        ctx.ui.notify('The fleet radar overlay needs the TUI.', 'warning');
        return;
      }
      const parentSession = ctx.sessionManager.getSessionFile();
      const active = collectFleetForScope(runtime, 'current', parentSession);
      if (active.length === 0) {
        ctx.ui.notify('No active subagent runs for the current session. Use /fleet all for persisted history.', 'info');
        return;
      }
      await openFleetOverlay(ctx, runtime, undefined, 'current', parentSession);
    },
  });

  pi.registerCommand('patches', {
    description: 'Staging area for worktree-subagent patches: pre-flight, apply, apply a hunk, or discard',
    handler: async (_args, ctx) => {
      const { signal } = lifetime;
      // Git silently skips paths outside its invocation directory.
      const root = checkout(ctx.cwd);
      let pending = await collectPatches(pi, root, loadPatchState(patchesStateDir()));
      if (signal.aborted) return;
      // Re-read after the (slow) pre-flight: another pi process may have decided some meanwhile.
      const state = loadPatchState(patchesStateDir());
      pending = pending.filter((p) => !state.decisions[p.patchPath] && !state.decisions[p.decisionKey]);
      if (!ctx.hasUI) {
        postText(
          pi,
          pending.length === 0
            ? 'No pending patches.'
            : pending
                .map(
                  (p) =>
                    `- ${p.runId.slice(0, 8)} [${p.stamp} · ${p.coverage}] +${p.parsed.totalAdded} -${p.parsed.totalRemoved} · ${short(p.promptPreview, 60)}`,
                )
                .join('\n'),
        );
        return;
      }
      if (pending.length === 0) {
        ctx.ui.notify('No pending patches.', 'info');
        return;
      }
      await ctx.ui.custom<void>(
        (tui, theme, _kb, done) => {
          widgetTheme = theme;
          return new PatchesOverlay(
            pending,
            state,
            theme,
            tui,
            pi,
            root,
            signal,
            (m, t) => ctx.ui.notify(m, t),
            () => done(undefined),
          );
        },
        {
          overlay: true,
          overlayOptions: { width: '80%', maxHeight: '75%', anchor: 'center' },
          blocked: { kind: 'permission', message: 'Review pending patches' },
        },
      );
    },
  });

  // `&<agent> <prompt>` at position zero dispatches a single subagent inline.
  // The run reuses the same spawn/cancel path as the dispatch tool; live progress
  // shows in an editor widget and the final result lands as a collapsible
  // `subagents:inline` message that uses the dispatch render vocabulary.
  pi.on('input', async (event, ctx) => {
    if (event.source === 'extension') return { action: 'continue' };
    if (!event.text.startsWith('&')) return { action: 'continue' };
    if (!ctx.hasUI) return { action: 'continue' };
    const parsed = parseAmpDispatch(event.text);
    if (!parsed) {
      ctx.ui.notify('Usage: &<agent> <prompt> (e.g. &scout how does auth work)', 'warning');
      return { action: 'handled' };
    }
    const spec = resolveInlineSpec(ctx, { task: parsed.prompt, agent: parsed.agentType });
    void dispatchInline(pi, ctx, runtime, spec);
    return { action: 'handled' };
  });

  // Collapsible transcript block for inline `&` dispatches — reuses the same
  // renderTaskTree / createExpandedDispatchView machinery as the dispatch tool.
  pi.registerMessageRenderer('subagents:inline', (message, { expanded, keyText }, theme) => {
    const details = message.details as DispatchDetails | undefined;
    if (!details?.tasks || details.tasks.length === 0) return undefined;
    const task = details.tasks[0]!;
    const dot = task.status === 'error' ? `${theme.fg('error', '✗')} ` : undefined;
    const model = task.model ? ` ${theme.fg('dim', task.model)}` : '';
    const header = dispatchHeader(`${task.label}${model}`, theme, dot);
    if (!expanded) {
      const tree = renderTaskTree(details.tasks, theme, 0);
      tree[tree.length - 1] += expandHint(theme, keyText);
      return inlineComponent(() => ['', header, ...tree]);
    }
    const view = createExpandedDispatchView(details.tasks, theme);
    return {
      render: (width: number) => ['', header, ...view.render(width)].map((l) => truncateToWidth(l, width)),
      invalidate: () => view.invalidate(),
    };
  });

  // `/again [amendment]` re-fires the last `&` dispatch verbatim, or with the
  // amendment appended. The last dispatch is recovered from the session's
  // `subagents:dispatch` custom entries, which survive restart.
  pi.registerCommand('again', {
    description: 'Re-fire the last & dispatch, optionally with an amendment appended',
    handler: async (args, ctx) => {
      if (!ctx.hasUI) {
        ctx.ui.notify('/again needs the TUI.', 'warning');
        return;
      }
      // Current branch only: after /tree navigation, dispatches on abandoned branches don't count.
      const last = findLastDispatch(ctx.sessionManager.getBranch() as Array<{ type: string; customType?: string }>);
      if (!last?.prompt) {
        ctx.ui.notify('No prior & dispatch to re-fire.', 'warning');
        return;
      }
      const amendment = args.trim();
      const prompt = amendment ? `${last.prompt}\n\n${amendment}` : last.prompt;
      const spec = resolveInlineSpec(ctx, {
        task: prompt,
        agent: last.agentType,
        worktree: last.worktree ? true : undefined,
      });
      void dispatchInline(pi, ctx, runtime, spec);
    },
  });
}

// ── Spinner state (per tool-row renderer state) ──────────────────────────

function ensureSpinner(ctx: any): number {
  if (ctx?.state?.spinnerInterval) return ctx.state.spinnerFrame ?? 0;
  if (!ctx?.state) ctx.state = {};
  ctx.state.spinnerFrame = 0;
  ctx.state.spinnerInterval = setInterval(() => {
    ctx.state.spinnerFrame = (ctx.state.spinnerFrame + 1) % SPINNER_FRAMES.length;
    ctx.invalidate?.();
  }, SPINNER_INTERVAL);
  return 0;
}

function clearSpinner(ctx: any) {
  if (ctx?.state?.spinnerInterval) {
    clearInterval(ctx.state.spinnerInterval);
    ctx.state.spinnerInterval = undefined;
  }
}
