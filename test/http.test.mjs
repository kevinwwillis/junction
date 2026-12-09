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
});
