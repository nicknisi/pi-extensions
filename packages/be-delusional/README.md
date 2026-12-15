# @nicknisi/pi-be-delusional

Turn a small ask into a verifiable stretch goal. A background helper checks the project and puts the rewritten prompt in Pi's editor. **Nothing is submitted until you press Enter.**

## Install

```sh
pi install npm:@nicknisi/pi-be-delusional
# Or, from a local checkout after pnpm install:
pi install ~/Developer/pi-extensions/packages/be-delusional
```

Run `/reload` in an existing Pi session. Requires the interactive terminal editor (Pi 1.8 or later). The [standalone skill](https://github.com/nicknisi/skills/tree/main/be-delusional) is optional and independent.

## Use

```text
/be-delusional make startup faster
```

For example, if a project has a recorded cold start of 500 ms, the draft might read:

> Target: Cut median cold startup from 500 ms to 50 ms on the same machine and fixture.
>
> Invariant: Keep every feature available at first input. Don't move the delay to the first keypress.
>
> Proof: Compare 30 cold launches before and after, including time to the first completed interaction. Run the existing startup tests.
>
> Honest floor: If 50 ms is out of reach, isolate and measure the unavoidable cost, justify the lower bound, and show the gap between it and the best verified result.

The [rewrite instructions](./rewrite.md) ask the helper to compare several goals and return just one. For a bug, that might mean preventing the same failure on every affected path, not just fixing the example you reported. The helper checks how someone could pass the proposed test without solving your problem and tightens the draft to rule that out.

The honest floor describes what evidence to bring back if the target is out of reach. That might be a measured limit, a simpler example that disproves a claim, a list of untested cases, or a concrete reason the remaining complexity is necessary. If there's no baseline on file, the draft should ask for a measurement first.

- **`/be-delusional`** uses your latest text request on the current branch. In a fresh chat, provide the task after the command.
- **`/be-delusional <task>`** prioritizes the supplied task. You can keep chatting while the helper works. An animated line above the editor shows elapsed time, the last three tool calls that fit, and the cancel command when space allows. The rising bars indicate activity, not a percentage.
- **`/be-delusional --cancel`** stops the helper or discards a waiting rewrite. It does not clear text already in the editor.

One rewrite at a time. If you type a different draft while waiting, the extension leaves it alone. Finish or stash that draft, then use `/be-delusional` with no arguments to retrieve the rewrite without another model call. Waiting rewrites are in memory only. Navigating with `/tree`, switching sessions, quitting, or reloading clears them and cancels active work.

## How it works

No configuration file, shortcuts, or additional model-facing tools. The extension uses Pi's `@earendil-works/pi-tui` loader for the indicator and `@nicknisi/pi-shared` to start a separate in-memory Pi session with your current model, thinking level, and working directory. That uses model tokens and counts toward session usage. The research and rewrite do not enter the main conversation.

The helper receives the task plus recent user and assistant text and summaries from Pi's active session projection (up to 32,000 characters of background, less on small models). It does not copy images, thinking blocks, or raw tool transcripts. It can use `read`, `grep`, `find`, and `ls`, not a shell or file-editing tools. It can inspect existing benchmarks but cannot run them. This is not a filesystem sandbox: files the helper reads can go to your model provider.

The shared runtime defaults to a 15-minute timeout. It validates the four required fields with TypeBox and can retry malformed output. If the helper fails, Pi shows an error and the editor stays unchanged. Review the proposed numbers and constraints before sending.

To compare drafts across models or prompt changes, use the [five rewrite quality checks](./EVALS.md).
