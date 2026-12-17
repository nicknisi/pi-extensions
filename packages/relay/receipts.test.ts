import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  ackClaimedLetter,
  awaitReceipt,
  claimInbox,
  clearAsk,
  deposit,
  letterDigest,
  prepareOutgoingAsk,
  prepareResponse,
  requeueClaimedLetter,
  readOutgoingAsk,
  recoverOutgoingAsk,
  sweepAcknowledgements,
  trackOutgoingAsk,
  withAskLock,
  type Letter,
} from './mailbox.js';
import { claimAlias, deriveAddr, readAlias, readRecord, sweep, SWEEP_MAIL_KEEP_MS, writeRecord } from './registry.js';
import { openRelayRoot, RelayDirectoryHandle } from './filesystem.js';
import * as core from './core.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
function fixture(): string {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-receipt-')));
  roots.push(root);
  return root;
}
const addr = deriveAddr('/receiver', 'receiver');
function letter(id = 'proof', ts = Date.now()): Letter {
  return {
    id,
    ts,
    kind: 'message',
    body: 'fixture',
    from: { addr: deriveAddr('/sender', 'sender'), name: 'sender', cwd: '/sender' },
  };
}

it('does not infer delivery from absent roots, removed letters, or legacy roots without ACKs', async () => {
  const root = fixture();
  const l = letter();
  expect(await awaitReceipt(path.join(root, 'absent'), addr, l, 0)).toBe('uncertain');
  deposit(root, addr, l);
  expect(await awaitReceipt(root, addr, l, 0)).toBe('queued');
  fs.unlinkSync(path.join(root, `${addr}.inbox`, `${l.ts}-${l.id}.json`));
  expect(await awaitReceipt(root, addr, l, 0)).toBe('uncertain');
});

it('persists exact proof before deletion and cleans empty claims on Linux and macOS', async () => {
  const root = fixture();
  const l = letter();
  deposit(root, addr, l);
  const claim = claimInbox(root, addr)!;
  expect(await awaitReceipt(root, addr, l, 0)).toBe('queued');
  expect(ackClaimedLetter(root, addr, claim.claimToken, claim.fileTokens[0]!)).toBe(true);
  expect(fs.existsSync(path.join(root, `${addr}.claims`, claim.claimToken))).toBe(false);
  expect(await awaitReceipt(root, addr, l, 0)).toBe('delivered');
  expect(await awaitReceipt(root, addr, { ...l, id: 'different' }, 0)).toBe('uncertain');
  expect(await awaitReceipt(root, addr, { ...l, body: 'changed payload' }, 0)).toBe('uncertain');
  expect(await awaitReceipt(root, addr, { ...l, from: { ...l.from, addr: deriveAddr('/other', 'other') } }, 0)).toBe(
    'uncertain',
  );
  expect(ackClaimedLetter(root, addr, claim.claimToken, claim.fileTokens[0]!)).toBe(false);
});

it('keeps mail claimed if the ACK path is unsafe, without writing through symlinks', async () => {
  const root = fixture();
  const outside = fixture();
  const l = letter();
  deposit(root, addr, l);
  const claim = claimInbox(root, addr)!;
  fs.symlinkSync(outside, path.join(root, `${addr}.acks`));
  expect(() => ackClaimedLetter(root, addr, claim.claimToken, claim.fileTokens[0]!)).toThrow(/symlink/i);
  expect(fs.existsSync(path.join(root, `${addr}.claims`, claim.claimToken, claim.fileTokens[0]!))).toBe(true);
  expect(fs.readdirSync(outside)).toEqual([]);
  await expect(awaitReceipt(root, addr, l, 0)).rejects.toThrow(/symlink/i);
});

it('does not grant delivery proof to corrupt or mismatched payloads', async () => {
  const root = fixture();
  const l = letter();
  deposit(root, addr, l);
  const claim = claimInbox(root, addr)!;
  fs.writeFileSync(path.join(root, `${addr}.claims`, claim.claimToken, claim.fileTokens[0]!), '{bad');
  ackClaimedLetter(root, addr, claim.claimToken, claim.fileTokens[0]!);
  expect(await awaitReceipt(root, addr, l, 0)).toBe('uncertain');
});

it('preserves claimed mail when persisting proof fails and supports a successful retry', async () => {
  const root = fixture();
  const l = letter();
  deposit(root, addr, l);
  const claim = claimInbox(root, addr)!;
  const write = vi.spyOn(RelayDirectoryHandle.prototype, 'writeFileAtomic').mockImplementationOnce(() => {
    throw new Error('fixture proof write failed');
  });
  try {
    expect(() => ackClaimedLetter(root, addr, claim.claimToken, claim.fileTokens[0]!)).toThrow(/proof write failed/);
    expect(fs.existsSync(path.join(root, `${addr}.claims`, claim.claimToken, claim.fileTokens[0]!))).toBe(true);
    expect(await awaitReceipt(root, addr, l, 0)).toBe('queued');
  } finally {
    write.mockRestore();
  }
  expect(ackClaimedLetter(root, addr, claim.claimToken, claim.fileTokens[0]!)).toBe(true);
  expect(await awaitReceipt(root, addr, l, 0)).toBe('delivered');
});

it('rejects symlinked proof files without reading their targets', async () => {
  const root = fixture();
  const outside = fixture();
  const l = letter();
  deposit(root, addr, l);
  const claim = claimInbox(root, addr)!;
  const token = claim.fileTokens[0]!;
  ackClaimedLetter(root, addr, claim.claimToken, token);
  const proofPath = path.join(root, `${addr}.acks`, token);
  const outsideFile = path.join(outside, 'fixture-proof');
  fs.writeFileSync(outsideFile, fs.readFileSync(proofPath));
  fs.unlinkSync(proofPath);
  fs.symlinkSync(outsideFile, proofPath);
  await expect(awaitReceipt(root, addr, l, 0)).rejects.toThrow(/symlink/i);
});

it('expires proof for live sessions, retains malformed markers, and protects recent proof during sweep', () => {
  const root = fixture();
  const now = Date.now();
  const old = letter('old', now - SWEEP_MAIL_KEEP_MS - 1);
  const recent = letter('recent', now);
  for (const l of [old, recent]) deposit(root, addr, l);
  const claim = claimInbox(root, addr)!;
  for (const token of claim.fileTokens) ackClaimedLetter(root, addr, claim.claimToken, token);
  const oldProofPath = path.join(root, `${addr}.acks`, `${old.ts}-${old.id}.json`);
  const recentProofPath = path.join(root, `${addr}.acks`, `${recent.ts}-${recent.id}.json`);
  // Retention starts at acknowledgement, not at the timestamp of long-queued mail.
  const oldProof = JSON.parse(fs.readFileSync(oldProofPath, 'utf8'));
  expect(oldProof.acknowledgedAt).toBeGreaterThanOrEqual(now);
  fs.writeFileSync(oldProofPath, JSON.stringify({ ...oldProof, acknowledgedAt: now - SWEEP_MAIL_KEEP_MS - 1 }));
  const recentProof = JSON.parse(fs.readFileSync(recentProofPath, 'utf8'));
  fs.writeFileSync(recentProofPath, JSON.stringify({ ...recentProof, acknowledgedAt: now }));
  writeRecord(root, {
    addr,
    sessionId: 'receiver',
    name: 'receiver',
    cwd: '/receiver',
    pid: process.pid,
    startedAt: now,
    lastSeenAt: now,
    status: 'idle',
  });
  sweep(root, now);
  expect(fs.readdirSync(path.join(root, `${addr}.acks`))).toEqual([`${recent.ts}-${recent.id}.json`]);
  writeRecord(root, {
    addr,
    sessionId: 'receiver',
    name: 'receiver',
    cwd: '/receiver',
    pid: process.pid,
    startedAt: now,
    lastSeenAt: now - 60_000,
    status: 'idle',
    offline: true,
  });
  sweep(root, now, () => false);
  expect(fs.existsSync(path.join(root, `${addr}.json`))).toBe(true);
  fs.writeFileSync(path.join(root, `${addr}.acks`, 'malformed.json'), 'not proof');
  expect(sweepAcknowledgements(root, addr, now + SWEEP_MAIL_KEEP_MS + 1, SWEEP_MAIL_KEEP_MS)).toBe(1);
});

it('never lets retained proof pin an expired offline record', () => {
  const root = fixture();
  const now = Date.now();
  writeRecord(root, {
    addr,
    sessionId: 'receiver',
    name: 'receiver',
    cwd: '/receiver',
    pid: process.pid,
    startedAt: 0,
    lastSeenAt: now - SWEEP_MAIL_KEEP_MS - 1,
    status: 'idle',
    offline: true,
  });
  fs.mkdirSync(path.join(root, `${addr}.acks`));
  fs.writeFileSync(path.join(root, `${addr}.acks`, 'malformed.json'), 'not proof');
  sweep(root, now, () => true);
  expect(fs.existsSync(path.join(root, `${addr}.json`))).toBe(false);
  expect(fs.existsSync(path.join(root, `${addr}.acks`))).toBe(false);
});

function interrupted(phase: 'queued' | 'claimed' | 'acked' | 'legacy') {
  const root = fixture();
  const cancel = { ...letter('cancel'), kind: 'cancel', replyTo: 'question', askDigest: 'a'.repeat(64) } as const;
  const sender = cancel.from.addr;
  writeRecord(root, {
    addr,
    sessionId: 'receiver',
    name: 'receiver',
    cwd: '/receiver',
    pid: 1,
    startedAt: 0,
    lastSeenAt: 1,
    status: 'idle',
    offline: true,
  });
  claimAlias(root, 'peer', addr, 'receiver');
  trackOutgoingAsk(root, sender, {
    askId: cancel.replyTo,
    askDigest: cancel.askDigest,
    toAddr: addr,
    ts: 0,
    body: '?',
    withdrawing: cancel,
  });
  deposit(root, addr, cancel);
  const token = `${cancel.ts}-${cancel.id}.json`;
  const acks = path.join(root, `${addr}.acks`);
  if (phase !== 'queued') {
    const claim = claimInbox(root, addr)!;
    if (phase !== 'claimed') {
      ackClaimedLetter(root, addr, claim.claimToken, token);
      if (phase === 'legacy') {
        // The previous receiver had neither publication archival nor a sender hint.
        fs.unlinkSync(path.join(acks, `${letterDigest(cancel)}.published`));
        const { askDigest: _binding, ...legacy } = cancel;
        fs.writeFileSync(
          path.join(acks, token),
          JSON.stringify({ fileName: token, digest: letterDigest(legacy), acknowledgedAt: Date.now() }),
        );
      }
    }
  }
  const recover = () => withAskLock(root, sender, () => recoverOutgoingAsk(root, sender, cancel.replyTo));
  return { root, cancel, sender, recover, acks, token };
}

it('recovers publication across a full claim and retry between queue probes without proving delivery', async () => {
  const { root, sender, cancel, recover, token, acks } = interrupted('queued');
  const open = RelayDirectoryHandle.prototype.openDirectory;
  const race = vi.spyOn(RelayDirectoryHandle.prototype, 'openDirectory').mockImplementation(function (
    this: RelayDirectoryHandle,
    name,
    create,
  ) {
    if (name !== `${addr}.inbox`) return open.call(this, name, create);
    race.mockRestore();
    const claim = claimInbox(root, addr)!;
    const empty = open.call(this, name, create);
    expect(empty!.readFile(token)).toBeNull();
    // Replace the probed inbox so its pinned descriptor still observes absence.
    deposit(root, addr, letter('other'));
    claimInbox(root, addr);
    expect(requeueClaimedLetter(root, addr, claim.claimToken, token)).toBe(true);
    return empty;
  });
  try {
    expect(recover()?.result?.state).toBe('cancelled');
  } finally {
    race.mockRestore();
  }
  expect(readOutgoingAsk(root, sender, cancel.replyTo)?.withdrawing).toBeUndefined();
  expect(fs.readdirSync(acks)).toEqual([`${letterDigest(cancel)}.published`]);
  expect(await awaitReceipt(root, addr, cancel, 0)).toBe('queued');
});

it('core rolls back an unpublished withdrawal on read', () => {
  const { root, sender, cancel, token } = interrupted('queued');
  fs.unlinkSync(path.join(root, `${addr}.inbox`, token));
  const out = core.readOutgoingAsk(root, sender, cancel.replyTo);
  expect(out?.askId).toBe(cancel.replyTo);
  expect(out?.withdrawing).toBeUndefined();
  expect(out?.result).toBeUndefined();
});

it.each(['before', 'queued', 'replaced ACK', 'legacy ACK'])(
  'recovers response publication after a crash: %s',
  (phase) => {
    const root = fixture();
    const ask = { ...letter('question'), kind: 'ask' as const };
    const target = ask.from.addr;
    const response: Letter = { ...letter('answer'), kind: 'reply', from: { ...ask.from, addr }, replyTo: ask.id };
    core.trackIncomingAsk(root, addr, ask);
    withAskLock(root, addr, (asks) => {
      prepareResponse(root, addr, asks, ask, response);
    });
    if (phase !== 'before') deposit(root, target, response);
    if (phase === 'replaced ACK') {
      const first = claimInbox(root, target)!;
      deposit(root, target, { ...response, body: 'different' });
      const second = claimInbox(root, target)!;
      for (const claim of [first, second]) ackClaimedLetter(root, target, claim.claimToken, claim.fileTokens[0]!);
    }
    if (phase === 'legacy ACK') {
      const fileName = `${response.ts}-${response.id}.json`;
      const dir = path.join(root, `${target}.acks`);
      fs.mkdirSync(dir);
      const { askDigest: _binding, ...legacy } = response;
      fs.writeFileSync(
        path.join(dir, fileName),
        JSON.stringify({ fileName, digest: letterDigest(legacy), acknowledgedAt: 1 }),
      );
      fs.unlinkSync(path.join(root, `${target}.inbox`, fileName));
    }
    sweep(root);
    expect(core.readIncomingAsk(root, addr, ask.id)).toEqual(phase === 'before' ? ask : null);
    expect(core.pendingAsks(root, addr)).toEqual(phase === 'before' ? [ask] : []);
  },
);

it.each(['queued', 'acked'] as const)('core reconciles %s withdrawal even after ACK token reuse', (phase) => {
  const { root, sender, cancel, token } = interrupted(phase);
  if (phase === 'acked') {
    deposit(root, addr, { ...cancel, body: 'different' });
    const claim = claimInbox(root, addr)!;
    ackClaimedLetter(root, addr, claim.claimToken, token);
  }
  expect(core.readOutgoingAsk(root, sender, cancel.replyTo)?.result?.state).toBe('cancelled');
});

it('rechecks an expired registration after acquiring the retirement lock', () => {
  const { root, cancel } = interrupted('queued');
  const lock = RelayDirectoryHandle.prototype.lockExclusive;
  const race = vi.spyOn(RelayDirectoryHandle.prototype, 'lockExclusive').mockImplementationOnce(function (
    this: RelayDirectoryHandle,
  ) {
    writeRecord(root, { ...readRecord(root, addr)!, offline: false, pid: process.pid, lastSeenAt: Date.now() });
    lock.call(this);
  });
  try {
    sweep(root);
  } finally {
    race.mockRestore();
  }
  expect(readRecord(root, addr)?.offline).toBe(false);
  expect(claimInbox(root, addr)?.fileTokens).toEqual([`${cancel.ts}-${cancel.id}.json`]);
});

it('does not interpret transient history enumeration failure as empty during sweep', () => {
  const root = fixture();
  const record = core.register(root, { cwd: '/receiver', sessionId: 'receiver', name: 'receiver' });
  writeRecord(root, { ...record, offline: true });
  const out = { askId: 'history', body: '?', ts: 1, toAddr: letter().from.addr };
  core.trackOutgoingAsk(root, addr, out);
  const list = RelayDirectoryHandle.prototype.readDirectory;
  const fault = vi.spyOn(RelayDirectoryHandle.prototype, 'readDirectory').mockImplementation(function (
    this: RelayDirectoryHandle,
  ) {
    const entries = list.call(this);
    if (entries.some((e) => e.name === 'out-history.json')) {
      fault.mockRestore();
      throw new Error('transient');
    }
    return entries;
  });
  try {
    sweep(root, Date.now(), () => false);
  } finally {
    fault.mockRestore();
  }
  expect(core.readOutgoingAsk(root, addr, out.askId)).toEqual(out);
});

it.each(['out-prepared', 'out-committed'])('sweep protects first registration in %s', (name) => {
  const root = fixture();
  const record = core.register(root, { cwd: '/receiver', sessionId: 'receiver', name: 'receiver' });
  writeRecord(root, { ...record, offline: true });
  const ask = { ...letter(), kind: 'ask' as const, from: record };
  const target = deriveAddr('/peer', 'peer');
  const dir = path.join(root, `${record.addr}.asks`);
  fs.mkdirSync(dir);
  fs.writeFileSync(
    path.join(dir, name),
    JSON.stringify({ askId: ask.id, toAddr: target, ts: ask.ts, body: ask.body, askDigest: letterDigest(ask) }),
  );
  deposit(root, target, ask);
  sweep(root, Date.now(), () => false);
  expect(core.readOutgoingAsk(root, record.addr, ask.id)?.askId).toBe(ask.id);
});

it('retains only the exact aged legacy ACK for an interrupted prepared ask until restart', () => {
  const root = fixture();
  const ask = { ...letter('question', 42), kind: 'ask' as const };
  const sender = ask.from.addr;
  const out = { askId: ask.id, ts: ask.ts, body: ask.body, toAddr: addr, askDigest: letterDigest(ask) };
  withAskLock(root, sender, (asks) => {
    prepareOutgoingAsk(root, sender, asks, out, new Map());
    deposit(root, addr, ask);
  });
  const token = `${ask.ts}-${ask.id}.json`;
  fs.unlinkSync(path.join(root, `${addr}.inbox`, token));
  const acks = path.join(root, `${addr}.acks`);
  fs.mkdirSync(acks);
  for (const fileName of [token, '43-question.json']) {
    fs.writeFileSync(path.join(acks, fileName), JSON.stringify({ fileName, digest: out.askDigest, acknowledgedAt: 1 }));
  }
  sweep(root);
  expect(fs.readdirSync(acks)).toEqual([token]);
  expect(core.readOutgoingAsk(root, sender, ask.id)).toEqual(out);
  sweep(root);
  expect(fs.existsSync(acks)).toBe(false);
});

it('accepts the old cancellation digest only for a matching legacy receipt', async () => {
  const { root, cancel, recover } = interrupted('legacy');
  expect(await awaitReceipt(root, addr, cancel, 0)).toBe('delivered');
  expect(await awaitReceipt(root, addr, { ...cancel, replyTo: 'Question' }, 0)).toBe('uncertain');
  expect(await awaitReceipt(root, addr, { ...cancel, body: 'different' }, 0)).toBe('uncertain');
  expect(recover()?.result?.state).toBe('cancelled');
  const modern = interrupted('acked');
  expect(await awaitReceipt(modern.root, addr, { ...modern.cancel, askDigest: 'b'.repeat(64) }, 0)).toBe('uncertain');
});

it.each(['queued', 'claimed', 'acked', 'legacy'] as const)(
  'preserves only interrupted %s publication across peer expiry',
  async (phase) => {
    const { root, sender, cancel, recover, acks } = interrupted(phase);
    deposit(root, addr, letter('unrelated'));
    withAskLock(root, sender, () => sweep(root));
    expect(readRecord(root, addr)).toBeNull();
    expect(readAlias(root, 'peer')).toBeNull();
    expect(readOutgoingAsk(root, sender, cancel.replyTo)?.withdrawing).toEqual(cancel);
    expect(fs.existsSync(path.join(root, `${addr}.inbox`))).toBe(false);
    expect(fs.existsSync(path.join(root, `${addr}.claims`))).toBe(false);
    sweep(root, Date.now() + SWEEP_MAIL_KEEP_MS + 1);
    expect(await awaitReceipt(root, addr, cancel, 0)).toBe(
      phase === 'acked' || phase === 'legacy' ? 'delivered' : 'uncertain',
    );
    expect(recover()?.result?.state).toBe('cancelled');
    sweep(root, Date.now() + SWEEP_MAIL_KEEP_MS + 1);
    expect(fs.existsSync(acks)).toBe(false);
  },
);

it('reclaims orphan proof after eviction without recovering the sender', () => {
  const { root, sender, cancel, acks } = interrupted('acked');
  sweep(root);
  clearAsk(root, sender, cancel.replyTo, 'out');
  sweep(root, Date.now() + SWEEP_MAIL_KEEP_MS + 1);
  expect(fs.existsSync(acks)).toBe(false);
});

it('never falls back to the old digest for a different queued withdrawal', () => {
  const { root, cancel, recover, acks } = interrupted('queued');
  deposit(root, addr, { ...cancel, askDigest: 'b'.repeat(64) });
  sweep(root);
  expect(recover()?.result).toBeUndefined();
  expect(fs.existsSync(acks)).toBe(false);
});

it('keeps independent withdrawals with the same token in the inbox and a claim', () => {
  const { root, sender, cancel, recover, acks } = interrupted('claimed');
  const second = { ...cancel, replyTo: 'another', askDigest: 'b'.repeat(64) };
  trackOutgoingAsk(root, sender, {
    askId: second.replyTo,
    askDigest: second.askDigest,
    toAddr: addr,
    ts: 1,
    body: '?',
    withdrawing: second,
  });
  deposit(root, addr, second);
  sweep(root);
  expect(recover()?.result?.state).toBe('cancelled');
  sweep(root);
  expect(fs.readdirSync(acks)).toHaveLength(1);
  expect(withAskLock(root, sender, () => recoverOutgoingAsk(root, sender, second.replyTo))?.result?.state).toBe(
    'cancelled',
  );
  sweep(root);
  expect(fs.existsSync(acks)).toBe(false);
});

it('leaves the claim recoverable when proof archival fails', async () => {
  const { root, cancel, recover } = interrupted('claimed');
  const move = vi.spyOn(RelayDirectoryHandle.prototype, 'moveFileTo').mockImplementationOnce(() => {
    throw new Error('archive failed');
  });
  try {
    expect(() => sweep(root)).toThrow('archive failed');
  } finally {
    move.mockRestore();
  }
  expect(await awaitReceipt(root, addr, cancel, 0)).toBe('queued');
  expect(recover()?.result?.state).toBe('cancelled');
});

it('finds publication if expiry races recovery between queue and proof reads', () => {
  const { root, token, recover } = interrupted('queued');
  const read = RelayDirectoryHandle.prototype.readFile;
  const race = vi.spyOn(RelayDirectoryHandle.prototype, 'readFile').mockImplementation(function (
    this: RelayDirectoryHandle,
    name,
  ) {
    if (name === token) {
      race.mockRestore();
      sweep(root);
    }
    return read.call(this, name);
  });
  try {
    expect(recover()?.result?.state).toBe('cancelled');
    expect(readRecord(root, addr)).toBeNull();
  } finally {
    race.mockRestore();
  }
});

it.each(['unregistered', 'removed', 'expired', 'bad JSON', 'missing pid'])(
  'ages orphan receipts normally: %s',
  async (phase) => {
    const root = fixture();
    const l = letter();
    const file = path.join(root, `${addr}.json`);
    if (phase === 'removed' || phase === 'expired') {
      const record = core.register(root, { cwd: '/receiver', sessionId: 'receiver', name: 'receiver' });
      if (phase === 'expired') writeRecord(root, { ...record, lastSeenAt: 1, offline: true });
    }
    core.deposit(root, addr, l);
    const claim = core.claimInbox(root, addr)!;
    core.ackClaimedLetter(root, addr, claim.claimToken, claim.fileTokens[0]!);
    if (phase === 'removed') core.unregister(root, addr);
    if (phase === 'bad JSON') fs.writeFileSync(file, '{');
    if (phase === 'missing pid') fs.writeFileSync(file, JSON.stringify({ addr }));
    core.sweep(root);
    expect(await core.awaitReceipt(root, addr, l, 0)).toBe('delivered');
    core.sweep(root, Date.now() + SWEEP_MAIL_KEEP_MS + 1);
    expect(await core.awaitReceipt(root, addr, l, 0)).toBe('uncertain');
    expect(fs.existsSync(path.join(root, `${addr}.acks`))).toBe(false);
  },
);

it('refuses symlinks in orphan proof or registration paths', () => {
  const root = fixture(),
    outside = fixture();
  const acks = path.join(root, `${addr}.acks`);
  fs.symlinkSync(outside, acks);
  expect(() => core.sweep(root)).toThrow(/symlink/i);
  fs.unlinkSync(acks);
  fs.mkdirSync(acks);
  fs.symlinkSync(outside, path.join(root, `${addr}.json`));
  expect(() => core.sweep(root)).toThrow(/symlink/i);
  expect(fs.readdirSync(outside)).toEqual([]);
});

it('preserves a drained withdrawal through expiry without manufacturing an ACK', async () => {
  const { root, cancel, recover, acks } = interrupted('queued');
  expect(core.drain(root, addr)).toEqual([cancel]);
  expect(core.drain(root, addr)).toEqual([]);
  sweep(root);
  expect(await core.awaitReceipt(root, addr, cancel, 0)).toBe('uncertain');
  expect(recover()?.result?.state).toBe('cancelled');
  sweep(root);
  expect(fs.existsSync(acks)).toBe(false);
});

it('does not drain when publication archival fails, or archive an unrelated same-token letter', () => {
  const { root, cancel, recover, acks } = interrupted('queued');
  const fault = vi.spyOn(RelayDirectoryHandle.prototype, 'writeFileAtomic').mockImplementationOnce(() => {
    throw new Error('archive EIO');
  });
  try {
    expect(core.drain(root, addr)).toEqual([]);
    expect(core.unreadCount(root, addr)).toBe(1);
  } finally {
    fault.mockRestore();
  }
  const other = { ...cancel, body: 'different' };
  deposit(root, addr, other);
  expect(core.drain(root, addr)).toEqual([other]);
  expect(fs.readdirSync(acks)).toEqual([]);
  expect(recover()?.result).toBeUndefined();
});

it('uses the platform directory-removal flag for descriptor-relative cleanup', () => {
  const root = fixture();
  const handle = openRelayRoot(root)!;
  try {
    handle.openDirectory('empty', true)!.close();
    expect(handle.removeEmptyDirectory('empty')).toBe(true);
    expect(fs.existsSync(path.join(root, 'empty'))).toBe(false);
  } finally {
    handle.close();
  }
});
