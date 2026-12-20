import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { ensurePrivateDir, defaultStateDir } from './config.mjs';

const SESSION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function defaultClaudeBindingsPath(stateDir = defaultStateDir()) {
  return join(stateDir, 'claude-bindings.db');
}

export function validUnixInbox(inbox) {
  return typeof inbox === 'string' && isAbsolute(inbox) && inbox.endsWith('.sock');
}

export function transcriptMatchesSession(transcript, sessionId) {
  return typeof transcript === 'string' && isAbsolute(transcript) && basename(transcript) === `${sessionId}.jsonl`;
}

export function inboxOwnerPid(inbox) {
  if (!validUnixInbox(inbox)) return -1;
  const stem = basename(inbox, '.sock');
  return /^\d+$/.test(stem) ? Number.parseInt(stem, 10) : -1;
}

export function processAncestry(startPid = process.pid) {
  const chain = new Set();
  let pid = startPid;
  while (pid > 0 && !chain.has(pid)) {
    chain.add(pid);
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const afterComm = stat.slice(stat.lastIndexOf(')') + 2);
      const ppid = Number.parseInt(afterComm.split(' ')[1], 10);
      if (!Number.isFinite(ppid) || ppid <= 0) break;
      pid = ppid;
    } catch {
      break;
    }
  }
  return chain;
}

export class ClaudeBindingStore {
  constructor(dbPath = defaultClaudeBindingsPath()) {
    ensurePrivateDir(dirname(dbPath));
    this.dbPath = dbPath;
    this.db = new DatabaseSync(dbPath);
    // busy_timeout MUST precede journal_mode = WAL so concurrent hook + MCP openers wait cleanly.
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;

      CREATE TABLE IF NOT EXISTS calls (
        tool_use_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        io_gateway INTEGER NOT NULL DEFAULT 0,
        recorded_at REAL NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT PRIMARY KEY,
        inbox TEXT NOT NULL,
        token TEXT NOT NULL,
        transcript TEXT NOT NULL,
        io_gateway INTEGER NOT NULL DEFAULT 0,
        claude_desktop INTEGER NOT NULL DEFAULT 0,
        updated_at REAL NOT NULL,
        live INTEGER NOT NULL DEFAULT 1
      );

      CREATE TABLE IF NOT EXISTS sends (
        delivery_id TEXT PRIMARY KEY,
        digest TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        sent_at REAL NOT NULL,
        state TEXT NOT NULL,
        receipt TEXT
      );
    `);
    const cols = new Set(this.db.prepare('PRAGMA table_info(sessions)').all().map((c) => c.name));
    if (!cols.has('claude_desktop')) {
      try {
        this.db.exec('ALTER TABLE sessions ADD COLUMN claude_desktop INTEGER NOT NULL DEFAULT 0');
      } catch (err) {
        if (!String(err?.message || '').toLowerCase().includes('duplicate column')) throw err;
      }
    }
  }

  close() {
    this.db.close();
  }

  recordHookEvent(event, env = process.env) {
    if (!event || typeof event !== 'object') return false;
    const sessionId = event.session_id;
    const transcript = event.transcript_path;
    const inbox = env.CLAUDE_CODE_MESSAGING_SOCKET || '';
    const token = env.CLAUDE_CODE_MESSAGING_TOKEN || '';
    const isIoGateway = Boolean(
      (typeof env?.IO_GATEWAY_NOTIFY_SOCKET === 'string' && env.IO_GATEWAY_NOTIFY_SOCKET.trim())
      || (typeof env?.IO_GATEWAY_CHANNEL === 'string' && env.IO_GATEWAY_CHANNEL.trim())
      || (typeof env?.GATEWAY_WORKER_URL === 'string' && env.GATEWAY_WORKER_URL.trim())
    ) ? 1 : 0;
    const isClaudeDesktop = (!isIoGateway && Boolean(env.CLAUDE_CODE_HOST_SESSION_ID)) ? 1 : 0;

    if (typeof sessionId !== 'string' || !SESSION_UUID_RE.test(sessionId)) return false;
    // Strict session match: prevent an unrelated command from binding another session.
    // Only allow missing CLAUDE_CODE_SESSION_ID if inside an IO gateway worker (where SDK may omit it).
    if (!isIoGateway) {
      if (env.CLAUDE_CODE_SESSION_ID !== sessionId) return false;
    } else if (env.CLAUDE_CODE_SESSION_ID && env.CLAUDE_CODE_SESSION_ID !== sessionId) {
      return false;
    }

    const now = Date.now() / 1000;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (validUnixInbox(inbox) && token && transcriptMatchesSession(transcript, sessionId)) {
        this.db.prepare(`
          INSERT INTO sessions(session_id, inbox, token, transcript, io_gateway, claude_desktop, updated_at, live)
          VALUES(?, ?, ?, ?, ?, ?, ?, 1)
          ON CONFLICT(session_id) DO UPDATE SET
            inbox = excluded.inbox,
            token = excluded.token,
            transcript = excluded.transcript,
            io_gateway = excluded.io_gateway,
            claude_desktop = excluded.claude_desktop,
            updated_at = excluded.updated_at,
            live = 1
        `).run(sessionId, inbox, token, transcript, isIoGateway, isClaudeDesktop, now);
        // One inbox serves one conversation at a time (/clear or /resume supersedes earlier sessions).
        this.db.prepare('UPDATE sessions SET live = 0 WHERE inbox = ? AND session_id != ?')
          .run(inbox, sessionId);
      } else if (isIoGateway) {
        this.db.prepare(`
          INSERT INTO sessions(session_id, inbox, token, transcript, io_gateway, claude_desktop, updated_at, live)
          VALUES(?, '', '', ?, 1, 0, ?, 1)
          ON CONFLICT(session_id) DO UPDATE SET
            transcript = CASE WHEN excluded.transcript != '' THEN excluded.transcript ELSE sessions.transcript END,
            io_gateway = 1,
            claude_desktop = 0,
            updated_at = excluded.updated_at,
            live = 1
        `).run(sessionId, typeof transcript === 'string' ? transcript : '', now);
      }

      const toolUseId = event.tool_use_id;
      if (event.hook_event_name === 'PreToolUse' && typeof toolUseId === 'string' && toolUseId) {
        this.db.prepare(
          'INSERT OR IGNORE INTO calls(tool_use_id, session_id, io_gateway, recorded_at) VALUES(?, ?, ?, ?)'
        ).run(toolUseId, sessionId, isIoGateway, now);
      }

      this.db.prepare('DELETE FROM calls WHERE recorded_at < ?').run(now - 7 * 86400);
      this.db.prepare('DELETE FROM sessions WHERE updated_at < ?').run(now - 30 * 86400);
      this.db.exec('COMMIT');
      return true;
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* preserve original error */ }
      throw err;
    }
  }

  resolveCaller(toolUseId) {
    if (typeof toolUseId !== 'string' || !toolUseId.trim()) return null;
    const row = this.db.prepare(`
      SELECT c.session_id, s.io_gateway, s.claude_desktop, s.inbox, s.transcript
      FROM calls c
      JOIN sessions s ON s.session_id = c.session_id
      WHERE c.tool_use_id = ? AND s.live = 1
    `).get(toolUseId);
    if (!row) return null;
    return {
      sessionId: row.session_id,
      ioGateway: Boolean(row.io_gateway),
      claudeDesktop: Boolean(row.claude_desktop),
      inbox: row.inbox,
      transcript: row.transcript,
    };
  }

  getSession(sessionId) {
    const row = this.db.prepare(
      'SELECT session_id, inbox, token, transcript, io_gateway, claude_desktop, live, updated_at FROM sessions WHERE session_id = ?'
    ).get(sessionId);
    if (!row) return null;
    return {
      sessionId: row.session_id,
      inbox: row.inbox,
      token: row.token,
      transcript: row.transcript,
      ioGateway: Boolean(row.io_gateway),
      claudeDesktop: Boolean(row.claude_desktop),
      live: Boolean(row.live),
      updatedAt: row.updated_at,
    };
  }

  ownedSocketSessions(ancestry = processAncestry()) {
    const rows = this.db.prepare(
      "SELECT session_id, inbox FROM sessions WHERE live = 1 AND io_gateway = 0 AND inbox != '' ORDER BY updated_at ASC"
    ).all();
    return rows
      .filter((r) => {
        const owner = inboxOwnerPid(r.inbox);
        return owner > 0 && ancestry.has(owner);
      })
      .map((r) => r.session_id);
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
      this.db.prepare(`
        INSERT INTO sends(delivery_id, digest, attempt, sent_at, state, receipt)
        VALUES(?, ?, ?, ?, 'sent', NULL)
        ON CONFLICT(delivery_id) DO UPDATE SET
          attempt = excluded.attempt,
          sent_at = excluded.sent_at,
          state = 'sent'
      `).run(deliveryId, digest, attempt, Date.now() / 1000);
      this.db.exec('COMMIT');
      return true;
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* preserve original error */ }
      throw err;
    }
  }

  markAdmitted(deliveryId, digest, receipt) {
    this.db.prepare(`
      INSERT INTO sends(delivery_id, digest, attempt, sent_at, state, receipt)
      VALUES(?, ?, 0, ?, 'admitted', ?)
      ON CONFLICT(delivery_id) DO UPDATE SET
        state = 'admitted',
        receipt = excluded.receipt
    `).run(deliveryId, digest, Date.now() / 1000, JSON.stringify(receipt));
  }
}
