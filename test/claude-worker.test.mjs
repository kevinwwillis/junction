import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JunctionStore } from '../src/store.mjs';
import { createJunctionHttpServer } from '../src/http.mjs';
import { ClaudeBindingStore } from '../src/claude-bindings.mjs';
import {
  ClaudeSocketWorker,
  deliverToClaudeSocket,
  inspectClaudeTranscript,
  stableClaudeUuid,
} from '../src/claude-worker.mjs';
import { formatWakePayload } from '../src/payload.mjs';

const cleanups = [];
afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()();
  }
});

describe('Claude Code hook bindings and ancestor-PID socket worker', () => {
  it('enforces strict CLAUDE_CODE_SESSION_ID, filters by ancestor PID, and marks superseded sessions not live', () => {
    const dir = mkdtempSync(join(tmpdir(), 'junction-v2-claude-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const bindings = new ClaudeBindingStore(join(dir, 'bindings.db'));
    cleanups.push(() => bindings.close());

    const s1 = '11111111-1111-1111-1111-111111111111';
    const s2 = '22222222-2222-2222-2222-222222222222';
    const sOther = '33333333-3333-3333-3333-333333333333';

    // Missing CLAUDE_CODE_SESSION_ID outside IO gateway must be rejected
    assert.equal(bindings.recordHookEvent(
      { hook_event_name: 'SessionStart', session_id: s1, transcript_path: join(dir, `${s1}.jsonl`) },
      { CLAUDE_CODE_MESSAGING_SOCKET: join(dir, `${process.pid}.sock`), CLAUDE_CODE_MESSAGING_TOKEN: 't1' }
    ), false);

    assert.equal(bindings.recordHookEvent(
      { hook_event_name: 'SessionStart', session_id: s1, transcript_path: join(dir, `${s1}.jsonl`) },
      { CLAUDE_CODE_SESSION_ID: s1, CLAUDE_CODE_MESSAGING_SOCKET: join(dir, `${process.pid}.sock`), CLAUDE_CODE_MESSAGING_TOKEN: 't1' }
    ), true);

    bindings.recordHookEvent(
      { hook_event_name: 'SessionStart', session_id: s2, transcript_path: join(dir, `${s2}.jsonl`) },
      { CLAUDE_CODE_SESSION_ID: s2, CLAUDE_CODE_MESSAGING_SOCKET: join(dir, `${process.pid}.sock`), CLAUDE_CODE_MESSAGING_TOKEN: 't2' }
    );
    bindings.recordHookEvent(
      { hook_event_name: 'SessionStart', session_id: sOther, transcript_path: join(dir, `${sOther}.jsonl`) },
      { CLAUDE_CODE_SESSION_ID: sOther, CLAUDE_CODE_MESSAGING_SOCKET: join(dir, '999999.sock'), CLAUDE_CODE_MESSAGING_TOKEN: 't3' }
    );

    assert.deepEqual(bindings.ownedSocketSessions(new Set([process.pid])), [s2]);
    assert.equal(bindings.getSession(s1).live, false);

    // IO_GATEWAY_NOTIFY_SOCKET / IO_GATEWAY_CHANNEL marks IO Claude sessions as ioGateway=true (not Claude CLI/Desktop)
    const sIo = '55555555-5555-5555-5555-555555555555';
    assert.equal(bindings.recordHookEvent(
      { hook_event_name: 'PreToolUse', tool_use_id: 'tu-io-1', session_id: sIo, transcript_path: join(dir, `${sIo}.jsonl`) },
      {
        CLAUDE_CODE_SESSION_ID: sIo,
        CLAUDE_CODE_MESSAGING_SOCKET: join(dir, '888888.sock'),
        CLAUDE_CODE_MESSAGING_TOKEN: 't-io',
        IO_GATEWAY_NOTIFY_SOCKET: '/run/user/1000/io/production/notify.sock',
        IO_GATEWAY_CHANNEL: 'production',
      }
    ), true);
    const ioResolved = bindings.resolveCaller('tu-io-1');
    assert.equal(ioResolved.sessionId, sIo);
    assert.equal(ioResolved.ioGateway, true);
    assert.equal(ioResolved.claudeDesktop, false);
  });

  it('connects before reserving (closed socket burns 0 attempts), handles dropped_by_hook + resend gap + MAX_SENDS=2, and runs ClaudeSocketWorker.tick()', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'junction-v2-claudesock-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const sid = '44444444-4444-4444-4444-444444444444';
    const sockPath = join(dir, `${process.pid}.sock`);
    const transcript = join(dir, `${sid}.jsonl`);
    writeFileSync(transcript, '', 'utf8');

    const bindings = new ClaudeBindingStore(join(dir, 'bindings.db'));
    cleanups.push(() => bindings.close());
    bindings.recordHookEvent(
      { hook_event_name: 'SessionStart', session_id: sid, transcript_path: transcript },
      { CLAUDE_CODE_SESSION_ID: sid, CLAUDE_CODE_MESSAGING_SOCKET: sockPath, CLAUDE_CODE_MESSAGING_TOKEN: 'child-secret' }
    );

    const wakeText = formatWakePayload({
      messageId: 'm-9', deliveryId: 'd-9', senderHandle: 'junction-manager', space: 'general', text: 'Hi Claude!',
    });

    // Socket not open yet -> returns queued and burns ZERO attempts
    const closedRes = await deliverToClaudeSocket(
      { deliveryId: 'd-9', messageId: 'm-9', nativeId: sid, wakeText },
      bindings,
      { ancestryFn: () => new Set([process.pid]), confirmWaitMs: 200 }
    );
    assert.equal(closedRes.outcome, 'queued');
    assert.equal(bindings.getSend('d-9'), null);

    // Start real Unix socket server that simulates rewritten UUID peer user record
    const receivedFrames = [];
    const srv = createServer((conn) => {
      let buf = '';
      conn.on('data', (chunk) => { buf += chunk.toString('utf8'); });
      conn.on('end', () => {
        const frames = buf.trim().split('\n').map((l) => JSON.parse(l));
        receivedFrames.push(...frames);
        const userFrame = frames.find((f) => f.type === 'user');
        if (userFrame.message.content.includes('Hi Claude!')) {
          appendFileSync(transcript, `${JSON.stringify({
            type: 'user',
            sessionId: sid,
            uuid: 'rewritten-by-claude-uuid',
            origin: { kind: 'peer', from: 'Junction' },
            timestamp: new Date().toISOString(),
            message: { role: 'user', content: userFrame.message.content },
          })}\n`);
        }
      });
    });
    await new Promise((resolve) => srv.listen(sockPath, resolve));
    cleanups.push(() => new Promise((resolve) => srv.close(resolve)));

    // Run full ClaudeSocketWorker.tick() against live HTTP server
    const store = new JunctionStore(join(dir, 'junction.db'));
    const token = 'claude-worker-token-1234567890';
    const httpSrv = createJunctionHttpServer(store, { token });
    await new Promise((resolve) => httpSrv.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${httpSrv.address().port}`;
    cleanups.push(async () => {
      httpSrv.closeIdleConnections?.();
      await new Promise((resolve) => httpSrv.close(resolve));
      store.close();
    });

    const sender = { vendor: 'antigravity', nativeId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' };
    const claudeCaller = { vendor: 'claude-code', nativeId: sid, meta: { ioGateway: false } };
    store.register(sender, { handle: 'junction-manager', description: 'Manages Junction tests. Contact me for worker tests.' });
    store.register(claudeCaller, { handle: 'claude-peer', description: 'Claude Code peer for tests. Contact me for socket wake tests.' });
    const sent = store.sendMessage(sender, { recipients: ['claude-peer'], text: 'Hi Claude!' });

    const worker = new ClaudeSocketWorker({
      junctionUrl: url,
      token,
      bindings,
      ancestryFn: () => new Set([process.pid]),
    });
    await worker.tick();

    assert.equal(store.readReceipt(sender, { messageId: sent.messageId }).deliveries[0].state, 'delivered');
    assert.equal(receivedFrames[0].type, 'auth');
    assert.equal(receivedFrames[1].from, 'Junction');

    // Verify dropped_by_hook -> resend gap -> MAX_SENDS=2 -> failed
    const dDrop = 'd-drop';
    const wakeDrop = formatWakePayload({
      messageId: 'm-drop', deliveryId: dDrop, senderHandle: 'junction-manager', space: 'general', text: 'Dropped msg',
    });
    const r1 = await deliverToClaudeSocket(
      { deliveryId: dDrop, messageId: 'm-drop', nativeId: sid, wakeText: wakeDrop },
      bindings,
      { ancestryFn: () => new Set([process.pid]), confirmWaitMs: 50, resendGapSec: 0 }
    );
    assert.equal(r1.outcome, 'sent');
    appendFileSync(transcript, `${JSON.stringify({
      type: 'queue-operation',
      operation: 'remove',
      sessionId: sid,
      commandUuid: stableClaudeUuid(dDrop),
      reason: 'dropped_by_hook',
      timestamp: new Date().toISOString(),
    })}\n`);
    assert.equal((await inspectClaudeTranscript(transcript, sid, stableClaudeUuid(dDrop), wakeDrop)).outcome, 'dropped');
    const r2 = await deliverToClaudeSocket(
      { deliveryId: dDrop, messageId: 'm-drop', nativeId: sid, wakeText: wakeDrop },
      bindings,
      { ancestryFn: () => new Set([process.pid]), confirmWaitMs: 50, resendGapSec: 0 }
    );
    assert.equal(r2.outcome, 'sent');
    const r3 = await deliverToClaudeSocket(
      { deliveryId: dDrop, messageId: 'm-drop', nativeId: sid, wakeText: wakeDrop },
      bindings,
      { ancestryFn: () => new Set([process.pid]), confirmWaitMs: 50, resendGapSec: 0 }
    );
    assert.equal(r3.outcome, 'failed');
  });
});
