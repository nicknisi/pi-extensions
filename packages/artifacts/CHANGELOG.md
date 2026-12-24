# @nicknisi/pi-artifacts

## 1.8.4

### Patch Changes

- cd4930e: Register `relay` with `exposure: "deferred"` so it loads on demand via `tool_search`, and trim redundant global `promptGuidelines` across `relay`, `artifacts`, `ask_user_question`, and `dispatch` (keeping parameter details on tool descriptions and schemas).

## 1.8.3

### Patch Changes

- 33c39b3: Load faster in pi: relative imports now name the real `.ts` files, so pi's extension loader no longer probes about 150 missing paths for each import. The compiled `dist/` output still uses `.js`.

## 1.8.2

### Patch Changes

- 6bfdb8e: Renderers now load on first use instead of at every pi startup. Headless Chrome and `gh` shares can be cancelled with Esc and time out after 60 seconds, and gist shares with comments use a private temp directory. Titles containing `&`, `<` or `>` now display correctly in `list`, `/artifacts`, the index page and gist descriptions. `open` now reports the artifact's real kind, and test browsers are also blocked from the `*.localhost` content origins. The dev-only `smoke.mjs` is no longer published.

## 1.8.1

### Patch Changes

- e434bdb: Ship `CHANGELOG.md` in the npm package so pi 1.5 can show what changed under "Extension Updates" after `pi update`.

## 1.8.0

### Minor Changes

- f4e0041: The `answer` action can now reply inline to any sent review comment, not just questions, and the review panel shows those replies.

## 1.7.0

### Minor Changes

- 77daa28: Mermaid diagrams render with Pele at write time instead of the Mermaid CDN script: they work offline, follow the reader's Light / Dark toggle without re-rendering, and a diagram Pele can't render shows as code.

## 1.6.0

### Minor Changes

- 022ba46: Comments now carry screenshots. Adding a pinned or text comment captures a PNG of its region as the reviewer saw it (selected text tinted), stores it in `.pi/artifacts/<slug>.clips/`, and names it in the feedback message so the agent can read it.
- 02c7f71: Artifacts now open in a review page that frames the artifact on its own origin. An artifact's scripts (including raw HTML in Markdown and CDN scripts) can no longer call the review API, so they can't send reviews, make gists, or touch your clipboard on your behalf. Comments, pins, decisions, screenshots, and shares work as before; a live reload now leaves your drafts and composer untouched, and links to other sites open in a new tab.

### Patch Changes

- 5269b48: Harden the artifact server: refuse requests whose `Host` isn't the server itself (blocks DNS rebinding), pin mermaid to an exact version with an integrity hash, and restart on the project's previous port so tabs left open across a restart or `/new` reconnect and keep their drafts.
- 8913371: Each artifact now runs on an origin of its own, so a script in one artifact can't read another artifact's page, source, or share image. In browsers that can't resolve `*.localhost` (Safari), artifacts are sandboxed into an opaque origin instead. The reader's theme and text size are remembered by the review page, so they carry from one artifact to the next.

## 1.5.4

### Patch Changes

- b67617e: Adopt pi 1.x tool metadata. Rarely used tools (`list_agent_runs`, `read_agent_url`, `ast_search`, `ast_rewrite`, `codesearch`, `codefetch`, `llm_council`, `fleet`, `workflow`) register as `deferred`, so they stay out of the system prompt when the built-in `tool_search` is on; without it they are declared directly as before (new `declareUnlessSearchable` helper in pi-shared). Every tool in these packages gains `annotations` for permission extensions (worst-case hints for `dispatch` and `workflow`), and `list_agent_runs` returns `structuredContent` for codemode scripts.

## 1.5.3

### Patch Changes

- 561fad7: Declare `typebox` as a `"*"` peer dependency instead of a direct dependency so pi's host-provided copy is used (fixes the extension loader warning about duplicate runtime modules).

## 1.5.2

### Patch Changes

- 7bc88c0: Ship `events.ts` in the published package. 1.5.0 and 1.5.1 omitted it from `files`, so pi failed to load the extension from npm with `Cannot find module './events.js'`.

## 1.5.1

### Patch Changes

- 1da664c: Prompt guidance now tells the agent when to attach `decisions`: whenever an artifact presents options or trade-offs the user must choose between, instead of asking in the terminal. The tool snippet also mentions collecting choices.

## 1.5.0

### Minor Changes

- 63683e3: Expose an optional session-scoped artifacts service for direct HTML publishing, question answers, and owned async feedback. Preserve the ordinary tool route and prevent concurrent feedback delivery from duplicating or erasing drafts.

  Fix artifact pages that never finished loading once a few were open: each tab held two permanent live-update streams, exhausting the browser's per-host connection limit. Pages now share one stream, release it while hidden, and replay missed reloads and annotation changes on return; already-written pages are upgraded when served.

## 1.4.1

### Patch Changes

- d95de12: Block `launch_browser`/`navigate_browser` calls aimed at the artifact server so artifacts stay in the user's default browser and profile instead of a managed test browser.

## 1.4.0

### Minor Changes

- 36ddd43: Add artifact-wide comments, keep and question intents, visual pins, retained sent feedback, and agent answers in the browser. Add decision controls, expandable source evidence, and comparison with the previous revision. Preserve drafts during saving, sending, and live updates, and reject conflicting browser saves. Use an inline review composer with visible feedback types, a single send action, and themed rendered revision previews with expandable source changes.

  Redesign Markdown artifacts with the Confetti reader, an offline-embedded font, section navigation, light/dark and reading-size controls, and code-copy buttons. Keep custom HTML and the index unchanged, and preserve review drafts while switching themes.

## 1.3.0

### Minor Changes

- ac87275: Persistent artifact access in the TUI. After `create`/`update`/`open`, the artifact's title appears in the footer as an OSC 8 hyperlink to its localhost URL (replacing the previous one). `/artifacts` is now an in-TUI picker over all generated artifacts — Enter opens the pick in the browser and pins it as the footer status; the browser index page remains the no-UI/empty fallback.

## 1.2.0

### Minor Changes

- ede2c77: Add an annotation + feedback loop to artifacts. Served artifact pages now carry an inert comment layer (injected at serve time, never written to the stored file): select text, comment, and submit to send the composed markdown back to the agent as a follow-up message. Comments persist to a `<slug>.annotations.json` sidecar and survive live reloads and restarts; stale comments (whose quoted text no longer appears) are flagged. New endpoints `PUT /api/annotations`, `POST /api/feedback`, and `POST /api/render` (GFM preview); markdown artifacts also write a `<slug>.md` source mirror for source-line references. `share` (clipboard and gist) bakes current comments into the shared file — highlights plus a read-only comments panel — with an `annotations: false` opt-out. Served artifact pages also carry a Share button (Copy image / Copy PDF / Copy file / Create gist link) via `POST /api/share`, so sharing no longer requires an agent round-trip. Image renders with the comments panel open; PDF prints with a Review comments section appended. New `pdf` share method on the tool as well.

## 1.1.0

### Minor Changes

- e4e2a96: Add a `share` action for artifacts: copy the self-contained HTML to the clipboard, reveal the file in the OS file manager, upload as a GitHub gist, or screenshot the rendered artifact to a PNG.

## 1.0.2

### Patch Changes

- 74e29ab: Publish compiled JS alongside the TypeScript sources.

  `exports` now resolves to `./dist/index.js` and `./dist/index.d.ts`, while the
  `pi` manifest keeps pointing at `./index.ts`. pi is unaffected — it loads
  extensions through jiti, which transpiles TypeScript on the fly, and local path
  installs still need no build step.

  This fixes every _other_ consumer. Node refuses to strip types inside
  `node_modules` (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`), so anything
  `tsc`-built that imported one of these packages crashed at runtime on the raw
  sources. Bundlers and type resolution get a proper entry point too.

- 25787d2: Compile under `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes`. Unchecked indexed reads are now narrowed or explicitly asserted where the index is in range by construction, and optional properties that can legitimately hold `undefined` declare it. Packages ship raw TypeScript, so this also affects how consumers typecheck against them; runtime behavior is unchanged.

## 1.0.1

### Patch Changes

- cdfbc22: Resolve user config through pi's `getAgentDir()` instead of hardcoding `~/.pi/agent`, so these extensions honor `PI_CODING_AGENT_DIR` and work under harnesses that relocate the agent dir. Behavior is unchanged when the variable is unset.

  `artifacts` resolves diff2html's stylesheet with a direct `import.meta.resolve(...)` call instead of `createRequire`, keeping it loadable under jiti and in single-file bundles.

  `chat-input` now supports prefixes of any cell width. The layout math previously assumed a 1-cell prefix, so a two-cell `prefix` (e.g. `❮❯`) overflowed the box by one cell and under-indented continuation lines. Rendering is unchanged for 1-cell prefixes.

- 648e6df: Add repository/homepage metadata, MIT license field, and oxfmt-canonical package.json formatting for npm provenance links.
