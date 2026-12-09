import { createHash, randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { inboxOwnerPid, processAncestry, transcriptMatchesSession } from './claude-bindings.mjs';

const DROPPED_REASONS = new Set(['cleared_on_cancel', 'dropped_by_hook']);
const CLOCK_SLACK_S = 2.0;
export const CLAUDE_MAX_SENDS = 2;
export const CLAUDE_QUIET_S = 120.0;
export const CLAUDE_RESEND_GAP_S = 35.0;
export const CLAUDE_QUEUED_LIMIT_S = 6 * 3600.0;
export const CLAUDE_CONFIRM_WAIT_MS = 8000;

export function stableClaudeUuid(deliveryId) {
  const h = createHash('sha256').update(`junction-claude:${deliveryId}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function recordTimeSeconds(record) {
  if (typeof record?.timestamp !== 'string') return 0;
  const ms = Date.parse(record.timestamp);
  return Number.isFinite(ms) ? ms / 1000 : 0;
}

/**
 * Asynchronously inspect Claude Code's session transcript (.jsonl) for delivery evidence
 * without blocking the MCP server's single-threaded event loop.
 */
export async function inspectClaudeTranscript(transcriptPath, sessionId, msgUuid, payload, sinceSec = null) {
  if (!transcriptMatchesSession(transcriptPath, sessionId)) {
    throw new Error('Claude transcript path does not match bound session');
  }
  const marker = payload.split('\n', 1)[0];
  let content;
  try {
    content = await readFile(transcriptPath, 'utf8');
  } catch {
    return { outcome: null, receipt: null };
  }

  let state = null;
  for (const line of content.split('\n')) {
    if (!line) continue;
    if (!line.includes(msgUuid) && !line.includes('"enqueue"') && !line.includes(marker)) continue;
    let r;
    try {
      r = JSON.parse(line);
    } catch {
      continue;
    }
    if (!r || typeof r !== 'object' || r.sessionId !== sessionId) continue;

    const kind = r.type;
    const op = r.operation;
    const att = r.attachment && typeof r.attachment === 'object' ? r.attachment : null;
    const isPeer = (o) => Boolean(o && typeof o === 'object' && o.kind === 'peer');
    const isJunctionPeer = (o) => isPeer(o) && o.from === 'Junction';
    const isQueuedCmd = kind === 'attachment' && att?.type === 'queued_command';
    const messageText = typeof r.message?.content === 'string' ? r.message.content : '';
    const topLines = messageText.split('\n').slice(0, 2);

    if (
      (isQueuedCmd && att.source_uuid === msgUuid && isPeer(att.origin))
      || (kind === 'user' && r.uuid === msgUuid && isPeer(r.origin))
      || (isQueuedCmd && isJunctionPeer(att.origin) && typeof att.prompt === 'string' && att.prompt.split('\n', 1)[0] === marker)
      || (kind === 'user' && isJunctionPeer(r.origin) && topLines.some((l) => l.includes(marker)))
      || (kind === 'queue-operation' && op === 'remove' && r.commandUuid === msgUuid && r.reason === 'absorbed_mid_turn')
    ) {
      return {
        outcome: 'taken-in',
        receipt: { source: 'claude-transcript', sessionId, record: kind, at: r.timestamp ?? null },
      };
    }

    if (kind !== 'queue-operation') continue;
    if (sinceSec !== null && recordTimeSeconds(r) < sinceSec - CLOCK_SLACK_S) continue;

    const qContent = typeof r.content === 'string' ? r.content : null;
    const firstLine = qContent ? qContent.split('\n', 1)[0] : null;
    if (op === 'remove' && (r.commandUuid === msgUuid || firstLine === marker) && DROPPED_REASONS.has(r.reason)) {
      state = 'dropped';
    } else if (op === 'enqueue' && (qContent === null || qContent.includes(marker))) {
      state = 'queued';
    }
  }

  return { outcome: state, receipt: null };
}

/**
 * Connect to Claude's Unix inbox socket FIRST (proving it is open before any send
 * attempt is reserved), returning a handle with write(frame) and close().
 */
export function openClaudeSocket(socketPath, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const sock = createConnection(socketPath);
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch { /* ignore */ }
      reject(new Error('Claude inbox socket connect timed out'));
    }, timeoutMs);

    sock.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock.destroy(); } catch { /* ignore */ }
      reject(err);
    });

    sock.once('connect', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        write(frame, writeTimeoutMs = 10_000) {
          return new Promise((resWrite, rejWrite) => {
            let done = false;
            const finish = (err) => {
              if (done) return;
              done = true;
              clearTimeout(wTimer);
              try { sock.destroy(); } catch { /* ignore */ }
              if (err) rejWrite(err);
              else resWrite();
            };
            const wTimer = setTimeout(() => finish(new Error('Claude inbox socket write timed out')), writeTimeoutMs);
            sock.once('error', (err) => finish(err));
            sock.write(frame, 'utf8', (err) => {
              if (err) return finish(err);
              sock.end(() => finish(null));
            });
          });
        },
        close() {
          try { sock.destroy(); } catch { /* ignore */ }
        },
      });
    });
  });
}

/**
 * Deliver a single leased Junction delivery to a non-IO Claude Code session
 * owned by an ancestor PID of this MCP child process.
 */
export async function deliverToClaudeSocket(envelope, bindings, {
  ancestryFn = () => processAncestry(),
  openSocket = openClaudeSocket,
  confirmWaitMs = CLAUDE_CONFIRM_WAIT_MS,
  quietSec = CLAUDE_QUIET_S,
  resendGapSec = CLAUDE_RESEND_GAP_S,
  queuedLimitSec = CLAUDE_QUEUED_LIMIT_S,
  maxSends = CLAUDE_MAX_SENDS,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
} = {}) {
  const sessionId = envelope.nativeId;
  const payload = envelope.wakeText;
  const digest = createHash('sha256').update(payload).digest('hex');
  const msgUuid = stableClaudeUuid(envelope.deliveryId);

  const prior = bindings.getSend(envelope.deliveryId);
  const holdState = prior ? 'sent' : 'queued';

  if (prior && prior.digest !== digest) {
    return { outcome: 'failed', error: 'Junction wake payload changed after a Claude send' };
  }
  if (prior && prior.state === 'admitted') {
    return { outcome: 'delivered', evidence: prior.receipt ? JSON.parse(prior.receipt) : { source: 'claude-transcript' } };
  }

  const bound = bindings.getSession(sessionId);
  if (!bound || !bound.inbox || !bound.token || !bound.transcript) {
    return { outcome: holdState, retryAfterMs: 5000, error: 'No Claude socket binding recorded yet' };
  }
  if (bound.ioGateway) {
    return { outcome: 'queued', nextRouteKind: 'push-io-claude', retryAfterMs: 0, error: 'Session belongs to IO gateway' };
  }

  const existing = await inspectClaudeTranscript(
    bound.transcript, sessionId, msgUuid, payload, prior ? prior.sent_at : null
  );
  if (existing.outcome === 'taken-in') {
    bindings.markAdmitted(envelope.deliveryId, digest, existing.receipt);
    return { outcome: 'delivered', evidence: existing.receipt };
  }

  let attempt = 1;
  const nowSec = Date.now() / 1000;
  if (prior) {
    const elapsed = nowSec - prior.sent_at;
    if (existing.outcome === 'queued') {
      if (elapsed >= queuedLimitSec) {
        return { outcome: 'failed', error: 'Claude kept message queued beyond 6h limit (process likely ended)' };
      }
      return { outcome: 'sent', retryAfterMs: 5000, error: 'Queued in Claude inbox; waiting for session to read it' };
    }
    if (existing.outcome !== 'dropped' && elapsed < quietSec) {
      return { outcome: 'sent', retryAfterMs: 5000, error: 'Sent to Claude socket; awaiting transcript record' };
    }
    if (prior.attempt >= maxSends) {
      return {
        outcome: 'failed',
        error: `Claude did not absorb message after ${maxSends} sends (${existing.outcome === 'dropped' ? 'dropped' : 'no transcript record'})`,
      };
    }
    if (elapsed < resendGapSec) {
      return { outcome: 'sent', retryAfterMs: Math.ceil((resendGapSec - elapsed) * 1000), error: 'Waiting for Claude duplicate window before resend' };
    }
    attempt = prior.attempt + 1;
  }

  if (!bound.live) {
    return { outcome: holdState, retryAfterMs: 5000, error: 'Claude conversation is not active in its window' };
  }
  const ownerPid = inboxOwnerPid(bound.inbox);
  if (ownerPid <= 0 || !ancestryFn().has(ownerPid)) {
    return { outcome: holdState, retryAfterMs: 5000, error: 'Claude inbox belongs to a different ancestor PID' };
  }

  // Connect FIRST (before reserving an attempt) so a closed/unavailable socket never burns MAX_SENDS.
  let conn;
  try {
    conn = await openSocket(bound.inbox);
  } catch {
    return { outcome: holdState, retryAfterMs: 5000, error: 'Claude inbox socket is not open; will retry' };
  }

  const startedSec = Date.now() / 1000;
  try {
    if (!bindings.reserveSend(envelope.deliveryId, digest, attempt)) {
      conn.close();
      return { outcome: 'sent', retryAfterMs: 5000, error: 'Another worker reserved this Claude send' };
    }
    const frame = `${JSON.stringify({ type: 'auth', token: bound.token })}\n${JSON.stringify({
      type: 'user',
      session_id: sessionId,
      uuid: msgUuid,
      from: 'Junction',
      message: { role: 'user', content: payload },
    })}\n`;
    await conn.write(frame);
  } catch {
    conn.close();
    return { outcome: 'sent', retryAfterMs: 5000, incrementAttempt: true, error: 'Claude inbox write interrupted; awaiting reconciliation' };
  }

  let lastStatKey = null;
  const deadline = Date.now() + confirmWaitMs;
  while (Date.now() < deadline) {
    let curStatKey = null;
    try {
      const s = await stat(bound.transcript);
      curStatKey = `${s.size}:${s.mtimeMs}`;
    } catch {
      curStatKey = null;
    }
    if (curStatKey !== null && curStatKey !== lastStatKey) {
      lastStatKey = curStatKey;
      const check = await inspectClaudeTranscript(bound.transcript, sessionId, msgUuid, payload, startedSec);
      if (check.outcome === 'taken-in') {
        bindings.markAdmitted(envelope.deliveryId, digest, check.receipt);
        return { outcome: 'delivered', evidence: check.receipt, incrementAttempt: true };
      }
    }
    await sleep(250);
  }

  return { outcome: 'sent', retryAfterMs: 3000, incrementAttempt: true, error: 'Sent to Claude inbox; awaiting transcript read confirmation' };
}

export class ClaudeSocketWorker {
  constructor({
    junctionUrl,
    token,
    bindings,
    pollIntervalMs = 2000,
    ancestryFn = () => processAncestry(),
    fetchImpl = fetch,
    deliverImpl = deliverToClaudeSocket,
    log = () => {},
  }) {
    this.junctionUrl = junctionUrl.replace(/\/+$/, '');
    this.token = token;
    this.bindings = bindings;
    this.pollIntervalMs = pollIntervalMs;
    this.ancestryFn = ancestryFn;
    this.fetchImpl = fetchImpl;
    this.deliverImpl = deliverImpl;
    this.log = log;
    this.owner = `claude-mcp-${process.pid}-${randomUUID().slice(0, 8)}`;
    this.timer = null;
    this.busy = false;
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.tick(); }, this.pollIntervalMs);
    this.timer.unref?.();
    void this.tick();
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      const owned = this.bindings.ownedSocketSessions(this.ancestryFn());
      if (owned.length === 0) return;

      // Claim 1 at a time with a 60s lease so confirmWaitMs + socket timeout never outlives the lease.
      const claimRes = await this.fetchImpl(`${this.junctionUrl}/api/deliveries/claim`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.token}`,
        },
        body: JSON.stringify({
          routeKinds: ['pull-claude-socket'],
          owner: this.owner,
          nativeIds: owned,
          limit: 1,
          leaseMs: 60_000,
          includeSent: true,
        }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!claimRes.ok) return;
      const { deliveries } = await claimRes.json();
      for (const envelope of deliveries || []) {
        let result;
        try {
          result = await this.deliverImpl(envelope, this.bindings, { ancestryFn: this.ancestryFn });
        } catch (err) {
          result = { outcome: envelope.previousState === 'sent' ? 'sent' : 'queued', retryAfterMs: 5000, error: String(err?.message || err) };
        }
        const compRes = await this.fetchImpl(`${this.junctionUrl}/api/deliveries/complete`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${this.token}`,
          },
          body: JSON.stringify({
            deliveryId: envelope.deliveryId,
            leaseId: envelope.leaseId,
            ...result,
          }),
          signal: AbortSignal.timeout(10_000),
        }).catch(() => null);
        if (compRes && !compRes.ok) {
          this.log({ event: 'claude.complete_failed', deliveryId: envelope.deliveryId, status: compRes.status });
        }
      }
    } catch {
      // Junction may be temporarily offline; retry on next poll tick.
    } finally {
      this.busy = false;
    }
  }
}
