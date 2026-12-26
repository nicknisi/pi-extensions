---
'@nicknisi/pi-claude-design': major
---

Retired: Anthropic closed standalone Claude Design (`claude.ai/design`) and its MCP server (`https://api.anthropic.com/v1/design/mcp`) on December 14, 2026. This final release removes the `design` skill and OAuth login/token flow, warns once per session on startup, and keeps `/design-logout` and `claude-design-auth logout` so you can delete stored credentials before uninstalling. Remove the `claude-design` entry from `~/.pi/agent/mcp.json` and uninstall the package.
