# @nicknisi/pi-review

A local code review. It reviews a branch against its base, double-checks anything it would block on, and gives the change a 1 to 5 score with findings. It always runs a built-in review, and adds the repository's `.greptile/` rules when there are any.

There are three ways to run it, all on the same engine:

- **`/review`** in a pi session.
- **`pi-review`** on the command line, for scripts and CI. A [GitHub Action](#github-action) wraps it for pull requests.
- **`@nicknisi/pi-review/core`** as a library, for another host. The engine does not run models, read files, or touch git itself. The caller passes in a `Host` that does those things, so pi, another agent harness, an eval harness and a unit test can all use the same engine without depending on each other.

> **Status: new.** It is unit-tested and has been run end to end on small changes. No recall or precision numbers are published for it yet.

## Install

```bash
pi install npm:@nicknisi/pi-review     # /review in pi
npm install -g @nicknisi/pi-review     # the pi-review command
```

Both need the `pi` CLI on the machine, because review sessions run through it. The library entry (`/core`) has no dependencies: it imports nothing outside this package and node, and a test (`boundary.test.ts`) fails if that changes.

## `/review` in pi

```
/review                 review this branch against origin/HEAD
/review main            against another base
/review main --model anthropic/claude-sonnet-4-5 --no-tools
```

A first word that is not an option is the base. Everything else is passed on as [command line](#command-line) options. The command runs in the session's directory.

It reviews the branch as it is on disk, so edits you have not committed are included. A new file needs a `git add` first. Asked for while the agent is working, it waits for that turn to end.

While it runs, the status line says so. The result is added to the transcript as a message the model can see, so "fix the P1" works as your next prompt. It does not start a turn on its own, and if the agent is busy when the review ends, the message is added after that turn. A failure shows as a notice.

The review sessions are separate `pi -p` processes that load none of your extensions. They use pi's default model unless you pass `--model`, not the session's current one. If you quit pi during a review, sessions that already started run to their end.

## Library

```ts
import { review, type Host } from '@nicknisi/pi-review/core';

const host: Host = {
  // Read-only tools your review sessions get. `[]` is allowed.
  tools: ['read', 'grep'],

  // Run one model session and return its final text.
  async run({ lens, prompt, tools, schema }) {
    const text = await myAgent.run({ prompt, tools });
    return { text, usage: { tokens: 12_000, usd: 0.04 } };
  },

  // A file as it was at the base commit, or undefined if it did not exist.
  async readBase(path) {
    return gitShow(`${base}:${path}`);
  },
};

const result = await review({ diff, head: 'abc123' }, host);
// { version: 1, head, score: 4, findings: [...], dropped: [...], coverage: {...}, files: [...], tools, usage }
```

Produce the diff with `git -c core.quotePath=false diff <base>..<head>` and the default `a/` and `b/` prefixes.

### Input

| Field       | Type       | Default            | What it does                                                                                        |
| ----------- | ---------- | ------------------ | --------------------------------------------------------------------------------------------------- |
| `diff`      | `string`   | required           | The unified diff to review. A diff with no files throws instead of scoring clean.                   |
| `head`      | `string`   | required           | The head commit. Copied into the result so a host can tell which commit a score belongs to.         |
| `lenses`    | `Lens[]`   | one `general` lens | Each lens is a name plus instructions, and runs over every unit of the diff.                        |
| `prior`     | `Result`   | none               | The last result for this change. Files whose review would be the same are carried over, not re-run. |
| `skipRules` | `string[]` | `[]`               | Rule ids to leave out of prompts, for rules a CI lint check already enforces.                       |
| `unitChars` | `number`   | `150000`           | Largest diff sent to one session. Whole files are packed into units, and a file is never split.     |

### Host

| Member           | What it does                                                                                                                                                             |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `run(request)`   | Runs one read-only model session. `request.lens` is the lens name, or `verify` for the second look, so a host can use a different model for each. Return the final text. |
| `readBase(path)` | Returns a file at the base commit. Rules are read from the base so a change cannot edit the rules it is reviewed against.                                                |
| `tools`          | The read-only tools sessions get: any of `read`, `grep`, `find`, `ast_search`. The prompt tells the model which ones it has.                                             |

The engine starts every session at once (lenses times units). A host that needs a concurrency limit should queue inside `run()`.

`request.schema` is a JSON Schema for the reply, for hosts that can enforce one. The engine parses and checks the reply either way.

## Command line

```sh
pi-review --base origin/main              # review this branch against main
pi-review --base origin/main --comment    # print the pull request comment instead
pi-review --base "$BASE_SHA" --state review.json --min-score 5
```

`pi-review` reviews the current branch as it is on disk against a base: its commits, plus uncommitted changes to files git tracks. It takes the diff and the base's files from git, and runs each review session through the `pi` CLI, so it uses whatever models pi is signed in to on that machine.

| Option                               | Meaning                                                                                                               |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| `--base <ref>`                       | What the change is compared against. Default `origin/HEAD`. The review starts from the merge base of this and `HEAD`. |
| `--model <id>`, `--thinking <level>` | Passed to pi for every session. Default: pi's own.                                                                    |
| `--no-tools`                         | Review from the diff alone.                                                                                           |
| `--state <file>`                     | Read the last result from this file and write the new one to it, so a re-run reviews only the files that moved.       |
| `--comment`                          | Print the pull request comment (Markdown) instead of terminal text.                                                   |
| `--json`                             | Print the `Result` as JSON.                                                                                           |
| `--min-score <n>`                    | Exit 1 when the score is below `n`.                                                                                   |

Exit codes: 0 when the review ran, 1 when the score is under `--min-score`, 2 when the review could not run. That includes every session failing, for example when pi is not signed in. With `--json` or `--comment` it also includes nothing to review, and files that changed during the run.

Things to know:

- It reviews what is on disk, because that is what the review sessions read. Uncommitted changes to tracked files are included, and the result's `head` then ends in `-dirty`. A new file git does not track yet is left out, and the terminal output says how many were. `git add` it to include it. To review another branch, check it out first, in a `git worktree` if you don't want to leave yours.
- If a file changes while the review runs, part of the review may rest on another version. The terminal output ends with a note saying so, `--json` and `--comment` fail instead, and the result is not written to `--state`.
- macOS and Linux only for now. On Windows, npm installs pi as `pi.cmd`, which this does not start. The engine at `/core` has no such limit.
- It needs the history back to the merge base, so a CI checkout must not be shallow (`fetch-depth: 0`).
- Sessions get `read`, `grep` and `find`, and load none of the repository's or your own pi extensions, skills, prompt templates or context files. A change under review could otherwise bring its own and steer the reviewer.
- pi's `read` is not limited to the repository. On a machine that reviews other people's changes, run it as a user that cannot read your own files.
- At most 3 sessions run at once, and a session is stopped after 30 minutes.

## GitHub Action

A composite action that runs `pi-review` on a pull request and keeps one comment with the result up to date. It is meant for a self-hosted runner: the machine needs `pi` signed in to a model, plus `gh` and `node`.

```yaml
name: review
on:
  pull_request:
    types: [opened, synchronize, reopened]
concurrency:
  group: review-${{ github.event.pull_request.number }}
  cancel-in-progress: true
permissions:
  contents: read
  pull-requests: write
jobs:
  review:
    # Only branches of this repository. See the warnings below.
    if: github.event.pull_request.head.repo.full_name == github.repository
    runs-on: self-hosted
    steps:
      - uses: actions/checkout@v6
        with:
          ref: ${{ github.event.pull_request.head.sha }}
          fetch-depth: 0
      - uses: nicknisi/pi-extensions/packages/review@main
        with:
          min-score: 5
```

| Input       | Default                                | Meaning                                                                                                              |
| ----------- | -------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `base`      | the pull request's base commit         | What the change is compared against.                                                                                 |
| `model`     | pi's default                           | Model for the review sessions.                                                                                       |
| `min-score` | none                                   | Fail the job when the score is below this. The comment is posted either way.                                         |
| `command`   | `npx --yes @nicknisi/pi-review@latest` | How to start `pi-review`. Point it at an installed copy to skip `npx`.                                               |
| `state-dir` | `~/.cache/pi-review`                   | Where results are kept between runs, so a new push reviews only what moved. This needs a runner that keeps its disk. |

The comment is written with the workflow token, so its author is `github-actions[bot]`. It starts with `Confidence Score: N/5` and names the reviewed commit, so a tool that reads Greptile's summary comment can read this one once it is told that author's name. Later runs update the same comment.

Check out the pull request's head commit, as shown. With the default merge commit, the comment would name a commit that is not the pull request's head.

Two warnings for a runner on your own machine:

- A self-hosted runner runs whatever the workflow says, and a pull request from a fork can change the workflow. On a public repository, keep GitHub's approval requirement for outside contributors on. The `if:` above only keeps out forks that left it in place.
- The review sessions can read any file the runner's user can read, and what they report ends up in a public comment. Run the runner as a user that cannot read your own files.

> **Status.** The script behind the action is tested locally against a stand-in for `gh`. The action itself has not run on a GitHub runner yet.

## How a review runs

1. **Prepare.** Split the diff into files, load the `.greptile/` config that applies to each file from the base commit, drop ignored files, and set aside files whose review would be unchanged since `prior`.
2. **Review.** Pack the remaining files into units and run every lens on every unit through `host.run()`.
3. **Check.** A finding must name a file in the change and a line within 10 lines of a changed hunk, or it moves to `dropped` with the reason. For a file the diff shows no lines of (deleted, renamed without edits, or binary), any line will do. Two reports of the same line count once, and the one that loses also moves to `dropped`. A reply in which no finding names a file and a line counts as a failed session.
4. **Second look.** Every P0 and P1 goes to one more session that has to name the lines that prove it. A finding it does not keep is downgraded to P2, with `was` holding the old priority and `check` holding the reason.
5. **Score.** A fixed table in code turns the findings into the score. No model picks the number.

### Score

| Score | When                            |
| ----- | ------------------------------- |
| 5     | No P0 or P1, and at most one P2 |
| 4     | No P0 or P1, and two or more P2 |
| 3     | One P1                          |
| 2     | Two or more P1, or one P0       |
| 1     | Two or more P0                  |

A review never scores above 3 if a session failed, a reply was not valid JSON, or a file went unreviewed. `coverage.failed` says which.

These thresholds are a starting guess. They have not been tuned against real reviews.

### Re-review

Pass the previous `Result` back as `prior`. A file is carried over only when its hunks, its mode, the rules that apply to it, the lenses and the host's tools are all the same as last time, and either it had no findings or nothing in the change has moved.

A finding can rest on another file, such as a caller that has been fixed since. So once anything in the change moves, files with findings are reviewed again. The reviewer is shown the earlier findings for the files it reads again and has to report one again for it to stand. One it does not report again moves to `dropped`, so the result says what went away. If that session fails, the earlier findings stand.

Files in a unit where a session failed are not recorded, so they are reviewed again on the next run.

The engine keeps no state. Where the result is stored is up to the host.

## `.greptile/` support

Rules are read from the repository, at the base commit, the way [Greptile documents its cascade](https://www.greptile.com/docs/code-review/greptile-config):

- Every directory from the repo root down to the changed file can hold a `.greptile/` folder with `config.json`, `rules.md` and `files.json`. A directory with a legacy `greptile.json` and no `.greptile/` folder is read too.
- Rules, `rules.md` text, `instructions` and `files.json` entries add up from the root down.
- `scope` globs are relative to the directory holding the `.greptile/` folder. A leading `!` excludes.
- `disabledRules` in a child turns off a parent rule by id. A rule with `enabled: false` is off.
- `ignorePatterns` follows `.gitignore` matching, and the nearest folder that sets it replaces its parents'.
- `files.json` entries are listed in the prompt as files to read. Their contents are not inlined.

Not supported:

- **Rules and context kept only in Greptile's dashboard.** They are not in the repository, so the engine cannot see them. Export them into `.greptile/` first.
- `strictness`, `commentTypes`, `effort` and the output section settings. They configure Greptile's own reviewer and are not read.
- Glob patterns do not match dot-directories such as `.github/` with `*` or `**` (node's `path.matchesGlob` defaults).

How Greptile matches `ignorePatterns` and dot-directories in detail has not been compared against `greptile config --json` output. Treat the loader as unverified against the real thing until that comparison is done.

A `config.json` or `files.json` that is not valid JSON throws, naming the file, instead of reviewing without its rules.

## Result

```ts
interface Result {
  version: 1;
  head: string;
  score: 1 | 2 | 3 | 4 | 5;
  findings: Finding[]; // { priority, path, line, title, why, lens, check?, was? }
  dropped: { finding: Finding; reason: string }[];
  coverage: { files: number; reviewed: number; cached: number; failed: { lens: string; error: string }[] };
  files: { path: string; hash: string }[];
  tools: Tool[];
  usage: { ms: number; runs: number; tokens: number; usd: number };
}
```

`usage.tokens` and `usage.usd` are sums of what the host reported from `run()`, and stay 0 if it reports nothing.

### Showing a result

```ts
import { toComment, toText } from '@nicknisi/pi-review/core';

console.log(toText(result)); // for a terminal
await postComment(toComment(result)); // Markdown for a pull request, posted by the host
```

`toComment` starts with `Confidence Score: N/5` and `Last reviewed commit: <head>`, the two lines tools that read Greptile's summary comment look for. Both come before any finding, so a finding's text can't pose as either. Pass the full commit hash as `head` if a tool should match the comment to a commit.

Finding text is written by a model that read the code under review, so both functions treat it as untrusted. It is cut to one line with control characters removed. In the comment, Markdown and HTML characters are escaped, and `@` and `#` are followed by a zero-width space so they don't mention people or link issues. Bare URLs still become links.

## Other exports

`loadRules`, `inScope`, `ignores`, `parseDiff`, `anchored` and `score` are exported from the core for hosts that want one piece, for example to show which rules apply to a path.

## Caveats

- Diff paths must be unquoted (`core.quotePath=false`). Git's quoted form for unusual file names is not decoded.
- Two findings a few lines apart about the same problem count as two.
- The package's root entry (`@nicknisi/pi-review`) is the pi extension. Import `@nicknisi/pi-review/core` from anything that is not pi.
