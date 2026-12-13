import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer } from 'ws';
import { JunctionStore, detectPlatform, initialRouteKind } from '../src/store.mjs';
import { createJunctionHttpServer } from '../src/http.mjs';
import { resolveCallerIdentity } from '../src/mcp-server.mjs';
import { PushDispatcher } from '../src/push-dispatcher.mjs';
import { sendCodexCliQueue } from '../src/codex-cli-client.mjs';
import {
  CodexAppJournal,
  CodexAppWorker,
  acquireCodexAppLock,
  deliverToCodexApp,
  findCodexAppReceipt,
  resolveCodexAppBridge,
} from '../src/codex-app-worker.mjs';
import {
  checkCodexConfigToml,
  patchCodexConfigToml,
  runDoctor,
  runSetup,
} from '../src/setup.mjs';

const cleanups = [];
afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()();
  }
});

async function startMockUnixIoGateway(socketPath, ownedSessions = new Set()) {
  const received = [];
  const httpServer = createServer();
  const wss = new WebSocketServer({ noServer: true });
  httpServer.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });
  wss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8'));
      received.push(msg.params);
      const key = `${msg.params.lane}:${msg.params.nativeId}`;
      if (!ownedSessions.has(key)) {
        ws.send(JSON.stringify({ id: msg.id, error: { code: 404, message: 'not found' } }));
        return;
      }
      ws.send(JSON.stringify({ id: msg.id, result: { sessionId: 'io-codex-1', inputSeq: received.length } }));
    });
  });
  await new Promise((resolve) => httpServer.listen(socketPath, resolve));
  cleanups.push(async () => {
    await new Promise((resolve) => wss.close(resolve));
    await new Promise((resolve) => httpServer.close(resolve));
  });
  return { received };
}

describe('Codex 3-runtime support (IO Codex, Codex Desktop, Standalone Codex CLI)', () => {
  it('resolves verified Codex caller identity across all 3 runtimes and rejects conflicting/invalid metadata', () => {
    const tid = '01a27195-f1ea-7513-9cc7-7beff5116d05';

    // 1. IO Codex
    const ioCaller = resolveCallerIdentity(
      {
        threadId: tid,
        'x-codex-turn-metadata': { thread_id: tid, session_id: tid, codex_version: '0.177.4' },
      },
      {
        env: {
          IO_GATEWAY_NOTIFY_SOCKET: '/run/user/1000/io/production/notify.sock',
          IO_GATEWAY_CHANNEL: 'production',
          IO_GATEWAY_SESSION_TITLE: 'IO Codex Session',
        },
      }
    );
    assert.equal(ioCaller.vendor, 'codex');
    assert.equal(ioCaller.nativeId, tid);
    assert.equal(ioCaller.meta.ioGateway, true);
    assert.equal(ioCaller.meta.codexApp, false);
    assert.equal(ioCaller.meta.sessionTitle, 'IO Codex Session');
    assert.equal(detectPlatform(ioCaller.vendor, ioCaller.meta), 'IO (Codex)');
    assert.equal(initialRouteKind(ioCaller.vendor, ioCaller.meta), 'push-io-codex');

    // 2. Codex Desktop (/usr/bin/chatgpt)
    const appCaller = resolveCallerIdentity(
      {
        'openai/threadId': tid.toUpperCase(),
        'x-codex-turn-metadata': JSON.stringify({ thread_id: tid }),
      },
      { env: { CODEX_APP_TOOLS_PIPE_PATH: '/tmp/codex-app-tools-1000/abc.sock' } }
    );
    assert.equal(appCaller.vendor, 'codex');
    assert.equal(appCaller.nativeId, tid);
    assert.equal(appCaller.meta.ioGateway, false);
    assert.equal(appCaller.meta.codexApp, true);
    assert.equal(detectPlatform(appCaller.vendor, appCaller.meta), 'Codex Desktop');
    assert.equal(initialRouteKind(appCaller.vendor, appCaller.meta), 'pull-codex-app');

    // 3. Standalone Codex CLI
    const cliCaller = resolveCallerIdentity({ thread: { id: tid } }, { env: {} });
    assert.equal(cliCaller.vendor, 'codex');
    assert.equal(cliCaller.nativeId, tid);
    assert.equal(cliCaller.meta.ioGateway, false);
    assert.equal(cliCaller.meta.codexApp, false);
    assert.equal(detectPlatform(cliCaller.vendor, cliCaller.meta), 'Codex CLI');
    assert.equal(initialRouteKind(cliCaller.vendor, cliCaller.meta), 'push-codex-cli');

    // Conflicting, malformed, & remote-host metadata rejected
    assert.throws(
      () => resolveCallerIdentity({
        threadId: tid,
        'openai/threadId': '01a27195-f1ea-7513-9cc7-7beff5116d06',
      }, { env: {} }),
      /Conflicting Codex thread IDs/
    );
    assert.throws(
      () => resolveCallerIdentity({ threadId: 'not-a-uuid' }, { env: {} }),
      /Invalid Codex thread ID/
    );
    assert.throws(
      () => resolveCallerIdentity({ 'x-codex-turn-metadata': '{bad-json' }, { env: {} }),
      /Invalid Codex x-codex-turn-metadata/
    );
    assert.throws(
      () => resolveCallerIdentity(
        { threadId: tid },
        { env: { CODEX_APP_TOOLS_PIPE_PATH: '/tmp/a.sock', CODEX_APP_TOOLS_CALLER_HOST_ID: 'remote-ssh' } }
      ),
      /Remote Codex Desktop host/
    );
    // When codexAppAvailable is false (stale pipe / missing bridge), falls back to Codex CLI instead of dangling pull-codex-app
    const noBridgeCaller = resolveCallerIdentity(
      { threadId: tid },
      { env: { CODEX_APP_TOOLS_PIPE_PATH: '/tmp/stale.sock' }, codexAppAvailable: false }
    );
    assert.equal(noBridgeCaller.meta.codexApp, false);
    assert.equal(initialRouteKind(noBridgeCaller.vendor, noBridgeCaller.meta), 'push-codex-cli');
  });

  it('delivers IO Codex over notify.sock (lane: codex) and never falls back to standalone Codex CLI on 404', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'junction-io-codex-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const sockPath = join(dir, 'notify.sock');
    const liveTid = '01a27195-1111-7513-9cc7-7beff5116d05';
    const missingTid = '01a27195-2222-7513-9cc7-7beff5116d05';

    const gw = await startMockUnixIoGateway(sockPath, new Set([`codex:${liveTid}`]));
    const store = new JunctionStore(join(dir, 'junction.db'));
    cleanups.push(() => store.close());

    const sender = { vendor: 'antigravity', nativeId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' };
    const ioCodex = { vendor: 'codex', nativeId: liveTid, meta: { ioGateway: true, codexApp: false, sessionTitle: 'IO Codex' } };
    const missingIoCodex = { vendor: 'codex', nativeId: missingTid, meta: { ioGateway: true, codexApp: false } };

    store.register(sender, { handle: 'sender', description: 'Codex test sender. Contact me for Codex tests.' });
    const reg = store.register(ioCodex, { handle: 'io-codex', description: 'IO Codex manager. Contact me for IO Codex tests.' });
    store.register(missingIoCodex, { handle: 'missing-io-codex', description: 'Missing IO Codex session. Contact me for 404 tests.' });
    assert.equal(reg.agent.platform, 'IO (Codex)');
    assert.equal(reg.agent.routeKind, 'push-io-codex');
    assert.equal(reg.agent.sessionTitle, 'IO Codex');

    let cliCalled = false;
    const sent = store.sendMessage(sender, {
      recipients: ['io-codex', 'missing-io-codex'],
      text: 'Ping IO Codex over notify.sock',
    });
    const dispatcher = new PushDispatcher(store, {
      ioGateways: [{ socketPath: sockPath }],
      codexCliSend: async () => {
        cliCalled = true;
        return { status: 'delivered', evidence: {} };
      },
    });
    await dispatcher.pump();

    assert.equal(cliCalled, false);
    const byHandle = Object.fromEntries(store.readReceipt(sender, { messageId: sent.messageId }).deliveries.map((d) => [d.recipient, d]));
    assert.equal(byHandle['io-codex'].state, 'delivered');
    assert.equal(byHandle['io-codex'].evidence.lane, 'codex');
    assert.ok(gw.received.some((r) => r.nativeId === liveTid && r.lane === 'codex'));
    assert.equal(byHandle['missing-io-codex'].state, 'failed');
    assert.equal(byHandle['missing-io-codex'].routeKind, 'push-io-codex');
    assert.match(byHandle['missing-io-codex'].error, /404/);
  });

  it('delivers Standalone Codex CLI via daemon start + codex queue --resume and classifies resume warnings & 404s', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'junction-codex-cli-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const tid = '01a27195-3333-7513-9cc7-7beff5116d05';
    const calls = [];

    const mockExec = async (bin, args, opts) => {
      calls.push({ bin, args, env: opts.env });
      if (args[0] === 'app-server' && args[2] === 'version') {
        throw new Error('daemon not running');
      }
      if (args[0] === 'app-server' && args[2] === 'start') {
        return { stdout: '{"status":"started"}\n', stderr: '' };
      }
      if (args[0] === 'queue') {
        return { stdout: `Queued message 01a27196-aaaa-74f3-b4e6-7d7aa7eea555 for thread ${tid}.\n`, stderr: '' };
      }
      throw new Error(`unexpected args: ${args.join(' ')}`);
    };

    const res = await sendCodexCliQueue({
      threadId: tid,
      text: '-leading-hyphen-message',
      codexBin: '/usr/local/bin/codex',
      codexHome: dir,
      env: {
        PATH: '/usr/bin',
        IO_GATEWAY_NOTIFY_SOCKET: '/should/be/stripped',
        JUNCTION_TOKEN: 'super-secret-token',
        JUNCTION_CONFIG: '/tmp/cfg.json',
      },
      execFileImpl: mockExec,
    });
    assert.equal(res.status, 'delivered');
    assert.equal(res.evidence.source, 'codex-queue');
    assert.equal(res.evidence.queuedMessageId, '01a27196-aaaa-74f3-b4e6-7d7aa7eea555');
    assert.equal(calls.length, 3);
    assert.equal(calls[2].args[1], `--thread=${tid}`);
    assert.equal(calls[2].args[2], '--message=-leading-hyphen-message');
    assert.equal(calls[2].env.CODEX_HOME, dir);
    assert.equal(calls[2].env.IO_GATEWAY_NOTIFY_SOCKET, undefined);
    assert.equal(calls[2].env.JUNCTION_TOKEN, undefined);
    assert.equal(calls[2].env.JUNCTION_CONFIG, undefined);

    // Resume warning AFTER message was queued returns terminal 'failed' (never retries into duplicates)
    const warnRes = await sendCodexCliQueue({
      threadId: tid,
      text: 'Hello',
      codexBin: 'codex',
      codexHome: dir,
      execFileImpl: async (_b, args) => {
        if (args[0] === 'app-server') return { stdout: '{}', stderr: '' };
        return {
          stdout: `Queued message 01a27196-bbbb-74f3-b4e6-7d7aa7eea555 for thread ${tid}.\n`,
          stderr: `Warning: message was queued, but could not resume thread ${tid}: start a local daemon`,
        };
      },
    });
    assert.equal(warnRes.status, 'failed');
    assert.match(warnRes.reason, /avoid duplicates/);

    // Missing config path "does not exist" is NOT misclassified as terminal thread-not-found
    const pathMissingRes = await sendCodexCliQueue({
      threadId: tid,
      text: 'Hello',
      codexBin: 'codex',
      codexHome: dir,
      execFileImpl: async (_b, args) => {
        if (args[0] === 'app-server') return { stdout: '{}', stderr: '' };
        const e = new Error('exit 1');
        e.stderr = 'Error: socket path /tmp/foo does not exist';
        throw e;
      },
    });
    assert.equal(pathMissingRes.status, 'error');

    // Unknown thread classified as terminal failed
    const notFoundRes = await sendCodexCliQueue({
      threadId: tid,
      text: 'Hello',
      codexBin: 'codex',
      codexHome: dir,
      execFileImpl: async (_b, args) => {
        if (args[0] === 'app-server') return { stdout: '{}', stderr: '' };
        const e = new Error('exit 1');
        e.stderr = 'Error: no rollout found for thread';
        throw e;
      },
    });
    assert.equal(notFoundRes.status, 'failed');

    // End-to-end through PushDispatcher
    const store = new JunctionStore(join(dir, 'junction.db'));
    cleanups.push(() => store.close());
    const sender = { vendor: 'antigravity', nativeId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' };
    const cli = { vendor: 'codex', nativeId: tid, meta: { ioGateway: false, codexApp: false } };
    store.register(sender, { handle: 'sender', description: 'CLI test sender. Contact me for tests.' });
    store.register(cli, { handle: 'codex-cli', description: 'Standalone Codex CLI manager. Contact me for CLI tests.' });
    const sent = store.sendMessage(sender, { recipients: ['codex-cli'], text: 'Wake CLI' });
    const dispatcher = new PushDispatcher(store, {
      codexCliSend: async ({ threadId }) => ({
        status: 'delivered',
        evidence: { source: 'codex-queue', queuedMessageId: 'q-1', threadId },
      }),
    });
    await dispatcher.pump();
    const del = store.readReceipt(sender, { messageId: sent.messageId }).deliveries[0];
    assert.equal(del.state, 'delivered');
    assert.equal(del.evidence.source, 'codex-queue');
  });

  it('delivers Codex Desktop conservatively via codex-app-tools journal + receipt reconciliation and live CodexAppWorker', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'junction-codex-app-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const pipePath = join(dir, 'app-tools.sock');
    const fakeBridge = join(dir, 'server.mjs');
    writeFileSync(fakeBridge, '// fake bridge\n', 'utf8');

    const sockServer = createNetServer();
    await new Promise((resolve) => sockServer.listen(pipePath, resolve));
    cleanups.push(() => new Promise((resolve) => sockServer.close(resolve)));

    // Bridge resolution checks Unix socket + hostId=local
    const resolved = resolveCodexAppBridge({
      CODEX_APP_TOOLS_PIPE_PATH: pipePath,
      CODEX_APP_TOOLS_CALLER_HOST_ID: 'local',
      CODEX_APP_BRIDGE_PATH: fakeBridge,
    });
    assert.ok(resolved);
    assert.equal(resolved.pipePath, pipePath);
    assert.equal(resolved.bridgePath, fakeBridge);
    assert.equal(resolveCodexAppBridge({
      CODEX_APP_TOOLS_PIPE_PATH: fakeBridge, // regular file, not socket
      CODEX_APP_BRIDGE_PATH: fakeBridge,
    }), null);
    assert.equal(resolveCodexAppBridge({
      CODEX_APP_TOOLS_PIPE_PATH: pipePath,
      CODEX_APP_TOOLS_CALLER_HOST_ID: 'remote-host',
      CODEX_APP_BRIDGE_PATH: fakeBridge,
    }), null);

    // Single-instance lock prevents second worker on same pipe
    const lock1 = acquireCodexAppLock(join(dir, 'locks'), pipePath);
    assert.ok(lock1);
    assert.equal(acquireCodexAppLock(join(dir, 'locks'), pipePath), null);
    lock1.release();
    const lock2 = acquireCodexAppLock(join(dir, 'locks'), pipePath);
    assert.ok(lock2);
    lock2.release();

    const tid = '01a27195-4444-7513-9cc7-7beff5116d05';
    const journal = new CodexAppJournal(join(dir, 'state'));
    cleanups.push(() => journal.close());

    // 1. Normal first delivery
    let sends = 0;
    const envelope1 = { deliveryId: 'del-1', nativeId: tid, wakeText: '[Junction msg:m1 del:del-1] Hello Desktop' };
    const r1 = await deliverToCodexApp(envelope1, {
      bridge: resolved,
      journal,
      withBridge: async (_b, fn) => fn({
        listTools: async () => ({ tools: [{ name: 'read_thread' }, { name: 'send_message_to_thread' }] }),
        callTool: async ({ name, arguments: a }) => {
          if (name === 'read_thread') {
            return { content: [{ type: 'text', text: JSON.stringify({ schemaVersion: 1, thread: { id: tid, kind: 'codex', hostId: 'local' }, turns: [] }) }] };
          }
          sends += 1;
          return { content: [{ type: 'text', text: JSON.stringify({ threadId: a.threadId }) }] };
        },
      }),
    });
    assert.equal(r1.outcome, 'delivered');
    assert.equal(sends, 1);

    // Replaying already-admitted delivery skips bridge completely
    const r1Again = await deliverToCodexApp(envelope1, {
      bridge: resolved,
      journal,
      withBridge: async () => { throw new Error('should not reconnect'); },
    });
    assert.equal(r1Again.outcome, 'delivered');
    assert.equal(r1Again.evidence.source, 'codex-app-journal');

    // 2. Crash after reserve without receipt does NOT resend; once receipt appears, reconciles to delivered
    const envelope2 = { deliveryId: 'del-2', nativeId: tid, wakeText: '[Junction msg:m2 del:del-2] Reconcile me' };
    let hasReceipt = false;
    let sends2 = 0;
    const makeBridge = () => async (_b, fn) => fn({
      listTools: async () => ({ tools: [{ name: 'read_thread' }, { name: 'send_message_to_thread' }] }),
      callTool: async ({ name }) => {
        if (name === 'read_thread') {
          const turns = hasReceipt
            ? [{
                id: 'turn-9',
                items: [{
                  id: 'item-9',
                  type: 'functionCallOutput',
                  name: 'send_message_to_thread',
                  namespace: 'codex_app',
                  output: {
                    truncated: false,
                    text: `<codex_delegation>\n  <source_thread_id>${tid}</source_thread_id>\n  <input>${envelope2.wakeText}</input>\n</codex_delegation>`,
                  },
                }],
              }]
            : [];
          return { content: [{ type: 'text', text: JSON.stringify({ schemaVersion: 1, thread: { id: tid, kind: 'codex', hostId: 'local' }, turns }) }] };
        }
        sends2 += 1;
        throw new Error('simulated bridge disconnect after send');
      },
    });

    // Throw after reserve immediately returns 'sent' (not 'queued') + incrementAttempt: true
    const r2First = await deliverToCodexApp(envelope2, { bridge: resolved, journal, withBridge: makeBridge() });
    assert.equal(r2First.outcome, 'sent');
    assert.equal(r2First.incrementAttempt, true);
    assert.equal(sends2, 1);

    // Second attempt sees reservation with no receipt -> returns sent WITHOUT double-sending
    const r2Wait = await deliverToCodexApp(envelope2, { bridge: resolved, journal, withBridge: makeBridge() });
    assert.equal(r2Wait.outcome, 'sent');
    assert.equal(sends2, 1);

    // Third attempt sees native receipt -> confirms delivered WITHOUT resending
    hasReceipt = true;
    const r2Done = await deliverToCodexApp(envelope2, { bridge: resolved, journal, withBridge: makeBridge() });
    assert.equal(r2Done.outcome, 'delivered');
    assert.equal(r2Done.evidence.source, 'codex-app-receipt');
    assert.equal(sends2, 1);

    // Missing thread from read_thread isError returns terminal failed with diagnostic text
    const rMissing = await deliverToCodexApp(
      { deliveryId: 'del-missing', nativeId: tid, wakeText: 'hi' },
      {
        bridge: resolved,
        journal,
        withBridge: async (_b, fn) => fn({
          listTools: async () => ({ tools: [{ name: 'read_thread' }, { name: 'send_message_to_thread' }] }),
          callTool: async () => ({ isError: true, content: [{ type: 'text', text: 'Thread not found on host' }] }),
        }),
      }
    );
    assert.equal(rMissing.outcome, 'failed');
    assert.equal(rMissing.incrementAttempt, true);
    assert.match(rMissing.error, /Thread not found/);

    // Journal conflict on mismatched digest/thread throws instead of returning stale admitted
    assert.throws(() => journal.reserve('del-1', tid, 'different-digest'), /journal conflict/);

    // Receipt matcher rejects wrong thread / wrong host
    assert.throws(() => findCodexAppReceipt({ schemaVersion: 1, thread: { id: 'other', kind: 'codex', hostId: 'local' }, turns: [] }, tid, 'x'));

    // 3. Live CodexAppWorker.tick() + standby failover when lock holder stops
    const store = new JunctionStore(join(dir, 'junction.db'));
    const token = 'codex-app-worker-secret-token-1234';
    const httpServer = createJunctionHttpServer(store, { token });
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${httpServer.address().port}`;
    cleanups.push(async () => {
      httpServer.closeIdleConnections?.();
      await new Promise((resolve) => httpServer.close(resolve));
      store.close();
    });

    const sender = { vendor: 'antigravity', nativeId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' };
    const desktopCodex = { vendor: 'codex', nativeId: tid, meta: { ioGateway: false, codexApp: true } };
    store.register(sender, { handle: 'sender', description: 'Desktop test sender. Contact me for tests.' });
    store.register(desktopCodex, { handle: 'codex-desktop', description: 'Codex Desktop manager. Contact me for desktop tests.' });
    const sent = store.sendMessage(sender, { recipients: ['codex-desktop'], text: 'Hello Codex Desktop worker' });

    const workerStateDir = join(dir, 'worker-state');
    const holderLock = acquireCodexAppLock(join(workerStateDir, 'codex-app'), pipePath);
    assert.ok(holderLock);
    const worker = new CodexAppWorker({
      junctionUrl: url,
      token,
      bridge: resolved,
      stateDir: workerStateDir,
      deliverImpl: async (env) => ({ outcome: 'delivered', evidence: { source: 'codex-app-tools', threadId: env.nativeId }, incrementAttempt: true }),
    });
    cleanups.push(() => worker.stop());

    // While another child holds the lock, worker stays in standby (does not claim)
    await worker.tick();
    assert.equal(store.readReceipt(sender, { messageId: sent.messageId }).deliveries[0].state, 'queued');

    // Once lock holder exits, standby worker takes over seamlessly on next tick
    holderLock.release();
    await worker.tick();
    const delAfterFailover = store.readReceipt(sender, { messageId: sent.messageId }).deliveries[0];
    assert.equal(delAfterFailover.state, 'delivered');
    assert.equal(delAfterFailover.attempt, 1);
  });

  it('patches ~/.codex/config.toml safely via junction setup, passes doctor, preserves 0600 mode and siblings, and supports rollback', async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'junction-codex-setup-'));
    cleanups.push(() => rmSync(fakeHome, { recursive: true, force: true }));
    const codexDir = join(fakeHome, '.codex');
    const codexCfg = join(codexDir, 'config.toml');
    mkdirSync(codexDir, { recursive: true, mode: 0o700 });
    const initialToml = [
      'model = "codex-model"',
      '',
      '[mcp_servers.other]',
      'command = "other-mcp"',
      '',
      '[mcp_servers."junction"]',
      'command = "/old/node"',
      'args = [',
      '  "/old/junction-mcp.mjs",',
      ']',
      'startup_timeout_sec = 45',
      'env_vars = ["MY_CUSTOM_VAR"]',
      '',
      '[mcp_servers.junction.env]',
      'CUSTOM_FLAG = "1"',
      '',
    ].join('\n');
    writeFileSync(codexCfg, initialToml, { mode: 0o600 });
    chmodSync(codexCfg, 0o600);

    const { next: patched, changed } = patchCodexConfigToml(initialToml, '/abs/junction-mcp.mjs', { nodePath: '/usr/bin/node' });
    assert.equal(changed, true);
    assert.ok(patched.includes('[mcp_servers.other]'));
    assert.ok(patched.includes('startup_timeout_sec = 45'));
    assert.ok(patched.includes('"MY_CUSTOM_VAR"'));
    assert.ok(patched.includes('[mcp_servers.junction.env]'));
    assert.ok(patched.includes('CUSTOM_FLAG = "1"'));
    assert.equal(checkCodexConfigToml(patched, '/abs/junction-mcp.mjs').ok, true);
    assert.equal(patchCodexConfigToml(patched, '/abs/junction-mcp.mjs', { nodePath: '/usr/bin/node' }).changed, false);

    // Commented-out config fails checkCodexConfigToml; inline table fails closed instead of creating duplicate table
    assert.equal(
      checkCodexConfigToml('# [mcp_servers.junction]\n# args = ["/abs/junction-mcp.mjs"]\n# env_vars = ["IO_GATEWAY_NOTIFY_SOCKET"]\n', '/abs/junction-mcp.mjs').ok,
      false
    );
    assert.throws(
      () => patchCodexConfigToml('[mcp_servers]\njunction = { command = "node" }\n', '/abs/junction-mcp.mjs'),
      /inline or dotted TOML syntax/
    );

    // Creating a brand-new ~/.codex/config.toml enforces 0700 dir + 0600 file permissions
    const freshHome = mkdtempSync(join(tmpdir(), 'junction-codex-fresh-'));
    cleanups.push(() => rmSync(freshHome, { recursive: true, force: true }));
    const freshSetup = await runSetup({ home: freshHome, noService: true, clients: ['codex'], hasBinary: () => false });
    assert.equal(freshSetup.actions.find((a) => a.step === 'codex-mcp').status, 'created');
    const freshSetup2 = await runSetup({ home: freshHome, noService: true, clients: ['codex'], hasBinary: () => false });
    assert.equal(freshSetup2.actions.find((a) => a.step === 'codex-mcp').status, 'already-configured');
    assert.equal(statSync(join(freshHome, '.codex')).mode & 0o777, 0o700);
    assert.equal(statSync(join(freshHome, '.codex', 'config.toml')).mode & 0o777, 0o600);

    // Full setup + doctor + rollback against fakeHome
    const setupRes = await runSetup({
      home: fakeHome,
      noService: true,
      clients: ['codex'],
      hasBinary: (b) => b === 'codex',
    });
    const codexAction = setupRes.actions.find((a) => a.step === 'codex-mcp');
    assert.equal(codexAction.status, 'updated');
    assert.equal(statSync(codexCfg).mode & 0o777, 0o600);

    // Start live server so doctor passes completely
    const cfgPath = join(fakeHome, '.config', 'junction', 'config.json');
    const cfgObj = JSON.parse(readFileSync(cfgPath, 'utf8'));
    const store = new JunctionStore(join(fakeHome, '.local', 'state', 'junction', 'junction.db'));
    const httpServer = createJunctionHttpServer(store, { token: cfgObj.token });
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    cfgObj.url = `http://127.0.0.1:${httpServer.address().port}`;
    writeFileSync(cfgPath, `${JSON.stringify(cfgObj, null, 2)}\n`, { mode: 0o600 });
    cleanups.push(async () => {
      httpServer.closeIdleConnections?.();
      await new Promise((resolve) => httpServer.close(resolve));
      store.close();
    });

    const doc = await runDoctor({ home: fakeHome, hasBinary: (b) => b === 'codex' });
    const codexCheck = doc.checks.find((c) => c.name === 'client-codex');
    assert.ok(codexCheck?.ok, `expected client-codex ok, got: ${JSON.stringify(codexCheck)}`);

    // Rollback restores original config.toml byte-for-byte
    const rb = await runSetup({ home: fakeHome, rollback: true, hasBinary: () => false });
    assert.ok(rb.restored.some((r) => r.filePath === codexCfg && r.status === 'restored'));
    assert.equal(readFileSync(codexCfg, 'utf8'), initialToml);
  });
});
