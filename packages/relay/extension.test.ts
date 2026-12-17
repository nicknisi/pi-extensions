import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { afterEach, expect, it, vi } from 'vitest';
import relay from './index.js';
import * as core from './core.js';
import { RelayDirectoryHandle } from './filesystem.js';
import {
  ackClaimedLetter,
  appendAudit,
  ASK_HISTORY_LIMIT,
  awaitReceipt,
  letterDigest,
  MAX_BODY_CHARS,
  outgoingAskIds,
  trackOutgoingAsk,
  clearAsk,
  readIncomingAsk,
  claimInbox,
  deposit,
  pendingAsks,
  sweepAcknowledgements,
  withAskLock,
  readClaimedLetter,
  recoverInboxClaims,
  requeueClaimedLetter,
  trackIncomingAsk,
  unreadCount,
  type Letter,
} from './mailbox.js';
import { BOUNDARY_PREAMBLE } from './format.js';
import { claimAlias, deriveAddr, sweep, writeRecord, type SessionRecord } from './registry.js';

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
const shutdowns: Array<() => void> = [];
const originalRoot = process.env.PI_RELAY_DIR;
afterEach(() => {
  for (const shutdown of shutdowns.splice(0)) shutdown();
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
function start(sessionId = 'self', beforeSend?: (message: Record<string, unknown>) => void) {
  const handlers = new Map<string, Handler>();
  let execute!: Execute;
  let parameters: unknown;
  let branch: unknown[] = [];
  const sends: SentMessage[] = [];
  const entries: Array<{ customType: string; data: unknown }> = [];
  const commands = new Map<string, CommandHandler>();
  const ctx = {
    cwd: '/work',
    sessionManager: { getSessionId: () => sessionId, getCwd: () => '/work', getBranch: () => branch },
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
      beforeSend?.(message);
      sends.push({ message, options });
      branch.push({ ...message, type: 'custom_message' });
    },
  } as unknown as ExtensionAPI;
  relay(api);
  const emit = (name: string) => handlers.get(name)?.({}, ctx);
  emit('session_start');
  shutdowns.push(() => {
    emit('session_shutdown');
  });
  return {
    run: (args: Record<string, unknown>, signal?: AbortSignal) => execute('fixture-call', args, signal, undefined, ctx),
    switchTo: (id: string) => {
      emit('session_shutdown');
      sessionId = id;
      branch = [];
      emit('session_start');
    },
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
  host.emit('session_shutdown');
  host.emit('session_start');
  writeRecord(root, p);
  expect((await host.run({ action: 'decline', replyTo: l.id })).content[0]!.text).toContain('Only a pending ask');
  expect(unreadCount(root, p.addr)).toBe(0);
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

it('settles a waiting ask on shutdown without making it an incoming pending ask', async () => {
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
  expect(await awaitReceipt(root, self, good, 3000)).toBe('delivered');
  expect(unreadCount(root, self)).toBe(0);
  expect(recoverInboxClaims(root, self).flatMap((claim) => claim.fileTokens)).toEqual([]);
  expect(fs.existsSync(path.join(root, `${self}.acks`, `${bad.ts}-${bad.id}.json`))).toBe(false);
  expect(await awaitReceipt(root, self, bad, 0)).not.toBe('delivered');
  expect(host.sends.map((s) => (s.message.details as { id?: string } | undefined)?.id)).not.toContain(bad.id);
});

it('routes a reply that arrives before the ask receipt settles to the waiting ask', async () => {
  const root = fixture();
  const p = peer();
  p.offline = false;
  const host = start();
  writeRecord(root, p);
  const self = deriveAddr('/work', 'self');
  let answered = false;
  // A scripted peer that replies first and only acks the ask afterwards.
  const consumer = setInterval(() => {
    if (answered) return;
    const claim = claimInbox(root, p.addr);
    if (!claim) return;
    const ask = readClaimedLetter(root, p.addr, claim.claimToken, claim.fileTokens[0]!)!;
    answered = true;
    deposit(root, self, {
      id: 'early-reply',
      kind: 'reply',
      replyTo: ask.id,
      body: 'pong',
      ts: Date.now(),
      from: { addr: p.addr, name: p.name, cwd: p.cwd },
    });
    setTimeout(() => ackClaimedLetter(root, p.addr, claim.claimToken, claim.fileTokens[0]!), 800);
  }, 50);
  try {
    const started = Date.now();
    const result = await host.run({ action: 'ask', to: p.sessionId, message: 'ping', timeoutMs: 10_000 });
    expect(result.content[0]!.text).toContain('replied:\n\npong');
    expect(result.content[0]!.text).toContain(BOUNDARY_PREAMBLE);
    expect(result.content[0]!.text).toContain(result.details.askId);
    expect(result.details).toMatchObject({ state: 'answered', receipt: 'delivered', messageId: result.details.askId });
    expect(host.sends).toHaveLength(0);
    expect(Date.now() - started).toBeLessThan(5000);
  } finally {
    clearInterval(consumer);
  }
}, 15_000);

it('keeps a timed-out ask across switches and restart; a late answer is also an ordinary branch delivery', async () => {
  const root = fixture();
  const host = start();
  const p = peer();
  writeRecord(root, p);
  const self = deriveAddr('/work', 'self');
  const timed = await host.run({ action: 'ask', to: p.addr, message: 'question', timeoutMs: 1000 });
  const id = timed.details.messageId as string;
  expect(id).toHaveLength(36);
  expect(timed.content[0]!.text).toContain(id);
  expect(timed.details).toMatchObject({ askId: id, state: 'unanswered', receipt: 'queued' });
  const lookup = { action: 'result', messageId: id };
  host.switchTo('other');
  expect((await host.run(lookup)).details.state).toBeUndefined();
  host.switchTo('self');
  expect((await host.run(lookup)).details.state).toBe('unanswered');
  host.emit('session_shutdown');
  const late: Letter = {
    id: 'late',
    kind: 'reply',
    replyTo: id,
    from: p,
    ts: Date.now(),
    body: '/approve ' + 'x'.repeat(MAX_BODY_CHARS),
  };
  deposit(root, self, late);
  const resumed = start();
  expect(await awaitReceipt(root, self, late, 3000)).toBe('delivered');
  expect(resumed.sends).toHaveLength(1);
  expect(resumed.sends[0]!.message.content).toContain(BOUNDARY_PREAMBLE);
  const result = await resumed.run(lookup);
  expect(result.details).toMatchObject({
    state: 'answered',
    body: late.body.slice(0, MAX_BODY_CHARS),
    truncated: true,
  });
  expect(result.content[0]!.text).toContain(BOUNDARY_PREAMBLE);
  expect(result.content[0]!.text).toContain('/approve');
  expect(await resumed.run(lookup)).toEqual(result);
  writeRecord(root, p);
  expect((await resumed.run({ action: 'reply', replyTo: late.id, message: 'thanks' })).details.target).toBe(p.addr);
}, 8000);

it('deduplicates exact deliveries, not unrelated messages sharing an ID, including after reload', async () => {
  const root = fixture();
  const host = start();
  const self = deriveAddr('/work', 'self');
  const first: Letter = { ts: Date.now(), id: 'reused', body: 'one', from: peer('first'), kind: 'message' };
  const second: Letter = { ...first, ts: first.ts + 1, from: peer('second'), body: 'two' };
  deposit(root, self, first);
  expect(await awaitReceipt(root, self, first, 3000)).toBe('delivered');
  host.emit('session_shutdown');
  host.emit('session_start');
  deposit(root, self, first);
  deposit(root, self, second);
  expect(await awaitReceipt(root, self, second, 3000)).toBe('delivered');
  expect(host.sends).toHaveLength(2);
  await vi.waitFor(() => expect(unreadCount(root, self)).toBe(0));
  expect(host.sends[1]?.message.content).toContain('two');
  expect(host.sends).toHaveLength(2);
}, 10000);

it.each(['pending', 'queued'])(
  'does not let a stale withdrawal clear a newer %s ask',
  async (where) => {
    const root = fixture(),
      self = deriveAddr('/work', 'self');
    const next: Letter = { id: 'q', kind: 'ask', ts: 3, from: peer(), body: 'new' };
    const cancel: Letter = { ...next, id: 'cancel-old', kind: 'cancel', replyTo: 'q', ts: 2 };
    if (where === 'pending') {
      trackIncomingAsk(root, self, { ...next, ts: 1, body: 'old' });
      const refused = start('self', () => {
        throw new Error('retry');
      });
      deposit(root, self, cancel);
      await vi.waitFor(() => expect(pendingAsks(root, self)).toEqual([]), { timeout: 4000 });
      expect(await awaitReceipt(root, self, cancel, 0)).toBe('queued');
      refused.emit('session_shutdown');
      trackIncomingAsk(root, self, next);
    } else {
      deposit(root, self, cancel);
      deposit(root, self, next);
    }
    start();
    expect(await awaitReceipt(root, self, cancel, 4000)).toBe('delivered');
    expect(pendingAsks(root, self)).toEqual([next]);
  },
  10000,
);

it('binds newly sent withdrawals to the original ask, even for same-timestamp replacements', async () => {
  const root = fixture(),
    sender = start(),
    p = peer();
  writeRecord(root, p);
  const sent = await sender.run({ action: 'ask', to: p.addr, message: 'old' }, AbortSignal.abort());
  const original = claimInbox(root, p.addr)!;
  const ask = readClaimedLetter(root, p.addr, original.claimToken, original.fileTokens[0]!)!;
  ackClaimedLetter(root, p.addr, original.claimToken, original.fileTokens[0]!);
  const replacement = { ...ask, body: 'replacement' };
  trackIncomingAsk(root, p.addr, replacement);
  await sender.run({ action: 'cancel', messageId: sent.details.askId });
  const receiver = start('peer');
  await vi.waitFor(() => expect(receiver.sends).toHaveLength(1), { timeout: 4000 });
  expect(pendingAsks(root, p.addr)).toEqual([replacement]);
});

it('does not resolve an empty reply recipient against just the remaining peer', async () => {
  const root = fixture(),
    host = start(),
    p = peer(),
    q = peer('other');
  writeRecord(root, p);
  const msg: Letter = { id: 'both', kind: 'message', ts: 1, from: p, body: 'one' };
  host.setBranch([delivery(msg), delivery({ ...msg, from: q })]);
  const result = await host.run({ action: 'reply', to: '', replyTo: msg.id, message: 'answer' });
  expect(result.details.target).toBeUndefined();
  expect(unreadCount(root, p.addr)).toBe(0);
});

it('does not locally cancel on a parseable malformed peer record', async () => {
  const root = fixture(),
    host = start(),
    self = deriveAddr('/work', 'self'),
    p = peer();
  trackOutgoingAsk(root, self, { askId: 'missing-pid', body: '?', ts: 1, toAddr: p.addr });
  fs.writeFileSync(path.join(root, p.addr + '.json'), JSON.stringify({ addr: p.addr }));
  await expect(host.run({ action: 'cancel', messageId: 'missing-pid' })).rejects.toThrow(/record/i);
  expect((await host.run({ action: 'result', messageId: 'missing-pid' })).details.state).toBe('unanswered');
});

it('accepts a distinct ask reusing a withdrawn ID, even after transcript replay', async () => {
  const root = fixture(),
    host = start(),
    self = deriveAddr('/work', 'self'),
    p = peer();
  const ask: Letter = { kind: 'ask', id: 'reused', from: p, ts: 1, body: 'old' };
  const cancel: Letter = { ...ask, kind: 'cancel', id: 'withdraw', replyTo: ask.id, ts: 2 };
  for (const letter of [ask, cancel]) {
    deposit(root, self, letter);
    expect(await awaitReceipt(root, self, letter, 3000)).toBe('delivered');
  }
  host.emit('session_shutdown');
  host.emit('session_start');
  const next = { ...ask, ts: 3, body: 'new' };
  deposit(root, self, next);
  expect(await awaitReceipt(root, self, next, 3000)).toBe('delivered');
  expect(pendingAsks(root, self)).toEqual([next]);
}, 10000);

it('rejects a case-folded incoming slot collision without making IDs case insensitive', async () => {
  const root = fixture(),
    host = start(),
    self = deriveAddr('/work', 'self');
  const first: Letter = { kind: 'ask', id: 'Question', from: peer('one'), ts: 1, body: 'first' };
  trackIncomingAsk(root, self, first);
  const read = RelayDirectoryHandle.prototype.readFile;
  const alias = vi.spyOn(RelayDirectoryHandle.prototype, 'readFile').mockImplementation(function (
    this: RelayDirectoryHandle,
    name,
  ) {
    return read.call(this, name === 'question.json' ? 'Question.json' : name);
  });
  try {
    const second = { ...first, id: 'question', ts: 2, from: peer('two') };
    deposit(root, self, second);
    await vi.waitFor(() => expect(unreadCount(root, self)).toBe(0), { timeout: 4000 });
    expect(readIncomingAsk(root, self, second.id)).toBeNull();
    expect(pendingAsks(root, self)).toEqual([first]);
    expect(host.sends).toHaveLength(0);
    expect(await awaitReceipt(root, self, second, 0)).not.toBe('delivered');
  } finally {
    alias.mockRestore();
  }
});

it('shows full pending IDs and addresses and refuses same-sender ask/message ambiguity', async () => {
  const root = fixture(),
    host = start(),
    self = deriveAddr('/work', 'self'),
    p = peer();
  writeRecord(root, p);
  const ask: Letter = { kind: 'ask', id: 'question-one', from: p, ts: 1, body: 'first' };
  const other = { ...ask, id: 'question-two' };
  for (const a of [ask, other]) trackIncomingAsk(root, self, a);
  const text = (await host.run({ action: 'pending' })).content[0]!.text;
  for (const label of [BOUNDARY_PREAMBLE, ask.id, other.id, p.addr]) expect(text).toContain(label);
  host.setBranch([delivery(ask), delivery({ ...ask, kind: 'message', ts: 2, body: 'ordinary' })]);
  for (const to of [undefined, p.addr])
    expect((await host.run({ action: 'reply', replyTo: ask.id, to, message: 'answer' })).content[0]?.text).toContain(
      'ambiguous',
    );
  expect(pendingAsks(root, self)).toHaveLength(2);
  expect(unreadCount(root, p.addr)).toBe(0);
});

it('never redirects a closed full ask ID to a longer active message', async () => {
  const root = fixture(),
    host = start(),
    p = peer();
  writeRecord(root, p);
  const ask: Letter = { kind: 'ask', id: 'question', from: peer('old'), ts: 1, body: 'first' };
  host.setBranch([delivery(ask), delivery({ ...ask, kind: 'message', id: 'question-longer', from: p })]);
  const reply = { action: 'reply', replyTo: ask.id, message: 'answer' };
  expect((await host.run(reply)).content[0]?.text).toContain('ambiguous');
  expect(unreadCount(root, p.addr)).toBe(0);
  expect((await host.run({ ...reply, replyTo: 'question-longer' })).details.target).toBe(p.addr);
});

it('does not resurrect an undelivered ask after its cancellation', async () => {
  const root = fixture();
  const self = deriveAddr('/work', 'self');
  const ask: Letter = { ts: Date.now(), id: 'withdraw', body: 'question', from: peer(), kind: 'ask' };
  const cancel: Letter = { ...ask, id: 'withdraw-cancel', ts: ask.ts + 1, kind: 'cancel', replyTo: ask.id };
  let refused = false;
  const host = start('self', (msg) => {
    if (!refused && (msg.details as Letter).kind === 'ask') {
      refused = true;
      throw new Error('not ready');
    }
  });
  deposit(root, self, ask);
  deposit(root, self, cancel);
  expect(await awaitReceipt(root, self, cancel, 3000)).toBe('delivered');
  expect(refused).toBe(true);
  host.emit('session_shutdown');
  host.emit('session_start');
  await vi.waitFor(() => expect(unreadCount(root, self)).toBe(0), { timeout: 10000 });
  expect(pendingAsks(root, self)).toEqual([]);
  expect(host.sends).toHaveLength(1);
}, 15000);

it('keeps the lookup ID and returns an uncertain receipt when ACK observation fails after publication', async () => {
  const root = fixture();
  const host = start();
  const p = { ...peer(), offline: false };
  writeRecord(root, p);
  fs.symlinkSync(root, path.join(root, p.addr + '.acks'), 'dir');
  const result = await host.run({ action: 'ask', to: p.addr, message: 'can you check?' }, AbortSignal.abort());
  expect(result.details).toMatchObject({ state: 'unanswered', receipt: 'uncertain' });
  const messageId = result.details.askId as string;
  expect(messageId).toHaveLength(36);
  expect(result.content[0]!.text).toContain(messageId);
  expect((await host.run({ action: 'result', messageId })).details.askId).toBe(messageId);
  expect((await host.run({ action: 'cancel', messageId })).details.receipt).toBe('uncertain');
  expect((await host.run({ action: 'result', messageId })).details.state).toBe('cancelled');
  expect(unreadCount(root, p.addr)).toBe(2);
});

it.each(['tracking', 'delivery'])(
  'keeps a withdrawn retry closed across restart and more than 512 subsequent deliveries after failed %s',
  async (failure) => {
    const root = fixture();
    const self = deriveAddr('/work', 'self');
    const ask: Letter = { ts: Date.now(), id: 'old-question', body: 'question', from: peer(), kind: 'ask' };
    const cancel: Letter = { ...ask, id: 'withdraw-old', kind: 'cancel', replyTo: ask.id, ts: ask.ts + 1 };
    let failed = false;
    const host = start('self', (message) => {
      if (!failed && failure === 'delivery' && (message.details as Letter).kind === 'ask') {
        failed = true;
        throw new Error('not ready');
      }
    });
    const write = RelayDirectoryHandle.prototype.writeFileAtomic;
    const fault = vi.spyOn(RelayDirectoryHandle.prototype, 'writeFileAtomic').mockImplementation(function (
      this: RelayDirectoryHandle,
      name,
      body,
      notify,
    ) {
      if (!failed && failure === 'tracking' && name === ask.id + '.json') {
        failed = true;
        throw new Error('tracking unavailable');
      }
      write.call(this, name, body, notify);
    });
    try {
      deposit(root, self, ask);
      deposit(root, self, cancel);
      expect(await awaitReceipt(root, self, cancel, 3000)).toBe('delivered');
      expect(failed).toBe(true);
      expect(await awaitReceipt(root, self, ask, 0)).toBe('queued');
    } finally {
      fault.mockRestore();
    }
    host.emit('session_shutdown');
    host.setBranch([
      delivery(cancel),
      ...Array.from({ length: 513 }, (_, i) => delivery({ ...ask, kind: 'message', id: 'later-' + i })),
    ]);
    host.emit('session_start');
    await vi.waitFor(() => expect(unreadCount(root, self)).toBe(0), { timeout: 10000 });
    expect(pendingAsks(root, self)).toEqual([]);
    expect(host.sends).toHaveLength(1);
    expect(await awaitReceipt(root, self, ask, 0)).not.toBe('delivered');
  },
  15000,
);

it.each(['cancel', 'reply'])(
  'excludes a second process until the %s result is published',
  async (action) => {
    const root = fixture(),
      host = start(),
      self = deriveAddr('/work', 'self'),
      p = peer();
    writeRecord(root, p);
    const id = 'shared-id';
    trackOutgoingAsk(root, self, { askId: id, ts: 1, body: '?', toAddr: p.addr });
    const file = 'out-' + id + '.json';
    const probe = () =>
      execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
    import { openRelayRoot } from ${JSON.stringify(new URL('./filesystem.ts', import.meta.url).href)};
    const root=openRelayRoot(${JSON.stringify(root)});
    const asks=root.openDirectory(${JSON.stringify(self + '.asks')});
    try {
      asks.lockExclusive();
      const ask=JSON.parse(asks.readFile(${JSON.stringify(file)}));
      process.stdout.write(ask.result?.state ?? 'open');
    } catch (error) {
      if (!['EAGAIN','EWOULDBLOCK'].includes(error.code)) throw error;
      process.stdout.write('locked');
    } finally { asks.close();root.close(); }
  `,
        ],
        { encoding: 'utf8', timeout: 3000 },
      );
    const original = RelayDirectoryHandle.prototype.writeFileAtomic;
    let observed = '';
    const spy = vi.spyOn(RelayDirectoryHandle.prototype, 'writeFileAtomic').mockImplementation(function (
      this: RelayDirectoryHandle,
      name,
      body,
      notify,
    ) {
      if (name === file) observed = probe();
      original.call(this, name, body, notify);
    });
    try {
      if (action === 'cancel') await host.run({ action: 'cancel', messageId: id });
      else {
        const answer: Letter = { id: 'reply', from: p, ts: 2, kind: 'reply', replyTo: id, body: 'ok' };
        deposit(root, self, answer);
        expect(await awaitReceipt(root, self, answer, 4000)).toBe('delivered');
      }
      expect(observed).toBe('locked');
      expect(probe()).toBe(action === 'cancel' ? 'cancelled' : 'answered');
    } finally {
      spy.mockRestore();
    }
  },
  10000,
);

it('does not cancel a replacement with the same ID and peer', async () => {
  const root = fixture(),
    host = start(),
    self = peer('self').addr,
    p = peer();
  writeRecord(root, p);
  const out = { askId: 'swap', body: '?', ts: 1, toAddr: p.addr, askDigest: 'a'.repeat(64) };
  trackOutgoingAsk(root, self, out);
  const lock = RelayDirectoryHandle.prototype.lockExclusive;
  const swap = vi.spyOn(RelayDirectoryHandle.prototype, 'lockExclusive').mockImplementationOnce(function (
    this: RelayDirectoryHandle,
  ) {
    trackOutgoingAsk(root, self, { ...out, askDigest: 'b'.repeat(64) });
    lock.call(this);
  });
  try {
    await host.run({ action: 'cancel', messageId: out.askId });
    expect(unreadCount(root, p.addr)).toBe(0);
    expect(core.readOutgoingAsk(root, self, out.askId)?.result).toBeUndefined();
  } finally {
    swap.mockRestore();
  }
});

it('does not inherit retry delay after session switch', async () => {
  const root = fixture(),
    p = peer();
  const watch = vi.spyOn(RelayDirectoryHandle.prototype, 'watch');
  const host = start(
    'self',
    vi.fn().mockImplementationOnce(() => {
      throw new Error('offline');
    }),
  );
  const drain = watch.mock.calls[0]![0];
  watch.mockRestore();
  const msg: Letter = { id: 'retry', kind: 'message', ts: 1, body: 'hi', from: p };
  deposit(root, peer('self').addr, msg);
  drain();
  deposit(root, peer('next').addr, msg);
  host.switchTo('next');
  await vi.waitFor(() => expect(host.sends).toHaveLength(1), { timeout: 3000 });
});

it.each(['reply', 'decline'] as const)('does not settle a replacement ask from stale %s', async (kind) => {
  const root = fixture(),
    host = start(),
    self = peer('self').addr,
    p = peer();
  const out = { askId: 'reuse', toAddr: p.addr, ts: 10, body: '?', askDigest: 'b'.repeat(64) };
  core.trackOutgoingAsk(root, self, out);
  const stale = { id: 'old', kind, from: p, replyTo: out.askId, body: 'old', ts: 9 };
  deposit(root, self, stale);
  deposit(root, self, { ...stale, id: 'bound', ts: 11, askDigest: 'a'.repeat(64) });
  await vi.waitFor(() => expect(host.sends).toHaveLength(2), { timeout: 4000 });
  expect(core.readOutgoingAsk(root, self, out.askId)?.result).toBeUndefined();
});

it.each(['reply', 'decline'] as const)('recovers a published %s after persistent cleanup failure', async (action) => {
  const root = fixture(),
    host = start(),
    self = peer('self').addr,
    p = peer();
  writeRecord(root, p);
  const ask: Letter = { id: 'pending', kind: 'ask', ts: 1, body: '?', from: p };
  trackIncomingAsk(root, self, ask);
  const fault = vi.spyOn(RelayDirectoryHandle.prototype, 'unlinkFile').mockImplementation(() => {
    throw new Error('cleanup');
  });
  try {
    await host.run({ action, replyTo: ask.id, message: 'one' });
  } finally {
    fault.mockRestore();
  }
  const [sent] = core.drain(root, p.addr);
  host.switchTo('self');
  writeRecord(root, p);
  await host.run({ action: 'reply', replyTo: ask.id, message: 'two' });
  expect(unreadCount(root, p.addr)).toBe(0);
  expect(sent?.askDigest).toBe(letterDigest(ask));
  expect(core.pendingAsks(root, self)).toEqual([]);
});

it('core cleanup requires the exact stored ID in either direction', () => {
  const root = fixture(),
    self = peer('self').addr,
    p = peer();
  trackOutgoingAsk(root, self, { askId: 'Question', ts: 1, body: '?', toAddr: p.addr });
  trackIncomingAsk(root, self, { id: 'Question', kind: 'ask', from: p, ts: 1, body: '?' });
  const read = RelayDirectoryHandle.prototype.readFile;
  const alias = vi.spyOn(RelayDirectoryHandle.prototype, 'readFile').mockImplementation(function (
    this: RelayDirectoryHandle,
    name,
  ) {
    return read.call(this, name.replace('question.json', 'Question.json'));
  });
  const unlink = vi.spyOn(RelayDirectoryHandle.prototype, 'unlinkFile');
  try {
    core.clearAsk(root, self, 'question');
    expect(unlink).not.toHaveBeenCalled();
    expect(core.readOutgoingAsk(root, self, 'Question')?.askId).toBe('Question');
    expect(core.readIncomingAsk(root, self, 'Question')?.id).toBe('Question');
  } finally {
    alias.mockRestore();
    unlink.mockRestore();
  }
});

it('rechecks the terminal outcome before publishing a cancellation based on a stale read', async () => {
  const root = fixture(),
    host = start(),
    self = deriveAddr('/work', 'self'),
    p = peer();
  writeRecord(root, p);
  const out = { askId: 'racing', body: 'answer?', ts: 1, toAddr: p.addr };
  trackOutgoingAsk(root, self, out);
  const read = RelayDirectoryHandle.prototype.readFile;
  let raced = false;
  const fault = vi.spyOn(RelayDirectoryHandle.prototype, 'readFile').mockImplementation(function (
    this: RelayDirectoryHandle,
    name,
  ) {
    if (name === p.addr + '.json' && !raced) {
      raced = true;
      trackOutgoingAsk(root, self, { ...out, result: { state: 'answered', body: 'first' } });
    }
    return read.call(this, name);
  });
  try {
    await host.run({ action: 'cancel', messageId: out.askId });
    expect(raced).toBe(true);
    expect((await host.run({ action: 'result', messageId: out.askId })).details).toMatchObject({
      state: 'answered',
      body: 'first',
    });
    expect(unreadCount(root, p.addr)).toBe(0);
  } finally {
    fault.mockRestore();
  }
});

it('does not retain a never-sent ask after a post-rename tracking failure', async () => {
  const root = fixture(),
    host = start(),
    self = deriveAddr('/work', 'self'),
    p = peer();
  writeRecord(root, p);
  const fault = vi.spyOn(RelayDirectoryHandle.prototype, 'sync').mockImplementationOnce(() => {
    throw new Error('tracking sync');
  });
  try {
    await expect(host.run({ action: 'ask', to: p.addr, message: 'not sent' })).rejects.toThrow('tracking sync');
  } finally {
    fault.mockRestore();
  }
  expect(outgoingAskIds(root, self)).toEqual([]);
  expect(unreadCount(root, p.addr)).toBe(0);
});

it('does not also return a late answer arriving during ACK grace', async () => {
  const root = fixture();
  const host = start();
  const self = deriveAddr('/work', 'self');
  const p = { ...peer(), offline: false };
  writeRecord(root, p);
  const ask = host.run({ action: 'ask', to: p.addr, message: 'ping', timeoutMs: 1000 });
  const id = outgoingAskIds(root, self)[0]!;
  const claim = claimInbox(root, p.addr)!;
  await new Promise((resolve) => setTimeout(resolve, 1200));
  const answer: Letter = { ts: Date.now(), id: 'after-timeout', body: 'pong', from: p, kind: 'reply', replyTo: id };
  deposit(root, self, answer);
  expect(await awaitReceipt(root, self, answer, 3000)).toBe('delivered');
  ackClaimedLetter(root, p.addr, claim.claimToken, claim.fileTokens[0]!);
  expect((await ask).details.state).toBe('unanswered');
  expect((await host.run({ action: 'result', messageId: id })).details.state).toBe('answered');
  expect(host.sends).toHaveLength(1);
}, 10000);

it('checks original peer even during the receipt wait, protects same-ID pending asks, and ignores terminal replay', async () => {
  const root = fixture();
  const host = start();
  const self = deriveAddr('/work', 'self');
  const p = { ...peer(), offline: false };
  const other = peer('other');
  writeRecord(root, p);
  writeRecord(root, other);
  claimAlias(root, 'ci', p.addr, p.sessionId);
  const waiting = host.run({ action: 'ask', to: '@ci', message: 'question', timeoutMs: 10000 });
  const claim = claimInbox(root, p.addr)!;
  const token = claim.fileTokens[0]!;
  const ask = readClaimedLetter(root, p.addr, claim.claimToken, token)!;
  const lookup = { action: 'result', messageId: ask.id };
  claimAlias(root, 'ci', other.addr, other.sessionId);
  trackIncomingAsk(root, self, { ...ask, from: p, body: '/reload' });
  for (const kind of ['reply', 'cancel', 'decline'] as const) {
    const wrong = { id: `wrong-${kind}`, kind, from: other, replyTo: ask.id, body: 'wrong', ts: Date.now() };
    deposit(root, self, wrong);
    expect(await awaitReceipt(root, self, wrong, 3000)).toBe('delivered');
    expect((await host.run(lookup)).details.state).toBe('waiting');
  }
  const pending = await host.run({ action: 'pending' });
  expect(pending.content[0]!.text).toContain(BOUNDARY_PREAMBLE);
  expect(pending.content[0]!.text).toContain('/reload');
  const answer: Letter = { id: 'real', kind: 'reply', from: p, replyTo: ask.id, body: '/quit', ts: Date.now() };
  deposit(root, self, answer);
  expect(await awaitReceipt(root, self, answer, 3000)).toBe('delivered');
  ackClaimedLetter(root, p.addr, claim.claimToken, token);
  const result = await waiting;
  expect(result.details).toMatchObject({ state: 'answered', body: '/quit', target: p.addr });
  expect(result.content[0]!.text).toContain(BOUNDARY_PREAMBLE);
  expect(pendingAsks(root, self)).toHaveLength(1);
  host.emit('session_shutdown');
  deposit(root, self, answer);
  const conflict: Letter = { ...answer, id: 'later', kind: 'decline', ts: answer.ts + 1 };
  deposit(root, self, conflict);
  const restarted = start();
  expect(await awaitReceipt(root, self, conflict, 3000)).toBe('delivered');
  expect(restarted.sends).toHaveLength(1);
  expect((await restarted.run(lookup)).details).toMatchObject({ state: 'answered', body: '/quit' });
}, 15000);

it('supports explicit decline and withdrawal between two sessions without changing ordinary reply targets', async () => {
  const root = fixture();
  const a = start();
  const b = start('peer');
  const p = peer();
  const ask = (message: string) => a.run({ action: 'ask', to: p.addr, message, timeoutMs: 10000 });
  const first = ask('available?');
  await vi.waitFor(() => expect(pendingAsks(root, p.addr)).toHaveLength(1), { timeout: 4000 });
  const id = pendingAsks(root, p.addr)[0]!.id;
  const decline = await b.run({ action: 'decline', replyTo: id, message: '/deny' });
  expect(decline.details).toMatchObject({ replyTo: id, receipt: 'delivered' });
  expect((await first).details).toMatchObject({ state: 'declined', body: '/deny' });
  expect((await a.run({ action: 'result', messageId: id })).content[0]!.text).toContain(BOUNDARY_PREAMBLE);
  expect(pendingAsks(root, p.addr)).toEqual([]);
  const second = ask('still there?');
  await vi.waitFor(() => expect(pendingAsks(root, p.addr)).toHaveLength(1), { timeout: 4000 });
  const messageId = pendingAsks(root, p.addr)[0]!.id;
  const cancelling = a.run({ action: 'cancel', messageId });
  expect((await second).details.state).toBe('cancelled');
  expect((await cancelling).details.receipt).toBe('delivered');
  expect(pendingAsks(root, p.addr)).toEqual([]);
  expect((await a.run({ action: 'result', messageId })).details.state).toBe('cancelled');
}, 15000);

it('commits cancellation before the receipt wait and keeps a racing reply ordinary through a switch', async () => {
  const root = fixture();
  const host = start();
  const self = deriveAddr('/work', 'self');
  const p = { ...peer(), offline: false };
  writeRecord(root, p);
  const asking = host.run({ action: 'ask', to: p.addr, message: 'race' });
  const messageId = outgoingAskIds(root, self)[0]!;
  const cancel = host.run({ action: 'cancel', messageId });
  const lookup = { action: 'result', messageId };
  expect((await host.run(lookup)).details.state).toBe('cancelled');
  const reply: Letter = { id: 'racing', kind: 'reply', replyTo: messageId, ts: Date.now(), from: p, body: 'late' };
  deposit(root, self, reply);
  expect(await awaitReceipt(root, self, reply, 3000)).toBe('delivered');
  expect(host.sends[0]!.message.content).toContain('late');
  host.switchTo('other');
  const claim = claimInbox(root, p.addr)!;
  for (const token of claim.fileTokens) ackClaimedLetter(root, p.addr, claim.claimToken, token);
  expect((await asking).details.askId).toBe(messageId);
  expect((await cancel).details.askId).toBe(messageId);
  expect((await host.run(lookup)).details.state).toBeUndefined();
  host.switchTo('self');
  expect((await host.run(lookup)).details.state).toBe('cancelled');
});

it('retries rather than acknowledging an answer after a transient record read failure', async () => {
  const root = fixture(),
    host = start(),
    self = deriveAddr('/work', 'self'),
    p = peer();
  writeRecord(root, p);
  const pending = host.run({ action: 'ask', to: p.addr, message: 'ping', timeoutMs: 14000 });
  const id = outgoingAskIds(root, self)[0]!;
  const answer: Letter = { kind: 'reply', id: 'answer', replyTo: id, from: p, ts: Date.now(), body: 'ok' };
  const read = RelayDirectoryHandle.prototype.readFile;
  let readingAnswer = false;
  let failed = false;
  const fault = vi.spyOn(RelayDirectoryHandle.prototype, 'readFile').mockImplementation(function (
    this: RelayDirectoryHandle,
    name,
  ) {
    // Target the inbox handler, not the other instance's outcome poll.
    if (name === `${answer.ts}-${answer.id}.json`) readingAnswer = true;
    if (readingAnswer && !failed && name === 'out-' + id + '.json') {
      failed = true;
      throw Object.assign(new Error('disk error'), { code: 'EIO' });
    }
    return read.call(this, name);
  });
  try {
    deposit(root, self, answer);
    await vi.waitFor(() => expect(failed).toBe(true), { timeout: 3500 });
    expect(await awaitReceipt(root, self, answer, 50)).toBe('queued');
    expect((await pending).details).toMatchObject({ state: 'answered', body: 'ok' });
    expect(await awaitReceipt(root, self, answer, 1000)).toBe('delivered');
    expect(host.sends).toHaveLength(0);
  } finally {
    fault.mockRestore();
  }
}, 18000);

it('disambiguates a pending ask from same-ID ordinary mail only with explicit sender address', async () => {
  const root = fixture(),
    host = start(),
    self = deriveAddr('/work', 'self'),
    p = peer(),
    other = peer('other');
  writeRecord(root, p);
  writeRecord(root, other);
  const ask: Letter = { kind: 'ask', id: 'mixed', from: p, body: 'question', ts: 1 };
  trackIncomingAsk(root, self, ask);
  host.setBranch([delivery({ ...ask, kind: 'message', from: other })]);
  const decline = { action: 'decline', replyTo: ask.id };
  expect((await host.run(decline)).content[0]?.text).toContain('ambiguous');
  expect((await host.run({ ...decline, to: other.addr })).details.target).toBeUndefined();
  expect((await host.run({ ...decline, to: p.addr })).details.target).toBe(p.addr);
  expect(unreadCount(root, other.addr)).toBe(0);
});

it('a withdrawal clears only the matching incoming ask, never the opposite waiter', async () => {
  const root = fixture(),
    host = start(),
    self = deriveAddr('/work', 'self'),
    p = peer();
  writeRecord(root, p);
  const ask = host.run({ action: 'ask', to: p.addr, message: 'outgoing', timeoutMs: 10000 });
  const id = outgoingAskIds(root, self)[0]!;
  trackIncomingAsk(root, self, { kind: 'ask', id, from: p, body: 'incoming', ts: Date.now() });
  const cancel: Letter = { kind: 'cancel', id: 'withdraw', from: p, body: 'withdraw', ts: Date.now(), replyTo: id };
  deposit(root, self, cancel);
  expect(await awaitReceipt(root, self, cancel, 3000)).toBe('delivered');
  expect(pendingAsks(root, self)).toEqual([]);
  expect((await host.run({ action: 'result', messageId: id })).details.state).toBe('waiting');
  deposit(root, self, { ...cancel, kind: 'reply', id: 'answer', body: 'yes' });
  expect((await ask).details.state).toBe('answered');
}, 15000);

it('never redirects a reply to a different peer reusing a closed ask ID', async () => {
  const root = fixture(),
    host = start(),
    self = deriveAddr('/work', 'self'),
    a = peer('one'),
    b = peer('two');
  writeRecord(root, a);
  writeRecord(root, b);
  const first: Letter = { id: 'shared-ask', from: a, kind: 'ask', body: 'first', ts: 1 };
  host.setBranch([delivery(first)]);
  const second: Letter = { ...first, from: b, ts: 2, body: 'second' };
  deposit(root, self, second);
  expect(await awaitReceipt(root, self, second, 4000)).toBe('delivered');
  const answer = { action: 'reply', replyTo: first.id, message: 'answer' };
  expect((await host.run(answer)).content[0]?.text).toContain('ambiguous');
  expect(unreadCount(root, b.addr)).toBe(0);
  expect((await host.run({ ...answer, to: b.addr })).details.target).toBe(b.addr);
}, 10000);

it('does not discard a valid claimed answer on a transient read error', async () => {
  const root = fixture(),
    host = start(),
    self = deriveAddr('/work', 'self'),
    p = peer();
  writeRecord(root, p);
  const pending = host.run({ action: 'ask', to: p.addr, message: 'question', timeoutMs: 14000 });
  const id = outgoingAskIds(root, self)[0]!;
  // An intentionally old timestamp is valid only with exact correlation.
  const askDigest = core.readOutgoingAsk(root, self, id)!.askDigest!;
  const reply: Letter = { id: 'valid-answer', replyTo: id, kind: 'reply', body: 'yes', from: p, ts: 123, askDigest };
  const read = RelayDirectoryHandle.prototype.readFile;
  let failed = false;
  const fault = vi.spyOn(RelayDirectoryHandle.prototype, 'readFile').mockImplementation(function (
    this: RelayDirectoryHandle,
    name,
  ) {
    if (!failed && name === '123-valid-answer.json') {
      failed = true;
      throw Object.assign(new Error('read failed'), { code: 'EIO' });
    }
    return read.call(this, name);
  });
  try {
    deposit(root, self, reply);
    await vi.waitFor(() => expect(failed).toBe(true), { timeout: 4000 });
    expect(await awaitReceipt(root, self, reply, 0)).toBe('queued');
    expect((await pending).details).toMatchObject({ state: 'answered', body: 'yes' });
    expect(await awaitReceipt(root, self, reply, 1000)).toBe('delivered');
  } finally {
    fault.mockRestore();
  }
}, 18000);

it('delivers a cross-instance response as ordinary mail if the waiter exits during publication', async () => {
  const root = fixture(),
    first = start(),
    self = deriveAddr('/work', 'self'),
    p = peer();
  const watch = vi.spyOn(RelayDirectoryHandle.prototype, 'watch');
  const second = start();
  const drainSecond = watch.mock.calls[0]![0];
  watch.mockRestore();
  writeRecord(root, p);
  const abort = new AbortController();
  const waiting = first.run({ action: 'ask', to: p.addr, message: 'one' }, abort.signal);
  const id = outgoingAskIds(root, self)[0]!;
  const write = RelayDirectoryHandle.prototype.writeFileAtomic;
  const fault = vi.spyOn(RelayDirectoryHandle.prototype, 'writeFileAtomic').mockImplementation(function (
    this: RelayDirectoryHandle,
    name,
    body,
    notify,
  ) {
    if (name === 'out-' + id + '.json' && JSON.parse(body).result) abort.abort();
    return write.call(this, name, body, notify);
  });
  try {
    const reply: Letter = { kind: 'reply', replyTo: id, id: 'answer', ts: Date.now(), body: 'race', from: p };
    deposit(root, self, reply);
    drainSecond();
    expect((await waiting).details.state).toBe('unanswered');
    expect(await awaitReceipt(root, self, reply, 3000)).toBe('delivered');
    expect([...first.sends, ...second.sends]).toHaveLength(1);
  } finally {
    fault.mockRestore();
  }
});
it('does not reinterpret a missing sender address as another peer name', async () => {
  const root = fixture(),
    host = start(),
    p = peer(),
    q = { ...peer('other'), name: p.addr };
  writeRecord(root, q);
  const msg: Letter = { id: 'collision', kind: 'message', ts: 1, from: p, body: 'hello' };
  host.setBranch([delivery(msg), delivery({ ...msg, from: q })]);
  const reply = await host.run({ action: 'reply', to: p.addr, replyTo: msg.id, message: 'not for q' });
  expect(reply.details.target).toBeUndefined();
  expect(unreadCount(root, q.addr)).toBe(0);
});

it.each(['deadline', 'eviction'])(
  'keeps a timely cross-instance answer through %s before acknowledgement',
  async (race) => {
    const root = fixture(),
      first = start(),
      self = deriveAddr('/work', 'self'),
      p = peer();
    const watch = vi.spyOn(RelayDirectoryHandle.prototype, 'watch');
    const second = start();
    const drain = watch.mock.calls[0]![0];
    watch.mockRestore();
    writeRecord(root, p);
    const waiting = first.run({ action: 'ask', to: p.addr, message: 'one', timeoutMs: 5000 });
    const id = outgoingAskIds(root, self)[0]!;
    const response: Letter = { kind: 'reply', id: 'timely', replyTo: id, body: 'reply', ts: Date.now(), from: p };
    deposit(root, self, response);
    drain();
    const detached = claimInbox(root, self)!;
    const now = vi.spyOn(Date, 'now');
    try {
      if (race === 'deadline') now.mockReturnValue(Date.now() + 6000);
      expect((await waiting).details.state).toBe('answered');
      if (race === 'eviction') {
        for (let i = 1; i < ASK_HISTORY_LIMIT; i++)
          trackOutgoingAsk(root, self, { askId: 'retain-' + i, toAddr: p.addr, body: '?', ts: Date.now() + i });
        const replacement = await second.run(
          { action: 'ask', to: p.addr, message: 'replacement' },
          AbortSignal.abort(),
        );
        expect(replacement.details.askId).toBeDefined();
        expect(outgoingAskIds(root, self)).toContain(id);
      }
    } finally {
      now.mockRestore();
    }
    requeueClaimedLetter(root, self, detached.claimToken, detached.fileTokens[0]!);
    expect(await awaitReceipt(root, self, response, 5000)).toBe('delivered');
    expect(first.sends.length + second.sends.length).toBe(0);
  },
  14000,
);

it('refuses ordinary mail that collides with a closed question from the same sender', async () => {
  const root = fixture(),
    host = start(),
    p = peer();
  writeRecord(root, p);
  const ask: Letter = { kind: 'ask', id: 'q', body: 'old', ts: 1, from: p };
  host.setBranch([delivery(ask), delivery({ ...ask, kind: 'message', ts: 2 })]);
  const reply = await host.run({ action: 'reply', replyTo: 'q', to: p.addr, message: 'reply' });
  expect(reply.details.messageId).toBeUndefined();
  expect(unreadCount(root, p.addr)).toBe(0);
});

it('rechecks ordinary mail after a same-peer question becomes pending', async () => {
  const root = fixture(),
    host = start(),
    p = peer(),
    self = deriveAddr('/work', 'self');
  writeRecord(root, p);
  const msg: Letter = { kind: 'message', id: 'changing', body: 'old', ts: 1, from: p };
  host.setBranch([delivery(msg)]);
  const lock = RelayDirectoryHandle.prototype.lockExclusive;
  const fault = vi.spyOn(RelayDirectoryHandle.prototype, 'lockExclusive').mockImplementationOnce(function (
    this: RelayDirectoryHandle,
  ) {
    trackIncomingAsk(root, self, { ...msg, kind: 'ask', ts: 2 });
    lock.call(this);
  });
  try {
    const reply = await host.run({ action: 'reply', replyTo: msg.id, message: 'response' });
    expect(fault).toHaveBeenCalled();
    expect(reply.details.messageId).toBeUndefined();
    expect(unreadCount(root, p.addr)).toBe(0);
    expect(pendingAsks(root, self)).toHaveLength(1);
  } finally {
    fault.mockRestore();
  }
});

it('does not consume an ordinary reply as the answer to an unseen same-ID question', async () => {
  const root = fixture(),
    a = start(),
    b = start('peer'),
    own = deriveAddr('/work', 'self'),
    p = peer();
  const msg: Letter = { id: 'reused', kind: 'message', ts: 1, from: { ...p, addr: own }, body: 'hi' };
  b.setBranch([delivery(msg)]);
  trackOutgoingAsk(root, own, { askId: msg.id, body: 'unrelated', ts: 2, toAddr: p.addr });
  const reply = await b.run({ action: 'reply', replyTo: msg.id, message: 'answer' });
  expect(reply.details.receipt).toBe('delivered');
  expect((await a.run({ action: 'result', messageId: msg.id })).details.state).toBe('unanswered');
  expect(a.sends).toHaveLength(1);
});

it('requires the immutable sender address to disambiguate a reply, not a reassigned alias', async () => {
  const root = fixture(),
    a = start(),
    p = peer(),
    other = peer('other');
  writeRecord(root, p);
  writeRecord(root, other);
  const letter: Letter = { id: 'same', kind: 'message', ts: 1, from: p, body: 'hi' };
  a.setBranch([delivery(letter), delivery({ ...letter, from: other })]);
  claimAlias(root, 'ci', p.addr, p.sessionId);
  claimAlias(root, 'ci', other.addr, other.sessionId);
  const reply = await a.run({ action: 'reply', replyTo: letter.id, to: '@ci', message: 'answer' });
  expect(reply.details.messageId).toBeUndefined();
  expect(unreadCount(root, other.addr)).toBe(0);
});

it('returns the ask id for a successful local cancellation without a registration', async () => {
  const root = fixture(),
    a = start(),
    me = deriveAddr('/work', 'self');
  trackOutgoingAsk(root, me, { askId: 'gone', ts: 2, body: '?', toAddr: peer().addr });
  expect((await a.run({ action: 'cancel', messageId: 'gone' })).details).toMatchObject({
    askId: 'gone',
    state: 'cancelled',
  });
});

it.each(['reply', 'cancel'])('rechecks a %s prefix under the ask lock', async (action) => {
  const root = fixture(),
    a = start(),
    me = deriveAddr('/work', 'self'),
    p = peer();
  writeRecord(root, p);
  const add = (id: string) =>
    action === 'reply'
      ? trackIncomingAsk(root, me, { id, kind: 'ask', body: id, ts: 1, from: p })
      : trackOutgoingAsk(root, me, { askId: id, ts: 1, body: id, toAddr: p.addr });
  add('shared-one');
  const lock = RelayDirectoryHandle.prototype.lockExclusive;
  const swap = vi.spyOn(RelayDirectoryHandle.prototype, 'lockExclusive').mockImplementationOnce(function (
    this: RelayDirectoryHandle,
  ) {
    add('shared-two');
    lock.call(this);
  });
  try {
    const sent = await a.run({ action, messageId: 'shared-', replyTo: 'shared-', message: 'ok' });
    expect(swap).toHaveBeenCalled();
    expect(sent.details.messageId).toBeUndefined();
    expect(unreadCount(root, p.addr)).toBe(0);
  } finally {
    swap.mockRestore();
  }
});

it('schedules the next inbox drain when a handoff masks an unrelated short answer', async () => {
  const root = fixture(),
    me = deriveAddr('/work', 'self'),
    p = peer();
  const watch = vi.spyOn(RelayDirectoryHandle.prototype, 'watch');
  const first = start(),
    second = start();
  const drain = watch.mock.calls[1]![0];
  watch.mockRestore();
  writeRecord(root, p);
  const initial = first.run({ action: 'ask', to: p.addr, message: 'one', timeoutMs: 5000 });
  const id = outgoingAskIds(root, me)[0]!;
  const next = second.run({ action: 'ask', to: p.addr, message: 'two', timeoutMs: 1000 });
  const two = outgoingAskIds(root, me).find((x) => x !== id)!;
  deposit(root, me, { id: 'first-answer', replyTo: id, kind: 'reply', body: 'one', from: p, ts: Date.now() });
  drain();
  deposit(root, me, { id: 'second-answer', replyTo: two, kind: 'reply', body: 'two', from: p, ts: Date.now() });
  drain();
  expect((await next).details).toMatchObject({ state: 'answered', body: 'two' });
  expect((await initial).details).toMatchObject({ state: 'answered', body: 'one' });
}, 8000);

it('does not settle twice if a timeout observes a response and the final sync fails', async () => {
  const root = fixture(),
    first = start(),
    me = deriveAddr('/work', 'self'),
    p = peer();
  const watch = vi.spyOn(RelayDirectoryHandle.prototype, 'watch');
  const second = start();
  const drain = watch.mock.calls[0]![0];
  watch.mockRestore();
  writeRecord(root, p);
  const timer = vi.spyOn(global, 'setTimeout');
  const waiting = first.run({ action: 'ask', to: p.addr, message: 'one', timeoutMs: 15234 });
  const expire = timer.mock.calls.find((c) => c[1] === 15234)![0] as () => void;
  timer.mockRestore();
  const id = outgoingAskIds(root, me)[0]!;
  deposit(root, me, { kind: 'reply', id: 'offered', replyTo: id, from: p, body: 'reply', ts: Date.now() });
  drain();
  const sync = vi.spyOn(RelayDirectoryHandle.prototype, 'sync').mockImplementationOnce(() => {
    throw new Error('sync failed');
  });
  try {
    expect(() => expire()).not.toThrow();
    expect(sync).toHaveBeenCalled();
    expect((await waiting).details.state).toBe('answered');
    expect(second.sends).toHaveLength(0);
  } finally {
    sync.mockRestore();
  }
});

it('releases an aborted waiter even while another session owns the ask lock', async () => {
  const root = fixture(),
    first = start(),
    second = start(),
    self = deriveAddr('/work', 'self'),
    p = peer();
  writeRecord(root, p);
  const abort = new AbortController();
  const waiting = first.run({ action: 'ask', to: p.addr, message: 'one' }, abort.signal);
  const id = outgoingAskIds(root, self)[0]!;
  withAskLock(root, self, () => abort.abort());
  expect((await waiting).details.state).toBe('unanswered');
  const reply: Letter = { kind: 'reply', replyTo: id, id: 'after-abort', body: 'late', from: p, ts: Date.now() };
  deposit(root, self, reply);
  expect(await awaitReceipt(root, self, reply, 3500)).toBe('delivered');
  expect([...first.sends, ...second.sends]).toHaveLength(1);
});
it('does not consume a late ordinary answer when the waiting process polls after the deadline', async () => {
  const root = fixture(),
    first = start(),
    self = deriveAddr('/work', 'self'),
    p = peer();
  const watch = vi.spyOn(RelayDirectoryHandle.prototype, 'watch');
  const second = start();
  const drain = watch.mock.calls[0]![0];
  watch.mockRestore();
  writeRecord(root, p);
  const waiting = first.run({ action: 'ask', to: p.addr, message: 'one', timeoutMs: 1000 });
  const id = outgoingAskIds(root, self)[0]!;
  const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 2000);
  try {
    deposit(root, self, { kind: 'reply', replyTo: id, id: 'late', from: p, body: 'late', ts: Date.now() });
    drain();
    expect(second.sends).toHaveLength(1);
    expect((await waiting).details.state).toBe('unanswered');
  } finally {
    now.mockRestore();
  }
});

it.each(['reply', 'decline'])('cannot %s a replacement question after target lookup', async (action) => {
  const root = fixture(),
    host = start(),
    self = deriveAddr('/work', 'self'),
    p = peer();
  writeRecord(root, p);
  const ask: Letter = { kind: 'ask', id: 'serial', body: 'original', from: p, ts: 1 };
  const replacement = { ...ask, body: 'other' };
  trackIncomingAsk(root, self, ask);
  const lock = RelayDirectoryHandle.prototype.lockExclusive;
  const swap = vi.spyOn(RelayDirectoryHandle.prototype, 'lockExclusive').mockImplementationOnce(function (
    this: RelayDirectoryHandle,
  ) {
    clearAsk(root, self, ask.id, 'in');
    trackIncomingAsk(root, self, replacement);
    lock.call(this);
  });
  try {
    const answer = await host.run({ action, replyTo: ask.id, message: 'ok' });
    expect(swap).toHaveBeenCalled();
    expect(answer.details.messageId).toBeUndefined();
    expect(unreadCount(root, p.addr)).toBe(0);
    expect(pendingAsks(root, self)).toEqual([replacement]);
  } finally {
    swap.mockRestore();
  }
});

it.each(['reply', 'decline', 'cancel'] as const)(
  'observes another instance recording %s before eviction',
  async (kind) => {
    const root = fixture(),
      first = start(),
      self = deriveAddr('/work', 'self'),
      p = peer();
    const watch = vi.spyOn(RelayDirectoryHandle.prototype, 'watch');
    const second = start();
    const drainSecond = watch.mock.calls[0]![0];
    watch.mockRestore();
    writeRecord(root, p);
    const pending = first.run({ action: 'ask', to: p.addr, message: 'oldest', timeoutMs: 15000 });
    const id = outgoingAskIds(root, self)[0]!;
    expect((await second.run({ action: 'result', messageId: id })).details.state).toBe('waiting');
    for (let i = 1; i < ASK_HISTORY_LIMIT; i++)
      trackOutgoingAsk(root, self, { askId: 'old-' + i, body: '?', ts: Date.now() + i, toAddr: p.addr });
    const response: Letter = { id: 'answer', kind, replyTo: id, ts: Date.now(), body: 'done', from: p };
    if (kind === 'cancel') await second.run({ action: 'cancel', messageId: id });
    else {
      deposit(root, self, response);
      drainSecond();
    }
    // Fill history synchronously, before the originating instance can poll.
    await second.run({ action: 'ask', to: p.addr, message: 'replacement' }, AbortSignal.abort());
    expect(outgoingAskIds(root, self)).toContain(id);
    const answer = await pending;
    expect(answer.details.state).toBe(kind === 'reply' ? 'answered' : kind === 'decline' ? 'declined' : 'cancelled');
    if (kind !== 'cancel') {
      expect(await awaitReceipt(root, self, response, 6000)).toBe('delivered');
      expect(first.sends).toHaveLength(0);
      expect(second.sends).toHaveLength(0);
      expect(core.readAudit(root).filter((r) => r.event === 'deliver' && r.messageId === response.id)).toHaveLength(1);
      expect(answer.details.body).toBe('done');
      expect(answer.content[0]?.text).toContain(BOUNDARY_PREAMBLE);
    }
  },
  18000,
);

it('protects an active waiter in another instance from eviction', async () => {
  const root = fixture(),
    first = start(),
    second = start(),
    self = deriveAddr('/work', 'self'),
    p = peer();
  writeRecord(root, p);
  const pending = first.run({ action: 'ask', to: p.addr, message: 'oldest', timeoutMs: 20000 });
  const id = outgoingAskIds(root, self)[0]!;
  for (let i = 1; i < ASK_HISTORY_LIMIT; i++)
    trackOutgoingAsk(root, self, {
      askId: 'closed-' + i,
      body: 'old',
      toAddr: p.addr,
      ts: Date.now() + i,
      result: { state: 'answered' },
    });
  await second.run({ action: 'ask', to: p.addr, message: 'replacement' }, AbortSignal.abort());
  expect(outgoingAskIds(root, self)).toContain(id);
  expect(outgoingAskIds(root, self)).not.toContain('closed-1');
  second.emit('session_shutdown');
  deposit(root, self, { id: 'finish-wait', kind: 'reply', replyTo: id, ts: Date.now(), body: 'done', from: p });
  expect((await pending).details.state).toBe('answered');
}, 25000);

it('never offers a conflicting same-ID ask with a reply hint for another peer', async () => {
  const root = fixture(),
    host = start(),
    self = deriveAddr('/work', 'self');
  const one: Letter = { kind: 'ask', id: 'collision', from: peer('a'), body: 'first', ts: Date.now() };
  const two = { ...one, ts: one.ts + 1, from: peer('b'), body: 'second' };
  deposit(root, self, one);
  expect(await awaitReceipt(root, self, one, 3000)).toBe('delivered');
  deposit(root, self, two);
  await vi.waitFor(() => expect(unreadCount(root, self)).toBe(0), { timeout: 4000 });
  expect(await awaitReceipt(root, self, two, 50)).not.toBe('delivered');
  expect(host.sends).toHaveLength(1);
  expect(pendingAsks(root, self)).toMatchObject([{ from: { addr: one.from.addr } }]);
}, 10000);

it('settles an answer already published locally even if directory sync fails', async () => {
  const root = fixture(),
    host = start(),
    self = deriveAddr('/work', 'self'),
    p = peer();
  writeRecord(root, p);
  const waiting = host.run({ action: 'ask', to: p.addr, message: 'sync', timeoutMs: 1800 });
  const id = outgoingAskIds(root, self)[0]!;
  const file = path.join(root, self + '.asks', 'out-' + id + '.json');
  let failed = false;
  const sync = RelayDirectoryHandle.prototype.sync;
  const fault = vi.spyOn(RelayDirectoryHandle.prototype, 'sync').mockImplementation(function (
    this: RelayDirectoryHandle,
  ) {
    if (!failed && JSON.parse(fs.readFileSync(file, 'utf8')).result) {
      failed = true;
      throw new Error('sync failed');
    }
    sync.call(this);
  });
  try {
    deposit(root, self, { id: 'response', kind: 'reply', from: p, replyTo: id, body: 'yes', ts: Date.now() });
    expect((await waiting).details).toMatchObject({ state: 'answered', body: 'yes' });
    expect(failed).toBe(true);
    expect(host.sends).toHaveLength(0);
  } finally {
    fault.mockRestore();
  }
});

it.each(['before', 'queued', 'acked', 'swept', 'expired'])(
  'recovers a crash at withdrawal publication: %s',
  async (phase) => {
    const root = fixture(),
      host = start(),
      self = deriveAddr('/work', 'self'),
      p = peer();
    writeRecord(root, p);
    const id = 'interrupted';
    trackOutgoingAsk(root, self, { askId: id, body: '?', ts: 1, toAddr: p.addr });
    // Restart from the exact durable image at the deposit boundary, without
    // running the original process's rollback or commit in that image.
    const image = fixture();
    const write = RelayDirectoryHandle.prototype.writeFileAtomic;
    const fault = vi.spyOn(RelayDirectoryHandle.prototype, 'writeFileAtomic').mockImplementation(function (
      this: RelayDirectoryHandle,
      name,
      body,
      notify,
    ) {
      if (JSON.parse(body).kind !== 'cancel') return write.call(this, name, body, notify);
      if (phase === 'before') fs.cpSync(root, image, { recursive: true });
      write.call(this, name, body, notify);
      if (phase !== 'before') fs.cpSync(root, image, { recursive: true });
    });
    try {
      await host.run({ action: 'cancel', messageId: id });
    } finally {
      fault.mockRestore();
    }
    if (phase === 'acked' || phase === 'swept' || phase === 'expired') {
      const claim = claimInbox(image, p.addr)!;
      ackClaimedLetter(image, p.addr, claim.claimToken, claim.fileTokens[0]!);
      if (phase === 'swept') sweepAcknowledgements(image, p.addr, Date.now() + 31 * 86400000, 30 * 86400000);
      if (phase === 'expired') {
        writeRecord(image, { ...p, lastSeenAt: 1 });
        sweep(image, Date.now(), () => true);
        expect(fs.existsSync(path.join(image, p.addr + '.json'))).toBe(false);
      }
    }
    const resumed = start();
    const result = () => resumed.run({ action: 'result', messageId: id });
    expect((await result()).details.state).toBe(phase === 'before' ? 'unanswered' : 'cancelled');
    if (phase === 'before') {
      const reply: Letter = { kind: 'reply', id: 'response', replyTo: id, from: p, ts: 2, body: 'still open' };
      deposit(image, self, reply);
      expect(await awaitReceipt(image, self, reply, 3000)).toBe('delivered');
      expect((await result()).details.body).toBe(reply.body);
    } else expect((await resumed.run({ action: 'cancel', messageId: id })).details.askId).toBeUndefined();
  },
);

it('restores the outgoing ask if cancellation storage fails after rename', async () => {
  const root = fixture(),
    host = start(),
    self = deriveAddr('/work', 'self'),
    p = peer();
  writeRecord(root, p);
  const pending = host.run({ action: 'ask', to: p.addr, message: 'withdraw' });
  const id = outgoingAskIds(root, self)[0]!;
  const fault = vi.spyOn(RelayDirectoryHandle.prototype, 'sync').mockImplementationOnce(() => {
    throw new Error('local sync');
  });
  try {
    await expect(host.run({ action: 'cancel', messageId: id })).rejects.toThrow('local sync');
  } finally {
    fault.mockRestore();
  }
  expect((await host.run({ action: 'result', messageId: id })).details.state).toBe('waiting');
  expect(unreadCount(root, p.addr)).toBe(1);
  await host.run({ action: 'cancel', messageId: id });
  expect((await pending).details.state).toBe('cancelled');
});

it.each(['reply', 'decline'])(
  'does not report an already deposited %s as a failed send if cleanup fails',
  async (action) => {
    const root = fixture(),
      host = start(),
      self = deriveAddr('/work', 'self'),
      p = peer();
    writeRecord(root, p);
    trackIncomingAsk(root, self, { id: 'pending', kind: 'ask', from: p, ts: 1, body: '?' });
    const fault = vi.spyOn(RelayDirectoryHandle.prototype, 'unlinkFile').mockImplementationOnce(() => {
      throw new Error('unlink failed');
    });
    try {
      const result = await host.run({ action, replyTo: 'pending', message: 'answer' });
      expect(result.details.messageId).toBeDefined();
      expect(unreadCount(root, p.addr)).toBe(1);
      expect(pendingAsks(root, self)).toEqual([]);
    } finally {
      fault.mockRestore();
    }
  },
);

it('leaves an ask outstanding when the target record cannot be read', async () => {
  const root = fixture(),
    host = start(),
    self = deriveAddr('/work', 'self'),
    p = peer();
  writeRecord(root, p);
  const pending = host.run({ action: 'ask', to: p.addr, message: 'record' });
  const id = outgoingAskIds(root, self)[0]!;
  const read = RelayDirectoryHandle.prototype.readFile;
  const fault = vi.spyOn(RelayDirectoryHandle.prototype, 'readFile').mockImplementation(function (
    this: RelayDirectoryHandle,
    name,
  ) {
    if (name === p.addr + '.json') throw Object.assign(new Error('unreadable peer'), { code: 'EIO' });
    return read.call(this, name);
  });
  try {
    await expect(host.run({ action: 'cancel', messageId: id })).rejects.toThrow('unreadable peer');
  } finally {
    fault.mockRestore();
  }
  expect((await host.run({ action: 'result', messageId: id })).details.state).toBe('waiting');
  await host.run({ action: 'cancel', messageId: id });
  expect((await pending).details.state).toBe('cancelled');
});

it('recognizes old reserved-looking incoming ask names without evicting them as outgoing', () => {
  const root = fixture(),
    self = deriveAddr('/work', 'self');
  const dir = path.join(root, self + '.asks');
  fs.mkdirSync(dir);
  const ask = { id: 'out-original', kind: 'ask', body: '?', from: peer(), ts: 1 };
  fs.writeFileSync(path.join(dir, 'out-original.json'), JSON.stringify(ask));
  expect(readIncomingAsk(root, self, ask.id)).toMatchObject(ask);
  expect(outgoingAskIds(root, self)).toEqual([]);
  expect(pendingAsks(root, self)).toMatchObject([ask]);
  clearAsk(root, self, 'original', 'out');
  expect(pendingAsks(root, self)).toMatchObject([ask]);
  clearAsk(root, self, ask.id, 'in');
  expect(pendingAsks(root, self)).toHaveLength(0);
});

it('does not acknowledge a withdrawal until the pending ask was actually removed', async () => {
  const root = fixture(),
    host = start(),
    self = deriveAddr('/work', 'self'),
    p = peer();
  trackIncomingAsk(root, self, { id: 'question', kind: 'ask', from: p, ts: 1, body: '?' });
  const cancel: Letter = { id: 'withdraw', replyTo: 'question', kind: 'cancel', from: p, ts: 2, body: 'withdraw' };
  const unlink = RelayDirectoryHandle.prototype.unlinkFile;
  let failed = false;
  const fault = vi.spyOn(RelayDirectoryHandle.prototype, 'unlinkFile').mockImplementation(function (
    this: RelayDirectoryHandle,
    name,
  ) {
    if (name === 'question.json' && !failed) {
      failed = true;
      throw Object.assign(new Error('I/O'), { code: 'EIO' });
    }
    return unlink.call(this, name);
  });
  try {
    deposit(root, self, cancel);
    await vi.waitFor(() => expect(failed).toBe(true), { timeout: 4000 });
    expect(await awaitReceipt(root, self, cancel, 50)).toBe('queued');
    expect(await awaitReceipt(root, self, cancel, 11000)).toBe('delivered');
    expect(pendingAsks(root, self)).toEqual([]);
    expect(host.sends).toHaveLength(1);
  } finally {
    fault.mockRestore();
  }
}, 17000);

it('does not roll back a published cancellation when directory sync fails', async () => {
  const root = fixture(),
    host = start(),
    self = deriveAddr('/work', 'self'),
    p = peer();
  writeRecord(root, p);
  const pending = host.run({ action: 'ask', to: p.addr, message: 'test' });
  const id = outgoingAskIds(root, self)[0]!;
  const sync = RelayDirectoryHandle.prototype.sync;
  const fault = vi.spyOn(RelayDirectoryHandle.prototype, 'sync').mockImplementation(function (
    this: RelayDirectoryHandle,
  ) {
    if (fs.readdirSync(path.join(root, p.addr + '.inbox')).filter((f) => f.endsWith('.json')).length === 2)
      throw new Error('sync failed after publish');
    sync.call(this);
  });
  try {
    expect((await host.run({ action: 'cancel', messageId: id })).details.receipt).toBe('uncertain');
    expect(unreadCount(root, p.addr)).toBe(2);
    expect((await host.run({ action: 'result', messageId: id })).details.state).toBe('cancelled');
    expect((await pending).details.state).toBe('cancelled');
  } finally {
    fault.mockRestore();
  }
});

it('commits local withdrawal before publication and rolls it back on deposit failure', async () => {
  const root = fixture(),
    host = start(),
    self = deriveAddr('/work', 'self'),
    p = peer();
  writeRecord(root, p);
  const waiting = host.run({ action: 'ask', to: p.addr, message: 'test', timeoutMs: 10000 });
  const id = outgoingAskIds(root, self)[0]!;
  const original = RelayDirectoryHandle.prototype.writeFileAtomic;
  const cancel = () => host.run({ action: 'cancel', messageId: id });
  for (const blocked of ['out-', '.json-inbox']) {
    const fault = vi.spyOn(RelayDirectoryHandle.prototype, 'writeFileAtomic').mockImplementation(function (
      this: RelayDirectoryHandle,
      file,
      body,
    ) {
      if (blocked === 'out-' ? file.startsWith('out-') : body.includes('"kind":"cancel"')) throw new Error('no write');
      original.call(this, file, body);
    });
    try {
      await expect(cancel()).rejects.toThrow('no write');
    } finally {
      fault.mockRestore();
    }
    expect(unreadCount(root, p.addr)).toBe(1);
    expect((await host.run({ action: 'result', messageId: id })).details.state).toBe('waiting');
  }
  await cancel();
  expect((await waiting).details.state).toBe('cancelled');
  expect(unreadCount(root, p.addr)).toBe(2);
});

it('never shows a cancellation that subsequently rolls back', async () => {
  const root = fixture(),
    host = start(),
    other = start(),
    self = deriveAddr('/work', 'self'),
    p = peer();
  writeRecord(root, p);
  const id = 'open';
  trackOutgoingAsk(root, self, { askId: id, ts: 1, body: '?', toAddr: p.addr });
  const write = RelayDirectoryHandle.prototype.writeFileAtomic;
  let seen: Promise<Result> | undefined;
  const fault = vi.spyOn(RelayDirectoryHandle.prototype, 'writeFileAtomic').mockImplementation(function (
    this: RelayDirectoryHandle,
    name,
    body,
    notify,
  ) {
    if (body.includes('"kind":"cancel"')) {
      seen = other.run({ action: 'result', messageId: id });
      throw new Error('no deposit');
    }
    write.call(this, name, body, notify);
  });
  try {
    await expect(host.run({ action: 'cancel', messageId: id })).rejects.toThrow('no deposit');
    expect((await seen!)?.details).toMatchObject({ retryable: true });
    expect((await other.run({ action: 'result', messageId: id })).details.state).toBe('unanswered');
  } finally {
    fault.mockRestore();
  }
});

it('rolls back an unsent replacement before releasing the ask lock', async () => {
  const root = fixture(),
    host = start(),
    self = deriveAddr('/work', 'self'),
    p = peer();
  writeRecord(root, p);
  const write = RelayDirectoryHandle.prototype.writeFileAtomic;
  const fault = vi.spyOn(RelayDirectoryHandle.prototype, 'writeFileAtomic').mockImplementation(function (
    this: RelayDirectoryHandle,
    name,
    body,
    notify,
  ) {
    if (body.includes('"kind":"ask"')) throw new Error('no deposit');
    write.call(this, name, body, notify);
  });
  try {
    const sent = host.run({ action: 'ask', to: p.addr, message: 'new' });
    const immediate = outgoingAskIds(root, self);
    await expect(sent).rejects.toThrow('no deposit');
    expect(immediate).toEqual([]);
  } finally {
    fault.mockRestore();
  }
});

it('resolves cancellation prefixes among outstanding asks only', async () => {
  const root = fixture(),
    host = start(),
    self = deriveAddr('/work', 'self'),
    p = peer();
  writeRecord(root, p);
  const out = { toAddr: p.addr, body: '?', ts: 1 };
  trackOutgoingAsk(root, self, { ...out, askId: 'prefix-done', result: { state: 'answered', body: 'ok' } });
  trackOutgoingAsk(root, self, { ...out, askId: 'prefix-open' });
  expect((await host.run({ action: 'result', messageId: 'prefix-' })).details.state).toBeUndefined();
  expect((await host.run({ action: 'cancel', messageId: 'prefix-' })).details.askId).toBe('prefix-open');
  expect((await host.run({ action: 'result', messageId: 'prefix-done' })).details.state).toBe('answered');
});

it('does not evict an answer for a failed replacement ask', async () => {
  const root = fixture(),
    host = start(),
    self = deriveAddr('/work', 'self'),
    p = peer();
  writeRecord(root, p);
  for (let i = 0; i < ASK_HISTORY_LIMIT; i++)
    trackOutgoingAsk(root, self, {
      askId: 'prior-' + i,
      toAddr: p.addr,
      body: '?',
      ts: i,
      result: { state: 'answered', body: 'kept' },
    });
  const original = RelayDirectoryHandle.prototype.writeFileAtomic;
  for (const failed of ['record', 'deposit']) {
    const fault = vi.spyOn(RelayDirectoryHandle.prototype, 'writeFileAtomic').mockImplementation(function (
      this: RelayDirectoryHandle,
      file,
      body,
    ) {
      if (failed === 'record' ? file.startsWith('out-') : body.includes('"kind":"ask"')) throw new Error('full');
      original.call(this, file, body);
    });
    try {
      await expect(host.run({ action: 'ask', to: p.addr, message: 'new' })).rejects.toThrow('full');
    } finally {
      fault.mockRestore();
    }
    expect(outgoingAskIds(root, self)).toHaveLength(ASK_HISTORY_LIMIT);
    expect((await host.run({ action: 'result', messageId: 'prior-0' })).details.body).toBe('kept');
  }
});

it.each(['rollback', 'eviction'])('keeps outgoing history consistent on %s unlink EIO', async (phase) => {
  const root = fixture(),
    host = start(),
    self = deriveAddr('/work', 'self'),
    p = peer();
  writeRecord(root, p);
  if (phase === 'eviction')
    for (let i = 0; i < ASK_HISTORY_LIMIT; i++)
      trackOutgoingAsk(root, self, { askId: 'old-' + i, ts: i, toAddr: p.addr, body: '?' });
  const write = RelayDirectoryHandle.prototype.writeFileAtomic;
  const depositFault = vi.spyOn(RelayDirectoryHandle.prototype, 'writeFileAtomic').mockImplementation(function (
    this: RelayDirectoryHandle,
    name,
    body,
    notify,
  ) {
    if (phase === 'rollback' && body.includes('"kind":"ask"')) throw new Error('no deposit');
    write.call(this, name, body, notify);
  });
  const unlink = vi.spyOn(RelayDirectoryHandle.prototype, 'unlinkFile').mockImplementation(() => {
    throw Object.assign(new Error('unlink EIO'), { code: 'EIO' });
  });
  try {
    const sending = host.run({ action: 'ask', to: p.addr, message: 'new' }, AbortSignal.abort());
    if (phase === 'rollback') {
      await expect(sending).rejects.toThrow('unlink EIO');
      expect(outgoingAskIds(root, self)).toEqual([]);
      expect(unreadCount(root, p.addr)).toBe(0);
    } else {
      expect((await sending).details.receipt).toBe('uncertain');
      expect(outgoingAskIds(root, self)).toHaveLength(ASK_HISTORY_LIMIT);
      expect(unreadCount(root, p.addr)).toBe(1);
    }
  } finally {
    unlink.mockRestore();
    depositFault.mockRestore();
  }
});

it('bounds outgoing history independently of incoming asks, including reserved-looking IDs', async () => {
  const root = fixture();
  const host = start();
  const self = deriveAddr('/work', 'self');
  const p = peer();
  writeRecord(root, p);
  for (let i = 0; i < ASK_HISTORY_LIMIT; i++) {
    trackOutgoingAsk(root, self, { askId: `ask-${i}`, ts: i, toAddr: p.addr, body: '?' });
  }
  trackIncomingAsk(root, self, { id: 'out-ask-1', kind: 'ask', from: p, ts: 1, body: '?' });
  await host.run({ action: 'ask', to: p.addr, message: 'new' }, AbortSignal.abort());
  expect(outgoingAskIds(root, self)).toHaveLength(ASK_HISTORY_LIMIT);
  expect((await host.run({ action: 'result', messageId: 'ask-0' })).details.state).toBeUndefined();
  expect((await host.run({ action: 'result', messageId: 'ask-1' })).details.state).toBe('unanswered');
  expect(pendingAsks(root, self)).toHaveLength(1);
});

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

it.each([
  'before',
  'different',
  'queued',
  'claimed',
  'acked',
  'drained',
  'expired',
  'cancel-first',
  'reply-first',
  'evicted',
])('recovers an interrupted new ask before the next send: %s', async (phase) => {
  const root = fixture(),
    host = start(),
    self = deriveAddr('/work', 'self'),
    p = peer();
  writeRecord(root, p);
  const full = phase === 'before' || phase === 'evicted' || phase === 'drained';
  if (full)
    for (let i = 0; i < ASK_HISTORY_LIMIT; i++)
      trackOutgoingAsk(root, self, {
        askId: `kept-${i}`,
        body: '?',
        ts: i,
        toAddr: p.addr,
        result: { state: 'answered', body: 'old' },
      });
  const image = fixture();
  let ask!: Letter;
  const write = RelayDirectoryHandle.prototype.writeFileAtomic;
  const rename = RelayDirectoryHandle.prototype.renameFile;
  const fault = vi.spyOn(RelayDirectoryHandle.prototype, 'writeFileAtomic').mockImplementation(function (
    this: RelayDirectoryHandle,
    file,
    body,
    notify,
  ) {
    if (JSON.parse(body).kind !== 'ask') return write.call(this, file, body, notify);
    ask = JSON.parse(body);
    if (phase === 'before' || phase === 'different') fs.cpSync(root, image, { recursive: true });
    write.call(this, file, body, () => {
      if (!['before', 'different', 'evicted'].includes(phase)) fs.cpSync(root, image, { recursive: true });
      notify?.();
    });
  });
  const finish = vi.spyOn(RelayDirectoryHandle.prototype, 'renameFile').mockImplementation(function (
    this: RelayDirectoryHandle,
    from,
    to,
  ) {
    if (phase === 'evicted' && to === `out-${ask.id}.json`) fs.cpSync(root, image, { recursive: true });
    rename.call(this, from, to);
  });
  const abort = new AbortController();
  try {
    const sending = host.run({ action: 'ask', to: p.addr, message: 'new' }, abort.signal);
    abort.abort();
    await sending;
  } finally {
    fault.mockRestore();
    finish.mockRestore();
  }
  const asks = path.join(image, `${self}.asks`);
  expect(fs.existsSync(path.join(asks, `out-${ask.id}.json`))).toBe(false);
  if (phase === 'different') deposit(image, p.addr, { ...ask, body: 'other' });
  if (phase === 'claimed' || phase === 'acked') {
    const claim = claimInbox(image, p.addr)!;
    if (phase === 'acked') {
      ackClaimedLetter(image, p.addr, claim.claimToken, claim.fileTokens[0]!);
      sweepAcknowledgements(image, p.addr, Date.now() + 31 * 86400000, 30 * 86400000);
    }
  }
  if (phase === 'drained') {
    const core = await import('./core.js');
    expect(core.drain(image, p.addr)).toEqual([ask]);
    expect(await awaitReceipt(image, p.addr, ask, 0)).toBe('uncertain');
  }
  if (phase === 'expired') writeRecord(image, { ...p, lastSeenAt: 1 });
  if (phase === 'reply-first')
    deposit(image, self, { id: 'reply', from: p, replyTo: ask.id, ts: Date.now(), body: 'yes', kind: 'reply' });
  const resumed = start();
  if (phase === 'reply-first') await vi.waitFor(() => expect(resumed.sends).toHaveLength(1), { timeout: 3500 });
  const cancel = () => resumed.run({ action: 'cancel', messageId: ask.id.slice(0, 12) });
  if (phase === 'cancel-first' || phase === 'before')
    expect((await cancel()).details.askId).toBe(phase === 'before' ? undefined : ask.id);
  const result = await resumed.run({ action: 'result', messageId: ask.id });
  const missing = phase === 'before' || phase === 'different';
  expect(result.details.state).toBe(
    missing ? undefined : phase === 'cancel-first' ? 'cancelled' : phase === 'reply-first' ? 'answered' : 'unanswered',
  );
  if (full) {
    expect(outgoingAskIds(image, self)).toHaveLength(ASK_HISTORY_LIMIT);
    expect((await resumed.run({ action: 'result', messageId: 'kept-0' })).details.body).toBe(
      missing ? 'old' : undefined,
    );
  }
  if (missing) {
    expect((await cancel()).details.askId).toBeUndefined();
    expect(fs.existsSync(path.join(asks, `wait-${ask.id}.lock`))).toBe(false);
    expect(unreadCount(image, p.addr)).toBe(phase === 'different' ? 1 : 0);
  }
  sweep(image);
  expect(fs.readdirSync(asks).filter((name) => name === 'out-prepared' || name === 'out-committed')).toEqual([]);
  expect(fs.existsSync(path.join(image, `${p.addr}.acks`))).toBe(false);
});
