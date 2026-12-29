import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer } from 'ws';
import { JunctionStore } from '../src/store.mjs';
import { PushDispatcher } from '../src/push-dispatcher.mjs';
import { sendIoGatewayNotify, wsUnixUrl, parseIoGatewayUrl } from '../src/io-gateway-client.mjs';
import { loadConfig, initConfig } from '../src/config.mjs';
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

async function startMockIoUnixGateway({ socketPath, ownedSessions = new Set(), rejectHandshakeStatus = null, rpcErrorCode = null } = {}) {
  const received = [];
  const seenHeaders = [];
  const httpServer = createServer();
  const wss = new WebSocketServer({ noServer: true });
  httpServer.on('upgrade', (req, socket, head) => {
    seenHeaders.push(req.headers);
    if (rejectHandshakeStatus) {
      socket.write(`HTTP/1.1 ${rejectHandshakeStatus} Forbidden\r\nConnection: close\r\n\r\n`);
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });
  wss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8'));
      received.push(msg.params);
      if (rpcErrorCode) {
        ws.send(JSON.stringify({ id: msg.id, error: { code: rpcErrorCode, message: 'forbidden method' } }));
        return;
      }
      const key = `${msg.params.lane}:${msg.params.nativeId}`;
      if (!ownedSessions.has(key)) {
        ws.send(JSON.stringify({ id: msg.id, error: { code: 404, message: 'not found' } }));
        return;
      }
      ws.send(JSON.stringify({ id: msg.id, result: { sessionId: 'io-sess-1', inputSeq: received.length } }));
    });
  });
  await new Promise((resolve) => httpServer.listen(socketPath, resolve));
  cleanups.push(async () => {
    await new Promise((resolve) => wss.close(resolve));
    await new Promise((resolve) => httpServer.close(resolve));
  });
  return { socketPath, url: wsUnixUrl(socketPath), received, seenHeaders };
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

  it('delivers over Unix domain socket (socketPath & ws+unix:) without bearer token, truncates >4000 chars, and normalizes config', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'junction-unix-gw-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const sockPath = join(dir, 'notify.sock');
    const unixGw = await startMockIoUnixGateway({
      socketPath: sockPath,
      ownedSessions: new Set(['opencode:ses_unix_oc', 'claude:44444444-4444-4444-4444-444444444444']),
    });

    // 1. Direct socketPath delivery with >4000-char truncation and no token header
    const longText = 'A'.repeat(4500);
    const res1 = await sendIoGatewayNotify({
      socketPath: sockPath,
      lane: 'opencode',
      nativeId: 'ses_unix_oc',
      clientId: 'junction:d-unix-1',
      input: longText,
      title: '  Junction Unix Test  ',
    });
    assert.equal(res1.status, 'delivered');
    assert.equal(res1.inputSeq, 1);
    assert.equal(res1.gatewayUrl, `ws+unix:${sockPath}:/`);
    assert.equal(unixGw.seenHeaders[0]['x-io-gateway-token'], undefined);
    assert.ok(unixGw.received[0].input.endsWith('\n[truncated]'));
    assert.ok(unixGw.received[0].input.length <= 4000);
    assert.equal(unixGw.received[0].title, 'Junction Unix Test');

    // 2. ws+unix: URL delivery returns not_found on unknown session
    const res404 = await sendIoGatewayNotify({
      gatewayUrl: `ws+unix:${sockPath}:/`,
      lane: 'claude',
      nativeId: 'unknown-session',
      clientId: 'junction:d-unix-404',
      input: 'hello',
    });
    assert.equal(res404.status, 'not_found');
    assert.equal(res404.gatewayUrl, `ws+unix:${sockPath}:/`);

    // 3. Config normalization via loadConfig and PushDispatcher end-to-end
    const cfgPath = join(dir, 'config.json');
    writeFileSync(cfgPath, JSON.stringify({
      token: '0123456789abcdef0123456789abcdef',
      stateDir: join(dir, 'state'),
      ioGateways: [{ socketPath: sockPath }],
    }), { mode: 0o600 });
    const loaded = loadConfig(cfgPath);
    assert.equal(loaded.ioGateways.length, 1);
    assert.equal(loaded.ioGateways[0].url, `ws+unix:${sockPath}:/`);
    assert.equal(loaded.ioGateways[0].transport, 'unix');
    assert.equal(loaded.ioGateways[0].tokenFile, null);

    // initConfig preserves raw socketPath entry without clobbering
    initConfig(cfgPath);
    const reloaded = loadConfig(cfgPath);
    assert.equal(reloaded.ioGateways[0].url, `ws+unix:${sockPath}:/`);

    const store = new JunctionStore(join(dir, 'junction.db'));
    cleanups.push(() => store.close());
    const sender = { vendor: 'antigravity', nativeId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb' };
    const ioClaude = { vendor: 'claude-code', nativeId: '44444444-4444-4444-4444-444444444444', meta: { ioGateway: true } };
    store.register(sender, { handle: 'sender', description: 'Unix test sender. Contact me for Unix tests.' });
    store.register(ioClaude, { handle: 'io-claude-unix', description: 'Unix IO Claude manager. Contact me for Unix tests.' });
    const sent = store.sendMessage(sender, { recipients: ['io-claude-unix'], text: 'Hello over notify.sock' });

    const dispatcher = new PushDispatcher(store, { ioGateways: loaded.ioGateways });
    await dispatcher.pump();
    const receipt = store.readReceipt(sender, { messageId: sent.messageId });
    assert.equal(receipt.deliveries[0].state, 'delivered');
    assert.equal(receipt.deliveries[0].evidence.gatewayUrl, `ws+unix:${sockPath}:/`);
  });

  it('enforces loopback-only ws://, fail-closed tokenFile, and does not misroute push-io-or-claude-socket on HTTP 403 auth errors', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'junction-auth-gw-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    // URL validation & ws+unix edge cases
    assert.throws(() => parseIoGatewayUrl('ws://192.168.1.50:43880'), /non-loopback/);
    assert.throws(() => parseIoGatewayUrl('ws+unix://host/tmp/a.sock'), /unexpected authority/);
    assert.throws(() => parseIoGatewayUrl('ws://127.0.0.1:43880/#frag'), /fragment/);
    assert.throws(() => parseIoGatewayUrl('ws://user:pass@127.0.0.1:43880'), /embedded credentials/);
    assert.throws(() => wsUnixUrl('relative.sock'), /Invalid Unix socket path/);
    assert.throws(() => wsUnixUrl('/'), /Invalid Unix socket path/);
    assert.throws(() => wsUnixUrl('/tmp/foo:/bar.sock'), /Invalid Unix socket path/);
    assert.throws(() => wsUnixUrl('/tmp/my dir/notify.sock'), /Invalid Unix socket path/);
    assert.throws(() => wsUnixUrl('/tmp/a#1.sock'), /Invalid Unix socket path/);
    assert.throws(() => wsUnixUrl('/tmp/notify.sock/'), /Invalid Unix socket path/);

    // Valid scheme variants (case-insensitive, triple-slash, no-colon, wss://)
    assert.equal(parseIoGatewayUrl('WS+UNIX:///tmp/notify.sock:/').url, 'ws+unix:/tmp/notify.sock:/');
    assert.equal(parseIoGatewayUrl('ws+unix:/tmp/notify.sock').url, 'ws+unix:/tmp/notify.sock:/');
    assert.equal(parseIoGatewayUrl('wss://gw.example.com/ws').transport, 'tcp');

    // Conflicting url + socketPath rejected
    const bothRes = await sendIoGatewayNotify({
      gatewayUrl: 'ws://127.0.0.1:43880',
      socketPath: '/tmp/notify.sock',
      lane: 'claude',
      nativeId: 's1',
      clientId: 'c1',
      input: 'hi',
    });
    assert.equal(bothRes.status, 'error');
    assert.match(bothRes.reason, /not both/);

    // Explicit missing or non-ASCII tokenFile fails closed with authError (never throws)
    const missingTok = await sendIoGatewayNotify({
      gatewayUrl: 'ws://127.0.0.1:43880',
      tokenFile: join(dir, 'does-not-exist.token'),
      lane: 'claude',
      nativeId: 's1',
      clientId: 'c1',
      input: 'hi',
    });
    assert.equal(missingTok.status, 'error');
    assert.equal(missingTok.authError, true);

    const badTokPath = join(dir, 'bad-unicode.token');
    writeFileSync(badTokPath, 'tok\u2603bad\n', 'utf8');
    const badTok = await sendIoGatewayNotify({
      gatewayUrl: 'ws://127.0.0.1:43880',
      tokenFile: badTokPath,
      lane: 'claude',
      nativeId: 's1',
      clientId: 'c1',
      input: 'hi',
    });
    assert.equal(badTok.status, 'error');
    assert.equal(badTok.authError, true);

    // Non-string input returns error without throwing
    const badInput = await sendIoGatewayNotify({
      gatewayUrl: 'ws://127.0.0.1:43880',
      lane: 'claude',
      nativeId: 's1',
      clientId: 'c1',
      input: null,
    });
    assert.equal(badInput.status, 'error');
    assert.equal(badInput.authError, false);

    // Top-level ioGatewaySocketPath works even when ioGateways: [] and survives initConfig
    const shorthandCfg = join(dir, 'shorthand.json');
    writeFileSync(shorthandCfg, JSON.stringify({
      token: '0123456789abcdef0123456789abcdef',
      stateDir: join(dir, 'state-short'),
      ioGateways: [],
      ioGatewaySocketPath: '/tmp/notify.sock',
      ioGatewayTokenFile: '',
    }), { mode: 0o600 });
    assert.equal(loadConfig(shorthandCfg).ioGateways[0].url, 'ws+unix:/tmp/notify.sock:/');
    assert.equal(loadConfig(shorthandCfg).ioGateways[0].tokenFile, null);
    initConfig(shorthandCfg);
    assert.equal(loadConfig(shorthandCfg).ioGateways[0].url, 'ws+unix:/tmp/notify.sock:/');

    const conflictCfg = join(dir, 'conflict.json');
    writeFileSync(conflictCfg, JSON.stringify({
      token: '0123456789abcdef0123456789abcdef',
      ioGatewaySocketPath: '/tmp/notify.sock',
      ioGatewayUrl: 'ws://127.0.0.1:43880',
    }), { mode: 0o600 });
    assert.throws(() => loadConfig(conflictCfg), /not both/);

    // JSON-RPC 403 returns authError: true
    const sockRpc403 = join(dir, 'rpc403.sock');
    await startMockIoUnixGateway({ socketPath: sockRpc403, rpcErrorCode: 403 });
    const resRpc403 = await sendIoGatewayNotify({
      socketPath: sockRpc403,
      lane: 'claude',
      nativeId: 's1',
      clientId: 'c-rpc-403',
      input: 'hi',
    });
    assert.equal(resRpc403.status, 'error');
    assert.equal(resRpc403.authError, true);
    assert.match(resRpc403.reason, /403/);

    // Unix socket EACCES returns authError: true (when running non-root)
    if (process.getuid?.() !== 0) {
      const sockDenied = join(dir, 'denied.sock');
      await startMockIoUnixGateway({ socketPath: sockDenied });
      chmodSync(sockDenied, 0o000);
      const resEacces = await sendIoGatewayNotify({
        socketPath: sockDenied,
        lane: 'claude',
        nativeId: 's1',
        clientId: 'c-eacces',
        input: 'hi',
      });
      chmodSync(sockDenied, 0o600);
      assert.equal(resEacces.status, 'error');
      assert.equal(resEacces.authError, true);
      assert.match(resEacces.reason, /EACCES/);
    }

    // HTTP 403 handshake rejection returns authError: true, preserves auth reason across
    // multi-gateway failover, and does NOT misroute push-io-or-claude-socket to pull-claude-socket
    const sock403 = join(dir, 'reject403.sock');
    await startMockIoUnixGateway({ socketPath: sock403, rejectHandshakeStatus: 403 });
    const res403 = await sendIoGatewayNotify({
      socketPath: sock403,
      lane: 'claude',
      nativeId: '55555555-5555-5555-5555-555555555555',
      clientId: 'junction:d-403',
      input: 'hi',
    });
    assert.equal(res403.status, 'error');
    assert.equal(res403.authError, true);
    assert.match(res403.reason, /HTTP 403/);

    const store = new JunctionStore(join(dir, 'junction.db'));
    cleanups.push(() => store.close());
    const sender = { vendor: 'antigravity', nativeId: 'cccccccc-cccc-cccc-cccc-cccccccccccc' };
    const unhintedClaude = { vendor: 'claude-code', nativeId: '55555555-5555-5555-5555-555555555555' };
    const transientClaude = { vendor: 'claude-code', nativeId: '66666666-6666-6666-6666-666666666666' };
    store.register(sender, { handle: 'sender', description: 'Auth test sender. Contact me for auth tests.' });
    store.register(unhintedClaude, { handle: 'maybe-io-claude', description: 'Unhinted Claude session. Contact me for auth tests.' });
    store.register(transientClaude, { handle: 'transient-claude', description: 'Transient Claude session. Contact me for retry tests.' });
    const sent = store.sendMessage(sender, { recipients: ['maybe-io-claude'], text: 'Do not misroute on 403' });

    const dispatcher = new PushDispatcher(store, {
      ioGateways: [{ socketPath: sock403 }, { socketPath: join(dir, 'missing-gw.sock') }],
      maxAttempts: 3,
    });
    // Must stay on push-io-or-claude-socket and preserve the HTTP 403 auth error (not ENOENT from gw #2)
    for (let i = 0; i < 3; i++) {
      store.db.prepare('UPDATE deliveries SET retry_at = 0 WHERE message_id = ?').run(sent.messageId);
      await dispatcher.pump();
    }
    const del = store.readReceipt(sender, { messageId: sent.messageId }).deliveries[0];
    assert.equal(del.state, 'failed');
    assert.equal(del.routeKind, 'push-io-or-claude-socket');
    assert.match(del.error, /HTTP 403/);

    // Non-auth transient unavailability on push-io-or-claude-socket still falls back on attempt 3
    const sentTransient = store.sendMessage(sender, { recipients: ['transient-claude'], text: 'Transient fallback test' });
    const transientDispatcher = new PushDispatcher(store, {
      ioGateways: [{ socketPath: join(dir, 'missing-gw.sock') }],
      maxAttempts: 5,
    });
    for (let i = 0; i < 3; i++) {
      store.db.prepare('UPDATE deliveries SET retry_at = 0 WHERE message_id = ?').run(sentTransient.messageId);
      await transientDispatcher.pump();
    }
    const delTransient = store.readReceipt(sender, { messageId: sentTransient.messageId }).deliveries[0];
    assert.equal(delTransient.state, 'queued');
    assert.equal(delTransient.routeKind, 'pull-claude-socket');
  });

  it('delivers IO-hosted Antigravity (agy acp) via push-io-antigravity over notify.sock, falls back to pull-antigravity on 404, and protects it from Desktop liveness', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'junction-io-agy-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const sockPath = join(dir, 'notify.sock');
    const ioAgyId = '77777777-7777-7777-7777-777777777777';
    const movedAgyId = '88888888-8888-8888-8888-888888888888';
    const desktopAgyId = '99999999-9999-9999-9999-999999999999';

    const unixGw = await startMockIoUnixGateway({
      socketPath: sockPath,
      ownedSessions: new Set([`antigravity:${ioAgyId}`]),
    });

    const store = new JunctionStore(join(dir, 'junction.db'));
    cleanups.push(() => store.close());
    const sharedAppDir = '/home/alice/.gemini/antigravity';
    const sender = {
      vendor: 'antigravity',
      nativeId: desktopAgyId,
      meta: { appDataDir: sharedAppDir, recordsDir: `${sharedAppDir}/brain/${desktopAgyId}`, ioGateway: false },
    };
    const ioAgy = {
      vendor: 'antigravity',
      nativeId: ioAgyId,
      meta: {
        appDataDir: sharedAppDir,
        recordsDir: `${sharedAppDir}/brain/${ioAgyId}`,
        ioGateway: true,
        sessionTitle: 'IO Hosted Agy',
      },
    };
    const movedAgy = {
      vendor: 'antigravity',
      nativeId: movedAgyId,
      meta: { appDataDir: sharedAppDir, recordsDir: `${sharedAppDir}/brain/${movedAgyId}`, ioGateway: true },
    };

    store.register(sender, { handle: 'desktop-agy', description: 'Desktop Antigravity sender. Contact me for tests.' });
    const regIo = store.register(ioAgy, { handle: 'io-agy', description: 'IO-hosted Antigravity manager. Contact me for IO Agy tests.' });
    store.register(movedAgy, { handle: 'moved-agy', description: 'Moved IO Antigravity session. Contact me for fallback tests.' });

    assert.equal(regIo.agent.platform, 'IO (Antigravity)');
    assert.equal(regIo.agent.routeKind, 'push-io-antigravity');
    assert.equal(regIo.agent.sessionTitle, 'IO Hosted Agy');

    // Desktop sidecar liveness list excludes IO-hosted Antigravity even when sharing appDataDir
    const forLiveness = store.listSessionsForLiveness({ vendor: 'antigravity', appDataDir: sharedAppDir });
    assert.deepEqual(forLiveness.map((s) => s.nativeId), [desktopAgyId]);

    // Belt-and-suspenders: applyLivenessReport refuses not_found/archived on IO-hosted Antigravity
    const rep = store.applyLivenessReport([{ sessionKey: `antigravity:${ioAgyId}`, outcome: 'not_found' }]);
    assert.equal(rep.deregistered, 0);
    assert.equal(store.getSession(`antigravity:${ioAgyId}`).status, 'active');

    // Push delivery over notify.sock succeeds for IO-owned session and falls back to pull-antigravity on 404
    const sent = store.sendMessage(sender, {
      recipients: ['io-agy', 'moved-agy'],
      text: 'Hello IO Antigravity over notify.sock',
    });
    const dispatcher = new PushDispatcher(store, { ioGateways: [{ socketPath: sockPath }] });
    await dispatcher.pump();

    const receipt = store.readReceipt(sender, { messageId: sent.messageId });
    const byHandle = Object.fromEntries(receipt.deliveries.map((d) => [d.recipient, d]));
    assert.equal(byHandle['io-agy'].state, 'delivered');
    assert.equal(byHandle['io-agy'].evidence.source, 'io-gateway');
    assert.equal(byHandle['io-agy'].evidence.lane, 'antigravity');
    assert.equal(byHandle['io-agy'].evidence.gatewayUrl, unixGw.url);
    assert.equal(byHandle['moved-agy'].state, 'queued');
    assert.equal(byHandle['moved-agy'].routeKind, 'pull-antigravity');

    // Switching the session back to Antigravity Desktop updates platform, title, and route via syncCallerMeta
    // without leaving a stale sessionTitle inside meta JSON
    assert.equal(store.getSession(`antigravity:${ioAgyId}`).meta.sessionTitle, undefined);
    store.syncCallerMeta({
      vendor: 'antigravity',
      nativeId: ioAgyId,
      meta: {
        appDataDir: sharedAppDir,
        recordsDir: `${sharedAppDir}/brain/${ioAgyId}`,
        ioGateway: true,
        sessionTitle: 'Renamed IO Agy',
      },
    });
    assert.equal(store.getSession(`antigravity:${ioAgyId}`).sessionTitle, 'Renamed IO Agy');
    assert.equal(store.getSession(`antigravity:${ioAgyId}`).meta.sessionTitle, undefined);

    store.syncCallerMeta({
      vendor: 'antigravity',
      nativeId: ioAgyId,
      meta: { appDataDir: sharedAppDir, recordsDir: `${sharedAppDir}/brain/${ioAgyId}`, ioGateway: false },
    });
    const switched = store.getSession(`antigravity:${ioAgyId}`);
    assert.equal(switched.platform, 'Antigravity Desktop');
    assert.equal(switched.routeKind, 'pull-antigravity');
    assert.equal(switched.sessionTitle, 'Renamed IO Agy');

    // IO gateway unavailability retries on push-io-antigravity before failing cleanly without misrouting
    const sentErr = store.sendMessage(sender, { recipients: ['moved-agy'], text: 'Gateway down test' });
    const downDispatcher = new PushDispatcher(store, {
      ioGateways: [{ socketPath: join(dir, 'missing-io.sock') }],
      maxAttempts: 2,
    });
    await downDispatcher.pump();
    const retryDel = store.readReceipt(sender, { messageId: sentErr.messageId }).deliveries[0];
    assert.equal(retryDel.state, 'queued');
    assert.equal(retryDel.routeKind, 'push-io-antigravity');
    assert.equal(retryDel.attempt, 1);

    store.db.prepare('UPDATE deliveries SET retry_at = 0 WHERE message_id = ?').run(sentErr.messageId);
    await downDispatcher.pump();
    const downDel = store.readReceipt(sender, { messageId: sentErr.messageId }).deliveries[0];
    assert.equal(downDel.state, 'failed');
    assert.equal(downDel.routeKind, 'push-io-antigravity');
    assert.equal(downDel.attempt, 2);

    // When no IO gateway is configured at all, push-io-antigravity falls back to pull-antigravity
    const sentNoGw = store.sendMessage(sender, { recipients: ['moved-agy'], text: 'No IO gateway configured' });
    const noGwDispatcher = new PushDispatcher(store, { ioGateways: [] });
    await noGwDispatcher.pump();
    const noGwDel = store.readReceipt(sender, { messageId: sentNoGw.messageId }).deliveries[0];
    assert.equal(noGwDel.state, 'queued');
    assert.equal(noGwDel.routeKind, 'pull-antigravity');
  });

  it('probes notify/capabilities fail-closed for silent wake:false deliveries and never wakes unsupported or non-IO routes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'junction-v2-silent-push-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = new JunctionStore(join(dir, 'junction.db'));
    cleanups.push(() => store.close());

    const sender = { vendor: 'antigravity', nativeId: '11111111-1111-1111-1111-111111111111', meta: { ioGateway: true } };
    const ioClaude = { vendor: 'claude-code', nativeId: '22222222-2222-2222-2222-222222222222', meta: { ioGateway: true } };
    const standaloneOc = { vendor: 'opencode', nativeId: 'ses_standalone_silent' };
    const ioAgy = {
      vendor: 'antigravity',
      nativeId: '33333333-3333-3333-3333-333333333333',
      meta: { ioGateway: true, appDataDir: '/home/k/.gemini/antigravity', recordsDir: '/home/k/.gemini/antigravity/brain/33333333-3333-3333-3333-333333333333' },
    };

    store.register(sender, { handle: 'sender', description: 'Sender.' });
    store.register(ioClaude, { handle: 'io-claude', description: 'IO Claude peer.' });
    store.register(standaloneOc, { handle: 'standalone-oc', description: 'Standalone OpenCode peer.' });
    store.register(ioAgy, { handle: 'io-agy', description: 'IO Antigravity peer.' });

    // 1. Silent-capable Unix socket gateway: responds to notify/capabilities with silentNotify: true,
    // accepts input/notify(wake: false) with deferred: true + queuedCount, returns 404 for standalone-oc.
    const capSock = join(dir, 'capable.sock');
    const capFrames = [];
    const capServer = createServer();
    const capWss = new WebSocketServer({ server: capServer });
    capWss.on('connection', (ws) => {
      ws.on('message', (buf) => {
        const msg = JSON.parse(buf.toString('utf8'));
        capFrames.push(msg);
        if (msg.method === 'notify/capabilities') {
          ws.send(JSON.stringify({ id: msg.id, result: { ok: true, capabilities: { silentNotify: true } } }));
          return;
        }
        if (msg.method === 'input/notify') {
          if (msg.params.nativeId === ioClaude.nativeId) {
            ws.send(JSON.stringify({
              id: msg.id,
              result: { sessionId: 'chat-1', inputSeq: 12, deferred: true, queuedCount: 3 },
            }));
          } else {
            ws.send(JSON.stringify({ id: msg.id, error: { code: 404, message: 'not found' } }));
          }
        }
      });
    });
    await new Promise((resolve) => capServer.listen(capSock, resolve));
    cleanups.push(async () => {
      capWss.close();
      await new Promise((resolve) => capServer.close(resolve));
    });

    let opencodeCalls = 0;
    const silentSent = store.sendMessage(sender, {
      recipients: ['io-claude', 'standalone-oc'],
      wake: false,
      text: 'Silent batch update',
    });
    const capDispatcher = new PushDispatcher(store, {
      ioGateways: [{ socketPath: capSock }],
      opencodeSend: async () => { opencodeCalls += 1; return { status: 'delivered' }; },
    });
    await capDispatcher.pump();

    // io-claude handed off cleanly with wake:false and deferred:true evidence
    const capReceipt = store.readReceipt(sender, { messageId: silentSent.messageId });
    const byHandle = Object.fromEntries(capReceipt.deliveries.map((d) => [d.recipient, d]));
    assert.equal(byHandle['io-claude'].state, 'delivered');
    assert.equal(byHandle['io-claude'].wake, false);
    assert.equal(byHandle['io-claude'].deferred, true);
    assert.equal(byHandle['io-claude'].evidence.deferred, true);
    assert.equal(byHandle['io-claude'].evidence.queuedCount, 3);
    const notifyFrame = capFrames.find((f) => f.method === 'input/notify' && f.params.nativeId === ioClaude.nativeId);
    assert.equal(notifyFrame.params.wake, false);
    assert.ok(capFrames.some((f) => f.method === 'notify/capabilities'));

    // standalone-oc got 404 from IO gateway -> parked as 'deferred' and NEVER called opencodeSend!
    assert.equal(opencodeCalls, 0);
    assert.equal(byHandle['standalone-oc'].state, 'deferred');
    assert.equal(byHandle['standalone-oc'].deferred, true);

    // 2. Older IO gateway that rejects notify/capabilities with 403 -> NEVER receives input/notify,
    // and push-io-antigravity parks as 'deferred' without falling back to pull-antigravity!
    const oldSock = join(dir, 'old.sock');
    const oldFrames = [];
    const oldServer = createServer();
    const oldWss = new WebSocketServer({ server: oldServer });
    oldWss.on('connection', (ws) => {
      ws.on('message', (buf) => {
        const msg = JSON.parse(buf.toString('utf8'));
        oldFrames.push(msg);
        if (msg.method === 'notify/capabilities') {
          ws.send(JSON.stringify({ id: msg.id, error: { code: 403, message: 'Method not allowed on notify socket' } }));
          return;
        }
        ws.send(JSON.stringify({ id: msg.id, result: { inputSeq: 99 } }));
      });
    });
    await new Promise((resolve) => oldServer.listen(oldSock, resolve));
    cleanups.push(async () => {
      oldWss.close();
      await new Promise((resolve) => oldServer.close(resolve));
    });

    const oldSent = store.sendMessage(sender, { recipients: ['io-agy'], wake: false, text: 'Must not wake older gateway' });
    const oldDispatcher = new PushDispatcher(store, { ioGateways: [{ socketPath: oldSock }] });
    await oldDispatcher.pump();

    assert.equal(oldFrames.length, 1);
    assert.equal(oldFrames[0].method, 'notify/capabilities');
    const oldDel = store.readReceipt(sender, { messageId: oldSent.messageId }).deliveries[0];
    assert.equal(oldDel.state, 'deferred');
    assert.equal(oldDel.routeKind, 'push-io-antigravity');
    assert.match(oldDel.error, /notify\/capabilities/);

    // 3. Normal wake: true message skips notify/capabilities and omits wake param (backward compatible)
    oldFrames.length = 0;
    const wakeSent = store.sendMessage(sender, { recipients: ['io-agy'], wake: true, text: 'Normal wake' });
    await oldDispatcher.pump();
    assert.equal(oldFrames.length, 1);
    assert.equal(oldFrames[0].method, 'input/notify');
    assert.equal('wake' in oldFrames[0].params, false);
    assert.equal(store.readReceipt(sender, { messageId: wakeSent.messageId }).deliveries[0].state, 'delivered');
  });

  it('delivers unopened IO standing seats via push-io-chat using chatId over notify.sock (waking, silent, and 404)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'junction-push-io-chat-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const sockPath = join(dir, 'notify.sock');
    const frames = [];
    const server = createServer();
    const wss = new WebSocketServer({ server });
    wss.on('connection', (ws) => {
      ws.on('message', (buf) => {
        const msg = JSON.parse(buf.toString('utf8'));
        frames.push(msg);
        if (msg.method === 'notify/capabilities') {
          ws.send(JSON.stringify({ id: msg.id, result: { ok: true, capabilities: { silentNotify: true } } }));
          return;
        }
        if (msg.method === 'input/notify' && msg.params?.chatId === 'chat-unopened-1') {
          ws.send(JSON.stringify({
            id: msg.id,
            result: {
              sessionId: 'chat-unopened-1',
              inputSeq: 12,
              ...(msg.params.wake === false ? { deferred: true, queuedCount: 1 } : {}),
            },
          }));
          return;
        }
        ws.send(JSON.stringify({ id: msg.id, error: { code: 404, message: 'chat not found' } }));
      });
    });
    await new Promise((resolve) => server.listen(sockPath, resolve));
    cleanups.push(async () => {
      wss.close();
      await new Promise((resolve) => server.close(resolve));
    });

    const store = new JunctionStore(join(dir, 'junction.db'));
    cleanups.push(() => store.close());

    const sender = { vendor: 'antigravity', nativeId: '99999999-9999-4999-8999-999999999999', meta: { ioGateway: true } };
    store.register(sender, { handle: 'outside-sender', description: 'Outside caller.' });
    store.provisionSession({
      ioChatId: 'chat-unopened-1',
      handle: 'pc-guidance',
      displayName: 'PC Guidance',
      description: 'Guidance on the PC Management team in IO (description not yet written by member).',
      tags: ['pc', 'guidance', 'team-seat'],
      teamRunId: 'run-pc',
      workerId: 'worker-guidance',
    });
    store.provisionSession({
      ioChatId: 'chat-missing-404',
      handle: 'pc-missing',
      description: 'Missing seat placeholder.',
    });

    const dispatcher = new PushDispatcher(store, { ioGateways: [{ socketPath: sockPath }] });

    // Waking message sends chatId (no lane/nativeId)
    const wakeMsg = store.sendMessage(sender, { recipients: ['pc-guidance'], text: 'Wake unopened seat' });
    await dispatcher.pump();
    const wakeDel = store.readReceipt(sender, { messageId: wakeMsg.messageId }).deliveries[0];
    assert.equal(wakeDel.state, 'delivered');
    assert.equal(wakeDel.routeKind, 'push-io-chat');
    assert.equal(wakeDel.evidence.lane, 'io');
    const wakeFrame = frames.find((f) => f.method === 'input/notify' && f.params.chatId === 'chat-unopened-1');
    assert.ok(wakeFrame);
    assert.equal('lane' in wakeFrame.params, false);
    assert.equal('nativeId' in wakeFrame.params, false);

    // Silent message probes notify/capabilities and sends { chatId, wake: false }
    frames.length = 0;
    const silentMsg = store.sendMessage(sender, { recipients: ['pc-guidance'], wake: false, text: 'Silent note to unopened seat' });
    await dispatcher.pump();
    const silentDel = store.readReceipt(sender, { messageId: silentMsg.messageId }).deliveries[0];
    assert.equal(silentDel.state, 'delivered');
    assert.equal(silentDel.deferred, true);
    assert.equal(silentDel.evidence.deferred, true);
    assert.ok(frames.some((f) => f.method === 'notify/capabilities'));
    assert.equal(frames.find((f) => f.method === 'input/notify').params.wake, false);

    // 404 fails cleanly without fallback
    const missMsg = store.sendMessage(sender, { recipients: ['pc-missing'], text: 'Unknown chat' });
    await dispatcher.pump();
    const missDel = store.readReceipt(sender, { messageId: missMsg.messageId }).deliveries[0];
    assert.equal(missDel.state, 'failed');
    assert.match(missDel.error, /404/);
  });

  it('handles silent input/notify joining a running turn (deferred: false + inputSeq) and stays fail-closed on invalid replies', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'junction-push-silent-join-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const sockPath = join(dir, 'notify.sock');
    let nextReply = null;
    const server = createServer();
    const wss = new WebSocketServer({ server });
    wss.on('connection', (ws) => {
      ws.on('message', (buf) => {
        const msg = JSON.parse(buf.toString('utf8'));
        if (msg.method === 'notify/capabilities') {
          ws.send(JSON.stringify({ id: msg.id, result: { ok: true, capabilities: { silentNotify: true } } }));
          return;
        }
        if (msg.method === 'input/notify') {
          ws.send(JSON.stringify({ id: msg.id, result: nextReply }));
        }
      });
    });
    await new Promise((resolve) => server.listen(sockPath, resolve));
    cleanups.push(async () => {
      wss.close();
      await new Promise((resolve) => server.close(resolve));
    });

    const store = new JunctionStore(join(dir, 'junction.db'));
    cleanups.push(() => store.close());

    const sender = { vendor: 'antigravity', nativeId: 'aaaa1111-1111-4111-8111-111111111111', meta: { ioGateway: true } };
    const peer = { vendor: 'claude-code', nativeId: 'bbbb2222-2222-4222-8222-222222222222', meta: { ioGateway: true } };
    store.register(sender, { handle: 'join-sender', description: 'Sender.' });
    store.register(peer, { handle: 'join-peer', description: 'Running IO peer.' });
    store.syncSpaceMembers('team-join', {
      name: 'Join Team',
      teamRunId: 'run-join',
      defaultWake: false,
      members: [`antigravity:${sender.nativeId}`, `claude-code:${peer.nativeId}`],
    });

    const dispatcher = new PushDispatcher(store, { ioGateways: [{ socketPath: sockPath }] });

    // 1. Joined running turn: deferred: false + numeric inputSeq -> delivered with deferred: false across all receipt surfaces
    nextReply = { sessionId: 'chat-join', inputSeq: 42, deferred: false, wakeDisposition: 'joined_turn' };
    const joinedMsg = store.sendMessage(sender, { space: 'team-join', recipients: ['join-peer'], wake: false, text: 'Join active turn' });
    await dispatcher.pump();

    const joinedReceipt = store.readReceipt(sender, { messageId: joinedMsg.messageId }).deliveries[0];
    assert.equal(joinedReceipt.state, 'delivered');
    assert.equal(joinedReceipt.wake, false);
    assert.equal(joinedReceipt.deferred, false);
    assert.equal(joinedReceipt.evidence.deferred, false);
    assert.equal(joinedReceipt.evidence.inputSeq, 42);
    assert.equal(joinedReceipt.evidence.wakeDisposition, 'joined_turn');

    const joinedBatch = store.getReceiptsBatch([joinedMsg.messageId]).receipts[joinedMsg.messageId].deliveries[0];
    assert.equal(joinedBatch.state, 'delivered');
    assert.equal(joinedBatch.wake, false);
    assert.equal(joinedBatch.deferred, false);
    assert.equal('evidence' in joinedBatch, false);

    const teamPage = store.getSpaceMessages('team-join', { limit: 10 });
    const teamDel = teamPage.messages.find((m) => m.messageId === joinedMsg.messageId).deliveries[0];
    assert.equal(teamDel.state, 'delivered');
    assert.equal(teamDel.deferred, false);
    assert.equal(teamDel.wakeDisposition, 'joined_turn');

    // 2. Deferred reply omitting optional inputSeq still records delivered + deferred: true
    nextReply = { sessionId: 'chat-join', deferred: true, queuedCount: 2, wakeDisposition: 'deferred' };
    const deferredMsg = store.sendMessage(sender, { space: 'team-join', recipients: ['join-peer'], wake: false, text: 'Idle defer' });
    await dispatcher.pump();
    const deferredDel = store.readReceipt(sender, { messageId: deferredMsg.messageId }).deliveries[0];
    assert.equal(deferredDel.state, 'delivered');
    assert.equal(deferredDel.deferred, true);
    assert.equal(deferredDel.evidence.deferred, true);
    assert.equal(deferredDel.evidence.inputSeq, null);
    assert.equal(deferredDel.evidence.queuedCount, 2);
    assert.equal(store.getReceiptsBatch([deferredMsg.messageId]).receipts[deferredMsg.messageId].deliveries[0].deferred, true);

    // 3. Fail-closed: deferred: false without numeric inputSeq -> unsupported -> parked as state: 'deferred'
    nextReply = { sessionId: 'chat-join', deferred: false };
    const badNoSeq = store.sendMessage(sender, { recipients: ['join-peer'], wake: false, text: 'Bad missing inputSeq' });
    await dispatcher.pump();
    const badNoSeqDel = store.readReceipt(sender, { messageId: badNoSeq.messageId }).deliveries[0];
    assert.equal(badNoSeqDel.state, 'deferred');
    assert.equal(badNoSeqDel.deferred, true);
    assert.match(badNoSeqDel.error, /deferred boolean/);

    // 4. Fail-closed: missing deferred boolean altogether -> unsupported -> parked as state: 'deferred'
    nextReply = { sessionId: 'chat-join', inputSeq: 77 };
    const badNoFlag = store.sendMessage(sender, { recipients: ['join-peer'], wake: false, text: 'Bad missing deferred flag' });
    await dispatcher.pump();
    const badNoFlagDel = store.readReceipt(sender, { messageId: badNoFlag.messageId }).deliveries[0];
    assert.equal(badNoFlagDel.state, 'deferred');
    assert.equal(badNoFlagDel.deferred, true);

    // 5. Fail-closed: non-boolean deferred ('false') -> unsupported -> parked as state: 'deferred'
    nextReply = { sessionId: 'chat-join', inputSeq: 78, deferred: 'false' };
    const badStringFlag = store.sendMessage(sender, { recipients: ['join-peer'], wake: false, text: 'Bad string deferred flag' });
    await dispatcher.pump();
    const badStringDel = store.readReceipt(sender, { messageId: badStringFlag.messageId }).deliveries[0];
    assert.equal(badStringDel.state, 'deferred');
    assert.equal(badStringDel.deferred, true);
  });
});
