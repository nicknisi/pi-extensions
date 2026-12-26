#!/usr/bin/env node
/**
 * Retired CLI for @nicknisi/pi-claude-design.
 *
 * Keeps `logout` working so existing users can remove stored credentials;
 * every other command prints the retirement notice and exits non-zero.
 */
import { rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const storePath =
  process.env['PI_CLAUDE_DESIGN_CREDENTIALS'] || join(homedir(), '.config', 'pi-claude-design', 'credentials.json');

const cmd = process.argv[2] || 'token';

if (cmd === 'logout') {
  try {
    await rm(storePath, { force: true });
    console.log(`Removed ${storePath}`);
    process.exit(0);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

console.error(
  '@nicknisi/pi-claude-design is retired: standalone Claude Design and its MCP server closed on December 14, 2026.\n' +
    'Remove the claude-design entry from ~/.pi/agent/mcp.json, run `claude-design-auth logout` to delete stored credentials, and uninstall this package.\n' +
    'Move or download old projects at https://claude.ai/artifacts/design',
);
process.exit(1);
