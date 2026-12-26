# @nicknisi/pi-claude-design (retired)

Anthropic closed standalone Claude Design (`claude.ai/design`) on December 14, 2026 and folded Claude Design into Claude Artifacts ([https://claude.ai/artifacts/design](https://claude.ai/artifacts/design)). The standalone MCP server (`https://api.anthropic.com/v1/design/mcp`) now reports version `closed` and rejects every tool call with a migration notice, and Claude Code v2.1.349 removed `/design-login`, `/design consent`, and `/design revoke`.

To move or download your existing standalone projects, follow Anthropic's migration guide: [Move from standalone Claude Design to Claude](https://support.claude.com/en/articles/17440474-move-from-standalone-claude-design-to-claude).

This final release removes the `design` skill and the OAuth login/token flow, warns once per session on startup, and keeps `/design-logout` and `claude-design-auth logout` working so you can delete stored credentials before uninstalling.

## Uninstall

1. Delete stored credentials by running `/design-logout` in pi, `claude-design-auth logout`, or:

   ```sh
   rm -f ~/.config/pi-claude-design/credentials.json
   ```

   You can also revoke access from your Claude account's connected-apps settings.

2. Remove the `claude-design` entry from `~/.pi/agent/mcp.json`.

3. Remove the package from pi:

   ```sh
   pi remove npm:@nicknisi/pi-claude-design      # installed from npm
   pi list                                       # installed from a local path: find it here,
   pi remove /path/to/packages/claude-design     # then remove that path
   ```
