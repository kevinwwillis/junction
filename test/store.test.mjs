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
});
