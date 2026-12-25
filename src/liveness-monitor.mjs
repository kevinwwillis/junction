import { existsSync, readFileSync, readlinkSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { inboxOwnerPid, validUnixInbox } from './claude-bindings.mjs';
import { lookupIoGatewaySession } from './io-gateway-client.mjs';
import { inspectOpenCodeSession } from './opencode-client.mjs';
import { DEFAULT_DORMANT_AGE_MS } from './store.mjs';

export const DEFAULT_LIVENESS_INTERVAL_MS = 30 * 60 * 1000; // 30 minutes
export const DEFAULT_INITIAL_DELAY_MS = 15_000;
export const DEFAULT_CLAUDE_OFFLINE_GRACE_MS = 24 * 60 * 60 * 1000; // 24 hours
export const DEFAULT_OPENCODE_PROBE_COOLDOWN_MS = 60_000; // 60 seconds

export function isClaudeProcessInfo({ exe = '', comm = '', cmdline = '' } = {}) {
  const cleanExe = exe.replace(/ \(deleted\)$/, '');
  const lowerExe = cleanExe.toLowerCase();
  if (lowerExe.includes('claude')) return true;
  if (comm.trim().toLowerCase() === 'claude') return true;
  const base = basename(cleanExe).toLowerCase();
  if (base === 'node' || base === 'electron' || base.startsWith('node-')) {
    const argv = cmdline.split('\0').filter(Boolean);
    return argv.some((arg) => arg.toLowerCase().includes('claude'));
  }
  return false;
}

export function defaultIsClaudePidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    const exe = readlinkSync(`/proc/${pid}/exe`);
    let comm = '';
    let cmdline = '';
    try { comm = readFileSync(`/proc/${pid}/comm`, 'utf8'); } catch { /* ignore */ }
    try { cmdline = readFileSync(`/proc/${pid}/cmdline`, 'utf8'); } catch { /* ignore */ }
    return isClaudeProcessInfo({ exe, comm, cmdline });
  } catch {
    return false;
  }
}

function readNonIoClaudeBindings(dbPath) {
  if (!dbPath || !existsSync(dbPath)) return new Map();
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 2000;');
    const rows = db.prepare(
      'SELECT session_id, inbox, transcript, live, updated_at FROM sessions WHERE io_gateway = 0'
    ).all();
    const map = new Map();
    for (const r of rows) {
      map.set(r.session_id, {
        sessionId: r.session_id,
        inbox: r.inbox,
        transcript: r.transcript,
        live: Boolean(r.live),
        updatedAt: r.updated_at,
      });
    }
    return map;
  } catch {
    return new Map();
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

/**
 * Server-side zero-token Tier 1 liveness monitor + 7-day dormant sweep.
 *
 * - Non-IO Claude Code: inspects claude-bindings.db (io_gateway = 0), inbox socket,
 *   /proc/<pid>/exe (guarding against PID reuse), and transcript mtime. Marks
 *   dead/superseded sessions `offline` only after claudeOfflineGraceMs (default 24h).
 * - OpenCode: inspects standalone OpenCode GET /api/session/{id}. Never deregisters
 *   on standalone 404 unless the session was previously confirmed to belong to
 *   Standalone OpenCode (preventing false eviction of IO Prod OpenCode managers).
 * - 7-day dormant sweep: marks silent sessions `dormant` (still registered and
 *   wakeable by direct messages). NEVER auto-deregisters on time.
 */
export class LivenessMonitor {
  constructor(store, {
    claudeBindingsPath = null,
    ioGateways = [],
    opencodeServiceFile = null,
    intervalMs = DEFAULT_LIVENESS_INTERVAL_MS,
    initialDelayMs = DEFAULT_INITIAL_DELAY_MS,
    claudeOfflineGraceMs = DEFAULT_CLAUDE_OFFLINE_GRACE_MS,
    opencodeProbeCooldownMs = DEFAULT_OPENCODE_PROBE_COOLDOWN_MS,
    dormantAgeMs = DEFAULT_DORMANT_AGE_MS,
    inspectOpenCode = inspectOpenCodeSession,
    lookupIoSession = lookupIoGatewaySession,
    isClaudePidAlive = defaultIsClaudePidAlive,
    existsImpl = existsSync,
    statImpl = stat,
    nowImpl = () => Date.now(),
    log = () => {},
  } = {}) {
    this.store = store;
    this.claudeBindingsPath = claudeBindingsPath;
    this.ioGateways = ioGateways;
    this.opencodeServiceFile = opencodeServiceFile;
    this.intervalMs = intervalMs;
    this.initialDelayMs = initialDelayMs;
    this.claudeOfflineGraceMs = claudeOfflineGraceMs;
    this.opencodeProbeCooldownMs = opencodeProbeCooldownMs;
    this.dormantAgeMs = dormantAgeMs;
    this.inspectOpenCode = inspectOpenCode;
    this.lookupIoSession = lookupIoSession;
    this.isClaudePidAlive = isClaudePidAlive;
    this.existsImpl = existsImpl;
    this.statImpl = statImpl;
    this.nowImpl = nowImpl;
    this.log = log;
    this.timer = null;
    this.initialTimer = null;
    this.running = false;
    this.stopping = false;
    this.ticking = false;
    this.probingOpencode = false;
    this.lastOpencodeProbeAt = new Map();
    this.#onChange = () => {
      if (this.running) void this.probeUnclassifiedOpenCode();
    };
  }

  #onChange;

  start() {
    if (this.running) return;
    this.stopping = false;
    this.running = true;
    this.store.events.on('change', this.#onChange);
    if (this.initialDelayMs > 0) {
      this.initialTimer = setTimeout(() => { void this.tick(); }, this.initialDelayMs);
      this.initialTimer.unref?.();
    }
    if (this.intervalMs > 0) {
      this.timer = setInterval(() => { void this.tick(); }, this.intervalMs);
      this.timer.unref?.();
    }
  }

  async stop() {
    this.stopping = true;
    this.running = false;
    this.store.events.off('change', this.#onChange);
    if (this.initialTimer) {
      clearTimeout(this.initialTimer);
      this.initialTimer = null;
    }
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    while (this.ticking || this.probingOpencode) {
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  #applyReportsChunked(reports, nowMs) {
    const totals = { checked: 0, deregistered: 0, markedOffline: 0, revived: 0, updated: 0 };
    for (let i = 0; i < reports.length; i += 200) {
      const res = this.store.applyLivenessReport(reports.slice(i, i + 200), { nowMs });
      totals.checked += res.checked;
      totals.deregistered += res.deregistered;
      totals.markedOffline += res.markedOffline;
      totals.revived += res.revived;
      totals.updated += res.updated;
    }
    return totals;
  }

  async probeUnclassifiedOpenCode() {
    if (this.probingOpencode) return;
    this.probingOpencode = true;
    try {
      const nowMs = this.nowImpl();
      const sessions = this.store.listSessionsForLiveness({ vendor: 'opencode' })
        .filter((s) => s.platform === 'OpenCode' && s.meta?.confirmedStandaloneOpencode !== true && s.meta?.ioGateway !== true)
        .filter((s) => (nowMs - (this.lastOpencodeProbeAt.get(s.sessionKey) || 0)) >= this.opencodeProbeCooldownMs);
      if (sessions.length === 0) return;
      const reports = [];
      for (const s of sessions) {
        if (this.stopping) break;
        this.lastOpencodeProbeAt.set(s.sessionKey, this.nowImpl());
        const report = await this.#checkOneOpenCode(s);
        if (report) reports.push(report);
      }
      if (reports.length > 0) {
        this.#applyReportsChunked(reports, this.nowImpl());
      }
    } catch {
      // Non-fatal; periodic tick will retry.
    } finally {
      this.probingOpencode = false;
    }
  }

  async #checkOneOpenCode(session) {
    const res = await this.inspectOpenCode({
      sessionId: session.nativeId,
      serviceFile: this.opencodeServiceFile,
    });
    if (res.status === 'alive') {
      return {
        sessionKey: session.sessionKey,
        outcome: 'alive',
        ...(res.updatedAt ? { activityAt: res.updatedAt } : {}),
        ...(res.title ? { sessionTitle: res.title } : {}),
        platform: 'Standalone OpenCode',
        metaPatch: { confirmedStandaloneOpencode: true, ioGateway: false },
      };
    }
    if (res.status === 'not_found') {
      if (session.meta?.confirmedStandaloneOpencode === true) {
        // Confirmed standalone OpenCode session no longer exists on standalone server -> deregister.
        return { sessionKey: session.sessionKey, outcome: 'not_found' };
      }
      if (this.ioGateways.length > 0 && session.platform === 'OpenCode') {
        // Standalone OpenCode doesn't own it and IO Prod is configured -> classify as IO (OpenCode), never evict.
        return {
          sessionKey: session.sessionKey,
          outcome: 'alive',
          platform: 'IO (OpenCode)',
          metaPatch: { ioGateway: true },
        };
      }
    }
    return null;
  }

  async #checkNonIoClaude(nowMs) {
    const sessions = this.store.listSessionsForLiveness({ vendor: 'claude-code' })
      .filter((s) => s.meta?.ioGateway !== true);
    if (sessions.length === 0) return [];

    const bindings = readNonIoClaudeBindings(this.claudeBindingsPath);
    if (bindings.size === 0) return [];

    const reports = [];
    for (const s of sessions) {
      const b = bindings.get(s.nativeId);
      if (!b) continue;

      let transcriptMtimeMs = null;
      if (b.transcript) {
        transcriptMtimeMs = await this.statImpl(b.transcript).then((st) => st.mtimeMs).catch(() => null);
      }

      const ownerPid = inboxOwnerPid(b.inbox);
      const alive = b.live
        && validUnixInbox(b.inbox)
        && this.existsImpl(b.inbox)
        && this.isClaudePidAlive(ownerPid);

      if (alive) {
        const aliveActivityMs = Math.max(
          transcriptMtimeMs || 0,
          Number.isFinite(b.updatedAt) ? b.updatedAt * 1000 : 0
        );
        reports.push({
          sessionKey: s.sessionKey,
          outcome: 'alive',
          ...(aliveActivityMs > 0 ? { activityAt: new Date(aliveActivityMs).toISOString() } : {}),
        });
      } else {
        const lastEvidenceMs = Math.max(
          Number.isFinite(b.updatedAt) ? b.updatedAt * 1000 : 0,
          transcriptMtimeMs || 0,
          Date.parse(s.lastSeenAt) || 0
        );
        if (lastEvidenceMs > 0 && (nowMs - lastEvidenceMs) >= this.claudeOfflineGraceMs) {
          reports.push({ sessionKey: s.sessionKey, outcome: 'offline' });
        }
      }
    }
    return reports;
  }

  async #checkIoHostedSessions() {
    if (!Array.isArray(this.ioGateways) || this.ioGateways.length === 0 || typeof this.lookupIoSession !== 'function') {
      return [];
    }
    const candidates = [
      ...this.store.listSessionsForLiveness({ vendor: 'antigravity' })
        .filter((s) => s.handle && (s.status === 'active' || s.status === 'dormant') && s.meta?.ioGateway !== true)
        .map((s) => ({ session: s, lane: 'antigravity', platform: 'IO (Antigravity)' })),
      ...this.store.listSessionsForLiveness({ vendor: 'codex' })
        .filter((s) => s.handle && (s.status === 'active' || s.status === 'dormant') && s.meta?.ioGateway !== true)
        .map((s) => ({ session: s, lane: 'codex', platform: 'IO (Codex)' })),
    ];
    if (candidates.length === 0) return [];

    const reports = [];
    for (const { session, lane, platform } of candidates) {
      if (this.stopping) break;
      for (const gw of this.ioGateways) {
        if (!gw || (!gw.url && !gw.socketPath)) continue;
        let res = null;
        try {
          res = await this.lookupIoSession({
            gatewayUrl: gw.url ?? null,
            socketPath: gw.socketPath ?? null,
            tokenFile: gw.tokenFile ?? null,
            lane,
            nativeId: session.nativeId,
          });
        } catch {
          res = null;
        }
        if (res?.status === 'found' && !res.ephemeral) {
          reports.push({
            sessionKey: session.sessionKey,
            outcome: 'alive',
            platform,
            ...(res.title ? { sessionTitle: res.title } : {}),
            metaPatch: {
              ioGateway: true,
              ...(res.chatId ? { ioChatId: res.chatId } : {}),
              ...(lane === 'codex' ? { codexApp: false } : {}),
            },
          });
          break;
        }
      }
    }
    return reports;
  }

  async tick() {
    if (this.ticking) return null;
    this.ticking = true;
    try {
      const nowMs = this.nowImpl();
      const reports = [];

      const claudeReports = await this.#checkNonIoClaude(nowMs);
      reports.push(...claudeReports);

      const ioReports = await this.#checkIoHostedSessions();
      reports.push(...ioReports);

      const ocSessions = this.store.listSessionsForLiveness({ vendor: 'opencode' });
      for (const s of ocSessions) {
        if (this.stopping) break;
        const report = await this.#checkOneOpenCode(s);
        if (report) reports.push(report);
      }

      const livenessSummary = reports.length > 0
        ? this.#applyReportsChunked(reports, nowMs)
        : { checked: 0, deregistered: 0, markedOffline: 0, revived: 0, updated: 0 };
      const dormantSummary = this.store.sweepDormant({ dormantAfterMs: this.dormantAgeMs, nowMs });

      const result = { ...livenessSummary, ...dormantSummary };
      if (result.deregistered || result.markedOffline || result.revived || result.updated || result.markedDormant) {
        this.log({ event: 'liveness.tick', ...result });
      }
      return result;
    } catch (err) {
      this.log({ event: 'liveness.error', message: String(err?.message || err) });
      return null;
    } finally {
      this.ticking = false;
    }
  }
}
