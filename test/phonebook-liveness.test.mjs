import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JunctionStore, detectPlatform } from '../src/store.mjs';
import { createJunctionHttpServer } from '../src/http.mjs';
import { ClaudeBindingStore } from '../src/claude-bindings.mjs';
import { resolveCallerIdentity } from '../src/mcp-server.mjs';
import { AgentApiClient, AntigravityLocalStore, AntigravityRelayRunner } from '../src/antigravity-relay.mjs';
import { LivenessMonitor, isClaudeProcessInfo } from '../src/liveness-monitor.mjs';
import { inspectOpenCodeSession } from '../src/opencode-client.mjs';

const cleanups = [];
afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()();
  }
});

describe('Phonebook schema, migration, search, unregister, and platform auto-detection', () => {
  it('migrates legacy v2.0.0 sessions table cleanly and backfills platform + last_handle', () => {
    const dir = mkdtempSync(join(tmpdir(), 'junction-v2-migrate-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, 'junction.db');

    // Create legacy v2.0.0 schema without Phonebook columns
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE spaces (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE sessions (
        session_key TEXT PRIMARY KEY, vendor TEXT NOT NULL, native_id TEXT NOT NULL,
        handle TEXT UNIQUE, display_name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
        meta TEXT NOT NULL DEFAULT '{}', registered_at TEXT NOT NULL, last_seen_at TEXT NOT NULL
      );
      CREATE TABLE space_members (space_id TEXT NOT NULL, session_key TEXT NOT NULL, joined_at TEXT NOT NULL, PRIMARY KEY (space_id, session_key));
      CREATE TABLE handle_takeovers (id INTEGER PRIMARY KEY AUTOINCREMENT, handle TEXT NOT NULL, old_session_key TEXT NOT NULL, new_session_key TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE messages (id TEXT PRIMARY KEY, sender_session_key TEXT NOT NULL, sender_handle TEXT NOT NULL, client_key TEXT NOT NULL, space TEXT NOT NULL, reply_to TEXT, broadcast INTEGER NOT NULL DEFAULT 0, text TEXT NOT NULL, recipients_json TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE deliveries (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, recipient_session_key TEXT NOT NULL, recipient_handle TEXT NOT NULL, vendor TEXT NOT NULL, native_id TEXT NOT NULL, route_kind TEXT NOT NULL, state TEXT NOT NULL, attempt INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0, lease_id TEXT, lease_owner TEXT, lease_expires_at INTEGER, evidence TEXT, error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, acked_at TEXT);
    `);
    raw.exec(`
      INSERT INTO spaces(id, name, created_by, created_at) VALUES('general', 'General', 'system', '2026-12-09T00:00:00.000Z');
      INSERT INTO sessions(session_key, vendor, native_id, handle, display_name, description, meta, registered_at, last_seen_at)
      VALUES('antigravity:11111111-1111-1111-1111-111111111111', 'antigravity', '11111111-1111-1111-1111-111111111111', 'legacy-manager', 'Legacy Manager', 'Legacy desc.', '{"appDataDir":"/home/k/.gemini/antigravity"}', '2026-12-09T00:00:00.000Z', '2026-12-09T00:00:00.000Z');
      INSERT INTO space_members(space_id, session_key, joined_at) VALUES('general', 'antigravity:11111111-1111-1111-1111-111111111111', '2026-12-09T00:00:00.000Z');
    `);
    raw.close();

    const store = new JunctionStore(dbPath);
    cleanups.push(() => store.close());

    const ses = store.getSession('antigravity:11111111-1111-1111-1111-111111111111');
    assert.equal(ses.platform, 'Antigravity Desktop');
    assert.equal(ses.lastHandle, 'legacy-manager');
    assert.equal(ses.status, 'active');
    assert.equal(ses.allowUnregisteredSenders, false);
    assert.deepEqual(ses.tags, []);
    assert.deepEqual(ses.ownedRepos, []);
    const msgCols = new Set(store.db.prepare('PRAGMA table_info(messages)').all().map((c) => c.name));
    assert.equal(msgCols.has('sender_meta_json'), true);
  });

  it('enforces initial description, preserves fields on partial re-register, auto-detects all 7 platforms, searches via query, and supports unregister with tombstone hints', () => {
    const dir = mkdtempSync(join(tmpdir(), 'junction-v2-phonebook-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = new JunctionStore(join(dir, 'junction.db'));
    cleanups.push(() => store.close());

    // Platform detection across all 7 platforms
    assert.equal(detectPlatform('antigravity', { appDataDir: '/home/k/.gemini/antigravity' }), 'Antigravity Desktop');
    assert.equal(detectPlatform('antigravity', { appDataDir: '/home/k/.gemini/antigravity-cli' }), 'Antigravity CLI');
    assert.equal(detectPlatform('claude-code', { ioGateway: false, claudeDesktop: true }), 'Claude Desktop');
    assert.equal(detectPlatform('claude-code', { ioGateway: false, claudeDesktop: false }), 'Claude CLI');
    assert.equal(detectPlatform('claude-code', { ioGateway: true }), 'IO (Claude)');
    assert.equal(detectPlatform('opencode', { ioGateway: true }), 'IO (OpenCode)');
    assert.equal(detectPlatform('opencode', { confirmedStandaloneOpencode: true }), 'Standalone OpenCode');

    // Claude Desktop detection through ClaudeBindingStore + resolveCallerIdentity
    const bindings = new ClaudeBindingStore(join(dir, 'claude-bindings.db'));
    cleanups.push(() => bindings.close());
    const cSid = '55555555-5555-5555-5555-555555555555';
    bindings.recordHookEvent(
      { hook_event_name: 'PreToolUse', session_id: cSid, tool_use_id: 'tu_desk', transcript_path: join(dir, `${cSid}.jsonl`) },
      {
        CLAUDE_CODE_SESSION_ID: cSid,
        CLAUDE_CODE_MESSAGING_SOCKET: join(dir, `${process.pid}.sock`),
        CLAUDE_CODE_MESSAGING_TOKEN: 'tok',
        CLAUDE_CODE_HOST_SESSION_ID: 'host-desktop-1',
      }
    );
    const resolvedClaude = resolveCallerIdentity({ 'claudecode/toolUseId': 'tu_desk' }, { claudeBindings: bindings, env: {} });
    assert.equal(resolvedClaude.meta.claudeDesktop, true);
    assert.equal(detectPlatform(resolvedClaude.vendor, resolvedClaude.meta), 'Claude Desktop');

    const computeCaller = { vendor: 'antigravity', nativeId: '11111111-1111-1111-1111-111111111111', meta: { appDataDir: '/home/k/.gemini/antigravity' } };
    const ioCaller = { vendor: 'claude-code', nativeId: '22222222-2222-2222-2222-222222222222', meta: { ioGateway: true } };

    // Initial register without description must fail
    assert.throws(
      () => store.register(computeCaller, { handle: 'compute-manager', displayName: 'Compute Manager' }),
      (err) => err.code === 'INVALID_ARGUMENT' && err.message.includes('description is required')
    );

    // Full registration with tags + workspace alias merged into ownedRepos
    const reg1 = store.register(computeCaller, {
      handle: 'compute-manager',
      displayName: 'Compute & Cloud GPU Manager',
      description: 'Manages cloud GPU instances and cluster scheduling. Contact me for GPU availability or batch jobs.',
      tags: ['Cloud', 'GPU', 'cloud', 'batch'],
      ownedRepos: ['~/projects/compute-tools'],
      workspace: '~/projects/job-runner',
    });
    assert.deepEqual(reg1.agent.tags, ['cloud', 'gpu', 'batch']);
    assert.deepEqual(reg1.agent.ownedRepos, ['~/projects/compute-tools', '~/projects/job-runner']);
    assert.equal(reg1.agent.platform, 'Antigravity Desktop');
    assert.equal(reg1.agent.status, 'active');

    // Partial re-register preserves description, displayName, tags, ownedRepos
    const reg2 = store.register(computeCaller, { handle: 'compute-manager', spaces: ['infra'] });
    assert.equal(reg2.agent.displayName, 'Compute & Cloud GPU Manager');
    assert.match(reg2.agent.description, /cloud GPU/);
    assert.deepEqual(reg2.agent.tags, ['cloud', 'gpu', 'batch']);
    assert.deepEqual(reg2.agent.ownedRepos, ['~/projects/compute-tools', '~/projects/job-runner']);
    assert.deepEqual(reg2.agent.spaces, ['general', 'infra']);

    store.register(ioCaller, {
      handle: 'io-manager',
      displayName: 'Gateway Manager',
      description: 'Manages gateway and web UI. Contact me for gateway issues.',
      tags: ['web', 'gateway'],
      ownedRepos: ['~/projects/gateway'],
    });

    // Unfiltered list_agents returns compact index by default (omits description/platform/diagnostics)
    const compactAll = store.listAgents(ioCaller, {});
    assert.equal(compactAll.count, 2);
    assert.deepEqual(compactAll.spaces, ['general', 'infra']);
    assert.deepEqual(compactAll.you, { handle: 'io-manager', status: 'active' });
    assert.equal(compactAll.observedAt, undefined);
    const compactCompute = compactAll.agents.find((a) => a.handle === 'compute-manager');
    assert.equal(compactCompute.displayName, 'Compute & Cloud GPU Manager');
    assert.deepEqual(compactCompute.tags, ['cloud', 'gpu', 'batch']);
    assert.deepEqual(compactCompute.ownedRepos, ['~/projects/compute-tools', '~/projects/job-runner']);
    assert.equal(compactCompute.description, undefined);
    assert.equal(compactCompute.platform, undefined);
    assert.equal(compactCompute.sessionKey, undefined);
    assert.equal(compactCompute.routeKind, undefined);

    // Query search matches tags, ownedRepos, description, displayName with multi-word AND matching and includes description + platform
    const byBatch = store.listAgents(ioCaller, { query: 'batch' });
    assert.deepEqual(byBatch.agents.map((a) => a.handle), ['compute-manager']);
    assert.match(byBatch.agents[0].description, /cloud GPU/);
    assert.equal(byBatch.agents[0].platform, 'Antigravity Desktop');
    assert.equal(byBatch.agents[0].sessionKey, undefined);

    // Multi-word AND query matches tokens in any order across fields (e.g. "io manager" -> "io-manager", "batch gpu" -> compute-manager)
    assert.deepEqual(store.listAgents(ioCaller, { query: 'io manager' }).agents.map((a) => a.handle), ['io-manager']);
    assert.deepEqual(store.listAgents(ioCaller, { query: 'batch   cloud' }).agents.map((a) => a.handle), ['compute-manager']);
    assert.deepEqual(store.listAgents(ioCaller, { query: 'batch gateway' }).agents, []);
    assert.deepEqual(store.listAgents(ioCaller, { query: 'projects/gateway' }).agents.map((a) => a.handle), ['io-manager']);
    assert.deepEqual(store.listAgents(ioCaller, { query: 'nonexistent-xyz' }).agents, []);

    // verbose: true returns full 19-field diagnostic payload + full you.meta + space objects + observedAt
    const verboseAll = store.listAgents(ioCaller, { verbose: true });
    assert.ok(verboseAll.observedAt);
    assert.equal(typeof verboseAll.spaces[0], 'object');
    assert.equal(verboseAll.you.sessionKey, 'claude-code:22222222-2222-2222-2222-222222222222');
    assert.ok(verboseAll.you.meta && typeof verboseAll.you.meta === 'object');
    const verboseCompute = verboseAll.agents.find((a) => a.handle === 'compute-manager');
    assert.equal(verboseCompute.sessionKey, 'antigravity:11111111-1111-1111-1111-111111111111');
    assert.equal(verboseCompute.routeKind, 'pull-antigravity');
    assert.match(verboseCompute.description, /cloud GPU/);
    assert.ok(verboseCompute.registeredAt);
    assert.ok(verboseCompute.lastContactAgo);

    // Non-boolean verbose is rejected cleanly
    assert.throws(
      () => store.listAgents(ioCaller, { verbose: 'true' }),
      (err) => err.code === 'INVALID_ARGUMENT'
    );

    // Unregister clears handle + space_members and creates tombstone with hint (never auto-reclaims)
    const unreg = store.unregister(computeCaller);
    assert.equal(unreg.unregistered, true);
    assert.equal(unreg.releasedHandle, 'compute-manager');
    assert.equal(unreg.lastHandle, 'compute-manager');
    assert.equal(store.listSpaces().find((s) => s.id === 'general').memberCount, 1);
    assert.equal(store.listSpaces().find((s) => s.id === 'infra').memberCount, 0);

    // Tombstoned session calling list_agents gets deregisteredHint and stays deregistered
    const afterList = store.listAgents(computeCaller, {});
    assert.equal(afterList.you.status, 'deregistered');
    assert.equal(afterList.deregisteredHint.handleStatus, 'available');
    assert.equal(afterList.deregisteredHint.lastHandle, 'compute-manager');
    assert.equal(store.getSession(computeCaller.vendor + ':' + computeCaller.nativeId).status, 'deregistered');

    // Compact includeInactive preserves sessionKey + lastHandle for unnamed/deregistered rows
    const withInactive = store.listAgents(ioCaller, { includeInactive: true });
    const deregRow = withInactive.agents.find((a) => a.status === 'deregistered');
    assert.equal(deregRow.handle, null);
    assert.equal(deregRow.sessionKey, 'antigravity:11111111-1111-1111-1111-111111111111');
    assert.equal(deregRow.lastHandle, 'compute-manager');

    // Tombstoned session calling send_message or manage_space gets DEREGISTERED 403
    assert.throws(
      () => store.sendMessage(computeCaller, { recipients: ['io-manager'], text: 'Still here?' }),
      (err) => err.code === 'DEREGISTERED' && err.status === 403 && err.message.includes('compute-manager')
    );
    assert.throws(
      () => store.manageSpace(computeCaller, { action: 'list' }),
      (err) => err.code === 'DEREGISTERED' && err.status === 403
    );
  });
});

describe('Dormant aging (no timer eviction), broadcast filtering, and atomic unread takeover edge cases', () => {
  it('labels silent sessions dormant after 7 days (never evicting on time), sorts active before dormant, skips dormant on broadcast, keeps direct wake working without reviving, and allows smooth takeover without 409', () => {
    const dir = mkdtempSync(join(tmpdir(), 'junction-v2-dormant-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = new JunctionStore(join(dir, 'junction.db'), { maxPullDeliveryAgeMs: 1000 });
    cleanups.push(() => store.close());

    const activeA = { vendor: 'antigravity', nativeId: '11111111-1111-1111-1111-111111111111' };
    const quietB = { vendor: 'antigravity', nativeId: '22222222-2222-2222-2222-222222222222' };
    const replacementC = { vendor: 'opencode', nativeId: 'ses_replace_b' };

    store.register(activeA, { handle: 'z-active', description: 'Active manager. Contact me for active tasks.', spaces: ['ops'] });
    store.register(quietB, { handle: 'a-quiet', description: 'Long-running quiet manager. Contact me for rare tasks.', spaces: ['ops'] });

    // Backdate quietB to 60 days ago -> sweepDormant marks dormant, NEVER deregisters
    const sixtyDaysAgo = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString();
    store.db.prepare('UPDATE sessions SET last_seen_at = ? WHERE handle = ?').run(sixtyDaysAgo, 'a-quiet');

    const sweep = store.sweepDormant();
    assert.equal(sweep.markedDormant, 1);
    const bRow = store.getSessionByHandle('a-quiet');
    assert.equal(bRow.status, 'dormant');
    assert.equal(bRow.handle, 'a-quiet');

    // list_agents shows active first even though 'a-quiet' sorts alphabetically before 'z-active'
    const listed = store.listAgents(activeA, {});
    assert.deepEqual(listed.agents.map((a) => [a.handle, a.status]), [
      ['z-active', 'active'],
      ['a-quiet', 'dormant'],
    ]);

    // Broadcast in 'ops' skips dormant quietB (fails with 404 because no other active agent)
    assert.throws(
      () => store.sendMessage(activeA, { space: 'ops', broadcast: true, text: 'Broadcast to active only' }),
      (err) => err.code === 'NOT_FOUND'
    );

    // Direct message to dormant quietB still works and does NOT flip quietB to active
    const direct = store.sendMessage(activeA, { space: 'ops', recipients: ['a-quiet'], text: 'Direct wake for quietB' });
    assert.equal(direct.deliveries[0].state, 'queued');
    assert.equal(store.getSessionByHandle('a-quiet').status, 'dormant');

    // Backdate the unread delivery by 10 hours to simulate an old unacked message before takeover
    const tenHoursAgo = new Date(Date.now() - 10 * 60 * 60 * 1000).toISOString();
    store.db.prepare('UPDATE deliveries SET created_at = ? WHERE message_id = ?').run(tenHoursAgo, direct.messageId);

    // Send an already-acknowledged message and a message where replacementC is already a recipient to verify filtering
    const ackedMsg = store.sendMessage(activeA, { recipients: ['a-quiet'], text: 'Already acked' });
    store.db.prepare("UPDATE deliveries SET state = 'acknowledged', acked_at = ? WHERE message_id = ?")
      .run(new Date().toISOString(), ackedMsg.messageId);

    // Register replacementC temporarily to be a co-recipient of a multi-recipient message, plus send a message from C to quietB
    store.register(replacementC, { handle: 'temp-c', description: 'Soon-to-be replacement. Contact me for handoffs.' });
    store.sendMessage(activeA, { recipients: ['a-quiet', 'temp-c'], text: 'Both already got this' });
    store.sendMessage(replacementC, { recipients: ['a-quiet'], text: 'Self-authored by C' });

    // Replacement C claims dormant handle 'a-quiet' WITHOUT needing takeover: true
    const claimed = store.register(replacementC, { handle: 'a-quiet' });
    assert.equal(claimed.tookOverFrom, 'antigravity:22222222-2222-2222-2222-222222222222');
    // ONLY `direct` transfers (acked excluded, duplicate co-recipient excluded, C-authored excluded!)
    assert.equal(claimed.transferredUnreadCount, 1);
    assert.deepEqual(claimed.transferredMessageIds, [direct.messageId]);

    // New owner C was auto-joined to 'ops' and can replyTo the transferred message cleanly
    assert.ok(claimed.agent.spaces.includes('ops'));
    const reply = store.sendMessage(replacementC, { replyTo: direct.messageId, text: 'Got the transferred message!' });
    assert.equal(reply.space, 'ops');

    // Transferred delivery got a FRESH created_at so expireStaleDeliveries does NOT expire it immediately
    const receipt = store.readReceipt(activeA, { messageId: direct.messageId });
    assert.equal(receipt.deliveries.length, 1);
    assert.equal(receipt.deliveries[0].recipientSessionKey, 'opencode:ses_replace_b');
    assert.notEqual(receipt.deliveries[0].deliveryId, direct.deliveries[0].deliveryId);
    assert.equal(store.expireStaleDeliveries(Date.now()), 0);
  });

  it('skips displaced takeover notice when previous owner is offline', () => {
    const dir = mkdtempSync(join(tmpdir(), 'junction-v2-offline-takeover-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = new JunctionStore(join(dir, 'junction.db'));
    cleanups.push(() => store.close());

    const oldOwner = { vendor: 'claude-code', nativeId: '11111111-1111-1111-1111-111111111111', meta: { ioGateway: false } };
    const newOwner = { vendor: 'claude-code', nativeId: '22222222-2222-2222-2222-222222222222', meta: { ioGateway: false } };

    store.register(oldOwner, { handle: 'docs-manager', description: 'Manages docs. Contact me for doc edits.' });
    store.applyLivenessReport([{ sessionKey: 'claude-code:11111111-1111-1111-1111-111111111111', outcome: 'offline' }]);
    assert.equal(store.getSessionByHandle('docs-manager').status, 'offline');

    // Hidden from default list_agents AND includeUnnamed: true; visible only with includeInactive: true
    assert.equal(store.listAgents(null, {}).agents.length, 0);
    assert.equal(store.listAgents(null, { includeUnnamed: true }).agents.length, 0);
    assert.equal(store.listAgents(null, { includeInactive: true }).agents.length, 1);

    // Claimed smoothly without takeover: true AND skips displaced notice
    const took = store.register(newOwner, { handle: 'docs-manager', description: 'New docs manager. Contact me for doc edits.' });
    assert.equal(took.tookOverFrom, 'claude-code:11111111-1111-1111-1111-111111111111');
    assert.equal(took.takeoverNoticeId, null);
  });
});

describe('Zero-token Tier 1 liveness (Antigravity sidecar, non-IO Claude, and OpenCode IO guard)', () => {
  it('runs Antigravity sidecar GetConversation check strictly scoped to appDataDir (reviving dormant, deregistering 404/archived, ignoring 500)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'junction-v2-agy-live-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const appDataDir = join(dir, 'antigravity');
    const cliDataDir = join(dir, 'antigravity-cli');
    const cAlive = '11111111-1111-1111-1111-111111111111';
    const cArch = '22222222-2222-2222-2222-222222222222';
    const cGone = '33333333-3333-3333-3333-333333333333';
    const cErr = '44444444-4444-4444-4444-444444444444';
    const cCli = '55555555-5555-5555-5555-555555555555';

    // Mock Antigravity ConversationService HTTP server
    const checkedIds = [];
    const mockLs = createServer(async (req, res) => {
      assert.equal(req.url, '/product.v1.ConversationService/GetConversation');
      assert.equal(req.headers['connect-protocol-version'], '1');
      assert.equal(req.headers['x-antigravity-csrf-token'], 'csrf-secret');
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const { conversationId } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      checkedIds.push(conversationId);

      if (conversationId === cAlive) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: cAlive,
          annotations: { title: 'Junction Manager', archived: false },
          state: { updateTime: new Date().toISOString() },
        }));
      } else if (conversationId === cArch) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: cArch, annotations: { archived: true } }));
      } else if (conversationId === cGone) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 'not_found', message: 'missing' }));
      } else if (conversationId === cErr) {
        // Connect unimplemented also uses HTTP 404 — MUST NOT trigger deregistration!
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 'unimplemented', message: 'route unimplemented' }));
      } else {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 'internal' }));
      }
    });
    await new Promise((resolve) => mockLs.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise((resolve) => mockLs.close(resolve)));

    const store = new JunctionStore(join(dir, 'junction.db'));
    const token = 'liveness-token-1234567890';
    const srv = createJunctionHttpServer(store, { token });
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const junctionUrl = `http://127.0.0.1:${srv.address().port}`;
    cleanups.push(async () => {
      srv.closeIdleConnections?.();
      await new Promise((resolve) => srv.close(resolve));
      store.close();
    });

    for (const [id, handle, appDir] of [
      [cAlive, 'alive-mgr', appDataDir],
      [cArch, 'arch-mgr', appDataDir],
      [cGone, 'gone-mgr', appDataDir],
      [cErr, 'err-mgr', appDataDir],
      [cCli, 'cli-mgr', cliDataDir],
    ]) {
      store.register(
        { vendor: 'antigravity', nativeId: id, meta: { appDataDir: appDir, recordsDir: join(appDir, 'brain', id) } },
        { handle, description: `Manages ${handle}. Contact me for ${handle} work.` }
      );
    }

    // Make cAlive dormant 10 days ago so advancing updateTime revives it
    const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString();
    store.db.prepare("UPDATE sessions SET status = 'dormant', last_seen_at = ? WHERE native_id = ?").run(tenDaysAgo, cAlive);

    const api = new AgentApiClient({
      exe: '/bin/true',
      env: {
        ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${mockLs.address().port}`,
        ANTIGRAVITY_CSRF_TOKEN: 'csrf-secret',
      },
    });
    const localStore = new AntigravityLocalStore(join(dir, 'state'));
    cleanups.push(() => localStore.close());

    const runner = new AntigravityRelayRunner({
      junctionUrl, token, api, localStore, enginePid: process.pid, appDataDir,
    });
    const summary = await runner.runLivenessCheck();
    assert.equal(summary.deregistered, 2);
    assert.equal(summary.revived, 1);

    // Strictly scoped: cCli was NEVER queried or touched
    assert.ok(!checkedIds.includes(cCli));
    assert.equal(store.getSession(`antigravity:${cCli}`).status, 'active');

    // cAlive revived with sessionTitle, cArch + cGone deregistered, cErr untouched on 500
    const aliveRow = store.getSession(`antigravity:${cAlive}`);
    assert.equal(aliveRow.status, 'active');
    assert.equal(aliveRow.sessionTitle, 'Junction Manager');
    assert.equal(store.getSession(`antigravity:${cArch}`).status, 'deregistered');
    assert.equal(store.getSession(`antigravity:${cArch}`).handle, null);
    assert.equal(store.getSession(`antigravity:${cGone}`).status, 'deregistered');
    assert.equal(store.getSession(`antigravity:${cErr}`).status, 'active');
  });

  it('monitors non-IO Claude bindings (with 24h offline grace & PID reuse guard) and OpenCode sessions without falsely evicting IO Prod OpenCode', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'junction-v2-monitor-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const store = new JunctionStore(join(dir, 'junction.db'));
    cleanups.push(() => store.close());
    const bindingsPath = join(dir, 'claude-bindings.db');
    const bindings = new ClaudeBindingStore(bindingsPath);
    cleanups.push(() => bindings.close());

    const claudeAlive = '11111111-1111-1111-1111-111111111111';
    const claudeDeadOld = '22222222-2222-2222-2222-222222222222';
    const claudeDeadRecent = '33333333-3333-3333-3333-333333333333';
    const liveSock = join(dir, '12345.sock');
    const deadSock = join(dir, '67890.sock');
    const aliveTr = join(dir, `${claudeAlive}.jsonl`);
    const oldTr = join(dir, `${claudeDeadOld}.jsonl`);
    const recentTr = join(dir, `${claudeDeadRecent}.jsonl`);
    writeFileSync(liveSock, '');
    writeFileSync(aliveTr, '{}\n');
    writeFileSync(oldTr, '{}\n');
    writeFileSync(recentTr, '{}\n');

    const nowMs = Date.now();
    const fortyEightHoursAgoMs = nowMs - 48 * 60 * 60 * 1000;
    utimesSync(oldTr, fortyEightHoursAgoMs / 1000, fortyEightHoursAgoMs / 1000);

    bindings.recordHookEvent(
      { hook_event_name: 'SessionStart', session_id: claudeAlive, transcript_path: aliveTr },
      { CLAUDE_CODE_SESSION_ID: claudeAlive, CLAUDE_CODE_MESSAGING_SOCKET: liveSock, CLAUDE_CODE_MESSAGING_TOKEN: 't1' }
    );
    bindings.recordHookEvent(
      { hook_event_name: 'SessionStart', session_id: claudeDeadOld, transcript_path: oldTr },
      { CLAUDE_CODE_SESSION_ID: claudeDeadOld, CLAUDE_CODE_MESSAGING_SOCKET: deadSock, CLAUDE_CODE_MESSAGING_TOKEN: 't2' }
    );
    bindings.recordHookEvent(
      { hook_event_name: 'SessionStart', session_id: claudeDeadRecent, transcript_path: recentTr },
      { CLAUDE_CODE_SESSION_ID: claudeDeadRecent, CLAUDE_CODE_MESSAGING_SOCKET: deadSock, CLAUDE_CODE_MESSAGING_TOKEN: 't3' }
    );
    bindings.db.prepare('UPDATE sessions SET updated_at = ? WHERE session_id = ?').run(fortyEightHoursAgoMs / 1000, claudeDeadOld);

    store.register({ vendor: 'claude-code', nativeId: claudeAlive, meta: { ioGateway: false } }, { handle: 'claude-alive', description: 'Live Claude manager. Contact me for Claude tasks.' });
    store.register({ vendor: 'claude-code', nativeId: claudeDeadOld, meta: { ioGateway: false } }, { handle: 'claude-old', description: 'Old Claude manager. Contact me for old tasks.' });
    store.register({ vendor: 'claude-code', nativeId: claudeDeadRecent, meta: { ioGateway: false } }, { handle: 'claude-recent', description: 'Restarting Claude manager. Contact me for tasks.' });
    store.db.prepare("UPDATE sessions SET status = 'dormant', last_seen_at = ? WHERE native_id = ?").run(new Date(fortyEightHoursAgoMs).toISOString(), claudeAlive);
    store.db.prepare('UPDATE sessions SET last_seen_at = ? WHERE native_id = ?').run(new Date(fortyEightHoursAgoMs).toISOString(), claudeDeadOld);

    // OpenCode sessions: one standalone (200 -> later 404), one IO Prod (404 on standalone -> NEVER evicted)
    store.register({ vendor: 'opencode', nativeId: 'ses_standalone' }, { handle: 'standalone-oc', description: 'Standalone OpenCode manager. Contact me for OC tasks.' });
    store.register({ vendor: 'opencode', nativeId: 'ses_io_prod' }, { handle: 'io-oc', description: 'IO Prod OpenCode manager. Contact me for IO OC tasks.' });

    let standaloneExists = true;
    const mockOc = createServer((req, res) => {
      const sid = decodeURIComponent(req.url.split('/')[3]);
      if (sid === 'ses_standalone' && standaloneExists) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: { id: sid, title: 'Standalone OC Chat', time: { updated: nowMs } } }));
      } else {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'not found' }));
      }
    });
    await new Promise((resolve) => mockOc.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise((resolve) => mockOc.close(resolve)));

    const monitor = new LivenessMonitor(store, {
      claudeBindingsPath: bindingsPath,
      ioGateways: [{ url: 'ws://127.0.0.1:49999' }],
      isClaudePidAlive: (pid) => pid === 12345,
      inspectOpenCode: (opts) => inspectOpenCodeSession({
        ...opts,
        discover: async () => ({ url: `http://127.0.0.1:${mockOc.address().port}` }),
        headersFor: () => ({}),
      }),
      nowImpl: () => nowMs,
    });

    // Tick 1: claudeAlive revived, claudeDeadOld marked offline (>24h), claudeDeadRecent stays active (<24h grace),
    // ses_standalone classified Standalone OpenCode with title, ses_io_prod classified IO (OpenCode) and NOT evicted!
    const t1 = await monitor.tick();
    assert.equal(t1.revived, 1);
    assert.equal(t1.markedOffline, 1);
    assert.equal(t1.deregistered, 0);

    assert.equal(store.getSession(`claude-code:${claudeAlive}`).status, 'active');
    assert.equal(store.getSession(`claude-code:${claudeDeadOld}`).status, 'offline');
    assert.equal(store.getSession(`claude-code:${claudeDeadRecent}`).status, 'active');

    const standaloneRow = store.getSession('opencode:ses_standalone');
    assert.equal(standaloneRow.platform, 'Standalone OpenCode');
    assert.equal(standaloneRow.sessionTitle, 'Standalone OC Chat');
    assert.equal(standaloneRow.meta.confirmedStandaloneOpencode, true);

    const ioOcRow = store.getSession('opencode:ses_io_prod');
    assert.equal(ioOcRow.platform, 'IO (OpenCode)');
    assert.equal(ioOcRow.status, 'active');

    // Tick 2: Delete ses_standalone -> now confirmed standalone OpenCode 404 DOES deregister it, while ses_io_prod stays active!
    standaloneExists = false;
    const t2 = await monitor.tick();
    assert.equal(t2.deregistered, 1);
    assert.equal(store.getSession('opencode:ses_standalone').status, 'deregistered');
    assert.equal(store.getSession('opencode:ses_standalone').handle, null);
    assert.equal(store.getSession('opencode:ses_io_prod').status, 'active');

    // Resumed offline Claude session revives immediately via SessionStart updated_at even before transcript mtime advances
    bindings.recordHookEvent(
      { hook_event_name: 'SessionStart', session_id: claudeDeadOld, transcript_path: oldTr },
      { CLAUDE_CODE_SESSION_ID: claudeDeadOld, CLAUDE_CODE_MESSAGING_SOCKET: liveSock, CLAUDE_CODE_MESSAGING_TOKEN: 't2-new' }
    );
    const t3 = await monitor.tick();
    assert.equal(t3.revived, 1);
    assert.equal(store.getSession(`claude-code:${claudeDeadOld}`).status, 'active');
  });

  it('matches native Claude CLI symlinked version paths, npm node claude, rejects unrelated PIDs, and rejects mismatched OpenCode session IDs', async () => {
    assert.equal(isClaudeProcessInfo({ exe: '/home/alice/.local/share/claude/versions/2.1.317', comm: 'claude' }), true);
    assert.equal(isClaudeProcessInfo({ exe: '/usr/bin/node', cmdline: '/usr/bin/node\0/usr/lib/claude-code/cli.js\0' }), true);
    assert.equal(isClaudeProcessInfo({ exe: '/usr/bin/bash', comm: 'bash', cmdline: 'bash\0-l' }), false);
    assert.equal(isClaudeProcessInfo({ exe: '/usr/bin/python3', comm: 'python3', cmdline: 'python3\0script.py' }), false);

    // Mismatched OpenCode session ID on HTTP 200 must return error (not alive)
    const badOc = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: { id: 'ses_different_id', title: 'Wrong' } }));
    });
    await new Promise((resolve) => badOc.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise((resolve) => badOc.close(resolve)));

    const res = await inspectOpenCodeSession({
      sessionId: 'ses_expected',
      discover: async () => ({ url: `http://127.0.0.1:${badOc.address().port}` }),
      headersFor: () => ({}),
    });
    assert.equal(res.status, 'error');
  });

  it('reconciles mislabeled non-IO Antigravity and Codex sessions against configured IO gateways without reviving dormant status', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'junction-v2-io-reconcile-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = new JunctionStore(join(dir, 'junction.db'));
    cleanups.push(() => store.close());

    const activeAgyId = '11111111-1111-4111-8111-111111111111';
    const dormantAgyId = '22222222-2222-4222-8222-222222222222';
    const desktopOnlyId = '33333333-3333-4333-8333-333333333333';
    const mislabeledCodexId = '44444444-4444-4444-8444-444444444444';
    const sender = { vendor: 'claude-code', nativeId: '55555555-5555-4555-8555-555555555555', meta: { ioGateway: true } };

    store.register(sender, { handle: 'sender-mgr', description: 'Sends messages.' });
    store.register(
      {
        vendor: 'antigravity',
        nativeId: activeAgyId,
        meta: { ioGateway: false, appDataDir: '/home/k/.gemini/antigravity-cli', recordsDir: `/home/k/.gemini/antigravity-cli/brain/${activeAgyId}` },
      },
      { handle: 'active-mislabeled-agy', description: 'Active IO Antigravity mislabeled as CLI.' }
    );
    store.register(
      {
        vendor: 'antigravity',
        nativeId: dormantAgyId,
        meta: { ioGateway: false, appDataDir: '/home/k/.gemini/antigravity', recordsDir: `/home/k/.gemini/antigravity/brain/${dormantAgyId}` },
      },
      { handle: 'dormant-mislabeled-agy', description: 'Dormant IO Antigravity mislabeled as Desktop.' }
    );
    store.register(
      {
        vendor: 'antigravity',
        nativeId: desktopOnlyId,
        meta: { ioGateway: false, appDataDir: '/home/k/.gemini/antigravity', recordsDir: `/home/k/.gemini/antigravity/brain/${desktopOnlyId}` },
      },
      { handle: 'true-desktop-agy', description: 'True Antigravity Desktop session.' }
    );
    store.register(
      {
        vendor: 'codex',
        nativeId: mislabeledCodexId,
        meta: { ioGateway: false, codexApp: false },
      },
      { handle: 'mislabeled-codex', description: 'IO Codex mislabeled as Codex CLI.' }
    );

    // Mark dormant-mislabeled-agy dormant
    const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString();
    store.db.prepare("UPDATE sessions SET status = 'dormant', last_seen_at = ? WHERE handle = ?").run(tenDaysAgo, 'dormant-mislabeled-agy');

    // Queue a stuck pull-antigravity delivery for active-mislabeled-agy before reconciliation
    const stuckMsg = store.sendMessage(sender, { recipients: ['active-mislabeled-agy'], text: 'Queued before heal' });
    assert.equal(stuckMsg.deliveries[0].routeKind, 'pull-antigravity');

    const monitor = new LivenessMonitor(store, {
      ioGateways: [{ socketPath: '/tmp/fake-prod-notify.sock' }],
      lookupIoSession: async ({ lane, nativeId }) => {
        if (lane === 'antigravity' && nativeId === activeAgyId) {
          return { status: 'found', chatId: 'chat-active-agy', lane, nativeId, title: 'Healed Advisor', ephemeral: false };
        }
        if (lane === 'antigravity' && nativeId === dormantAgyId) {
          return { status: 'found', chatId: 'chat-dormant-agy', lane, nativeId, title: 'Dormant IO Docs', ephemeral: false };
        }
        if (lane === 'codex' && nativeId === mislabeledCodexId) {
          return { status: 'found', chatId: 'chat-codex-1', lane, nativeId, title: 'Healed Codex', ephemeral: false };
        }
        return { status: 'not_found' };
      },
      inspectOpenCode: async () => ({ status: 'unreachable' }),
    });

    const tick = await monitor.tick();
    assert.equal(tick.updated, 3);
    assert.equal(tick.revived, 0);

    // Active mislabeled Antigravity healed to IO (Antigravity) + queued delivery rerouted to push-io-antigravity
    const healedActive = store.getSessionByHandle('active-mislabeled-agy');
    assert.equal(healedActive.platform, 'IO (Antigravity)');
    assert.equal(healedActive.routeKind, 'push-io-antigravity');
    assert.equal(healedActive.meta.ioGateway, true);
    assert.equal(healedActive.meta.ioChatId, 'chat-active-agy');
    assert.equal(healedActive.sessionTitle, 'Healed Advisor');
    assert.equal(store.readReceipt(sender, { messageId: stuckMsg.messageId }).deliveries[0].routeKind, 'push-io-antigravity');

    // Dormant mislabeled Antigravity healed to IO (Antigravity) WITHOUT falsely reviving dormant -> active
    const healedDormant = store.getSessionByHandle('dormant-mislabeled-agy');
    assert.equal(healedDormant.platform, 'IO (Antigravity)');
    assert.equal(healedDormant.routeKind, 'push-io-antigravity');
    assert.equal(healedDormant.status, 'dormant');
    assert.equal(healedDormant.meta.ioChatId, 'chat-dormant-agy');

    // True Desktop Antigravity stays untouched
    const desktopRow = store.getSessionByHandle('true-desktop-agy');
    assert.equal(desktopRow.platform, 'Antigravity Desktop');
    assert.equal(desktopRow.routeKind, 'pull-antigravity');

    // Mislabeled Codex healed to IO (Codex)
    const healedCodex = store.getSessionByHandle('mislabeled-codex');
    assert.equal(healedCodex.platform, 'IO (Codex)');
    assert.equal(healedCodex.routeKind, 'push-io-codex');
    assert.equal(healedCodex.meta.ioGateway, true);
    assert.equal(healedCodex.meta.ioChatId, 'chat-codex-1');
  });
});
