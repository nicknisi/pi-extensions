/**
 * Letter transport for the relay mailbox. Pi-free.
 *
 * Guarantees (each pinned by a test):
 * - A reader never sees half a letter: writers rename into place; readers
 *   only look at `*.json`.
 * - A letter is deleted only once consumed: drain unlinks as it reads, and
 *   the durable claim flow deletes only on explicit ack — a crashed or
 *   failed delivery leaves the letter recoverable (recoverInboxClaims) or
 *   requeueable.
 * - A corrupt letter is discarded on read, so it cannot poison every drain.
 * - Durable acknowledgement is the receipt: disappearance without exact
 *   proof is uncertain, never evidence of delivery.
 * - Every deposit and every delivery appends one append-only audit line —
 *   drain-as-receipt must not destroy evidence. The log never holds a full
 *   body, only a short preview.
 */

import { createHash, randomBytes } from 'node:crypto';
import * as path from 'node:path';
import {
  assertPathSegment,
  openRelayRoot,
  rethrowFilesystemError,
  RelayDirectoryHandle,
  RelayFilesystemError,
  type RelayWatcher,
} from './filesystem.js';

export type LetterKind = 'message' | 'ask' | 'reply' | 'decline' | 'cancel';

export interface Letter {
  id: string;
  from: { addr: string; name: string; cwd: string };
  kind: LetterKind;
  body: string;
  replyTo?: string;
  /** Bind a reply, decline or withdrawal to the exact original question. */
  askDigest?: string;
  ordinaryReply?: true;
  /**
   * `false` delivers quietly: the letter still lands in the receiving
   * session's context, but does not trigger a model turn. Absent or `true`
   * wakes the session as before. An ask is never quiet: core `deposit`
   * refuses `wake: false` on kind `ask`, and delivery wakes an ask
   * regardless, because without a turn the receiver could never answer.
   * Backward compatible: letters are stored as whole-JSON files and readers
   * only require `id`/`body`, so old readers ignore the field and old
   * writers never set it.
   */
  wake?: boolean;
  ts: number;
}

export const MAX_BODY_CHARS = 32 * 1024;

const MESSAGE_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const INBOX_FILE_TOKEN_PATTERN = /^(0|[1-9][0-9]*)-([a-zA-Z0-9][a-zA-Z0-9_-]{0,127})\.json$/;
const INBOX_CLAIM_TOKEN_PATTERN = /^[a-f0-9]{32}$/;

function letterFileName(letter: Pick<Letter, 'id' | 'ts'>): string {
  if (!MESSAGE_ID_PATTERN.test(letter.id)) throw new TypeError(`Invalid relay message id: ${letter.id}`);
  if (!Number.isSafeInteger(letter.ts) || letter.ts < 0) {
    throw new TypeError(`Invalid relay letter timestamp: ${letter.ts}`);
  }
  const name = `${letter.ts}-${letter.id}.json`;
  assertPathSegment(name, 'relay letter file name');
  return name;
}

function inboxFileTokenParts(fileToken: string): { ts: number; id: string } | null {
  const match = INBOX_FILE_TOKEN_PATTERN.exec(fileToken);
  if (match === null) return null;
  const ts = Number(match[1]);
  return Number.isSafeInteger(ts) ? { ts, id: match[2]! } : null;
}

function assertInboxClaimToken(claimToken: string): void {
  if (!INBOX_CLAIM_TOKEN_PATTERN.test(claimToken)) {
    throw new TypeError(`Invalid relay inbox claim token: ${claimToken}`);
  }
}

function assertInboxFileToken(fileToken: string): void {
  if (inboxFileTokenParts(fileToken) === null) {
    throw new TypeError(`Invalid relay inbox file token: ${fileToken}`);
  }
}

/** Atomic deposit: write to a random exclusive tmp sibling, then rename into place. */
export function deposit(root: string, toAddr: string, letter: Letter, onPublished?: () => void): void {
  assertPathSegment(toAddr, 'relay address');
  const relay = openRelayRoot(root, true)!;
  try {
    // Refuse an unsafe audit target before committing the atomic letter; this
    // avoids reporting failure after a delivery has already landed.
    relay.verifyFile('audit.log');
    const inbox = relay.openDirectory(`${toAddr}.inbox`, true)!;
    try {
      inbox.writeFileAtomic(letterFileName(letter), JSON.stringify(letter), onPublished);
    } finally {
      inbox.close();
    }
    // Send-side choke point: every send/ask/reply/cancel goes through here.
    appendAuditToDirectory(relay, {
      ts: Date.now(),
      event: 'deposit',
      kind: letter.kind,
      from: letter.from.addr,
      to: toAddr,
      messageId: letter.id,
      preview: previewBody(letter.body),
    });
  } finally {
    relay.close();
  }
}

/**
 * Take every letter in the inbox, oldest first. Each letter is unlinked as
 * it is read — before returning — so it can never be delivered twice. The
 * tradeoff: a drained letter that is never delivered is lost, so callers
 * that can fail delivery should prefer the durable claim flow (claimInbox →
 * readClaimedLetter → ackClaimedLetter/requeueClaimedLetter), which only
 * deletes a letter once it has actually been handed off. The pi entry point
 * (index.ts checkInbox) uses claims; drain remains for core consumers that
 * handle drained letters synchronously.
 */
export function drain(root: string, addr: string): Letter[] {
  assertPathSegment(addr, 'relay address');
  const relay = openRelayRoot(root);
  if (relay === null) return [];
  try {
    const inbox = relay.openDirectory(`${addr}.inbox`);
    if (inbox === null) return [];
    try {
      const names = inbox
        .readDirectory()
        .filter((entry) => {
          if (!entry.name.endsWith('.json')) return false;
          if (entry.isSymbolicLink()) throw new RelayFilesystemError(`Refusing symlinked relay letter: ${entry.name}`);
          return entry.isFile();
        })
        .map((entry) => entry.name)
        .sort();
      const out: Letter[] = [];
      for (const name of names) {
        let raw: string | null;
        try {
          raw = inbox.readFile(name);
        } catch (error) {
          rethrowFilesystemError(error);
          continue;
        }
        if (raw === null) continue;
        const parsed = parseStored(raw);
        try {
          preservePublication(root, relay, addr, name, parsed);
          if (!inbox.unlinkFile(name)) continue; // another drainer took it
        } catch (error) {
          rethrowFilesystemError(error);
          continue;
        }
        if (parsed && typeof parsed.id === 'string' && typeof parsed.body === 'string') out.push(parsed as Letter);
      }
      return out;
    } finally {
      inbox.close();
    }
  } catch (error) {
    rethrowFilesystemError(error);
    return [];
  } finally {
    relay.close();
  }
}

export function unreadCount(root: string, addr: string): number {
  assertPathSegment(addr, 'relay address');
  const relay = openRelayRoot(root);
  if (relay === null) return 0;
  try {
    const inbox = relay.openDirectory(`${addr}.inbox`);
    if (inbox === null) return 0;
    try {
      return inbox.readDirectory().filter((entry) => {
        if (!entry.name.endsWith('.json')) return false;
        if (entry.isSymbolicLink()) throw new RelayFilesystemError(`Refusing symlinked relay letter: ${entry.name}`);
        return entry.isFile();
      }).length;
    } finally {
      inbox.close();
    }
  } catch (error) {
    rethrowFilesystemError(error);
    return 0;
  } finally {
    relay.close();
  }
}

/**
 * Watch an inbox for new mail. fs.watch with a 3s poll fallback (watch can
 * miss events). The callback is expected to drain; it must tolerate empty.
 * Returns an unwatch function. Timer/watcher are unref'd so they never keep
 * a process alive.
 */
export function watchInbox(root: string, addr: string, onMail: () => void): () => void {
  assertPathSegment(addr, 'relay address');
  let relay: RelayDirectoryHandle | null = null;
  let inbox: RelayDirectoryHandle | null = null;
  let watcher: RelayWatcher | undefined;
  try {
    relay = openRelayRoot(root, true)!;
    inbox = relay.openDirectory(`${addr}.inbox`, true)!;
    watcher = inbox.watch(onMail);
    watcher.unref();
  } catch (error) {
    inbox?.close();
    relay?.close();
    inbox = null;
    relay = null;
    rethrowFilesystemError(error);
    // poll-only fallback for ordinary watch failures
  }
  const poll = setInterval(onMail, 3000);
  poll.unref();
  return () => {
    watcher?.close();
    clearInterval(poll);
    inbox?.close();
    relay?.close();
  };
}

// ── Durable inbox claims ────────────────────────────────────────────────
// A claim atomically renames the current inbox beneath <addr>.claims and
// immediately creates a fresh inbox for new deposits. Tokens, never paths,
// are the public persistence boundary for crash recovery.

export interface InboxClaim {
  claimToken: string;
  fileTokens: string[];
}

function claimsDirectoryName(addr: string): string {
  return `${addr}.claims`;
}

function inboxFileTokens(directory: RelayDirectoryHandle): string[] {
  return directory
    .readDirectory()
    .filter((entry) => {
      if (inboxFileTokenParts(entry.name) === null) return false;
      if (entry.isSymbolicLink()) throw new RelayFilesystemError(`Refusing symlinked claimed letter: ${entry.name}`);
      return entry.isFile();
    })
    .map((entry) => entry.name)
    .sort();
}

/** Atomically detach the current non-empty inbox and return its durable tokens. */
export function claimInbox(root: string, addr: string): InboxClaim | null {
  assertPathSegment(addr, 'relay address');
  const relay = openRelayRoot(root, true)!;
  try {
    const inboxName = `${addr}.inbox`;
    const inbox = relay.openDirectory(inboxName);
    if (inbox === null) return null;
    try {
      if (inboxFileTokens(inbox).length === 0) return null;
    } finally {
      inbox.close();
    }

    const claims = relay.openDirectory(claimsDirectoryName(addr), true)!;
    try {
      let claimToken = '';
      for (let attempt = 0; attempt < 10; attempt++) {
        const candidate = randomBytes(16).toString('hex');
        const existing = claims.openDirectory(candidate);
        if (existing === null) {
          claimToken = candidate;
          break;
        }
        existing.close();
      }
      if (claimToken === '') throw new Error('Could not allocate an exclusive relay inbox claim token');

      const claimed = relay.moveDirectoryTo(inboxName, claims, claimToken);
      if (claimed === null) return null;
      try {
        claimed.sync();
        claims.sync();
        const replacement = relay.openDirectory(inboxName, true)!;
        replacement.close();
        relay.sync();
        return { claimToken, fileTokens: inboxFileTokens(claimed) };
      } finally {
        claimed.close();
      }
    } finally {
      claims.close();
    }
  } finally {
    relay.close();
  }
}

/** Enumerate durable claims left by this or a crashed consumer. */
export function recoverInboxClaims(root: string, addr: string): InboxClaim[] {
  assertPathSegment(addr, 'relay address');
  const relay = openRelayRoot(root);
  if (relay === null) return [];
  try {
    const claims = relay.openDirectory(claimsDirectoryName(addr));
    if (claims === null) return [];
    try {
      const out: InboxClaim[] = [];
      for (const entry of claims.readDirectory()) {
        if (!INBOX_CLAIM_TOKEN_PATTERN.test(entry.name)) continue;
        if (entry.isSymbolicLink()) throw new RelayFilesystemError(`Refusing symlinked inbox claim: ${entry.name}`);
        if (!entry.isDirectory()) continue;
        const claim = claims.openDirectory(entry.name);
        if (claim === null) continue;
        try {
          out.push({ claimToken: entry.name, fileTokens: inboxFileTokens(claim) });
        } finally {
          claim.close();
        }
      }
      return out.sort((left, right) => left.claimToken.localeCompare(right.claimToken));
    } finally {
      claims.close();
    }
  } finally {
    relay.close();
  }
}

/** Read and validate one claimed letter without exposing or following a path. */
export function readClaimedLetter(root: string, addr: string, claimToken: string, fileToken: string): Letter | null {
  assertPathSegment(addr, 'relay address');
  assertInboxClaimToken(claimToken);
  assertInboxFileToken(fileToken);
  const expected = inboxFileTokenParts(fileToken)!;
  const relay = openRelayRoot(root);
  if (relay === null) return null;
  try {
    const claims = relay.openDirectory(claimsDirectoryName(addr));
    if (claims === null) return null;
    try {
      const claim = claims.openDirectory(claimToken);
      if (claim === null) return null;
      try {
        const raw = claim.readFile(fileToken);
        if (raw === null) return null;
        const parsed = JSON.parse(raw) as Letter;
        if (
          parsed === null ||
          typeof parsed !== 'object' ||
          parsed.id !== expected.id ||
          parsed.ts !== expected.ts ||
          typeof parsed.body !== 'string'
        ) {
          return null;
        }
        return parsed;
      } catch (error) {
        // Invalid JSON is discardable. An unreadable claim is still undelivered.
        if (error instanceof SyntaxError) return null;
        throw error;
      } finally {
        claim.close();
      }
    } finally {
      claims.close();
    }
  } finally {
    relay.close();
  }
}

interface DeliveryAcknowledgement {
  fileName: string;
  digest: string;
  acknowledgedAt: number;
  // Absent on older receivers, null for known non-withdrawals.
  withdrawal?: { sender: string; askId: string } | null;
}

/** Content digest for delivery proof. `wake` is delivery mode, not content,
 * and is excluded so old and new receivers compute matching digests. */
export function letterDigest(letter: Letter): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        letter.id,
        letter.ts,
        letter.kind,
        letter.body,
        letter.replyTo ?? null,
        letter.from.addr,
        letter.from.name,
        letter.from.cwd,
        ...(letter.askDigest ? [letter.askDigest] : []),
        ...(letter.ordinaryReply ? [true] : []),
      ]),
    )
    .digest('hex');
}

function confirms(proof: DeliveryAcknowledgement | null, letter: Letter): boolean {
  if (!proof || proof.fileName !== letterFileName(letter)) return false;
  if (proof.digest === letterDigest(letter)) return true;
  // Older receivers acknowledged the original fields, not the ask binding.
  // Never downgrade a modern proof or the queued-letter comparison.
  if (
    proof.withdrawal !== undefined ||
    !['cancel', 'reply', 'decline'].includes(letter.kind) ||
    (!letter.askDigest && !letter.ordinaryReply)
  )
    return false;
  const { askDigest: _binding, ordinaryReply: _ordinary, ...legacy } = letter;
  return proof.digest === letterDigest(legacy);
}

function readAcknowledgement(raw: string | null, fileName: string): DeliveryAcknowledgement | null {
  try {
    const proof = raw === null ? null : (JSON.parse(raw) as DeliveryAcknowledgement);
    return proof &&
      proof.fileName === fileName &&
      typeof proof.digest === 'string' &&
      /^[a-f0-9]{64}$/.test(proof.digest) &&
      Number.isSafeInteger(proof.acknowledgedAt) &&
      proof.acknowledgedAt >= 0
      ? proof
      : null;
  } catch {
    return null;
  }
}

function finishClaimedLetter(
  root: string,
  addr: string,
  claimToken: string,
  fileToken: string,
  mode: 'ack' | 'requeue' | 'discard',
): boolean {
  const requeue = mode === 'requeue';
  assertPathSegment(addr, 'relay address');
  assertInboxClaimToken(claimToken);
  assertInboxFileToken(fileToken);
  const relay = openRelayRoot(root, requeue);
  if (relay === null) return false;
  try {
    const claims = relay.openDirectory(claimsDirectoryName(addr));
    if (claims === null) return false;
    try {
      const claim = claims.openDirectory(claimToken);
      if (claim === null) return false;
      let finished: boolean;
      try {
        // A retry can cross both claims scans while the inbox is being checked.
        // Preserve exact publication evidence before *any* move or removal.
        const parsed = storedAsk(claim, fileToken);
        preservePublication(root, relay, addr, fileToken, parsed);
        if (requeue) {
          const inbox = relay.openDirectory(`${addr}.inbox`, true)!;
          try {
            finished = claim.moveFileTo(fileToken, inbox);
            relay.sync();
          } finally {
            inbox.close();
          }
        } else {
          if (mode === 'ack') {
            if (
              parsed &&
              typeof parsed.id === 'string' &&
              MESSAGE_ID_PATTERN.test(parsed.id) &&
              typeof parsed.body === 'string' &&
              (parsed.ordinaryReply === undefined ||
                (parsed.ordinaryReply === true &&
                  parsed.kind === 'reply' &&
                  parsed.replyTo &&
                  parsed.askDigest === undefined)) &&
              ['message', 'ask', 'reply', 'decline', 'cancel'].includes(parsed.kind) &&
              ((parsed.replyTo === undefined && parsed.kind !== 'decline') ||
                (typeof parsed.replyTo === 'string' && MESSAGE_ID_PATTERN.test(parsed.replyTo))) &&
              (parsed.askDigest === undefined ||
                (typeof parsed.askDigest === 'string' && /^[a-f0-9]{64}$/.test(parsed.askDigest))) &&
              parsed.from &&
              typeof parsed.from.addr === 'string' &&
              /^[a-f0-9]{12}$/.test(parsed.from.addr) &&
              typeof parsed.from.name === 'string' &&
              typeof parsed.from.cwd === 'string' &&
              Number.isSafeInteger(parsed.ts) &&
              parsed.ts >= 0 &&
              letterFileName(parsed) === fileToken
            ) {
              const acks = relay.openDirectory(`${addr}.acks`, true)!;
              try {
                const proof: DeliveryAcknowledgement = {
                  fileName: fileToken,
                  digest: letterDigest(parsed),
                  acknowledgedAt: Date.now(),
                  withdrawal:
                    parsed.kind === 'cancel' && parsed.replyTo
                      ? { sender: parsed.from.addr, askId: parsed.replyTo }
                      : null,
                };
                acks.writeFileAtomic(fileToken, JSON.stringify(proof));
              } finally {
                acks.close();
              }
            }
          }
          finished = claim.unlinkFile(fileToken);
          if (finished) claim.sync();
        }
      } finally {
        claim.close();
      }
      if (finished) claims.removeEmptyDirectory(claimToken);
      return finished;
    } finally {
      claims.close();
    }
  } finally {
    relay.close();
  }
}

/** Permanently acknowledge/delete one claimed letter. Idempotent. */
export function ackClaimedLetter(root: string, addr: string, claimToken: string, fileToken: string): boolean {
  return finishClaimedLetter(root, addr, claimToken, fileToken, 'ack');
}

/** Delete one rejected claimed letter WITHOUT writing delivery proof. Idempotent. */
export function discardClaimedLetter(root: string, addr: string, claimToken: string, fileToken: string): boolean {
  return finishClaimedLetter(root, addr, claimToken, fileToken, 'discard');
}

/** Atomically return one claimed letter to the current inbox. */
export function requeueClaimedLetter(root: string, addr: string, claimToken: string, fileToken: string): boolean {
  return finishClaimedLetter(root, addr, claimToken, fileToken, 'requeue');
}

function pendingWithdrawal(root: string, addr: string, sender: string, id: string): Letter | undefined {
  if (
    typeof sender !== 'string' ||
    !/^[a-f0-9]{12}$/.test(sender) ||
    typeof id !== 'string' ||
    !MESSAGE_ID_PATTERN.test(id)
  )
    return;
  const out = readOutgoingAsk(root, sender, id);
  const letter = out?.withdrawing;
  if (
    out?.toAddr === addr &&
    !out.result &&
    letter?.kind === 'cancel' &&
    letter.from?.addr === sender &&
    letter.replyTo === id
  )
    return letter;
}

function pendingResponse(root: string, addr: string, sender: string): Letter | undefined {
  const intent = readAskFile(root, sender, RESPONDING) as ResponseIntent | null;
  if (intent?.toAddr === addr && intent.letter?.from?.addr === sender) return intent.letter;
}

function publicationFile(root: string, addr: string, letter: Letter | null): string | undefined {
  if (!letter?.from || typeof letter.from.addr !== 'string' || !/^[a-f0-9]{12}$/.test(letter.from.addr)) return;
  if (letter.kind === 'ask') {
    const prepared = readAskFile(root, letter.from.addr, PREPARED) as OutAsk | null;
    if (prepared?.toAddr === addr && prepared.askId === letter.id && prepared.askDigest === letterDigest(letter))
      return `${prepared.askDigest}.published`;
    return;
  }
  if (!letter.replyTo) return;
  let intent: Letter | undefined;
  if (letter.kind === 'cancel') intent = pendingWithdrawal(root, addr, letter.from.addr, letter.replyTo);
  else if ((letter.kind === 'reply' || letter.kind === 'decline') && letter.askDigest)
    intent = pendingResponse(root, addr, letter.from.addr);
  if (!intent) return;
  const digest = letterDigest(intent);
  // Different claims can reuse a file token. Keep their exact evidence distinct.
  if (digest === letterDigest(letter)) return `${digest}.published`;
}

/** A destructive reader must leave evidence before removing the sender's
 * only copy. This is not an ACK; awaitReceipt never consults these files. */
function preservePublication(
  root: string,
  relay: RelayDirectoryHandle,
  addr: string,
  token: string,
  letter: Letter | null,
) {
  const parts = inboxFileTokenParts(token);
  if (!parts || letter?.id !== parts.id || letter.ts !== parts.ts) return;
  const dest = publicationFile(root, addr, letter);
  if (!dest) return;
  const acks = relay.openDirectory(`${addr}.acks`, true)!;
  try {
    acks.writeFileAtomic(dest, JSON.stringify(letter));
  } finally {
    acks.close();
  }
}

/** Retire one expired queue. A moved letter proves publication, never delivery. */
export function expireQueue(
  root: string,
  addr: string,
  relay: RelayDirectoryHandle,
  parent: RelayDirectoryHandle,
  name: string,
): void {
  const queue = parent.openDirectory(name);
  if (!queue) return;
  try {
    for (const entry of queue.readDirectory()) {
      if (!entry.isFile()) throw new RelayFilesystemError(`Refusing symlink or non-file in relay queue: ${entry.name}`);
      const token = entry.name;
      const parts = inboxFileTokenParts(token);
      const letter = parts && storedAsk(queue, token);
      const dest = parts && letter?.id === parts.id && letter.ts === parts.ts && publicationFile(root, addr, letter);
      if (dest) {
        const acks = relay.openDirectory(`${addr}.acks`, true)!;
        try {
          if (queue.moveFileTo(token, acks, dest)) continue;
          // A concurrent sweep may already have moved it, or a duplicate may remain.
          if (publicationFile(root, addr, storedAsk(acks, dest)) !== dest) continue;
        } finally {
          acks.close();
        }
      }
      queue.unlinkFile(token);
    }
  } finally {
    queue.close();
  }
  // Never recursively delete mail that arrived after the directory snapshot.
  parent.removeEmptyDirectory(name);
}

// Only old proofs lack a sender hint. Look up outstanding intents lazily,
// once per pruning pass, including senders currently without a registration.
function legacyCandidates(root: string, relay: RelayDirectoryHandle, addr: string) {
  const candidates: ((proof: DeliveryAcknowledgement) => boolean)[] = [];
  for (const entry of relay.readDirectory()) {
    const sender = /^([a-f0-9]{12})\.asks$/.exec(entry.name)?.[1];
    if (!sender) continue;
    const prepared = readAskFile(root, sender, PREPARED) as OutAsk | null;
    if (prepared?.toAddr === addr && prepared.askDigest) {
      const token = letterFileName({ id: prepared.askId, ts: prepared.ts });
      candidates.push((proof) => proof.fileName === token && proof.digest === prepared.askDigest);
    }
    const response = pendingResponse(root, addr, sender);
    if (response) candidates.push((proof) => confirms(proof, response));
    for (const { id } of retainedAsks(root, sender)) {
      const letter = pendingWithdrawal(root, addr, sender, id);
      if (letter) candidates.push((proof) => confirms(proof, letter));
    }
  }
  return candidates;
}

/** Retain exact acknowledgement proof for the mail retention window, including live sessions. */
export function sweepAcknowledgements(
  root: string,
  addr: string,
  now: number,
  retentionMs: number,
  expiring = false,
): number {
  assertPathSegment(addr, 'relay address');
  const relay = openRelayRoot(root);
  if (relay === null) return 0;
  try {
    const acks = relay.openDirectory(`${addr}.acks`);
    if (acks === null) return 0;
    let retained = 0;
    let legacy: ReturnType<typeof legacyCandidates> | undefined;
    try {
      for (const entry of acks.readDirectory()) {
        if (entry.isSymbolicLink())
          throw new RelayFilesystemError(`Refusing symlinked relay acknowledgement: ${entry.name}`);
        if (!entry.isFile()) {
          retained++;
          continue;
        }
        if (entry.name.endsWith('.published')) {
          if (publicationFile(root, addr, storedAsk(acks, entry.name)) === entry.name) retained++;
          else acks.unlinkFile(entry.name);
          continue;
        }
        const parts = inboxFileTokenParts(entry.name);
        const proof = readAcknowledgement(acks.readFile(entry.name), entry.name);
        // A dead or malformed registration cannot age a valid receipt early.
        if (parts && proof ? now - proof.acknowledgedAt < retentionMs : !expiring) {
          retained++;
          continue;
        }
        // The sender may have crashed immediately after publishing. Do not
        // expire its only proof before that outstanding intent is settled.
        const w = proof?.withdrawal;
        const intent = w && pendingWithdrawal(root, addr, w.sender, w.askId);
        if (
          (intent && confirms(proof, intent)) ||
          (proof &&
            parts &&
            w === undefined &&
            (legacy ??= legacyCandidates(root, relay, addr)).some((matches) => matches(proof)))
        ) {
          retained++;
          continue;
        }
        acks.unlinkFile(entry.name);
      }
      acks.sync();
    } finally {
      acks.close();
    }
    relay.removeEmptyDirectory(`${addr}.acks`);
    return retained;
  } finally {
    relay.close();
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type QueueCheck = (dir: RelayDirectoryHandle) => boolean;

function matchesClaim(relay: RelayDirectoryHandle, addr: string, check: QueueCheck): boolean {
  const claims = relay.openDirectory(claimsDirectoryName(addr));
  if (claims === null) return false;
  try {
    for (const entry of claims.readDirectory()) {
      if (!INBOX_CLAIM_TOKEN_PATTERN.test(entry.name)) continue;
      if (entry.isSymbolicLink()) throw new RelayFilesystemError(`Refusing symlinked inbox claim: ${entry.name}`);
      if (!entry.isDirectory()) continue;
      const claim = claims.openDirectory(entry.name);
      if (claim === null) continue;
      try {
        if (check(claim)) return true;
      } finally {
        claim.close();
      }
    }
    return false;
  } finally {
    claims.close();
  }
}

function matchesQueue(relay: RelayDirectoryHandle, addr: string, check: QueueCheck): boolean {
  // Catch a single move in either direction. For a full claim/requeue
  // cycle, publication recovery also checks the retry's archived proof.
  if (matchesClaim(relay, addr, check)) return true;
  const inbox = relay.openDirectory(`${addr}.inbox`);
  if (inbox !== null) {
    try {
      if (check(inbox)) return true;
    } finally {
      inbox.close();
    }
  }
  return matchesClaim(relay, addr, check);
}

function receiptFileExists(relay: RelayDirectoryHandle, addr: string, fileName: string): boolean {
  return matchesQueue(relay, addr, (dir) => dir.fileExists(fileName));
}

/**
 * After depositing, wait briefly for an exact durable acknowledgement.
 * A letter in an inbox or claim is queued. Absence without proof is uncertain,
 * including legacy roots whose acknowledgements were never persisted.
 */
export type SendReceipt = 'delivered' | 'queued' | 'uncertain';

export async function awaitReceipt(
  root: string,
  toAddr: string,
  letter: Letter,
  timeoutMs = 1500,
): Promise<SendReceipt> {
  assertPathSegment(toAddr, 'relay address');
  const relay = openRelayRoot(root);
  if (relay === null) return 'uncertain';
  try {
    const fileName = letterFileName(letter);
    const observe = (): SendReceipt => {
      const acks = relay.openDirectory(`${toAddr}.acks`);
      if (acks !== null) {
        try {
          const proof = readAcknowledgement(acks.readFile(fileName), fileName);
          if (confirms(proof, letter)) return 'delivered';
        } finally {
          acks.close();
        }
      }
      return receiptFileExists(relay, toAddr, fileName) ? 'queued' : 'uncertain';
    };
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (observe() === 'delivered') return 'delivered';
      await sleep(100);
    }
    return observe();
  } finally {
    relay.close();
  }
}

// ── Ask tracking ─────────────────────────────────────────────────────────
// Received asks live at <addr>.asks/<askId>.json until we reply; our
// outgoing asks retain their first outcome in the same atomic record.

export const ASK_HISTORY_LIMIT = 128;

/** Serialize synchronous ask transitions on the stable directory, not a replaced JSON inode. */
export function withAskLock<T>(root: string, addr: string, update: (asks: RelayDirectoryHandle) => T): T {
  assertPathSegment(addr, 'relay address');
  const relay = openRelayRoot(root, true)!;
  try {
    const asks = relay.openDirectory(`${addr}.asks`, true)!;
    try {
      asks.lockExclusive();
      recoverRegistration(root, addr, asks);
      recoverResponse(root, addr, asks);
      return update(asks);
    } finally {
      asks.close();
    }
  } finally {
    relay.close();
  }
}

function waiterLock(root: string, addr: string, id: string, create: boolean) {
  assertPathSegment(addr, 'relay address');
  const relay = openRelayRoot(root);
  if (!relay) return null;
  try {
    const asks = relay.openDirectory(`${addr}.asks`);
    try {
      return asks?.tryFileLock(`wait-${id}.lock`, create) ?? null;
    } finally {
      asks?.close();
    }
  } finally {
    relay.close();
  }
}

export function holdWaiter(root: string, addr: string, id: string) {
  const release = waiterLock(root, addr, id, true);
  if (!release) throw new Error('Cannot reserve ask waiter');
  return release;
}

export function activeWaiter(root: string, addr: string, out: OutAsk): boolean {
  // Admission observes the deadline. A response already offered in time
  // remains reserved until the original waiter confirms or releases it.
  if (!out.result?.offeredDigest && (out.waitUntil ?? 0) <= Date.now()) return false;
  const probe = waiterLock(root, addr, out.askId, false);
  if (!probe) return probe === false;
  probe();
  return false;
}

function closedFile(letter: Letter) {
  return `closed-${letterDigest(letter)}.done`;
}

/** A failed tracking write can leave the question in the queue but not in pending. */
export function withdrawIncomingAsk(root: string, addr: string, withdrawal: Letter): void {
  const id = withdrawal.replyTo!;
  const matches = (ask: Letter | null) =>
    ask?.kind === 'ask' &&
    ask.id === id &&
    ask.from?.addr === withdrawal.from.addr &&
    (withdrawal.askDigest ? letterDigest(ask) === withdrawal.askDigest : ask.ts <= withdrawal.ts);
  if (matches(readIncomingAsk(root, addr, id))) {
    clearAsk(root, addr, id, 'in');
    return;
  }
  const relay = openRelayRoot(root);
  if (!relay) return;
  try {
    matchesQueue(relay, addr, (dir) => {
      for (const token of inboxFileTokens(dir)) {
        if (inboxFileTokenParts(token)?.id !== id) continue;
        const letter = storedAsk(dir, token);
        if (matches(letter)) {
          writeAskJson(root, addr, closedFile(letter), true);
          return true;
        }
      }
      return false;
    });
  } finally {
    relay.close();
  }
}

/** Closed while still queued: discard just this retry, without manufacturing a receipt. */
export function discardClosedAsk(root: string, addr: string, letter: Letter, claim: string, token: string): boolean {
  const relay = openRelayRoot(root);
  if (!relay) return false;
  try {
    const asks = relay.openDirectory(`${addr}.asks`);
    if (!asks) return false;
    try {
      const name = closedFile(letter);
      if (!asks.fileExists(name)) return false;
      if (discardClaimedLetter(root, addr, claim, token) && !receiptFileExists(relay, addr, token))
        asks.unlinkFile(name);
      return true;
    } finally {
      asks.close();
    }
  } finally {
    relay.close();
  }
}

export interface AskResult {
  state: 'answered' | 'declined' | 'cancelled';
  body?: string;
  truncated?: boolean;
  // A waiter consumes its response without a transcript delivery entry.
  consumedDigest?: string;
  /** Pending a different process explicitly accepting the response. */
  offeredDigest?: string;
  /** Keep deduplication evidence until the inbox has acknowledged the response. */
  responseToken?: string;
}

export interface OutAsk {
  askId: string;
  toAddr: string;
  body: string;
  ts: number;
  result?: AskResult;
  askDigest?: string;
  /** Admission order among history entries with the same timestamp. */
  tie?: number;
  /** Nonterminal until the exact withdrawal is visible in the peer mailbox. */
  withdrawing?: Letter;
  /** Other instances of the same session cannot see our in-memory waiter. */
  waitUntil?: number;
}

function askFileName(askId: string): string {
  assertPathSegment(askId, 'relay ask id');
  // A peer may choose an ID beginning with the outgoing file prefix.
  return `${/^out-/i.test(askId) ? 'in.' : ''}${askId}.json`;
}

function outAskFileName(askId: string): string {
  assertPathSegment(askId, 'relay ask id');
  return `out-${askId}.json`;
}

function storedAsk(asks: RelayDirectoryHandle, fileName: string) {
  return parseStored(asks.readFile(fileName));
}

function parseStored(raw: string | null) {
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

// Older receivers stored an incoming out-X ask in the outgoing X slot.
function legacyIncoming(asks: RelayDirectoryHandle, name: string): Letter | undefined {
  if (!/^out-/i.test(name)) return;
  const value = storedAsk(asks, name);
  if (isLegacyIncoming(value, name)) return value;
}

function isLegacyIncoming(value: Letter | null, name: string) {
  return value?.kind === 'ask' && (value.id + '.json').toLowerCase() === name.toLowerCase();
}

function preserveLegacyIncoming(asks: RelayDirectoryHandle, fileName: string) {
  const legacy = legacyIncoming(asks, fileName);
  if (!legacy) return;
  const dest = askFileName(legacy.id);
  if (asks.fileExists(dest)) throw new Error('Conflicting incoming ask record');
  asks.writeFileAtomic(dest, JSON.stringify(legacy));
}

function writeAskJson(root: string, addr: string, fileName: string, value: unknown, onPublished?: () => void): void {
  assertPathSegment(addr, 'relay address');
  const relay = openRelayRoot(root, true)!;
  try {
    const asks = relay.openDirectory(`${addr}.asks`, true)!;
    try {
      preserveLegacyIncoming(asks, fileName);
      asks.writeFileAtomic(fileName, JSON.stringify(value), onPublished);
    } finally {
      asks.close();
    }
  } finally {
    relay.close();
  }
}

/** A replyTo can address only one pending question. Never replace a conflicting slot. */
export function trackIncomingAsk(root: string, addr: string, letter: Letter): boolean {
  const existing = incomingAskSlot(root, addr, letter.id);
  if (existing) return letterDigest(existing) === letterDigest(letter);
  writeAskJson(root, addr, askFileName(letter.id), letter);
  return true;
}

function responseInFlight(root: string, addr: string, out: OutAsk): boolean {
  const token = out.result?.responseToken;
  if (!token || !out.result?.consumedDigest || !inboxFileTokenParts(token)) return false;
  const relay = openRelayRoot(root);
  if (!relay) return false;
  try {
    return receiptFileExists(relay, addr, token);
  } finally {
    relay.close();
  }
}

/** Choose old records now, but do not evict until the replacement is on disk and deposited. */
export function planAskEvictions(
  root: string,
  addr: string,
  active: ReadonlyMap<string, unknown>,
  next?: OutAsk,
): string[] {
  const history = retainedAsks(root, addr, true);
  const count = history.length - ASK_HISTORY_LIMIT + 1;
  const candidates = [];
  for (const { id, out } of history) {
    if (!out) continue;
    const tie = out.tie ?? 0;
    if (next && out.ts === next.ts) next.tie = Math.max(next.tie ?? 0, tie + 1);
    // Even a terminal result may still be in transit to another instance's waiter.
    if (count <= 0 || active.has(id) || activeWaiter(root, addr, out) || responseInFlight(root, addr, out)) continue;
    candidates.push({ id, ts: out.ts, tie });
  }
  if (count <= 0) return [];
  candidates.sort((a, b) => a.ts - b.ts || a.tie - b.tie || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  if (candidates.length < count) throw new Error('Too many active relay asks.');
  return candidates.slice(0, count).map(({ id }) => id);
}

// One in-flight admission per locked session. Neither staging name is a
// history slot. Rename the ready record into history only after making room.
const PREPARED = 'out-prepared';
const COMMITTED = 'out-committed';
const RESPONDING = 'in-responding';

export function isAskHistoryFile(name: string): boolean {
  return name.endsWith('.json') || name === PREPARED || name === COMMITTED || name === RESPONDING;
}

// One response at a time under the session lock. Keep the intent until
// pending cleanup is durable; a failed deposit leaves the question open.
interface ResponseIntent {
  toAddr: string;
  letter: Letter;
}

export function prepareResponse(root: string, addr: string, asks: RelayDirectoryHandle, ask: Letter, letter: Letter) {
  letter.askDigest = letterDigest(ask);
  asks.writeFileAtomic(RESPONDING, JSON.stringify({ toAddr: ask.from.addr, letter }));
  return (published: boolean) => finishResponse(root, addr, asks, published ? ask : null);
}

function finishResponse(root: string, addr: string, asks: RelayDirectoryHandle, answered: Letter | null) {
  if (answered) clearAsk(root, addr, answered.id, 'in');
  // Commit removal of the pending question before forgetting publication.
  asks.sync();
  asks.unlinkFile(RESPONDING);
  asks.sync();
}

function recoverResponse(root: string, addr: string, asks: RelayDirectoryHandle) {
  const intent: ResponseIntent | null = storedAsk(asks, RESPONDING);
  if (!intent) return;
  const { toAddr, letter } = intent;
  const ask = readIncomingAsk(root, addr, letter.replyTo!);
  const published =
    ask?.from.addr === toAddr &&
    letter.from.addr === addr &&
    (letter.kind === 'reply' || letter.kind === 'decline') &&
    letter.askDigest === letterDigest(ask) &&
    wasPublished(root, toAddr, letterFileName(letter), letterDigest(letter), letter);
  finishResponse(root, addr, asks, published ? ask : null);
}

export function recoverResponseIfNeeded(root: string, addr: string) {
  if (readAskFile(root, addr, RESPONDING)) withAskLock(root, addr, () => {});
}

function installRegistration(root: string, addr: string, asks: RelayDirectoryHandle, out: OutAsk, evictions: string[]) {
  let cleanupError;
  for (const id of evictions) {
    try {
      clearAsk(root, addr, id, 'out');
    } catch (error) {
      if (asks.fileExists(outAskFileName(id))) throw error;
      // clearAsk quarantined the slot. Finish registration, but report the fault.
      cleanupError = error;
    }
  }
  asks.renameFile(COMMITTED, outAskFileName(out.askId));
  asks.sync();
  if (cleanupError) throw cleanupError;
}

function rollbackRegistration(asks: RelayDirectoryHandle, id: string) {
  try {
    asks.unlinkFile(`wait-${id}.lock`);
    asks.unlinkFile(PREPARED);
  } catch (error) {
    asks.renameFile(PREPARED, 'discarded.out');
    asks.sync();
    throw error;
  }
  asks.sync();
}

function recoverRegistration(root: string, addr: string, asks: RelayDirectoryHandle) {
  let out: OutAsk | null = storedAsk(asks, COMMITTED);
  if (!out) {
    out = storedAsk(asks, PREPARED);
    if (!out) return;
    if (
      !out.askDigest ||
      !wasPublished(root, out.toAddr, letterFileName({ id: out.askId, ts: out.ts }), out.askDigest)
    ) {
      rollbackRegistration(asks, out.askId);
      return;
    }
    asks.renameFile(PREPARED, COMMITTED);
    asks.sync();
  }
  installRegistration(root, addr, asks, out, planAskEvictions(root, addr, new Map()));
}

/** Called inside the publication lock. Do not evict or expose an ask on preparation. */
export function prepareOutgoingAsk(
  root: string,
  addr: string,
  asks: RelayDirectoryHandle,
  out: OutAsk,
  active: ReadonlyMap<string, unknown>,
) {
  const evictions = planAskEvictions(root, addr, active, out);
  if (asks.fileExists(outAskFileName(out.askId))) throw new Error('Conflicting outgoing ask record');
  asks.writeFileAtomic(PREPARED, JSON.stringify(out));
  return (published: boolean) => {
    if (!published) return rollbackRegistration(asks, out.askId);
    asks.renameFile(PREPARED, COMMITTED);
    asks.sync();
    installRegistration(root, addr, asks, out, evictions);
  };
}

/** Public callers register an already-sent question, not a replacement snapshot. */
export function registerOutgoingAsk(root: string, addr: string, out: OutAsk) {
  withAskLock(root, addr, (asks) => {
    const current = recoverOutgoingAsk(root, addr, out.askId);
    if (current) {
      if (
        current.toAddr !== out.toAddr ||
        current.body !== out.body ||
        current.ts !== out.ts ||
        (out.askDigest && current.askDigest && current.askDigest !== out.askDigest)
      )
        throw new Error('Conflicting outgoing ask record');
      if (!out.result || current.result) return;
      if (activeWaiter(root, addr, current)) throw new Error('Active relay ask waiter');
      trackOutgoingAsk(root, addr, { ...current, result: out.result });
      return;
    }
    const name = outAskFileName(out.askId);
    if (asks.fileExists(name) && !legacyIncoming(asks, name)) throw new Error('Conflicting outgoing ask record');
    const evictions = planAskEvictions(root, addr, new Map(), out);
    if (!evictions.length) return trackOutgoingAsk(root, addr, out);
    preserveLegacyIncoming(asks, name);
    asks.writeFileAtomic(COMMITTED, JSON.stringify(out));
    installRegistration(root, addr, asks, out, evictions);
  });
}

export function trackOutgoingAsk(root: string, addr: string, out: OutAsk, onPublished?: () => void): void {
  writeAskJson(root, addr, outAskFileName(out.askId), out, onPublished);
}

function readAskFile(root: string, addr: string, fileName: string): unknown | null {
  assertPathSegment(addr, 'relay address');
  const relay = openRelayRoot(root);
  if (relay === null) return null;
  try {
    const asks = relay.openDirectory(`${addr}.asks`);
    if (asks === null) return null;
    try {
      // A failed read must reach the claim retry path, not look like an
      // unrelated letter whose delivery can safely be acknowledged.
      return storedAsk(asks, fileName);
    } finally {
      asks.close();
    }
  } finally {
    relay.close();
  }
}

/** For admission only: a case-folding filesystem may return another spelling. */
function incomingAskSlot(root: string, addr: string, askId: string): Letter | null {
  const parsed = (readAskFile(root, addr, askFileName(askId)) ??
    (/^out-/i.test(askId) ? readAskFile(root, addr, askId + '.json') : null)) as Letter | null;
  return parsed?.kind === 'ask' ? parsed : null;
}

export function readIncomingAsk(root: string, addr: string, askId: string): Letter | null {
  const slot = incomingAskSlot(root, addr, askId);
  return slot?.id === askId ? slot : null;
}

function outgoingSlot(parsed: unknown, askId: string): OutAsk | null {
  const out = parsed as OutAsk | null;
  if (out?.askId !== askId || typeof out.toAddr !== 'string' || ('kind' in out && out.kind === 'ask')) return null;
  if (
    out.result !== undefined &&
    (!out.result ||
      !['answered', 'declined', 'cancelled'].includes(out.result.state) ||
      (out.result.body !== undefined &&
        (typeof out.result.body !== 'string' || out.result.body.length > MAX_BODY_CHARS)))
  )
    return null;
  return out;
}

export function readOutgoingAsk(root: string, addr: string, askId: string): OutAsk | null {
  return outgoingSlot(readAskFile(root, addr, outAskFileName(askId)), askId);
}

/** Under the ask lock, finish a withdrawal interrupted between intent and commit. */
export function recoverOutgoingAsk(root: string, addr: string, id: string): OutAsk | null {
  const out = readOutgoingAsk(root, addr, id);
  if (!out?.withdrawing || out.result) return out;
  const letter = out.withdrawing;
  const published = wasPublished(root, out.toAddr, letterFileName(letter), letterDigest(letter), letter);
  delete out.withdrawing;
  if (published) out.result = { state: 'cancelled' };
  trackOutgoingAsk(root, addr, out);
  return out;
}

/** Public history snapshots need the same crash reconciliation as result. */
export function readHistoryAsk(root: string, addr: string, id: string): OutAsk | null {
  recoverRegistrationIfNeeded(root, addr);
  let out = readOutgoingAsk(root, addr, id);
  if (out?.withdrawing) out = withAskLock(root, addr, () => recoverOutgoingAsk(root, addr, id));
  if (out) delete out.tie;
  return out;
}

function wasPublished(root: string, addr: string, token: string, digest: string, intent?: Letter): boolean {
  assertPathSegment(addr, 'relay address');
  const relay = openRelayRoot(root)!;
  try {
    // Check queues first: destructive readers persist proof before removal.
    const matches = (letter: Letter | null) => !!letter?.from && letterDigest(letter) === digest;
    if (matchesQueue(relay, addr, (dir) => matches(storedAsk(dir, token)))) return true;
    const acks = relay.openDirectory(`${addr}.acks`);
    if (!acks) return false;
    try {
      const proof = readAcknowledgement(acks.readFile(token), token);
      if (intent ? confirms(proof, intent) : proof?.digest === digest) return true;
      return matches(storedAsk(acks, `${digest}.published`));
    } finally {
      acks.close();
    }
  } finally {
    relay.close();
  }
}

/** Remove one direction, or both for the legacy core API. Idempotent. */
export function clearAsk(root: string, addr: string, askId: string, side?: 'in' | 'out'): void {
  assertPathSegment(addr, 'relay address');
  const relay = openRelayRoot(root);
  if (relay === null) return;
  try {
    const asks = relay.openDirectory(`${addr}.asks`);
    if (asks === null) return;
    try {
      const files = [];
      // Match IDs through the same pinned directory used for unlink. On a
      // case-folding volume a successful lookup alone isn't an exact match.
      const out = side === 'in' ? null : outgoingSlot(storedAsk(asks, outAskFileName(askId)), askId);
      if (out && (activeWaiter(root, addr, out) || responseInFlight(root, addr, out)))
        throw new Error('Active relay ask waiter');
      if (side !== 'out') {
        const name = askFileName(askId);
        const incoming = storedAsk(asks, name);
        const legacy = legacyIncoming(asks, askId + '.json');
        if (incoming?.id === askId) files.push(name);
        if (legacy?.id === askId) files.push(askId + '.json');
        // A failed delivery can be answered or withdrawn during its retry backoff.
        // Keep the exact digest on disk until the queued copy is discarded.
        const ask = incoming ?? legacy;
        if (ask?.kind === 'ask' && ask.id === askId && receiptFileExists(relay, addr, letterFileName(ask))) {
          asks.writeFileAtomic(closedFile(ask), 'closed');
        }
      }
      if (out) files.push(outAskFileName(askId));
      for (const fileName of files) {
        try {
          asks.unlinkFile(fileName);
        } catch (error) {
          // Never acknowledge a withdrawal while the question is still answerable.
          if (side === 'in') throw error;
          rethrowFilesystemError(error);
          if (side === 'out') {
            // Keep a failed rollback out of result/cancel and bound failed evictions.
            // One non-record quarantine slot, replaced on the next unlink failure.
            asks.renameFile(fileName, 'discarded.out');
            asks.sync();
            throw error;
          }
          // Only legacy cleanup is best effort.
        }
      }
      if (out) asks.unlinkFile(`wait-${askId}.lock`);
    } finally {
      asks.close();
    }
  } finally {
    relay.close();
  }
}

// ── Audit log ────────────────────────────────────────────────────────────
// Append-only line-delimited JSON at <root>/audit.log. Written from the
// deposit and deliver choke points so the record survives the letter being
// unlinked-as-read. Never holds a full body — only a short preview.

export interface AuditRecord {
  ts: number;
  event: 'deposit' | 'deliver' | 'deliver-failed';
  kind: Letter['kind'];
  from: string;
  to: string;
  messageId: string;
  preview: string;
}

const AUDIT_PREVIEW_CHARS = 80;

/** Whitespace-collapsed body preview — never the full payload. */
export function previewBody(body: string): string {
  // Strip ANSI/CSI escapes — the preview is peer-controlled text that can
  // reach a raw terminal via the non-UI /relay log print path.
  // eslint-disable-next-line no-control-regex
  return body
    .replace(/\x1b\[[0-9;?]*[a-zA-Z]|\x1b./g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, AUDIT_PREVIEW_CHARS);
}

/** Audit acceptance by the waiter, never a speculative cross-process offer. */
export function auditWaiterDelivery(root: string, addr: string, out: OutAsk): void {
  const result = out.result;
  const token = result?.responseToken && inboxFileTokenParts(result.responseToken);
  if (!token) return;
  appendAudit(root, {
    ts: Date.now(),
    event: 'deliver',
    kind: result.state === 'declined' ? 'decline' : 'reply',
    from: out.toAddr,
    to: addr,
    messageId: token.id,
    preview: previewBody(result.body ?? ''),
  });
}

export function auditLogPath(root: string): string {
  return path.join(root, 'audit.log');
}

/** Audit log cap: at ~1 MB the current log becomes audit.log.1 (single generation) and a fresh log starts. */
const AUDIT_MAX_BYTES = 1024 * 1024;

function appendAuditToDirectory(directory: RelayDirectoryHandle, record: AuditRecord): void {
  try {
    const size = directory.appendFile('audit.log', `${JSON.stringify(record)}\n`);
    // Bounded growth: rotate once past the cap, keeping one previous generation.
    if (size > AUDIT_MAX_BYTES) directory.renameFile('audit.log', 'audit.log.1');
  } catch {
    // audit failure (including an unsafe path) never breaks the mail path
  }
}

/** Append one audit record. Best-effort: never throws (audit must not break delivery). */
export function appendAudit(root: string, record: AuditRecord): void {
  let relay: RelayDirectoryHandle | null = null;
  try {
    relay = openRelayRoot(root, true)!;
    appendAuditToDirectory(relay, record);
  } catch {
    // audit failure (including an unsafe path) never breaks the mail path
  } finally {
    relay?.close();
  }
}

/** Read the last `limit` audit entries (oldest-first within that tail). */
export function readAudit(root: string, limit = 50): AuditRecord[] {
  const relay = openRelayRoot(root);
  if (relay === null) return [];
  let raw: string | null;
  try {
    raw = relay.readFile('audit.log');
  } catch (error) {
    rethrowFilesystemError(error);
    return [];
  } finally {
    relay.close();
  }
  if (raw === null) return [];
  const out: AuditRecord[] = [];
  for (const line of raw.split('\n')) {
    if (line.length === 0) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed.ts === 'number' && typeof parsed.event === 'string') out.push(parsed as AuditRecord);
    } catch {
      // skip corrupt line — append-only, never fatal
    }
  }
  return out.slice(-limit);
}

/** Resolve a pending ask by explicit replyTo id or unique prefix. No inference. */
export function resolveAskByRef(root: string, addr: string, replyTo: string): Letter | null {
  if (!replyTo) return null; // empty prefix matches every id — an explicit ref is required
  const matches = pendingAsks(root, addr).filter((a) => a.id.startsWith(replyTo));
  return matches.find((a) => a.id === replyTo) ?? (matches.length === 1 ? matches[0]! : null);
}

/** Asks we have received and not yet answered, oldest first. */
export function pendingAsks(root: string, addr: string): Letter[] {
  assertPathSegment(addr, 'relay address');
  recoverResponseIfNeeded(root, addr);
  const relay = openRelayRoot(root);
  if (relay === null) return [];
  try {
    const asks = relay.openDirectory(`${addr}.asks`);
    if (asks === null) return [];
    try {
      const names = asks
        .readDirectory()
        .filter((entry) => {
          if (!entry.name.endsWith('.json')) return false;
          if (entry.isSymbolicLink()) throw new RelayFilesystemError(`Refusing symlinked relay ask: ${entry.name}`);
          return entry.isFile();
        })
        .map((entry) => entry.name)
        .sort();
      const out: Letter[] = [];
      for (const name of names) {
        try {
          const raw = asks.readFile(name);
          if (raw === null) continue;
          const parsed = JSON.parse(raw);
          if (
            parsed?.kind === 'ask' &&
            typeof parsed.id === 'string' &&
            (name === askFileName(parsed.id) || name === parsed.id + '.json')
          )
            out.push(parsed as Letter);
        } catch (error) {
          // Never route a reply against an incomplete set after an I/O error.
          if (!(error instanceof SyntaxError)) throw error;
        }
      }
      return out;
    } finally {
      asks.close();
    }
  } finally {
    relay.close();
  }
}

/** Outgoing ask ids, used by the Pi entry point for prefix resolution. */
export function outgoingAskIds(root: string, addr: string): string[] {
  // Cancellation resolves prefixes before its locked recheck. Reconcile a
  // crashed publisher first, even if no other mail has arrived since restart.
  recoverRegistrationIfNeeded(root, addr);
  return retainedAsks(root, addr).map(({ id }) => id);
}

function recoverRegistrationIfNeeded(root: string, addr: string): void {
  if (readAskFile(root, addr, PREPARED) || readAskFile(root, addr, COMMITTED)) withAskLock(root, addr, () => {});
}

function retainedAsks(root: string, addr: string, strict = false): { id: string; out: OutAsk | null }[] {
  assertPathSegment(addr, 'relay address');
  const relay = openRelayRoot(root);
  if (relay === null) return [];
  try {
    const asks = relay.openDirectory(`${addr}.asks`);
    if (asks === null) return [];
    try {
      const history = [];
      for (const entry of asks.readDirectory()) {
        if (!entry.name.startsWith('out-') || !entry.name.endsWith('.json')) continue;
        if (entry.isSymbolicLink()) throw new RelayFilesystemError(`Refusing symlinked relay ask: ${entry.name}`);
        if (!entry.isFile()) continue;
        const id = entry.name.slice('out-'.length, -'.json'.length);
        try {
          const value = storedAsk(asks, entry.name);
          if (!isLegacyIncoming(value, entry.name)) history.push({ id, out: outgoingSlot(value, id) });
        } catch (error) {
          rethrowFilesystemError(error);
          if (strict) throw error;
          history.push({ id, out: null });
        }
      }
      return history;
    } finally {
      asks.close();
    }
  } finally {
    relay.close();
  }
}
