# @nicknisi/pi-claude-design

## 1.0.0

### Major Changes

- d2364b0: Retired: Anthropic closed standalone Claude Design (`claude.ai/design`) and its MCP server (`https://api.anthropic.com/v1/design/mcp`) on December 14, 2026. This final release removes the `design` skill and OAuth login/token flow, warns once per session on startup, and keeps `/design-logout` and `claude-design-auth logout` so you can delete stored credentials before uninstalling. Remove the `claude-design` entry from `~/.pi/agent/mcp.json` and uninstall the package.

## 0.1.5

### Patch Changes

- 33c39b3: Load faster in pi: relative imports now name the real `.ts` files, so pi's extension loader no longer probes about 150 missing paths for each import. The compiled `dist/` output still uses `.js`.

## 0.1.4

### Patch Changes

- 8f130d1: `/design-login` reports its code paste prompt as a login (`blockedKind: "auth"`), so terminals with program status (OSC 7501) show it as one instead of as a question. Needs pi 1.6.1 to take effect; older pi ignores the option.

## 0.1.3

### Patch Changes

- 6bfdb8e: `/design-login` now shows the authorization URL and no longer crashes pi when no browser opener is available. Token refreshes are serialized across processes, credentials are written atomically with mode 0600, token requests time out after 15s, and malformed credential files are treated as logged out.

## 0.1.2

### Patch Changes

- e434bdb: Ship `CHANGELOG.md` in the npm package so pi 1.5 can show what changed under "Extension Updates" after `pi update`.

## 0.1.1

### Patch Changes

- b67617e: shared: remove `hideLabeledSection`, `scheduleHideLabeledSection`, `clearHideTimers`, and `RequestRenderable`; their only use was pi's `[Themes]` banner, removed in pi 0.99. claude-design: setup and the `design` skill target pi's built-in MCP support (`!command` headers, `mcp__claude_design__*` tool names) instead of pi-mcp-adapter.

## 0.1.0

### Minor Changes

- 743ce71: New package: Claude Design (claude.ai/design) in pi via Anthropic's official MCP server. Adds a `design` skill that drives the full brief → artboards → preview → iterate → implement workflow, `/design-login`/`/design-status`/`/design-logout` commands, and a dependency-free `claude-design-auth` CLI whose `token` command wires into pi-mcp-adapter as a `!command` Authorization header. Same PKCE flow as Claude Code's `/design-login`; tokens refresh lazily, only when the server is actually used.
