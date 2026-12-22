# @nicknisi/pi-ask-user-question

A fork of [`@juicesharp/rpiv-ask-user-question`](https://github.com/juicesharp/rpiv-mono/tree/main/packages/rpiv-ask-user-question) (MIT, by juicesharp) that adds an **AFK timeout**: if you don't touch a question for 5 minutes, the dialog closes and the agent picks its recommended option (or best judgment) and keeps going. Everything else is upstream's dialog: option descriptions, previews, notes, typed answers, collapse.

## Fork notes

**AFK timeout.** Each `ask_user_question` call starts a 5-minute timer. The first key the dialog receives (including the collapse key) stops it for that call, so once you engage there's no time limit. An answer sent through the `ask-user-question:answer` event also ends the wait. When the timer fires, the dialog closes and the model receives:

> The user is away: nobody touched these questions for 5 minutes. Keep going rather than stopping to wait: pick your recommended option (or best judgment) for each question and proceed with the work, including design, direction, and scope choices on reversible work (local edits, tests, git commits/branches). State what you chose so the user can review or redirect when they return. Only pause on unrequested destructive, irreversible, or external actions (deleting data outside version control, messaging people, deploying/publishing, or spending money).

The result's `details` are `{ answers: [], cancelled: false, timedOut: true }`, and the transcript shows `⏱ no answer within 5 minutes, agent moved on`. You can override that message with `timeoutMessage` in `~/.pi/agent/configs/ask-user-question.json`. The timeout idea comes from [fitchmultz/pi-ask-question](https://github.com/fitchmultz/pi-ask-question). The timeout is fixed at 5 minutes and only applies in the terminal UI; questions shown through an RPC host's own dialogs wait indefinitely, as upstream does.

Only keys the dialog receives count. Scrolling the transcript (the mouse wheel in fullscreen, or your terminal's scrollback) or just reading doesn't, because Pi handles those before the extension sees them. If you need longer than 5 minutes to read before answering, press any key in the dialog first, such as an arrow.

When two questionnaires are open at once (one inline, one as an overlay), the inline one doesn't time out until the others close: closing it makes Pi focus its main editor, which would strand the overlay you may be answering. Aborting the tool call (Esc) also closes the dialog, as a cancel.

**Other differences from upstream:**

- Config lives at `~/.pi/agent/configs/ask-user-question.json` instead of `~/.config/rpiv-ask-user-question/config.json` (same keys). See [docs/configuration.md](docs/configuration.md).
- The two `@juicesharp/rpiv-config` helpers it used are vendored into `config.ts`, because that package ships raw `.ts` that this repo's build can't compile.
- `@juicesharp/rpiv-i18n` stays an optional peer: if it's installed, the dialog is translated as upstream. Its specifier is held in a variable so the typecheck doesn't follow it, and the 3 upstream tests that switch locales were dropped.
- Fixes for upstream bugs found in review: keys typed while the dialog is collapsed no longer edit a hidden typed answer; Undo can't bring another tab's note into the global note; moving past a blank multi-select question leaves it unanswered instead of answering "(no input)"; and `Ctrl+G` won't open the external editor for a dialog that an answer already closed. Regression tests are in `fork-fixes.test.ts`.
- Translations need `@juicesharp/rpiv-i18n` resolvable from this package's folder (for a local-checkout install, install it in the checkout). A missing SDK is silent; one that is installed but fails to load prints a warning.
- Code follows this repo's conventions (oxfmt, `.js` import specifiers, strict tsconfig with `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes`). Behavior changes are marked with `Fork:` comments.
- Upstream's test helpers (`@juicesharp/rpiv-test-utils`, not on npm) are copied into `test-utils/`, minus their global `HOME` swap. Tests that write config use a temp `PI_CODING_AGENT_DIR` instead.

**Upstream base:** [`juicesharp/rpiv-mono@1a4add9`](https://github.com/juicesharp/rpiv-mono/tree/1a4add9/packages/rpiv-ask-user-question) (package version 2.15.0 plus later commits on `main`). To port an upstream change, diff `packages/rpiv-ask-user-question` from that commit to the new one and apply it here by hand, then update this line.

The rest of this README is upstream's, with links pointed at the local docs.

Let the model ask you instead of guessing. This extension gives [Pi Agent](https://github.com/badlogic/pi-mono) one tool — `ask_user_question` — that opens a terminal dialog of up to four questions with written-out options, and hands your choices back as structured data. Install it if you would rather spend fifteen seconds picking than an hour undoing a wrong assumption.

## Install

```sh
pi install npm:@nicknisi/pi-ask-user-question
```

Restart your Pi session. Remove `npm:@juicesharp/rpiv-ask-user-question` first if you have it: both register `ask_user_question`.

## Quick start

Nothing to set up — the tool is live as soon as Pi restarts. Hand the model a task with a real decision buried in it:

> Add caching to the API client.

Rather than picking a strategy on your behalf, the model calls `ask_user_question` and a dialog takes over the bottom of your terminal. Move with `↑`/`↓`, choose with `Enter`, press `n` to attach a note to a question or a global note from the Submit tab, or land on `Type something.` to answer in your own words. In a multi-select question, typed custom text is selected automatically and submitted together with checked options. While typing, `Shift+Enter` adds a line, `Ctrl+G` opens Pi's configured external editor, and `Ctrl+U` clears the draft; browsing another option and returning keeps what you wrote. `Esc` abandons the questionnaire entirely.

When the questionnaire begins waiting in an interactive TTY, it emits one standard terminal BEL (`\x07`). Your terminal configuration determines whether that appears as an audible alert, a visual alert, or nothing; redirected and non-TTY output is untouched.

![Single question in the dialog: the tab strip reads Feature Type, Design Tab, Testing, Release, Submit; the question Which real development task are we planning right now? sits above four numbered options — Bug fix (Recommended), New feature, Refactor, Perf tuning — each with a one-line description, followed by the appended Type something. row](https://raw.githubusercontent.com/juicesharp/rpiv-mono/main/packages/rpiv-ask-user-question/docs/single-question.jpg)

When the model asks several things at once, `Tab` moves between them and a Submit tab reviews everything before it goes back:

![Submit tab of a four-question dialog: a Review your answers list showing Feature Type set to Bug fix and Testing set to Unit tests plus Integration tests, a warning naming Design Tab and Release as still unanswered, a picker offering Submit answers or Cancel, and a dim bottom key-hint row including n to add a note](https://raw.githubusercontent.com/juicesharp/rpiv-mono/main/packages/rpiv-ask-user-question/docs/submit-tab.jpg)

## What you get

- **Typed options instead of a wall of prose** — each question carries 2-4 authored choices, and every choice comes with a description of what it means or what it costs you.
- **You can always answer in your own words**. A `Type something.` row is appended to every question. On multi-select questions, it keeps checked options and custom text in the same answer. The row widens to the full pane while you type, keeps its multiline draft visible while you browse, and supports Pi's `Shift+Enter` newline and `Ctrl+G` external-editor flows.
- **Compare real artifacts, not just labels** — an option can carry a markdown `preview` (ASCII mockup, code, diagram, config) that renders in a bordered box beside the option list.
- **One interruption, not five** — up to four questions arrive in a single tabbed dialog, and the Submit tab lists your answers and names anything still blank before you commit.
- **Notes on any answer — or on all of them** — `n` opens a multiline note editor on any question tab, and on the Submit tab it opens one global note for the whole questionnaire. Per-question notes reach the model as `user notes: <text>`, the global note as `global note: <text>`; neither marks a question answered.
- **Keep reading while you answer** — the question opens below the transcript, and `PageUp`/`PageDown` or the mouse wheel keep scrolling the conversation; `Ctrl+]` shrinks the dialog to one line when you want more room, then brings it back with your answers intact.
- **Works outside the terminal too** — in RPC and ACP hosts such as the VS Code pendant or Zed the questionnaire walks through the host's native dialogs (notes are terminal-only and do not carry over), and in non-interactive runs the tool is removed from the model's tool list instead of failing every call.

## Configuration

Optional. Settings live in `~/.pi/agent/configs/ask-user-question.json`; the file is read, never written.

| Setting                     | What it does                                                                                                                         | Default                  |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------ |
| `collapseKey`               | Key that collapses and expands the dialog. Accepts Pi keybinding ids such as `alt+o`; `"off"` disables the shortcut.                 | `"ctrl+]"`               |
| `notesKey`                  | Key that opens the notes editor. Any single character, including non-Latin ones such as `т`, or a Pi keybinding id such as `ctrl+n`. | `"n"`                    |
| `timeoutMessage`            | Message returned to the model when the 5-minute AFK timeout fires. Non-empty string replaces the built-in timeout message.           | built-in timeout message |
| `guidance.description`      | Full replacement for the tool description the model sees. A non-empty string replaces the built-in text entirely — no merging.       | built-in description     |
| `guidance.promptSnippet`    | One-line description of the tool in the system prompt — tune how eagerly the model asks.                                             | built-in snippet         |
| `guidance.promptGuidelines` | Usage guidelines given to the model, as a list of strings.                                                                           | 4 built-in guidelines    |

```json
{ "collapseKey": "alt+o" }
```

Malformed JSON falls back to the defaults with a warning; an individual unusable value is silently dropped back to its default. Never an error.

## Reference

- [Tool schema](docs/tool-schema.md) — parameters, limits, reserved labels, validation errors, the result envelope, and the `ask-user-question:prompt` event.
- [Keyboard and layout](docs/keyboard.md) — every key, the rows the dialog appends, notes, collapse mode, and how previews and overflow adapt to terminal size.
- [Configuration](docs/configuration.md) — file lookup, the `collapseKey` grammar, the `guidance.*` prompt overrides, and how invalid values are handled.
- [Hosts and runtime behavior](docs/hosts.md) — terminal vs RPC vs non-interactive, what degrades in each, and the load-failure envelopes.
- [Localization](docs/localization.md) — the nine shipped languages, how the locale is chosen, and how to add one.

## Requirements

- Node.js 22 or newer.
- Pi Agent, with an interactive terminal or an RPC/ACP host. Non-interactive runs never see the tool.
- A terminal at least 100 columns wide for side-by-side previews; narrower terminals stack the preview under the options.

No native dependencies, no compiler, no API keys — the extension makes no model calls of its own.

## Troubleshooting

**The model says the questionnaire UI failed to load and asks its questions as chat text.** The dialog's modules were replaced on disk while Pi was running, usually by a package-manager install touching the store. Repair the install if it is broken, then restart Pi; the failure is not recoverable inside the running process.

**`Ctrl+]` does nothing.** On keyboard layouts where `]` sits on the shifted layer (Latin American among them) the default is unreachable. Set `collapseKey` to something you can type, for example `"alt+o"`.

## Related

- [`@juicesharp/rpiv-i18n`](https://www.npmjs.com/package/@juicesharp/rpiv-i18n) — optional; installing it renders the dialog chrome in your language and adds `/languages`.
- [`@juicesharp/rpiv-pi`](https://www.npmjs.com/package/@juicesharp/rpiv-pi) — the umbrella package whose workflow skills use `ask_user_question` as their developer checkpoint. `/rpiv-setup` offers to install this extension.

## License

MIT — see [LICENSE](LICENSE). Original work copyright juicesharp; fork changes by Nick Nisi.
