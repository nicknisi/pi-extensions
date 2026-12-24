import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { afterEach, expect, it, vi } from 'vitest';
import relay, { createResumableSessionChecker } from './index.ts';
import {
  ackClaimedLetter,
  appendAudit,
  awaitReceipt,
  claimInbox,
  deposit,
  outgoingAskIds,
  pendingAsks,
  readClaimedLetter,
  readOutgoingAsk,
  recoverInboxClaims,
  trackIncomingAsk,
  unreadCount,
  type Letter,
} from './mailbox.ts';
import { deriveAddr, readRecord, removeRecord, writeRecord, type SessionRecord } from './registry.ts';
import { RelayDirectoryHandle } from './filesystem.ts';

vi.mock('@earendil-works/pi-coding-agent', () => ({
  getAgentDir: () => process.env.PI_RELAY_DIR!,
}));

type Result = { content: Array<{ text: string }>; details: Record<string, unknown> };
type Execute = (
  id: string,
  args: Record<string, unknown>,
  signal: AbortSignal | undefined,
  update: undefined,
  ctx: ExtensionContext,
) => Promise<Result>;
type Handler = (event: unknown, ctx: ExtensionContext) => unknown;
type CommandHandler = (args: string, ctx: unknown) => Promise<void>;
const fixtures: string[] = [];
const shutdowns: Array<() => unknown> = [];
const originalRoot = process.env.PI_RELAY_DIR;
afterEach(async () => {
  for (const shutdown of shutdowns.splice(0)) await shutdown();
  vi.restoreAllMocks();
  if (originalRoot === undefined) delete process.env.PI_RELAY_DIR;
  else process.env.PI_RELAY_DIR = originalRoot;
  for (const root of fixtures.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
function fixture(): string {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-extension-')));
  fixtures.push(root);
  process.env.PI_RELAY_DIR = root;
  return root;
}
function peer(id = 'peer'): SessionRecord {
  const now = Date.now();
  return {
    addr: deriveAddr('/work', id),
    sessionId: id,
    name: `Peer ${id}`,
    cwd: '/work',
    pid: process.pid,
    startedAt: now,
    lastSeenAt: now,
    status: 'idle',
    offline: true,
  };
}
type SentMessage = { message: Record<string, unknown>; options: Record<string, unknown> | undefined };
function start() {
  const handlers = new Map<string, Handler>();
  let execute!: Execute;
  let parameters: unknown;
  let branch: unknown[] = [];
  const sends: SentMessage[] = [];
  const entries: Array<{ customType: string; data: unknown }> = [];
  const commands = new Map<string, CommandHandler>();
  const ctx = {
    cwd: '/work',
    sessionManager: {
      getSessionId: () => 'self',
      getSessionFile: () => '/work/self.jsonl',
      getCwd: () => '/work',
      getBranch: () => branch,
    },
  } as unknown as ExtensionContext;
  const api = {
    on: (name: string, handler: Handler) => {
      handlers.set(name, handler);
    },
    getSessionName: () => 'Self',
    registerTool: (tool: { execute: Execute; parameters: unknown }) => {
      execute = tool.execute;
      parameters = tool.parameters;
    },
    registerCommand: (name: string, command: { handler: CommandHandler }) => {
      commands.set(name, command.handler);
    },
    appendEntry: (customType: string, data: unknown) => {
      entries.push({ customType, data });
    },
    registerMessageRenderer: () => {},
    registerEntryRenderer: () => {},
    sendMessage: (message: Record<string, unknown>, options?: Record<string, unknown>) => {
      sends.push({ message, options });
      branch.push({ ...message, type: 'custom_message' });
    },
  } as unknown as ExtensionAPI;
  relay(api);
  const emit = (name: string) => handlers.get(name)?.({}, ctx);
  emit('session_start');
  shutdowns.push(() => emit('session_shutdown'));
  return {
    api,
    run: (args: Record<string, unknown>, signal?: AbortSignal) => execute('fixture-call', args, signal, undefined, ctx),
    setBranch: (entries: unknown[]) => {
      branch = entries;
    },
    emit,
    sends,
    entries,
    command: (name: string, args: string) => commands.get(name)!(args, { hasUI: true }),
    parameters,
  };
}
function delivery(l: Letter) {
  return { type: 'custom_message', customType: 'relay:delivery', details: l };
}

it('serializes live presence, skips duplicate events and drains before going offline', async () => {
  const root = fixture();
  const host = start();
  const addr = deriveAddr('/work', 'self');
  const writes = vi.spyOn(RelayDirectoryHandle.prototype, 'writeFileAtomicAsync');
  vi.spyOn(host.api, 'getSessionName').mockReturnValue('Renamed');
  const working = host.emit('agent_start');
  host.emit('agent_start');
  const renamed = host.emit('session_info_changed');
  host.emit('session_info_changed');
  await working;
  await renamed;
  expect(readRecord(root, addr)).toMatchObject({ status: 'working', name: 'Renamed' });
  expect(writes).toHaveBeenCalledTimes(2);
  expect(writes.mock.calls.map(([, data]) => JSON.parse(data).name)).toEqual(['Self', 'Renamed']);
  host.emit('agent_settled');
  host.emit('agent_start');
  await host.emit('session_shutdown');
  expect(writes.mock.calls.map(([, data]) => JSON.parse(data).status)).toEqual([
    'working',
    'working',
    'idle',
    'working',
    'idle',
  ]);
  expect(readRecord(root, addr)).toMatchObject({ status: 'idle', offline: true, name: 'Renamed' });
  await host.emit('session_start');
  expect(readRecord(root, addr)?.offline).toBeUndefined();
});

it('lets the turn proceed after publication but waits for the flush before the next write', async () => {
  fixture();
  const host = start();
  let finish!: () => void;
  const flushing = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const writes = vi
    .spyOn(RelayDirectoryHandle.prototype, 'writeFileAtomicAsync')
    .mockImplementationOnce(async (_file, _data, published) => {
      published!();
      await flushing;
    });
  try {
    await host.emit('agent_start');
    host.emit('agent_settled');
    await Promise.resolve();
    expect(writes).toHaveBeenCalledTimes(1);
  } finally {
    finish();
  }
  await host.emit('session_shutdown');
  expect(writes).toHaveBeenCalledTimes(3);
});

it('retries a failed presence update and still refreshes unchanged heartbeats', async () => {
  const root = fixture();
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    const host = start();
    const writes = vi
      .spyOn(RelayDirectoryHandle.prototype, 'writeFileAtomicAsync')
      .mockRejectedValueOnce(new Error('I/O'));
    await host.emit('agent_start');
    await host.emit('agent_start');
    expect(readRecord(root, deriveAddr('/work', 'self'))?.status).toBe('working');
    vi.advanceTimersByTime(15_000);
    await host.emit('agent_start');
    expect(writes).toHaveBeenCalledTimes(3);
    await host.emit('session_shutdown');
  } finally {
    vi.useRealTimers();
  }
});

it('retries a failed final flush before shutdown returns', async () => {
  const root = fixture();
  const host = start();
  vi.spyOn(RelayDirectoryHandle.prototype, 'writeFileAtomicAsync').mockRejectedValueOnce(new Error('I/O'));
  await host.emit('session_shutdown');
  expect(readRecord(root, deriveAddr('/work', 'self'))?.offline).toBe(true);
});

it('keeps the tool schema free of keywords OpenAI strict mode rejects', () => {
  fixture();
  expect(JSON.stringify(start().parameters)).not.toContain('uniqueItems');
});

it('registered discovery, exact sessionId send, watch, and invalid-limit recovery work together', async () => {
  const root = fixture();
  const p = peer();
  const host = start();
  writeRecord(root, p);
  const listing = await host.run({ action: 'list-cwd', sessionIds: [p.sessionId] });
  expect(listing.details.sessions).toMatchObject([{ sessionId: p.sessionId, address: p.addr, presence: 'offline' }]);
  const sent = await host.run({ action: 'send', to: p.sessionId, message: 'fixture summary' });
  expect(sent.details).toMatchObject({ target: p.addr, receipt: 'queued' });
  const claim = claimInbox(root, p.addr)!;
  expect(readClaimedLetter(root, p.addr, claim.claimToken, claim.fileTokens[0]!)?.id).toBe(sent.details.messageId);
  expect((await host.run({ action: 'watch', to: p.sessionId })).content[0]!.text).toContain('Watching');
  expect((await host.run({ action: 'list', limit: 0 })).details.outcome).toBe('error');
  expect((await host.run({ action: 'list', presence: 'all' })).details.outcome).toBe('success');
});

it('replies to ordinary messages after reload, excludes sibling branches, and preserves unrelated asks', async () => {
  const root = fixture();
  const p = peer();
  const host = start();
  writeRecord(root, p);
  const l: Letter = {
    id: 'ordinary-full-id',
    kind: 'message',
    body: 'hello',
    ts: Date.now(),
    from: { addr: p.addr, name: p.name, cwd: p.cwd },
  };
  const ask: Letter = { ...l, id: 'unrelated-ask', kind: 'ask' };
  trackIncomingAsk(root, deriveAddr('/work', 'self'), ask);
  host.setBranch([delivery(l)]);
  await host.emit('session_shutdown');
  await host.emit('session_start');
  writeRecord(root, p);
  const reply = await host.run({ action: 'reply', replyTo: l.id, message: 'answer' });
  expect(reply.details).toMatchObject({ replyTo: l.id, receipt: 'queued', target: p.addr });
  const claim = claimInbox(root, p.addr)!;
  expect(readClaimedLetter(root, p.addr, claim.claimToken, claim.fileTokens[0]!)).toMatchObject({
    kind: 'reply',
    replyTo: l.id,
  });
  expect(pendingAsks(root, deriveAddr('/work', 'self'))).toHaveLength(1);
  host.setBranch([]);
  expect((await host.run({ action: 'reply', replyTo: l.id, message: 'different answer' })).content[0]!.text).toContain(
    'active conversation',
  );
  expect(pendingAsks(root, deriveAddr('/work', 'self'))).toHaveLength(1);
});

it('preserves ask correlation and refuses ambiguous pending asks without depositing', async () => {
  const root = fixture();
  const p = peer();
  const host = start();
  writeRecord(root, p);
  const self = deriveAddr('/work', 'self');
  const ask: Letter = {
    id: 'ask-111',
    kind: 'ask',
    body: 'question',
    ts: Date.now(),
    from: { addr: p.addr, name: p.name, cwd: p.cwd },
  };
  trackIncomingAsk(root, self, ask);
  trackIncomingAsk(root, self, { ...ask, id: 'ask-222' });
  expect((await host.run({ action: 'reply', replyTo: 'ask-', message: 'answer' })).content[0]!.text).toContain(
    'ambiguous',
  );
  expect(pendingAsks(root, self)).toHaveLength(2);
  const reply = await host.run({ action: 'reply', replyTo: ask.id, message: 'answer' });
  expect(reply.details.replyTo).toBe(ask.id);
  expect(pendingAsks(root, self).map((l) => l.id)).toEqual(['ask-222']);
});

it('restores an offline queued letter and emits an exact durable receipt', async () => {
  const root = fixture();
  const p = peer();
  writeRecord(root, p);
  const self = deriveAddr('/work', 'self');
  const l: Letter = {
    id: 'queued-letter',
    kind: 'message',
    body: 'queued fixture',
    ts: Date.now(),
    from: { addr: p.addr, name: p.name, cwd: p.cwd },
  };
  deposit(root, self, l);
  start();
  const { awaitReceipt } = await import('./mailbox.ts');
  expect(await awaitReceipt(root, self, l, 1800)).toBe('delivered');
});

it('delivers wake:false mail without triggering a turn, waking mail with one, and an ask always wakes', async () => {
  const root = fixture();
  const p = peer();
  writeRecord(root, p);
  const self = deriveAddr('/work', 'self');
  const from = { addr: p.addr, name: p.name, cwd: p.cwd };
  const quiet: Letter = { id: 'quiet-letter', kind: 'message', body: 'fyi only', ts: Date.now(), wake: false, from };
  const loud: Letter = { id: 'loud-letter', kind: 'message', body: 'wake up', ts: Date.now() + 1, from };
  // The mailbox layer does not validate wake, so a quiet ask can land on
  // disk; delivery must wake it anyway or it would never be answered.
  const quietAsk: Letter = { id: 'quiet-ask', kind: 'ask', body: 'answer me', ts: Date.now() + 2, wake: false, from };
  deposit(root, self, quiet);
  deposit(root, self, loud);
  deposit(root, self, quietAsk);
  const host = start();
  const { awaitReceipt } = await import('./mailbox.ts');
  // All three letters are acked, so all landed in the session's context.
  expect(await awaitReceipt(root, self, quiet, 3000)).toBe('delivered');
  expect(await awaitReceipt(root, self, loud, 3000)).toBe('delivered');
  expect(await awaitReceipt(root, self, quietAsk, 3000)).toBe('delivered');
  const byId = (id: string) => host.sends.find((s) => (s.message.details as { id?: string } | undefined)?.id === id)!;
  expect(byId(quiet.id).options).toEqual({ triggerTurn: false });
  expect(byId(loud.id).options).toEqual({ triggerTurn: true, deliverAs: 'steer' });
  expect(byId(quietAsk.id).options).toEqual({ triggerTurn: true, deliverAs: 'steer' });
  expect(pendingAsks(root, self).map((l) => l.id)).toEqual([quietAsk.id]);
});

it('settles a waiting ask on shutdown and clears tracking for the original sender', async () => {
  const root = fixture();
  const p = peer();
  const host = start();
  writeRecord(root, p);
  const waiting = host.run({ action: 'ask', to: p.sessionId, message: 'shutdown fixture', timeoutMs: 1000 });
  await Promise.resolve();
  host.emit('session_shutdown');
  expect((await waiting).content[0]!.text).toContain('session shutdown');
  expect(pendingAsks(root, deriveAddr('/work', 'self'))).toEqual([]);
});

it('does not register a late ask waiter when shutdown happens during the delivery receipt', async () => {
  const root = fixture();
  const p = peer();
  p.offline = false;
  const host = start();
  writeRecord(root, p);
  const started = Date.now();
  const waiting = host.run({ action: 'ask', to: p.sessionId, message: 'receipt shutdown fixture', timeoutMs: 120000 });
  await Promise.resolve();
  host.emit('session_shutdown');
  expect((await waiting).content[0]!.text).toContain('session shutdown');
  expect(Date.now() - started).toBeLessThan(4500);
});

it('discards a claimed letter with a malformed sender instead of requeueing it forever', async () => {
  const root = fixture();
  const self = deriveAddr('/work', 'self');
  const ts = Date.now();
  const inbox = path.join(root, `${self}.inbox`);
  fs.mkdirSync(inbox, { recursive: true, mode: 0o700 });
  // No `from`: the unvalidated reader accepted this, then delivery threw and requeued it every ~5s.
  fs.writeFileSync(
    path.join(inbox, `${ts}-poison.json`),
    JSON.stringify({ id: 'poison', ts, kind: 'message', body: 'x' }),
  );
  const host = start();
  await new Promise((resolve) => setTimeout(resolve, 1800));
  expect(unreadCount(root, self)).toBe(0);
  expect(recoverInboxClaims(root, self).flatMap((claim) => claim.fileTokens)).toEqual([]);
  expect(host.sends.filter((s) => s.message.customType === 'relay:delivery')).toEqual([]);
});

it('discards a letter with an invalid replyTo without writing delivery proof', async () => {
  const root = fixture();
  const p = peer();
  writeRecord(root, p);
  const self = deriveAddr('/work', 'self');
  const from = { addr: p.addr, name: p.name, cwd: p.cwd };
  const ts = Date.now();
  // replyTo fails the validated reader (assertAskId) but passes the ACK writer's own shape check.
  const bad: Letter = { id: 'bad-reply', kind: 'reply', body: 'x', ts, replyTo: '../not-an-ask', from };
  const good: Letter = { id: 'good-letter', kind: 'message', body: 'ok', ts: ts + 1, from };
  deposit(root, self, bad);
  deposit(root, self, good);
  const host = start();
  const { awaitReceipt } = await import('./mailbox.ts');
  expect(await awaitReceipt(root, self, good, 3000)).toBe('delivered');
  expect(unreadCount(root, self)).toBe(0);
  expect(recoverInboxClaims(root, self).flatMap((claim) => claim.fileTokens)).toEqual([]);
  expect(fs.existsSync(path.join(root, `${self}.acks`, `${bad.ts}-${bad.id}.json`))).toBe(false);
  expect(await awaitReceipt(root, self, bad, 0)).not.toBe('delivered');
  expect(host.sends.map((s) => (s.message.details as { id?: string } | undefined)?.id)).not.toContain(bad.id);
});

function oppositeAsks() {
  const root = fixture(),
    self = deriveAddr('/work', 'self'),
    p = peer(),
    host = start();
  writeRecord(root, p);
  const waiting = host.run({ action: 'ask', to: p.addr, message: 'outgoing', timeoutMs: 10000 });
  const id = outgoingAskIds(root, self)[0]!;
  const incoming: Letter = { id, kind: 'ask', body: 'incoming', ts: 1, from: p };
  trackIncomingAsk(root, self, incoming);
  return { root, self, p, host, waiting, id, incoming };
}

it('replying locally clears only the incoming side, and cancelling clears only the outgoing side', async () => {
  const { root, self, host, waiting, id, incoming } = oppositeAsks();
  await host.run({ action: 'reply', replyTo: id, message: 'yes' });
  expect(pendingAsks(root, self)).toEqual([]);
  expect(outgoingAskIds(root, self)).toEqual([id]);
  trackIncomingAsk(root, self, incoming);
  await host.run({ action: 'cancel', messageId: id });
  expect((await waiting).content[0]!.text).toContain('cancelled locally');
  expect(pendingAsks(root, self)).toEqual([incoming]);
  expect(outgoingAskIds(root, self)).toEqual([]);
});

it('keeps incoming out-prefixed IDs separate from live outgoing asks', async () => {
  const { root, self, p, waiting, id, incoming } = oppositeAsks();
  const collision = { ...incoming, id: 'out-' + id, ts: 2 };
  deposit(root, self, collision);
  expect(await awaitReceipt(root, self, collision, 4000)).toBe('delivered');
  expect(readOutgoingAsk(root, self, id)).toMatchObject({ askId: id, toAddr: p.addr });
  deposit(root, self, { id: 'right', kind: 'reply', replyTo: id, from: p, body: 'yes', ts: 3 });
  expect((await waiting).content[0]!.text).toContain('replied:\n\nyes');
  expect(pendingAsks(root, self)).toEqual([incoming, collision]);
}, 15000);

it('uses the original waiter peer when an older receiver overwrote its tracking file', async () => {
  const { root, self, p, host, waiting, id, incoming } = oppositeAsks();
  const slot = path.join(root, self + '.asks', 'out-' + id + '.json');
  const old = { ...incoming, id: 'out-' + id };
  fs.writeFileSync(slot, JSON.stringify(old));
  const wrong: Letter = { id: 'wrong', kind: 'reply', replyTo: id, from: peer('other'), body: 'wrong', ts: 2 };
  deposit(root, self, wrong);
  expect(await awaitReceipt(root, self, wrong, 4000)).toBe('delivered');
  const right = { ...wrong, id: 'right', from: p, body: 'correct', ts: 3 };
  deposit(root, self, right);
  expect(await awaitReceipt(root, self, right, 4000)).toBe('delivered');
  expect(host.sends).toHaveLength(1);
  expect((await waiting).content[0]!.text).toContain('replied:\n\ncorrect');
  expect(JSON.parse(fs.readFileSync(slot, 'utf8'))).toEqual(old);
}, 15000);

it('settles local cancellation after the target unregisters without clearing the incoming ask', async () => {
  const { root, self, p, host, waiting, id, incoming } = oppositeAsks();
  removeRecord(root, p.addr);
  await host.run({ action: 'cancel', messageId: id });
  expect((await waiting).content[0]!.text).toContain('cancelled locally');
  expect(pendingAsks(root, self)).toEqual([incoming]);
  expect(outgoingAskIds(root, self)).toEqual([]);
});

it('only the addressed peer can answer, and its reply leaves a same-ID incoming ask alone', async () => {
  const { root, self, host, p, waiting, id, incoming } = oppositeAsks();
  const wrong: Letter = { id: 'wrong', kind: 'reply', from: peer('other'), body: 'not yours', ts: 2, replyTo: id };
  deposit(root, self, wrong);
  expect(await awaitReceipt(root, self, wrong, 4000)).toBe('delivered');
  expect(outgoingAskIds(root, self)).toEqual([id]);
  expect(host.sends[0]?.message.content).toContain('not yours');
  deposit(root, self, { ...wrong, id: 'right', from: p, body: 'correct', ts: 3 });
  expect((await waiting).content[0]!.text).toContain('replied:\n\ncorrect');
  expect(pendingAsks(root, self)).toEqual([incoming]);
  expect(outgoingAskIds(root, self)).toEqual([]);
}, 15000);

it('only the original asker can withdraw, without cancelling our same-ID question', async () => {
  const { root, self, p, host, waiting, id, incoming } = oppositeAsks();
  const cancel: Letter = { id: 'withdraw', kind: 'cancel', replyTo: id, from: p, body: 'withdraw', ts: 2 };
  const wrong = { ...cancel, id: 'wrong', from: peer('other') };
  deposit(root, self, wrong);
  expect(await awaitReceipt(root, self, wrong, 4000)).toBe('delivered');
  expect(host.sends).toMatchObject([{ message: { details: wrong } }]);
  expect(pendingAsks(root, self)).toEqual([incoming]);
  deposit(root, self, cancel);
  expect(await awaitReceipt(root, self, cancel, 4000)).toBe('delivered');
  expect(pendingAsks(root, self)).toEqual([]);
  expect(outgoingAskIds(root, self)).toEqual([id]);
  deposit(root, self, { ...cancel, id: 'answer', kind: 'reply', body: 'yes', ts: 3 });
  expect((await waiting).content[0]!.text).toContain('replied:\n\nyes');
}, 15000);

it('routes a reply that arrives before the ask receipt settles to the waiting ask', async () => {
  const root = fixture();
  const p = peer();
  p.offline = false;
  const host = start();
  writeRecord(root, p);
  const self = deriveAddr('/work', 'self');
  const started = Date.now();
  const waiting = host.run({ action: 'ask', to: p.sessionId, message: 'ping', timeoutMs: 10_000 });
  const claim = claimInbox(root, p.addr)!;
  const token = claim.fileTokens[0]!;
  const ask = readClaimedLetter(root, p.addr, claim.claimToken, token)!;
  expect(readOutgoingAsk(root, self, ask.id)?.toAddr).toBe(p.addr);

  // The peer answers while still holding the original ask unacknowledged.
  const reply: Letter = { id: 'early-reply', kind: 'reply', replyTo: ask.id, body: 'pong', ts: Date.now(), from: p };
  deposit(root, self, reply);
  try {
    expect(await awaitReceipt(root, self, reply, 2000)).toBe('delivered');
    expect.soft(readOutgoingAsk(root, self, ask.id)).toBeNull();
    const cancel = host.run({ action: 'cancel', messageId: ask.id });
    expect(unreadCount(root, p.addr)).toBe(0);
    expect((await cancel).content[0]!.text).toContain('No outstanding ask');
  } finally {
    ackClaimedLetter(root, p.addr, claim.claimToken, token);
  }
  expect((await waiting).content[0]!.text).toContain('replied:\n\npong');
  expect(Date.now() - started).toBeLessThan(5000);
}, 15_000);

it('watch notifies idle↔working changes and survives an unreadable root', () => {
  const root = fixture();
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    const p = peer();
    p.offline = false;
    const host = start();
    writeRecord(root, p);
    void host.run({ action: 'watch', to: p.sessionId });
    writeRecord(root, { ...p, status: 'working', lastSeenAt: Date.now() });
    vi.advanceTimersByTime(5000);
    const notes = host.sends.filter((s) => s.message.customType === 'relay:notify');
    expect(notes).toHaveLength(1);
    expect(notes[0]!.message.content).toContain('is now working');
    expect(notes[0]!.options).toBeUndefined();

    // A root that becomes a symlink makes readRecord throw; the timer must not.
    const parked = `${root}-parked`;
    fixtures.push(parked);
    fs.renameSync(root, parked);
    fs.symlinkSync(parked, root, 'dir');
    expect(() => vi.advanceTimersByTime(5000)).not.toThrow();
    host.emit('session_shutdown');
  } finally {
    vi.useRealTimers();
  }
});

it('/relay log falls back to 50 entries for a non-numeric count', async () => {
  const root = fixture();
  const host = start();
  const addr = deriveAddr('/work', 'self');
  for (let i = 0; i < 60; i++) {
    appendAudit(root, {
      ts: Date.now(),
      event: 'deposit',
      kind: 'message',
      from: addr,
      to: addr,
      messageId: `m${i}`,
      preview: '',
    });
  }
  await host.command('relay', 'log abc');
  await host.command('relay', 'log 5');
  const counts = host.entries.map((e) => (e.data as { entries: unknown[] }).entries.length);
  expect(counts).toEqual([50, 5]);
});

const KEEP = '11111111-1111-1111-1111-111111111111';
const ELSEWHERE = '33333333-3333-3333-3333-333333333333';
const DEAD = '22222222-2222-2222-2222-222222222222';

/** Two session directories: KEEP under its cwd's default one, ELSEWHERE under a custom one. */
function sessionFixture() {
  const root = fixture();
  const sessionsRoot = path.join(root, 'sessions');
  const work = path.join(sessionsRoot, '--work--');
  const custom = path.join(sessionsRoot, 'custom');
  fs.mkdirSync(work, { recursive: true });
  fs.mkdirSync(custom);
  fs.writeFileSync(path.join(work, `2026-01-01T00-00-00-000Z_${KEEP}.jsonl`), '');
  fs.writeFileSync(path.join(custom, `2026-01-01T00-00-00-000Z_${ELSEWHERE}.jsonl`), '');
  const reads: string[] = [];
  const failing = new Map<string, string>();
  const check = createResumableSessionChecker(sessionsRoot, (dir) => {
    reads.push(dir);
    const code = failing.get(dir);
    if (code) throw Object.assign(new Error(code), { code });
    return fs.readdirSync(dir);
  });
  return { root, sessionsRoot, work, custom, reads, failing, check };
}

const header = (id: string) => `${JSON.stringify({ type: 'session', version: 3, id, cwd: '/work' })}\n`;

it('checks the recorded session file without reading any session directory', () => {
  const { root, reads, check } = sessionFixture();
  const sessionFile = path.join(root, 'outside.jsonl');
  fs.writeFileSync(sessionFile, header(KEEP));
  expect(check(KEEP, { cwd: '/work', sessionFile })).toBe(true);
  // `pi --session <path>` started a new session where DEAD used to be.
  expect(check(DEAD, { cwd: '/work', sessionFile })).toBe(false);
  expect(check(KEEP, { cwd: '/work', sessionFile: path.join(root, 'never-written.jsonl') })).toBe(false);
  expect(check(KEEP, { cwd: '/work', sessionFile: null })).toBe(false);
  expect(reads).toEqual([]);
});

it('keeps a session whose recorded file exists but cannot be read', () => {
  const { root, check } = sessionFixture();
  const sessionFile = path.join(root, 'outside.jsonl');
  fs.symlinkSync(sessionFile, sessionFile); // ELOOP
  expect(check(KEEP, { cwd: '/work', sessionFile })).toBe(true);
});

it('finds an older record by cwd first, then by one scan of every session directory', () => {
  const { sessionsRoot, work, custom, reads, check } = sessionFixture();
  expect(check(KEEP, { cwd: '/work' })).toBe(true);
  expect(reads).toEqual([work]);

  // Same cwd, but the session lives in another directory (`--session-dir`).
  expect(check(ELSEWHERE, { cwd: '/work' })).toBe(true);
  expect(reads).toEqual([work, sessionsRoot, custom]);

  // The scan now answers everything, including a cwd whose own directory was never read.
  expect(check(KEEP, { cwd: '/unread' })).toBe(true);
  expect(check(DEAD, { cwd: '/unread' })).toBe(false);
  expect(check(DEAD, { cwd: 42 as unknown as string })).toBe(false);
  expect(reads).toEqual([work, sessionsRoot, custom]);
});

it('keeps addresses it cannot rule out when the sessions root is unreadable', () => {
  const { sessionsRoot, work, reads, failing, check } = sessionFixture();
  failing.set(sessionsRoot, 'EACCES');
  expect(check(DEAD, { cwd: 42 as unknown as string })).toBe(true);
  // A failed scan must not hide sessions the cwd lookup can still find.
  reads.length = 0;
  expect(check(KEEP, { cwd: '/work' })).toBe(true);
  expect(reads).toEqual([work]);

  // The failure is not remembered as an answer, and a missing root means there is nothing to resume.
  failing.clear();
  expect(check(DEAD, { cwd: '/work' })).toBe(false);
  expect(createResumableSessionChecker(path.join(sessionsRoot, 'absent'))(DEAD, { cwd: '/work' })).toBe(false);
});

it('keeps addresses it cannot rule out when one session directory is unreadable', () => {
  const { work, failing, check } = sessionFixture();
  failing.set(work, 'EMFILE');
  expect(check(KEEP, { cwd: '/work' })).toBe(true);
  expect(check(DEAD, { cwd: '/work' })).toBe(true);

  // A lookup that fails once is retried by the scan instead of counting as empty.
  const reads: string[] = [];
  const retried = createResumableSessionChecker(path.dirname(work), (dir) => {
    reads.push(dir);
    if (dir === work && reads.length === 1) throw Object.assign(new Error('EMFILE'), { code: 'EMFILE' });
    return fs.readdirSync(dir);
  });
  expect(retried(KEEP, { cwd: '/work' })).toBe(true);
  expect(retried(DEAD, { cwd: '/work' })).toBe(false);
  expect(reads.filter((dir) => dir === work)).toHaveLength(2);
});

it('sweeps dead sessions at startup and keeps every resumable one', async () => {
  const { root } = sessionFixture();
  const sessionFile = path.join(root, 'outside.jsonl');
  fs.writeFileSync(sessionFile, header('custom-dir'));
  const kept = [
    peer(KEEP),
    peer(ELSEWHERE),
    { ...peer('custom-dir'), sessionFile },
    { ...peer(`${KEEP}-bad-cwd`), sessionId: KEEP, cwd: 42 as unknown as string },
  ];
  const reaped = [
    peer(DEAD),
    { ...peer('never-saved'), sessionFile: null },
    { ...peer(`${DEAD}-bad-cwd`), sessionId: DEAD, cwd: { bad: true } as unknown as string },
  ];
  for (const record of [...kept, ...reaped]) writeRecord(root, record);

  const host = start();
  expect(kept.map((record) => readRecord(root, record.addr)?.addr)).toEqual(kept.map((record) => record.addr));
  expect(reaped.map((record) => readRecord(root, record.addr))).toEqual(reaped.map(() => null));
  expect(readRecord(root, deriveAddr('/work', 'self'))?.sessionFile).toBe('/work/self.jsonl');
  await host.emit('session_shutdown');
});

it('declares deferred relay tool on session_start only when tool_search is inactive and relay is registered', async () => {
  const runCase = async (activeTools: string[], allTools: string[]) => {
    fixture();
    let active = [...activeTools];
    let exposure: string | undefined;
    const handlers = new Map<string, Handler>();
    const api = {
      on: (name: string, handler: Handler) => {
        handlers.set(name, handler);
      },
      getSessionName: () => 'Self',
      getActiveTools: () => [...active],
      getAllTools: () => allTools.map((name) => ({ name })),
      setActiveTools: (next: string[]) => {
        active = [...next];
      },
      registerTool: (tool: { exposure?: string }) => {
        exposure = tool.exposure;
      },
      registerCommand: () => {},
      appendEntry: () => {},
      registerMessageRenderer: () => {},
      registerEntryRenderer: () => {},
      sendMessage: () => {},
    } as unknown as ExtensionAPI;
    relay(api);
    const ctx = {
      hasUI: false,
      cwd: '/work',
      isIdle: () => true,
      ui: { notify: () => {}, setStatus: () => {}, theme: { fg: (_: string, s: string) => s } },
      sessionManager: {
        getSessionId: () => 'self',
        getSessionFile: () => '/work/self.jsonl',
        getCwd: () => '/work',
        getBranch: () => [],
      },
    } as unknown as ExtensionContext;
    await handlers.get('session_start')?.({}, ctx);
    await handlers.get('session_shutdown')?.({}, ctx);
    return { active, exposure };
  };

  const withoutSearch = await runCase(['read', 'bash'], ['read', 'bash', 'relay']);
  expect(withoutSearch.exposure).toBe('deferred');
  expect(withoutSearch.active).toEqual(['read', 'bash', 'relay']);

  const withSearch = await runCase(['read', 'bash', 'tool_search'], ['read', 'bash', 'tool_search', 'relay']);
  expect(withSearch.active).toEqual(['read', 'bash', 'tool_search']);

  const excluded = await runCase(['read', 'bash'], ['read', 'bash']);
  expect(excluded.active).toEqual(['read', 'bash']);
});
