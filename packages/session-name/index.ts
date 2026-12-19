/**
 * session-name — name sessions so they're easy to search and resume
 *
 * Built-in `/name` sets a display name manually, but you have to remember to
 * do it. This extension removes that burden by deriving a concise name
 * automatically as soon as the first prompt is sent, and adds a couple of conveniences
 * for searching and resuming by name.
 *
 * Commands:
 *   /sn [name]        Set the session name; show the current name if no arg.
 *                     "/sn clear" clears it.
 *   /sessions [query] Name-focused session picker for the current project.
 *                     Pass "--all" to search across every project. Selecting a
 *                     session resumes (switches to) it.
 *
 * Terminal title:
 *   Reflects the session summary in the terminal/window title (like Claude
 *   Code), updating whenever the name changes. Works through pi's terminal
 *   layer, so it reaches Ghostty, tmux panes, etc.
 *
 * Auto-naming:
 *   When the first prompt of an unnamed session is sent, a name is derived
 *   from it in parallel with the agent run. Heuristic by default (free,
 *   instant); LLM-generated titles are opt-in. Already-named sessions (set via /sn, /name, or --name) are
 *   never overwritten.
 *
 *   Configure via ~/.pi/agent/configs/session-name.json:
 *     {
 *       "autoName": "heuristic" | "llm" | "off",
 *       "heuristicMaxLength": 60,
 *       "llmMaxWords": 6,
 *       "llmModel": "anthropic/claude-haiku-4-5",  // cheap model for titles;
 *                                                  // null = use session model
 *       "notifyOnAutoName": true,
 *       "setTitle": true,
 *       "titleFormat": "{summary} — {dir}",
 *       "autoRename": true,       // rename when the work moves to a new task
 *       "renameEvery": 3,         // user prompts between drift checks
 *       "renameThreshold": 0.85,  // classifier probability needed to rename
 *       "renameModels": [...]     // decision models; first with credentials wins
 *     }
 *
 * Auto-renaming:
 *   With a decision model (classifier) available, every `renameEvery` user
 *   prompts it asks whether the work has moved to a different task than the
 *   current name describes, and renames the session when it has. Only names
 *   this extension set are eligible; names from /sn, /name or --name are
 *   never touched.
 */

import type { Message } from '@earendil-works/pi-ai';
import {
  type Classifier,
  classifyBool,
  DEFAULT_CLASSIFIERS,
  findClassifier,
  loadClassifierConfig,
  resolveClassifierSpecs,
} from '@nicknisi/pi-shared/classifier';
import { recordUsage, selectSideModel, withSessionFallback } from '@nicknisi/pi-shared/side-model';
import {
  getAgentDir,
  getPackageDir,
  SessionManager,
  type ExtensionAPI,
  type ExtensionContext,
  type SessionEntry,
  type SessionInfo,
} from '@earendil-works/pi-coding-agent';
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';

// ── Config ────────────────────────────────────────────────────────────────

interface SessionNameConfig {
  /** Auto-naming mode, applied when the first prompt is sent. */
  autoName: 'off' | 'heuristic' | 'llm';
  /** Max characters for derived names (heuristic and LLM). */
  heuristicMaxLength: number;
  /** Max words for LLM-generated titles. */
  llmMaxWords: number;
  /** Model for LLM titles as "provider/model-id". null = the session model. */
  llmModel: string | null;
  /** Notify when a session is auto-named. */
  notifyOnAutoName: boolean;
  /** Set the terminal/window title to reflect the session summary. */
  setTitle: boolean;
  /** Title template using {summary}, {dir} and {app} placeholders. */
  titleFormat: string;
  /** Rename auto-named sessions when the work moves to a different task (needs a classifier). */
  autoRename: boolean;
  /** User prompts between drift checks. */
  renameEvery: number;
  /** Classifier probability (0-1) that the task changed, needed to rename. */
  renameThreshold: number;
  /** Classifier models as "provider/model-id"; the first with credentials is used. */
  renameModels: string[];
}

const DEFAULT_CONFIG: SessionNameConfig = {
  autoName: 'heuristic',
  heuristicMaxLength: 60,
  llmMaxWords: 6,
  llmModel: null,
  notifyOnAutoName: true,
  setTitle: true,
  titleFormat: '{summary} — {dir}',
  autoRename: true,
  renameEvery: 3,
  renameThreshold: 0.85,
  renameModels: [...DEFAULT_CLASSIFIERS],
};

function loadConfig(): SessionNameConfig {
  const agentDir = getAgentDir();
  const sharedModels = () => loadClassifierConfig(agentDir).models;
  try {
    // `getAgentDir()`, not a hardcoded ~/.pi/agent: the agent dir is
    // configurable, and reading the wrong one silently ignores the user's config.
    const path = join(agentDir, 'configs', 'session-name.json');
    const raw = readFileSync(path, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    const o = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
    const merged = { ...DEFAULT_CONFIG, ...(o as Partial<SessionNameConfig>) };
    if (!Number.isInteger(merged.renameEvery) || merged.renameEvery < 1)
      merged.renameEvery = DEFAULT_CONFIG.renameEvery;
    if (typeof merged.renameThreshold !== 'number' || !(merged.renameThreshold > 0 && merged.renameThreshold <= 1))
      merged.renameThreshold = DEFAULT_CONFIG.renameThreshold;
    const resolvedModels = o.renameModels !== undefined ? resolveClassifierSpecs(o.renameModels) : undefined;
    merged.renameModels = resolvedModels ?? sharedModels();
    if (typeof merged.autoRename !== 'boolean') merged.autoRename = DEFAULT_CONFIG.autoRename;
    return merged;
  } catch {
    return { ...DEFAULT_CONFIG, renameModels: sharedModels() };
  }
}

const config = loadConfig();

// ── Helpers ───────────────────────────────────────────────────────────────

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Extract plain text from a message's content (string or content blocks). */
function contentToText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter(
        (c): c is { type: 'text'; text: string } =>
          typeof c === 'object' && c !== null && (c as { type?: string }).type === 'text',
      )
      .map((c) => c.text)
      .join(' ');
  }
  return '';
}

/** Prompts with fewer words than this ("ok", "hello") carry no task to name. */
const MIN_TASK_WORDS = 3;

/** Whether a prompt says enough to name a session from. */
export function hasTask(text: string): boolean {
  return text.split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word)).length >= MIN_TASK_WORDS;
}

/**
 * Replace control and bidi characters with spaces. Names end up inside the
 * terminal-title escape sequence, where a stray ESC or BEL breaks out of it.
 */
export function cleanName(text: string): string {
  return text
    .replace(/[\p{Cc}\p{Bidi_Control}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * The part of a prompt worth naming a session after, or undefined if it states
 * no task. `/skill:name args` reaches extensions already expanded into a
 * `<skill name=… location=…>` block followed by the args; name from the args,
 * or the skill name when the args are missing or too short. Mirrors pi's
 * `parseSkillBlock`, which older supported hosts don't export.
 */
export function taskText(text: string): string | undefined {
  const skill = text.match(/^<skill name="([^"]+)" location="[^"]+">\n[\s\S]*?\n<\/skill>(?:\n\n([\s\S]+))?$/);
  if (skill) {
    const args = skill[2]?.trim();
    return args && hasTask(args) ? args : skill[1];
  }
  return hasTask(text) ? text : undefined;
}

/** First user message in the branch (oldest first) that states a task. */
function firstTaskText(branch: SessionEntry[]): string | undefined {
  for (const entry of branch) {
    if (entry.type === 'message' && entry.message.role === 'user') {
      const text = taskText(contentToText(entry.message.content));
      if (text) return text;
    }
  }
  return undefined;
}

/** Custom entry recording that the user cleared the name via `/sn clear`. */
const CLEARED_ENTRY = 'session-name-cleared';

/** Custom entry recording a name this extension set; only such names are eligible for auto-rename. */
const AUTO_ENTRY = 'session-name-auto';

/** The name of the most recent auto-name entry, so a later manual rename makes the session ineligible. */
function lastAutoName(entries: SessionEntry[]): string | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    if (entry.type === 'custom' && entry.customType === AUTO_ENTRY) {
      const name = (entry.data as { name?: unknown } | undefined)?.name;
      return typeof name === 'string' ? name : undefined;
    }
  }
  return undefined;
}

/** Recent task-stating user prompts (oldest first) and the last assistant reply, for the drift check. */
function recentWork(branch: SessionEntry[], count: number): { prompts: string[]; reply: string } {
  const prompts: string[] = [];
  let reply = '';
  for (let i = branch.length - 1; i >= 0 && prompts.length < count; i--) {
    const entry = branch[i]!;
    if (entry.type !== 'message') continue;
    if (entry.message.role === 'user') {
      const text = taskText(contentToText(entry.message.content));
      if (text) prompts.unshift(truncate(text, 500));
    } else if (entry.message.role === 'assistant' && !reply) {
      reply = truncate(contentToText(entry.message.content).trim(), 1000);
    }
  }
  return { prompts, reply };
}

/** Derive a name from the first user message: first non-empty line, trimmed. */
function deriveHeuristicName(text: string, maxLen: number): string | null {
  const firstLine = text
    .split(/\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  let name = (firstLine ?? text).replace(/\s+/g, ' ').trim();
  if (!name) return null;
  if (name.length > maxLen) name = `${name.slice(0, maxLen - 1).trimEnd()}…`;
  return name;
}

function relativeTime(date: Date): string {
  const diff = Date.now() - date.getTime();
  const sec = Math.floor(diff / 1000);
  if (sec < 60) return 'just now';
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.floor(hr / 24);
  if (day < 30) return `${day}d ago`;
  const mo = Math.floor(day / 30);
  if (mo < 12) return `${mo}mo ago`;
  return `${Math.floor(mo / 12)}y ago`;
}

function formatSessionLine(s: SessionInfo): string {
  const marker = s.name ? '★' : '·';
  const title = s.name || truncate(s.firstMessage || '(empty)', 60);
  return `${marker} ${title}  — ${s.messageCount} msgs — ${relativeTime(s.modified)} — ${s.id.slice(0, 8)}`;
}

/**
 * What the host calls itself, following pi's own `APP_TITLE` rule:
 * `piConfig.name` from the package dir when a distribution rebrands pi
 * (arc, tau, …), and the bare glyph otherwise.
 *
 * pi computes this internally but does not re-export `APP_TITLE`, so read the
 * same manifest it reads. `getPackageDir()` honours `PI_PACKAGE_DIR`, which is
 * how rebranded distributions point pi at their own manifest.
 */
const appTitleCache = new Map<string, string>();

function appTitle(): string {
  // Cached per package dir: titles are rebuilt on every name change.
  const dir = getPackageDir();
  const cached = appTitleCache.get(dir);
  if (cached !== undefined) return cached;
  let title = 'π';
  try {
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
      piConfig?: { name?: unknown };
    };
    const name = manifest.piConfig?.name;
    if (typeof name === 'string' && name.length > 0) title = name;
  } catch {
    // Unreadable manifest: keep the default glyph.
  }
  appTitleCache.set(dir, title);
  return title;
}

/** Build a terminal title from the session summary and working directory. */
export function buildTitle(name: string | undefined, cwd: string, format: string): string {
  const dir = basename(cwd) || cwd;
  const app = appTitle();
  if (!name) return cleanName(`${app} — ${dir}`);
  // One pass with a function replacer: `$&`-style patterns or placeholders
  // inside the name itself must come through literally.
  const values: Record<string, string> = { summary: name, dir, app };
  return cleanName(format.replace(/\{(summary|dir|app)\}/g, (_, key: string) => values[key]!));
}

// ── Extension ─────────────────────────────────────────────────────────────

export default function sessionNameExtension(pi: ExtensionAPI): void {
  // Per-session guard so we only auto-name once per session instance.
  let autoNamed = false;
  // Abort in-flight LLM title calls on shutdown / session replacement so a
  // resolved name never lands on the wrong session.
  let titleAbort: AbortController | null = null;
  // A deferred title set from session_start, cancelled on shutdown so it
  // never lands on a torn-down session.
  let pendingTitleTimer: ReturnType<typeof setTimeout> | null = null;
  // Set on shutdown so a title resolving afterwards never names a replaced session.
  let shutDown = false;
  // User prompts since the last drift check, for auto-rename.
  let promptsSinceCheck = 0;
  let renameAbort: AbortController | null = null;
  // Cached once found; a miss is retried so credentials added later are picked up.
  let classifier: Classifier | undefined;

  pi.on('session_start', (_event, ctx) => {
    promptsSinceCheck = 0;
    // A `/sn clear` from an earlier runtime still opts this session out.
    autoNamed = ctx.sessionManager
      .getEntries()
      .some((entry) => entry.type === 'custom' && entry.customType === CLEARED_ENTRY);
    if (config.setTitle && ctx.hasUI) {
      // Defer so we run after pi's built-in updateTerminalTitle() on startup,
      // which otherwise sets a "Pi - <name> - <dir>" title right after this event.
      pendingTitleTimer = setTimeout(() => {
        pendingTitleTimer = null;
        try {
          ctx.ui.setTitle(buildTitle(pi.getSessionName(), ctx.cwd, config.titleFormat));
        } catch {
          // Setting the title is best-effort; ignore failures.
        }
      }, 0);
    }
  });

  pi.on('session_info_changed', (event, ctx) => {
    if (!config.setTitle || !ctx.hasUI) return;
    // setSessionName emits to pi's built-in handlers first, then to extensions,
    // so this runs after the built-in updateTerminalTitle() and wins.
    ctx.ui.setTitle(buildTitle(event.name, ctx.cwd, config.titleFormat));
  });

  pi.on('session_shutdown', () => {
    shutDown = true;
    titleAbort?.abort();
    titleAbort = null;
    renameAbort?.abort();
    renameAbort = null;
    if (pendingTitleTimer) {
      clearTimeout(pendingTitleTimer);
      pendingTitleTimer = null;
    }
  });

  // ── Auto-naming as soon as the first prompt is sent ───────────────────
  pi.on('before_agent_start', (event, ctx) => {
    // Older pi (e.g. 1.1) has no messageType: this event only fires for user prompts there.
    if ('messageType' in event && event.messageType !== 'user') return;
    if (pi.getSessionName()) promptsSinceCheck++;
    if (autoNamed || config.autoName === 'off') return;
    // Respect an existing name (set via /name, /sn, --name, or a prior turn).
    if (pi.getSessionName()) {
      autoNamed = true;
      return;
    }

    // A resumed unnamed session is named from its first prompt, not this one.
    // Prompts like "ok" or "hello" are skipped; the next prompt gets another try.
    const userText = firstTaskText(ctx.sessionManager.getBranch()) ?? taskText(event.prompt);
    if (!userText) return;

    autoNamed = true;
    // Not awaited: the agent run must not wait on the title call.
    autoName(ctx, userText).catch(() => {
      // Naming is best-effort; a failure must not surface as an unhandled rejection.
    });
  });

  async function autoName(ctx: ExtensionContext, userText: string): Promise<void> {
    let name: string | null = null;
    if (config.autoName === 'llm') {
      try {
        name = await generateLlmTitle(ctx, userText);
      } catch {
        name = null;
      }
    }
    name ??= deriveHeuristicName(userText, config.heuristicMaxLength);
    name = name && (cleanName(name) || null);

    // The name may have been set (or the session replaced) while the LLM call was in flight.
    if (!name || shutDown || pi.getSessionName()) return;

    pi.setSessionName(name);
    pi.appendEntry(AUTO_ENTRY, { name });
    if (config.notifyOnAutoName && ctx.hasUI) {
      ctx.ui.notify(`Session named: ${name}`, 'info');
    }
  }

  // ── Auto-renaming when the work moves to a different task ─────────────
  pi.on('agent_settled', (event, ctx) => {
    if (event.aborted || promptsSinceCheck < config.renameEvery) return;
    if (!config.autoRename || config.autoName === 'off' || shutDown) return;
    const name = pi.getSessionName();
    if (!name || name !== lastAutoName(ctx.sessionManager.getEntries())) return;
    // Not awaited: nothing should wait on the rename.
    maybeRename(ctx, name).catch(() => {
      // Renaming is best-effort.
    });
  });

  async function maybeRename(ctx: ExtensionContext, name: string): Promise<void> {
    renameAbort?.abort();
    const controller = new AbortController();
    renameAbort = controller;
    try {
      classifier ??= await findClassifier(ctx.modelRegistry, config.renameModels);
      if (!classifier || controller.signal.aborted) return;
      const { prompts, reply } = recentWork(ctx.sessionManager.getBranch(), 3);
      if (prompts.length === 0) return;
      const probability = await classifyBool(
        ctx.modelRegistry,
        classifier,
        { sessionName: name, recentUserPrompts: prompts, lastAssistantReply: reply },
        {
          instructions:
            'A coding-agent session is named after the task it started with. Judge whether the recent work has moved on to a different task than the one the session name describes.',
          criteria: {
            true: 'The recent prompts are about a different task than the session name describes.',
            false:
              'The recent prompts continue the named task, including related subtasks, follow-ups, fixes, refinements or reviews of the same work.',
          },
        },
        controller.signal,
      );
      if (probability === undefined) return; // no verdict: keep the count so the next settle retries
      promptsSinceCheck = 0;
      if (probability < config.renameThreshold || controller.signal.aborted) return;

      let next: string | null = null;
      if (config.autoName === 'llm') {
        next = await generateLlmTitle(ctx, prompts.join('\n\n'), 'Recent user prompts');
      }
      next ??= deriveHeuristicName(prompts.at(-1)!, config.heuristicMaxLength);
      next = next && (cleanName(next) || null);
      // Skip if the name changed meanwhile (manual rename, /sn clear) or the session went away.
      if (!next || next.toLowerCase() === name.toLowerCase() || shutDown || controller.signal.aborted) return;
      if (pi.getSessionName() !== name) return;

      pi.setSessionName(next);
      pi.appendEntry(AUTO_ENTRY, { name: next });
      if (config.notifyOnAutoName && ctx.hasUI) {
        ctx.ui.notify(`Session renamed: ${next}`, 'info');
      }
    } finally {
      if (renameAbort === controller) renameAbort = null;
    }
  }

  async function generateLlmTitle(
    ctx: ExtensionContext,
    userText: string,
    label = "User's first prompt",
  ): Promise<string | null> {
    const controller = new AbortController();
    titleAbort = controller;
    try {
      const model = await resolveTitleModel(ctx, controller.signal);
      if (!model || controller.signal.aborted) return null;

      const systemPrompt = `You generate concise session titles for a coding agent. Given the user's prompt, reply with ONLY a short title of at most ${config.llmMaxWords} words. No quotes, no trailing punctuation, no explanation.`;
      const body = `${label}:\n${truncate(userText, 1000)}`;
      const userMessage: Message = {
        role: 'user',
        content: [{ type: 'text', text: body }],
        timestamp: Date.now(),
      };

      const response = await withSessionFallback(
        ctx,
        model,
        async (m) => {
          const auth = await ctx.modelRegistry.getApiKeyAndHeaders(m);
          if (controller.signal.aborted) throw new Error('aborted');
          if (!auth.ok) throw new Error(auth.error);
          const response = await ctx.modelRegistry.complete(
            m,
            { systemPrompt, messages: [userMessage] },
            { signal: controller.signal },
          );
          recordUsage(pi, 'session-name', response);
          if (response.stopReason === 'error') throw new Error(response.errorMessage ?? 'request failed');
          return response;
        },
        {
          signal: controller.signal,
          onFallback: (error) => {
            if (warnedBadModel || !ctx.hasUI) return;
            warnedBadModel = true;
            ctx.ui.notify(
              `session-name: model "${model.provider}/${model.id}" failed (${error instanceof Error ? error.message : String(error)}); using session model`,
              'warning',
            );
          },
        },
      );
      if (controller.signal.aborted || response.stopReason === 'aborted') return null;
      const raw = response.content
        .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
        .map((c) => c.text)
        .join(' ')
        .trim();
      if (!raw) return null;
      let title = raw
        .split(/\n/)[0]!
        .trim()
        .replace(/^#+\s*/, '')
        // Each `**span**`/`__span__` whose markers sit at word edges; `foo__bar` is content.
        .replace(/(^|\W)(\*\*|__)(?=\S)(.+?)(?<=\S)\2(?=\W|$)/g, '$1$3')
        .replace(/^["'`]+|["'`]+$/g, '')
        .replace(/[.!?]+$/, '')
        .trim();
      if (!title) return null;
      if (title.length > config.heuristicMaxLength) {
        title = `${title.slice(0, config.heuristicMaxLength - 1).trimEnd()}…`;
      }
      return title;
    } catch {
      return null;
    } finally {
      if (titleAbort === controller) titleAbort = null;
    }
  }

  // Warn once if the configured title model can't be resolved, so a typo
  // doesn't silently burn session-model tokens on every new session.
  let warnedBadModel = false;

  /** Resolve the model for title generation: configured cheap model, else session model. */
  async function resolveTitleModel(ctx: ExtensionContext, signal: AbortSignal) {
    const model = await selectSideModel(ctx, config.llmModel ? [config.llmModel] : [], signal);
    if (signal.aborted) return undefined;
    if (config.llmModel && (!model || `${model.provider}/${model.id}` !== config.llmModel)) {
      if (!warnedBadModel && ctx.hasUI) {
        warnedBadModel = true;
        ctx.ui.notify(`session-name: model "${config.llmModel}" unavailable; using session model`, 'warning');
      }
    }
    return model;
  }

  // ── /sn — set / show / clear ─────────────────────────────────────────
  pi.registerCommand('sn', {
    description: 'Set or show the session name (usage: /sn [name] | /sn clear)',
    getArgumentCompletions: (prefix: string) => {
      const suggestions = ['clear'];
      const filtered = suggestions.filter((s) => s.startsWith(prefix));
      return filtered.length > 0 ? filtered.map((s) => ({ value: s, label: s })) : null;
    },
    handler: async (args, ctx) => {
      const arg = args.trim();

      if (!arg) {
        const current = pi.getSessionName();
        ctx.ui.notify(current ? `Session name: ${current}` : 'No session name set (use /sn <name>)', 'info');
        return;
      }

      if (arg === 'clear' || arg === '-c' || arg === '--clear') {
        pi.setSessionName('');
        autoNamed = true; // user intentionally cleared; don't re-auto-name
        // Persist the opt-out so a reload or resume doesn't re-auto-name either.
        pi.appendEntry(CLEARED_ENTRY);
        ctx.ui.notify('Session name cleared', 'info');
        return;
      }

      const name = cleanName(arg);
      if (!name) {
        ctx.ui.notify('Session name is empty after removing control characters', 'error');
        return;
      }
      pi.setSessionName(name);
      autoNamed = true; // user named manually; don't overwrite later
      ctx.ui.notify(`Session named: ${name}`, 'info');
    },
  });

  // ── /sessions — name-focused picker that resumes ──────────────────────
  pi.registerCommand('sessions', {
    description: 'Search sessions by name and resume (usage: /sessions [query] [--all])',
    handler: async (args, ctx) => {
      if (!ctx.hasUI) {
        ctx.ui.notify('/sessions requires interactive mode', 'error');
        return;
      }

      const { query, all } = parseSessionsArgs(args);

      ctx.ui.setStatus('session-name', 'Loading sessions…');
      let sessions: SessionInfo[];
      try {
        sessions = all ? await SessionManager.listAll() : await SessionManager.list(ctx.cwd);
      } finally {
        ctx.ui.setStatus('session-name', undefined);
      }

      const currentFile = ctx.sessionManager.getSessionFile();
      let list = sessions.filter((s) => s.path !== currentFile);

      if (query) {
        const q = query.toLowerCase();
        list = list.filter(
          (s) =>
            (s.name ?? '').toLowerCase().includes(q) ||
            s.firstMessage.toLowerCase().includes(q) ||
            s.id.toLowerCase().includes(q),
        );
      }

      // Named sessions first, then most recently modified.
      list.sort((a, b) => Number(!!b.name) - Number(!!a.name) || b.modified.getTime() - a.modified.getTime());

      if (list.length === 0) {
        ctx.ui.notify(query ? `No sessions matching "${query}"` : 'No other sessions found', 'info');
        return;
      }

      const lines = list.map(formatSessionLine);
      const choice = await ctx.ui.select(all ? 'Sessions (all projects)' : 'Sessions (this project)', lines);
      if (!choice) return;

      const idx = lines.indexOf(choice);
      if (idx < 0) return;
      // lines is mapped 1:1 from list, so a valid index into one indexes the other.
      const target = list[idx]!;

      const result = await ctx.switchSession(target.path, {
        withSession: async (rctx) => {
          const label = target.name ?? truncate(target.firstMessage, 50);
          rctx.ui.notify(`Resumed: ${label}`, 'info');
        },
      });

      if (result?.cancelled) {
        // The original ctx is still valid here only if the switch was cancelled.
        ctx.ui.notify('Switch cancelled', 'info');
      }
    },
  });
}

// ── arg parsing for /sessions ─────────────────────────────────────────────

function parseSessionsArgs(args: string): { query: string; all: boolean } {
  const tokens = args.trim().split(/\s+/).filter(Boolean);
  let all = false;
  const queryParts: string[] = [];
  for (const tok of tokens) {
    if (tok === '--all' || tok === '-a') all = true;
    else queryParts.push(tok);
  }
  return { query: queryParts.join(' ').trim(), all };
}
