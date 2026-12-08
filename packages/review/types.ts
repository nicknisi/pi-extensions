/** Read-only tools a host may grant a review session. */
export type Tool = 'read' | 'grep' | 'find' | 'ast_search';

export type Priority = 'P0' | 'P1' | 'P2';

export type Score = 1 | 2 | 3 | 4 | 5;

export interface Usage {
  tokens?: number;
  usd?: number;
}

export interface RunRequest {
  /** The lens asking, or `verify`, so a host can pick a model for each. */
  lens: string;
  prompt: string;
  /** The host's own `tools`, passed back so one function can serve every session. */
  tools: readonly Tool[];
  /** JSON Schema of the reply, for hosts that can enforce one. The core checks the reply either way. */
  schema: object;
}

/** Everything the core needs from its caller. The core does no I/O of its own. */
export interface Host {
  /** Run one read-only model session and return its final text. The core starts every session at once, so a host that needs a limit queues here. */
  run(request: RunRequest): Promise<{ text: string; usage?: Usage }>;
  /** A file as it was at the base commit, so a change can't edit the rules it is reviewed against. */
  readBase(path: string): Promise<string | undefined>;
  /** Read-only tools this host grants its review sessions. May be empty. */
  tools: readonly Tool[];
}

/** One angle of review: its own instructions, run over every unit of the diff. */
export interface Lens {
  name: string;
  instructions: string;
}

export interface Finding {
  priority: Priority;
  path: string;
  /** A line on the new side of the diff. */
  line: number;
  title: string;
  why: string;
  lens: string;
  /** What the second look said about a P0 or P1, whether it kept or downgraded it. */
  check?: string;
  /** The priority before the second look downgraded it to P2. */
  was?: Priority;
}

export interface Coverage {
  /** Changed files that are not ignored. */
  files: number;
  /** Files every lens and the second look finished on in this run. */
  reviewed: number;
  /** Files unchanged since `prior`, whose findings were carried over. */
  cached: number;
  /** Model sessions that threw or answered with something other than the JSON asked for. */
  failed: { lens: string; error: string }[];
}

export interface Result {
  version: 1;
  head: string;
  score: Score;
  findings: Finding[];
  /** Findings left out of the score, and why. Kept so nothing a lens said is lost silently. */
  dropped: { finding: Finding; reason: string }[];
  coverage: Coverage;
  /** Files fully reviewed or carried over. The hash covers a file's hunks, its rules, the lenses and the tools. Pass the Result back as `prior` to skip the files where none of those moved. */
  files: { path: string; hash: string }[];
  /** The tools the reviewers had. */
  tools: Tool[];
  usage: { ms: number; runs: number; tokens: number; usd: number };
}

export interface Input {
  /** `git -c core.quotePath=false diff <base>..<head>`, with the default a/ and b/ prefixes. */
  diff: string;
  head: string;
  /** Defaults to one general lens. */
  lenses?: readonly Lens[];
  /** The last Result for this change, to review only what moved since. */
  prior?: Result;
  /** Rule ids to leave out of prompts, for rules a CI lint check already enforces. */
  skipRules?: readonly string[];
  /** Largest diff, in characters, sent to one session. Files are never split. */
  unitChars?: number;
}
