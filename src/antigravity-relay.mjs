import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, openSync, readFileSync, readlinkSync, unlinkSync, writeSync, closeSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { basename, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { defaultStateDir, ensurePrivateDir } from './config.mjs';
import { isIoGatewayEnv } from './mcp-server.mjs';

const execFileAsync = promisify(execFile);

export const AGY_MAX_SENDS = 2;
export const AGY_TOOLS_SETTLE_S = 5.0;
export const AGY_TOOLS_WAIT_S = 60.0;
export const AGY_QUIET_S = 60.0;
export const AGY_CONFIRM_WAIT_MS = 8000;
export const AGY_LIVENESS_INTERVAL_MS = 30 * 60 * 1000; // 30 minutes
export const AGY_INITIAL_LIVENESS_DELAY_MS = 15_000;

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function antigravityStateDir(stateDir = defaultStateDir()) {
  return ensurePrivateDir(join(stateDir, 'antigravity'));
}

export function findAntigravityEnginePid(startPid = process.ppid) {
  let pid = startPid;
  const seen = new Set();
  while (pid > 1 && !seen.has(pid)) {
    seen.add(pid);
    try {
      const exe = readlinkSync(`/proc/${pid}/exe`).replace(/ \(deleted\)$/, '');
      const name = basename(exe);
      if (name === 'agy' || name.startsWith('language_server')) {
        return pid;
      }
    } catch {
      // parent may still be readable
    }
    try {
      const statText = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const afterComm = statText.slice(statText.lastIndexOf(')') + 2);
      const ppid = Number.parseInt(afterComm.split(' ')[1], 10);
      if (!Number.isFinite(ppid) || ppid <= 1) break;
      pid = ppid;
    } catch {
      break;
    }
  }
  return null;
}

/**
 * Acquire a single-instance PID lockfile per Antigravity engine + scope so
 * overlapping sidecar restarts or duplicate `agy` daemons do not race.
 */
export function acquireRelayLock(stateFolder, enginePid, scopedChatId = null) {
  ensurePrivateDir(stateFolder);
  const scope = scopedChatId ? scopedChatId.slice(0, 18) : 'all';
  const lockPath = join(stateFolder, `relay-${enginePid}-${scope}.lock`);

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      writeSync(fd, `${process.pid}\n`);
      closeSync(fd);
      return {
        lockPath,
        release() {
          try {
            const owner = Number.parseInt(readFileSync(lockPath, 'utf8').trim(), 10);
            if (owner === process.pid) unlinkSync(lockPath);
          } catch {
            // already removed
          }
        },
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      let existingPid = null;
      try {
        existingPid = Number.parseInt(readFileSync(lockPath, 'utf8').trim(), 10);
      } catch {
        existingPid = null;
      }
      if (existingPid && existsSync(`/proc/${existingPid}`)) {
        return null; // live relay already owns this engine + scope
      }
      try { unlinkSync(lockPath); } catch { /* raced */ }
    }
  }
  return null;
}

export class AntigravityLocalStore {
  constructor(folder = antigravityStateDir()) {
    ensurePrivateDir(folder);
    this.folder = folder;
    this.db = new DatabaseSync(join(folder, 'state.db'));
    // busy_timeout MUST precede journal_mode = WAL so concurrent MCP + relay openers wait cleanly.
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;

      CREATE TABLE IF NOT EXISTS servers (
        pid INTEGER PRIMARY KEY,
        engine INTEGER NOT NULL,
        started_at REAL NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sends (
        delivery_id TEXT PRIMARY KEY,
        digest TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        sent_at REAL NOT NULL
      );
    `);
  }

  close() {
    this.db.close();
  }

  markMcpServing(enginePid, mcpPid = process.pid) {
    if (!enginePid) return;
    const now = Date.now() / 1000;
    for (const row of this.db.prepare('SELECT pid FROM servers').all()) {
      if (!existsSync(`/proc/${row.pid}`)) {
        this.db.prepare('DELETE FROM servers WHERE pid = ?').run(row.pid);
      }
    }
    this.db.prepare('INSERT OR REPLACE INTO servers(pid, engine, started_at) VALUES(?, ?, ?)')
      .run(mcpPid, enginePid, now);
  }

  toolsSettled(enginePid, settleSec = AGY_TOOLS_SETTLE_S) {
    if (!enginePid) return true;
    const cutoff = Date.now() / 1000 - settleSec;
    const rows = this.db.prepare('SELECT pid FROM servers WHERE engine = ? AND started_at <= ?')
      .all(enginePid, cutoff);
    return rows.some((r) => existsSync(`/proc/${r.pid}`));
  }

  getSend(deliveryId) {
    return this.db.prepare('SELECT * FROM sends WHERE delivery_id = ?').get(deliveryId) || null;
  }

  reserveSend(deliveryId, digest, attempt) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare('SELECT attempt FROM sends WHERE delivery_id = ?').get(deliveryId);
      if ((row ? row.attempt : 0) !== attempt - 1) {
        this.db.exec('ROLLBACK');
        return false;
      }
      this.db.prepare(
        'INSERT OR REPLACE INTO sends(delivery_id, digest, attempt, sent_at) VALUES(?, ?, ?, ?)'
      ).run(deliveryId, digest, attempt, Date.now() / 1000);
      this.db.exec('COMMIT');
      return true;
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* preserve original error */ }
      throw err;
    }
  }
}

export class AgentApiClient {
  constructor({ exe, env = process.env, fetchImpl = fetch }) {
    if (!env.ANTIGRAVITY_LS_ADDRESS || !env.ANTIGRAVITY_CSRF_TOKEN) {
      throw new Error('ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN are required (run as a sidecar or agent daemon)');
    }
    this.exe = exe;
    this.env = { ...env };
    this.fetchImpl = fetchImpl;
  }

  async #run(args, timeoutMs = 10_000) {
    try {
      const { stdout } = await execFileAsync(this.exe, ['agentapi', ...args], {
        env: this.env,
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
      });
      const parsed = JSON.parse(stdout);
      if (!parsed || parsed.error) return null;
      return parsed.response ?? null;
    } catch {
      return null;
    }
  }

  async getRootConversationId(chatId) {
    const res = await this.#run(['get-conversation-metadata', chatId]);
    return res?.conversationMetadata?.metadata?.rootConversationId ?? null;
  }

  async sendMessage(chatId, text, title = 'Junction') {
    await this.#run(['send-message', `--title=${title}`, chatId, text]);
  }

  /**
   * Zero-token read-only check against Antigravity's ConversationService/GetConversation.
   * Returns { status: 'alive', sessionTitle, activityAt } | { status: 'archived' } | { status: 'not_found' } | { status: 'error' }.
   */
  async getConversationInfo(chatId, timeoutMs = 10_000) {
    try {
      const res = await this.fetchImpl(
        `http://${this.env.ANTIGRAVITY_LS_ADDRESS}/product.v1.ConversationService/GetConversation`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'connect-protocol-version': '1',
            'x-antigravity-csrf-token': this.env.ANTIGRAVITY_CSRF_TOKEN,
          },
          body: JSON.stringify({ conversationId: chatId }),
          signal: AbortSignal.timeout(timeoutMs),
        }
      );
      let body = null;
      try {
        body = await res.json();
      } catch {
        body = null;
      }
      if (body?.code === 'not_found') {
        return { status: 'not_found' };
      }
      if (!res.ok) {
        return { status: 'error' };
      }
      const conv = body?.conversation ?? body;
      if (!conv || conv.id !== chatId) {
        return { status: 'error' };
      }
      if (conv.annotations?.archived === true) {
        return { status: 'archived' };
      }
      const rawTitle = (typeof conv.annotations?.title === 'string' && conv.annotations.title.trim())
        ? conv.annotations.title.trim()
        : (typeof conv.state?.summary === 'string' && conv.state.summary.trim() ? conv.state.summary.trim() : null);
      const rawUpdate = typeof conv.state?.updateTime === 'string' && Number.isFinite(Date.parse(conv.state.updateTime))
        ? new Date(Date.parse(conv.state.updateTime)).toISOString()
        : null;
      return {
        status: 'alive',
        sessionTitle: rawTitle,
        activityAt: rawUpdate,
      };
    } catch {
      return { status: 'error' };
    }
  }
}

async function safeReadJsonAsync(filePath) {
  try {
    const v = JSON.parse(await readFile(filePath, 'utf8'));
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

/**
 * Asynchronously inspect Antigravity's local conversation records for delivery receipt.
 * Matches exact structured SYSTEM_MESSAGE lines in transcript_full.jsonl.
 * Returns 'taken-in' | 'queued' | null.
 */
export async function inspectAntigravityOutcome(recordsDir, chatId, payload) {
  if (!recordsDir || !isAbsolute(recordsDir) || basename(recordsDir) !== chatId) {
    return null;
  }
  const sysDir = join(recordsDir, '.system_generated');
  const messagesDir = join(sysDir, 'messages');
  const readMap = await safeReadJsonAsync(join(messagesDir, 'read.json'));
  const marker = payload.split('\n', 1)[0];
  let queued = false;

  try {
    const files = await readdir(messagesDir);
    for (const file of files) {
      if (!file.endsWith('.json') || file === 'read.json') continue;
      const m = await safeReadJsonAsync(join(messagesDir, file));
      const senderOk = m.sender === 'system' || m.sender === chatId;
      const contentOk = m.content === payload || (typeof m.content === 'string' && m.content.startsWith(marker));
      if (m.recipient === chatId && senderOk && contentOk) {
        if (readMap[m.id] === true) return 'taken-in';
        queued = true;
      }
    }
  } catch {
    // messages dir may not exist yet
  }

  const transcriptPath = join(sysDir, 'logs', 'transcript_full.jsonl');
  const structuredRe = new RegExp(
    `^\\[Message\\] timestamp=\\S+ sender=(?:system|${escapeRegex(chatId)}) priority=\\S+ content=${escapeRegex(marker)}`,
    'm'
  );
  try {
    const content = await readFile(transcriptPath, 'utf8');
    for (const line of content.split('\n')) {
      if (!line.includes('"SYSTEM_MESSAGE"') || !line.includes(marker)) continue;
      let r;
      try { r = JSON.parse(line); } catch { continue; }
      if (
        r?.type === 'SYSTEM_MESSAGE'
        && r?.source === 'SYSTEM'
        && typeof r?.content === 'string'
        && structuredRe.test(r.content)
      ) {
        return 'taken-in';
      }
    }
  } catch {
    // transcript may not exist yet
  }

  return queued ? 'queued' : null;
}

export async function deliverToAntigravity(envelope, api, localStore, {
  confirmWaitMs = AGY_CONFIRM_WAIT_MS,
  quietSec = AGY_QUIET_S,
  maxSends = AGY_MAX_SENDS,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
} = {}) {
  const chatId = envelope.nativeId;
  const recordsDir = envelope.meta?.recordsDir || null;
  const payload = envelope.wakeText;
  const digest = createHash('sha256').update(payload).digest('hex');

  if (!recordsDir || !isAbsolute(recordsDir) || basename(recordsDir) !== chatId) {
    return { outcome: 'failed', error: 'Missing verified Antigravity recordsDir for receipt verification' };
  }

  const prior = localStore.getSend(envelope.deliveryId);
  const holdState = prior ? 'sent' : 'queued';

  if (prior && prior.digest !== digest) {
    return { outcome: 'failed', error: 'Wake payload changed after an Antigravity send' };
  }

  const existing = await inspectAntigravityOutcome(recordsDir, chatId, payload);
  if (existing === 'taken-in') {
    return { outcome: 'delivered', evidence: { source: 'antigravity-records', chatId } };
  }
  if (existing === 'queued') {
    return { outcome: 'sent', retryAfterMs: 3000, error: 'Antigravity holds message; waiting for chat to read it' };
  }

  let attempt = 1;
  if (prior) {
    const elapsed = Date.now() / 1000 - prior.sent_at;
    if (elapsed < quietSec) {
      return { outcome: 'sent', retryAfterMs: 3000, error: 'Antigravity has not recorded message yet; not resending' };
    }
    if (prior.attempt >= maxSends) {
      return { outcome: 'failed', error: `Antigravity recorded no message after ${maxSends} sends` };
    }
    attempt = prior.attempt + 1;
  }

  // `agentapi send-message` exits 0 for nonexistent chats, so verify via get-conversation-metadata first.
  const rootId = await api.getRootConversationId(chatId);
  if (rootId !== chatId) {
    return { outcome: holdState, retryAfterMs: 10_000, error: 'Chat not currently available in this Antigravity process' };
  }

  if (!localStore.reserveSend(envelope.deliveryId, digest, attempt)) {
    return { outcome: 'sent', retryAfterMs: 3000, error: 'Another relay reserved this send' };
  }

  await api.sendMessage(chatId, payload, `Junction: ${envelope.senderHandle}`);

  const readJsonPath = join(recordsDir, '.system_generated', 'messages', 'read.json');
  const transcriptPath = join(recordsDir, '.system_generated', 'logs', 'transcript_full.jsonl');
  let lastSig = null;

  const deadline = Date.now() + confirmWaitMs;
  while (Date.now() < deadline) {
    const sig = await Promise.all([
      stat(readJsonPath).then((s) => `${s.size}:${s.mtimeMs}`).catch(() => ''),
      stat(transcriptPath).then((s) => `${s.size}:${s.mtimeMs}`).catch(() => ''),
    ]).then(([a, b]) => `${a}|${b}`);

    if (sig !== lastSig) {
      lastSig = sig;
      const check = await inspectAntigravityOutcome(recordsDir, chatId, payload);
      if (check === 'taken-in') {
        return { outcome: 'delivered', evidence: { source: 'antigravity-records', chatId }, incrementAttempt: true };
      }
    }
    await sleep(250);
  }

  const finalCheck = await inspectAntigravityOutcome(recordsDir, chatId, payload);
  return {
    outcome: finalCheck === 'taken-in' ? 'delivered' : 'sent',
    ...(finalCheck === 'taken-in'
      ? { evidence: { source: 'antigravity-records', chatId } }
      : { retryAfterMs: 3000, error: 'Sent via agentapi; waiting for Antigravity chat to read it' }),
    incrementAttempt: true,
  };
}

export class AntigravityRelayRunner {
  constructor({
    junctionUrl,
    token,
    api,
    localStore,
    enginePid,
    appDataDir = null,
    scopedChatId = null, // non-null for `agy` per-session daemon; null for Desktop App global sidecar
    pollIntervalMs = 2000,
    livenessIntervalMs = AGY_LIVENESS_INTERVAL_MS,
    initialLivenessDelayMs = AGY_INITIAL_LIVENESS_DELAY_MS,
    toolsSettleSec = AGY_TOOLS_SETTLE_S,
    toolsWaitSec = AGY_TOOLS_WAIT_S,
    fetchImpl = fetch,
    deliverImpl = deliverToAntigravity,
    log = () => {},
  }) {
    this.junctionUrl = junctionUrl.replace(/\/+$/, '');
    this.token = token;
    this.api = api;
    this.localStore = localStore;
    this.enginePid = enginePid;
    this.appDataDir = appDataDir;
    this.scopedChatId = scopedChatId;
    this.pollIntervalMs = pollIntervalMs;
    this.livenessIntervalMs = livenessIntervalMs;
    this.initialLivenessDelayMs = initialLivenessDelayMs;
    this.toolsSettleSec = toolsSettleSec;
    this.toolsWaitSec = toolsWaitSec;
    this.fetchImpl = fetchImpl;
    this.deliverImpl = deliverImpl;
    this.log = log;
    this.owner = `antigravity-relay-${process.pid}-${randomUUID().slice(0, 8)}`;
    this.startedAt = Date.now() / 1000;
    this.timer = null;
    this.livenessTimer = null;
    this.initialLivenessTimer = null;
    this.busy = false;
    this.livenessBusy = false;
  }

  readyToDeliver() {
    if (this.scopedChatId) return true;
    if (this.localStore.toolsSettled(this.enginePid, this.toolsSettleSec)) return true;
    return (Date.now() / 1000 - this.startedAt) >= this.toolsWaitSec;
  }

  async tick() {
    if (this.busy) return;
    if (!this.readyToDeliver()) return;
    this.busy = true;
    try {
      // Claim 1 delivery at a time with a 60s lease, filtered server-side by scopedChatId or appDataDir
      // so the Desktop App sidecar never claims or starves `agy` CLI deliveries.
      const claimBody = {
        routeKinds: ['pull-antigravity'],
        owner: this.owner,
        limit: 1,
        leaseMs: 60_000,
        includeSent: true,
        ...(this.scopedChatId ? { nativeIds: [this.scopedChatId] } : {}),
        ...(!this.scopedChatId && this.appDataDir ? { appDataDir: this.appDataDir } : {}),
      };
      const res = await this.fetchImpl(`${this.junctionUrl}/api/deliveries/claim`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.token}`,
        },
        body: JSON.stringify(claimBody),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) return;
      const { deliveries } = await res.json();
      for (const envelope of deliveries || []) {
        let result;
        try {
          result = await this.deliverImpl(envelope, this.api, this.localStore);
        } catch (err) {
          result = {
            outcome: envelope.previousState === 'sent' ? 'sent' : 'queued',
            retryAfterMs: 5000,
            error: String(err?.message || err),
          };
        }
        await this.#complete(envelope, result);
      }
    } catch {
      // Junction may be temporarily offline; retry on next poll tick.
    } finally {
      this.busy = false;
    }
  }

  async #complete(envelope, result) {
    const res = await this.fetchImpl(`${this.junctionUrl}/api/deliveries/complete`, {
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
    if (res && !res.ok) {
      this.log({ event: 'antigravity.complete_failed', deliveryId: envelope.deliveryId, status: res.status });
    }
  }

  async runLivenessCheck() {
    // Only the global Desktop App sidecar with a known appDataDir checks Antigravity chats,
    // strictly scoped to its own appDataDir so it never inspects or evicts agy CLI sessions.
    if (this.livenessBusy || this.scopedChatId || !this.appDataDir || typeof this.api?.getConversationInfo !== 'function') {
      return null;
    }
    this.livenessBusy = true;
    try {
      const listRes = await this.fetchImpl(
        `${this.junctionUrl}/api/liveness/antigravity?appDataDir=${encodeURIComponent(this.appDataDir)}`,
        {
          method: 'GET',
          headers: { authorization: `Bearer ${this.token}` },
          signal: AbortSignal.timeout(10_000),
        }
      );
      if (!listRes.ok) return null;
      const { sessions } = await listRes.json();
      if (!Array.isArray(sessions) || sessions.length === 0) return { checked: 0, reported: 0 };

      const reports = [];
      for (const s of sessions) {
        const info = await this.api.getConversationInfo(s.nativeId);
        if (!info || info.status === 'error') continue;
        if (info.status === 'not_found' || info.status === 'archived') {
          reports.push({ sessionKey: s.sessionKey, outcome: info.status });
        } else if (info.status === 'alive') {
          reports.push({
            sessionKey: s.sessionKey,
            outcome: 'alive',
            ...(info.activityAt ? { activityAt: info.activityAt } : {}),
            ...(info.sessionTitle ? { sessionTitle: info.sessionTitle } : {}),
          });
        }
      }

      if (reports.length === 0) return { checked: sessions.length, reported: 0 };

      const totals = { checked: 0, deregistered: 0, markedOffline: 0, revived: 0, updated: 0 };
      for (let i = 0; i < reports.length; i += 200) {
        const reportRes = await this.fetchImpl(`${this.junctionUrl}/api/liveness/report`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${this.token}`,
          },
          body: JSON.stringify({ reports: reports.slice(i, i + 200) }),
          signal: AbortSignal.timeout(10_000),
        });
        if (!reportRes.ok) {
          this.log({ event: 'antigravity.liveness_report_failed', status: reportRes.status });
          return null;
        }
        const chunkSummary = await reportRes.json();
        totals.checked += chunkSummary.checked || 0;
        totals.deregistered += chunkSummary.deregistered || 0;
        totals.markedOffline += chunkSummary.markedOffline || 0;
        totals.revived += chunkSummary.revived || 0;
        totals.updated += chunkSummary.updated || 0;
      }
      return totals;
    } catch {
      return null;
    } finally {
      this.livenessBusy = false;
    }
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.tick(); }, this.pollIntervalMs);
    void this.tick();
    if (!this.scopedChatId && this.appDataDir && this.livenessIntervalMs > 0) {
      this.initialLivenessTimer = setTimeout(() => { void this.runLivenessCheck(); }, this.initialLivenessDelayMs);
      this.initialLivenessTimer.unref?.();
      this.livenessTimer = setInterval(() => { void this.runLivenessCheck(); }, this.livenessIntervalMs);
      this.livenessTimer.unref?.();
    }
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.initialLivenessTimer) {
      clearTimeout(this.initialLivenessTimer);
      this.initialLivenessTimer = null;
    }
    if (this.livenessTimer) {
      clearInterval(this.livenessTimer);
      this.livenessTimer = null;
    }
  }
}

export function buildAgyPreInvocationHookOutput(event, { relayBinary, env = process.env } = {}) {
  if (isIoGatewayEnv(env)) return {};
  const chatId = event?.conversationId;
  if (event?.invocationNum !== 0 || typeof chatId !== 'string' || !chatId) return {};
  const appDataDir = event?.appDataDir || env.ANTIGRAVITY_APP_DATA_DIR || '';
  if (!appDataDir.includes('antigravity-cli')) return {};
  const bin = relayBinary || 'junction-antigravity-relay';
  const text = `If this agy CLI session is registered on Junction and needs background wake delivery, start its relay once with run_command: "${bin}" (IsDaemon: true, BypassSandbox: true).`;
  return { injectSteps: [{ systemMessage: { systemMessage: text } }] };
}
