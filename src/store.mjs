import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { resolve } from 'node:path';
import {
  JunctionError,
  requireInt,
  requireOptionalBoolean,
  requirePlainObject,
  requireSlug,
  requireString,
  requireThat,
  requireUtf8String,
} from './errors.mjs';
import { formatWakePayload } from './payload.mjs';

export const DEFAULT_SPACE = 'general';
export const MANAGER_HANDLE = 'junction-manager';
export const VENDORS = new Set(['antigravity', 'claude-code', 'opencode', 'codex', 'io']);
export const SESSION_STATUSES = new Set(['active', 'dormant', 'offline', 'deregistered']);
export const DESCRIPTION_SOURCES = new Set(['agent', 'placeholder']);
export const FEEDBACK_KINDS = new Set(['bug', 'feature', 'friction', 'suggestion']);
export const FEEDBACK_STATUSES = new Set(['open', 'triaged', 'resolved', 'wontfix']);
export const VALID_ROUTE_KINDS = new Set([
  'pull-antigravity',
  'push-io-antigravity',
  'push-io-chat',
  'push-io-or-opencode',
  'push-io-claude',
  'push-io-or-claude-socket',
  'pull-claude-socket',
  'push-io-codex',
  'pull-codex-app',
  'push-codex-cli',
]);
export const IO_CAPABLE_ROUTES = new Set([
  'push-io-antigravity',
  'push-io-chat',
  'push-io-claude',
  'push-io-codex',
  'push-io-or-opencode',
  'push-io-or-claude-socket',
]);
export const MAX_MESSAGE_BYTES = 65536;
export const MAX_FEEDBACK_DETAILS_BYTES = 8192;
export const MAX_RECEIPT_BATCH = 100;
export const DEFAULT_LEASE_MS = 60_000;
export const MAX_PULL_DELIVERY_AGE_MS = 6 * 60 * 60 * 1000; // 6 hours
export const DEFAULT_DORMANT_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 1 week (7 days)

const STATUS_SORT_RANK = {
  active: 0,
  dormant: 1,
  offline: 2,
  deregistered: 3,
};

const ALLOWED_LIVENESS_META_KEYS = new Set(['confirmedStandaloneOpencode', 'ioGateway', 'codexApp', 'ioChatId']);
const ROUTE_META_KEYS = [
  'recordsDir', 'appDataDir', 'ioGateway', 'codexApp', 'claudeDesktop',
  'confirmedStandaloneOpencode', 'ioChatId', 'teamRunId', 'workerId',
];

function sanitizeSessionTitle(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  return cleaned ? cleaned.slice(0, 200) : null;
}

function mergeVerifiedSessionMeta(vendor, existingMeta = {}, verifiedMeta = {}) {
  const merged = { ...existingMeta, ...verifiedMeta };
  delete merged.sessionTitle;
  // Ephemeral/scheduled runs never claim the owning chat's ioChatId in sessions.meta.
  if (verifiedMeta.ioEphemeral === true) {
    delete merged.ioChatId;
  }
  // Once a Claude Code session is confirmed as IO-gateway hosted (e.g. via POST /api/sessions/rebind
  // or IO env markers), never let a stripped Claude hook env downgrade ioGateway back to false.
  if (vendor === 'claude-code' && existingMeta.ioGateway === true && verifiedMeta.ioGateway === false) {
    merged.ioGateway = true;
    if (merged.claudeDesktop === true) merged.claudeDesktop = false;
  }
  return merged;
}

function parseSessionKey(sessionKey) {
  if (typeof sessionKey !== 'string') return null;
  const idx = sessionKey.indexOf(':');
  if (idx <= 0 || idx === sessionKey.length - 1) return null;
  const vendor = sessionKey.slice(0, idx);
  const nativeId = sessionKey.slice(idx + 1);
  if (!VENDORS.has(vendor) || !nativeId.trim()) return null;
  return { vendor, nativeId };
}

function extractRouteMeta(meta = {}) {
  const out = {};
  if (!meta || typeof meta !== 'object') return out;
  for (const key of ROUTE_META_KEYS) {
    if (meta[key] !== undefined) out[key] = meta[key];
  }
  return out;
}

function inferRouteMetaFromPlatform(vendor, platform) {
  if (typeof platform !== 'string' || !platform) return {};
  if (platform.startsWith('IO (')) return { ioGateway: true };
  if (vendor === 'codex') {
    if (platform === 'Codex Desktop') return { ioGateway: false, codexApp: true };
    if (platform === 'Codex CLI') return { ioGateway: false, codexApp: false };
  }
  if (vendor === 'claude-code') {
    if (platform === 'Claude Desktop') return { ioGateway: false, claudeDesktop: true };
    if (platform === 'Claude CLI') return { ioGateway: false, claudeDesktop: false };
  }
  return {};
}

export function sessionKeyOf(vendor, nativeId) {
  requireThat(VENDORS.has(vendor), `Unsupported vendor: ${vendor}`);
  const id = requireString(nativeId, 'nativeId', { min: 1, max: 200 });
  return `${vendor}:${id}`;
}

export function initialRouteKind(vendor, meta = {}) {
  if (vendor === 'io') return 'push-io-chat';
  if (vendor === 'antigravity') {
    if (meta.ioGateway === true) return 'push-io-antigravity';
    if (meta.ioGateway !== false && typeof meta.appDataDir === 'string' && meta.appDataDir.includes('/.agent-gateway/')) {
      return 'push-io-antigravity';
    }
    return 'pull-antigravity';
  }
  if (vendor === 'opencode') return 'push-io-or-opencode';
  if (vendor === 'claude-code') {
    if (meta.ioGateway === true) return 'push-io-claude';
    if (meta.ioGateway === false) return 'pull-claude-socket';
    return 'push-io-or-claude-socket';
  }
  if (vendor === 'codex') {
    if (meta.ioGateway === true) return 'push-io-codex';
    if (meta.codexApp === true) return 'pull-codex-app';
    return 'push-codex-cli';
  }
  throw new JunctionError('INVALID_ARGUMENT', `Unsupported vendor: ${vendor}`);
}

export function detectPlatform(vendor, meta = {}) {
  if (vendor === 'io') return 'IO';
  if (vendor === 'antigravity') {
    if (meta.ioGateway === true) return 'IO (Antigravity)';
    const appDir = typeof meta.appDataDir === 'string' ? meta.appDataDir : '';
    return appDir.includes('antigravity-cli') ? 'Antigravity CLI' : 'Antigravity Desktop';
  }
  if (vendor === 'claude-code') {
    if (meta.ioGateway === true) return 'IO (Claude)';
    if (meta.claudeDesktop === true) return 'Claude Desktop';
    if (meta.claudeDesktop === false) return 'Claude CLI';
    return 'Claude Code';
  }
  if (vendor === 'opencode') {
    if (meta.confirmedStandaloneOpencode === true) return 'Standalone OpenCode';
    if (meta.ioGateway === true) return 'IO (OpenCode)';
    return 'OpenCode';
  }
  if (vendor === 'codex') {
    if (meta.ioGateway === true) return 'IO (Codex)';
    if (meta.codexApp === true) return 'Codex Desktop';
    return 'Codex CLI';
  }
  return vendor;
}

export function formatAgo(iso, nowMs = Date.now()) {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return 'unknown';
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return 'just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 48) return `${diffHr}h ago`;
  const diffDays = Math.floor(diffHr / 24);
  return `${diffDays}d ago`;
}

function isPathInside(childPath, parentDir) {
  if (!childPath || !parentDir) return false;
  const absChild = resolve(childPath);
  const absParent = resolve(parentDir);
  return absChild === absParent || absChild.startsWith(`${absParent}/`);
}

function parseJsonArray(raw) {
  try {
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function parseJsonObject(raw) {
  try {
    const parsed = JSON.parse(raw || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function normalizeTags(rawTags) {
  requireThat(Array.isArray(rawTags) && rawTags.length <= 20, 'tags must be an array of at most 20 strings');
  const out = [];
  const seen = new Set();
  for (const tag of rawTags) {
    const cleaned = requireString(tag, 'tag', { min: 1, max: 40 }).toLowerCase();
    if (!seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
    }
  }
  return out;
}

function normalizeOwnedRepos(rawRepos, rawWorkspace) {
  const combined = [];
  if (rawRepos !== undefined) {
    requireThat(Array.isArray(rawRepos) && rawRepos.length <= 20, 'ownedRepos must be an array of at most 20 repo/folder paths');
    for (const r of rawRepos) {
      combined.push(requireString(r, 'ownedRepo', { min: 1, max: 300 }));
    }
  }
  if (rawWorkspace !== undefined) {
    combined.push(requireString(rawWorkspace, 'workspace', { min: 1, max: 300 }));
  }
  const out = [];
  const seen = new Set();
  for (const item of combined) {
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  requireThat(out.length <= 20, 'ownedRepos must contain at most 20 paths');
  return out;
}

function mergePlatform(vendor, nextMeta, existingPlatform = '') {
  const detected = detectPlatform(vendor, nextMeta);
  if (vendor === 'opencode' && detected === 'OpenCode' && (existingPlatform === 'Standalone OpenCode' || existingPlatform === 'IO (OpenCode)')) {
    return existingPlatform;
  }
  if (vendor === 'claude-code' && detected === 'Claude Code' && existingPlatform && existingPlatform !== 'Claude Code') {
    return existingPlatform;
  }
  return detected;
}

export class JunctionStore {
  constructor(dbPath, {
    maxPullDeliveryAgeMs = MAX_PULL_DELIVERY_AGE_MS,
    dormantAgeMs = DEFAULT_DORMANT_AGE_MS,
  } = {}) {
    this.db = new DatabaseSync(dbPath);
    this.maxPullDeliveryAgeMs = maxPullDeliveryAgeMs;
    this.dormantAgeMs = dormantAgeMs;
    this.events = new EventEmitter();
    this.events.setMaxListeners(200);
    this.#initSchema();
  }

  close() {
    this.db.close();
  }

  #initSchema() {
    // busy_timeout MUST precede journal_mode = WAL so concurrent openers wait instead of failing with SQLITE_BUSY.
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS spaces (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        default_wake INTEGER NOT NULL DEFAULT 1,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        session_key TEXT PRIMARY KEY,
        vendor TEXT NOT NULL,
        native_id TEXT NOT NULL,
        handle TEXT UNIQUE,
        display_name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        description_source TEXT NOT NULL DEFAULT 'agent',
        description_updated_at TEXT,
        tags_json TEXT NOT NULL DEFAULT '[]',
        owned_repos_json TEXT NOT NULL DEFAULT '[]',
        platform TEXT NOT NULL DEFAULT '',
        session_title TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        last_handle TEXT,
        allow_unregistered_senders INTEGER NOT NULL DEFAULT 0,
        meta TEXT NOT NULL DEFAULT '{}',
        registered_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_vendor ON sessions(vendor);

      CREATE TABLE IF NOT EXISTS space_members (
        space_id TEXT NOT NULL REFERENCES spaces(id),
        session_key TEXT NOT NULL REFERENCES sessions(session_key),
        joined_at TEXT NOT NULL,
        PRIMARY KEY (space_id, session_key)
      );
      CREATE INDEX IF NOT EXISTS idx_space_members_session ON space_members(session_key);

      CREATE TABLE IF NOT EXISTS handle_takeovers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        handle TEXT NOT NULL,
        old_session_key TEXT NOT NULL,
        new_session_key TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        sender_session_key TEXT NOT NULL,
        sender_handle TEXT NOT NULL,
        client_key TEXT NOT NULL,
        space TEXT NOT NULL REFERENCES spaces(id),
        reply_to TEXT,
        broadcast INTEGER NOT NULL DEFAULT 0,
        wake INTEGER NOT NULL DEFAULT 1,
        text TEXT NOT NULL,
        recipients_json TEXT NOT NULL,
        sender_meta_json TEXT,
        sender_route_meta_json TEXT,
        created_at TEXT NOT NULL,
        UNIQUE (sender_session_key, client_key)
      );
      CREATE INDEX IF NOT EXISTS idx_messages_space ON messages(space, created_at);

      CREATE TABLE IF NOT EXISTS deliveries (
        id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL REFERENCES messages(id),
        recipient_session_key TEXT NOT NULL,
        recipient_handle TEXT NOT NULL,
        vendor TEXT NOT NULL,
        native_id TEXT NOT NULL,
        route_kind TEXT NOT NULL,
        recipient_meta_json TEXT,
        wake INTEGER NOT NULL DEFAULT 1,
        state TEXT NOT NULL,
        attempt INTEGER NOT NULL DEFAULT 0,
        retry_at INTEGER NOT NULL DEFAULT 0,
        lease_id TEXT,
        lease_owner TEXT,
        lease_expires_at INTEGER,
        lease_prev_state TEXT,
        evidence TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        sent_at TEXT,
        delivered_at TEXT,
        read_at TEXT,
        acked_at TEXT,
        UNIQUE (message_id, recipient_session_key)
      );
      CREATE INDEX IF NOT EXISTS idx_deliveries_state_route ON deliveries(state, route_kind, retry_at);
      CREATE INDEX IF NOT EXISTS idx_deliveries_recipient ON deliveries(recipient_session_key, created_at);

      CREATE TABLE IF NOT EXISTS feedback (
        id TEXT PRIMARY KEY,
        sender_session_key TEXT NOT NULL,
        sender_handle TEXT,
        sender_vendor TEXT NOT NULL,
        sender_platform TEXT NOT NULL,
        kind TEXT NOT NULL,
        tool TEXT,
        summary TEXT NOT NULL,
        details TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open',
        message_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_feedback_status_created ON feedback(status, created_at DESC);
    `);

    const spaceCols = new Set(this.db.prepare('PRAGMA table_info(spaces)').all().map((c) => c.name));
    if (!spaceCols.has('default_wake')) {
      this.db.exec('ALTER TABLE spaces ADD COLUMN default_wake INTEGER NOT NULL DEFAULT 1');
    }

    const delCols = new Set(this.db.prepare('PRAGMA table_info(deliveries)').all().map((c) => c.name));
    if (!delCols.has('lease_prev_state')) {
      this.db.exec('ALTER TABLE deliveries ADD COLUMN lease_prev_state TEXT');
    }
    if (!delCols.has('recipient_meta_json')) {
      this.db.exec('ALTER TABLE deliveries ADD COLUMN recipient_meta_json TEXT');
    }
    if (!delCols.has('wake')) {
      this.db.exec('ALTER TABLE deliveries ADD COLUMN wake INTEGER NOT NULL DEFAULT 1');
    }
    if (!delCols.has('sent_at')) {
      this.db.exec('ALTER TABLE deliveries ADD COLUMN sent_at TEXT');
    }
    if (!delCols.has('delivered_at')) {
      this.db.exec('ALTER TABLE deliveries ADD COLUMN delivered_at TEXT');
    }
    if (!delCols.has('read_at')) {
      this.db.exec('ALTER TABLE deliveries ADD COLUMN read_at TEXT');
    }

    const sesCols = new Set(this.db.prepare('PRAGMA table_info(sessions)').all().map((c) => c.name));
    if (!sesCols.has('tags_json')) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]'");
    }
    if (!sesCols.has('owned_repos_json')) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN owned_repos_json TEXT NOT NULL DEFAULT '[]'");
    }
    if (!sesCols.has('platform')) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN platform TEXT NOT NULL DEFAULT ''");
    }
    if (!sesCols.has('session_title')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN session_title TEXT');
    }
    if (!sesCols.has('status')) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN status TEXT NOT NULL DEFAULT 'active'");
    }
    if (!sesCols.has('last_handle')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN last_handle TEXT');
    }
    if (!sesCols.has('allow_unregistered_senders')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN allow_unregistered_senders INTEGER NOT NULL DEFAULT 0');
    }
    if (!sesCols.has('description_source')) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN description_source TEXT NOT NULL DEFAULT 'agent'");
    }
    if (!sesCols.has('description_updated_at')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN description_updated_at TEXT');
      // Backfill existing agent-authored descriptions with registered_at so staleness checks have a baseline.
      this.db.exec(
        "UPDATE sessions SET description_updated_at = registered_at WHERE description_updated_at IS NULL AND description_source = 'agent' AND TRIM(description) != ''"
      );
    }
    const msgCols = new Set(this.db.prepare('PRAGMA table_info(messages)').all().map((c) => c.name));
    if (!msgCols.has('sender_meta_json')) {
      this.db.exec('ALTER TABLE messages ADD COLUMN sender_meta_json TEXT');
    }
    if (!msgCols.has('sender_route_meta_json')) {
      this.db.exec('ALTER TABLE messages ADD COLUMN sender_route_meta_json TEXT');
    }
    if (!msgCols.has('wake')) {
      this.db.exec('ALTER TABLE messages ADD COLUMN wake INTEGER NOT NULL DEFAULT 1');
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_status ON sessions(status)');

    // Backfill platform and last_handle for pre-Phonebook sessions
    const toBackfill = this.db.prepare(
      "SELECT session_key, vendor, handle, last_handle, platform, meta FROM sessions WHERE platform = '' OR (handle IS NOT NULL AND last_handle IS NULL)"
    ).all();
    for (const row of toBackfill) {
      const meta = parseJsonObject(row.meta);
      const nextPlatform = row.platform || detectPlatform(row.vendor, meta);
      const nextLastHandle = row.last_handle ?? row.handle ?? null;
      this.db.prepare('UPDATE sessions SET platform = ?, last_handle = ? WHERE session_key = ?')
        .run(nextPlatform, nextLastHandle, row.session_key);
    }

    const now = new Date().toISOString();
    this.db.prepare(
      'INSERT OR IGNORE INTO spaces(id, name, created_by, created_at) VALUES(?, ?, ?, ?)'
    ).run(DEFAULT_SPACE, 'General', 'system', now);
  }

  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* preserve original error */ }
      throw error;
    }
  }

  #unreadCount(sessionKey) {
    return this.db.prepare(
      "SELECT COUNT(*) AS n FROM deliveries WHERE recipient_session_key = ? AND state != 'acknowledged'"
    ).get(sessionKey).n;
  }

  #formatSessionRow(row, { includeMeta = true, nowMs = Date.now() } = {}) {
    if (!row) return null;
    const meta = parseJsonObject(row.meta);
    const spaces = this.db.prepare('SELECT space_id FROM space_members WHERE session_key = ? ORDER BY space_id')
      .all(row.session_key)
      .map((r) => r.space_id);
    const base = {
      sessionKey: row.session_key,
      vendor: row.vendor,
      nativeId: row.native_id,
      platform: row.platform || detectPlatform(row.vendor, meta),
      handle: row.handle,
      lastHandle: row.last_handle ?? null,
      displayName: row.display_name,
      sessionTitle: row.session_title ?? null,
      description: row.description,
      descriptionSource: row.description_source || 'agent',
      descriptionUpdatedAt: row.description_updated_at ?? null,
      tags: parseJsonArray(row.tags_json),
      ownedRepos: parseJsonArray(row.owned_repos_json),
      status: row.status || 'active',
      allowUnregisteredSenders: Boolean(row.allow_unregistered_senders),
      routeKind: initialRouteKind(row.vendor, meta),
      unreadCount: this.#unreadCount(row.session_key),
      registeredAt: row.registered_at,
      lastSeenAt: row.last_seen_at,
      lastContactAgo: formatAgo(row.last_seen_at, nowMs),
      spaces,
    };
    if (includeMeta) base.meta = meta;
    return base;
  }

  #formatCompactSelf(row) {
    if (!row) return null;
    const unreadCount = this.#unreadCount(row.session_key);
    return {
      handle: row.handle,
      status: row.status || 'active',
      ...(unreadCount > 0 ? { unreadCount } : {}),
    };
  }

  #formatCompactAgent(agent, { includeDescription = false } = {}) {
    return {
      handle: agent.handle,
      ...(agent.handle === null ? { sessionKey: agent.sessionKey, lastHandle: agent.lastHandle } : {}),
      ...(agent.displayName ? { displayName: agent.displayName } : {}),
      status: agent.status,
      ...(includeDescription ? { platform: agent.platform } : {}),
      ...(agent.tags.length > 0 ? { tags: agent.tags } : {}),
      ...(agent.ownedRepos.length > 0 ? { ownedRepos: agent.ownedRepos } : {}),
      ...(agent.allowUnregisteredSenders ? { allowUnregisteredSenders: true } : {}),
      ...(includeDescription && agent.description ? { description: agent.description } : {}),
    };
  }

  #sessionRow(sessionKey, nowMs = Date.now()) {
    const row = this.db.prepare('SELECT * FROM sessions WHERE session_key = ?').get(sessionKey);
    return this.#formatSessionRow(row, { includeMeta: true, nowMs });
  }

  #buildDeregisteredHint(row) {
    if (!row || row.status !== 'deregistered') return null;
    const lastHandle = row.last_handle || null;
    let owner = null;
    if (lastHandle) {
      owner = this.db.prepare('SELECT session_key, display_name, platform, vendor, meta FROM sessions WHERE handle = ?').get(lastHandle);
    }
    const handleStatus = !lastHandle ? 'none' : (owner ? 'taken' : 'available');
    let hint;
    if (!lastHandle) {
      hint = 'This session is deregistered from Junction. Call register to join the Phonebook again.';
    } else if (owner) {
      const ownerPlatform = owner.platform || detectPlatform(owner.vendor, parseJsonObject(owner.meta));
      hint = `This session is deregistered (previous handle "${lastHandle}" is now owned by ${owner.session_key}, ${owner.display_name || lastHandle} on ${ownerPlatform}). Call register with a new handle, or pass takeover: true only if intentionally replacing them.`;
    } else {
      hint = `This session is deregistered (previous handle "${lastHandle}" is currently free). Call register(handle="${lastHandle}", ...) to re-register.`;
    }
    return {
      deregistered: true,
      lastHandle,
      handleStatus,
      currentOwner: owner ? {
        sessionKey: owner.session_key,
        displayName: owner.display_name,
        platform: owner.platform || detectPlatform(owner.vendor, parseJsonObject(owner.meta)),
      } : null,
      hint,
    };
  }

  getSession(sessionKey) {
    return this.#sessionRow(sessionKey);
  }

  getSessionByHandle(handle) {
    const row = this.db.prepare('SELECT session_key FROM sessions WHERE handle = ?').get(handle);
    return row ? this.#sessionRow(row.session_key) : null;
  }

  #rerouteQueuedDeliveriesToIo(sessionKey, oldRouteKind, nextRouteKind, nowIso) {
    if (!IO_CAPABLE_ROUTES.has(nextRouteKind)) return 0;
    if (oldRouteKind !== nextRouteKind) {
      return this.db.prepare(`
        UPDATE deliveries
        SET route_kind = ?, retry_at = 0, updated_at = ?
        WHERE recipient_session_key = ?
          AND state = 'queued'
          AND route_kind != ?
      `).run(nextRouteKind, nowIso, sessionKey, nextRouteKind).changes;
    }
    return this.db.prepare(`
      UPDATE deliveries
      SET route_kind = ?, retry_at = 0, updated_at = ?
      WHERE recipient_session_key = ?
        AND state = 'queued'
        AND attempt = 0
        AND route_kind != ?
    `).run(nextRouteKind, nowIso, sessionKey, nextRouteKind).changes;
  }

  #maybeAutoRebindByIoChatId(caller) {
    if (!caller) return false;
    const sessionKey = sessionKeyOf(caller.vendor, caller.nativeId);
    const rawVerifiedMeta = caller.meta && typeof caller.meta === 'object' ? caller.meta : {};
    // Never auto-rebind onto ephemeral/scheduled/wakeup runs (IO_GATEWAY_EPHEMERAL=1).
    const verifiedIoChatId = rawVerifiedMeta.ioGateway === true
      && rawVerifiedMeta.ioEphemeral !== true
      && typeof rawVerifiedMeta.ioChatId === 'string'
      ? rawVerifiedMeta.ioChatId.trim().slice(0, 128)
      : '';
    if (!verifiedIoChatId) return false;
    const existing = this.db.prepare('SELECT handle, status FROM sessions WHERE session_key = ?').get(sessionKey);
    if (existing && existing.handle && existing.status !== 'deregistered') return false;

    const prior = this.db.prepare(`
      SELECT session_key FROM sessions
      WHERE handle IS NOT NULL
        AND status IN ('active', 'dormant', 'offline')
        AND session_key != ?
        AND (
          (json_extract(meta, '$.ioGateway') = 1 AND json_extract(meta, '$.ioChatId') = ?)
          OR session_key = ?
        )
      ORDER BY last_seen_at DESC
      LIMIT 1
    `).get(sessionKey, verifiedIoChatId, `io:${verifiedIoChatId}`);
    if (!prior) return false;

    this.rebindSession({
      fromSessionKey: prior.session_key,
      to: {
        vendor: caller.vendor,
        nativeId: caller.nativeId,
        meta: rawVerifiedMeta,
      },
      reason: 'io-chat-id-auto-rebind',
    });
    return true;
  }

  /**
   * Refresh last_seen_at and verified caller.meta on authenticated outbound RPC calls.
   * Never silently revives a deregistered tombstone; revives dormant/offline sessions on live calls.
   */
  syncCallerMeta(caller) {
    if (!caller) return;
    const sessionKey = sessionKeyOf(caller.vendor, caller.nativeId);
    const rawVerifiedMeta = caller.meta && typeof caller.meta === 'object' ? caller.meta : {};
    this.#maybeAutoRebindByIoChatId(caller);
    const existing = this.db.prepare('SELECT handle, meta, status, platform, vendor, session_title FROM sessions WHERE session_key = ?').get(sessionKey);

    if (!existing) return;
    const { sessionTitle: rawSessionTitle, ...verifiedMeta } = rawVerifiedMeta;
    const hasMeta = Object.keys(verifiedMeta).length > 0;
    const existingMeta = parseJsonObject(existing.meta);
    const oldRouteKind = initialRouteKind(existing.vendor, existingMeta);
    const mergedMeta = hasMeta ? mergeVerifiedSessionMeta(existing.vendor, existingMeta, verifiedMeta) : existingMeta;
    delete mergedMeta.sessionTitle;
    const nextPlatform = mergePlatform(existing.vendor, mergedMeta, existing.platform);
    const nextRouteKind = initialRouteKind(existing.vendor, mergedMeta);
    const nextTitle = sanitizeSessionTitle(rawSessionTitle) || (existing.session_title ?? null);

    if (existing.status === 'deregistered') {
      // Preserve tombstone status and last_seen_at; only keep verified routing metadata current.
      if (hasMeta || nextPlatform !== existing.platform || nextTitle !== existing.session_title) {
        this.db.prepare('UPDATE sessions SET meta = ?, platform = ?, session_title = ? WHERE session_key = ?')
          .run(JSON.stringify(mergedMeta), nextPlatform, nextTitle, sessionKey);
      }
      return;
    }

    const now = new Date().toISOString();
    const nextStatus = (existing.status === 'dormant' || existing.status === 'offline') ? 'active' : existing.status;
    this.db.prepare('UPDATE sessions SET meta = ?, platform = ?, session_title = ?, status = ?, last_seen_at = ? WHERE session_key = ?')
      .run(JSON.stringify(mergedMeta), nextPlatform, nextTitle, nextStatus, now, sessionKey);
    const rerouted = this.#rerouteQueuedDeliveriesToIo(sessionKey, oldRouteKind, nextRouteKind, now);
    if (rerouted > 0) {
      this.events.emit('change');
    }
  }

  /**
   * Atomically rebind an existing Phonebook registration to a new underlying
   * (vendor, nativeId) session when a single host chat (e.g. IO Gateway) switches
   * models across vendor lanes. Preserves all Phonebook metadata, spaces, and
   * unacknowledged deliveries without sending a self-takeover notice.
   */
  rebindSession(args = {}) {
    requirePlainObject(args, ['fromSessionKey', 'from', 'to', 'reason']);
    const hasFromKey = args.fromSessionKey !== undefined;
    const hasFromObj = args.from !== undefined;
    requireThat(hasFromKey !== hasFromObj, 'Provide exactly one of fromSessionKey or from');

    let fromSessionKey;
    if (hasFromKey) {
      const rawKey = requireString(args.fromSessionKey, 'fromSessionKey', { min: 1, max: 260 });
      const parsed = parseSessionKey(rawKey);
      requireThat(parsed, `Invalid fromSessionKey: ${rawKey}`);
      fromSessionKey = sessionKeyOf(parsed.vendor, parsed.nativeId);
    } else {
      const fromObj = requirePlainObject(args.from, ['vendor', 'nativeId']);
      fromSessionKey = sessionKeyOf(fromObj.vendor, fromObj.nativeId);
    }

    const toObj = requirePlainObject(args.to, ['vendor', 'nativeId', 'meta']);
    const toSessionKey = sessionKeyOf(toObj.vendor, toObj.nativeId);
    const rawToMeta = toObj.meta === undefined ? {} : requirePlainObject(toObj.meta);
    const toRouteInput = extractRouteMeta(rawToMeta);
    const toTitleInput = sanitizeSessionTitle(rawToMeta.sessionTitle);
    if (args.reason !== undefined) {
      requireString(args.reason, 'reason', { min: 1, max: 120 });
    }

    const result = this.transaction(() => {
      const now = new Date().toISOString();
      const oldRow = this.db.prepare('SELECT * FROM sessions WHERE session_key = ?').get(fromSessionKey);
      if (!oldRow || oldRow.status === 'deregistered' || !oldRow.handle) {
        return {
          rebound: false,
          reason: 'not_registered',
          handle: null,
          fromSessionKey,
          toSessionKey,
          retargetedDeliveries: 0,
          requeuedDeliveries: 0,
          agent: null,
        };
      }

      const oldMeta = parseJsonObject(oldRow.meta);
      if (fromSessionKey === toSessionKey) {
        const mergedMeta = { ...oldMeta, ...toRouteInput };
        const nextPlatform = mergePlatform(oldRow.vendor, mergedMeta, oldRow.platform);
        const nextRouteKind = initialRouteKind(oldRow.vendor, mergedMeta);
        const nextTitle = toTitleInput || oldRow.session_title || null;
        this.db.prepare(`
          UPDATE sessions
          SET meta = ?, platform = ?, session_title = ?, status = 'active', last_seen_at = ?
          WHERE session_key = ?
        `).run(JSON.stringify(mergedMeta), nextPlatform, nextTitle, now, toSessionKey);
        const nextIsIoCapable = IO_CAPABLE_ROUTES.has(nextRouteKind);
        const deferredCount = nextIsIoCapable
          ? 0
          : this.db.prepare(`
              UPDATE deliveries
              SET route_kind = ?, state = 'deferred', retry_at = 0, updated_at = ?
              WHERE recipient_session_key = ?
                AND state = 'queued'
                AND wake = 0
                AND route_kind != ?
            `).run(nextRouteKind, now, toSessionKey, nextRouteKind).changes;
        const requeued = this.db.prepare(`
          UPDATE deliveries
          SET route_kind = ?, retry_at = 0, updated_at = ?
          WHERE recipient_session_key = ?
            AND state = 'queued'
            AND route_kind != ?
        `).run(nextRouteKind, now, toSessionKey, nextRouteKind).changes;
        return {
          rebound: false,
          reason: 'same_session',
          handle: oldRow.handle,
          fromSessionKey,
          toSessionKey,
          retargetedDeliveries: deferredCount + requeued,
          requeuedDeliveries: requeued,
          agent: this.#sessionRow(toSessionKey),
        };
      }

      const existingTo = this.db.prepare('SELECT * FROM sessions WHERE session_key = ?').get(toSessionKey);
      if (existingTo && existingTo.handle && existingTo.handle !== oldRow.handle && existingTo.status !== 'deregistered') {
        throw new JunctionError(
          'CONFLICT',
          `Target session "${toSessionKey}" already owns active handle "${existingTo.handle}"`,
          409
        );
      }

      const existingToMeta = existingTo ? extractRouteMeta(parseJsonObject(existingTo.meta)) : {};
      // Preserve IO chat & team seat identity across lanes without leaking vendor-specific paths (e.g. Antigravity recordsDir) to another vendor.
      const inheritedIoMeta = {
        ...(oldMeta.ioChatId && toRouteInput.ioChatId === undefined && existingToMeta.ioChatId === undefined
          ? { ioChatId: oldMeta.ioChatId }
          : {}),
        ...(oldMeta.teamRunId && toRouteInput.teamRunId === undefined && existingToMeta.teamRunId === undefined
          ? { teamRunId: oldMeta.teamRunId }
          : {}),
        ...(oldMeta.workerId && toRouteInput.workerId === undefined && existingToMeta.workerId === undefined
          ? { workerId: oldMeta.workerId }
          : {}),
      };
      const nextMeta = { ...existingToMeta, ...inheritedIoMeta, ...toRouteInput };
      const toPlatform = detectPlatform(toObj.vendor, nextMeta);
      const toRouteKind = initialRouteKind(toObj.vendor, nextMeta);
      const nextTitle = toTitleInput || existingTo?.session_title || oldRow.session_title || null;
      const handle = oldRow.handle;
      const oldDescSource = oldRow.description_source || 'agent';
      const oldDescUpdatedAt = oldRow.description_updated_at ?? null;

      // Release handle and cleanly retire old session key without sending a self-takeover notice.
      this.db.prepare(`
        UPDATE sessions
        SET handle = NULL, last_handle = ?, allow_unregistered_senders = 0, status = 'deregistered', last_seen_at = ?
        WHERE session_key = ?
      `).run(handle, now, fromSessionKey);

      if (existingTo) {
        this.db.prepare(`
          UPDATE sessions
          SET handle = ?, last_handle = ?, display_name = ?, description = ?,
              description_source = ?, description_updated_at = ?,
              tags_json = ?, owned_repos_json = ?, platform = ?, session_title = ?,
              status = 'active', allow_unregistered_senders = ?, meta = ?,
              registered_at = ?, last_seen_at = ?
          WHERE session_key = ?
        `).run(
          handle, handle, oldRow.display_name, oldRow.description,
          oldDescSource, oldDescUpdatedAt,
          oldRow.tags_json, oldRow.owned_repos_json, toPlatform, nextTitle,
          oldRow.allow_unregistered_senders, JSON.stringify(nextMeta),
          oldRow.registered_at, now, toSessionKey
        );
      } else {
        this.db.prepare(`
          INSERT INTO sessions(
            session_key, vendor, native_id, handle, last_handle, display_name, description,
            description_source, description_updated_at,
            tags_json, owned_repos_json, platform, session_title, status, allow_unregistered_senders,
            meta, registered_at, last_seen_at
          ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)
        `).run(
          toSessionKey, toObj.vendor, toObj.nativeId, handle, handle, oldRow.display_name, oldRow.description,
          oldDescSource, oldDescUpdatedAt,
          oldRow.tags_json, oldRow.owned_repos_json, toPlatform, nextTitle,
          oldRow.allow_unregistered_senders, JSON.stringify(nextMeta), oldRow.registered_at, now
        );
      }

      // Move all space memberships to the rebound session key.
      const oldSpaces = this.db.prepare('SELECT space_id FROM space_members WHERE session_key = ?')
        .all(fromSessionKey)
        .map((r) => r.space_id);
      const targetSpaces = new Set([DEFAULT_SPACE, ...oldSpaces]);
      for (const spaceId of targetSpaces) {
        this.db.prepare('INSERT OR IGNORE INTO space_members(space_id, session_key, joined_at) VALUES(?, ?, ?)')
          .run(spaceId, toSessionKey, now);
      }
      this.db.prepare('DELETE FROM space_members WHERE session_key = ?').run(fromSessionKey);

      // Retarget unacknowledged non-failed deliveries:
      // - queued/leased/sent -> re-queued onto new lane (or parked 'deferred' if silent & target is non-IO)
      // - delivered/deferred -> keep state without duplicate wake spam, retargeted so read_messages & ack_message work
      const pending = this.db.prepare(`
        SELECT id, message_id, state, wake
        FROM deliveries
        WHERE recipient_session_key = ?
          AND state NOT IN ('acknowledged', 'failed')
      `).all(fromSessionKey);

      let retargetedDeliveries = 0;
      let requeuedDeliveries = 0;
      const toIsIoCapable = IO_CAPABLE_ROUTES.has(toRouteKind);
      for (const d of pending) {
        const duplicate = this.db.prepare(
          'SELECT 1 FROM deliveries WHERE message_id = ? AND recipient_session_key = ?'
        ).get(d.message_id, toSessionKey);
        if (duplicate) continue;

        if (d.state === 'delivered' || d.state === 'deferred') {
          this.db.prepare(`
            UPDATE deliveries
            SET recipient_session_key = ?, vendor = ?, native_id = ?, route_kind = ?,
                recipient_meta_json = NULL, updated_at = ?
            WHERE id = ?
          `).run(toSessionKey, toObj.vendor, toObj.nativeId, toRouteKind, now, d.id);
          retargetedDeliveries += 1;
        } else if (d.wake === 0 && !toIsIoCapable) {
          this.db.prepare(`
            UPDATE deliveries
            SET recipient_session_key = ?, vendor = ?, native_id = ?, route_kind = ?,
                recipient_meta_json = NULL, state = 'deferred', retry_at = 0,
                lease_id = NULL, lease_owner = NULL, lease_expires_at = NULL, lease_prev_state = NULL,
                updated_at = ?
            WHERE id = ?
          `).run(toSessionKey, toObj.vendor, toObj.nativeId, toRouteKind, now, d.id);
          retargetedDeliveries += 1;
        } else {
          this.db.prepare(`
            UPDATE deliveries
            SET recipient_session_key = ?, vendor = ?, native_id = ?, route_kind = ?,
                recipient_meta_json = NULL, state = 'queued', retry_at = 0,
                lease_id = NULL, lease_owner = NULL, lease_expires_at = NULL, lease_prev_state = NULL,
                updated_at = ?
            WHERE id = ?
          `).run(toSessionKey, toObj.vendor, toObj.nativeId, toRouteKind, now, d.id);
          retargetedDeliveries += 1;
          requeuedDeliveries += 1;
        }
      }

      return {
        rebound: true,
        handle,
        fromSessionKey,
        toSessionKey,
        retargetedDeliveries,
        requeuedDeliveries,
        agent: this.#sessionRow(toSessionKey),
      };
    });

    if (result.requeuedDeliveries > 0) {
      this.events.emit('change');
    }
    return result;
  }

  /**
   * Idempotently provision an IO standing team seat (or attach team metadata to an
   * already-registered IO chat without renaming its handle or overwriting an
   * agent-authored description). Supports unopened seats with only `ioChatId`
   * via `vendor: 'io'` / `routeKind: 'push-io-chat'`.
   */
  provisionSession(args = {}) {
    requirePlainObject(args, [
      'ioChatId', 'vendor', 'nativeId', 'handle', 'displayName', 'description',
      'tags', 'ownedRepos', 'spaces', 'allowUnregisteredSenders',
      'teamRunId', 'workerId', 'sessionTitle', 'meta',
    ]);
    const ioChatId = requireString(args.ioChatId, 'ioChatId', { min: 1, max: 128 }).trim();
    requireThat(ioChatId.length > 0, 'ioChatId must be a non-empty string');

    const hasVendor = args.vendor !== undefined;
    const hasNativeId = args.nativeId !== undefined;
    requireThat(hasVendor === hasNativeId, 'vendor and nativeId must be provided together or both omitted');

    const vendor = hasVendor ? requireString(args.vendor, 'vendor', { min: 1, max: 40 }) : 'io';
    const nativeId = hasNativeId ? requireString(args.nativeId, 'nativeId', { min: 1, max: 200 }) : ioChatId;
    if (vendor === 'io') {
      requireThat(nativeId === ioChatId, 'nativeId must match ioChatId when vendor is "io"');
    }
    const hasConcreteVendor = hasVendor && hasNativeId && vendor !== 'io';
    const targetSessionKey = sessionKeyOf(vendor, nativeId);

    const requestedHandle = args.handle !== undefined ? requireSlug(args.handle, 'handle') : null;
    const requestedDisplayName = args.displayName !== undefined
      ? requireString(args.displayName, 'displayName', { min: 1, max: 120 })
      : null;
    const requestedDescription = args.description !== undefined
      ? requireString(args.description, 'description', { min: 1, max: 500 })
      : null;
    const requestedTags = args.tags !== undefined ? normalizeTags(args.tags) : [];
    const requestedRepos = args.ownedRepos !== undefined ? normalizeOwnedRepos(args.ownedRepos, undefined) : [];
    const requestedOpenIntake = args.allowUnregisteredSenders !== undefined
      ? requireOptionalBoolean(args.allowUnregisteredSenders, false, 'allowUnregisteredSenders')
      : null;
    const rawMeta = args.meta === undefined ? {} : requirePlainObject(args.meta);
    const routeMeta = extractRouteMeta(rawMeta);
    const rawTeamRunId = args.teamRunId !== undefined ? args.teamRunId : routeMeta.teamRunId;
    const rawWorkerId = args.workerId !== undefined ? args.workerId : routeMeta.workerId;
    delete routeMeta.teamRunId;
    delete routeMeta.workerId;
    delete routeMeta.ioChatId;
    const teamRunId = rawTeamRunId !== undefined
      ? requireString(rawTeamRunId, 'teamRunId', { min: 1, max: 128 }).trim()
      : null;
    const workerId = rawWorkerId !== undefined
      ? requireString(rawWorkerId, 'workerId', { min: 1, max: 128 }).trim()
      : null;
    const requestedTitle = sanitizeSessionTitle(args.sessionTitle ?? rawMeta.sessionTitle);

    const extraSpaces = [];
    if (args.spaces !== undefined) {
      requireThat(Array.isArray(args.spaces) && args.spaces.length <= 20, 'spaces must be an array of at most 20 space IDs');
      for (const s of args.spaces) extraSpaces.push(requireSlug(s, 'space'));
    }
    const targetSpaces = [...new Set([DEFAULT_SPACE, ...extraSpaces])];

    const outcome = this.transaction(() => {
      const now = new Date().toISOString();
      const ioKey = `io:${ioChatId}`;

      // Look up by ioChatId / io:<ioChatId> first so materializing onto a target
      // concrete session that already owns a different handle triggers 409 CONFLICT
      // instead of creating split-brain ioChatId ownership.
      let existing = this.db.prepare(`
        SELECT * FROM sessions
        WHERE handle IS NOT NULL
          AND status != 'deregistered'
          AND (
            (json_extract(meta, '$.ioGateway') = 1 AND json_extract(meta, '$.ioChatId') = ?)
            OR session_key = ?
          )
        ORDER BY CASE WHEN status = 'active' THEN 0 WHEN status = 'dormant' THEN 1 ELSE 2 END, last_seen_at DESC
        LIMIT 1
      `).get(ioChatId, ioKey);
      if (!existing && hasConcreteVendor) {
        existing = this.db.prepare(
          "SELECT * FROM sessions WHERE session_key = ? AND handle IS NOT NULL AND status != 'deregistered'"
        ).get(targetSessionKey);
      }

      if (existing) {
        const needsRebind = hasConcreteVendor && existing.session_key !== targetSessionKey;
        if (needsRebind) {
          const conflictTarget = this.db.prepare(
            "SELECT handle, status FROM sessions WHERE session_key = ? AND handle IS NOT NULL AND status != 'deregistered'"
          ).get(targetSessionKey);
          if (conflictTarget && conflictTarget.handle !== existing.handle) {
            throw new JunctionError(
              'CONFLICT',
              `Target session "${targetSessionKey}" already owns active handle "${conflictTarget.handle}"`,
              409
            );
          }
        }

        const existingMeta = parseJsonObject(existing.meta);
        const nextMeta = {
          ...existingMeta,
          ...routeMeta,
          ioGateway: true,
          ioChatId,
          ...(teamRunId ? { teamRunId } : {}),
          ...(workerId ? { workerId } : {}),
        };
        const nextPlatform = mergePlatform(existing.vendor, nextMeta, existing.platform);
        const nextTitle = requestedTitle || existing.session_title || null;
        const existingDescSource = existing.description_source || 'agent';
        const nextDescription = (existingDescSource === 'placeholder' && requestedDescription !== null)
          ? requestedDescription
          : existing.description;

        // Union newly supplied tags and ownedRepos while preserving existing entries (capped at 20).
        const mergedTags = [...parseJsonArray(existing.tags_json)];
        for (const t of requestedTags) {
          if (!mergedTags.includes(t) && mergedTags.length < 20) mergedTags.push(t);
        }
        const mergedRepos = [...parseJsonArray(existing.owned_repos_json)];
        for (const r of requestedRepos) {
          if (!mergedRepos.includes(r) && mergedRepos.length < 20) mergedRepos.push(r);
        }

        const oldRouteKind = initialRouteKind(existing.vendor, existingMeta);
        const nextRouteKind = initialRouteKind(existing.vendor, nextMeta);
        this.db.prepare(`
          UPDATE sessions
          SET description = ?, tags_json = ?, owned_repos_json = ?,
              platform = ?, session_title = ?, meta = ?
          WHERE session_key = ?
        `).run(
          nextDescription,
          JSON.stringify(mergedTags),
          JSON.stringify(mergedRepos),
          nextPlatform,
          nextTitle,
          JSON.stringify(nextMeta),
          existing.session_key
        );
        const rerouted = this.#rerouteQueuedDeliveriesToIo(existing.session_key, oldRouteKind, nextRouteKind, now);

        for (const spaceId of targetSpaces) {
          this.db.prepare(
            'INSERT OR IGNORE INTO spaces(id, name, created_by, created_at) VALUES(?, ?, ?, ?)'
          ).run(spaceId, spaceId, existing.session_key, now);
          this.db.prepare(
            'INSERT OR IGNORE INTO space_members(space_id, session_key, joined_at) VALUES(?, ?, ?)'
          ).run(spaceId, existing.session_key, now);
        }

        const rebindMeta = {
          ...routeMeta,
          ioGateway: true,
          ioChatId,
          ...(teamRunId ? { teamRunId } : {}),
          ...(workerId ? { workerId } : {}),
          ...(requestedTitle ? { sessionTitle: requestedTitle } : {}),
        };
        return {
          created: false,
          existingKey: existing.session_key,
          handle: existing.handle,
          needsRebind,
          rebindMeta,
          rerouted,
        };
      }

      requireThat(requestedHandle, 'handle is required when provisioning a new session');
      requireThat(requestedDescription, 'description is required when provisioning a new session');

      const existingOwner = this.db.prepare(
        "SELECT session_key, status, display_name FROM sessions WHERE handle = ? AND status != 'deregistered'"
      ).get(requestedHandle);
      if (existingOwner && existingOwner.session_key !== targetSessionKey) {
        throw new JunctionError(
          'CONFLICT',
          `Handle "${requestedHandle}" is already owned by session ${existingOwner.session_key} (${existingOwner.display_name || requestedHandle}, status=${existingOwner.status})`,
          409
        );
      }

      const nextMeta = {
        ...routeMeta,
        ioGateway: true,
        ioChatId,
        ...(teamRunId ? { teamRunId } : {}),
        ...(workerId ? { workerId } : {}),
      };
      const platform = detectPlatform(vendor, nextMeta);
      const displayName = requestedDisplayName || requestedHandle;
      const allowUnregistered = requestedOpenIntake ? 1 : 0;
      const existingTombstone = this.db.prepare('SELECT session_key FROM sessions WHERE session_key = ?').get(targetSessionKey);

      if (existingTombstone) {
        this.db.prepare(`
          UPDATE sessions
          SET handle = ?, last_handle = ?, display_name = ?, description = ?,
              description_source = 'placeholder', description_updated_at = NULL,
              tags_json = ?, owned_repos_json = ?, platform = ?, session_title = ?,
              status = 'active', allow_unregistered_senders = ?, meta = ?,
              registered_at = ?, last_seen_at = ?
          WHERE session_key = ?
        `).run(
          requestedHandle, requestedHandle, displayName, requestedDescription,
          JSON.stringify(requestedTags), JSON.stringify(requestedRepos), platform, requestedTitle,
          allowUnregistered, JSON.stringify(nextMeta), now, now, targetSessionKey
        );
      } else {
        this.db.prepare(`
          INSERT INTO sessions(
            session_key, vendor, native_id, handle, last_handle, display_name, description,
            description_source, description_updated_at,
            tags_json, owned_repos_json, platform, session_title, status, allow_unregistered_senders,
            meta, registered_at, last_seen_at
          )
          VALUES(?, ?, ?, ?, ?, ?, ?, 'placeholder', NULL, ?, ?, ?, ?, 'active', ?, ?, ?, ?)
        `).run(
          targetSessionKey, vendor, nativeId, requestedHandle, requestedHandle, displayName, requestedDescription,
          JSON.stringify(requestedTags), JSON.stringify(requestedRepos), platform, requestedTitle,
          allowUnregistered, JSON.stringify(nextMeta), now, now
        );
      }

      for (const spaceId of targetSpaces) {
        this.db.prepare(
          'INSERT OR IGNORE INTO spaces(id, name, created_by, created_at) VALUES(?, ?, ?, ?)'
        ).run(spaceId, spaceId, targetSessionKey, now);
        this.db.prepare(
          'INSERT OR IGNORE INTO space_members(space_id, session_key, joined_at) VALUES(?, ?, ?)'
        ).run(spaceId, targetSessionKey, now);
      }

      return {
        created: true,
        handle: requestedHandle,
        sessionKey: targetSessionKey,
      };
    });

    if (outcome.created) {
      this.events.emit('change');
      return {
        provisioned: true,
        alreadyRegistered: false,
        rebound: false,
        handle: outcome.handle,
        sessionKey: outcome.sessionKey,
        agent: this.#sessionRow(outcome.sessionKey),
      };
    }

    if (outcome.needsRebind) {
      const rebound = this.rebindSession({
        fromSessionKey: outcome.existingKey,
        to: {
          vendor,
          nativeId,
          meta: outcome.rebindMeta,
        },
        reason: 'provision-materialize',
      });
      return {
        provisioned: false,
        alreadyRegistered: true,
        rebound: rebound.rebound,
        handle: outcome.handle,
        sessionKey: targetSessionKey,
        agent: rebound.agent || this.#sessionRow(targetSessionKey),
      };
    }

    if (outcome.rerouted > 0) {
      this.events.emit('change');
    }
    return {
      provisioned: false,
      alreadyRegistered: true,
      rebound: false,
      handle: outcome.handle,
      sessionKey: outcome.existingKey,
      agent: this.#sessionRow(outcome.existingKey),
    };
  }

  /**
   * Cleanly deregister a standing team seat by ioChatId, sessionKey, or handle
   * (with optional teamRunId/workerId guards) and cancel any queued/deferred
   * deliveries so a removed seat is never woken.
   */
  deprovisionSession(args = {}) {
    requirePlainObject(args, ['ioChatId', 'sessionKey', 'handle', 'teamRunId', 'workerId', 'reason']);
    const ioChatId = args.ioChatId !== undefined
      ? requireString(args.ioChatId, 'ioChatId', { min: 1, max: 128 }).trim()
      : null;
    if (args.ioChatId !== undefined) {
      requireThat(ioChatId.length > 0, 'ioChatId must be a non-empty string');
    }
    let sessionKey = null;
    if (args.sessionKey !== undefined) {
      const rawKey = requireString(args.sessionKey, 'sessionKey', { min: 1, max: 260 });
      const parsed = parseSessionKey(rawKey);
      requireThat(parsed, `Invalid sessionKey: ${rawKey}`);
      sessionKey = sessionKeyOf(parsed.vendor, parsed.nativeId);
    }
    const handle = args.handle !== undefined ? requireSlug(args.handle, 'handle') : null;
    const teamRunId = args.teamRunId !== undefined
      ? requireString(args.teamRunId, 'teamRunId', { min: 1, max: 128 }).trim()
      : null;
    const workerId = args.workerId !== undefined
      ? requireString(args.workerId, 'workerId', { min: 1, max: 128 }).trim()
      : null;
    if (args.reason !== undefined) {
      requireString(args.reason, 'reason', { min: 1, max: 120 });
    }
    requireThat(
      Boolean(ioChatId || sessionKey || handle),
      'Provide at least one of ioChatId, sessionKey, or handle'
    );

    const result = this.transaction(() => {
      const now = new Date().toISOString();
      const baseWhere = ["status != 'deregistered'", 'handle IS NOT NULL'];
      const baseParams = [];
      if (sessionKey) {
        baseWhere.push('session_key = ?');
        baseParams.push(sessionKey);
      }
      if (handle) {
        baseWhere.push('handle = ?');
        baseParams.push(handle);
      }
      if (ioChatId) {
        baseWhere.push("(session_key = ? OR (json_extract(meta, '$.ioGateway') = 1 AND json_extract(meta, '$.ioChatId') = ?))");
        baseParams.push(`io:${ioChatId}`, ioChatId);
      }

      const where = [...baseWhere];
      const params = [...baseParams];
      if (teamRunId) {
        where.push("json_extract(meta, '$.teamRunId') = ?");
        params.push(teamRunId);
      }
      if (workerId) {
        where.push("json_extract(meta, '$.workerId') = ?");
        params.push(workerId);
      }

      const matches = this.db.prepare(
        `SELECT session_key, handle, last_handle FROM sessions WHERE ${where.join(' AND ')}`
      ).all(...params);

      if (matches.length === 0) {
        const hasGuard = Boolean(teamRunId || workerId);
        const unguardedMatch = hasGuard
          ? this.db.prepare(`SELECT 1 FROM sessions WHERE ${baseWhere.join(' AND ')} LIMIT 1`).get(...baseParams)
          : null;
        return {
          deprovisioned: false,
          alreadyDeprovisioned: !unguardedMatch,
          guardMismatch: Boolean(unguardedMatch),
          count: 0,
          cancelledDeliveries: 0,
          sessions: [],
        };
      }

      const sessions = [];
      let cancelledDeliveries = 0;
      for (const row of matches) {
        this.db.prepare(`
          UPDATE sessions
          SET handle = NULL,
              last_handle = COALESCE(handle, last_handle),
              status = 'deregistered',
              allow_unregistered_senders = 0
          WHERE session_key = ?
        `).run(row.session_key);
        this.db.prepare('DELETE FROM space_members WHERE session_key = ?').run(row.session_key);
        const cancelled = this.db.prepare(`
          UPDATE deliveries
          SET state = 'failed',
              error = 'Recipient session deprovisioned',
              lease_id = NULL,
              lease_owner = NULL,
              lease_expires_at = NULL,
              lease_prev_state = NULL,
              updated_at = ?
          WHERE recipient_session_key = ?
            AND state IN ('queued', 'deferred', 'leased')
        `).run(now, row.session_key).changes;
        cancelledDeliveries += cancelled;
        sessions.push({
          sessionKey: row.session_key,
          releasedHandle: row.handle,
          lastHandle: row.handle || row.last_handle || null,
        });
      }

      return {
        deprovisioned: true,
        alreadyDeprovisioned: false,
        guardMismatch: false,
        count: sessions.length,
        cancelledDeliveries,
        sessions,
      };
    });

    if (result.deprovisioned) {
      this.events.emit('change');
    }
    return result;
  }

  register(caller, args = {}) {
    // Only verified caller.meta is accepted; untrusted args.meta is rejected.
    requirePlainObject(args, [
      'handle', 'displayName', 'description', 'tags', 'ownedRepos', 'workspace',
      'spaces', 'takeover', 'allowUnregisteredSenders',
    ]);
    // Auto-rebind unopened io:<chatId> seats or lane-switched IO chats before lookup.
    this.#maybeAutoRebindByIoChatId(caller);

    const vendor = caller.vendor;
    const nativeId = caller.nativeId;
    const sessionKey = sessionKeyOf(vendor, nativeId);
    const requestedHandle = args.handle !== undefined ? requireSlug(args.handle, 'handle') : null;
    const takeover = requireOptionalBoolean(args.takeover, false, 'takeover');
    const requestedOpenIntake = args.allowUnregisteredSenders !== undefined
      ? requireOptionalBoolean(args.allowUnregisteredSenders, false, 'allowUnregisteredSenders')
      : null;

    const extraSpaces = [];
    if (args.spaces !== undefined) {
      requireThat(Array.isArray(args.spaces) && args.spaces.length <= 20, 'spaces must be an array of at most 20 space IDs');
      for (const s of args.spaces) extraSpaces.push(requireSlug(s, 'space'));
    }
    const targetSpaces = [...new Set([DEFAULT_SPACE, ...extraSpaces])];
    const rawVerifiedMeta = caller.meta && typeof caller.meta === 'object' ? caller.meta : {};
    const { sessionTitle: rawSessionTitle, ...verifiedMeta } = rawVerifiedMeta;

    const parsedTags = args.tags !== undefined ? normalizeTags(args.tags) : null;
    const parsedRepos = (args.ownedRepos !== undefined || args.workspace !== undefined)
      ? normalizeOwnedRepos(args.ownedRepos, args.workspace)
      : null;

    const outcome = this.transaction(() => {
      const now = new Date().toISOString();
      const existingSelf = this.db.prepare('SELECT * FROM sessions WHERE session_key = ?').get(sessionKey);

      let handle;
      if (requestedHandle !== null) {
        handle = requestedHandle;
      } else if (existingSelf?.handle && existingSelf.status !== 'deregistered') {
        handle = existingSelf.handle;
      } else {
        throw new JunctionError(
          'INVALID_ARGUMENT',
          'handle is required on initial registration',
          400
        );
      }

      const displayName = args.displayName !== undefined
        ? requireString(args.displayName, 'displayName', { min: 1, max: 120 })
        : (existingSelf?.display_name || handle);

      let description;
      let descriptionSource;
      let descriptionUpdatedAt;
      if (args.description !== undefined) {
        description = requireString(args.description, 'description', { min: 1, max: 500 });
        descriptionSource = 'agent';
        descriptionUpdatedAt = now;
      } else if (existingSelf?.description && existingSelf.description.trim().length > 0) {
        description = existingSelf.description;
        descriptionSource = existingSelf.description_source || 'agent';
        descriptionUpdatedAt = existingSelf.description_updated_at ?? null;
      } else {
        throw new JunctionError(
          'INVALID_ARGUMENT',
          'description is required on initial registration (1-2 sentences stating what you manage and when other agents should contact you)',
          400
        );
      }

      const tags = parsedTags !== null ? parsedTags : parseJsonArray(existingSelf?.tags_json);
      const ownedRepos = parsedRepos !== null ? parsedRepos : parseJsonArray(existingSelf?.owned_repos_json);

      const existingOwner = this.db.prepare('SELECT * FROM sessions WHERE handle = ?').get(handle);
      let displaced = null;

      if (existingOwner && existingOwner.session_key !== sessionKey) {
        const ownerStatus = existingOwner.status || 'active';
        const ownerIsActive = ownerStatus === 'active';
        if (ownerIsActive && !takeover) {
          const ownerMeta = parseJsonObject(existingOwner.meta);
          const ownerPlatform = existingOwner.platform || detectPlatform(existingOwner.vendor, ownerMeta);
          const ownerAgo = formatAgo(existingOwner.last_seen_at);
          const descSnippet = existingOwner.description ? ` — "${existingOwner.description.slice(0, 140)}"` : '';
          throw new JunctionError(
            'CONFLICT',
            `Handle "${handle}" is already owned by active session ${existingOwner.session_key} (${existingOwner.display_name || handle}, ${ownerPlatform}, last active ${ownerAgo}${descSnippet}). Pass takeover: true only if you are intentionally replacing them.`,
            409
          );
        }
        // Do not bump last_seen_at on the displaced session so stale sessions stay visibly stale.
        this.db.prepare(
          'UPDATE sessions SET handle = NULL, last_handle = COALESCE(handle, last_handle), allow_unregistered_senders = 0 WHERE session_key = ?'
        ).run(existingOwner.session_key);
        this.db.prepare(
          'INSERT INTO handle_takeovers(handle, old_session_key, new_session_key, created_at) VALUES(?, ?, ?, ?)'
        ).run(handle, existingOwner.session_key, sessionKey, now);
        displaced = {
          sessionKey: existingOwner.session_key,
          vendor: existingOwner.vendor,
          nativeId: existingOwner.native_id,
          status: ownerStatus,
          meta: parseJsonObject(existingOwner.meta),
        };
      }

      const existingMeta = existingSelf ? parseJsonObject(existingSelf.meta) : {};
      const nextMeta = existingSelf
        ? mergeVerifiedSessionMeta(vendor, existingMeta, verifiedMeta)
        : mergeVerifiedSessionMeta(vendor, {}, verifiedMeta);
      const platform = mergePlatform(vendor, nextMeta, existingSelf?.platform || '');
      const sessionTitle = typeof rawSessionTitle === 'string' && rawSessionTitle.trim()
        ? rawSessionTitle.trim().slice(0, 200)
        : (existingSelf?.session_title ?? null);
      const allowUnregisteredSenders = requestedOpenIntake !== null
        ? (requestedOpenIntake ? 1 : 0)
        : (existingSelf?.handle === handle && existingSelf?.allow_unregistered_senders ? 1 : 0);

      if (existingSelf) {
        const oldRouteKind = initialRouteKind(vendor, existingMeta);
        const nextRouteKind = initialRouteKind(vendor, nextMeta);
        this.db.prepare(`
          UPDATE sessions
          SET handle = ?, last_handle = ?, display_name = ?, description = ?,
              description_source = ?, description_updated_at = ?,
              tags_json = ?, owned_repos_json = ?, platform = ?, session_title = ?,
              status = 'active', allow_unregistered_senders = ?, meta = ?, last_seen_at = ?
          WHERE session_key = ?
        `).run(
          handle, handle, displayName, description,
          descriptionSource, descriptionUpdatedAt,
          JSON.stringify(tags), JSON.stringify(ownedRepos), platform, sessionTitle,
          allowUnregisteredSenders, JSON.stringify(nextMeta), now, sessionKey
        );
        this.#rerouteQueuedDeliveriesToIo(sessionKey, oldRouteKind, nextRouteKind, now);
      } else {
        this.db.prepare(`
          INSERT INTO sessions(
            session_key, vendor, native_id, handle, last_handle, display_name, description,
            description_source, description_updated_at,
            tags_json, owned_repos_json, platform, session_title, status, allow_unregistered_senders,
            meta, registered_at, last_seen_at
          )
          VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)
        `).run(
          sessionKey, vendor, nativeId, handle, handle, displayName, description,
          descriptionSource, descriptionUpdatedAt,
          JSON.stringify(tags), JSON.stringify(ownedRepos), platform, sessionTitle,
          allowUnregisteredSenders, JSON.stringify(nextMeta), now, now
        );
      }

      for (const spaceId of targetSpaces) {
        this.db.prepare(
          'INSERT OR IGNORE INTO spaces(id, name, created_by, created_at) VALUES(?, ?, ?, ?)'
        ).run(spaceId, spaceId, sessionKey, now);
        this.db.prepare(
          'INSERT OR IGNORE INTO space_members(space_id, session_key, joined_at) VALUES(?, ?, ?)'
        ).run(spaceId, sessionKey, now);
      }

      // Transfer unacknowledged deliveries for the taken-over handle atomically with fresh delivery IDs and created_at.
      const transferredMessageIds = [];
      let takeoverNoticeId = null;

      if (displaced) {
        const unreadRows = this.db.prepare(`
          SELECT d.id, d.message_id, d.wake, m.space AS message_space
          FROM deliveries d
          JOIN messages m ON m.id = d.message_id
          WHERE d.recipient_session_key = ?
            AND d.state != 'acknowledged'
            AND d.recipient_handle = ?
            AND m.sender_session_key != 'system'
            AND m.sender_session_key != ?
          ORDER BY m.created_at ASC, d.id ASC
        `).all(displaced.sessionKey, handle, sessionKey);

        const newRouteKind = initialRouteKind(vendor, nextMeta);
        const newRouteIoCapable = IO_CAPABLE_ROUTES.has(newRouteKind);
        for (const oldDel of unreadRows) {
          const alreadyRecipient = this.db.prepare(
            'SELECT 1 FROM deliveries WHERE message_id = ? AND recipient_session_key = ?'
          ).get(oldDel.message_id, sessionKey);
          if (alreadyRecipient) continue;

          // Ensure new owner is in the message's space so replyTo always works.
          this.db.prepare(
            'INSERT OR IGNORE INTO space_members(space_id, session_key, joined_at) VALUES(?, ?, ?)'
          ).run(oldDel.message_space, sessionKey, now);

          this.db.prepare('DELETE FROM deliveries WHERE id = ?').run(oldDel.id);
          const freshDeliveryId = randomUUID();
          const delWake = oldDel.wake === 0 ? 0 : 1;
          const delState = (delWake === 0 && !newRouteIoCapable) ? 'deferred' : 'queued';
          this.db.prepare(`
            INSERT INTO deliveries(
              id, message_id, recipient_session_key, recipient_handle, vendor, native_id,
              route_kind, wake, state, attempt, retry_at, created_at, updated_at
            ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)
          `).run(
            freshDeliveryId, oldDel.message_id, sessionKey, handle, vendor, nativeId,
            newRouteKind, delWake, delState, now, now
          );
          transferredMessageIds.push(oldDel.message_id);
        }

        // Notify displaced session unless it is already offline or deregistered.
        if (displaced.status !== 'offline' && displaced.status !== 'deregistered') {
          const msgId = randomUUID();
          const delId = randomUUID();
          const transferSummary = transferredMessageIds.length > 0
            ? `${transferredMessageIds.length} unacknowledged message(s) addressed to "${handle}" were transferred to the new owner.`
            : 'No unacknowledged messages needed transfer.';
          const text = `Your Junction handle "${handle}" was taken over by ${sessionKey} at ${now}. ${transferSummary} Your acknowledged message history remains intact; register a new handle if you need to continue receiving messages.`;
          this.db.prepare(`
            INSERT INTO messages(id, sender_session_key, sender_handle, client_key, space, reply_to, broadcast, text, recipients_json, created_at)
            VALUES(?, 'system', 'system', ?, ?, NULL, 0, ?, ?, ?)
          `).run(msgId, `takeover:${handle}:${msgId}`, DEFAULT_SPACE, text, JSON.stringify([displaced.sessionKey]), now);
          this.db.prepare(`
            INSERT INTO deliveries(
              id, message_id, recipient_session_key, recipient_handle, vendor, native_id,
              route_kind, state, attempt, retry_at, created_at, updated_at
            ) VALUES(?, ?, ?, ?, ?, ?, ?, 'queued', 0, 0, ?, ?)
          `).run(
            delId, msgId, displaced.sessionKey, handle, displaced.vendor, displaced.nativeId,
            initialRouteKind(displaced.vendor, displaced.meta), now, now
          );
          takeoverNoticeId = msgId;
        }
      }

      return {
        agent: this.#sessionRow(sessionKey),
        tookOverFrom: displaced ? displaced.sessionKey : null,
        takeoverNoticeId,
        transferredUnreadCount: transferredMessageIds.length,
        transferredMessageIds,
      };
    });

    this.events.emit('change');
    return outcome;
  }

  unregister(caller, args = {}) {
    requirePlainObject(args, []);
    this.#maybeAutoRebindByIoChatId(caller);
    const sessionKey = sessionKeyOf(caller.vendor, caller.nativeId);
    const result = this.transaction(() => {
      const existing = this.db.prepare('SELECT handle, last_handle, status FROM sessions WHERE session_key = ?').get(sessionKey);
      if (!existing) {
        return {
          unregistered: false,
          alreadyUnregistered: true,
          sessionKey,
          releasedHandle: null,
          lastHandle: null,
        };
      }
      const releasedHandle = existing.handle;
      const lastHandle = existing.handle || existing.last_handle || null;
      this.db.prepare(`
        UPDATE sessions
        SET handle = NULL,
            last_handle = COALESCE(handle, last_handle),
            status = 'deregistered',
            allow_unregistered_senders = 0
        WHERE session_key = ?
      `).run(sessionKey);
      this.db.prepare('DELETE FROM space_members WHERE session_key = ?').run(sessionKey);
      return {
        unregistered: true,
        alreadyUnregistered: existing.status === 'deregistered',
        sessionKey,
        releasedHandle,
        lastHandle,
      };
    });
    this.events.emit('change');
    return result;
  }

  manageSpace(caller, args = {}) {
    requirePlainObject(args, ['action', 'space', 'name', 'defaultWake']);
    this.syncCallerMeta(caller);
    const sessionKey = sessionKeyOf(caller.vendor, caller.nativeId);
    const rawSelf = this.db.prepare('SELECT * FROM sessions WHERE session_key = ?').get(sessionKey);
    if (rawSelf?.status === 'deregistered') {
      const hint = this.#buildDeregisteredHint(rawSelf);
      throw new JunctionError('DEREGISTERED', hint.hint, 403);
    }
    const self = this.#formatSessionRow(rawSelf, { includeMeta: true });
    requireThat(self, 'Call register first before managing spaces', 'UNREGISTERED', 403);

    const action = requireString(args.action, 'action');
    requireThat(['list', 'create', 'join', 'leave', 'update'].includes(action), 'action must be list, create, join, leave, or update');

    if (action === 'list') {
      requireThat(args.defaultWake === undefined, 'defaultWake is only valid for action "create" or "update"');
      return { spaces: this.listSpaces(), joined: self.spaces };
    }

    const spaceId = requireSlug(args.space, 'space');
    const now = new Date().toISOString();

    if (action === 'create') {
      const name = args.name !== undefined ? requireString(args.name, 'name', { min: 1, max: 120 }) : spaceId;
      const requestedDefaultWake = args.defaultWake !== undefined
        ? requireOptionalBoolean(args.defaultWake, true, 'defaultWake')
        : true;
      requireThat(
        !(spaceId === DEFAULT_SPACE && requestedDefaultWake === false),
        `Cannot set defaultWake: false on default space "${DEFAULT_SPACE}"`
      );
      return this.transaction(() => {
        const existing = this.db.prepare('SELECT * FROM spaces WHERE id = ?').get(spaceId);
        if (!existing) {
          this.db.prepare('INSERT INTO spaces(id, name, default_wake, created_by, created_at) VALUES(?, ?, ?, ?, ?)')
            .run(spaceId, name, requestedDefaultWake ? 1 : 0, sessionKey, now);
        }
        this.db.prepare('INSERT OR IGNORE INTO space_members(space_id, session_key, joined_at) VALUES(?, ?, ?)')
          .run(spaceId, sessionKey, now);
        return {
          space: spaceId,
          name: existing?.name || name,
          defaultWake: existing ? Boolean(existing.default_wake) : requestedDefaultWake,
          created: !existing,
          joined: true,
        };
      });
    }

    if (action === 'update') {
      requireThat(args.name !== undefined || args.defaultWake !== undefined, 'Provide name and/or defaultWake when updating a space');
      const nextNameArg = args.name !== undefined ? requireString(args.name, 'name', { min: 1, max: 120 }) : null;
      const nextDefaultWakeArg = args.defaultWake !== undefined
        ? requireOptionalBoolean(args.defaultWake, true, 'defaultWake')
        : null;
      requireThat(
        !(spaceId === DEFAULT_SPACE && nextDefaultWakeArg === false),
        `Cannot set defaultWake: false on default space "${DEFAULT_SPACE}"`
      );
      return this.transaction(() => {
        const existing = this.db.prepare('SELECT * FROM spaces WHERE id = ?').get(spaceId);
        requireThat(existing, `Space "${spaceId}" does not exist`, 'NOT_FOUND', 404);
        requireThat(
          this.db.prepare('SELECT 1 FROM space_members WHERE space_id = ? AND session_key = ?').get(spaceId, sessionKey),
          `You must be a member of space "${spaceId}" to update it`,
          'FORBIDDEN',
          403
        );
        const nextName = nextNameArg !== null ? nextNameArg : existing.name;
        const nextDefaultWake = nextDefaultWakeArg !== null ? nextDefaultWakeArg : Boolean(existing.default_wake);
        this.db.prepare('UPDATE spaces SET name = ?, default_wake = ? WHERE id = ?')
          .run(nextName, nextDefaultWake ? 1 : 0, spaceId);
        return {
          space: spaceId,
          name: nextName,
          defaultWake: nextDefaultWake,
          updated: true,
        };
      });
    }

    requireThat(args.defaultWake === undefined, 'defaultWake is only valid for action "create" or "update"');

    if (action === 'join') {
      return this.transaction(() => {
        const existing = this.db.prepare('SELECT * FROM spaces WHERE id = ?').get(spaceId);
        requireThat(existing, `Space "${spaceId}" does not exist. Create it first with action: "create".`, 'NOT_FOUND', 404);
        this.db.prepare('INSERT OR IGNORE INTO space_members(space_id, session_key, joined_at) VALUES(?, ?, ?)')
          .run(spaceId, sessionKey, now);
        return { space: spaceId, name: existing.name, defaultWake: Boolean(existing.default_wake), joined: true };
      });
    }

    requireThat(spaceId !== DEFAULT_SPACE, `Cannot leave default space "${DEFAULT_SPACE}"`);
    this.db.prepare('DELETE FROM space_members WHERE space_id = ? AND session_key = ?')
      .run(spaceId, sessionKey);
    return { space: spaceId, joined: false };
  }

  listSpaces() {
    return this.db.prepare(`
      SELECT s.id, s.name, s.default_wake, s.created_at, COUNT(m.session_key) AS member_count
      FROM spaces s
      LEFT JOIN space_members m ON m.space_id = s.id
      GROUP BY s.id
      ORDER BY s.id
    `).all().map((r) => ({
      id: r.id,
      name: r.name,
      defaultWake: Boolean(r.default_wake),
      memberCount: r.member_count,
      createdAt: r.created_at,
    }));
  }

  listAgents(caller, args = {}) {
    requirePlainObject(args, ['space', 'query', 'includeInactive', 'includeUnnamed', 'verbose']);
    if (caller) this.syncCallerMeta(caller);
    const space = args.space !== undefined ? requireSlug(args.space, 'space') : null;
    const query = args.query !== undefined ? requireString(args.query, 'query', { min: 1, max: 200 }).toLowerCase() : null;
    const queryTokens = query ? query.split(/\s+/).filter(Boolean) : [];
    const includeInactive = requireOptionalBoolean(args.includeInactive, false, 'includeInactive');
    const includeUnnamed = requireOptionalBoolean(args.includeUnnamed, false, 'includeUnnamed');
    const verbose = requireOptionalBoolean(args.verbose, false, 'verbose');

    let rows;
    if (space) {
      requireThat(this.db.prepare('SELECT 1 FROM spaces WHERE id = ?').get(space), `Space "${space}" does not exist`, 'NOT_FOUND', 404);
      rows = this.db.prepare(`
        SELECT s.* FROM sessions s
        JOIN space_members m ON m.session_key = s.session_key
        WHERE m.space_id = ?
      `).all(space);
    } else {
      rows = this.db.prepare('SELECT * FROM sessions').all();
    }

    const nowMs = Date.now();
    const isAdminHttp = caller === null;
    const agents = rows
      .filter((r) => {
        const status = r.status || 'active';
        if (includeInactive) return true;
        if (includeUnnamed) return status === 'active' || status === 'dormant';
        return r.handle !== null && (status === 'active' || status === 'dormant');
      })
      .map((r) => {
        const formatted = this.#formatSessionRow(r, { includeMeta: false, nowMs });
        if (isAdminHttp && verbose) {
          const parsedMeta = parseJsonObject(r.meta);
          const safeMeta = {};
          if (typeof parsedMeta.ioGateway === 'boolean') safeMeta.ioGateway = parsedMeta.ioGateway;
          if (typeof parsedMeta.ioChatId === 'string' && parsedMeta.ioChatId) safeMeta.ioChatId = parsedMeta.ioChatId;
          if (typeof parsedMeta.teamRunId === 'string' && parsedMeta.teamRunId) safeMeta.teamRunId = parsedMeta.teamRunId;
          if (typeof parsedMeta.workerId === 'string' && parsedMeta.workerId) safeMeta.workerId = parsedMeta.workerId;
          formatted.meta = safeMeta;
        }
        return formatted;
      })
      .filter((a) => {
        if (!queryTokens.length) return true;
        const haystack = [
          a.handle || '',
          a.lastHandle || '',
          a.displayName || '',
          a.sessionTitle || '',
          a.description || '',
          a.platform || '',
          a.vendor || '',
          ...a.tags,
          ...a.ownedRepos,
        ].join(' ').toLowerCase();
        return queryTokens.every((tok) => haystack.includes(tok));
      })
      .sort((a, b) => {
        const rankDiff = (STATUS_SORT_RANK[a.status] ?? 9) - (STATUS_SORT_RANK[b.status] ?? 9);
        if (rankDiff !== 0) return rankDiff;
        const aName = a.handle || a.lastHandle || a.sessionKey;
        const bName = b.handle || b.lastHandle || b.sessionKey;
        return aName.localeCompare(bName);
      });

    const selfKey = caller ? sessionKeyOf(caller.vendor, caller.nativeId) : null;
    const rawSelf = selfKey ? this.db.prepare('SELECT * FROM sessions WHERE session_key = ?').get(selfKey) : null;
    const deregisteredHint = this.#buildDeregisteredHint(rawSelf);

    if (verbose) {
      return {
        you: rawSelf ? this.#formatSessionRow(rawSelf, { includeMeta: true, nowMs }) : null,
        ...(deregisteredHint ? { deregisteredHint } : {}),
        space: space || 'all',
        ...(query ? { query } : {}),
        spaces: this.listSpaces(),
        agents,
        observedAt: new Date(nowMs).toISOString(),
      };
    }

    const includeDescription = Boolean(query);
    const compactAgents = agents.map((a) => this.#formatCompactAgent(a, { includeDescription }));
    return {
      you: this.#formatCompactSelf(rawSelf),
      ...(deregisteredHint ? { deregisteredHint } : {}),
      ...(space ? { space } : {}),
      ...(query ? { query } : {}),
      spaces: this.listSpaces().map((s) => s.id),
      count: compactAgents.length,
      agents: compactAgents,
    };
  }

  sendMessage(caller, args = {}) {
    requirePlainObject(args, ['recipients', 'text', 'space', 'replyTo', 'broadcast', 'clientMessageId', 'wake']);
    this.syncCallerMeta(caller);
    const senderKey = sessionKeyOf(caller.vendor, caller.nativeId);
    const rawSender = this.db.prepare('SELECT * FROM sessions WHERE session_key = ?').get(senderKey);
    const sender = this.#formatSessionRow(rawSender, { includeMeta: true });
    const isRegisteredSender = Boolean(sender && sender.handle && rawSender?.status !== 'deregistered');
    const rawVerifiedMeta = caller.meta && typeof caller.meta === 'object' ? caller.meta : {};

    const throwUnregistered = (reason) => {
      if (rawSender?.status === 'deregistered') {
        const hint = this.#buildDeregisteredHint(rawSender);
        throw new JunctionError('DEREGISTERED', hint.hint, 403);
      }
      throw new JunctionError('UNREGISTERED', reason || 'Call register with a handle before sending messages', 403);
    };

    const text = requireUtf8String(args.text, 'text', { minBytes: 1, maxBytes: MAX_MESSAGE_BYTES });
    const clientKey = args.clientMessageId !== undefined
      ? requireString(args.clientMessageId, 'clientMessageId', { min: 1, max: 200 })
      : randomUUID();
    const broadcast = requireOptionalBoolean(args.broadcast, false, 'broadcast');
    const requestedWake = args.wake !== undefined ? requireOptionalBoolean(args.wake, true, 'wake') : null;

    const result = this.transaction(() => {
      let spaceId = args.space !== undefined ? requireSlug(args.space, 'space') : DEFAULT_SPACE;
      let replyTo = null;
      let parent = null;
      let targetSpecs = args.recipients;

      if (broadcast) {
        requireThat(args.recipients === undefined, 'broadcast cannot be combined with explicit recipients');
        if (!isRegisteredSender) {
          throwUnregistered('Unregistered sessions cannot broadcast; register a handle first.');
        }
      }

      if (args.replyTo !== undefined) {
        replyTo = requireString(args.replyTo, 'replyTo', { min: 1, max: 200 });
        if (!isRegisteredSender) {
          const wasRecipient = Boolean(
            this.db.prepare('SELECT 1 FROM deliveries WHERE message_id = ? AND recipient_session_key = ?').get(replyTo, senderKey)
          );
          if (!wasRecipient) {
            throwUnregistered('Unregistered sessions can only replyTo messages addressed to them from an open-intake handle (allowUnregisteredSenders: true).');
          }
          parent = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(replyTo);
          if (!parent || parent.space !== DEFAULT_SPACE) {
            throwUnregistered(`Unregistered sessions can only reply in space "${DEFAULT_SPACE}".`);
          }
          if (args.space !== undefined && spaceId !== DEFAULT_SPACE) {
            throwUnregistered(`Unregistered sessions can only send to open-intake agents in space "${DEFAULT_SPACE}".`);
          }
          spaceId = parent.space;
          if (targetSpecs === undefined && !broadcast) {
            requireThat(parent.sender_session_key !== 'system', 'Cannot reply directly to a system message without explicit recipients');
            targetSpecs = [parent.sender_session_key];
          }
        } else {
          parent = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(replyTo);
          requireThat(parent, `Parent message "${replyTo}" not found`, 'NOT_FOUND', 404);
          const isSenderOrRecipient = parent.sender_session_key === senderKey
            || !!this.db.prepare('SELECT 1 FROM deliveries WHERE message_id = ? AND recipient_session_key = ?').get(replyTo, senderKey);
          requireThat(isSenderOrRecipient, 'Cannot reply to a message you were not part of', 'FORBIDDEN', 403);
          if (args.space !== undefined) {
            requireThat(spaceId === parent.space, `replyTo belongs to space "${parent.space}", not "${spaceId}"`);
          }
          spaceId = parent.space;
          if (targetSpecs === undefined && !broadcast) {
            requireThat(parent.sender_session_key !== 'system', 'Cannot reply directly to a system message without explicit recipients');
            targetSpecs = [parent.sender_session_key];
          }
        }
      }

      if (!isRegisteredSender && spaceId !== DEFAULT_SPACE) {
        throwUnregistered(`Unregistered sessions can only send to open-intake agents in space "${DEFAULT_SPACE}".`);
      }

      const spaceRow = this.db.prepare('SELECT id, default_wake FROM spaces WHERE id = ?').get(spaceId);
      requireThat(spaceRow, `Space "${spaceId}" does not exist`, 'NOT_FOUND', 404);
      const wake = requestedWake !== null ? requestedWake : Boolean(spaceRow.default_wake);
      if (isRegisteredSender) {
        requireThat(
          this.db.prepare('SELECT 1 FROM space_members WHERE space_id = ? AND session_key = ?').get(spaceId, senderKey),
          `You are not a member of space "${spaceId}". Join it with manage_space first.`,
          'FORBIDDEN',
          403
        );
      }

      // Resolve explicit recipients before checking idempotency so changed recipients trigger 409 CONFLICT.
      let resolvedTargets = null;
      let recipientKeys = null;
      const parentSenderMeta = parent?.sender_meta_json ? parseJsonObject(parent.sender_meta_json) : null;
      if (!broadcast) {
        if (!Array.isArray(targetSpecs) || targetSpecs.length < 1 || targetSpecs.length > 64) {
          if (!isRegisteredSender) {
            throwUnregistered('Call register with a handle before sending messages');
          }
          throw new JunctionError('INVALID_ARGUMENT', 'recipients must be an array of 1..64 handles or sessionKeys', 400);
        }
        const specs = targetSpecs.map((spec) => requireString(spec, 'recipient', { min: 1, max: 200 }));
        const byKey = new Map();
        for (const s of specs) {
          const row = this.db.prepare('SELECT * FROM sessions WHERE handle = ? OR session_key = ?').get(s, s);
          if (!isRegisteredSender) {
            const isOpenIntake = Boolean(
              row
              && row.handle
              && row.status !== 'deregistered'
              && row.allow_unregistered_senders === 1
              && this.db.prepare('SELECT 1 FROM space_members WHERE space_id = ? AND session_key = ?').get(spaceId, row.session_key)
            );
            if (!isOpenIntake) {
              throwUnregistered(
                'Call register with a handle before sending messages (or send only to recipients registered with allowUnregisteredSenders: true)'
              );
            }
            byKey.set(row.session_key, row);
          } else {
            const isActiveSpaceMember = Boolean(
              row
              && row.status !== 'deregistered'
              && this.db.prepare('SELECT 1 FROM space_members WHERE space_id = ? AND session_key = ?').get(spaceId, row.session_key)
            );
            if (isActiveSpaceMember) {
              byKey.set(row.session_key, row);
            } else if (
              parent
              && s === parent.sender_session_key
              && parent.sender_session_key !== 'system'
              && (parentSenderMeta?.registered === false || Boolean(parent.sender_route_meta_json))
            ) {
              const parsedKey = parseSessionKey(parent.sender_session_key);
              requireThat(parsedKey, `Recipient "${s}" is not registered`, 'NOT_FOUND', 404);
              const ephemeralMeta = parent.sender_route_meta_json
                ? extractRouteMeta(parseJsonObject(parent.sender_route_meta_json))
                : (row
                    ? extractRouteMeta(parseJsonObject(row.meta))
                    : inferRouteMetaFromPlatform(parsedKey.vendor, parentSenderMeta?.platform));
              if (initialRouteKind(parsedKey.vendor, ephemeralMeta) === 'pull-antigravity' && !ephemeralMeta.recordsDir) {
                throw new JunctionError(
                  'NOT_FOUND',
                  `Cannot reply to unregistered Antigravity session "${s}" without captured route metadata`,
                  404
                );
              }
              const ephemeralMetaJson = JSON.stringify(ephemeralMeta);
              byKey.set(parent.sender_session_key, {
                session_key: parent.sender_session_key,
                handle: null,
                vendor: parsedKey.vendor,
                native_id: parsedKey.nativeId,
                meta: ephemeralMetaJson,
                ephemeralMetaJson,
              });
            } else {
              requireThat(row, `Recipient "${s}" is not registered`, 'NOT_FOUND', 404);
              requireThat(row.status !== 'deregistered', `Recipient "${s}" is deregistered`, 'NOT_FOUND', 404);
              requireThat(
                this.db.prepare('SELECT 1 FROM space_members WHERE space_id = ? AND session_key = ?').get(spaceId, row.session_key),
                `Recipient "${row.handle || row.session_key}" is not a member of space "${spaceId}"`,
                'FORBIDDEN',
                403
              );
            }
          }
        }
        resolvedTargets = [...byKey.values()].sort((a, b) => a.session_key.localeCompare(b.session_key));
        recipientKeys = resolvedTargets.map((r) => r.session_key);
      }

      const prior = this.db.prepare('SELECT * FROM messages WHERE sender_session_key = ? AND client_key = ?')
        .get(senderKey, clientKey);

      if (prior) {
        const recipientsMatch = broadcast || prior.recipients_json === JSON.stringify(recipientKeys);
        const same = prior.text === text
          && prior.space === spaceId
          && (prior.reply_to ?? null) === (replyTo ?? null)
          && Boolean(prior.broadcast) === broadcast
          && Boolean(prior.wake) === wake
          && recipientsMatch;
        requireThat(same, 'clientMessageId was already used with a different payload', 'CONFLICT', 409);
        return {
          ...this.readReceipt(caller, { messageId: prior.id }, { syncMeta: false }),
          replayed: true,
        };
      }

      if (broadcast) {
        // Waking broadcasts target active agents only (never waking dormant/offline agents).
        // Silent broadcasts (wake: false) also reach dormant space members without waking them.
        const members = wake
          ? this.db.prepare(`
              SELECT s.* FROM sessions s
              JOIN space_members m ON m.session_key = s.session_key
              WHERE m.space_id = ?
                AND s.handle IS NOT NULL
                AND s.status = 'active'
                AND s.session_key != ?
              ORDER BY s.session_key
            `).all(spaceId, senderKey)
          : this.db.prepare(`
              SELECT s.* FROM sessions s
              JOIN space_members m ON m.session_key = s.session_key
              WHERE m.space_id = ?
                AND s.handle IS NOT NULL
                AND s.status IN ('active', 'dormant')
                AND s.session_key != ?
              ORDER BY s.session_key
            `).all(spaceId, senderKey);
        requireThat(
          members.length > 0,
          wake
            ? `No other active registered agents in space "${spaceId}" to broadcast to`
            : `No other active or dormant registered agents in space "${spaceId}" to broadcast to`,
          'NOT_FOUND',
          404
        );
        resolvedTargets = members;
        recipientKeys = resolvedTargets.map((r) => r.session_key);
      }

      const messageId = randomUUID();
      const now = new Date().toISOString();
      const rawTitle = typeof rawVerifiedMeta.sessionTitle === 'string' && rawVerifiedMeta.sessionTitle.trim()
        ? rawVerifiedMeta.sessionTitle.replace(/\s+/g, ' ').trim().slice(0, 200)
        : null;
      const fallbackTitle = typeof rawSender?.session_title === 'string' && rawSender.session_title.trim()
        ? rawSender.session_title.replace(/\s+/g, ' ').trim().slice(0, 200)
        : null;
      const unregisteredStatus = rawSender
        ? (rawSender.status === 'deregistered' ? 'deregistered' : 'displaced')
        : 'unregistered';
      const senderMeta = isRegisteredSender
        ? null
        : {
            registered: false,
            vendor: caller.vendor,
            platform: rawSender?.platform || detectPlatform(caller.vendor, rawVerifiedMeta),
            sessionTitle: rawTitle || fallbackTitle || null,
            ...(unregisteredStatus !== 'unregistered' ? { senderStatus: unregisteredStatus } : {}),
            ...(rawSender?.last_handle ? { lastHandle: rawSender.last_handle } : {}),
          };
      const senderRouteMetaJson = isRegisteredSender
        ? null
        : JSON.stringify(extractRouteMeta({
            ...(rawSender ? parseJsonObject(rawSender.meta) : {}),
            ...rawVerifiedMeta,
          }));
      const senderHandle = isRegisteredSender ? sender.handle : senderKey;

      this.db.prepare(`
        INSERT INTO messages(id, sender_session_key, sender_handle, client_key, space, reply_to, broadcast, wake, text, recipients_json, sender_meta_json, sender_route_meta_json, created_at)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        messageId, senderKey, senderHandle, clientKey, spaceId,
        replyTo, broadcast ? 1 : 0, wake ? 1 : 0, text, JSON.stringify(recipientKeys),
        senderMeta ? JSON.stringify(senderMeta) : null, senderRouteMetaJson, now
      );

      let queuedCount = 0;
      const warnings = [];
      for (const target of resolvedTargets) {
        const meta = parseJsonObject(target.meta);
        const deliveryId = randomUUID();
        const routeKind = initialRouteKind(target.vendor, meta);
        const initialState = (!wake && !IO_CAPABLE_ROUTES.has(routeKind)) ? 'deferred' : 'queued';
        if (initialState === 'queued') queuedCount += 1;
        const targetPlatform = target.platform || detectPlatform(target.vendor, meta);
        if (wake && routeKind === 'pull-antigravity' && targetPlatform === 'Antigravity CLI') {
          warnings.push(
            `Recipient "${target.handle || target.session_key}" is registered as Antigravity CLI (pull-antigravity); idle wakes only deliver if a local agy relay is attached to that session.`
          );
        }
        this.db.prepare(`
          INSERT INTO deliveries(
            id, message_id, recipient_session_key, recipient_handle, vendor, native_id,
            route_kind, recipient_meta_json, wake, state, attempt, retry_at, created_at, updated_at
          ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)
        `).run(
          deliveryId, messageId, target.session_key, target.handle || target.session_key,
          target.vendor, target.native_id, routeKind,
          target.ephemeralMetaJson ?? null, wake ? 1 : 0, initialState, now, now
        );
      }

      if (isRegisteredSender) {
        this.db.prepare('UPDATE sessions SET last_seen_at = ? WHERE session_key = ?').run(now, senderKey);
      }

      return {
        receipt: {
          ...this.readReceipt(caller, { messageId }, { syncMeta: false }),
          ...(warnings.length > 0 ? { warnings } : {}),
          replayed: false,
        },
        shouldNotifyDispatcher: queuedCount > 0,
      };
    });

    if (result.shouldNotifyDispatcher) {
      this.events.emit('change');
    }
    return result.receipt ?? result;
  }

  readMessages(caller, args = {}) {
    requirePlainObject(args, ['messageId', 'space', 'unreadOnly', 'limit', 'markAck']);
    this.syncCallerMeta(caller);
    const sessionKey = sessionKeyOf(caller.vendor, caller.nativeId);
    const rawSelf = this.db.prepare('SELECT * FROM sessions WHERE session_key = ?').get(sessionKey);
    if (!rawSelf) {
      const hasDeliveries = Boolean(
        this.db.prepare('SELECT 1 FROM deliveries WHERE recipient_session_key = ? LIMIT 1').get(sessionKey)
      );
      requireThat(hasDeliveries, 'Call register first before reading messages', 'UNREGISTERED', 403);
    }
    const deregisteredHint = this.#buildDeregisteredHint(rawSelf);

    const limit = requireInt(args.limit, 20, 1, 50, 'limit');
    const unreadOnly = requireOptionalBoolean(args.unreadOnly, args.messageId === undefined, 'unreadOnly');
    const markAck = requireOptionalBoolean(args.markAck, false, 'markAck');

    let rows;
    if (args.messageId !== undefined) {
      const messageId = requireString(args.messageId, 'messageId');
      rows = this.db.prepare(`
        SELECT d.id AS delivery_id, d.state, d.read_at, d.acked_at, d.created_at AS delivered_created_at,
               m.id AS message_id, m.sender_handle, m.sender_session_key, m.sender_meta_json, m.space, m.reply_to, m.broadcast, m.wake, m.text, m.created_at
        FROM deliveries d
        JOIN messages m ON m.id = d.message_id
        WHERE d.recipient_session_key = ? AND m.id = ?
      `).all(sessionKey, messageId);
    } else {
      const clauses = ['d.recipient_session_key = ?'];
      const params = [sessionKey];
      if (args.space !== undefined) {
        clauses.push('m.space = ?');
        params.push(requireSlug(args.space, 'space'));
      }
      if (unreadOnly) {
        clauses.push("d.state != 'acknowledged'");
      }
      params.push(limit);
      rows = this.db.prepare(`
        SELECT d.id AS delivery_id, d.state, d.read_at, d.acked_at, d.created_at AS delivered_created_at,
               m.id AS message_id, m.sender_handle, m.sender_session_key, m.sender_meta_json, m.space, m.reply_to, m.broadcast, m.wake, m.text, m.created_at
        FROM deliveries d
        JOIN messages m ON m.id = d.message_id
        WHERE ${clauses.join(' AND ')}
        ORDER BY m.created_at ASC, m.id ASC
        LIMIT ?
      `).all(...params);
    }

    const needsReadStamp = rows.some((r) => !r.read_at);
    const needsAck = markAck && rows.some((r) => r.state !== 'acknowledged');
    if (rows.length > 0 && (needsReadStamp || needsAck)) {
      const now = new Date().toISOString();
      this.transaction(() => {
        for (const r of rows) {
          if (markAck && r.state !== 'acknowledged') {
            this.db.prepare(`
              UPDATE deliveries
              SET state = 'acknowledged', read_at = COALESCE(read_at, ?), acked_at = ?, updated_at = ?,
                  lease_id = NULL, lease_owner = NULL, lease_expires_at = NULL, lease_prev_state = NULL
              WHERE id = ?
            `).run(now, now, now, r.delivery_id);
            r.state = 'acknowledged';
            r.read_at = r.read_at || now;
            r.acked_at = now;
          } else if (!r.read_at) {
            this.db.prepare('UPDATE deliveries SET read_at = COALESCE(read_at, ?) WHERE id = ?')
              .run(now, r.delivery_id);
            r.read_at = now;
          }
        }
      });
      if (needsAck) {
        this.events.emit('change');
      }
    }

    return {
      ...(deregisteredHint ? { deregisteredHint } : {}),
      messages: rows.map((r) => {
        const senderMeta = r.sender_meta_json ? parseJsonObject(r.sender_meta_json) : null;
        return {
          messageId: r.message_id,
          deliveryId: r.delivery_id,
          sender: r.sender_handle,
          senderSessionKey: r.sender_session_key,
          ...(senderMeta ? { senderMeta } : {}),
          space: r.space,
          replyTo: r.reply_to,
          broadcast: Boolean(r.broadcast),
          wake: r.wake !== 0,
          text: r.text,
          state: r.state,
          createdAt: r.created_at,
          readAt: r.read_at ?? null,
          ackedAt: r.acked_at,
        };
      }),
    };
  }

  ackMessage(caller, args = {}) {
    requirePlainObject(args, ['messageId', 'messageIds']);
    this.syncCallerMeta(caller);
    const sessionKey = sessionKeyOf(caller.vendor, caller.nativeId);
    const rawSelf = this.db.prepare('SELECT * FROM sessions WHERE session_key = ?').get(sessionKey);
    if (!rawSelf) {
      const hasDeliveries = Boolean(
        this.db.prepare('SELECT 1 FROM deliveries WHERE recipient_session_key = ? LIMIT 1').get(sessionKey)
      );
      requireThat(hasDeliveries, 'Call register first before acknowledging messages', 'UNREGISTERED', 403);
    }
    const deregisteredHint = this.#buildDeregisteredHint(rawSelf);

    const ids = [];
    if (args.messageId !== undefined) ids.push(requireString(args.messageId, 'messageId'));
    if (args.messageIds !== undefined) {
      requireThat(Array.isArray(args.messageIds) && args.messageIds.length >= 1 && args.messageIds.length <= 50, 'messageIds must be 1..50 strings');
      for (const id of args.messageIds) ids.push(requireString(id, 'messageId'));
    }
    requireThat(ids.length > 0, 'Provide messageId or messageIds');

    const uniqueIds = [...new Set(ids)];
    const now = new Date().toISOString();
    const acknowledged = this.transaction(() => {
      const out = [];
      for (const messageId of uniqueIds) {
        const row = this.db.prepare(
          'SELECT * FROM deliveries WHERE message_id = ? AND recipient_session_key = ?'
        ).get(messageId, sessionKey);
        requireThat(row, `No delivery for message "${messageId}" addressed to this session`, 'NOT_FOUND', 404);
        if (row.state !== 'acknowledged') {
          this.db.prepare(`
            UPDATE deliveries
            SET state = 'acknowledged', acked_at = ?, updated_at = ?,
                lease_id = NULL, lease_owner = NULL, lease_expires_at = NULL, lease_prev_state = NULL
            WHERE id = ?
          `).run(now, now, row.id);
        }
        out.push({ messageId, deliveryId: row.id, state: 'acknowledged', ackedAt: row.acked_at || now });
      }
      return out;
    });

    this.events.emit('change');
    return {
      ...(deregisteredHint ? { deregisteredHint } : {}),
      acknowledged,
    };
  }

  readReceipt(caller, args = {}, { syncMeta = true } = {}) {
    requirePlainObject(args, ['messageId']);
    if (syncMeta) this.syncCallerMeta(caller);
    const sessionKey = sessionKeyOf(caller.vendor, caller.nativeId);
    const messageId = requireString(args.messageId, 'messageId');
    const message = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(messageId);
    requireThat(message, `Message "${messageId}" not found`, 'NOT_FOUND', 404);
    const deliveries = this.db.prepare('SELECT * FROM deliveries WHERE message_id = ? ORDER BY recipient_handle').all(messageId);
    const allowed = message.sender_session_key === sessionKey
      || deliveries.some((d) => d.recipient_session_key === sessionKey);
    requireThat(allowed, 'Only the sender or an addressed recipient may view this receipt', 'FORBIDDEN', 403);

    const rawSelf = this.db.prepare('SELECT * FROM sessions WHERE session_key = ?').get(sessionKey);
    const deregisteredHint = this.#buildDeregisteredHint(rawSelf);

    const senderMeta = message.sender_meta_json ? parseJsonObject(message.sender_meta_json) : null;

    return {
      ...(deregisteredHint ? { deregisteredHint } : {}),
      messageId: message.id,
      space: message.space,
      sender: message.sender_handle,
      ...(senderMeta ? { senderMeta } : {}),
      replyTo: message.reply_to,
      broadcast: Boolean(message.broadcast),
      wake: message.wake !== 0,
      createdAt: message.created_at,
      deliveries: deliveries.map((d) => ({
        deliveryId: d.id,
        recipient: d.recipient_handle,
        recipientSessionKey: d.recipient_session_key,
        vendor: d.vendor,
        routeKind: d.route_kind,
        wake: d.wake !== 0,
        deferred: Boolean(d.state === 'deferred' || (d.wake === 0 && d.state === 'delivered')),
        state: d.state,
        attempt: d.attempt,
        evidence: d.evidence ? JSON.parse(d.evidence) : null,
        error: d.error,
        queuedAt: d.created_at,
        sentAt: d.sent_at ?? null,
        deliveredAt: d.delivered_at ?? null,
        readAt: d.read_at ?? null,
        ackedAt: d.acked_at ?? null,
        updatedAt: d.updated_at,
      })),
    };
  }

  /**
   * Read-only batch delivery receipt lookup for local loopback proxies/dashboards.
   * Returns only delivery lifecycle states and timestamps — never message body text
   * or internal delivery evidence/paths.
   */
  getReceiptsBatch(rawMessageIds) {
    requireThat(
      Array.isArray(rawMessageIds) && rawMessageIds.length >= 1 && rawMessageIds.length <= MAX_RECEIPT_BATCH,
      `messageIds must contain 1..${MAX_RECEIPT_BATCH} message IDs`
    );
    const uniqueIds = [];
    const seen = new Set();
    for (const rawId of rawMessageIds) {
      const id = requireString(rawId, 'messageId', { min: 1, max: 200 });
      if (!seen.has(id)) {
        seen.add(id);
        uniqueIds.push(id);
      }
    }

    this.reclaimExpiredLeases();
    const placeholders = uniqueIds.map(() => '?').join(',');
    const messageRows = this.db.prepare(`
      SELECT id, space, sender_handle, reply_to, broadcast, wake, created_at
      FROM messages
      WHERE id IN (${placeholders})
    `).all(...uniqueIds);

    const deliveryRows = this.db.prepare(`
      SELECT id, message_id, recipient_handle, recipient_session_key, vendor, route_kind,
             wake, state, attempt, created_at, sent_at, delivered_at, read_at, acked_at, updated_at
      FROM deliveries
      WHERE message_id IN (${placeholders})
      ORDER BY message_id ASC, recipient_handle ASC, id ASC
    `).all(...uniqueIds);

    const deliveriesByMessage = new Map();
    for (const d of deliveryRows) {
      let list = deliveriesByMessage.get(d.message_id);
      if (!list) {
        list = [];
        deliveriesByMessage.set(d.message_id, list);
      }
      list.push({
        deliveryId: d.id,
        recipient: d.recipient_handle,
        recipientSessionKey: d.recipient_session_key,
        vendor: d.vendor,
        routeKind: d.route_kind,
        wake: d.wake !== 0,
        deferred: Boolean(d.state === 'deferred' || (d.wake === 0 && d.state === 'delivered')),
        state: d.state,
        attempt: d.attempt,
        queuedAt: d.created_at,
        sentAt: d.sent_at ?? null,
        deliveredAt: d.delivered_at ?? null,
        readAt: d.read_at ?? null,
        ackedAt: d.acked_at ?? null,
        updatedAt: d.updated_at,
      });
    }

    const msgById = new Map(messageRows.map((m) => [m.id, m]));
    const receipts = {};
    const missing = [];
    for (const id of uniqueIds) {
      const m = msgById.get(id);
      if (!m) {
        missing.push(id);
        continue;
      }
      receipts[id] = {
        messageId: m.id,
        space: m.space,
        sender: m.sender_handle,
        replyTo: m.reply_to,
        broadcast: Boolean(m.broadcast),
        wake: m.wake !== 0,
        createdAt: m.created_at,
        deliveries: deliveriesByMessage.get(id) || [],
      };
    }

    return {
      receipts,
      missing,
      observedAt: new Date().toISOString(),
    };
  }

  /**
   * Submit Junction feedback, bug reports, friction notes, or feature requests.
   * Works even for unregistered or deregistered callers so agents can report
   * onboarding or registration issues directly to junction-manager.
   */
  submitFeedback(caller, args = {}) {
    requirePlainObject(args, ['kind', 'summary', 'details', 'tool']);
    this.syncCallerMeta(caller);
    const senderKey = sessionKeyOf(caller.vendor, caller.nativeId);
    const kind = args.kind !== undefined
      ? requireString(args.kind, 'kind', { min: 1, max: 30 }).toLowerCase()
      : 'suggestion';
    requireThat(FEEDBACK_KINDS.has(kind), 'kind must be bug, feature, friction, or suggestion');
    const summary = requireString(args.summary, 'summary', { min: 1, max: 200 });
    const details = requireUtf8String(args.details, 'details', { minBytes: 1, maxBytes: MAX_FEEDBACK_DETAILS_BYTES }).trim();
    requireThat(details.length > 0, 'details must not be blank');
    const tool = args.tool !== undefined
      ? requireString(args.tool, 'tool', { min: 1, max: 60 })
      : null;

    const verifiedMeta = caller.meta && typeof caller.meta === 'object' ? caller.meta : {};

    const result = this.transaction(() => {
      const now = new Date().toISOString();
      const feedbackId = randomUUID();
      const rawSelf = this.db.prepare('SELECT handle, last_handle, status, platform, vendor, meta FROM sessions WHERE session_key = ?').get(senderKey);
      const senderHandle = rawSelf?.handle || null;
      const senderPlatform = rawSelf?.platform || detectPlatform(caller.vendor, verifiedMeta);

      let fromLabel;
      if (senderHandle) {
        fromLabel = `${senderHandle} (${senderPlatform})`;
      } else if (rawSelf) {
        const former = rawSelf.last_handle ? `, formerly ${rawSelf.last_handle}` : '';
        const stateLabel = rawSelf.status === 'deregistered' ? 'deregistered' : 'displaced';
        fromLabel = `${senderKey} (${senderPlatform}, ${stateLabel}${former})`;
      } else {
        fromLabel = `${senderKey} (${senderPlatform}, unregistered)`;
      }

      let messageId = null;
      const manager = this.db.prepare(
        "SELECT * FROM sessions WHERE handle = ? AND status IN ('active', 'dormant')"
      ).get(MANAGER_HANDLE);

      if (manager && manager.session_key !== senderKey) {
        messageId = randomUUID();
        const delId = randomUUID();
        const toolLabel = tool ? ` on ${tool}` : '';
        const text = `FYI: Junction feedback [${feedbackId}] (${kind}${toolLabel}) from ${fromLabel}: ${summary}\n\n${details}`;
        const isUnregisteredFeedback = !senderHandle || rawSelf?.status === 'deregistered';
        const fbRawTitle = typeof verifiedMeta.sessionTitle === 'string' && verifiedMeta.sessionTitle.trim()
          ? verifiedMeta.sessionTitle.replace(/\s+/g, ' ').trim().slice(0, 200)
          : null;
        const fbStatus = rawSelf
          ? (rawSelf.status === 'deregistered' ? 'deregistered' : 'displaced')
          : 'unregistered';
        const fbSenderMeta = isUnregisteredFeedback
          ? {
              registered: false,
              vendor: caller.vendor,
              platform: senderPlatform,
              sessionTitle: fbRawTitle || null,
              ...(fbStatus !== 'unregistered' ? { senderStatus: fbStatus } : {}),
              ...(rawSelf?.last_handle ? { lastHandle: rawSelf.last_handle } : {}),
            }
          : null;
        const fbRouteMetaJson = isUnregisteredFeedback
          ? JSON.stringify(extractRouteMeta({
              ...(rawSelf ? parseJsonObject(rawSelf.meta) : {}),
              ...verifiedMeta,
            }))
          : null;
        this.db.prepare(`
          INSERT INTO messages(id, sender_session_key, sender_handle, client_key, space, reply_to, broadcast, text, recipients_json, sender_meta_json, sender_route_meta_json, created_at)
          VALUES(?, ?, ?, ?, ?, NULL, 0, ?, ?, ?, ?, ?)
        `).run(
          messageId, senderKey, senderHandle || senderKey, `feedback:${feedbackId}`, DEFAULT_SPACE,
          text, JSON.stringify([manager.session_key]),
          fbSenderMeta ? JSON.stringify(fbSenderMeta) : null, fbRouteMetaJson, now
        );
        this.db.prepare(`
          INSERT INTO deliveries(
            id, message_id, recipient_session_key, recipient_handle, vendor, native_id,
            route_kind, state, attempt, retry_at, created_at, updated_at
          ) VALUES(?, ?, ?, ?, ?, ?, ?, 'queued', 0, 0, ?, ?)
        `).run(
          delId, messageId, manager.session_key, MANAGER_HANDLE, manager.vendor, manager.native_id,
          initialRouteKind(manager.vendor, parseJsonObject(manager.meta)), now, now
        );
      }

      this.db.prepare(`
        INSERT INTO feedback(
          id, sender_session_key, sender_handle, sender_vendor, sender_platform,
          kind, tool, summary, details, status, message_id, created_at, updated_at
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)
      `).run(
        feedbackId, senderKey, senderHandle, caller.vendor, senderPlatform,
        kind, tool, summary, details, messageId, now, now
      );

      return {
        feedbackId,
        kind,
        tool,
        summary,
        status: 'open',
        notifiedManager: Boolean(messageId),
        messageId,
        createdAt: now,
      };
    });

    if (result.notifiedManager) {
      this.events.emit('change');
    }
    return result;
  }

  listFeedback({ status = null, limit = 50 } = {}) {
    const maxItems = requireInt(limit, 50, 1, 200, 'limit');
    let rows;
    if (status !== null && status !== undefined) {
      const s = requireString(status, 'status', { min: 1, max: 30 }).toLowerCase();
      requireThat(FEEDBACK_STATUSES.has(s), 'status must be open, triaged, resolved, or wontfix');
      rows = this.db.prepare(
        'SELECT * FROM feedback WHERE status = ? ORDER BY created_at DESC, id DESC LIMIT ?'
      ).all(s, maxItems);
    } else {
      rows = this.db.prepare(
        'SELECT * FROM feedback ORDER BY created_at DESC, id DESC LIMIT ?'
      ).all(maxItems);
    }
    return {
      feedback: rows.map((r) => ({
        feedbackId: r.id,
        senderSessionKey: r.sender_session_key,
        senderHandle: r.sender_handle,
        senderVendor: r.sender_vendor,
        senderPlatform: r.sender_platform,
        kind: r.kind,
        tool: r.tool,
        summary: r.summary,
        details: r.details,
        status: r.status,
        messageId: r.message_id,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      })),
    };
  }

  updateFeedbackStatus({ id, status } = {}) {
    const feedbackId = requireString(id, 'id', { min: 1, max: 200 });
    const nextStatus = requireString(status, 'status', { min: 1, max: 30 }).toLowerCase();
    requireThat(FEEDBACK_STATUSES.has(nextStatus), 'status must be open, triaged, resolved, or wontfix');
    const now = new Date().toISOString();
    const res = this.db.prepare('UPDATE feedback SET status = ?, updated_at = ? WHERE id = ?')
      .run(nextStatus, now, feedbackId);
    requireThat(res.changes > 0, `Feedback "${feedbackId}" not found`, 'NOT_FOUND', 404);
    return { feedbackId, status: nextStatus, updatedAt: now };
  }

  // --- Tier 1 passive liveness & 7-day dormant sweep (never auto-deregisters on time) ---

  listSessionsForLiveness({ vendor = null, appDataDir = null } = {}) {
    if (vendor !== null) {
      requireThat(VENDORS.has(vendor), `Unsupported vendor: ${vendor}`);
    }
    const appDirFilter = appDataDir !== null && appDataDir !== undefined
      ? requireString(appDataDir, 'appDataDir', { min: 1, max: 500 })
      : null;

    const rows = vendor
      ? this.db.prepare("SELECT * FROM sessions WHERE vendor = ? AND status != 'deregistered' ORDER BY session_key").all(vendor)
      : this.db.prepare("SELECT * FROM sessions WHERE status != 'deregistered' ORDER BY session_key").all();

    return rows
      .map((r) => {
        const meta = parseJsonObject(r.meta);
        return {
          sessionKey: r.session_key,
          vendor: r.vendor,
          nativeId: r.native_id,
          handle: r.handle,
          platform: r.platform || detectPlatform(r.vendor, meta),
          sessionTitle: r.session_title ?? null,
          status: r.status || 'active',
          lastSeenAt: r.last_seen_at,
          meta,
        };
      })
      .filter((s) => {
        if (s.vendor === 'antigravity' && s.meta.ioGateway === true) return false;
        if (!appDirFilter) return true;
        if (s.meta.appDataDir) return resolve(s.meta.appDataDir) === resolve(appDirFilter);
        return Boolean(s.meta.recordsDir && isPathInside(s.meta.recordsDir, appDirFilter));
      });
  }

  applyLivenessReport(reports, { nowMs = Date.now() } = {}) {
    requireThat(Array.isArray(reports) && reports.length <= 200, 'reports must be an array of at most 200 items');
    const nowIso = new Date(nowMs).toISOString();
    const summary = { checked: 0, deregistered: 0, markedOffline: 0, revived: 0, updated: 0 };

    this.transaction(() => {
      for (const item of reports) {
        requirePlainObject(item, ['sessionKey', 'outcome', 'activityAt', 'sessionTitle', 'platform', 'metaPatch']);
        const sessionKey = requireString(item.sessionKey, 'sessionKey', { min: 1, max: 250 });
        const outcome = requireString(item.outcome, 'outcome', { min: 1, max: 30 });
        requireThat(['alive', 'archived', 'not_found', 'offline'].includes(outcome), `Invalid liveness outcome: ${outcome}`);

        const row = this.db.prepare('SELECT * FROM sessions WHERE session_key = ?').get(sessionKey);
        if (!row) continue;
        summary.checked += 1;

        if (row.status === 'deregistered') {
          continue; // Never resurrect tombstones via passive checks.
        }

        const currentMeta = parseJsonObject(row.meta);
        if (row.vendor === 'antigravity' && currentMeta.ioGateway === true && (outcome === 'not_found' || outcome === 'archived')) {
          continue; // Desktop sidecar liveness must never deregister IO-hosted agy acp sessions.
        }

        if (outcome === 'not_found' || outcome === 'archived') {
          this.db.prepare(`
            UPDATE sessions
            SET handle = NULL,
                last_handle = COALESCE(handle, last_handle),
                status = 'deregistered',
                allow_unregistered_senders = 0
            WHERE session_key = ?
          `).run(sessionKey);
          this.db.prepare('DELETE FROM space_members WHERE session_key = ?').run(sessionKey);
          summary.deregistered += 1;
          continue;
        }

        if (outcome === 'offline') {
          if (row.status !== 'offline') {
            this.db.prepare("UPDATE sessions SET status = 'offline' WHERE session_key = ?").run(sessionKey);
            summary.markedOffline += 1;
          }
          continue;
        }

        // outcome === 'alive'
        let nextLastSeen = row.last_seen_at;
        let nextStatus = row.status || 'active';
        let changed = false;

        if (item.activityAt !== undefined && item.activityAt !== null) {
          const parsedMs = Date.parse(requireString(item.activityAt, 'activityAt', { min: 1, max: 80 }));
          if (Number.isFinite(parsedMs)) {
            const clampedMs = Math.min(parsedMs, nowMs);
            const prevMs = Date.parse(row.last_seen_at) || 0;
            if (clampedMs > prevMs) {
              nextLastSeen = new Date(clampedMs).toISOString();
              changed = true;
              if (nextStatus === 'dormant' || nextStatus === 'offline') {
                nextStatus = 'active';
                summary.revived += 1;
              }
            }
          }
        }

        let nextTitle = row.session_title;
        if (typeof item.sessionTitle === 'string') {
          const trimmed = item.sessionTitle.trim().slice(0, 200);
          if (trimmed && trimmed !== nextTitle) {
            nextTitle = trimmed;
            changed = true;
          }
        }

        let nextMeta = currentMeta;
        if (item.metaPatch !== undefined && item.metaPatch !== null) {
          requireThat(typeof item.metaPatch === 'object' && !Array.isArray(item.metaPatch), 'metaPatch must be an object');
          for (const [k, v] of Object.entries(item.metaPatch)) {
            requireThat(ALLOWED_LIVENESS_META_KEYS.has(k), `Disallowed metaPatch key: ${k}`);
            let normalizedVal = v;
            if (k === 'ioChatId') {
              normalizedVal = requireString(v, 'metaPatch.ioChatId', { min: 1, max: 128 });
            }
            if (nextMeta[k] !== normalizedVal) {
              nextMeta = { ...nextMeta, [k]: normalizedVal };
              changed = true;
            }
          }
        }

        let nextPlatform = row.platform || detectPlatform(row.vendor, nextMeta);
        if (typeof item.platform === 'string' && item.platform.trim()) {
          const p = item.platform.trim().slice(0, 60);
          if (p !== nextPlatform) {
            nextPlatform = p;
            changed = true;
          }
        } else {
          const derived = mergePlatform(row.vendor, nextMeta, nextPlatform);
          if (derived !== nextPlatform) {
            nextPlatform = derived;
            changed = true;
          }
        }

        const oldRouteKind = initialRouteKind(row.vendor, currentMeta);
        const nextRouteKind = initialRouteKind(row.vendor, nextMeta);
        if (changed) {
          this.db.prepare(`
            UPDATE sessions
            SET last_seen_at = ?, status = ?, session_title = ?, platform = ?, meta = ?
            WHERE session_key = ?
          `).run(nextLastSeen, nextStatus, nextTitle, nextPlatform, JSON.stringify(nextMeta), sessionKey);
          summary.updated += 1;
        }
        const rerouted = this.#rerouteQueuedDeliveriesToIo(sessionKey, oldRouteKind, nextRouteKind, nowIso);
        if (rerouted > 0 && !changed) {
          summary.updated += 1;
        }
      }
    });

    if (summary.deregistered > 0 || summary.markedOffline > 0 || summary.revived > 0 || summary.updated > 0) {
      this.events.emit('change');
    }
    return { ...summary, reportedAt: nowIso };
  }

  /**
   * Label silent sessions `dormant` after dormantAgeMs (default 7 days).
   * Never auto-deregisters on a timer.
   */
  sweepDormant({ dormantAfterMs = this.dormantAgeMs, nowMs = Date.now() } = {}) {
    const cutoffIso = new Date(nowMs - dormantAfterMs).toISOString();
    const res = this.db.prepare(`
      UPDATE sessions
      SET status = 'dormant'
      WHERE status = 'active'
        AND handle IS NOT NULL
        AND last_seen_at <= ?
    `).run(cutoffIso);
    if (res.changes > 0) {
      this.events.emit('change');
    }
    return { markedDormant: res.changes, cutoffIso };
  }

  updateSessionRouteMeta(sessionKey, { platform = null, metaPatch = null } = {}) {
    const row = this.db.prepare('SELECT vendor, platform, meta FROM sessions WHERE session_key = ?').get(sessionKey);
    if (!row) return false;
    const oldMeta = parseJsonObject(row.meta);
    let nextMeta = oldMeta;
    let changed = false;
    if (metaPatch && typeof metaPatch === 'object') {
      for (const [k, v] of Object.entries(metaPatch)) {
        if (!ALLOWED_LIVENESS_META_KEYS.has(k)) continue;
        const normalizedVal = k === 'ioChatId'
          ? (typeof v === 'string' && v.trim() ? v.trim().slice(0, 128) : undefined)
          : v;
        if (normalizedVal !== undefined && nextMeta[k] !== normalizedVal) {
          nextMeta = { ...nextMeta, [k]: normalizedVal };
          changed = true;
        }
      }
    }
    const nextPlatform = platform || mergePlatform(row.vendor, nextMeta, row.platform);
    if (nextPlatform !== row.platform) changed = true;
    const oldRouteKind = initialRouteKind(row.vendor, oldMeta);
    const nextRouteKind = initialRouteKind(row.vendor, nextMeta);
    const nowIso = new Date().toISOString();
    if (changed) {
      this.db.prepare('UPDATE sessions SET platform = ?, meta = ? WHERE session_key = ?')
        .run(nextPlatform, JSON.stringify(nextMeta), sessionKey);
    }
    const rerouted = this.#rerouteQueuedDeliveriesToIo(sessionKey, oldRouteKind, nextRouteKind, nowIso);
    if (rerouted > 0) {
      this.events.emit('change');
    }
    return changed || rerouted > 0;
  }

  // --- Server-push & pull-worker delivery lease API ---

  #formatEnvelope(row, meta) {
    const senderMeta = row.sender_meta_json ? parseJsonObject(row.sender_meta_json) : null;
    const wake = row.wake !== 0;
    const wakeText = formatWakePayload({
      messageId: row.message_id,
      deliveryId: row.id,
      senderHandle: row.sender_handle,
      space: row.space,
      text: row.text,
      replyTo: row.reply_to,
      senderMeta,
      wake,
    });
    return {
      deliveryId: row.id,
      messageId: row.message_id,
      senderHandle: row.sender_handle,
      senderSessionKey: row.sender_session_key,
      ...(senderMeta ? { senderMeta } : {}),
      recipientHandle: row.recipient_handle,
      recipientSessionKey: row.recipient_session_key,
      vendor: row.vendor,
      nativeId: row.native_id,
      routeKind: row.route_kind,
      space: row.space,
      replyTo: row.reply_to,
      wake,
      attempt: row.attempt,
      state: row.state,
      leaseId: row.lease_id,
      createdAt: row.created_at,
      meta,
      wakeText,
    };
  }

  reclaimExpiredLeases(nowMs = Date.now()) {
    const nowIso = new Date(nowMs).toISOString();
    const res = this.db.prepare(`
      UPDATE deliveries
      SET state = COALESCE(lease_prev_state, 'queued'),
          lease_id = NULL, lease_owner = NULL, lease_expires_at = NULL, lease_prev_state = NULL,
          updated_at = ?
      WHERE state = 'leased' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?
    `).run(nowIso, nowMs);
    this.expireStaleDeliveries(nowMs);
    return res.changes;
  }

  expireStaleDeliveries(nowMs = Date.now()) {
    const cutoffIso = new Date(nowMs - this.maxPullDeliveryAgeMs).toISOString();
    const nowIso = new Date(nowMs).toISOString();
    return this.db.prepare(`
      UPDATE deliveries
      SET state = 'failed',
          error = COALESCE(error, 'Delivery expired after 6 hours without native confirmation'),
          lease_id = NULL, lease_owner = NULL, lease_expires_at = NULL, lease_prev_state = NULL,
          updated_at = ?
      WHERE state IN ('queued', 'sent')
        AND route_kind IN ('pull-antigravity', 'pull-claude-socket', 'pull-codex-app')
        AND created_at <= ?
    `).run(nowIso, cutoffIso).changes;
  }

  claimDeliveries({
    routeKinds,
    owner,
    nativeIds = null,
    appDataDir = null,
    limit = 1,
    leaseMs = DEFAULT_LEASE_MS,
    includeSent = false,
  }) {
    requireThat(Array.isArray(routeKinds) && routeKinds.length > 0, 'routeKinds must be non-empty');
    for (const rk of routeKinds) {
      requireThat(VALID_ROUTE_KINDS.has(rk), `Invalid routeKind: ${rk}`);
    }
    const ownerName = requireString(owner, 'owner');
    const maxItems = requireInt(limit, 1, 1, 50, 'limit');
    const ttl = requireInt(leaseMs, DEFAULT_LEASE_MS, 1000, 300_000, 'leaseMs');
    const includeSentBool = requireOptionalBoolean(includeSent, false, 'includeSent');

    return this.transaction(() => {
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      this.reclaimExpiredLeases(nowMs);

      const states = includeSentBool ? ['queued', 'sent'] : ['queued'];
      const ioRouteSql = [...IO_CAPABLE_ROUTES].map((r) => `'${r}'`).join(',');
      const clauses = [
        `d.state IN (${states.map(() => '?').join(',')})`,
        `d.route_kind IN (${routeKinds.map(() => '?').join(',')})`,
        `(d.wake = 1 OR d.route_kind IN (${ioRouteSql}))`,
        'd.retry_at <= ?',
      ];
      const params = [...states, ...routeKinds, nowMs];

      if (Array.isArray(nativeIds)) {
        if (nativeIds.length === 0) return [];
        clauses.push(`d.native_id IN (${nativeIds.map(() => '?').join(',')})`);
        params.push(...nativeIds);
      }

      const appDataDirFilter = appDataDir !== null && appDataDir !== undefined
        ? requireString(appDataDir, 'appDataDir', { min: 1, max: 500 })
        : null;

      // Fetch a generous pool so server-side appDataDir filtering does not get starved by >10 agy CLI rows.
      const scanLimit = appDataDirFilter ? Math.min(200, Math.max(100, maxItems * 10)) : maxItems;
      params.push(scanLimit);
      const candidates = this.db.prepare(`
        SELECT d.*, m.sender_handle, m.sender_session_key, m.sender_meta_json, m.space, m.reply_to, m.text,
               COALESCE(NULLIF(d.recipient_meta_json, ''), s.meta, '{}') AS session_meta
        FROM deliveries d
        JOIN messages m ON m.id = d.message_id
        LEFT JOIN sessions s ON s.session_key = d.recipient_session_key
        WHERE ${clauses.join(' AND ')}
        ORDER BY d.created_at ASC, d.id ASC
        LIMIT ?
      `).all(...params);

      const leased = [];
      for (const row of candidates) {
        if (leased.length >= maxItems) break;
        const meta = parseJsonObject(row.session_meta);
        if (appDataDirFilter) {
          const matchesAppDir = meta.appDataDir
            ? resolve(meta.appDataDir) === resolve(appDataDirFilter)
            : Boolean(meta.recordsDir && isPathInside(meta.recordsDir, appDataDirFilter));
          if (!matchesAppDir) continue;
        }
        const leaseId = randomUUID();
        const expiresAt = nowMs + ttl;
        const prevState = row.state;
        this.db.prepare(`
          UPDATE deliveries
          SET state = 'leased', lease_id = ?, lease_owner = ?, lease_expires_at = ?, lease_prev_state = ?, updated_at = ?
          WHERE id = ? AND state = ?
        `).run(leaseId, ownerName, expiresAt, prevState, nowIso, row.id, prevState);
        leased.push({
          ...this.#formatEnvelope({ ...row, lease_id: leaseId, state: prevState }, meta),
          previousState: prevState,
        });
      }
      return leased;
    });
  }

  completeLease(deliveryId, leaseId, {
    outcome,
    evidence = null,
    error = null,
    retryAfterMs = 0,
    nextRouteKind = null,
    incrementAttempt = false,
  }) {
    requireThat(
      ['sent', 'delivered', 'queued', 'deferred', 'failed'].includes(outcome),
      `Invalid lease outcome: ${outcome}`
    );
    const boundedRetryMs = requireInt(retryAfterMs, 0, 0, 86_400_000, 'retryAfterMs');
    const incAttempt = requireOptionalBoolean(incrementAttempt, false, 'incrementAttempt');
    if (nextRouteKind !== null && nextRouteKind !== undefined) {
      requireThat(VALID_ROUTE_KINDS.has(nextRouteKind), `Invalid nextRouteKind: ${nextRouteKind}`);
    }
    let boundedError = null;
    if (error !== null && error !== undefined) {
      requireThat(typeof error === 'string', 'error must be a string or null');
      boundedError = error.slice(0, 1000);
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const updated = this.transaction(() => {
      const row = this.db.prepare('SELECT * FROM deliveries WHERE id = ?').get(deliveryId);
      requireThat(row, `Delivery "${deliveryId}" not found`, 'NOT_FOUND', 404);
      if (row.state === 'acknowledged') {
        return { deliveryId, state: 'acknowledged', alreadyAcknowledged: true };
      }
      requireThat(
        row.state === 'leased' && row.lease_id === leaseId,
        'Lease mismatch or expired',
        'CONFLICT',
        409
      );

      const nextRoute = nextRouteKind || row.route_kind;
      const nextAttempt = incAttempt ? row.attempt + 1 : row.attempt;
      const nextRetryAt = (outcome === 'queued' || outcome === 'sent') && boundedRetryMs > 0
        ? nowMs + boundedRetryMs
        : 0;
      const mergedEvidence = evidence ? JSON.stringify(evidence) : row.evidence;
      const nextSentAt = (outcome === 'sent' || outcome === 'delivered')
        ? (row.sent_at || nowIso)
        : row.sent_at;
      const nextDeliveredAt = outcome === 'delivered'
        ? (row.delivered_at || nowIso)
        : row.delivered_at;

      this.db.prepare(`
        UPDATE deliveries
        SET state = ?, route_kind = ?, attempt = ?, retry_at = ?,
            lease_id = NULL, lease_owner = NULL, lease_expires_at = NULL, lease_prev_state = NULL,
            evidence = ?, error = ?, sent_at = ?, delivered_at = ?, updated_at = ?
        WHERE id = ?
      `).run(
        outcome, nextRoute, nextAttempt, nextRetryAt,
        mergedEvidence, boundedError, nextSentAt ?? null, nextDeliveredAt ?? null, nowIso, deliveryId
      );

      return { deliveryId, state: outcome, routeKind: nextRoute, attempt: nextAttempt };
    });

    this.events.emit('change');
    return updated;
  }

  health() {
    this.reclaimExpiredLeases();
    const deliveryCounts = Object.fromEntries(
      this.db.prepare('SELECT state, COUNT(*) AS n FROM deliveries GROUP BY state ORDER BY state')
        .all().map((r) => [r.state, r.n])
    );
    const agentsByStatus = Object.fromEntries(
      this.db.prepare('SELECT status, COUNT(*) AS n FROM sessions GROUP BY status ORDER BY status')
        .all().map((r) => [r.status, r.n])
    );
    const agentCount = this.db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE handle IS NOT NULL').get().n;
    const spaceCount = this.db.prepare('SELECT COUNT(*) AS n FROM spaces').get().n;
    const messageCount = this.db.prepare('SELECT COUNT(*) AS n FROM messages').get().n;
    const openFeedback = this.db.prepare("SELECT COUNT(*) AS n FROM feedback WHERE status = 'open'").get().n;
    return {
      ok: true,
      version: '2.2.0',
      agents: agentCount,
      agentsByStatus,
      spaces: spaceCount,
      messages: messageCount,
      openFeedback,
      deliveries: deliveryCounts,
    };
  }
}
