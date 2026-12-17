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
      if (files.length !== 1 || !pid || alive(Number(pid))) throw new Error('Another host owns this child run');
      fs.unlinkSync(path.join(lock, marker!));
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

// message_end fires before persistence. Count this attempt's replies and verify
// the entire native transcript: a valid suffix alone cannot establish continuity.
export function transcriptSaved(
  file: string,
  manager: SessionManager,
  start: number,
  messages: readonly { role: string }[],
): boolean {
  try {
    const header = manager.getHeader();
    if (!header) return false;
    const entries = manager.getEntries();
    const replies = messages.filter((m) => m.role === 'assistant');
    if (
      !replies.length ||
      entries.slice(start).filter((e) => e.type === 'message' && e.message.role === 'assistant').length !==
        replies.length
    )
      return false;
    const fd = fs.openSync(file, 'r');
    try {
      let end = fs.fstatSync(fd).size;
      for (let i = entries.length - 1; i >= -1; i--) {
        const expected = Buffer.from(JSON.stringify(i === -1 ? header : entries[i]) + '\n');
        end -= expected.length;
        if (end < 0) return false;
        const bytes = Buffer.allocUnsafe(expected.length);
        if (fs.readSync(fd, bytes, 0, bytes.length, end) !== bytes.length || !bytes.equals(expected)) return false;
      }
      return end === 0;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

// Pi appends the continuation input before preparing its first request. Stage
// those writes alongside the original so an incompatible start cannot alter it.
export function stageTranscript(original: string, warn: (message: string) => void) {
  const stat = fs.lstatSync(original, { bigint: true });
  if (!stat.isFile() || stat.size === 0n || stat.nlink !== 1n) throw new Error('Invalid saved child transcript');
  const file = `${original}.${randomUUID()}.pending`;
  fs.copyFileSync(original, file, fs.constants.COPYFILE_EXCL);
  return {
    file,
    accept(manager: SessionManager) {
      const current = fs.lstatSync(original, { bigint: true });
      if (current.dev !== stat.dev || current.ino !== stat.ino || current.ctimeNs !== stat.ctimeNs) {
        throw new Error('Child transcript changed during resume');
      }
      fs.renameSync(file, original);
      manager.setSessionFile(original);
    },
    discard() {
      try {
        fs.rmSync(file, { force: true });
      } catch {
        warn(`Could not remove pending child transcript: ${file}`);
      }
    },
  };
}
