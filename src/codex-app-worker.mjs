import { createHash, randomUUID } from 'node:crypto';
import {
  accessSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { defaultStateDir, ensurePrivateDir } from './config.mjs';

const DEFAULT_LINUX_CHATGPT_RESOURCES = '/usr/lib/chatgpt/resources';
const BRIDGE_REL_PATH = join('plugins', 'openai-bundled', 'plugins', 'codex-app-tools', 'server.mjs');
const THREAD_NOT_FOUND_RE = /thread\b[^\n]*\bnot found|not found|unknown thread|does not exist/i;

function isOwnedUnixSocket(p) {
  if (typeof p !== 'string' || !isAbsolute(p)) return false;
  try {
    const st = statSync(p);
    if (!st.isSocket()) return false;
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return false;
    return true;
  } catch {
    return false;
  }
}

function isRegularFile(p) {
  if (typeof p !== 'string' || !isAbsolute(p)) return false;
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function isExecutableFile(p) {
  if (!isRegularFile(p)) return false;
  try {
    accessSync(p, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function codexAppStateDir(stateDir = defaultStateDir()) {
  return ensurePrivateDir(join(stateDir, 'codex-app'));
}

/**
 * Resolves the owning OpenAI Codex Desktop (`codex-app-tools`) MCP bridge
 * from environment variables passed into `junction-mcp.mjs`.
 */
export function resolveCodexAppBridge(env = process.env) {
  const pipePath = typeof env?.CODEX_APP_TOOLS_PIPE_PATH === 'string'
    ? env.CODEX_APP_TOOLS_PIPE_PATH.trim()
    : '';
  if (!pipePath || !isOwnedUnixSocket(pipePath)) return null;

  const hostId = typeof env?.CODEX_APP_TOOLS_CALLER_HOST_ID === 'string' && env.CODEX_APP_TOOLS_CALLER_HOST_ID.trim()
    ? env.CODEX_APP_TOOLS_CALLER_HOST_ID.trim()
    : 'local';
  if (hostId !== 'local') return null;

  const bridgeCandidates = [];
  if (typeof env?.CODEX_APP_BRIDGE_PATH === 'string' && env.CODEX_APP_BRIDGE_PATH.trim()) {
    bridgeCandidates.push(env.CODEX_APP_BRIDGE_PATH.trim());
  }
  if (typeof env?.CODEX_ELECTRON_RESOURCES_PATH === 'string' && env.CODEX_ELECTRON_RESOURCES_PATH.trim()) {
    bridgeCandidates.push(join(env.CODEX_ELECTRON_RESOURCES_PATH.trim(), BRIDGE_REL_PATH));
  }
  if (typeof env?.CODEX_APP_RUNTIME_CLI_PATH === 'string' && env.CODEX_APP_RUNTIME_CLI_PATH.trim()) {
    bridgeCandidates.push(join(dirname(env.CODEX_APP_RUNTIME_CLI_PATH.trim()), BRIDGE_REL_PATH));
  }
  bridgeCandidates.push(join(DEFAULT_LINUX_CHATGPT_RESOURCES, BRIDGE_REL_PATH));

  const bridgePath = bridgeCandidates.find(isRegularFile) || null;
  if (!bridgePath) return null;

  const envNode = typeof env?.CODEX_MCP_NODE_PATH === 'string' ? env.CODEX_MCP_NODE_PATH.trim() : '';
  const nodePath = envNode && isExecutableFile(envNode) ? envNode : process.execPath;

  return { pipePath, nodePath, bridgePath, hostId };
}

/**
 * Single-instance lock per Codex Desktop `CODEX_APP_TOOLS_PIPE_PATH` so
 * multiple MCP children spawned by the same Desktop app never race.
 */
export function acquireCodexAppLock(stateFolder, pipePath) {
  ensurePrivateDir(stateFolder);
  const key = createHash('sha256').update(pipePath).digest('hex').slice(0, 16);
  const lockPath = join(stateFolder, `worker-${key}.lock`);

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
        return null;
      }
      try { unlinkSync(lockPath); } catch { /* raced */ }
    }
  }
  return null;
}

/**
 * Conservative local admission journal for Codex Desktop sends.
 * Because `send_message_to_thread` is not idempotent, a send is reserved before
 * dispatch and reconciled via `read_thread` rather than blindly repeated.
 */
export class CodexAppJournal {
  constructor(folder = codexAppStateDir()) {
    ensurePrivateDir(folder);
    this.folder = folder;
    this.db = new DatabaseSync(join(folder, 'state.db'));
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;

      CREATE TABLE IF NOT EXISTS admissions (
        delivery_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        digest TEXT NOT NULL,
        state TEXT NOT NULL,
        evidence TEXT,
        updated_at REAL NOT NULL
      );
    `);
  }

  close() {
    this.db.close();
  }

  lookup(deliveryId, threadId, digest) {
    const row = this.db.prepare('SELECT thread_id, digest, state FROM admissions WHERE delivery_id = ?').get(deliveryId);
    if (!row || row.thread_id !== threadId || row.digest !== digest) return null;
    return row.state;
  }

  reserve(deliveryId, threadId, digest) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare('SELECT thread_id, digest, state FROM admissions WHERE delivery_id = ?').get(deliveryId);
      if (row) {
        this.db.exec('ROLLBACK');
        if (row.thread_id !== threadId || row.digest !== digest) {
          throw new Error(`Codex Desktop journal conflict for delivery ${deliveryId}`);
        }
        return { winner: false, state: row.state };
      }
      this.db.prepare(
        'INSERT INTO admissions(delivery_id, thread_id, digest, state, evidence, updated_at) VALUES(?, ?, ?, ?, NULL, ?)'
      ).run(deliveryId, threadId, digest, 'reserved', Date.now() / 1000);
      this.db.exec('COMMIT');
      return { winner: true, state: 'reserved' };
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* preserve original error */ }
      throw err;
    }
  }

  confirm(deliveryId, evidence = {}) {
    this.db.prepare(
      'UPDATE admissions SET state = ?, evidence = ?, updated_at = ? WHERE delivery_id = ?'
    ).run('admitted', JSON.stringify(evidence), Date.now() / 1000, deliveryId);
  }
}

/**
 * Matches only a complete native `codex_app/send_message_to_thread` output
 * envelope on the bound local Codex thread (never an assistant quotation).
 */
export function findCodexAppReceipt(page, threadId, payload) {
  const thread = page?.thread;
  if (
    page?.schemaVersion !== 1
    || thread?.id !== threadId
    || thread?.kind !== 'codex'
    || thread?.hostId !== 'local'
  ) {
    throw new Error('Codex Desktop receipt came from an unexpected or unsupported thread');
  }
  const expected = `<codex_delegation>\n  <source_thread_id>${threadId}</source_thread_id>\n  <input>${payload}</input>\n</codex_delegation>`;
  for (const turn of page.turns || []) {
    for (const item of turn.items || []) {
      const output = item?.output;
      if (
        item?.type === 'functionCallOutput'
        && item?.name === 'send_message_to_thread'
        && item?.namespace === 'codex_app'
        && output && typeof output === 'object'
        && output.truncated === false
        && output.text === expected
        && turn.id && item.id
      ) {
        return { source: 'codex-app-receipt', turnId: turn.id, itemId: item.id, threadId };
      }
    }
  }
  return null;
}

function parseJsonToolResult(result, op) {
  const text = (result?.content || [])
    .filter((b) => b?.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('')
    .trim();
  if (result?.isError) {
    const detail = text ? `: ${text.slice(0, 300)}` : '';
    const err = new Error(`Codex Desktop ${op} returned an error${detail}`);
    err.toolErrorText = text;
    throw err;
  }
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('non-object');
    }
    return parsed;
  } catch {
    throw new Error(`Codex Desktop ${op} returned unrecognized JSON`);
  }
}

function remainingBudgetMs(deadline, capMs) {
  const left = deadline - Date.now();
  if (left <= 0) {
    throw new Error('Codex Desktop delivery exceeded overall timeout budget');
  }
  return Math.min(capMs, left);
}

async function withTimeout(promise, ms, label) {
  let timer = null;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function defaultWithCodexAppBridge(bridge, fn, { env = process.env, deadline = Date.now() + 40_000 } = {}) {
  const transport = new StdioClientTransport({
    command: bridge.nodePath,
    args: [bridge.bridgePath],
    env: {
      PATH: env.PATH || '/usr/bin:/bin',
      HOME: env.HOME || '',
      CODEX_APP_TOOLS_PIPE_PATH: bridge.pipePath,
      CODEX_APP_TOOLS_CALLER_HOST_ID: bridge.hostId || 'local',
      ...(env.CODEX_HOME ? { CODEX_HOME: env.CODEX_HOME } : {}),
    },
    stderr: 'ignore',
  });
  const client = new Client({ name: 'junction-codex-app-worker', version: '1.0.0' });
  try {
    await withTimeout(
      client.connect(transport),
      remainingBudgetMs(deadline, 10_000),
      'Codex Desktop bridge connect'
    );
    return await fn(client, deadline);
  } finally {
    try { await client.close(); } catch { /* ignore */ }
  }
}

export async function deliverToCodexApp(
  envelope,
  { bridge, journal, withBridge = defaultWithCodexAppBridge, timeoutMs = 40_000 }
) {
  const threadId = envelope.nativeId;
  const deliveryId = envelope.deliveryId;
  const payload = envelope.wakeText;
  const digest = createHash('sha256').update(payload).digest('hex');
  const deadline = Date.now() + timeoutMs;

  if (journal.lookup(deliveryId, threadId, digest) === 'admitted') {
    return {
      outcome: 'delivered',
      evidence: { source: 'codex-app-journal', threadId },
      incrementAttempt: true,
    };
  }

  let reservedInThisAttempt = false;
  try {
    return await withBridge(bridge, async (client) => {
      const { tools } = await client.listTools(undefined, { timeout: remainingBudgetMs(deadline, 10_000) });
      const names = new Set((tools || []).map((t) => t.name));
      if (!names.has('read_thread') || !names.has('send_message_to_thread')) {
        return {
          outcome: 'queued',
          retryAfterMs: 10_000,
          error: 'Codex Desktop bridge missing read_thread/send_message_to_thread',
          incrementAttempt: true,
        };
      }

      const callBridge = async (name, args, stepCapMs) => {
        const res = await client.callTool(
          {
            name,
            arguments: args,
            _meta: {
              'openai/threadId': threadId,
              'openai/turnId': `junction-${deliveryId}`,
              'openai/toolCallId': `junction-${deliveryId}-${name}-${randomUUID()}`,
            },
          },
          undefined,
          { timeout: remainingBudgetMs(deadline, stepCapMs) }
        );
        return parseJsonToolResult(res, name);
      };

      let page;
      try {
        page = await callBridge(
          'read_thread',
          {
            threadId,
            hostId: 'local',
            includeOutputs: true,
            maxOutputCharsPerItem: Math.min(20_000, Math.max(10_000, payload.length + 1000)),
            turnLimit: 10,
          },
          15_000
        );
      } catch (readErr) {
        const errText = String(readErr?.toolErrorText || readErr?.message || '');
        if (THREAD_NOT_FOUND_RE.test(errText)) {
          return {
            outcome: 'failed',
            error: `Codex Desktop thread ${threadId} not found (${errText.slice(0, 200)})`,
            incrementAttempt: true,
          };
        }
        throw readErr;
      }

      const existingReceipt = findCodexAppReceipt(page, threadId, payload);

      const { winner, state } = journal.reserve(deliveryId, threadId, digest);
      if (state === 'admitted') {
        return {
          outcome: 'delivered',
          evidence: { source: 'codex-app-journal', threadId },
          incrementAttempt: true,
        };
      }
      if (existingReceipt) {
        journal.confirm(deliveryId, existingReceipt);
        return {
          outcome: 'delivered',
          evidence: existingReceipt,
          incrementAttempt: true,
        };
      }
      if (!winner) {
        return {
          outcome: 'sent',
          retryAfterMs: 10_000,
          error: 'Codex Desktop send outcome unconfirmed; reconciling receipt without resending',
          incrementAttempt: true,
        };
      }
      reservedInThisAttempt = true;

      const sendRes = await callBridge(
        'send_message_to_thread',
        {
          threadId,
          hostId: 'local',
          prompt: payload,
        },
        15_000
      );
      if (sendRes?.threadId !== threadId) {
        return {
          outcome: 'sent',
          retryAfterMs: 10_000,
          error: 'Codex Desktop send_message_to_thread did not confirm bound threadId',
          incrementAttempt: true,
        };
      }
      const evidence = { source: 'codex-app-tools', threadId };
      journal.confirm(deliveryId, evidence);
      return { outcome: 'delivered', evidence, incrementAttempt: true };
    }, { deadline });
  } catch (err) {
    if (reservedInThisAttempt) {
      return {
        outcome: 'sent',
        retryAfterMs: 10_000,
        error: `Codex Desktop send outcome unconfirmed after reservation (${String(err?.message || err).slice(0, 220)})`,
        incrementAttempt: true,
      };
    }
    throw err;
  }
}

export class CodexAppWorker {
  constructor({
    junctionUrl,
    token,
    bridge,
    stateDir = defaultStateDir(),
    journal = null,
    pollIntervalMs = 2000,
    fetchImpl = fetch,
    deliverImpl = deliverToCodexApp,
    log = () => {},
  }) {
    this.junctionUrl = junctionUrl.replace(/\/+$/, '');
    this.token = token;
    this.bridge = bridge;
    this.stateFolder = codexAppStateDir(stateDir);
    this.providedJournal = journal;
    this.journal = journal;
    this.pollIntervalMs = pollIntervalMs;
    this.fetchImpl = fetchImpl;
    this.deliverImpl = deliverImpl;
    this.log = log;
    this.owner = `codex-app-worker-${process.pid}-${randomUUID().slice(0, 8)}`;
    this.lock = null;
    this.timer = null;
    this.busy = false;
  }

  #ensureLockAndJournal() {
    if (!this.lock) {
      this.lock = acquireCodexAppLock(this.stateFolder, this.bridge.pipePath);
      if (!this.lock) return false;
    }
    if (!this.journal) {
      this.journal = new CodexAppJournal(this.stateFolder);
    }
    return true;
  }

  start() {
    if (this.timer) return true;
    // Stay in standby if another MCP child currently holds the lock so failover
    // happens automatically when the lock-holding child exits.
    this.#ensureLockAndJournal();
    this.timer = setInterval(() => { void this.tick(); }, this.pollIntervalMs);
    this.timer.unref?.();
    void this.tick();
    return true;
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.lock) {
      this.lock.release();
      this.lock = null;
    }
    if (this.journal && !this.providedJournal) {
      try { this.journal.close(); } catch { /* ignore */ }
      this.journal = null;
    }
  }

  async tick() {
    if (this.busy) return;
    if (!isOwnedUnixSocket(this.bridge.pipePath)) {
      this.stop();
      return;
    }
    if (!this.#ensureLockAndJournal()) {
      return; // Standby: another live MCP child owns this Desktop pipe right now.
    }
    this.busy = true;
    try {
      const res = await this.fetchImpl(`${this.junctionUrl}/api/deliveries/claim`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.token}`,
        },
        body: JSON.stringify({
          routeKinds: ['pull-codex-app'],
          owner: this.owner,
          limit: 1,
          leaseMs: 60_000,
          includeSent: true,
        }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) return;
      const { deliveries } = await res.json();
      for (const envelope of deliveries || []) {
        let result;
        try {
          result = await this.deliverImpl(envelope, { bridge: this.bridge, journal: this.journal });
        } catch (err) {
          result = {
            outcome: envelope.previousState === 'sent' ? 'sent' : 'queued',
            retryAfterMs: 5000,
            error: String(err?.message || err),
            incrementAttempt: true,
          };
        }
        await this.fetchImpl(`${this.junctionUrl}/api/deliveries/complete`, {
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
      }
    } catch {
      // Junction temporarily unavailable; retry on next tick.
    } finally {
      this.busy = false;
    }
  }
}
