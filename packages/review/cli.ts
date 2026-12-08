import { execFile, spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { parseArgs, promisify } from 'node:util';
import { review, toComment, toText, type Host, type Result, type Tool, type Usage } from './core.js';

const USAGE = `Usage: pi-review [options]

Reviews this branch as it is on disk against a base: its commits, plus uncommitted
changes to files git tracks. The review sessions run through the pi CLI, with read-only tools.

  --base <ref>        What the change is compared against (default: origin/HEAD)
  --model <id>        Model for the sessions, as pi names it (default: pi's own)
  --thinking <level>  Thinking level for the sessions
  --no-tools          Review from the diff alone, without reading other files
  --state <file>      Keep the last result here, so a re-run reviews only what moved
  --comment           Print a pull request comment instead of terminal text
  --json              Print the result as JSON
  --min-score <n>     Exit 1 when the score is below n
`;

const TOOLS: readonly Tool[] = ['read', 'grep', 'find'];

// shortcut: fixed limits, make them flags if a machine or a plan needs other numbers.
const SESSIONS_AT_ONCE = 3;
const SESSION_MS = 30 * 60_000;

export interface Session {
  prompt: string;
  tools: readonly Tool[];
  cwd: string;
  model: string | undefined;
  thinking: string | undefined;
}

/** Everything the CLI reaches outside itself for, so tests can stand in for git and for the model. */
export interface Deps {
  /** stdout of `git <args>`. Rejects with git's own message when git fails. */
  git(args: readonly string[]): Promise<string>;
  /** One model session: the prompt in, the final text out. */
  session(session: Session): Promise<{ text: string; usage?: Usage }>;
  write(text: string): void;
}

interface PiEvent {
  type?: string;
  message?: {
    role?: string;
    content?: unknown;
    stopReason?: string;
    errorMessage?: string;
    usage?: { totalTokens?: number; cost?: { total?: number } };
  };
}

/** The last assistant text of a `pi --mode json` run, and what the whole run used. */
export function piReply(stdout: string): { text: string; usage: Usage } {
  let text: string | undefined;
  let tokens = 0;
  let usd = 0;
  let failure: string | undefined;
  for (const line of stdout.split('\n')) {
    if (!line.startsWith('{')) continue;
    let event: PiEvent;
    try {
      event = JSON.parse(line) as PiEvent;
    } catch {
      continue;
    }
    const message = event.message;
    if (event.type !== 'message_end' || message?.role !== 'assistant') continue;
    // pi retries a failed model call itself, so an error counts only when no reply came after it.
    failure = message.stopReason === 'error' ? (message.errorMessage ?? 'pi stopped with an error') : undefined;
    if (failure !== undefined) continue;
    tokens += message.usage?.totalTokens ?? 0;
    usd += message.usage?.cost?.total ?? 0;
    if (!Array.isArray(message.content)) continue;
    const parts = (message.content as { type?: string; text?: string }[])
      .filter((part) => part.type === 'text')
      .map((part) => part.text ?? '');
    // A turn that only calls tools has no text. Keep the last one that says something.
    if (parts.join('').trim()) text = parts.join('');
  }
  if (failure !== undefined) throw new Error(failure);
  if (text === undefined) throw new Error('pi gave no reply');
  return { text, usage: { tokens, usd } };
}

/**
 * One review session through `pi -p`. It loads nothing from the repository or from the user's pi setup:
 * a change under review could otherwise bring its own extension, skill or AGENTS.md and steer or run code in the reviewer.
 */
function piSession(session: Session): Promise<{ text: string; usage?: Usage }> {
  const args = [
    '-p',
    '--mode',
    'json',
    '--no-session',
    '--no-extensions',
    '--no-skills',
    '--no-prompt-templates',
    '--no-context-files',
    '--no-mcp',
    '--no-approve',
    ...(session.tools.length > 0 ? ['--tools', session.tools.join(',')] : ['--no-tools']),
    ...(session.model ? ['--model', session.model] : []),
    ...(session.thinking ? ['--thinking', session.thinking] : []),
  ];
  return new Promise((resolve, reject) => {
    // shortcut: macOS and Linux only. On Windows npm installs pi as pi.cmd, which spawn can't start without a shell. Use cross-spawn when someone needs it.
    const child = spawn('pi', args, { cwd: session.cwd, timeout: SESSION_MS });
    let stdout = '';
    let stderr = '';
    // Decoded as a stream: a chunk can end in the middle of a character, and a mangled path would lose its finding.
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
    child.on('error', (error) => reject(new Error(`could not start pi: ${error.message}`)));
    child.on('close', (code, signal) => {
      if (code !== 0) {
        reject(
          new Error(`pi ${signal ? `was stopped by ${signal}` : `exited with ${code}`}: ${stderr.trim().slice(-400)}`),
        );
        return;
      }
      try {
        resolve(piReply(stdout));
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
    // A session that dies early closes its stdin. The close handler reports that, so the write error is not a second failure.
    child.stdin.on('error', () => {});
    child.stdin.end(session.prompt);
  });
}

const run = promisify(execFile);

/** The real git and the real pi, with git run in `cwd`. */
export function realDeps(cwd: string = process.cwd()): Deps {
  return {
    // LC_ALL=C keeps git's messages in the wording readBase() matches on.
    git: async (args) =>
      (await run('git', [...args], { cwd, maxBuffer: 1 << 28, env: { ...process.env, LC_ALL: 'C' } })).stdout,
    session: piSession,
    write: (text) => process.stdout.write(`${text}\n`),
  };
}

/** Runs at most `max` tasks at once, the rest in the order they came. */
function limited(max: number): <T>(task: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async (task) => {
    if (active < max) active++;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await task();
    } finally {
      // Hand the slot straight to the next one waiting, so a newcomer can't take it in between.
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The last Result kept in a state file, or undefined when there is none yet or it is not one. */
async function priorFrom(path: string): Promise<Result | undefined> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const value = JSON.parse(text) as Partial<Result>;
    return value.version === 1 && Array.isArray(value.files) && Array.isArray(value.findings)
      ? (value as Result)
      : undefined;
  } catch {
    return undefined;
  }
}

/** The CLI. Returns the exit code: 0, or 1 when the score is under --min-score. Throws on anything that stopped the review. */
export async function main(argv: readonly string[], deps: Deps = realDeps()): Promise<number> {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      base: { type: 'string', default: 'origin/HEAD' },
      model: { type: 'string' },
      thinking: { type: 'string' },
      'no-tools': { type: 'boolean', default: false },
      state: { type: 'string' },
      comment: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      'min-score': { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (values.help) {
    deps.write(USAGE);
    return 0;
  }
  const min = values['min-score'] === undefined ? undefined : Number(values['min-score']);
  if (min !== undefined && !(Number.isInteger(min) && min >= 1 && min <= 5)) {
    throw new Error(`--min-score takes a whole number from 1 to 5, not "${values['min-score']}"`);
  }

  // A ref is handed to git as an argument, so one that looks like an option must not get that far.
  if (values.base.startsWith('-')) throw new Error(`"${values.base}" is not a ref`);

  const one = async (args: readonly string[]): Promise<string> => (await deps.git(args)).trim();
  const cwd = await one(['rev-parse', '--show-toplevel']);
  const commit = await one(['rev-parse', '--verify', 'HEAD^{commit}']);
  // The merge base, so the review covers what this change adds and reads its rules from before the change.
  const base = await one(['merge-base', values.base, commit]);
  // Against the working tree, not the head commit: the sessions read files from disk, so the diff has to be of what is on disk.
  // The flags undo what a user's git config can change about a diff's shape: its colors, its scope and its path prefixes.
  const working = [
    '-c',
    'core.quotePath=false',
    'diff',
    '--no-color',
    '--no-ext-diff',
    '--no-relative',
    '--src-prefix=a/',
    '--dst-prefix=b/',
    base,
  ];
  const diff = await deps.git(working);
  if (!diff.trim()) {
    const nothing = `nothing to review: no changes against ${values.base}`;
    // These formats have no way to say that, and a plain line would be taken for a result.
    if (values.json || values.comment) throw new Error(nothing);
    deps.write(nothing);
    return 0;
  }
  const status = (await deps.git(['status', '--porcelain'])).split('\n').filter(Boolean);
  const untracked = status.filter((line) => line.startsWith('??')).length;
  const head = status.length > untracked ? `${commit}-dirty` : commit;

  const slot = limited(SESSIONS_AT_ONCE);
  const host: Host = {
    tools: values['no-tools'] ? [] : TOOLS,
    run: (request) =>
      slot(() =>
        deps.session({
          prompt: request.prompt,
          tools: request.tools,
          cwd,
          model: values.model,
          thinking: values.thinking,
        }),
      ),
    readBase: async (path) => {
      try {
        return await deps.git(['show', `${base}:${path}`]);
      } catch (error) {
        // Only a file that isn't there means "no such file". Any other git failure must not pass as a repo without rules.
        if (/does not exist in|exists on disk, but not in/.test(message(error))) return undefined;
        throw error;
      }
    },
  };
  const prior = values.state === undefined ? undefined : await priorFrom(values.state);
  const result = await review({ diff, head, ...(prior ? { prior } : {}) }, host);
  // pi missing or signed out fails every session. That is a review that did not run, not a low score to print or keep.
  if (result.usage.runs > 0 && result.coverage.failed.length >= result.usage.runs) {
    throw new Error(`no review ran: ${result.coverage.failed[0]?.error}`);
  }
  // The sessions read files from disk, so an edit made while they ran can leave part of the review resting on another version.
  const moved = (await deps.git(working)) !== diff;
  // Such a result is not kept: a later run would carry it over for a diff it may not have been made from.
  if (values.state !== undefined && !moved) await writeFile(values.state, `${JSON.stringify(result, null, 2)}\n`);
  const stale = 'files changed while the review ran, so parts of it may be out of date. Run it again.';
  if (moved && (values.json || values.comment)) throw new Error(stale);

  deps.write(values.json ? JSON.stringify(result, null, 2) : values.comment ? toComment(result) : toText(result));
  if (moved) deps.write(`note: ${stale}`);
  // shortcut: files git does not track yet are left out, diff them with --no-index if people expect them reviewed.
  if (untracked > 0 && !values.json && !values.comment) {
    deps.write(
      `not reviewed: ${untracked} new ${untracked === 1 ? 'path' : 'paths'} git does not track yet (git add to include)`,
    );
  }
  return min !== undefined && result.score < min ? 1 : 0;
}
