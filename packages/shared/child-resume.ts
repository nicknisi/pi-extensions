import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { AgentSession, SessionManager } from '@earendil-works/pi-coding-agent';

// Publish an already populated directory: rename cannot replace another nonempty
// lease. A late reaper can remove only the exact dead owner's unique marker.
export function claimRun(file: string, alive: (pid: number) => boolean): () => void {
  const lock = `${file}.lease`;
  const owner = `${process.pid}-${randomUUID()}`;
  const temp = `${lock}.${owner}`;
  fs.mkdirSync(temp, { mode: 0o700 });
  try {
    fs.writeFileSync(path.join(temp, owner), '', { flag: 'wx' });
    try {
      fs.renameSync(temp, lock);
    } catch (error) {
      if (!fs.lstatSync(lock).isDirectory()) throw error;
      const files = fs.readdirSync(lock);
      const marker = files[0];
      const pid = marker?.match(/^(\d+)-[\da-f-]{36}$/)?.[1];
      if (marker) {
        if (files.length !== 1 || !pid || alive(Number(pid))) throw new Error('Another host owns this child run');
        fs.unlinkSync(path.join(lock, marker));
      }
      // Windows cannot rename over an empty directory. A racing owner's marker prevents rmdir.
      fs.rmdirSync(lock);
      fs.renameSync(temp, lock);
    }
  } catch (error) {
    fs.rmSync(temp, { force: true, recursive: true });
    throw error;
  }
  return () => {
    try {
      fs.unlinkSync(path.join(lock, owner));
      fs.rmdirSync(lock);
    } catch {
      // Another owner can already have replaced the empty directory.
    }
  };
}

function digest(value: unknown): string {
  const json = JSON.stringify(value, (_key, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(
          Object.keys(item)
            .sort()
            .map((key) => [key, item[key]]),
        )
      : item,
  );
  return createHash('sha256').update(json).digest('hex');
}

/** Inspect the live SDK loadout, not the profile name or the host's extension paths. */
export function childContract(session: AgentSession) {
  const tools = session
    .getAllTools()
    .map(({ sourceInfo, ...tool }) => ({
      ...tool,
      builtin: sourceInfo.source === 'builtin',
      // Pi 1.8 omits outputSchema from getAllTools().
      outputSchema: session.getToolDefinition(tool.name)?.outputSchema,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const skills = session.resourceLoader.getSkills().skills.map(({ name, filePath }) => ({
    name,
    filePath,
    body: fs.readFileSync(filePath, 'utf8'),
  }));
  return {
    version: 1,
    tools: digest({ active: session.getActiveToolNames().sort(), tools }),
    skills: digest(skills),
    prompt: digest(session.systemPrompt),
  };
}

export type ChildContract = ReturnType<typeof childContract>;

// message_end fires before persistence. Match this attempt's replies and tool results and verify
// the entire native transcript: a valid suffix alone cannot establish continuity.
export function transcriptCheckpoint(
  manager: SessionManager,
  start: number,
  messages: readonly { role: string; toolCallId?: string }[],
): string | undefined {
  try {
    const header = manager.getHeader();
    if (!header) return;
    const entries = manager.getEntries();
    const observed = messages.filter((m) => m.role === 'assistant' || m.role === 'toolResult');
    if (!observed.some((m) => m.role === 'assistant')) return;
    let index = 0;
    for (const entry of entries.slice(start)) {
      if (entry.type !== 'message') continue;
      const message = entry.message;
      if (message.role !== 'assistant' && message.role !== 'toolResult') continue;
      const expected = observed[index++];
      if (expected?.role !== message.role) return;
      if (message.role === 'toolResult' && expected.toolCallId !== message.toolCallId) return;
    }
    if (index !== observed.length) return;
    return nativeDigest(header, entries);
  } catch {
    return undefined;
  }
}

function nativeDigest(header: unknown, entries: readonly unknown[]) {
  const hash = createHash('sha256').update(JSON.stringify(header) + '\n');
  for (const entry of entries) hash.update(JSON.stringify(entry) + '\n');
  return hash.digest('hex');
}

// Pi appends the continuation input before preparing its first request. Stage
// those writes alongside the original so an incompatible start cannot alter it.
export function stageTranscript(original: string, warn: (message: string) => void) {
  const stat = fs.lstatSync(original, { bigint: true });
  if (!stat.isFile() || stat.size === 0n || stat.nlink !== 1n) throw new Error('Invalid saved child transcript');
  const file = `${original}.${randomUUID()}.pending`;
  fs.copyFileSync(original, file, fs.constants.COPYFILE_EXCL);
  function removePending() {
    try {
      fs.rmSync(file, { force: true });
    } catch {
      warn(`Could not remove pending child transcript: ${file}`);
    }
  }
  let staged: fs.BigIntStats;
  try {
    staged = fs.lstatSync(file, { bigint: true });
  } catch (error) {
    removePending();
    throw error;
  }
  let rollback: (() => void) | undefined;
  return {
    file,
    accept(manager: SessionManager, checkpoint: string) {
      const pending = fs.lstatSync(file, { bigint: true });
      if (!pending.isFile() || pending.nlink !== 1n || pending.dev !== staged.dev || pending.ino !== staged.ino)
        throw new Error('Pending child transcript replaced during resume');
      const current = fs.lstatSync(original, { bigint: true });
      if (current.dev !== stat.dev || current.ino !== stat.ino || current.ctimeNs !== stat.ctimeNs)
        throw new Error('Child transcript changed during resume');
      const bytes = fs.readFileSync(file);
      const prior = fs.readFileSync(original);
      const expected = nativeDigest(manager.getHeader(), manager.getEntries());
      if (
        manager.getSessionFile() !== file ||
        !bytes.subarray(0, prior.length).equals(prior) ||
        createHash('sha256').update(prior).digest('hex') !== checkpoint ||
        createHash('sha256').update(bytes).digest('hex') !== expected
      )
        throw new Error('Child transcript changed during resume');

      // Publish only the verified bytes, never a path still writable by a preflight hook.
      const next = `${original}.${randomUUID()}.next`;
      const backup = `${original}.${randomUUID()}.backup`;
      try {
        fs.writeFileSync(next, bytes, { mode: 0o600, flag: 'wx' });
        const published = fs.lstatSync(next, { bigint: true });
        fs.writeFileSync(backup, prior, { mode: 0o600, flag: 'wx' });
        const latest = fs.lstatSync(original, { bigint: true });
        if (latest.dev !== stat.dev || latest.ino !== stat.ino || latest.ctimeNs !== stat.ctimeNs)
          throw new Error('Child transcript changed during resume');
        fs.renameSync(next, original);
        // A failed switch can still point the SDK at original. Restore after disposal,
        // once even the SDK's synthetic error reply can no longer append there.
        rollback = () => {
          const now = fs.lstatSync(original, { bigint: true });
          if (now.dev !== published.dev || now.ino !== published.ino || !fs.readFileSync(original).equals(bytes))
            throw new Error('Changed transcript');
          fs.renameSync(backup, original);
        };
        try {
          manager.setSessionFile(original);
          if (
            manager.getSessionFile() !== original ||
            nativeDigest(manager.getHeader(), manager.getEntries()) !== expected
          )
            throw new Error('Child transcript switch failed');
        } catch (error) {
          // Keep any SDK-generated error reply off the published file.
          if (manager.getSessionFile() === original) manager.setSessionFile(file);
          throw error;
        }
        rollback = undefined;
      } finally {
        try {
          fs.rmSync(next, { force: true });
          if (!rollback) fs.rmSync(backup, { force: true });
        } catch {
          warn(`Could not clean up child transcript temporary files: ${original}`);
        }
      }
      this.discard();
    },
    discard() {
      try {
        rollback?.();
      } catch {
        warn(`Could not restore child transcript. Recover the backup alongside ${original}`);
      }
      removePending();
    },
  };
}
