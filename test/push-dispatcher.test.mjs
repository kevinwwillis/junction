import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer } from 'ws';
import { JunctionStore } from '../src/store.mjs';
import { PushDispatcher } from '../src/push-dispatcher.mjs';
import { sendOpenCodeSynthetic } from '../src/opencode-client.mjs';

const cleanups = [];
afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()();
  }
});

async function startMockIoGateway({ ownedSessions = new Set(), requiredToken = null } = {}) {
  const received = [];
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((resolve) => wss.once('listening', resolve));
  wss.on('connection', (ws, req) => {
    const tokenHeader = req.headers['x-io-gateway-token'];
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8'));
      if (requiredToken && tokenHeader !== requiredToken) {
        ws.send(JSON.stringify({ id: msg.id, error: { code: 401, message: 'unauthorized' } }));
        return;
      }
      received.push(msg.params);
      const key = `${msg.params.lane}:${msg.params.nativeId}`;
      if (!ownedSessions.has(key)) {
        ws.send(JSON.stringify({ id: msg.id, error: { code: 404, message: 'not found' } }));
        return;
      }
      ws.send(JSON.stringify({ id: msg.id, result: { inputSeq: received.length } }));
    });
  });
  const { port } = wss.address();
  cleanups.push(() => new Promise((resolve) => wss.close(resolve)));
  return { url: `ws://127.0.0.1:${port}`, received };
}

async function startMockOpenCode({ corruptPayload = false, reorderKeys = false, status = 200 } = {}) {
  const received = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const sessionID = decodeURIComponent(req.url.split('/')[3]);
    received.push({ sessionID, body });
    if (status !== 200) {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
      return;
    }
    const payload = reorderKeys
      ? {
          metadata: { junctionDeliveryId: body.metadata.junctionDeliveryId, junctionMessageId: body.metadata.junctionMessageId },
          description: body.description,
          text: body.text,
        }
      : {
          text: corruptPayload ? 'STALE OLD TEXT' : body.text,
          description: body.description,
          metadata: body.metadata,
        };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      data: {
        id: body.id,
        sessionID,
        type: 'synthetic',
        delivery: 'queue',
        payload,
      },
    }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  cleanups.push(() => new Promise((resolve) => server.close(resolve)));
  return { url: `http://127.0.0.1:${port}`, received };
}

describe('PushDispatcher (IO Prod + Standalone OpenCode)', () => {
  it('delivers IO Claude & IO OpenCode via WS input/notify with token header, falls back to standalone OpenCode on 404 (even with reordered JSON keys), and reroutes non-IO Claude to socket', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'junction-v2-push-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const tokenFile = join(dir, 'io.token');
    writeFileSync(tokenFile, 'secret-gw-token\n', 'utf8');

    const ioGw = await startMockIoGateway({
      ownedSessions: new Set(['claude:11111111-1111-1111-1111-111111111111', 'opencode:ses_io_oc']),
      requiredToken: 'secret-gw-token',
    });
    const standaloneOc = await startMockOpenCode({ reorderKeys: true });

    const store = new JunctionStore(join(dir, 'junction.db'));
    cleanups.push(() => store.close());

    const sender = { vendor: 'antigravity', nativeId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' };
    const ioClaude = { vendor: 'claude-code', nativeId: '11111111-1111-1111-1111-111111111111', meta: { ioGateway: true } };
    const ioOc = { vendor: 'opencode', nativeId: 'ses_io_oc' };
    const plainOc = { vendor: 'opencode', nativeId: 'ses_plain_oc' };
    const unhintedClaude = { vendor: 'claude-code', nativeId: '22222222-2222-2222-2222-222222222222' };
    const movedClaude = { vendor: 'claude-code', nativeId: '33333333-3333-3333-3333-333333333333', meta: { ioGateway: true } };

    store.register(sender, { handle: 'sender', description: 'Push test sender. Contact me for test pings.' });
    store.register(ioClaude, { handle: 'io-claude', description: 'IO Claude test manager. Contact me for IO Claude tests.' });
    store.register(ioOc, { handle: 'io-oc', description: 'IO OpenCode test manager. Contact me for IO OpenCode tests.' });
    store.register(plainOc, { handle: 'plain-oc', description: 'Standalone OpenCode test manager. Contact me for standalone tests.' });
    store.register(unhintedClaude, { handle: 'desktop-claude', description: 'Claude Desktop test manager. Contact me for desktop tests.' });
    store.register(movedClaude, { handle: 'moved-claude', description: 'Moved Claude test manager. Contact me for fallback tests.' });

    const sent = store.sendMessage(sender, {
      recipients: ['io-claude', 'io-oc', 'plain-oc', 'desktop-claude', 'moved-claude'],
      text: 'Cross-vendor ping',
    });

    const dispatcher = new PushDispatcher(store, {
      ioGateways: [{ url: ioGw.url, tokenFile }],
      opencodeSend: (opts) => sendOpenCodeSynthetic({
        ...opts,
        discover: async () => ({ url: standaloneOc.url }),
        headersFor: () => ({}),
      }),
    });
    await dispatcher.pump();

    const receipt = store.readReceipt(sender, { messageId: sent.messageId });
    const byHandle = Object.fromEntries(receipt.deliveries.map((d) => [d.recipient, d]));

    assert.equal(byHandle['io-claude'].state, 'delivered');
    assert.equal(byHandle['io-claude'].evidence.lane, 'claude');

    assert.equal(byHandle['io-oc'].state, 'delivered');
    assert.equal(byHandle['io-oc'].evidence.lane, 'opencode');

    assert.equal(byHandle['plain-oc'].state, 'delivered');
    assert.equal(byHandle['plain-oc'].evidence.source, 'opencode-synthetic');

    assert.equal(byHandle['desktop-claude'].state, 'queued');
    assert.equal(byHandle['desktop-claude'].routeKind, 'pull-claude-socket');

    // IO Claude that returned 404 falls back cleanly to pull-claude-socket
    assert.equal(byHandle['moved-claude'].state, 'queued');
    assert.equal(byHandle['moved-claude'].routeKind, 'pull-claude-socket');
  });

  it('handles OpenCode 404 terminal failure, IO unreachable retries up to maxAttempts, corrupted payload rejection, and expired lease 409 without crashing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'junction-v2-push-edge-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = new JunctionStore(join(dir, 'junction.db'));
    cleanups.push(() => store.close());

    // Corrupted payload rejected
    const corruptOc = await startMockOpenCode({ corruptPayload: true });
    const badRes = await sendOpenCodeSynthetic({
      sessionId: 'ses_corrupt', deliveryId: 'd-1', messageId: 'm-1', text: 'EXPECTED',
      discover: async () => ({ url: corruptOc.url }), headersFor: () => ({}),
    });
    assert.equal(badRes.status, 'error');

    // OpenCode 404 returns terminal failed
    const oc404 = await startMockOpenCode({ status: 404 });
    const notFoundRes = await sendOpenCodeSynthetic({
      sessionId: 'ses_gone', deliveryId: 'd-2', messageId: 'm-2', text: 'Hi',
      discover: async () => ({ url: oc404.url }), headersFor: () => ({}),
    });
    assert.equal(notFoundRes.status, 'failed');

    // IO unreachable hits maxAttempts -> failed (never falls back behind IO's back)
    const sender = { vendor: 'antigravity', nativeId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' };
    const oc = { vendor: 'opencode', nativeId: 'ses_io_down' };
    store.register(sender, { handle: 'sender', description: 'Push edge sender. Contact me for edge tests.' });
    store.register(oc, { handle: 'oc', description: 'OpenCode edge test manager. Contact me for edge tests.' });
    const sent = store.sendMessage(sender, { recipients: ['oc'], text: 'Ping' });

    const dispatcher = new PushDispatcher(store, {
      ioGateways: [{ url: 'ws://127.0.0.1:1' }],
      ioNotify: async () => ({ status: 'error', reason: 'ECONNREFUSED', gatewayUrl: 'ws://127.0.0.1:1' }),
      maxAttempts: 1,
    });
    await dispatcher.pump();
    assert.equal(store.readReceipt(sender, { messageId: sent.messageId }).deliveries[0].state, 'failed');

    // Expired lease 409 during pump does NOT throw an unhandled rejection
    const sent2 = store.sendMessage(sender, { recipients: ['oc'], text: 'Ping 2' });
    const logs = [];
    const raceDispatcher = new PushDispatcher(store, {
      ioGateways: [{ url: 'ws://127.0.0.1:1' }],
      ioNotify: async () => {
        // Expire the lease mid-flight before ioNotify finishes
        store.db.prepare('UPDATE deliveries SET lease_id = ? WHERE message_id = ?').run('stolen', sent2.messageId);
        return { status: 'delivered', inputSeq: 99, gatewayUrl: 'ws://127.0.0.1:1' };
      },
      log: (e) => logs.push(e),
    });
    await assert.doesNotReject(() => raceDispatcher.pump());
    assert.ok(logs.some((l) => l.event === 'push.complete_conflict'));
  });
});
