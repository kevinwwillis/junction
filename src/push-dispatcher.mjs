import { sendIoGatewayNotify } from './io-gateway-client.mjs';
import { sendOpenCodeSynthetic } from './opencode-client.mjs';
import { sendCodexCliQueue } from './codex-cli-client.mjs';

const PUSH_ROUTES = [
  'push-io-chat',
  'push-io-or-opencode',
  'push-io-claude',
  'push-io-or-claude-socket',
  'push-io-antigravity',
  'push-io-codex',
  'push-codex-cli',
];
const MAX_PUSH_ATTEMPTS = 8;

function backoffMs(attempt) {
  return Math.min(60_000, 1000 * Math.pow(2, Math.max(0, attempt - 1)));
}

/**
 * Server-side push dispatcher for IO Gateway (Antigravity, Claude, Codex, and
 * OpenCode lanes), standalone OpenCode, and standalone Codex CLI sessions.
 *
 * Claims 1 delivery at a time with a 60s lease so sequential network timeouts
 * can never outlive the lease. Lease completion conflicts (409) are handled
 * safely without rejecting out of pump().
 */
export class PushDispatcher {
  constructor(store, {
    ioGateways = [],
    opencodeServiceFile = null,
    codexBin = null,
    codexHome = null,
    ioNotify = sendIoGatewayNotify,
    opencodeSend = sendOpenCodeSynthetic,
    codexCliSend = sendCodexCliQueue,
    pollIntervalMs = 2000,
    maxAttempts = MAX_PUSH_ATTEMPTS,
    log = () => {},
  } = {}) {
    this.store = store;
    this.ioGateways = ioGateways;
    this.opencodeServiceFile = opencodeServiceFile;
    this.codexBin = codexBin;
    this.codexHome = codexHome;
    this.ioNotify = ioNotify;
    this.opencodeSend = opencodeSend;
    this.codexCliSend = codexCliSend;
    this.pollIntervalMs = pollIntervalMs;
    this.maxAttempts = maxAttempts;
    this.log = log;
    this.running = false;
    this.stopping = false;
    this.pumping = false;
    this.timer = null;
    this.#onChange = () => {
      if (this.running) void this.pump();
    };
  }

  #onChange;

  start() {
    if (this.running) return;
    this.stopping = false;
    this.running = true;
    this.store.events.on('change', this.#onChange);
    this.timer = setInterval(() => { void this.pump(); }, this.pollIntervalMs);
    this.timer.unref?.();
    void this.pump();
  }

  async stop() {
    this.stopping = true;
    this.running = false;
    this.store.events.off('change', this.#onChange);
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    while (this.pumping) {
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  async pump() {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (true) {
        const batch = this.store.claimDeliveries({
          routeKinds: PUSH_ROUTES,
          owner: 'junction-push-dispatcher',
          limit: 1,
          leaseMs: 60_000,
        });
        if (batch.length === 0) break;
        await this.#dispatchOne(batch[0]);
        if (this.stopping) break;
      }
    } catch (err) {
      this.log({ event: 'push.pump_error', message: String(err?.message || err) });
    } finally {
      this.pumping = false;
    }
  }

  #safeComplete(deliveryId, leaseId, opts) {
    try {
      this.store.completeLease(deliveryId, leaseId, opts);
    } catch (err) {
      // Expired or superseded lease (409) must never crash junction-server.
      this.log({ event: 'push.complete_conflict', deliveryId, code: err?.code, message: String(err?.message || err) });
    }
  }

  async #tryIoGateways(lane, envelope) {
    let anyUnreachable = false;
    let anyAuthError = false;
    let anyUnsupported = false;
    let lastError = null;
    let lastAuthError = null;
    let lastUnsupportedReason = null;
    const wake = envelope.wake !== false;
    const byChatId = lane === null && envelope.routeKind === 'push-io-chat';
    // Attach structured team metadata ONLY for kind='team' space deliveries so
    // existing general/non-team notify.sock traffic remains 100% unchanged.
    const teamMeta = envelope.spaceKind === 'team'
      ? {
          source: 'junction',
          space: envelope.space,
          spaceKind: 'team',
          ...(envelope.teamRunId ? { teamRunId: envelope.teamRunId } : {}),
          ...(typeof envelope.seq === 'number' ? { seq: envelope.seq } : {}),
          ...(typeof envelope.replyToSeq === 'number' ? { replyToSeq: envelope.replyToSeq } : {}),
          messageId: envelope.messageId,
          senderHandle: envelope.senderHandle,
          senderKind: envelope.senderKind || 'agent',
          delivery: envelope.deliveryMode || 'queue',
        }
      : null;
    const notifyTitle = envelope.spaceKind === 'team' && typeof envelope.seq === 'number'
      ? `Team ${envelope.space} #${envelope.seq}: ${envelope.senderHandle}`
      : `Junction: ${envelope.senderHandle} (${envelope.space})`;
    for (const gw of this.ioGateways) {
      if (!gw || (!gw.url && !gw.socketPath)) continue;
      const res = await this.ioNotify({
        gatewayUrl: gw.url ?? null,
        socketPath: gw.socketPath ?? null,
        tokenFile: gw.tokenFile ?? null,
        ...(byChatId
          ? { chatId: envelope.nativeId }
          : { lane, nativeId: envelope.nativeId }),
        clientId: `junction:${envelope.deliveryId}`,
        input: envelope.wakeText,
        title: notifyTitle,
        wake,
        ...(teamMeta ? { meta: teamMeta } : {}),
      });
      if (res.status === 'held') {
        return {
          outcome: 'held',
          reason: res.reason || 'Held by IO gateway',
          evidence: {
            source: 'io-gateway',
            gatewayUrl: res.gatewayUrl,
            lane: byChatId ? 'io' : lane,
            held: true,
            wakeDisposition: res.wakeDisposition || 'held',
          },
        };
      }
      if (res.status === 'delivered') {
        return {
          outcome: 'delivered',
          evidence: {
            source: 'io-gateway',
            gatewayUrl: res.gatewayUrl,
            lane: byChatId ? 'io' : lane,
            inputSeq: res.inputSeq ?? null,
            ...(res.deferred ? { deferred: true } : (wake === false ? { deferred: false } : {})),
            ...(typeof res.queuedCount === 'number' ? { queuedCount: res.queuedCount } : {}),
            ...(res.wakeDisposition ? { wakeDisposition: res.wakeDisposition } : {}),
          },
        };
      }
      if (res.status === 'unsupported') {
        anyUnsupported = true;
        lastUnsupportedReason = res.reason || 'IO gateway does not support silentNotify';
        continue;
      }
      if (res.status === 'error') {
        anyUnreachable = true;
        lastError = res.reason;
        if (res.authError) {
          anyAuthError = true;
          lastAuthError = res.reason;
        }
      }
    }
    if (anyUnreachable) {
      return {
        outcome: 'error',
        reason: (anyAuthError ? lastAuthError : lastError) || lastError || 'IO gateway unreachable',
        authError: anyAuthError,
      };
    }
    if (anyUnsupported) {
      return {
        outcome: 'unsupported',
        reason: lastUnsupportedReason,
      };
    }
    return { outcome: 'not_found' };
  }

  #deferSilent(envelope, reason) {
    this.#safeComplete(envelope.deliveryId, envelope.leaseId, {
      outcome: 'deferred',
      error: reason || 'Silent delivery parked in Junction inbox (no silent-capable IO gateway owns this session)',
      incrementAttempt: true,
    });
  }

  #holdDelivery(envelope, ioRes) {
    this.#safeComplete(envelope.deliveryId, envelope.leaseId, {
      outcome: 'held',
      evidence: ioRes.evidence || null,
      error: ioRes.reason || 'Held by IO gateway',
      incrementAttempt: true,
    });
  }

  async #dispatchOne(envelope) {
    const nextAttempt = envelope.attempt + 1;
    const silent = envelope.wake === false;
    try {
      if (envelope.routeKind === 'push-io-chat') {
        const ioRes = this.ioGateways.length > 0
          ? await this.#tryIoGateways(null, envelope)
          : { outcome: 'not_found' };
        if (ioRes.outcome === 'held') {
          this.#holdDelivery(envelope, ioRes);
          return;
        }
        if (ioRes.outcome === 'delivered') {
          this.#safeComplete(envelope.deliveryId, envelope.leaseId, {
            outcome: 'delivered',
            evidence: ioRes.evidence,
            incrementAttempt: true,
          });
          return;
        }
        if (silent && (ioRes.outcome === 'unsupported' || ioRes.outcome === 'not_found')) {
          this.#deferSilent(envelope, ioRes.reason);
          return;
        }
        if (ioRes.outcome === 'not_found') {
          this.#safeComplete(envelope.deliveryId, envelope.leaseId, {
            outcome: 'failed',
            error: this.ioGateways.length > 0
              ? 'IO gateway returned 404 for IO chatId'
              : 'No IO gateway configured for IO chat delivery',
            incrementAttempt: true,
          });
          return;
        }
        this.#retryOrFail(envelope, nextAttempt, ioRes.reason);
        return;
      }

      if (envelope.routeKind === 'push-io-codex') {
        const ioRes = this.ioGateways.length > 0
          ? await this.#tryIoGateways('codex', envelope)
          : { outcome: 'not_found' };
        if (ioRes.outcome === 'held') {
          this.#holdDelivery(envelope, ioRes);
          return;
        }
        if (ioRes.outcome === 'delivered') {
          this.store.updateSessionRouteMeta?.(envelope.recipientSessionKey, {
            platform: 'IO (Codex)',
            metaPatch: { ioGateway: true, codexApp: false },
          });
          this.#safeComplete(envelope.deliveryId, envelope.leaseId, {
            outcome: 'delivered',
            evidence: ioRes.evidence,
            incrementAttempt: true,
          });
          return;
        }
        if (silent && (ioRes.outcome === 'unsupported' || ioRes.outcome === 'not_found')) {
          this.#deferSilent(envelope, ioRes.reason);
          return;
        }
        if (ioRes.outcome === 'not_found') {
          // Never fall back behind IO's back onto standalone Codex CLI; fail cleanly.
          this.#safeComplete(envelope.deliveryId, envelope.leaseId, {
            outcome: 'failed',
            error: this.ioGateways.length > 0
              ? 'IO gateway returned 404 for Codex thread'
              : 'No IO gateway configured for IO Codex delivery',
            incrementAttempt: true,
          });
          return;
        }
        this.#retryOrFail(envelope, nextAttempt, ioRes.reason);
        return;
      }

      if (envelope.routeKind === 'push-codex-cli') {
        if (silent) {
          this.#deferSilent(envelope, 'Silent delivery parked in Junction inbox (Codex CLI does not support no-wake delivery)');
          return;
        }
        const cliRes = await this.codexCliSend({
          threadId: envelope.nativeId,
          text: envelope.wakeText,
          codexBin: this.codexBin,
          codexHome: this.codexHome,
        });
        if (cliRes.status === 'delivered') {
          this.store.updateSessionRouteMeta?.(envelope.recipientSessionKey, {
            platform: 'Codex CLI',
            metaPatch: { ioGateway: false, codexApp: false },
          });
          this.#safeComplete(envelope.deliveryId, envelope.leaseId, {
            outcome: 'delivered',
            evidence: cliRes.evidence,
            incrementAttempt: true,
          });
          return;
        }
        if (cliRes.status === 'failed') {
          this.#safeComplete(envelope.deliveryId, envelope.leaseId, {
            outcome: 'failed',
            error: cliRes.reason,
            incrementAttempt: true,
          });
          return;
        }
        this.#retryOrFail(envelope, nextAttempt, cliRes.reason);
        return;
      }

      if (envelope.routeKind === 'push-io-antigravity') {
        const ioRes = this.ioGateways.length > 0
          ? await this.#tryIoGateways('antigravity', envelope)
          : { outcome: 'not_found' };
        if (ioRes.outcome === 'held') {
          this.#holdDelivery(envelope, ioRes);
          return;
        }
        if (ioRes.outcome === 'delivered') {
          this.store.updateSessionRouteMeta?.(envelope.recipientSessionKey, {
            platform: 'IO (Antigravity)',
            metaPatch: { ioGateway: true },
          });
          this.#safeComplete(envelope.deliveryId, envelope.leaseId, {
            outcome: 'delivered',
            evidence: ioRes.evidence,
            incrementAttempt: true,
          });
          return;
        }
        if (silent && (ioRes.outcome === 'unsupported' || ioRes.outcome === 'not_found')) {
          this.#deferSilent(envelope, ioRes.reason);
          return;
        }
        if (ioRes.outcome === 'not_found') {
          // If the conversation was reopened in Antigravity Desktop/CLI (or no IO gateway is configured),
          // fall back to pull-antigravity (which expires cleanly after 6h if vanished).
          this.#safeComplete(envelope.deliveryId, envelope.leaseId, {
            outcome: 'queued',
            nextRouteKind: 'pull-antigravity',
            retryAfterMs: 0,
            error: this.ioGateways.length > 0
              ? 'IO gateway returned 404; falling back to Antigravity relay route'
              : 'No IO gateway configured; falling back to Antigravity relay route',
            incrementAttempt: true,
          });
          return;
        }
        this.#retryOrFail(envelope, nextAttempt, ioRes.reason);
        return;
      }

      if (envelope.routeKind === 'push-io-claude') {
        const ioRes = await this.#tryIoGateways('claude', envelope);
        if (ioRes.outcome === 'held') {
          this.#holdDelivery(envelope, ioRes);
          return;
        }
        if (ioRes.outcome === 'delivered') {
          this.store.updateSessionRouteMeta?.(envelope.recipientSessionKey, {
            platform: 'IO (Claude)',
            metaPatch: { ioGateway: true },
          });
          this.#safeComplete(envelope.deliveryId, envelope.leaseId, {
            outcome: 'delivered',
            evidence: ioRes.evidence,
            incrementAttempt: true,
          });
          return;
        }
        if (silent && (ioRes.outcome === 'unsupported' || ioRes.outcome === 'not_found')) {
          this.#deferSilent(envelope, ioRes.reason);
          return;
        }
        if (ioRes.outcome === 'not_found') {
          // If the session moved to Claude Desktop/CLI, fall back to pull-claude-socket (which expires cleanly after 6h if vanished).
          this.#safeComplete(envelope.deliveryId, envelope.leaseId, {
            outcome: 'queued',
            nextRouteKind: 'pull-claude-socket',
            retryAfterMs: 0,
            error: 'IO gateway returned 404; falling back to Claude socket route',
            incrementAttempt: true,
          });
          return;
        }
        this.#retryOrFail(envelope, nextAttempt, ioRes.reason);
        return;
      }

      if (envelope.routeKind === 'push-io-or-claude-socket') {
        const ioRes = this.ioGateways.length > 0
          ? await this.#tryIoGateways('claude', envelope)
          : { outcome: 'not_found' };
        if (ioRes.outcome === 'held') {
          this.#holdDelivery(envelope, ioRes);
          return;
        }
        if (ioRes.outcome === 'delivered') {
          this.store.updateSessionRouteMeta?.(envelope.recipientSessionKey, {
            platform: 'IO (Claude)',
            metaPatch: { ioGateway: true },
          });
          this.#safeComplete(envelope.deliveryId, envelope.leaseId, {
            outcome: 'delivered',
            evidence: ioRes.evidence,
            incrementAttempt: true,
          });
          return;
        }
        if (silent && (ioRes.outcome === 'unsupported' || ioRes.outcome === 'not_found')) {
          this.#deferSilent(envelope, ioRes.reason);
          return;
        }
        if (ioRes.outcome === 'error' && (silent || ioRes.authError || nextAttempt < 3)) {
          // Never misroute on IO gateway auth/permission rejection or silent delivery; on transient
          // unavailability retry twice before falling back to Claude socket.
          this.#retryOrFail(envelope, nextAttempt, ioRes.reason);
          return;
        }
        this.#safeComplete(envelope.deliveryId, envelope.leaseId, {
          outcome: 'queued',
          nextRouteKind: 'pull-claude-socket',
          retryAfterMs: 0,
          error: ioRes.outcome === 'error' ? `IO gateway unavailable (${ioRes.reason}); routed to Claude socket` : null,
        });
        return;
      }

      if (envelope.routeKind === 'push-io-or-opencode') {
        const ioRes = this.ioGateways.length > 0
          ? await this.#tryIoGateways('opencode', envelope)
          : { outcome: 'not_found' };
        if (ioRes.outcome === 'held') {
          this.#holdDelivery(envelope, ioRes);
          return;
        }
        if (ioRes.outcome === 'delivered') {
          this.store.updateSessionRouteMeta?.(envelope.recipientSessionKey, {
            platform: 'IO (OpenCode)',
            metaPatch: { ioGateway: true, confirmedStandaloneOpencode: false },
          });
          this.#safeComplete(envelope.deliveryId, envelope.leaseId, {
            outcome: 'delivered',
            evidence: ioRes.evidence,
            incrementAttempt: true,
          });
          return;
        }
        if (silent && (ioRes.outcome === 'unsupported' || ioRes.outcome === 'not_found')) {
          this.#deferSilent(envelope, ioRes.reason);
          return;
        }
        if (ioRes.outcome === 'error') {
          // IO gateway was configured and unreachable; retry before risking a
          // behind-the-back direct OpenCode call on an IO-owned session.
          this.#retryOrFail(envelope, nextAttempt, ioRes.reason);
          return;
        }
        const ocRes = await this.opencodeSend({
          sessionId: envelope.nativeId,
          deliveryId: envelope.deliveryId,
          messageId: envelope.messageId,
          text: envelope.wakeText,
          serviceFile: this.opencodeServiceFile,
        });
        if (ocRes.status === 'delivered') {
          this.store.updateSessionRouteMeta?.(envelope.recipientSessionKey, {
            platform: 'Standalone OpenCode',
            metaPatch: { confirmedStandaloneOpencode: true, ioGateway: false },
          });
          this.#safeComplete(envelope.deliveryId, envelope.leaseId, {
            outcome: 'delivered',
            evidence: ocRes.evidence,
            incrementAttempt: true,
          });
          return;
        }
        if (ocRes.status === 'failed') {
          this.#safeComplete(envelope.deliveryId, envelope.leaseId, {
            outcome: 'failed',
            error: ocRes.reason,
            incrementAttempt: true,
          });
          return;
        }
        this.#retryOrFail(envelope, nextAttempt, ocRes.reason);
      }
    } catch (err) {
      this.log({ event: 'push.exception', deliveryId: envelope.deliveryId, message: String(err?.message || err) });
      this.#retryOrFail(envelope, nextAttempt, String(err?.message || err));
    }
  }

  #retryOrFail(envelope, nextAttempt, reason) {
    if (nextAttempt >= this.maxAttempts) {
      this.#safeComplete(envelope.deliveryId, envelope.leaseId, {
        outcome: envelope.wake === false ? 'deferred' : 'failed',
        error: reason || (envelope.wake === false
          ? 'Silent delivery parked in Junction inbox after maximum IO gateway retries'
          : 'Delivery failed after maximum push retries'),
        incrementAttempt: true,
      });
      return;
    }
    this.#safeComplete(envelope.deliveryId, envelope.leaseId, {
      outcome: 'queued',
      error: reason,
      retryAfterMs: backoffMs(nextAttempt),
      incrementAttempt: true,
    });
  }
}
