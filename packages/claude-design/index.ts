/**
 * Retired. Anthropic closed standalone Claude Design (claude.ai/design) and its
 * MCP server (api.anthropic.com/v1/design/mcp) on December 14, 2026.
 *
 * This stub warns once per session and keeps /design-logout so existing installs
 * keep loading cleanly and can delete stored credentials before uninstalling.
 */
import { rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

const RETIREMENT_NOTICE =
  '@nicknisi/pi-claude-design is retired: standalone Claude Design and its MCP server closed on December 14, 2026. Run /design-logout to delete stored credentials, remove the claude-design entry from mcp.json, and uninstall this package.';

function credentialsPath(): string {
  return (
    process.env['PI_CLAUDE_DESIGN_CREDENTIALS'] || join(homedir(), '.config', 'pi-claude-design', 'credentials.json')
  );
}

export default function claudeDesignExtension(pi: ExtensionAPI) {
  pi.on('session_start', async (_event, ctx) => {
    if (ctx.hasUI) ctx.ui.notify(RETIREMENT_NOTICE, 'warning');
  });

  pi.registerCommand('design-logout', {
    description: 'Delete stored Claude Design credentials (package is retired)',
    handler: async (_args, ctx) => {
      const path = credentialsPath();
      await rm(path, { force: true });
      if (ctx.hasUI) ctx.ui.notify(`Removed ${path}`, 'info');
    },
  });
}
