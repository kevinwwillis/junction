import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JunctionStore } from '../src/store.mjs';
import { createJunctionHttpServer } from '../src/http.mjs';

const cleanups = [];
afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()();
  }
});

async function startServer() {
  const dir = mkdtempSync(join(tmpdir(), 'junction-v2-http-'));
  const store = new JunctionStore(join(dir, 'junction.db'));
  const token = 'test-token-0123456789abcdef';
  const server = createJunctionHttpServer(store, { token });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  cleanups.push(async () => {
    server.closeIdleConnections?.();
    await new Promise((resolve) => server.close(resolve));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { baseUrl, token, store };
}

describe('Junction v2 HTTP server', () => {
  it('enforces auth, rejects browser Origin, 415 content-type, and malformed JSON', async () => {
    const { baseUrl, token } = await startServer();

    assert.equal((await fetch(`${baseUrl}/health`)).status, 401);
    assert.equal((await fetch(`${baseUrl}/health`, {
      headers: { authorization: `Bearer ${token}`, origin: 'https://evil.example' },
    })).status, 403);

    assert.equal((await fetch(`${baseUrl}/api/rpc`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'text/plain' },
      body: '{}',
    })).status, 415);

    assert.equal((await fetch(`${baseUrl}/api/rpc`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: '{not-json',
    })).status, 400);

    const ok = await fetch(`${baseUrl}/health`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).ok, true);
  });

  it('handles 64 KB payloads, /api/agents, /api/deliveries/claim+complete, and rejects >256 KiB frames', async () => {
    const { baseUrl, token } = await startServer();
    const rpc = (method, caller, args) => fetch(`${baseUrl}/api/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ method, caller, args }),
    });

    const a = { vendor: 'antigravity', nativeId: '11111111-1111-1111-1111-111111111111' };
    const b = { vendor: 'opencode', nativeId: 'ses_b' };
    assert.equal((await rpc('register', a, { handle: 'sender', description: 'HTTP test sender. Contact me for test messages.' })).status, 200);
    assert.equal((await rpc('register', b, { handle: 'receiver', description: 'HTTP test receiver. Contact me for test messages.' })).status, 200);

    const agentsRes = await fetch(`${baseUrl}/api/agents`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(agentsRes.status, 200);
    assert.equal((await agentsRes.json()).agents.length, 2);

    const bigText = 'M'.repeat(65_536);
    const sendRes = await rpc('send_message', a, { recipients: ['receiver'], text: bigText });
    assert.equal(sendRes.status, 200);

    const claimRes = await fetch(`${baseUrl}/api/deliveries/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ routeKinds: ['push-io-or-opencode'], owner: 'test', limit: 1 }),
    });
    assert.equal(claimRes.status, 200);
    const { deliveries } = await claimRes.json();
    assert.equal(deliveries.length, 1);
    assert.ok(deliveries[0].wakeText.includes('Long message (65536 chars)'));
    assert.ok(deliveries[0].wakeText.length < 600);

    const compRes = await fetch(`${baseUrl}/api/deliveries/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({
        deliveryId: deliveries[0].deliveryId,
        leaseId: deliveries[0].leaseId,
        outcome: 'delivered',
        evidence: { source: 'http-test' },
      }),
    });
    assert.equal(compRes.status, 200);
    assert.equal((await compRes.json()).state, 'delivered');

    const hugeRes = await fetch(`${baseUrl}/api/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ method: 'send_message', caller: a, args: { recipients: ['receiver'], text: 'X'.repeat(270_000) } }),
    });
    assert.equal(hugeRes.status, 413);
  });

  it('serves bounded read-only GET /api/receipts with delivery lifecycle timestamps and zero message body text', async () => {
    const { baseUrl, token } = await startServer();
    const authHeaders = { authorization: `Bearer ${token}` };
    const rpc = (method, caller, args) => fetch(`${baseUrl}/api/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authHeaders },
      body: JSON.stringify({ method, caller, args }),
    });

    const sender = { vendor: 'antigravity', nativeId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' };
    const agyRecip = {
      vendor: 'antigravity',
      nativeId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
      meta: { appDataDir: '/home/k/.gemini/antigravity', recordsDir: '/home/k/.gemini/antigravity/brain/bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb' },
    };
    const ocRecip = { vendor: 'opencode', nativeId: 'ses_receipt_oc' };

    await rpc('register', sender, { handle: 'sender', description: 'Sender.' });
    await rpc('register', agyRecip, { handle: 'agy-peer', description: 'Antigravity peer.' });
    await rpc('register', ocRecip, { handle: 'oc-peer', description: 'OpenCode peer.' });

    const secretBody = 'TOP-SECRET-BODY-MUST-NEVER-LEAK-IN-RECEIPTS';
    const msg1 = await (await rpc('send_message', sender, { recipients: ['agy-peer'], text: secretBody })).json();
    const msg2 = await (await rpc('send_message', sender, { recipients: ['oc-peer'], text: 'Second secret body' })).json();

    // 1. Queued state: queuedAt present, later lifecycle timestamps null
    const qRes = await fetch(`${baseUrl}/api/receipts?messageIds=${msg1.messageId},${msg2.messageId},unknown-id`, { headers: authHeaders });
    assert.equal(qRes.status, 200);
    const qRaw = await qRes.text();
    assert.equal(qRaw.includes(secretBody), false);
    assert.equal(qRaw.includes('Second secret body'), false);
    const qBody = JSON.parse(qRaw);
    assert.deepEqual(qBody.missing, ['unknown-id']);
    assert.ok(qBody.observedAt);
    const d1Queued = qBody.receipts[msg1.messageId].deliveries[0];
    assert.equal(d1Queued.state, 'queued');
    assert.ok(d1Queued.queuedAt);
    assert.equal(d1Queued.sentAt, null);
    assert.equal(d1Queued.deliveredAt, null);
    assert.equal(d1Queued.readAt, null);
    assert.equal(d1Queued.ackedAt, null);
    assert.equal('text' in qBody.receipts[msg1.messageId], false);
    assert.equal('evidence' in d1Queued, false);

    // 2. Two-step sent -> delivered progression on msg1 preserves sentAt and populates deliveredAt
    const claim1 = await (await fetch(`${baseUrl}/api/deliveries/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authHeaders },
      body: JSON.stringify({ routeKinds: ['pull-antigravity'], owner: 'test', limit: 1 }),
    })).json();
    await fetch(`${baseUrl}/api/deliveries/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authHeaders },
      body: JSON.stringify({ deliveryId: claim1.deliveries[0].deliveryId, leaseId: claim1.deliveries[0].leaseId, outcome: 'sent', incrementAttempt: true }),
    });
    const afterSent = await (await fetch(`${baseUrl}/api/receipts?messageIds=${msg1.messageId}`, { headers: authHeaders })).json();
    const d1Sent = afterSent.receipts[msg1.messageId].deliveries[0];
    assert.equal(d1Sent.state, 'sent');
    assert.ok(d1Sent.sentAt);
    assert.equal(d1Sent.deliveredAt, null);

    await new Promise((r) => setTimeout(r, 10));
    const claim1b = await (await fetch(`${baseUrl}/api/deliveries/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authHeaders },
      body: JSON.stringify({ routeKinds: ['pull-antigravity'], owner: 'test', limit: 1, includeSent: true }),
    })).json();
    await fetch(`${baseUrl}/api/deliveries/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authHeaders },
      body: JSON.stringify({ deliveryId: claim1b.deliveries[0].deliveryId, leaseId: claim1b.deliveries[0].leaseId, outcome: 'delivered' }),
    });
    const afterDel = await (await fetch(`${baseUrl}/api/receipts?messageIds=${msg1.messageId}`, { headers: authHeaders })).json();
    const d1Del = afterDel.receipts[msg1.messageId].deliveries[0];
    assert.equal(d1Del.state, 'delivered');
    assert.equal(d1Del.sentAt, d1Sent.sentAt);
    assert.ok(d1Del.deliveredAt);
    assert.equal(d1Del.readAt, null);

    // 3. read_messages records readAt without changing state; ack_message records ackedAt
    const readRes = await (await rpc('read_messages', agyRecip, { messageId: msg1.messageId })).json();
    assert.ok(readRes.messages[0].readAt);
    const afterRead = await (await fetch(`${baseUrl}/api/receipts?messageIds=${msg1.messageId}`, { headers: authHeaders })).json();
    const d1Read = afterRead.receipts[msg1.messageId].deliveries[0];
    assert.equal(d1Read.state, 'delivered');
    assert.equal(d1Read.readAt, readRes.messages[0].readAt);
    assert.equal(d1Read.ackedAt, null);

    await rpc('ack_message', agyRecip, { messageId: msg1.messageId });
    const afterAck = await (await fetch(`${baseUrl}/api/receipts?messageIds=${msg1.messageId}&messageIds=${msg1.messageId}`, { headers: authHeaders })).json();
    const d1Ack = afterAck.receipts[msg1.messageId].deliveries[0];
    assert.equal(d1Ack.state, 'acknowledged');
    assert.equal(d1Ack.readAt, d1Read.readAt);
    assert.ok(d1Ack.ackedAt);

    // Also exposed via MCP read_receipt
    const rpcReceipt = await (await rpc('read_receipt', sender, { messageId: msg1.messageId })).json();
    assert.equal(rpcReceipt.deliveries[0].queuedAt, d1Ack.queuedAt);
    assert.equal(rpcReceipt.deliveries[0].sentAt, d1Ack.sentAt);
    assert.equal(rpcReceipt.deliveries[0].deliveredAt, d1Ack.deliveredAt);
    assert.equal(rpcReceipt.deliveries[0].readAt, d1Ack.readAt);
    assert.equal(rpcReceipt.deliveries[0].ackedAt, d1Ack.ackedAt);

    // 4. Single-step push queued -> delivered sets both sentAt and deliveredAt; read_messages(markAck: true) sets both readAt and ackedAt
    const claim2 = await (await fetch(`${baseUrl}/api/deliveries/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authHeaders },
      body: JSON.stringify({ routeKinds: ['push-io-or-opencode'], owner: 'test', limit: 1 }),
    })).json();
    await fetch(`${baseUrl}/api/deliveries/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authHeaders },
      body: JSON.stringify({ deliveryId: claim2.deliveries[0].deliveryId, leaseId: claim2.deliveries[0].leaseId, outcome: 'delivered', incrementAttempt: true }),
    });
    await rpc('read_messages', ocRecip, { messageId: msg2.messageId, markAck: true });
    const afterPush = await (await fetch(`${baseUrl}/api/receipts?messageIds=${msg2.messageId}`, { headers: authHeaders })).json();
    const d2 = afterPush.receipts[msg2.messageId].deliveries[0];
    assert.equal(d2.state, 'acknowledged');
    assert.ok(d2.sentAt);
    assert.equal(d2.deliveredAt, d2.sentAt);
    assert.ok(d2.readAt);
    assert.equal(d2.ackedAt, d2.readAt);

    // 5. Validation & security guards: missing, empty segment, >100 cap, unauth, Origin
    assert.equal((await fetch(`${baseUrl}/api/receipts`, { headers: authHeaders })).status, 400);
    assert.equal((await fetch(`${baseUrl}/api/receipts?messageIds=`, { headers: authHeaders })).status, 400);
    assert.equal((await fetch(`${baseUrl}/api/receipts?messageIds=${msg1.messageId},,`, { headers: authHeaders })).status, 400);
    const tooMany = Array.from({ length: 101 }, (_, i) => `msg-${i}`).join(',');
    assert.equal((await fetch(`${baseUrl}/api/receipts?messageIds=${tooMany}`, { headers: authHeaders })).status, 400);
    assert.equal((await fetch(`${baseUrl}/api/receipts?messageIds=${msg1.messageId}`)).status, 401);
    assert.equal((await fetch(`${baseUrl}/api/receipts?messageIds=${msg1.messageId}`, {
      headers: { ...authHeaders, origin: 'https://evil.example' },
    })).status, 403);
  });

  it('atomically rebinds sessions via POST /api/sessions/rebind and belt-and-suspenders ioChatId auto-rebind', async () => {
    const { baseUrl, token, store } = await startServer();
    const authHeaders = { authorization: `Bearer ${token}` };
    const rpc = (method, caller, args) => fetch(`${baseUrl}/api/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authHeaders },
      body: JSON.stringify({ method, caller, args }),
    });
    const rebind = (payload) => fetch(`${baseUrl}/api/sessions/rebind`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authHeaders },
      body: JSON.stringify(payload),
    });

    const agyLane = {
      vendor: 'antigravity',
      nativeId: '6254afea-30d6-4b1b-be51-c537afc8d648',
      meta: {
        recordsDir: '/home/k/.gemini/antigravity-cli/brain/6254afea-30d6-4b1b-be51-c537afc8d648',
        appDataDir: '/home/k/.gemini/antigravity-cli',
        ioGateway: true,
        sessionTitle: 'IO Feature Onboarding',
        ioChatId: 'io-chat-feature-1',
      },
    };
    const claudeLane = {
      vendor: 'claude-code',
      nativeId: 'a8cd95c7-1513-49c9-a071-001a3f342a80',
      meta: { ioGateway: true, claudeDesktop: false, sessionTitle: 'IO Feature Onboarding', ioChatId: 'io-chat-feature-1' },
    };
    const codexLane = {
      vendor: 'codex',
      nativeId: '01a285a3-1a5d-7071-8ec1-005fbe7b8792',
      meta: { ioGateway: true, codexApp: false, sessionTitle: 'IO Feature Onboarding', ioChatId: 'io-chat-feature-1' },
    };
    const peer = { vendor: 'opencode', nativeId: 'ses_peer_rebind', meta: { ioGateway: true } };

    // Unregistered chat rebind is a safe idempotent no-op
    const noopRes = await rebind({
      fromSessionKey: 'antigravity:6254afea-30d6-4b1b-be51-c537afc8d648',
      to: { vendor: 'claude-code', nativeId: claudeLane.nativeId, meta: { ioGateway: true } },
    });
    assert.equal(noopRes.status, 200);
    assert.equal((await noopRes.json()).rebound, false);

    // Register io-feature-onboarding on Antigravity lane with full metadata + custom space + open intake
    await rpc('register', agyLane, {
      handle: 'io-feature-onboarding',
      displayName: 'IO Feature Onboarding',
      description: 'Triages IO feedback and feature requests.',
      tags: ['io', 'onboarding', 'triage'],
      ownedRepos: ['~/work/io'],
      allowUnregisteredSenders: true,
    });
    await rpc('manage_space', agyLane, { action: 'create', space: 'io-ops' });
    await rpc('register', peer, { handle: 'peer-mgr', description: 'Peer manager.', spaces: ['io-ops'] });
    const origRegisteredAt = store.getSessionByHandle('io-feature-onboarding').registeredAt;

    // Send 2 messages to io-feature-onboarding before switch: 1 delivered (unacked), 1 queued
    const msgDelivered = await (await rpc('send_message', peer, {
      recipients: ['io-feature-onboarding'],
      space: 'io-ops',
      text: 'Already delivered before switch',
    })).json();
    const claimed = await (await fetch(`${baseUrl}/api/deliveries/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authHeaders },
      body: JSON.stringify({ routeKinds: ['push-io-antigravity'], owner: 'test', limit: 1 }),
    })).json();
    await fetch(`${baseUrl}/api/deliveries/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authHeaders },
      body: JSON.stringify({ deliveryId: claimed.deliveries[0].deliveryId, leaseId: claimed.deliveries[0].leaseId, outcome: 'delivered' }),
    });
    const msgQueued = await (await rpc('send_message', peer, {
      recipients: ['io-feature-onboarding'],
      text: 'Still queued during switch',
    })).json();

    // 1. Explicit gateway POST /api/sessions/rebind Antigravity -> Claude
    const rebindRes = await rebind({
      fromSessionKey: `antigravity:${agyLane.nativeId}`,
      to: { vendor: 'claude-code', nativeId: claudeLane.nativeId, meta: { ioGateway: true } },
      reason: 'io-model-switch',
    });
    assert.equal(rebindRes.status, 200);
    const rb = await rebindRes.json();
    assert.equal(rb.rebound, true);
    assert.equal(rb.handle, 'io-feature-onboarding');
    assert.equal(rb.retargetedDeliveries, 2);
    assert.equal(rb.requeuedDeliveries, 1);
    assert.equal(rb.agent.sessionKey, `claude-code:${claudeLane.nativeId}`);
    assert.equal(rb.agent.platform, 'IO (Claude)');
    assert.equal(rb.agent.routeKind, 'push-io-claude');
    assert.equal(rb.agent.displayName, 'IO Feature Onboarding');
    assert.equal(rb.agent.description, 'Triages IO feedback and feature requests.');
    assert.deepEqual(rb.agent.tags, ['io', 'onboarding', 'triage']);
    assert.deepEqual(rb.agent.ownedRepos, ['~/work/io']);
    assert.equal(rb.agent.allowUnregisteredSenders, true);
    assert.equal(rb.agent.registeredAt, origRegisteredAt);
    assert.deepEqual(rb.agent.spaces, ['general', 'io-ops']);
    assert.equal(rb.agent.meta.recordsDir, undefined, 'Must not leak Antigravity paths onto Claude session');
    assert.equal(rb.agent.meta.ioChatId, 'io-chat-feature-1');

    // Old Antigravity key is cleanly retired with NO self-takeover notice queued
    const oldSession = store.getSession(`antigravity:${agyLane.nativeId}`);
    assert.equal(oldSession.status, 'deregistered');
    assert.equal(oldSession.handle, null);
    assert.equal(oldSession.unreadCount, 0);

    // Delivered message stayed 'delivered' (no duplicate wake spam) and ack_message from Claude succeeds!
    const receiptDel = await (await rpc('read_receipt', peer, { messageId: msgDelivered.messageId })).json();
    assert.equal(receiptDel.deliveries[0].state, 'delivered');
    assert.equal(receiptDel.deliveries[0].recipientSessionKey, `claude-code:${claudeLane.nativeId}`);
    assert.equal(receiptDel.deliveries[0].routeKind, 'push-io-claude');
    const ackRes = await rpc('ack_message', claudeLane, { messageId: msgDelivered.messageId });
    assert.equal(ackRes.status, 200);

    // Queued message was retargeted & queued onto push-io-claude
    const receiptQueued = await (await rpc('read_receipt', peer, { messageId: msgQueued.messageId })).json();
    assert.equal(receiptQueued.deliveries[0].state, 'queued');
    assert.equal(receiptQueued.deliveries[0].routeKind, 'push-io-claude');

    // Claude lane can immediately send_message without re-registering
    const claudeSend = await rpc('send_message', claudeLane, { recipients: ['peer-mgr'], text: 'Switched to Claude seamlessly!' });
    assert.equal(claudeSend.status, 200);
    assert.equal((await claudeSend.json()).sender, 'io-feature-onboarding');

    // 2. Belt-and-suspenders ioChatId auto-rebind: Claude -> Codex without explicit HTTP rebind
    // First, an ephemeral scheduled run sharing the SAME ioChatId (ioEphemeral: true) must NOT hijack the handle or unread deliveries!
    const scheduledRun = {
      vendor: 'codex',
      nativeId: '01a285a3-9999-7071-8ec1-005fbe7b8792',
      meta: { ioGateway: true, codexApp: false, ioChatId: 'io-chat-feature-1', ioEphemeral: true },
    };
    const schedList = await rpc('list_agents', scheduledRun, {});
    assert.equal(schedList.status, 200);
    assert.equal(store.getSessionByHandle('io-feature-onboarding').sessionKey, `claude-code:${claudeLane.nativeId}`);
    assert.equal(store.getSession(`codex:${scheduledRun.nativeId}`), null);

    const codexSend = await rpc('send_message', codexLane, { recipients: ['peer-mgr'], text: 'Now on Codex via auto-rebind!' });
    assert.equal(codexSend.status, 200);
    const codexSentBody = await codexSend.json();
    assert.equal(codexSentBody.sender, 'io-feature-onboarding');
    const codexRow = store.getSessionByHandle('io-feature-onboarding');
    assert.equal(codexRow.sessionKey, `codex:${codexLane.nativeId}`);
    assert.equal(codexRow.platform, 'IO (Codex)');
    assert.equal(codexRow.routeKind, 'push-io-codex');
    assert.equal(codexRow.displayName, 'IO Feature Onboarding');
    assert.deepEqual(codexRow.tags, ['io', 'onboarding', 'triage']);

    // 3. Rebind back to original Antigravity session ID restores its recordsDir without conflict
    const backRes = await rebind({
      from: { vendor: 'codex', nativeId: codexLane.nativeId },
      to: { vendor: 'antigravity', nativeId: agyLane.nativeId, meta: { ioGateway: true } },
    });
    assert.equal(backRes.status, 200);
    const backBody = await backRes.json();
    assert.equal(backBody.rebound, true);
    assert.equal(backBody.agent.sessionKey, `antigravity:${agyLane.nativeId}`);
    assert.equal(backBody.agent.meta.recordsDir, agyLane.meta.recordsDir);

    // 3b. Same-session rebind refreshes stale queued delivery route_kind (e.g. pull-claude-socket -> push-io-claude)
    const mislabeledClaude = {
      vendor: 'claude-code',
      nativeId: '77777777-7777-7777-7777-777777777777',
      meta: { ioGateway: false, claudeDesktop: false },
    };
    await rpc('register', mislabeledClaude, { handle: 'mislabeled-io-claude', description: 'Mislabeled Claude.' });
    const stuckMsg = await (await rpc('send_message', peer, { recipients: ['mislabeled-io-claude'], text: 'Wake me via IO!' })).json();
    assert.equal(stuckMsg.deliveries[0].routeKind, 'pull-claude-socket');
    const fixRouteRes = await rebind({
      fromSessionKey: `claude-code:${mislabeledClaude.nativeId}`,
      to: { vendor: 'claude-code', nativeId: mislabeledClaude.nativeId, meta: { ioGateway: true, claudeDesktop: false } },
      reason: 'repair-io-route',
    });
    assert.equal(fixRouteRes.status, 200);
    const fixRouteBody = await fixRouteRes.json();
    assert.equal(fixRouteBody.rebound, false);
    assert.equal(fixRouteBody.reason, 'same_session');
    assert.equal(fixRouteBody.retargetedDeliveries, 1);
    assert.equal(fixRouteBody.requeuedDeliveries, 1);
    assert.equal(fixRouteBody.agent.platform, 'IO (Claude)');
    assert.equal(fixRouteBody.agent.routeKind, 'push-io-claude');
    const fixedReceipt = await (await rpc('read_receipt', peer, { messageId: stuckMsg.messageId })).json();
    assert.equal(fixedReceipt.deliveries[0].routeKind, 'push-io-claude');

    // Subsequent Claude tool calls or re-register with stripped hook env (ioGateway: false) must NOT downgrade confirmed ioGateway: true
    await rpc('list_agents', mislabeledClaude, {});
    const afterList = store.getSessionByHandle('mislabeled-io-claude');
    assert.equal(afterList.platform, 'IO (Claude)');
    assert.equal(afterList.routeKind, 'push-io-claude');
    assert.equal(afterList.meta.ioGateway, true);
    await rpc('register', mislabeledClaude, { handle: 'mislabeled-io-claude', tags: ['sticky'] });
    const afterRereg = store.getSessionByHandle('mislabeled-io-claude');
    assert.equal(afterRereg.platform, 'IO (Claude)');
    assert.equal(afterRereg.routeKind, 'push-io-claude');
    assert.equal(afterRereg.meta.ioGateway, true);

    // 4. 409 CONFLICT when target already owns a different active handle
    const conflictRes = await rebind({
      fromSessionKey: `antigravity:${agyLane.nativeId}`,
      to: { vendor: 'opencode', nativeId: peer.nativeId, meta: { ioGateway: true } },
    });
    assert.equal(conflictRes.status, 409);

    // 5. Validation & auth guards
    assert.equal((await rebind({ to: { vendor: 'codex', nativeId: codexLane.nativeId } })).status, 400);
    assert.equal((await rebind({
      fromSessionKey: `antigravity:${agyLane.nativeId}`,
      from: { vendor: 'antigravity', nativeId: agyLane.nativeId },
      to: { vendor: 'codex', nativeId: codexLane.nativeId },
    })).status, 400);
    assert.equal((await fetch(`${baseUrl}/api/sessions/rebind`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fromSessionKey: `antigravity:${agyLane.nativeId}`, to: { vendor: 'codex', nativeId: codexLane.nativeId } }),
    })).status, 401);
    assert.equal((await fetch(`${baseUrl}/api/sessions/rebind`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authHeaders, origin: 'https://evil.example' },
      body: JSON.stringify({ fromSessionKey: `antigravity:${agyLane.nativeId}`, to: { vendor: 'codex', nativeId: codexLane.nativeId } }),
    })).status, 403);
  });

  it('provisions and deprovisions IO standing team seats, tracks descriptionSource/descriptionUpdatedAt, and auto-rebinds on turn 1', async () => {
    const { store, baseUrl, token } = await startServer();
    const authHeaders = { authorization: `Bearer ${token}` };
    const rpc = (method, caller, args) => fetch(`${baseUrl}/api/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authHeaders },
      body: JSON.stringify({ method, caller, args }),
    });
    const provision = (body) => fetch(`${baseUrl}/api/sessions/provision`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authHeaders },
      body: JSON.stringify(body),
    });
    const deprovision = (body) => fetch(`${baseUrl}/api/sessions/deprovision`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authHeaders },
      body: JSON.stringify(body),
    });

    // 1. Provision an unopened standing team seat with only ioChatId -> vendor 'io' / push-io-chat
    const p1Res = await provision({
      ioChatId: 'chat-seat-perf',
      handle: 'io-perf',
      displayName: 'IO Performance',
      description: 'Performance on the IO team in IO (description not yet written by member).',
      tags: ['io', 'perf', 'team-seat'],
      teamRunId: 'run-io-team',
      workerId: 'worker-perf',
      sessionTitle: 'IO · @perf',
    });
    assert.equal(p1Res.status, 200);
    const p1 = await p1Res.json();
    assert.equal(p1.provisioned, true);
    assert.equal(p1.alreadyRegistered, false);
    assert.equal(p1.handle, 'io-perf');
    assert.equal(p1.sessionKey, 'io:chat-seat-perf');
    assert.equal(p1.agent.platform, 'IO');
    assert.equal(p1.agent.routeKind, 'push-io-chat');
    assert.equal(p1.agent.descriptionSource, 'placeholder');
    assert.equal(p1.agent.descriptionUpdatedAt, null);
    assert.equal(p1.agent.meta.ioGateway, true);
    assert.equal(p1.agent.meta.ioChatId, 'chat-seat-perf');
    assert.equal(p1.agent.meta.teamRunId, 'run-io-team');
    assert.equal(p1.agent.meta.workerId, 'worker-perf');
    assert.deepEqual(p1.agent.tags, ['io', 'perf', 'team-seat']);

    // Idempotent re-provision updates placeholder wording without marking agent-authored
    const p1AgainRes = await provision({
      ioChatId: 'chat-seat-perf',
      handle: 'ignored-new-handle',
      description: 'Perf specialist on the IO team in IO (description not yet written by member).',
      tags: ['io', 'latency'],
      teamRunId: 'run-io-team',
      workerId: 'worker-perf',
    });
    assert.equal(p1AgainRes.status, 200);
    const p1Again = await p1AgainRes.json();
    assert.equal(p1Again.provisioned, false);
    assert.equal(p1Again.alreadyRegistered, true);
    assert.equal(p1Again.handle, 'io-perf');
    assert.equal(p1Again.agent.descriptionSource, 'placeholder');
    assert.equal(p1Again.agent.descriptionUpdatedAt, null);
    assert.match(p1Again.agent.description, /^Perf specialist/);
    assert.deepEqual(p1Again.agent.tags, ['io', 'perf', 'team-seat', 'latency']);

    // Peer sends a message to the unopened seat before turn 1
    const peer = { vendor: 'antigravity', nativeId: '11111111-1111-4111-8111-111111111111', meta: { ioGateway: true } };
    await rpc('register', peer, { handle: 'outside-peer', description: 'Outside caller.' });
    const msgBeforeTurn1 = await (await rpc('send_message', peer, {
      recipients: ['io-perf'],
      text: 'Hello unopened seat!',
    })).json();
    assert.equal(msgBeforeTurn1.deliveries[0].routeKind, 'push-io-chat');
    assert.equal(msgBeforeTurn1.deliveries[0].state, 'queued');

    // 2. Turn 1: seat wakes up on Claude and calls register WITHOUT handle (only description)
    const seatClaude = {
      vendor: 'claude-code',
      nativeId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      meta: { ioGateway: true, ioChatId: 'chat-seat-perf', claudeDesktop: false },
    };
    const r1Res = await rpc('register', seatClaude, {
      description: 'Profiles IO latency, startup speed, and memory regressions. Contact me for perf audits.',
    });
    assert.equal(r1Res.status, 200);
    const r1 = await r1Res.json();
    assert.equal(r1.agent.handle, 'io-perf');
    assert.equal(r1.agent.sessionKey, `claude-code:${seatClaude.nativeId}`);
    assert.equal(r1.agent.platform, 'IO (Claude)');
    assert.equal(r1.agent.routeKind, 'push-io-claude');
    assert.equal(r1.agent.descriptionSource, 'agent');
    assert.ok(typeof r1.agent.descriptionUpdatedAt === 'string' && r1.agent.descriptionUpdatedAt.length > 0);
    assert.equal(r1.agent.meta.ioChatId, 'chat-seat-perf');
    assert.equal(r1.agent.meta.teamRunId, 'run-io-team');
    assert.equal(r1.agent.meta.workerId, 'worker-perf');

    // Queued message from before turn 1 followed the auto-rebind onto push-io-claude
    const receiptAfterTurn1 = await (await rpc('read_receipt', peer, { messageId: msgBeforeTurn1.messageId })).json();
    assert.equal(receiptAfterTurn1.deliveries[0].recipientSessionKey, `claude-code:${seatClaude.nativeId}`);
    assert.equal(receiptAfterTurn1.deliveries[0].routeKind, 'push-io-claude');

    // Re-provisioning an already-registered agent-authored member must NEVER rename handle, overwrite description, overwrite displayName by default, or downgrade to io:<chatId>
    const pExistingRes = await provision({
      ioChatId: 'chat-seat-perf',
      handle: 'would-rename',
      displayName: 'Should NOT overwrite without opt-in',
      description: 'Should NOT overwrite agent description.',
      tags: ['perf', 'extra-tag'],
      teamRunId: 'run-io-team',
      workerId: 'worker-perf',
    });
    assert.equal(pExistingRes.status, 200);
    const pExisting = await pExistingRes.json();
    assert.equal(pExisting.provisioned, false);
    assert.equal(pExisting.alreadyRegistered, true);
    assert.equal(pExisting.displayNameUpdated, false);
    assert.equal(pExisting.handle, 'io-perf');
    assert.equal(pExisting.agent.displayName, 'IO Performance');
    assert.equal(pExisting.sessionKey, `claude-code:${seatClaude.nativeId}`);
    assert.equal(pExisting.agent.descriptionSource, 'agent');
    assert.equal(pExisting.agent.description, 'Profiles IO latency, startup speed, and memory regressions. Contact me for perf audits.');
    assert.equal(pExisting.agent.descriptionUpdatedAt, r1.agent.descriptionUpdatedAt);
    assert.ok(pExisting.agent.tags.includes('extra-tag'));

    // Opt-in updateDisplayName: true updates displayName in-place without waking or modifying handle/description/status/lastSeenAt/deliveries
    let changeEventsOnRename = 0;
    const onRenameChange = () => { changeEventsOnRename += 1; };
    store.events.on('change', onRenameChange);
    try {
      const pRenameRes = await provision({
        ioChatId: 'chat-seat-perf',
        handle: 'would-still-not-rename-handle',
        displayName: 'IO Core — Perf Specialist',
        updateDisplayName: true,
        description: 'Should STILL NOT overwrite agent description.',
      });
      assert.equal(pRenameRes.status, 200);
      const pRename = await pRenameRes.json();
      assert.equal(pRename.provisioned, false);
      assert.equal(pRename.alreadyRegistered, true);
      assert.equal(pRename.rebound, false);
      assert.equal(pRename.displayNameUpdated, true);
      assert.equal(pRename.handle, 'io-perf');
      assert.equal(pRename.agent.displayName, 'IO Core — Perf Specialist');
      assert.equal(pRename.agent.description, 'Profiles IO latency, startup speed, and memory regressions. Contact me for perf audits.');
      assert.equal(pRename.agent.descriptionSource, 'agent');
      assert.equal(pRename.agent.descriptionUpdatedAt, r1.agent.descriptionUpdatedAt);
      assert.equal(pRename.agent.status, pExisting.agent.status);
      assert.equal(pRename.agent.lastSeenAt, pExisting.agent.lastSeenAt);
      assert.equal(changeEventsOnRename, 0);

      // Repeating updateDisplayName: true with identical displayName is idempotent (displayNameUpdated: false)
      const pRenameAgainRes = await provision({
        ioChatId: 'chat-seat-perf',
        displayName: 'IO Core — Perf Specialist',
        updateDisplayName: true,
      });
      assert.equal(pRenameAgainRes.status, 200);
      const pRenameAgain = await pRenameAgainRes.json();
      assert.equal(pRenameAgain.displayNameUpdated, false);
      assert.equal(pRenameAgain.agent.displayName, 'IO Core — Perf Specialist');
      assert.equal(changeEventsOnRename, 0);
    } finally {
      store.events.off('change', onRenameChange);
    }

    // Queued unread message from before rename remained intact and unmodified
    const receiptAfterRename = await (await rpc('read_receipt', peer, { messageId: msgBeforeTurn1.messageId })).json();
    assert.equal(receiptAfterRename.deliveries[0].state, 'queued');
    assert.equal(receiptAfterRename.deliveries[0].recipientSessionKey, `claude-code:${seatClaude.nativeId}`);

    // list_agents query matches updated displayName immediately
    const renamedSearch = await (await fetch(`${baseUrl}/api/agents?query=${encodeURIComponent('IO Core Perf')}`, { headers: authHeaders })).json();
    assert.equal(renamedSearch.agents.some((a) => a.handle === 'io-perf' && a.displayName === 'IO Core — Perf Specialist'), true);

    // Validation: updateDisplayName requires boolean and non-empty displayName when true
    assert.equal((await provision({ ioChatId: 'chat-seat-perf', updateDisplayName: true })).status, 400);
    assert.equal((await provision({ ioChatId: 'chat-seat-perf', displayName: '   ', updateDisplayName: true })).status, 400);
    assert.equal((await provision({ ioChatId: 'chat-seat-perf', displayName: 'Valid', updateDisplayName: 'true' })).status, 400);

    // Re-provisioning a materialized session with explicit vendor: 'io' must NOT downgrade it back to io:<chatId>
    const pExplicitIoRes = await provision({
      ioChatId: 'chat-seat-perf',
      vendor: 'io',
      nativeId: 'chat-seat-perf',
      handle: 'io-perf',
      description: 'Must not downgrade.',
    });
    assert.equal(pExplicitIoRes.status, 200);
    const pExplicitIo = await pExplicitIoRes.json();
    assert.equal(pExplicitIo.rebound, false);
    assert.equal(pExplicitIo.sessionKey, `claude-code:${seatClaude.nativeId}`);
    assert.equal(pExplicitIo.agent.routeKind, 'push-io-claude');

    // GET /api/agents exposes all scheduled-check fields
    const agentsBody = await (await fetch(`${baseUrl}/api/agents?query=io-perf`, { headers: authHeaders })).json();
    const listedSeat = agentsBody.agents.find((a) => a.handle === 'io-perf');
    assert.ok(listedSeat);
    assert.equal(listedSeat.descriptionSource, 'agent');
    assert.equal(listedSeat.descriptionUpdatedAt, r1.agent.descriptionUpdatedAt);
    assert.equal(listedSeat.meta.ioChatId, 'chat-seat-perf');
    assert.equal(listedSeat.meta.teamRunId, 'run-io-team');
    assert.equal(listedSeat.meta.workerId, 'worker-perf');

    // 3. Provisioning with handle collision returns 409 CONFLICT without displacing existing owner
    const collisionRes = await provision({
      ioChatId: 'chat-collision',
      handle: 'io-perf',
      description: 'Duplicate handle attempt.',
    });
    assert.equal(collisionRes.status, 409);

    // 4. Provisioning an unopened seat then materializing it explicitly via provision(vendor, nativeId) with updateDisplayName: true
    const pMatCreateRes = await provision({
      ioChatId: 'chat-materialize',
      handle: 'sttc-ras',
      displayName: 'STTC Old — RAS',
      updateDisplayName: true,
      description: 'RAS on the STTC team in IO (description not yet written by member).',
      teamRunId: 'run-sttc',
      workerId: 'worker-ras',
    });
    assert.equal(pMatCreateRes.status, 200);
    const pMatCreate = await pMatCreateRes.json();
    assert.equal(pMatCreate.provisioned, true);
    assert.equal(pMatCreate.displayNameUpdated, false);
    assert.equal(pMatCreate.agent.displayName, 'STTC Old — RAS');

    const matRes = await provision({
      ioChatId: 'chat-materialize',
      vendor: 'antigravity',
      nativeId: '22222222-2222-4222-8222-222222222222',
      displayName: 'STTC Renamed — RAS',
      updateDisplayName: true,
      teamRunId: 'run-sttc',
      workerId: 'worker-ras',
    });
    assert.equal(matRes.status, 200);
    const mat = await matRes.json();
    assert.equal(mat.rebound, true);
    assert.equal(mat.displayNameUpdated, true);
    assert.equal(mat.agent.displayName, 'STTC Renamed — RAS');
    assert.equal(mat.sessionKey, 'antigravity:22222222-2222-4222-8222-222222222222');
    assert.equal(mat.agent.descriptionSource, 'placeholder');
    assert.equal(mat.agent.descriptionUpdatedAt, null);
    assert.equal(mat.agent.meta.teamRunId, 'run-sttc');
    assert.equal(mat.agent.meta.workerId, 'worker-ras');

    // 4b. Materializing an unopened seat onto a concrete session that already owns a DIFFERENT handle must return 409 CONFLICT without split-brain ioChatId
    const otherOwner = { vendor: 'codex', nativeId: '33333333-3333-4333-8333-333333333333', meta: { ioGateway: true } };
    await rpc('register', otherOwner, { handle: 'existing-other', description: 'Already owns this codex session.' });
    await provision({
      ioChatId: 'chat-split-test',
      handle: 'seat-split-a',
      description: 'Unopened seat A.',
    });
    const splitConflictRes = await provision({
      ioChatId: 'chat-split-test',
      vendor: 'codex',
      nativeId: otherOwner.nativeId,
    });
    assert.equal(splitConflictRes.status, 409);
    assert.equal(store.getSessionByHandle('seat-split-a').sessionKey, 'io:chat-split-test');
    assert.equal(store.getSessionByHandle('existing-other').meta.ioChatId, undefined);

    // 5. Deprovision guard mismatch reports guardMismatch: true / alreadyDeprovisioned: false;
    // matching deprovision releases handle and cancels queued, deferred, AND in-flight leased deliveries
    const msgBeforeLeave = await (await rpc('send_message', peer, {
      recipients: ['io-perf'],
      text: 'Pending before seat leaves',
    })).json();
    // Lease one of the queued deliveries to verify in-flight leased delivery cancellation
    const leasedBatch = await (await fetch(`${baseUrl}/api/deliveries/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authHeaders },
      body: JSON.stringify({ routeKinds: ['push-io-claude'], owner: 'test-worker', limit: 1 }),
    })).json();
    assert.equal(leasedBatch.deliveries.length, 1);

    const wrongGuardRes = await deprovision({ ioChatId: 'chat-seat-perf', teamRunId: 'wrong-team' });
    assert.equal(wrongGuardRes.status, 200);
    const wrongGuard = await wrongGuardRes.json();
    assert.equal(wrongGuard.deprovisioned, false);
    assert.equal(wrongGuard.alreadyDeprovisioned, false);
    assert.equal(wrongGuard.guardMismatch, true);

    const depRes = await deprovision({ ioChatId: 'chat-seat-perf', teamRunId: 'run-io-team', reason: 'left-team' });
    assert.equal(depRes.status, 200);
    const dep = await depRes.json();
    assert.equal(dep.deprovisioned, true);
    assert.equal(dep.guardMismatch, false);
    assert.equal(dep.count, 1);
    assert.equal(dep.cancelledDeliveries, 2); // leased + queued deliveries both cancelled
    assert.equal(dep.sessions[0].releasedHandle, 'io-perf');
    assert.equal(store.getSessionByHandle('io-perf'), null);
    const cancelledReceipt = await (await rpc('read_receipt', peer, { messageId: msgBeforeLeave.messageId })).json();
    assert.equal(cancelledReceipt.deliveries[0].state, 'failed');
    assert.match(cancelledReceipt.deliveries[0].error, /deprovisioned/);

    // Second deprovision is idempotent
    const depAgain = await (await deprovision({ ioChatId: 'chat-seat-perf' })).json();
    assert.equal(depAgain.deprovisioned, false);
    assert.equal(depAgain.alreadyDeprovisioned, true);
    assert.equal(depAgain.guardMismatch, false);

    // Invalid meta.teamRunId type is rejected 400
    assert.equal((await provision({
      ioChatId: 'chat-bad-meta',
      handle: 'bad-meta-seat',
      description: 'Bad meta test.',
      meta: { teamRunId: 12345 },
    })).status, 400);

    // 6. Auth & Origin guards on provision/deprovision
    assert.equal((await fetch(`${baseUrl}/api/sessions/provision`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ioChatId: 'x', handle: 'x', description: 'x' }),
    })).status, 401);
    assert.equal((await fetch(`${baseUrl}/api/sessions/deprovision`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authHeaders, origin: 'https://evil.example' },
      body: JSON.stringify({ ioChatId: 'x' }),
    })).status, 403);
    assert.equal((await deprovision({})).status, 400);
    assert.equal((await rpc('register', { vendor: 'codex', nativeId: 'brand-new-no-handle' }, { description: 'Missing handle' })).status, 400);
  });
});
