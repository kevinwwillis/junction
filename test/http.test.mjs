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
});
