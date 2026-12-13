import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JunctionStore } from '../src/store.mjs';
import { createJunctionHttpServer } from '../src/http.mjs';
import {
  AntigravityLocalStore,
  AntigravityRelayRunner,
  acquireRelayLock,
  buildAgyPreInvocationHookOutput,
  deliverToAntigravity,
  inspectAntigravityOutcome,
} from '../src/antigravity-relay.mjs';
import { formatWakePayload } from '../src/payload.mjs';

const cleanups = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
});

describe('Antigravity relay delivery, transcript verification, locking, and runner', () => {
  it('reconciles read.json, strict structured transcript_full.jsonl lines, MAX_SENDS=2, and refuses missing recordsDir', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'junction-v2-agy-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const chatId = '11111111-1111-1111-1111-111111111111';
    const recordsDir = join(dir, 'brain', chatId);
    const msgDir = join(recordsDir, '.system_generated', 'messages');
    const logDir = join(recordsDir, '.system_generated', 'logs');
    mkdirSync(msgDir, { recursive: true });
    mkdirSync(logDir, { recursive: true });

    const localStore = new AntigravityLocalStore(join(dir, 'state'));
    cleanups.push(() => localStore.close());

    const wakeText = formatWakePayload({
      messageId: 'm-1', deliveryId: 'd-1', senderHandle: 'io-manager', space: 'general', text: 'Hello Antigravity!',
    });

    // Missing recordsDir fails immediately instead of claiming unverified delivery
    const noDir = await deliverToAntigravity(
      { deliveryId: 'd-nodir', messageId: 'm-1', senderHandle: 'io', nativeId: chatId, wakeText, meta: {} },
      { getRootConversationId: async () => chatId, sendMessage: async () => {} },
      localStore
    );
    assert.equal(noDir.outcome, 'failed');

    // Quoted/unstructured SYSTEM_MESSAGE does NOT count as taken-in
    writeFileSync(join(logDir, 'transcript_full.jsonl'), `${JSON.stringify({
      type: 'SYSTEM_MESSAGE',
      source: 'SYSTEM',
      content: `Quoted note mentioning sender=system and ${wakeText.split('\n')[0]}`,
    })}\n`);
    assert.equal(await inspectAntigravityOutcome(recordsDir, chatId, wakeText), null);

    // Real structured SYSTEM_MESSAGE DOES count as taken-in
    writeFileSync(join(logDir, 'transcript_full.jsonl'), `${JSON.stringify({
      type: 'SYSTEM_MESSAGE',
      source: 'SYSTEM',
      content: `[Message] timestamp=2026-12-09T04:00:00Z sender=system priority=MESSAGE_PRIORITY_HIGH content=${wakeText}`,
    })}\n`);
    assert.equal(await inspectAntigravityOutcome(recordsDir, chatId, wakeText), 'taken-in');

    // MAX_SENDS=2 terminal failure when agentapi writes nothing after quiet window
    const wake2 = formatWakePayload({
      messageId: 'm-2', deliveryId: 'd-2', senderHandle: 'io-manager', space: 'general', text: 'Dropped?',
    });
    const noopApi = { getRootConversationId: async () => chatId, sendMessage: async () => {} };
    const env2 = { deliveryId: 'd-2', messageId: 'm-2', senderHandle: 'io-manager', nativeId: chatId, wakeText: wake2, meta: { recordsDir } };
    const s1 = await deliverToAntigravity(env2, noopApi, localStore, { confirmWaitMs: 50, quietSec: 0 });
    assert.equal(s1.outcome, 'sent');
    const s2 = await deliverToAntigravity(env2, noopApi, localStore, { confirmWaitMs: 50, quietSec: 0 });
    assert.equal(s2.outcome, 'sent');
    const s3 = await deliverToAntigravity(env2, noopApi, localStore, { confirmWaitMs: 50, quietSec: 0 });
    assert.equal(s3.outcome, 'failed');
    assert.match(s3.error, /after 2 sends/);
  });

  it('runs AntigravityRelayRunner.tick() against live HTTP server, isolates appDataDir from agy CLI, enforces single-instance lock, and checks hook env fallback', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'junction-v2-agy-runner-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    // Single-instance lock
    const lock1 = acquireRelayLock(join(dir, 'state'), process.pid, null);
    assert.ok(lock1);
    const lock2 = acquireRelayLock(join(dir, 'state'), process.pid, null);
    assert.equal(lock2, null);
    lock1.release();

    const store = new JunctionStore(join(dir, 'junction.db'));
    const token = 'relay-test-token-1234567890';
    const srv = createJunctionHttpServer(store, { token });
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${srv.address().port}`;
    cleanups.push(async () => {
      srv.closeIdleConnections?.();
      await new Promise((resolve) => srv.close(resolve));
      store.close();
    });

    const appChat = '11111111-1111-1111-1111-111111111111';
    const cliChat = '22222222-2222-2222-2222-222222222222';
    const appDataDir = join(dir, 'antigravity');
    const cliDataDir = join(dir, 'antigravity-cli');
    const appRec = join(appDataDir, 'brain', appChat);
    const cliRec = join(cliDataDir, 'brain', cliChat);
    mkdirSync(join(appRec, '.system_generated', 'messages'), { recursive: true });
    mkdirSync(join(cliRec, '.system_generated', 'messages'), { recursive: true });

    const sender = { vendor: 'opencode', nativeId: 'ses_s' };
    store.register(sender, { handle: 'sender', description: 'Sends test messages. Contact me for relay tests.' });
    store.register({ vendor: 'antigravity', nativeId: appChat, meta: { appDataDir, recordsDir: appRec } }, { handle: 'app-agent', description: 'Desktop Antigravity test manager. Contact me for app tests.' });
    store.register({ vendor: 'antigravity', nativeId: cliChat, meta: { appDataDir: cliDataDir, recordsDir: cliRec } }, { handle: 'cli-agent', description: 'CLI Antigravity test manager. Contact me for CLI tests.' });

    const mApp = store.sendMessage(sender, { recipients: ['app-agent'], text: 'For app' });
    const mCli = store.sendMessage(sender, { recipients: ['cli-agent'], text: 'For cli' });

    const localStore = new AntigravityLocalStore(join(dir, 'state'));
    cleanups.push(() => localStore.close());
    localStore.db.prepare('INSERT INTO servers(pid, engine, started_at) VALUES(?, ?, ?)')
      .run(process.pid, process.pid, Date.now() / 1000 - 10);

    const mockApi = {
      async getRootConversationId(id) { return id; },
      async sendMessage(id, text) {
        const msgDir = join(appRec, '.system_generated', 'messages');
        writeFileSync(join(msgDir, 'x.json'), JSON.stringify({ id: 'x', sender: 'system', recipient: id, content: text }));
        writeFileSync(join(msgDir, 'read.json'), JSON.stringify({ x: true }));
      },
    };

    const runner = new AntigravityRelayRunner({
      junctionUrl: url, token, api: mockApi, localStore,
      enginePid: process.pid, appDataDir, toolsSettleSec: 5,
    });
    await runner.tick();

    // App chat was delivered, CLI chat remained untouched in queued!
    assert.equal(store.readReceipt(sender, { messageId: mApp.messageId }).deliveries[0].state, 'delivered');
    assert.equal(store.readReceipt(sender, { messageId: mCli.messageId }).deliveries[0].state, 'queued');

    // Hook reads ANTIGRAVITY_APP_DATA_DIR from env when event lacks appDataDir
    const hookOut = buildAgyPreInvocationHookOutput(
      { conversationId: cliChat, invocationNum: 0 },
      { relayBinary: '/abs/junction-antigravity-relay.mjs', env: { ANTIGRAVITY_APP_DATA_DIR: '/home/k/.gemini/antigravity-cli' } }
    );
    assert.ok(hookOut.injectSteps[0].systemMessage.systemMessage.includes('/abs/junction-antigravity-relay.mjs'));

    // Hook stays silent for IO-hosted agy acp sessions (which use push-io-antigravity instead of a pull relay)
    const ioHookOut = buildAgyPreInvocationHookOutput(
      { conversationId: cliChat, invocationNum: 0, appDataDir: '/home/k/.gemini/antigravity-cli' },
      {
        relayBinary: '/abs/junction-antigravity-relay.mjs',
        env: { IO_GATEWAY_NOTIFY_SOCKET: '/run/user/1000/io/production/notify.sock', IO_GATEWAY_CHANNEL: 'production' },
      }
    );
    assert.deepEqual(ioHookOut, {});
  });
});
