import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JunctionStore, DEFAULT_SPACE } from '../src/store.mjs';
import { INLINE_CHAR_LIMIT, formatWakePayload, wakeMarker } from '../src/payload.mjs';

const tempDirs = [];
function makeStore(opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'junction-v2-store-'));
  tempDirs.push(dir);
  return new JunctionStore(join(dir, 'junction.db'), opts);
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('formatWakePayload', () => {
  it('inlines messages shorter than 1,500 chars with stable first-line marker', () => {
    const shortText = 'a'.repeat(INLINE_CHAR_LIMIT - 1);
    const out = formatWakePayload({
      messageId: 'm-1',
      deliveryId: 'd-1',
      senderHandle: 'alpha',
      space: 'general',
      text: shortText,
    });
    assert.ok(out.startsWith(`${wakeMarker('m-1', 'd-1')} From alpha in general`));
    assert.ok(out.includes(shortText));
    assert.ok(out.includes('ack_message(messageId="m-1")'));
  });

  it('uses doorbell + preview for messages >= 1,500 chars', () => {
    const longText = `Intro paragraph ${'x'.repeat(INLINE_CHAR_LIMIT)}`;
    const out = formatWakePayload({
      messageId: 'm-2',
      deliveryId: 'd-2',
      senderHandle: 'beta',
      space: 'infra',
      text: longText,
    });
    assert.ok(out.startsWith(`${wakeMarker('m-2', 'd-2')} From beta in infra`));
    assert.ok(out.includes(`Long message (${longText.length} chars)`));
    assert.ok(out.includes('read_messages(messageId="m-2")'));
    assert.ok(out.length < 600);

    const silentShort = formatWakePayload({
      messageId: 'm-3',
      deliveryId: 'd-3',
      senderHandle: 'gamma',
      space: 'general',
      text: 'Short silent note',
      wake: false,
    });
    assert.ok(silentShort.includes('Silent note (no wake) — '));
    assert.equal(silentShort.includes('deferred until this turn'), false);

    const silentLong = formatWakePayload({
      messageId: 'm-4',
      deliveryId: 'd-4',
      senderHandle: 'gamma',
      space: 'general',
      text: longText,
      wake: false,
    });
    assert.ok(silentLong.includes('(Silent note (no wake).)'));
    assert.equal(silentLong.includes('deferred until this turn'), false);
  });
});

describe('JunctionStore', () => {
  it('rejects untrusted args.meta in register and enforces guarded takeover without bumping displaced last_seen_at', () => {
    const store = makeStore();
    try {
      const c1 = { vendor: 'antigravity', nativeId: '11111111-1111-1111-1111-111111111111', meta: { appDataDir: '/app' } };
      const c2 = { vendor: 'claude-code', nativeId: '22222222-2222-2222-2222-222222222222', meta: { ioGateway: false } };
      const c3 = { vendor: 'opencode', nativeId: 'ses_new_owner' };

      // Untrusted args.meta must be rejected
      assert.throws(
        () => store.register(c1, { handle: 'io-manager', meta: { appDataDir: '/evil' } }),
        (err) => err.code === 'INVALID_ARGUMENT'
      );

      const r1 = store.register(c1, {
        handle: 'io-manager',
        displayName: 'IO Manager',
        description: 'Manages IO Production and gateways. Contact me for IO issues.',
      });
      assert.equal(r1.agent.handle, 'io-manager');
      assert.deepEqual(r1.agent.spaces, [DEFAULT_SPACE]);
      const originalLastSeen = r1.agent.lastSeenAt;

      store.register(c2, {
        handle: 'junction-manager',
        description: 'Manages Junction messaging. Contact me for routing help.',
      });
      const preTakeoverMsg = store.sendMessage(c2, { recipients: ['io-manager'], text: 'Hello before takeover' });

      assert.throws(
        () => store.register(c3, {
          handle: 'io-manager',
          description: 'Replacement IO manager. Contact me for IO issues.',
        }),
        (err) => err.code === 'CONFLICT' && err.status === 409 && err.message.includes('IO Manager')
      );

      const took = store.register(c3, {
        handle: 'io-manager',
        description: 'Replacement IO manager. Contact me for IO issues.',
        takeover: true,
      });
      assert.equal(took.tookOverFrom, 'antigravity:11111111-1111-1111-1111-111111111111');
      assert.ok(took.takeoverNoticeId);
      assert.equal(took.transferredUnreadCount, 1);
      assert.deepEqual(took.transferredMessageIds, [preTakeoverMsg.messageId]);

      // Displaced session keeps its old last_seen_at and receives only the system takeover notice
      assert.equal(store.getSession('antigravity:11111111-1111-1111-1111-111111111111').lastSeenAt, originalLastSeen);
      const c1Inbox = store.readMessages(c1, { unreadOnly: true });
      assert.equal(c1Inbox.messages.length, 1);
      assert.equal(c1Inbox.messages[0].sender, 'system');

      // New owner receives the transferred unread message AND subsequent messages
      store.sendMessage(c2, { recipients: ['io-manager'], text: 'Hello after takeover' });
      const c3Inbox = store.readMessages(c3, { unreadOnly: true });
      assert.equal(c3Inbox.messages.length, 2);
      assert.equal(c3Inbox.messages[0].text, 'Hello before takeover');
      assert.notEqual(c3Inbox.messages[0].deliveryId, preTakeoverMsg.deliveries[0].deliveryId);
      assert.equal(c3Inbox.messages[1].text, 'Hello after takeover');
    } finally {
      store.close();
    }
  });

  it('supports manageSpace create/join/leave/list, rejects leaving general, rejects non-boolean flags, and enforces UTF-8 byte cap', () => {
    const store = makeStore();
    try {
      const a = { vendor: 'antigravity', nativeId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' };
      store.register(a, { handle: 'alpha', description: 'Manages alpha tests. Contact me for test cases.' });

      const created = store.manageSpace(a, { action: 'create', space: 'research', name: 'Research' });
      assert.equal(created.created, true);
      assert.equal(created.joined, true);

      const listed = store.manageSpace(a, { action: 'list' });
      assert.deepEqual(listed.joined, ['general', 'research']);

      const left = store.manageSpace(a, { action: 'leave', space: 'research' });
      assert.equal(left.joined, false);

      assert.throws(() => store.manageSpace(a, { action: 'leave', space: 'general' }), (err) => err.code === 'INVALID_ARGUMENT');
      assert.throws(() => store.readMessages(a, { unreadOnly: 'false' }), (err) => err.code === 'INVALID_ARGUMENT');
      assert.throws(() => store.listAgents(a, { includeUnnamed: 'true' }), (err) => err.code === 'INVALID_ARGUMENT');

      // 4-byte emoji repeated 20,000 times = 80,000 UTF-8 bytes > 65,536 byte cap
      const b = { vendor: 'opencode', nativeId: 'ses_b' };
      store.register(b, { handle: 'beta', description: 'Manages beta tests. Contact me for test cases.' });
      assert.throws(
        () => store.sendMessage(a, { recipients: ['beta'], text: '😀'.repeat(20_000) }),
        (err) => err.code === 'INVALID_ARGUMENT'
      );
    } finally {
      store.close();
    }
  });

  it('checks recipients on idempotency replay, preserves sent state on lease expiry, filters appDataDir, and expires stale pull deliveries after 6h', () => {
    const store = makeStore({ maxPullDeliveryAgeMs: 1000 });
    try {
      const a = { vendor: 'antigravity', nativeId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', meta: { appDataDir: '/home/k/.gemini/antigravity', recordsDir: '/home/k/.gemini/antigravity/brain/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' } };
      const cli = { vendor: 'antigravity', nativeId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', meta: { appDataDir: '/home/k/.gemini/antigravity-cli', recordsDir: '/home/k/.gemini/antigravity-cli/brain/bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb' } };
      const c = { vendor: 'opencode', nativeId: 'ses_c' };

      store.register(a, { handle: 'app-chat', description: 'Manages app chat. Contact me for app tests.' });
      store.register(cli, { handle: 'cli-chat', description: 'Manages CLI chat. Contact me for CLI tests.' });
      store.register(c, { handle: 'sender', description: 'Sends test messages. Contact me for pings.' });

      // Idempotency replay with different recipients must throw CONFLICT
      const m1 = store.sendMessage(c, { recipients: ['app-chat'], text: 'Hello', clientMessageId: 'idem-1' });
      assert.equal(m1.replayed, false);
      assert.throws(
        () => store.sendMessage(c, { recipients: ['cli-chat'], text: 'Hello', clientMessageId: 'idem-1' }),
        (err) => err.code === 'CONFLICT'
      );
      const m1Replay = store.sendMessage(c, { recipients: ['app-chat'], text: 'Hello', clientMessageId: 'idem-1' });
      assert.equal(m1Replay.replayed, true);
      assert.equal(m1Replay.messageId, m1.messageId);

      // Send a second message to cli-chat
      store.sendMessage(c, { recipients: ['cli-chat'], text: 'CLI msg' });

      // Desktop App sidecar filtering by appDataDir claims ONLY app-chat, never cli-chat
      const appClaim = store.claimDeliveries({
        routeKinds: ['pull-antigravity'],
        owner: 'app-sidecar',
        appDataDir: '/home/k/.gemini/antigravity',
        limit: 10,
      });
      assert.equal(appClaim.length, 1);
      assert.equal(appClaim[0].nativeId, a.nativeId);

      // Invalid nextRouteKind rejected
      assert.throws(
        () => store.completeLease(appClaim[0].deliveryId, appClaim[0].leaseId, { outcome: 'queued', nextRouteKind: 'bogus' }),
        (err) => err.code === 'INVALID_ARGUMENT'
      );

      // Mark appClaim as 'sent', re-claim with short lease, then expire lease -> must restore 'sent' (not 'queued')
      store.completeLease(appClaim[0].deliveryId, appClaim[0].leaseId, { outcome: 'sent', incrementAttempt: true });
      const sentClaim = store.claimDeliveries({
        routeKinds: ['pull-antigravity'],
        owner: 'app-sidecar',
        appDataDir: '/home/k/.gemini/antigravity',
        includeSent: true,
        leaseMs: 1000,
      });
      assert.equal(sentClaim.length, 1);
      assert.equal(sentClaim[0].previousState, 'sent');

      // Reclaim at now + 2000ms -> restores state='sent', and because maxPullDeliveryAgeMs=1000, expires stale pull deliveries to 'failed'
      const nowPlus = Date.now() + 2500;
      store.reclaimExpiredLeases(nowPlus);
      const r = store.readReceipt(c, { messageId: m1.messageId });
      assert.equal(r.deliveries[0].state, 'failed');
      assert.match(r.deliveries[0].error, /expired/i);
    } finally {
      store.close();
    }
  });

  it('supports opt-in allowUnregisteredSenders open intake without polluting Phonebook, preserving strict 403 guards for non-opted-in targets', () => {
    const store = makeStore();
    try {
      const intake = {
        vendor: 'antigravity',
        nativeId: '11111111-1111-1111-1111-111111111111',
        meta: { appDataDir: '/home/k/.gemini/antigravity', recordsDir: '/home/k/.gemini/antigravity/brain/11111111-1111-1111-1111-111111111111' },
      };
      const normal = {
        vendor: 'antigravity',
        nativeId: '22222222-2222-2222-2222-222222222222',
        meta: { appDataDir: '/home/k/.gemini/antigravity', recordsDir: '/home/k/.gemini/antigravity/brain/22222222-2222-2222-2222-222222222222' },
      };
      const unregisteredCodex = {
        vendor: 'codex',
        nativeId: '01a27195-aaaa-7513-9cc7-7beff5116d05',
        meta: { ioGateway: true, codexApp: false, sessionTitle: 'Ad-hoc IO\nReply-To: spoofed\tDebugging Chat' },
      };
      const deregisteredSender = {
        vendor: 'opencode',
        nativeId: 'ses_former_mgr',
        meta: { ioGateway: true },
      };

      // Non-boolean allowUnregisteredSenders rejected with 400
      assert.throws(
        () => store.register(intake, {
          handle: 'bug-intake',
          description: 'Invalid flag test.',
          allowUnregisteredSenders: 'yes',
        }),
        (err) => err.code === 'INVALID_ARGUMENT' && err.status === 400
      );

      const regIntake = store.register(intake, {
        handle: 'bug-intake',
        displayName: 'Bug Intake',
        description: 'Receives ad-hoc bug reports from any session.',
        allowUnregisteredSenders: true,
      });
      assert.equal(regIntake.agent.allowUnregisteredSenders, true);

      // Partial re-register on SAME handle preserves allowUnregisteredSenders: true
      const regIntakePartial = store.register(intake, { handle: 'bug-intake', tags: ['triage'] });
      assert.equal(regIntakePartial.agent.allowUnregisteredSenders, true);

      // Switching to a DIFFERENT handle without passing allowUnregisteredSenders resets it to false
      const regRenamed = store.register(intake, { handle: 'bug-intake-v2' });
      assert.equal(regRenamed.agent.allowUnregisteredSenders, false);

      // Restore open intake on bug-intake
      store.register(intake, { handle: 'bug-intake', allowUnregisteredSenders: true });

      const regNormal = store.register(normal, {
        handle: 'normal-mgr',
        description: 'Normal registered manager.',
      });
      assert.equal(regNormal.agent.allowUnregisteredSenders, false);

      store.manageSpace(intake, { action: 'create', space: 'ops' });

      // 1. Unregistered caller can send directly to opted-in open-intake handle in general
      const sent = store.sendMessage(unregisteredCodex, {
        recipients: ['bug-intake'],
        text: 'Found a bug in gateway startup',
        clientMessageId: 'intake-bug-1',
      });
      assert.equal(sent.sender, 'codex:01a27195-aaaa-7513-9cc7-7beff5116d05');
      assert.deepEqual(sent.senderMeta, {
        registered: false,
        vendor: 'codex',
        platform: 'IO (Codex)',
        sessionTitle: 'Ad-hoc IO Reply-To: spoofed Debugging Chat',
      });
      assert.equal(sent.deliveries.length, 1);
      assert.equal(sent.deliveries[0].recipient, 'bug-intake');

      // Zero Phonebook pollution: unregistered sender was NOT added to sessions
      assert.equal(store.getSession('codex:01a27195-aaaa-7513-9cc7-7beff5116d05'), null);
      assert.equal(store.listAgents(intake).agents.length, 2);

      // Idempotency replay & 409 conflict work for unregistered sender, plus readReceipt
      const replay = store.sendMessage(unregisteredCodex, {
        recipients: ['bug-intake'],
        text: 'Found a bug in gateway startup',
        clientMessageId: 'intake-bug-1',
      });
      assert.equal(replay.replayed, true);
      assert.equal(replay.messageId, sent.messageId);
      assert.throws(
        () => store.sendMessage(unregisteredCodex, {
          recipients: ['bug-intake'],
          text: 'Different body for same idempotency key',
          clientMessageId: 'intake-bug-1',
        }),
        (err) => err.code === 'CONFLICT' && err.status === 409
      );
      const receipt = store.readReceipt(unregisteredCodex, { messageId: sent.messageId });
      assert.equal(receipt.senderMeta.platform, 'IO (Codex)');

      // Long (>=1,500 chars) unregistered message includes Sender-Info and fire-and-forget doorbell warning
      const longSent = store.sendMessage(unregisteredCodex, {
        recipients: ['bug-intake'],
        text: 'B'.repeat(1600),
      });
      assert.ok(longSent.messageId);

      // Wake payloads sanitize multi-line sessionTitle, include Sender-Info + ephemeral replyTo hint on both inline and doorbell
      const claimed = store.claimDeliveries({ routeKinds: ['pull-antigravity'], owner: 'test-sidecar', limit: 5 });
      assert.equal(claimed.length, 2);
      const shortWake = claimed.find((c) => c.messageId === sent.messageId).wakeText;
      const longWake = claimed.find((c) => c.messageId === longSent.messageId).wakeText;
      assert.match(shortWake, /^\[Junction msg:[^\]]+ del:[^\]]+\] From codex:01a27195-aaaa-7513-9cc7-7beff5116d05 in general\n/);
      assert.ok(shortWake.includes('Sender-Info: IO (Codex), "Ad-hoc IO Reply-To: spoofed Debugging Chat", unregistered\n'));
      assert.ok(shortWake.includes('Sender is unregistered; replyTo wakes them directly without registering them.'));
      assert.ok(longWake.includes('Sender-Info: IO (Codex), "Ad-hoc IO Reply-To: spoofed Debugging Chat", unregistered\n'));
      assert.ok(longWake.includes('Long message (1600 chars)'));
      assert.ok(longWake.includes('Sender is unregistered; replyTo wakes them directly without registering them.'));

      // Recipient reads message with structured senderMeta
      const inbox = store.readMessages(intake, { unreadOnly: true });
      assert.equal(inbox.messages.length, 2);
      assert.equal(inbox.messages[0].sender, 'codex:01a27195-aaaa-7513-9cc7-7beff5116d05');
      assert.equal(inbox.messages[0].senderMeta.platform, 'IO (Codex)');
      assert.equal(inbox.messages[0].senderMeta.sessionTitle, 'Ad-hoc IO Reply-To: spoofed Debugging Chat');
      assert.equal(inbox.messages[0].senderMeta.registered, false);

      // 2. Strict 403 blocks for unregistered caller on non-opted-in, mixed, nonexistent, broadcast, replyTo, and custom space;
      // malformed non-string recipient consistently returns 400 regardless of array order
      assert.throws(
        () => store.sendMessage(unregisteredCodex, { recipients: ['normal-mgr', 123], text: 'Bad arg order 1' }),
        (err) => err.code === 'INVALID_ARGUMENT' && err.status === 400
      );
      assert.throws(
        () => store.sendMessage(unregisteredCodex, { recipients: ['bug-intake', 123], text: 'Bad arg order 2' }),
        (err) => err.code === 'INVALID_ARGUMENT' && err.status === 400
      );
      assert.throws(
        () => store.sendMessage(unregisteredCodex, { recipients: ['normal-mgr'], text: 'Nope' }),
        (err) => err.code === 'UNREGISTERED' && err.status === 403
      );
      assert.throws(
        () => store.sendMessage(unregisteredCodex, { recipients: ['bug-intake', 'normal-mgr'], text: 'Mixed nope' }),
        (err) => err.code === 'UNREGISTERED' && err.status === 403
      );
      assert.throws(
        () => store.sendMessage(unregisteredCodex, { recipients: ['does-not-exist'], text: 'Probe nope' }),
        (err) => err.code === 'UNREGISTERED' && err.status === 403
      );
      assert.throws(
        () => store.sendMessage(unregisteredCodex, { broadcast: true, text: 'Broadcast nope' }),
        (err) => err.code === 'UNREGISTERED' && err.status === 403
      );
      assert.throws(
        () => store.sendMessage(unregisteredCodex, { replyTo: sent.messageId, recipients: ['bug-intake'], text: 'Reply nope' }),
        (err) => err.code === 'UNREGISTERED' && err.status === 403
      );
      assert.throws(
        () => store.sendMessage(unregisteredCodex, { space: 'ops', recipients: ['bug-intake'], text: 'Space nope' }),
        (err) => err.code === 'UNREGISTERED' && err.status === 403
      );

      // 3. Deregistered sender can still reach open-intake handle (with deregistered ephemeral-reply footer), while non-opted-in returns 403 DEREGISTERED
      store.register(deregisteredSender, { handle: 'old-mgr', description: 'Former manager.', allowUnregisteredSenders: true });
      store.unregister(deregisteredSender);
      const fromDereg = store.sendMessage(deregisteredSender, { recipients: ['bug-intake'], text: 'Post-unregister bug' });
      assert.equal(fromDereg.senderMeta.senderStatus, 'deregistered');
      assert.equal(fromDereg.senderMeta.lastHandle, 'old-mgr');
      const deregClaim = store.claimDeliveries({ routeKinds: ['pull-antigravity'], owner: 'test-sidecar', limit: 5 });
      assert.ok(deregClaim[0].wakeText.includes('Sender is deregistered; replyTo wakes them directly without registering them.'));
      // Manager can replyTo the deregistered sender without reviving its tombstone
      const replyToDereg = store.sendMessage(intake, { replyTo: fromDereg.messageId, text: 'Fixed, thanks!' });
      assert.equal(replyToDereg.deliveries[0].recipientSessionKey, 'opencode:ses_former_mgr');
      assert.equal(replyToDereg.deliveries[0].routeKind, 'push-io-or-opencode');
      assert.equal(store.getSession('opencode:ses_former_mgr').status, 'deregistered');
      assert.throws(
        () => store.sendMessage(deregisteredSender, { recipients: ['normal-mgr'], text: 'Blocked' }),
        (err) => err.code === 'DEREGISTERED' && err.status === 403
      );
      // Re-registering after unregister starts with allowUnregisteredSenders: false
      const reRegAfterUnreg = store.register(deregisteredSender, { handle: 'old-mgr', description: 'Back again.' });
      assert.equal(reRegAfterUnreg.agent.allowUnregisteredSenders, false);

      // 4. Explicit toggle off on same session blocks unregistered senders immediately
      const toggledOff = store.register(intake, { handle: 'bug-intake', allowUnregisteredSenders: false });
      assert.equal(toggledOff.agent.allowUnregisteredSenders, false);
      assert.throws(
        () => store.sendMessage(unregisteredCodex, { recipients: ['bug-intake'], text: 'Blocked after toggle off' }),
        (err) => err.code === 'UNREGISTERED' && err.status === 403
      );

      // 5. Re-enable, then verify takeover does NOT inherit allowUnregisteredSenders AND displaced sender is labeled 'displaced'
      store.register(intake, { handle: 'bug-intake', allowUnregisteredSenders: true });
      const replacement = { vendor: 'opencode', nativeId: 'ses_replacement' };
      const took = store.register(replacement, {
        handle: 'bug-intake',
        description: 'Replacement owner without open intake.',
        takeover: true,
      });
      assert.equal(took.agent.allowUnregisteredSenders, false);
      assert.throws(
        () => store.sendMessage(unregisteredCodex, { recipients: ['bug-intake'], text: 'Blocked after takeover' }),
        (err) => err.code === 'UNREGISTERED' && err.status === 403
      );

      // Displaced sender (intake) sending to an open-intake handle (replacement after opting in) gets senderStatus: 'displaced'
      store.register(replacement, { handle: 'bug-intake', allowUnregisteredSenders: true });
      const fromDisplaced = store.sendMessage(intake, { recipients: ['bug-intake'], text: 'Report from displaced session' });
      assert.equal(fromDisplaced.senderMeta.senderStatus, 'displaced');
      assert.equal(fromDisplaced.senderMeta.lastHandle, 'bug-intake');
      const dispClaim = store.claimDeliveries({ routeKinds: ['push-io-or-opencode'], owner: 'test-push', limit: 5 });
      const dispWake = dispClaim.find((c) => c.messageId === fromDisplaced.messageId).wakeText;
      assert.ok(dispWake.includes('displaced, formerly bug-intake'));
      assert.ok(dispWake.includes('Sender has no active handle (displaced); replyTo wakes them directly without registering them.'));

      // 6. Ephemeral replyTo wake back to unregistered senders across vendors without Phonebook pollution
      // Random unregistered caller with no deliveries still gets 403 on read_messages and ack_message
      const bystander = { vendor: 'codex', nativeId: '99999999-9999-7513-9cc7-7beff5116d05', meta: { ioGateway: false, codexApp: false } };
      assert.throws(() => store.readMessages(bystander, {}), (err) => err.code === 'UNREGISTERED' && err.status === 403);
      assert.throws(() => store.ackMessage(bystander, { messageId: sent.messageId }), (err) => err.code === 'UNREGISTERED' && err.status === 403);

      // Unsolicited direct message from manager to unregistered sessionKey (without replyTo) stays 404
      assert.throws(
        () => store.sendMessage(replacement, { recipients: ['codex:99999999-9999-7513-9cc7-7beff5116d05'], text: 'Unsolicited' }),
        (err) => err.code === 'NOT_FOUND' && err.status === 404
      );

      // Standalone Codex CLI unregistered sender reports to bug-intake -> manager replies via replyTo -> routed via push-codex-cli
      const codexCliSender = {
        vendor: 'codex',
        nativeId: '01a285a3-1a5d-7071-8ec1-005fbe7b8792',
        meta: { ioGateway: false, codexApp: false },
      };
      const codexReport = store.sendMessage(codexCliSender, {
        recipients: ['bug-intake'],
        text: 'Request: checkpoint-guard false positive',
      });
      assert.equal(store.getSession('codex:01a285a3-1a5d-7071-8ec1-005fbe7b8792'), null);
      const mgrReply = store.sendMessage(replacement, {
        replyTo: codexReport.messageId,
        text: 'Fixed and deployed checkpoint-guard; retry now!',
      });
      assert.equal(mgrReply.deliveries.length, 1);
      assert.equal(mgrReply.deliveries[0].recipientSessionKey, 'codex:01a285a3-1a5d-7071-8ec1-005fbe7b8792');
      assert.equal(mgrReply.deliveries[0].routeKind, 'push-codex-cli');
      assert.equal(store.getSession('codex:01a285a3-1a5d-7071-8ec1-005fbe7b8792'), null);

      const codexClaimed = store.claimDeliveries({ routeKinds: ['push-codex-cli'], owner: 'test-push', limit: 5 });
      assert.equal(codexClaimed.length, 1);
      assert.equal(codexClaimed[0].nativeId, '01a285a3-1a5d-7071-8ec1-005fbe7b8792');
      assert.equal(codexClaimed[0].replyTo, codexReport.messageId);
      assert.ok(codexClaimed[0].wakeText.includes('Fixed and deployed checkpoint-guard'));

      // Unregistered Codex CLI sender can read_messages, ack_message, and follow-up replyTo the manager's reply
      const codexInbox = store.readMessages(codexCliSender, { unreadOnly: true });
      assert.equal(codexInbox.messages.length, 1);
      assert.equal(codexInbox.messages[0].messageId, mgrReply.messageId);
      const codexAck = store.ackMessage(codexCliSender, { messageId: mgrReply.messageId });
      assert.equal(codexAck.acknowledged[0].state, 'acknowledged');
      const codexFollowUp = store.sendMessage(codexCliSender, {
        replyTo: mgrReply.messageId,
        text: 'Confirmed working, thanks!',
      });
      assert.equal(codexFollowUp.replyTo, mgrReply.messageId);
      assert.equal(codexFollowUp.deliveries[0].recipient, 'bug-intake');
      assert.equal(store.getSession('codex:01a285a3-1a5d-7071-8ec1-005fbe7b8792'), null);

      // Unregistered Antigravity Desktop sender preserves appDataDir + recordsDir in delivery recipient_meta_json
      const agyDesktopSender = {
        vendor: 'antigravity',
        nativeId: '33333333-3333-3333-3333-333333333333',
        meta: {
          appDataDir: '/home/k/.gemini/antigravity',
          recordsDir: '/home/k/.gemini/antigravity/brain/33333333-3333-3333-3333-333333333333',
          ioGateway: false,
        },
      };
      const agyReport = store.sendMessage(agyDesktopSender, {
        recipients: ['bug-intake'],
        text: 'Guard blocked my command',
      });
      const agyReply = store.sendMessage(replacement, {
        replyTo: agyReport.messageId,
        text: 'All clear on Antigravity Desktop!',
      });
      assert.equal(agyReply.deliveries[0].routeKind, 'pull-antigravity');
      const agyWrongDir = store.claimDeliveries({
        routeKinds: ['pull-antigravity'],
        owner: 'other-sidecar',
        appDataDir: '/home/k/.gemini/antigravity-cli',
        limit: 5,
      });
      assert.equal(agyWrongDir.length, 0);
      const agyRightDir = store.claimDeliveries({
        routeKinds: ['pull-antigravity'],
        owner: 'desktop-sidecar',
        appDataDir: '/home/k/.gemini/antigravity',
        limit: 5,
      });
      const agyReplyDelivery = agyRightDir.find((d) => d.messageId === agyReply.messageId);
      assert.ok(agyReplyDelivery);
      assert.equal(agyReplyDelivery.nativeId, '33333333-3333-3333-3333-333333333333');
      assert.equal(agyReplyDelivery.meta.recordsDir, '/home/k/.gemini/antigravity/brain/33333333-3333-3333-3333-333333333333');

      // Pre-migration historical Codex CLI message (sender_route_meta_json IS NULL) infers push-codex-cli from sender_meta_json.platform
      store.db.prepare('UPDATE messages SET sender_route_meta_json = NULL WHERE id = ?').run(codexReport.messageId);
      const historicalReply = store.sendMessage(replacement, {
        replyTo: codexReport.messageId,
        text: 'Second reply after migration',
      });
      assert.equal(historicalReply.deliveries[0].routeKind, 'push-codex-cli');

      // Pre-migration Antigravity Desktop message without recordsDir fails cleanly with 404 instead of queuing an undeliverable row
      store.db.prepare('UPDATE messages SET sender_route_meta_json = NULL WHERE id = ?').run(agyReport.messageId);
      assert.throws(
        () => store.sendMessage(replacement, { replyTo: agyReport.messageId, text: 'No recordsDir' }),
        (err) => err.code === 'NOT_FOUND' && err.status === 404
      );

      // Manager cannot smuggle an unrelated unregistered sessionKey alongside replyTo
      assert.throws(
        () => store.sendMessage(replacement, {
          replyTo: codexReport.messageId,
          recipients: ['codex:99999999-9999-7513-9cc7-7beff5116d05'],
          text: 'Smuggled target',
        }),
        (err) => err.code === 'NOT_FOUND' && err.status === 404
      );

      // If open-intake manager disables allowUnregisteredSenders, unregistered sender can no longer replyTo in thread
      store.register(replacement, { handle: 'bug-intake', allowUnregisteredSenders: false });
      assert.throws(
        () => store.sendMessage(codexCliSender, { replyTo: mgrReply.messageId, text: 'Blocked after opt-out' }),
        (err) => err.code === 'UNREGISTERED' && err.status === 403
      );
    } finally {
      store.close();
    }
  });

  it('supports silent/no-wake delivery (per-message wake, space defaultWake, dormant silent broadcast, deferred parking, and takeover/rebind preservation)', () => {
    const store = makeStore();
    try {
      const sender = {
        vendor: 'antigravity',
        nativeId: '11111111-1111-1111-1111-111111111111',
        meta: { ioGateway: true },
      };
      const ioDormant = {
        vendor: 'claude-code',
        nativeId: '22222222-2222-2222-2222-222222222222',
        meta: { ioGateway: true },
      };
      const desktopPeer = {
        vendor: 'antigravity',
        nativeId: '33333333-3333-3333-3333-333333333333',
        meta: { appDataDir: '/home/k/.gemini/antigravity', recordsDir: '/home/k/.gemini/antigravity/brain/33333333-3333-3333-3333-333333333333' },
      };
      const offlinePeer = {
        vendor: 'codex',
        nativeId: '44444444-4444-4444-4444-444444444444',
        meta: { ioGateway: false, codexApp: false },
      };
      const outsider = { vendor: 'opencode', nativeId: 'ses_outsider_silent' };

      store.register(sender, { handle: 'sender-mgr', description: 'Sender.' });
      store.register(ioDormant, { handle: 'dormant-io', description: 'Dormant IO standing agent.' });
      store.register(desktopPeer, { handle: 'desktop-peer', description: 'Antigravity Desktop peer.' });
      store.register(offlinePeer, { handle: 'offline-peer', description: 'Offline peer.' });
      store.register(outsider, { handle: 'outsider-mgr', description: 'Not in absorbers.' });

      // Cannot set defaultWake: false on general
      assert.throws(
        () => store.manageSpace(sender, { action: 'update', space: 'general', defaultWake: false }),
        (err) => err.code === 'INVALID_ARGUMENT' && err.status === 400
      );
      assert.throws(
        () => store.manageSpace(sender, { action: 'list', defaultWake: false }),
        (err) => err.code === 'INVALID_ARGUMENT' && err.status === 400
      );

      // Create silent-by-default space 'absorbers'
      const created = store.manageSpace(sender, { action: 'create', space: 'absorbers', name: 'STTC Absorbers', defaultWake: false });
      assert.equal(created.defaultWake, false);
      assert.equal(created.created, true);

      store.manageSpace(ioDormant, { action: 'join', space: 'absorbers' });
      store.manageSpace(desktopPeer, { action: 'join', space: 'absorbers' });
      store.manageSpace(offlinePeer, { action: 'join', space: 'absorbers' });

      // Non-member cannot update space
      assert.throws(
        () => store.manageSpace(outsider, { action: 'update', space: 'absorbers', defaultWake: true }),
        (err) => err.code === 'FORBIDDEN' && err.status === 403
      );

      // Member can toggle defaultWake via update, then restore false
      const toggled = store.manageSpace(sender, { action: 'update', space: 'absorbers', defaultWake: true });
      assert.equal(toggled.defaultWake, true);
      const restored = store.manageSpace(sender, { action: 'update', space: 'absorbers', defaultWake: false });
      assert.equal(restored.defaultWake, false);
      const spaces = store.listSpaces();
      assert.equal(spaces.find((s) => s.id === 'general').defaultWake, true);
      assert.equal(spaces.find((s) => s.id === 'absorbers').defaultWake, false);

      // Mark ioDormant dormant and offlinePeer offline
      store.db.prepare("UPDATE sessions SET status = 'dormant' WHERE handle = 'dormant-io'").run();
      store.db.prepare("UPDATE sessions SET status = 'offline' WHERE handle = 'offline-peer'").run();

      // Silent broadcast (inherits absorbers defaultWake: false) reaches active + dormant (skips offline)
      const silentBroadcast = store.sendMessage(sender, {
        space: 'absorbers',
        broadcast: true,
        text: 'Routine absorbers update',
        clientMessageId: 'abs-note-1',
      });
      assert.equal(silentBroadcast.wake, false);
      const byRecip = Object.fromEntries(silentBroadcast.deliveries.map((d) => [d.recipient, d]));
      assert.deepEqual(Object.keys(byRecip).sort(), ['desktop-peer', 'dormant-io']);

      // IO-capable dormant recipient is queued for PushDispatcher silent handoff; non-IO Desktop recipient is parked 'deferred'
      assert.equal(byRecip['dormant-io'].state, 'queued');
      assert.equal(byRecip['dormant-io'].wake, false);
      assert.equal(byRecip['desktop-peer'].state, 'deferred');
      assert.equal(byRecip['desktop-peer'].wake, false);
      assert.equal(byRecip['desktop-peer'].deferred, true);

      // Idempotency rejects changing wake on the same clientMessageId
      assert.throws(
        () => store.sendMessage(sender, {
          space: 'absorbers',
          broadcast: true,
          wake: true,
          text: 'Routine absorbers update',
          clientMessageId: 'abs-note-1',
        }),
        (err) => err.code === 'CONFLICT' && err.status === 409
      );

      // Pull workers NEVER claim deferred silent deliveries, and 6h expiry NEVER fails them
      assert.equal(store.claimDeliveries({ routeKinds: ['pull-antigravity'], owner: 'sidecar', limit: 10 }).length, 0);
      const tenHoursAgo = new Date(Date.now() - 10 * 60 * 60 * 1000).toISOString();
      store.db.prepare('UPDATE deliveries SET created_at = ? WHERE id = ?').run(tenHoursAgo, byRecip['desktop-peer'].deliveryId);
      assert.equal(store.expireStaleDeliveries(Date.now()), 0);
      assert.equal(store.readReceipt(sender, { messageId: silentBroadcast.messageId }).deliveries.find((d) => d.recipient === 'desktop-peer').state, 'deferred');

      // Deferred silent delivery is readable via read_messages (with wake: false) and ackable
      const desktopInbox = store.readMessages(desktopPeer, { unreadOnly: true });
      assert.equal(desktopInbox.messages.length, 1);
      assert.equal(desktopInbox.messages[0].wake, false);
      assert.equal(desktopInbox.messages[0].state, 'deferred');
      const batch = store.getReceiptsBatch([silentBroadcast.messageId]);
      assert.equal(batch.receipts[silentBroadcast.messageId].wake, false);
      assert.equal(batch.receipts[silentBroadcast.messageId].deliveries.find((d) => d.recipient === 'desktop-peer').deferred, true);
      store.ackMessage(desktopPeer, { messageId: silentBroadcast.messageId });
      assert.equal(store.getReceiptsBatch([silentBroadcast.messageId]).receipts[silentBroadcast.messageId].deliveries.find((d) => d.recipient === 'desktop-peer').deferred, false);

      // Explicit wake: true overrides silent space default and targets ONLY active members on broadcast (skips dormant-io)
      const urgentBroadcast = store.sendMessage(sender, {
        space: 'absorbers',
        broadcast: true,
        wake: true,
        text: 'Urgent absorbers alert!',
      });
      assert.equal(urgentBroadcast.wake, true);
      assert.deepEqual(urgentBroadcast.deliveries.map((d) => d.recipient), ['desktop-peer']);
      assert.equal(urgentBroadcast.deliveries[0].state, 'queued');

      // Claiming silent IO delivery formats wakeText with silent footer and wake: false
      const ioClaimed = store.claimDeliveries({ routeKinds: ['push-io-claude'], owner: 'dispatcher', limit: 5 });
      assert.equal(ioClaimed.length, 1);
      assert.equal(ioClaimed[0].wake, false);
      assert.ok(ioClaimed[0].wakeText.includes('Silent note (no wake) — '));

      // Takeover onto a non-IO session preserves wake: false and parks transferred silent delivery as 'deferred' (no wake!)
      store.completeLease(ioClaimed[0].deliveryId, ioClaimed[0].leaseId, { outcome: 'deferred', error: 'Test parked' });
      const nonIoReplacement = {
        vendor: 'antigravity',
        nativeId: '55555555-5555-5555-5555-555555555555',
        meta: { appDataDir: '/home/k/.gemini/antigravity', recordsDir: '/home/k/.gemini/antigravity/brain/55555555-5555-5555-5555-555555555555' },
      };
      const took = store.register(nonIoReplacement, {
        handle: 'dormant-io',
        description: 'Replacement on Desktop.',
      });
      assert.equal(took.transferredUnreadCount, 1);
      const afterTakeover = store.readReceipt(sender, { messageId: silentBroadcast.messageId })
        .deliveries.find((d) => d.recipient === 'dormant-io');
      assert.equal(afterTakeover.wake, false);
      assert.equal(afterTakeover.state, 'deferred');

      // Rebinding a silent queued delivery onto a non-IO route parks it as 'deferred' instead of waking
      const directSilent = store.sendMessage(sender, { recipients: ['sender-mgr'], wake: false, text: 'Self silent note' });
      const nonIoTarget = { vendor: 'codex', nativeId: '66666666-6666-6666-6666-666666666666', meta: { ioGateway: false, codexApp: false } };
      const rebound = store.rebindSession({
        fromSessionKey: `antigravity:${sender.nativeId}`,
        to: nonIoTarget,
      });
      assert.equal(rebound.rebound, true);
      assert.equal(rebound.requeuedDeliveries, 0);
      assert.equal(store.readReceipt(nonIoTarget, { messageId: directSilent.messageId }).deliveries[0].state, 'deferred');
    } finally {
      store.close();
    }
  });

  it('reroutes stale queued pull deliveries on IO route upgrade and warns when waking Antigravity CLI pull-only recipients', () => {
    const store = makeStore();
    try {
      const sender = { vendor: 'claude-code', nativeId: '11111111-1111-1111-1111-111111111111', meta: { ioGateway: true } };
      const agyCliId = '22222222-2222-2222-2222-222222222222';
      const agyDesktopId = '33333333-3333-3333-3333-333333333333';
      const cliTarget = {
        vendor: 'antigravity',
        nativeId: agyCliId,
        meta: {
          ioGateway: false,
          appDataDir: '/home/k/.gemini/antigravity-cli',
          recordsDir: `/home/k/.gemini/antigravity-cli/brain/${agyCliId}`,
        },
      };
      const desktopTarget = {
        vendor: 'antigravity',
        nativeId: agyDesktopId,
        meta: {
          ioGateway: false,
          appDataDir: '/home/k/.gemini/antigravity',
          recordsDir: `/home/k/.gemini/antigravity/brain/${agyDesktopId}`,
        },
      };

      store.register(sender, { handle: 'coordinator', description: 'Coordinates advisors.' });
      store.register(cliTarget, { handle: 'advisor-cli', description: 'Mislabeled Antigravity CLI advisor.' });
      store.register(desktopTarget, { handle: 'advisor-desktop', description: 'Antigravity Desktop advisor.' });

      // Waking send to Antigravity CLI emits an explicit warning; Desktop send emits no warning; silent send emits no warning
      const cliSent = store.sendMessage(sender, { recipients: ['advisor-cli'], text: 'Wake check!' });
      assert.equal(cliSent.deliveries[0].routeKind, 'pull-antigravity');
      assert.equal(cliSent.warnings?.length, 1);
      assert.match(cliSent.warnings[0], /advisor-cli.*Antigravity CLI/i);

      const desktopSent = store.sendMessage(sender, { recipients: ['advisor-desktop'], text: 'Desktop wake' });
      assert.equal(desktopSent.warnings, undefined);

      const silentCli = store.sendMessage(sender, { recipients: ['advisor-cli'], wake: false, text: 'Silent note' });
      assert.equal(silentCli.warnings, undefined);
      assert.equal(silentCli.deliveries[0].state, 'deferred');

      // Upgrading advisor-cli to IO (Antigravity) via syncCallerMeta atomically reroutes the queued pull-antigravity delivery
      // to push-io-antigravity (while keeping the already-deferred silent delivery deferred!)
      let changeCount = 0;
      store.events.on('change', () => { changeCount += 1; });
      store.syncCallerMeta({
        vendor: 'antigravity',
        nativeId: agyCliId,
        meta: {
          ioGateway: true,
          ioChatId: 'io-chat-advisor-cli',
          appDataDir: '/home/k/.gemini/antigravity-cli',
          recordsDir: `/home/k/.gemini/antigravity-cli/brain/${agyCliId}`,
        },
      });
      assert.ok(changeCount >= 1);
      assert.equal(store.readReceipt(sender, { messageId: cliSent.messageId }).deliveries[0].routeKind, 'push-io-antigravity');
      assert.equal(store.readReceipt(sender, { messageId: silentCli.messageId }).deliveries[0].state, 'deferred');

      // A PushDispatcher 404 fallback (attempt >= 1, route_kind = 'pull-antigravity') is NOT bounced back on subsequent IO syncCallerMeta
      store.db.prepare("UPDATE deliveries SET route_kind = 'pull-antigravity', attempt = 1 WHERE message_id = ?").run(cliSent.messageId);
      store.syncCallerMeta({
        vendor: 'antigravity',
        nativeId: agyCliId,
        meta: { ioGateway: true, ioChatId: 'io-chat-advisor-cli' },
      });
      assert.equal(store.readReceipt(sender, { messageId: cliSent.messageId }).deliveries[0].routeKind, 'pull-antigravity');
    } finally {
      store.close();
    }
  });
});
