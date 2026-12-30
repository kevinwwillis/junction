import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { WebSocketServer } from 'ws';
import { JunctionStore } from '../src/store.mjs';
import { createJunctionHttpServer } from '../src/http.mjs';
import { PushDispatcher } from '../src/push-dispatcher.mjs';

const cleanups = [];
afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()();
  }
});

async function startServer() {
  const dir = mkdtempSync(join(tmpdir(), 'junction-team-board-'));
  const store = new JunctionStore(join(dir, 'junction.db'));
  const token = 'team-board-token-0123456789abcdef';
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
  return { dir, baseUrl, token, store, authHeaders: { authorization: `Bearer ${token}` } };
}

describe('Standing Team Board on Junction (TASK-057 / IO TASK-1786.02 & .04)', () => {
  it('manages IO team spaces, numbered posts, human Kevin posting, replyToSeq, zero-mention notes, and MCP space history', async () => {
    const { baseUrl, authHeaders, store } = await startServer();
    const jsonHeaders = { 'content-type': 'application/json', ...authHeaders };
    const rpc = (method, caller, args) => fetch(`${baseUrl}/api/rpc`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ method, caller, args }),
    });

    const lead = { vendor: 'antigravity', nativeId: '11111111-1111-4111-8111-111111111111', meta: { ioGateway: true, ioChatId: 'chat-pc-lead' } };
    const backups = { vendor: 'claude-code', nativeId: '22222222-2222-4222-8222-222222222222', meta: { ioGateway: true, ioChatId: 'chat-pc-backups' } };
    const outsider = { vendor: 'codex', nativeId: '33333333-3333-4333-8333-333333333333', meta: { ioGateway: true, ioChatId: 'chat-outside' } };

    await rpc('register', lead, { handle: 'pc-lead', displayName: 'PC Lead', description: 'Leads PC Management.' });
    await rpc('register', backups, { handle: 'pc-backups', displayName: 'PC Backups', description: 'Owns backups.' });
    await rpc('register', outsider, { handle: 'outside-agent', description: 'Outside agent.' });

    // Unopened seat provisioned via ioChatId only
    await fetch(`${baseUrl}/api/sessions/provision`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        ioChatId: 'chat-pc-guidance',
        handle: 'pc-guidance',
        displayName: 'PC Guidance',
        description: 'Guidance on PC Management.',
        teamRunId: 'run-pc',
        workerId: 'w-guidance',
      }),
    });

    // Sync IO-managed team space (mixing sessionKey, ioChatId, handle, and an unresolved entry)
    const syncRes = await fetch(`${baseUrl}/api/spaces/team-pc/members`, {
      method: 'PUT',
      headers: jsonHeaders,
      body: JSON.stringify({
        name: 'PC Management',
        teamRunId: 'run-pc',
        isPrivate: false,
        defaultWake: true,
        members: [
          `antigravity:${lead.nativeId}`,
          { ioChatId: 'chat-pc-backups' },
          { ioChatId: 'chat-pc-guidance' },
          'nonexistent-chat-id',
        ],
      }),
    });
    assert.equal(syncRes.status, 200);
    const syncBody = await syncRes.json();
    assert.equal(syncBody.space.kind, 'team');
    assert.equal(syncBody.space.managedBy, 'io');
    assert.equal(syncBody.space.teamRunId, 'run-pc');
    assert.equal(syncBody.memberCount, 3);
    assert.equal(syncBody.added, 3);
    assert.deepEqual(syncBody.unresolved, ['nonexistent-chat-id']);

    // Manual MCP manage_space join/leave/update/create on IO-managed team space is rejected 403
    assert.equal((await rpc('manage_space', outsider, { action: 'join', space: 'team-pc' })).status, 403);
    assert.equal((await rpc('manage_space', outsider, { action: 'create', space: 'team-pc' })).status, 403);
    assert.equal((await rpc('manage_space', lead, { action: 'leave', space: 'team-pc' })).status, 403);
    assert.equal((await rpc('manage_space', lead, { action: 'update', space: 'team-pc', name: 'Hacked' })).status, 403);

    // #1: Zero-mention note by pc-lead (recipients: [], 0 deliveries, visible to whole team)
    const post1Res = await rpc('send_message', lead, {
      space: 'team-pc',
      recipients: [],
      text: 'Weekly status: all disks healthy.',
    });
    assert.equal(post1Res.status, 200);
    const post1 = await post1Res.json();
    assert.equal(post1.seq, 1);
    assert.equal(post1.deliveries.length, 0);

    // #2: Kevin posts via loopback human endpoint replying to #1, waking pc-guidance with steer delivery
    const post2Res = await fetch(`${baseUrl}/api/spaces/team-pc/messages`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        sender: { kind: 'human', handle: 'kevin', displayName: 'Kevin' },
        text: '@guidance please review the backup policy rule.',
        recipients: ['pc-guidance'],
        replyToSeq: 1,
        delivery: 'steer',
        clientMessageId: 'ui-msg-2',
      }),
    });
    assert.equal(post2Res.status, 200);
    const post2 = await post2Res.json();
    assert.equal(post2.seq, 2);
    assert.equal(post2.replyToSeq, 1);
    assert.equal(post2.replyTo, post1.messageId);
    assert.equal(post2.sender, 'kevin');
    assert.equal(post2.senderKind, 'human');
    assert.equal(post2.senderDisplayName, 'Kevin');
    assert.equal(post2.delivery, 'steer');
    assert.equal(post2.deliveries.length, 1);
    assert.equal(post2.deliveries[0].recipient, 'pc-guidance');
    assert.equal(post2.deliveries[0].routeKind, 'push-io-chat');

    // Idempotent replay succeeds; changed payload conflicts 409
    const post2Replay = await (await fetch(`${baseUrl}/api/spaces/team-pc/messages`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        sender: { kind: 'human', handle: 'kevin', displayName: 'Kevin' },
        text: '@guidance please review the backup policy rule.',
        recipients: ['pc-guidance'],
        replyToSeq: 1,
        delivery: 'steer',
        clientMessageId: 'ui-msg-2',
      }),
    })).json();
    assert.equal(post2Replay.replayed, true);
    assert.equal(post2Replay.seq, 2);
    assert.equal((await fetch(`${baseUrl}/api/spaces/team-pc/messages`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        sender: { kind: 'human', handle: 'kevin' },
        text: 'Different text',
        recipients: ['pc-guidance'],
        replyToSeq: 1,
        delivery: 'steer',
        clientMessageId: 'ui-msg-2',
      }),
    })).status, 409);

    // #3: pc-backups (who was NOT a recipient of #2) replies to Kevin's #2 without explicit recipients
    const post3Res = await rpc('send_message', backups, {
      replyTo: post2.messageId,
      text: 'Added backup retention note for Kevin.',
    });
    assert.equal(post3Res.status, 200);
    const post3 = await post3Res.json();
    assert.equal(post3.seq, 3);
    assert.equal(post3.replyToSeq, 2);
    assert.equal(post3.space, 'team-pc');
    assert.equal(post3.deliveries.length, 0);

    // MCP read_messages(scope: 'space') lets pc-backups read all 3 numbered posts
    const spaceReadRes = await rpc('read_messages', backups, { space: 'team-pc', scope: 'space', afterSeq: 0, limit: 10 });
    assert.equal(spaceReadRes.status, 200);
    const spaceRead = await spaceReadRes.json();
    assert.equal(spaceRead.scope, 'space');
    assert.deepEqual(spaceRead.messages.map((m) => m.seq), [1, 2, 3]);
    assert.equal(spaceRead.messages[1].replyToSeq, 1);
    assert.equal(spaceRead.messages[2].replyToSeq, 2);
    assert.equal(spaceRead.messages[1].senderKind, 'human');

    // Non-member outsider cannot read team-pc space history
    assert.equal((await rpc('read_messages', outsider, { space: 'team-pc', scope: 'space' })).status, 403);

    // Loopback GET /api/spaces/team-pc/messages pagination (beforeSeq, afterSeq, limit, hasMore)
    const page1 = await (await fetch(`${baseUrl}/api/spaces/team-pc/messages?limit=2`, { headers: authHeaders })).json();
    assert.deepEqual(page1.messages.map((m) => m.seq), [2, 3]);
    assert.equal(page1.hasMore, true);
    const pageOlder = await (await fetch(`${baseUrl}/api/spaces/team-pc/messages?beforeSeq=2&limit=2`, { headers: authHeaders })).json();
    assert.deepEqual(pageOlder.messages.map((m) => m.seq), [1]);
    assert.equal(pageOlder.hasMore, false);
    const pageNewer = await (await fetch(`${baseUrl}/api/spaces/team-pc/messages?afterSeq=1&limit=10`, { headers: authHeaders })).json();
    assert.deepEqual(pageNewer.messages.map((m) => m.seq), [2, 3]);
    assert.equal(pageNewer.hasMore, false);

    // Confirm zero internal filesystem paths in Board delivery summaries
    assert.equal(store.getSpaceMessages('team-pc').messages[1].deliveries[0].evidence, undefined);
  });

  it('enforces dual pause/hold, PushDispatcher team meta + {held:true} + wakeDisposition, and SSE live events', async () => {
    const { dir, baseUrl, authHeaders, store } = await startServer();
    const jsonHeaders = { 'content-type': 'application/json', ...authHeaders };

    const lead = { vendor: 'antigravity', nativeId: 'aaaaaaaa-1111-4111-8111-111111111111', meta: { ioGateway: true, ioChatId: 'chat-l' } };
    const member = { vendor: 'claude-code', nativeId: 'bbbbbbbb-2222-4222-8222-222222222222', meta: { ioGateway: true, ioChatId: 'chat-m' } };
    store.register(lead, { handle: 'team-lead', description: 'Lead.' });
    store.register(member, { handle: 'team-worker', description: 'Worker.' });
    store.syncSpaceMembers('team-ops', {
      name: 'Ops Team',
      teamRunId: 'run-ops',
      members: [`antigravity:${lead.nativeId}`, `claude-code:${member.nativeId}`],
    });

    // Connect loopback SSE client filtered to team-ops
    const sseAbort = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/events?spaces=team-ops`, {
      headers: authHeaders,
      signal: sseAbort.signal,
    });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get('content-type') || '', /text\/event-stream/);
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    const receivedEvents = [];
    let sseBuf = '';
    const pumpSse = (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          sseBuf += decoder.decode(value, { stream: true });
          const chunks = sseBuf.split('\n\n');
          sseBuf = chunks.pop() || '';
          for (const chunk of chunks) {
            const dataLine = chunk.split('\n').find((l) => l.startsWith('data: '));
            if (dataLine) receivedEvents.push(JSON.parse(dataLine.slice(6)));
          }
        }
      } catch { /* aborted */ }
    })();
    cleanups.push(async () => {
      sseAbort.abort();
      await pumpSse.catch(() => {});
    });

    // Mock IO Gateway Unix socket
    const sockPath = join(dir, 'notify.sock');
    const notifyFrames = [];
    let forceHeld = false;
    const wsServer = createServer();
    const wss = new WebSocketServer({ server: wsServer });
    wss.on('connection', (ws) => {
      ws.on('message', (buf) => {
        const msg = JSON.parse(buf.toString('utf8'));
        notifyFrames.push(msg);
        if (forceHeld) {
          ws.send(JSON.stringify({ id: msg.id, result: { held: true, reason: 'team_paused', wakeDisposition: 'held' } }));
          return;
        }
        ws.send(JSON.stringify({ id: msg.id, result: { inputSeq: notifyFrames.length, wakeDisposition: 'woken' } }));
      });
    });
    await new Promise((resolve) => wsServer.listen(sockPath, resolve));
    cleanups.push(async () => {
      wss.close();
      await new Promise((resolve) => wsServer.close(resolve));
    });

    const dispatcher = new PushDispatcher(store, { ioGateways: [{ socketPath: sockPath }] });

    // 1. Pause team-ops -> post is stored with #1 and delivery is 'held' (PushDispatcher does not send)
    const pauseRes = await fetch(`${baseUrl}/api/spaces/team-ops/state`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ paused: true, reason: 'Kevin paused team' }),
    });
    assert.equal(pauseRes.status, 200);
    assert.equal((await pauseRes.json()).paused, true);

    const heldMsg = store.sendMessage(lead, {
      space: 'team-ops',
      recipients: ['team-worker'],
      delivery: 'steer',
      text: 'Held during pause #1',
    });
    assert.equal(heldMsg.seq, 1);
    assert.equal(heldMsg.spacePaused, true);
    assert.equal(heldMsg.heldCount, 1);
    assert.equal(heldMsg.deliveries[0].state, 'held');

    await dispatcher.pump();
    assert.equal(notifyFrames.length, 0, 'PushDispatcher must never wake held deliveries');

    // 2. Resume team-ops -> releases held delivery and PushDispatcher sends with team meta + records wakeDisposition
    const resumeRes = await fetch(`${baseUrl}/api/spaces/team-ops/state`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ paused: false }),
    });
    assert.equal(resumeRes.status, 200);
    assert.equal((await resumeRes.json()).releasedDeliveries, 1);

    await dispatcher.pump();
    assert.equal(notifyFrames.length, 1);
    const frame1 = notifyFrames[0];
    assert.equal(frame1.method, 'input/notify');
    assert.equal(frame1.params.meta.space, 'team-ops');
    assert.equal(frame1.params.meta.spaceKind, 'team');
    assert.equal(frame1.params.meta.teamRunId, 'run-ops');
    assert.equal(frame1.params.meta.seq, 1);
    assert.equal(frame1.params.meta.delivery, 'steer');
    assert.equal(frame1.params.meta.senderKind, 'agent');

    const boardAfterWake = store.getSpaceMessages('team-ops');
    assert.equal(boardAfterWake.messages[0].deliveries[0].state, 'delivered');
    assert.equal(boardAfterWake.messages[0].deliveries[0].wakeDisposition, 'woken');

    // 3. In-flight pause race: gateway returns { held: true } -> PushDispatcher marks delivery 'held' (no retry/fallback)
    forceHeld = true;
    const raceMsg = store.sendMessage(lead, {
      space: 'team-ops',
      recipients: ['team-worker'],
      text: 'In-flight pause race #2',
    });
    await dispatcher.pump();
    const raceReceipt = store.readReceipt(lead, { messageId: raceMsg.messageId });
    assert.equal(raceReceipt.deliveries[0].state, 'held');
    assert.equal(raceReceipt.deliveries[0].evidence.held, true);

    // 3b. Rebinding a paused seat preserves state: 'held' (never wakes on lane switch);
    // deprovisioning a paused seat cancels its 'held' delivery so resume never wakes a removed seat
    const workerRebound = { vendor: 'codex', nativeId: 'cccccccc-3333-4333-8333-333333333333', meta: { ioGateway: true, ioChatId: 'chat-m' } };
    const rbHeld = store.rebindSession({
      fromSessionKey: `claude-code:${member.nativeId}`,
      to: { vendor: 'codex', nativeId: workerRebound.nativeId, meta: { ioGateway: true } },
    });
    assert.equal(rbHeld.rebound, true);
    assert.equal(rbHeld.requeuedDeliveries, 0);
    const afterRebindReceipt = store.readReceipt(lead, { messageId: raceMsg.messageId });
    assert.equal(afterRebindReceipt.deliveries[0].state, 'held');
    assert.equal(afterRebindReceipt.deliveries[0].recipientSessionKey, `codex:${workerRebound.nativeId}`);

    // Acking delivered #1 emits a 'delivery' (acknowledged) SSE event
    store.ackMessage(workerRebound, { messageId: heldMsg.messageId });

    const depHeld = store.deprovisionSession({ ioChatId: 'chat-m' });
    assert.equal(depHeld.deprovisioned, true);
    assert.equal(depHeld.cancelledDeliveries, 1);
    assert.equal(store.readReceipt(lead, { messageId: raceMsg.messageId }).deliveries[0].state, 'failed');

    // 4. Non-team general messages do NOT attach meta on input/notify (100% backward compatible)
    const otherTarget = { vendor: 'claude-code', nativeId: 'dddddddd-4444-4444-8444-444444444444', meta: { ioGateway: true } };
    store.register(otherTarget, { handle: 'general-peer', description: 'General peer.' });
    forceHeld = false;
    notifyFrames.length = 0;
    store.sendMessage(lead, { recipients: ['general-peer'], text: 'Normal general DM' });
    await dispatcher.pump();
    assert.equal(notifyFrames.length, 1);
    assert.equal('meta' in notifyFrames[0].params, false);

    // Verify SSE client received space_state, message, and delivery (including acknowledged) events for team-ops
    await new Promise((r) => setTimeout(r, 80));
    const types = new Set(receivedEvents.map((e) => e.type));
    assert.ok(types.has('space_state'));
    assert.ok(types.has('message'));
    assert.ok(types.has('delivery'));
    assert.ok(receivedEvents.some((e) => e.type === 'delivery' && e.state === 'acknowledged'));
  });

  it('imports historical swarm_board_posts idempotently with zero deliveries and enforces private space & outside-comms query boundaries', async () => {
    const { baseUrl, authHeaders, store } = await startServer();
    const jsonHeaders = { 'content-type': 'application/json', ...authHeaders };

    const pcLead = { vendor: 'antigravity', nativeId: '10101010-1010-4010-8010-101010101010', meta: { ioGateway: true, ioChatId: 'chat-pc-1', recordsDir: '/secret/path/brain/1' } };
    const pcLeadSwitched = { vendor: 'claude-code', nativeId: '20202020-2020-4020-8020-202020202020', meta: { ioGateway: true, ioChatId: 'chat-pc-1' } };
    const extA = { vendor: 'codex', nativeId: '30303030-3030-4030-8030-303030303030', meta: { ioGateway: true, ioChatId: 'chat-ext-a' } };
    const extB = { vendor: 'opencode', nativeId: 'ses_ext_b', meta: { ioGateway: true, ioChatId: 'chat-ext-b' } };

    store.register(pcLead, { handle: 'pc-mgr', description: 'PC Manager.' });
    store.register(extA, { handle: 'ext-a', description: 'External A.' });
    store.register(extB, { handle: 'ext-b', description: 'External B.' });

    // Create public team-pc and private team-secret
    store.syncSpaceMembers('team-pc', { name: 'PC Management', teamRunId: 'run-pc', isPrivate: false, members: ['pc-mgr'] });
    store.syncSpaceMembers('team-secret', { name: 'Private Team', teamRunId: 'run-secret', isPrivate: true, members: ['pc-mgr'] });

    // 1. Historical import into team-pc (zero deliveries, preserves seq & replyToSeq, idempotent, 409 on conflict)
    const importPayload = {
      teamRunId: 'run-pc',
      messages: [
        { seq: 1, createdAt: '2026-12-20T10:00:00.000Z', senderHandle: 'kevin', senderKind: 'human', senderDisplayName: 'Kevin', text: 'Historical post 1' },
        { seq: 2, createdAt: '2026-12-20T10:05:00.000Z', senderHandle: 'pc-mgr', senderKind: 'agent', text: 'Historical reply 2', replyToSeq: 1 },
      ],
    };
    const imp1 = await (await fetch(`${baseUrl}/api/spaces/team-pc/import`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify(importPayload),
    })).json();
    assert.equal(imp1.imported, 2);
    assert.equal(imp1.skipped, 0);
    assert.equal(imp1.nextSeq, 3);

    // Zero deliveries created by import
    const importedMsgs = store.getSpaceMessages('team-pc').messages;
    assert.equal(importedMsgs.length, 2);
    assert.equal(importedMsgs[0].deliveries.length, 0);
    assert.equal(importedMsgs[1].deliveries.length, 0);
    assert.equal(importedMsgs[1].replyToSeq, 1);
    assert.equal(importedMsgs[1].replyTo, importedMsgs[0].messageId);

    // Replay is idempotent
    const imp2 = await (await fetch(`${baseUrl}/api/spaces/team-pc/import`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify(importPayload),
    })).json();
    assert.equal(imp2.imported, 0);
    assert.equal(imp2.skipped, 2);

    // Next live post gets #3; replying to imported historical agent post #2 without explicit recipients succeeds cleanly
    const post3 = store.sendMessage(pcLead, { space: 'team-pc', recipients: [], text: 'First post after import' });
    assert.equal(post3.seq, 3);
    const replyToImported = store.sendMessage(pcLead, { replyTo: importedMsgs[1].messageId, text: 'Following up on imported #2' });
    assert.equal(replyToImported.seq, 4);
    assert.equal(replyToImported.replyToSeq, 2);

    // Colliding seq with different teamRunId returns 409 CONFLICT
    assert.equal((await fetch(`${baseUrl}/api/spaces/team-pc/import`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        teamRunId: 'other-run',
        messages: [{ seq: 3, createdAt: '2026-12-20T10:10:00.000Z', senderHandle: 'x', text: 'Collision' }],
      }),
    })).status, 409);

    // 2. Private space & IO-managed isolation:
    // - ext-a cannot see team-secret in list_agents, spaces, send_message, read_messages, manage_space, OR self-join via register
    store.sendMessage(pcLead, { space: 'team-secret', recipients: [], text: 'Top secret note' });
    const extList = store.listAgents(extA, { verbose: true });
    assert.equal(extList.spaces.some((s) => s.id === 'team-secret'), false);
    const listedPcMgr = extList.agents.find((a) => a.handle === 'pc-mgr');
    assert.equal(listedPcMgr.spaces.includes('team-secret'), false);
    assert.throws(() => store.listAgents(extA, { space: 'team-secret' }), /does not exist/);
    assert.throws(() => store.sendMessage(extA, { space: 'team-secret', recipients: [], text: 'Probe' }), /does not exist/);
    assert.throws(() => store.readMessages(extA, { space: 'team-secret', scope: 'space' }), /does not exist/);
    // manage_space hides private space existence (404 on join/update, joined:false on leave)
    assert.throws(() => store.manageSpace(extA, { action: 'join', space: 'team-secret' }), (err) => err.status === 404);
    assert.throws(() => store.manageSpace(extA, { action: 'update', space: 'team-secret', name: 'X' }), (err) => err.status === 404);
    assert.equal(store.manageSpace(extA, { action: 'leave', space: 'team-secret' }).joined, false);
    // register({ spaces: [...] }) cannot self-join private (404) or IO-managed public (403) spaces
    assert.throws(() => store.register(extA, { spaces: ['team-secret'] }), (err) => err.status === 404);
    assert.throws(() => store.register(extA, { spaces: ['team-pc'] }), (err) => err.status === 403);
    // setSpaceState rejects non-team custom spaces (400)
    store.manageSpace(extA, { action: 'create', space: 'custom-non-team' });
    assert.throws(() => store.setSpaceState('custom-non-team', { paused: true }), (err) => err.status === 400);

    // 3. Outside-comms query (POST /api/messages/query):
    // - ext-a sends DM to pc-mgr in general (before lane switch)
    // - pc-mgr switches lanes to Claude, replies to ext-a
    // - ext-a and ext-b exchange a private DM (must NEVER appear for PC team!)
    store.sendMessage(extA, { recipients: ['pc-mgr'], text: 'Outside question before lane switch' });
    store.rebindSession({
      fromSessionKey: `antigravity:${pcLead.nativeId}`,
      to: { vendor: 'claude-code', nativeId: pcLeadSwitched.nativeId, meta: { ioGateway: true } },
    });
    store.sendMessage(pcLeadSwitched, { recipients: ['ext-a'], text: 'Answer after lane switch' });
    store.sendMessage(extA, { recipients: ['ext-b'], text: 'Unrelated outside pair message' });

    const qRes = await fetch(`${baseUrl}/api/messages/query`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        ioChatIds: ['chat-pc-1'],
        excludeSpaces: ['team-pc'],
      }),
    });
    assert.equal(qRes.status, 200);
    const qBody = await qRes.json();
    const texts = qBody.messages.map((m) => m.text);
    assert.deepEqual(texts, [
      'Outside question before lane switch',
      'Answer after lane switch',
    ]);
    assert.equal(texts.includes('Unrelated outside pair message'), false, 'Must never include unrelated outside pairs');
    assert.equal(texts.includes('Top secret note'), false, 'Must never leak private team spaces');
    assert.equal(texts.includes('First post after import'), false, 'Must honor excludeSpaces');

    // Empty member filter is rejected 400 (cannot dump global messages)
    assert.equal((await fetch(`${baseUrl}/api/messages/query`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ excludeSpaces: ['team-pc'] }),
    })).status, 400);

    // Auth & Origin checks on new endpoints
    assert.equal((await fetch(`${baseUrl}/api/spaces/team-pc/messages`)).status, 401);
    assert.equal((await fetch(`${baseUrl}/api/events`, { headers: { ...authHeaders, origin: 'https://evil.example' } })).status, 403);
  });

  it('exposes sanitized failure reason (error) on failed deliveries in POST /api/messages/query, GET /api/spaces/:spaceId/messages, and SSE events', async () => {
    const { baseUrl, authHeaders, store } = await startServer();
    const jsonHeaders = { 'content-type': 'application/json', ...authHeaders };

    const lead = { vendor: 'antigravity', nativeId: '11111111-1111-4111-8111-111111111111', meta: { ioGateway: true, ioChatId: 'chat-err-lead' } };
    const peer = { vendor: 'codex', nativeId: '22222222-2222-4222-8222-222222222222', meta: { ioGateway: true, ioChatId: 'chat-err-peer' } };
    store.register(lead, { handle: 'err-lead', description: 'Team lead.' });
    store.register(peer, { handle: 'err-peer', description: 'Outside peer.' });
    store.syncSpaceMembers('team-err', {
      name: 'Err Team',
      teamRunId: 'run-err',
      members: [`antigravity:${lead.nativeId}`, `codex:${peer.nativeId}`],
    });

    // Subscribe to SSE for team-err so we also verify failed delivery SSE events carry sanitized error
    const sseAbort = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/events?spaces=team-err`, {
      headers: authHeaders,
      signal: sseAbort.signal,
    });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    const sseEvents = [];
    const pump = (async () => {
      let buf = '';
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const frames = buf.split('\n\n');
          buf = frames.pop() || '';
          for (const frame of frames) {
            const dataLine = frame.split('\n').find((l) => l.startsWith('data: '));
            if (dataLine) sseEvents.push(JSON.parse(dataLine.slice(6)));
          }
        }
      } catch {
        // aborted
      }
    })();

    // 1. Outside DM that fails with raw error containing Unix/unlisted/tilde-user/Windows/UNC/backtick/space paths + newlines
    const failedOutside = store.sendMessage(lead, { recipients: ['err-peer'], text: 'Outside message that fails' });
    const [claimed1] = store.claimDeliveries({ routeKinds: ['push-io-codex'], owner: 'test', limit: 1 });
    assert.equal(claimed1.messageId, failedOutside.messageId);
    store.completeLease(claimed1.deliveryId, claimed1.leaseId, {
      outcome: 'failed',
      error: "connect ENOENT ws+unix:/run/user/1000/io/production/notify.sock:/\nopen '/home/kevin/My Documents/secret.txt' and ~kevin/.config/junction/config.json and C:/data/secret.txt and \\\\server\\share\\secret.txt and `/media/kevin/usb/secret` and /nix/store/abc/bin and /home/kevin/dir(1)/a,b/file.txt and C:\\Program Files\\App\\secret.txt (HTTP 503 via input/notify on POST /api/session/123)",
      incrementAttempt: true,
    });

    // 2. Outside DM that had a transitional retry/sent error, then gets acknowledged — must return error: null
    const ackedOutside = store.sendMessage(lead, { recipients: ['err-peer'], text: 'Outside message that recovers' });
    const [claimed2] = store.claimDeliveries({ routeKinds: ['push-io-codex'], owner: 'test', limit: 1 });
    assert.equal(claimed2.messageId, ackedOutside.messageId);
    store.completeLease(claimed2.deliveryId, claimed2.leaseId, {
      outcome: 'sent',
      error: 'Sent to Codex; awaiting confirmation',
    });
    store.ackMessage(peer, { messageId: ackedOutside.messageId });

    // 3. Outside DM with >500 char failure reason is capped cleanly at 500 chars with ellipsis
    const longErrMsg = store.sendMessage(lead, { recipients: ['err-peer'], text: 'Long error message' });
    const [claimed3] = store.claimDeliveries({ routeKinds: ['push-io-codex'], owner: 'test', limit: 1 });
    store.completeLease(claimed3.deliveryId, claimed3.leaseId, {
      outcome: 'failed',
      error: 'IO gateway returned 404: ' + 'x'.repeat(600),
      incrementAttempt: true,
    });

    // 4. Team-space message whose delivery fails — verifies GET /api/spaces/:spaceId/messages + SSE delivery event
    const failedTeam = store.sendMessage(lead, { space: 'team-err', recipients: ['err-peer'], text: 'Team message that fails' });
    const [claimed4] = store.claimDeliveries({ routeKinds: ['push-io-codex'], owner: 'test', limit: 1 });
    assert.equal(claimed4.messageId, failedTeam.messageId);
    store.completeLease(claimed4.deliveryId, claimed4.leaseId, {
      outcome: 'failed',
      error: 'IO gateway returned 404 for /run/user/1000/io/production/notify.sock',
      incrementAttempt: true,
    });

    // 5. Pull delivery in 'sent' state with transitional error that expires after 6h must overwrite error with expiry reason and emit SSE
    const pullPeer = { vendor: 'antigravity', nativeId: '33333333-3333-4333-8333-333333333333', meta: { appDataDir: '/tmp/ag-test' } };
    store.register(pullPeer, { handle: 'err-pull', description: 'Pull peer.' });
    store.syncSpaceMembers('team-err', {
      name: 'Err Team',
      teamRunId: 'run-err',
      members: [`antigravity:${lead.nativeId}`, `codex:${peer.nativeId}`, `antigravity:${pullPeer.nativeId}`],
    });
    const expiredTeam = store.sendMessage(lead, { space: 'team-err', recipients: ['err-pull'], text: 'Pull message that expires' });
    const [claimed5] = store.claimDeliveries({ routeKinds: ['pull-antigravity'], owner: 'relay', limit: 1 });
    assert.equal(claimed5.messageId, expiredTeam.messageId);
    store.completeLease(claimed5.deliveryId, claimed5.leaseId, {
      outcome: 'sent',
      error: 'Sent via agentapi; waiting for Antigravity chat to read it',
    });
    assert.equal(store.expireStaleDeliveries(Date.now() + 7 * 3600 * 1000), 1);

    // 6. Deprovisioning a team member fails its queued team delivery and emits SSE with error
    const deprovTeam = store.sendMessage(lead, { space: 'team-err', recipients: ['err-pull'], text: 'Queued before deprovision' });
    store.deprovisionSession({ handle: 'err-pull' });

    // Verify POST /api/messages/query
    const qRes = await fetch(`${baseUrl}/api/messages/query`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ ioChatIds: ['chat-err-lead'], excludeSpaces: ['team-err'] }),
    });
    assert.equal(qRes.status, 200);
    const qBody = await qRes.json();
    assert.equal(qBody.messages.length, 3);

    const dFailed = qBody.messages.find((m) => m.messageId === failedOutside.messageId).deliveries[0];
    assert.equal(dFailed.state, 'failed');
    assert.equal(typeof dFailed.error, 'string');
    assert.ok(dFailed.error.includes('connect ENOENT ws+unix:<path>:/'));
    assert.ok(dFailed.error.includes("open '<path>' and <path> and <path> and <path> and `<path>` and <path> and <path> and <path>"));
    assert.ok(dFailed.error.includes('(HTTP 503 via input/notify on POST /api/session/123)'));
    assert.equal(dFailed.error.includes('/run/user/'), false);
    assert.equal(dFailed.error.includes('/home/kevin/'), false);
    assert.equal(dFailed.error.includes('My Documents'), false);
    assert.equal(dFailed.error.includes('~kevin/'), false);
    assert.equal(dFailed.error.includes('C:/data'), false);
    assert.equal(dFailed.error.includes('\\\\server\\'), false);
    assert.equal(dFailed.error.includes('/media/'), false);
    assert.equal(dFailed.error.includes('/nix/'), false);
    assert.equal(dFailed.error.includes('Program Files'), false);
    assert.equal(dFailed.error.includes('\n'), false);

    const dAcked = qBody.messages.find((m) => m.messageId === ackedOutside.messageId).deliveries[0];
    assert.equal(dAcked.state, 'acknowledged');
    assert.equal(dAcked.error, null, 'Non-failed deliveries must return error: null even with prior transitional error');

    const dLong = qBody.messages.find((m) => m.messageId === longErrMsg.messageId).deliveries[0];
    assert.equal(dLong.state, 'failed');
    assert.equal(dLong.error.length, 500);
    assert.ok(dLong.error.endsWith('…'));

    // Verify GET /api/spaces/:spaceId/messages
    const spRes = await fetch(`${baseUrl}/api/spaces/team-err/messages`, { headers: authHeaders });
    assert.equal(spRes.status, 200);
    const spBody = await spRes.json();
    const dTeamFailed = spBody.messages.find((m) => m.messageId === failedTeam.messageId).deliveries[0];
    assert.equal(dTeamFailed.state, 'failed');
    assert.equal(dTeamFailed.error, 'IO gateway returned 404 for <path>');
    const dTeamExpired = spBody.messages.find((m) => m.messageId === expiredTeam.messageId).deliveries[0];
    assert.equal(dTeamExpired.state, 'failed');
    assert.equal(dTeamExpired.error, 'Delivery expired after 6 hours without native confirmation');
    const dTeamDeprov = spBody.messages.find((m) => m.messageId === deprovTeam.messageId).deliveries[0];
    assert.equal(dTeamDeprov.state, 'failed');
    assert.equal(dTeamDeprov.error, 'Recipient session deprovisioned');

    // Verify SSE delivery events carry consistent error (string | null) on completeLease, expiry, and deprovision
    const deadline = Date.now() + 2000;
    while (
      Date.now() < deadline
      && !(
        sseEvents.some((e) => e.type === 'delivery' && e.messageId === failedTeam.messageId && e.state === 'failed')
        && sseEvents.some((e) => e.type === 'delivery' && e.messageId === expiredTeam.messageId && e.state === 'failed')
        && sseEvents.some((e) => e.type === 'delivery' && e.messageId === deprovTeam.messageId && e.state === 'failed')
      )
    ) {
      await new Promise((r) => setTimeout(r, 25));
    }
    sseAbort.abort();
    await pump;
    const failedEv = sseEvents.find((e) => e.type === 'delivery' && e.messageId === failedTeam.messageId && e.state === 'failed');
    assert.ok(failedEv, 'Expected SSE delivery failed event');
    assert.equal(failedEv.error, 'IO gateway returned 404 for <path>');
    const sentEv = sseEvents.find((e) => e.type === 'delivery' && e.messageId === expiredTeam.messageId && e.state === 'sent');
    assert.ok(sentEv, 'Expected SSE delivery sent event');
    assert.equal(Object.prototype.hasOwnProperty.call(sentEv, 'error'), true);
    assert.equal(sentEv.error, null);
    const expiredEv = sseEvents.find((e) => e.type === 'delivery' && e.messageId === expiredTeam.messageId && e.state === 'failed');
    assert.ok(expiredEv, 'Expected SSE delivery expired event');
    assert.equal(expiredEv.error, 'Delivery expired after 6 hours without native confirmation');
    const deprovEv = sseEvents.find((e) => e.type === 'delivery' && e.messageId === deprovTeam.messageId && e.state === 'failed');
    assert.ok(deprovEv, 'Expected SSE delivery deprovisioned event');
    assert.equal(deprovEv.error, 'Recipient session deprovisioned');
  });

  it('closes server.close() cleanly without deadlocking while SSE /api/events clients are connected', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'junction-sse-close-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = new JunctionStore(join(dir, 'junction.db'));
    const token = 'sse-close-token-0123456789abcdef';
    const server = createJunctionHttpServer(store, { token });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    const sseRes = await fetch(`http://127.0.0.1:${port}/api/events`, {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const firstChunk = await reader.read();
    assert.equal(firstChunk.done, false);

    // server.close() must resolve promptly (<500ms) by ending active SSE streams
    const startedAt = Date.now();
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('server.close() deadlocked with active SSE client')), 1000);
      server.close(() => {
        clearTimeout(timer);
        resolve();
      });
    });
    assert.ok(Date.now() - startedAt < 500);
    await reader.cancel().catch(() => {});
    store.close();
  });

  it('migrates a pre-TASK-057 SQLite database cleanly without losing data', () => {
    const dir = mkdtempSync(join(tmpdir(), 'junction-migrate-057-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, 'legacy.db');
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE spaces (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        default_wake INTEGER NOT NULL DEFAULT 1,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE sessions (
        session_key TEXT PRIMARY KEY,
        vendor TEXT NOT NULL,
        native_id TEXT NOT NULL,
        handle TEXT UNIQUE,
        display_name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        tags_json TEXT NOT NULL DEFAULT '[]',
        owned_repos_json TEXT NOT NULL DEFAULT '[]',
        platform TEXT NOT NULL DEFAULT '',
        session_title TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        last_handle TEXT,
        allow_unregistered_senders INTEGER NOT NULL DEFAULT 0,
        meta TEXT NOT NULL DEFAULT '{}',
        registered_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL
      );
      CREATE TABLE space_members (
        space_id TEXT NOT NULL REFERENCES spaces(id),
        session_key TEXT NOT NULL REFERENCES sessions(session_key),
        joined_at TEXT NOT NULL,
        PRIMARY KEY (space_id, session_key)
      );
      CREATE TABLE messages (
        id TEXT PRIMARY KEY,
        sender_session_key TEXT NOT NULL,
        sender_handle TEXT NOT NULL,
        client_key TEXT NOT NULL,
        space TEXT NOT NULL REFERENCES spaces(id),
        reply_to TEXT,
        broadcast INTEGER NOT NULL DEFAULT 0,
        wake INTEGER NOT NULL DEFAULT 1,
        text TEXT NOT NULL,
        recipients_json TEXT NOT NULL,
        sender_meta_json TEXT,
        sender_route_meta_json TEXT,
        created_at TEXT NOT NULL,
        UNIQUE (sender_session_key, client_key)
      );
      CREATE TABLE deliveries (
        id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL REFERENCES messages(id),
        recipient_session_key TEXT NOT NULL,
        recipient_handle TEXT NOT NULL,
        vendor TEXT NOT NULL,
        native_id TEXT NOT NULL,
        route_kind TEXT NOT NULL,
        recipient_meta_json TEXT,
        wake INTEGER NOT NULL DEFAULT 1,
        state TEXT NOT NULL,
        attempt INTEGER NOT NULL DEFAULT 0,
        retry_at INTEGER NOT NULL DEFAULT 0,
        lease_id TEXT,
        lease_owner TEXT,
        lease_expires_at INTEGER,
        lease_prev_state TEXT,
        evidence TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        sent_at TEXT,
        delivered_at TEXT,
        read_at TEXT,
        acked_at TEXT,
        updated_at TEXT NOT NULL,
        UNIQUE (message_id, recipient_session_key)
      );
      INSERT INTO spaces(id, name, default_wake, created_by, created_at) VALUES('general', 'General', 1, 'system', '2026-12-01T00:00:00.000Z');
      INSERT INTO sessions(session_key, vendor, native_id, handle, display_name, description, registered_at, last_seen_at)
        VALUES('codex:legacy-1', 'codex', 'legacy-1', 'legacy-mgr', 'Legacy', 'Old manager.', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
      INSERT INTO space_members(space_id, session_key, joined_at) VALUES('general', 'codex:legacy-1', '2026-12-01T00:00:00.000Z');
    `);
    raw.close();

    const store = new JunctionStore(dbPath);
    cleanups.push(() => store.close());
    const spaces = store.listSpaces({ includePrivate: true });
    assert.equal(spaces[0].id, 'general');
    assert.equal(spaces[0].kind, 'general');
    assert.equal(spaces[0].paused, false);
    const sync = store.syncSpaceMembers('team-migrated', { name: 'Migrated', teamRunId: 'run-m', members: ['legacy-mgr'] });
    assert.equal(sync.memberCount, 1);
    const posted = store.postSpaceMessage('team-migrated', { sender: { kind: 'human', handle: 'kevin' }, text: 'Post after migration' });
    assert.equal(posted.seq, 1);
  });
});
