import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { JunctionStore } from '../src/store.mjs';
import { createJunctionHttpServer } from '../src/http.mjs';
import { ClaudeBindingStore } from '../src/claude-bindings.mjs';
import {
  JUNCTION_V2_INSTRUCTIONS,
  JUNCTION_V2_TOOLS,
  createJunctionMcpServer,
  resolveCallerIdentity,
} from '../src/mcp-server.mjs';

const cleanups = [];
afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()();
  }
});

describe('MCP server identity resolution and live MCP transport', () => {
  it('exposes the exact 9 vendor-neutral Junction v2 tools, server instructions, and collapses Antigravity subagents onto root_conversation_id', () => {
    assert.deepEqual(
      JUNCTION_V2_TOOLS.map((t) => t.name),
      ['register', 'unregister', 'list_agents', 'send_message', 'read_messages', 'ack_message', 'read_receipt', 'manage_space', 'feedback']
    );
    assert.ok(JUNCTION_V2_INSTRUCTIONS.includes('cannot message an unregistered session'));
    assert.ok(JUNCTION_V2_INSTRUCTIONS.includes('feedback'));
    assert.ok(JUNCTION_V2_INSTRUCTIONS.includes('architecture docs'));

    const rootId = '11111111-1111-1111-1111-111111111111';
    const subId = '22222222-2222-2222-2222-222222222222';
    const caller = resolveCallerIdentity(
      {
        'antigravity.google/conversation_id': subId,
        'antigravity.google/root_conversation_id': rootId,
        'antigravity.google/artifacts_dir': `/home/alice/.gemini/antigravity/brain/${subId}`,
      },
      { env: {} }
    );
    assert.equal(caller.vendor, 'antigravity');
    assert.equal(caller.nativeId, rootId);
    assert.equal(caller.meta.recordsDir, `/home/alice/.gemini/antigravity/brain/${rootId}`);
    assert.equal(caller.meta.appDataDir, '/home/alice/.gemini/antigravity');
    assert.equal(caller.meta.collapsedSubagent, true);
    assert.equal(caller.meta.ioGateway, false);
    assert.equal(caller.meta.sessionTitle, undefined);

    // IO-hosted agy acp passes non-secret IO_GATEWAY_* env markers (including optional IO_GATEWAY_CHAT_ID)
    const ioCaller = resolveCallerIdentity(
      {
        'antigravity.google/conversation_id': rootId,
        'antigravity.google/root_conversation_id': rootId,
        'antigravity.google/artifacts_dir': `/home/alice/.gemini/antigravity-cli/brain/${rootId}`,
      },
      {
        env: {
          IO_GATEWAY_NOTIFY_SOCKET: '/run/user/1000/io/production/notify.sock',
          IO_GATEWAY_CHANNEL: 'production',
          IO_GATEWAY_SESSION_TITLE: '  IO Agy Research Chat  ',
          IO_GATEWAY_CHAT_ID: 'chat-io-1234',
        },
      }
    );
    assert.equal(ioCaller.vendor, 'antigravity');
    assert.equal(ioCaller.nativeId, rootId);
    assert.equal(ioCaller.meta.ioGateway, true);
    assert.equal(ioCaller.meta.sessionTitle, 'IO Agy Research Chat');
    assert.equal(ioCaller.meta.ioChatId, 'chat-io-1234');

    // IO-hosted Claude inherits IO_GATEWAY_* markers even if hook DB recorded ioGateway=false
    const ioClaude = resolveCallerIdentity(
      { 'claudecode/toolUseId': 'tu-io-claude' },
      {
        claudeBindings: {
          resolveCaller: () => ({ sessionId: rootId, ioGateway: false, claudeDesktop: true }),
        },
        env: {
          IO_GATEWAY_NOTIFY_SOCKET: '/run/user/1000/io/production/notify.sock',
          IO_GATEWAY_SESSION_TITLE: 'IO Feature Onboarding',
          IO_GATEWAY_CHAT_ID: 'chat-io-1234',
        },
      }
    );
    assert.equal(ioClaude.vendor, 'claude-code');
    assert.equal(ioClaude.nativeId, rootId);
    assert.equal(ioClaude.meta.ioGateway, true);
    assert.equal(ioClaude.meta.claudeDesktop, false);
    assert.equal(ioClaude.meta.sessionTitle, 'IO Feature Onboarding');
    assert.equal(ioClaude.meta.ioChatId, 'chat-io-1234');

    // IO-hosted OpenCode also captures ioGateway + ioChatId + sessionTitle
    const ioOc = resolveCallerIdentity(
      { 'ai.opencode/sessionID': 'ses_io_oc_1' },
      {
        env: {
          IO_GATEWAY_CHANNEL: 'production',
          IO_GATEWAY_SESSION_TITLE: 'IO OpenCode Chat',
          IO_GATEWAY_CHAT_ID: 'chat-io-5678',
        },
      }
    );
    assert.equal(ioOc.vendor, 'opencode');
    assert.equal(ioOc.meta.ioGateway, true);
    assert.equal(ioOc.meta.sessionTitle, 'IO OpenCode Chat');
    assert.equal(ioOc.meta.ioChatId, 'chat-io-5678');

    // IO_GATEWAY_EPHEMERAL=1 (scheduled/wakeup runs sharing the owning chat's IO_GATEWAY_CHAT_ID)
    // keeps ioGateway=true, sets ioEphemeral=true, and omits ioChatId so auto-rebind never steals the owning handle.
    const ioSchedClaude = resolveCallerIdentity(
      { 'claudecode/toolUseId': 'tu-io-sched' },
      {
        claudeBindings: {
          resolveCaller: () => ({ sessionId: rootId, ioGateway: true, claudeDesktop: false }),
        },
        env: {
          IO_GATEWAY_NOTIFY_SOCKET: '/run/user/1000/io/production/notify.sock',
          IO_GATEWAY_CHAT_ID: 'chat-io-1234',
          IO_GATEWAY_EPHEMERAL: '1',
        },
      }
    );
    assert.equal(ioSchedClaude.meta.ioGateway, true);
    assert.equal(ioSchedClaude.meta.ioEphemeral, true);
    assert.equal(ioSchedClaude.meta.ioChatId, undefined);

    const ioSchedAgy = resolveCallerIdentity(
      {
        'antigravity.google/conversation_id': rootId,
        'antigravity.google/root_conversation_id': rootId,
        'antigravity.google/artifacts_dir': `/home/alice/.gemini/antigravity-cli/brain/${rootId}`,
      },
      {
        env: {
          IO_GATEWAY_CHANNEL: 'production',
          IO_GATEWAY_CHAT_ID: 'chat-io-1234',
          IO_GATEWAY_EPHEMERAL: 'true',
        },
      }
    );
    assert.equal(ioSchedAgy.meta.ioGateway, true);
    assert.equal(ioSchedAgy.meta.ioEphemeral, true);
    assert.equal(ioSchedAgy.meta.ioChatId, undefined);
  });

  it('drives createJunctionMcpServer over InMemoryTransport end-to-end and rejects forged args.meta', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'junction-v2-mcp-live-'));
    const store = new JunctionStore(join(dir, 'junction.db'));
    const bindings = new ClaudeBindingStore(join(dir, 'claude.db'));
    const token = 'rpc-secret-token-1234567890';
    const httpServer = createJunctionHttpServer(store, { token });
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${httpServer.address().port}`;

    const mcpServer = createJunctionMcpServer({ junctionUrl: url, token, claudeBindings: bindings, env: {} });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await Promise.all([mcpServer.connect(serverTransport), client.connect(clientTransport)]);

    cleanups.push(async () => {
      await client.close();
      await mcpServer.close();
      httpServer.closeIdleConnections?.();
      await new Promise((resolve) => httpServer.close(resolve));
      bindings.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const listRes = await client.listTools();
    assert.equal(listRes.tools.length, 9);
    assert.equal(client.getInstructions(), JUNCTION_V2_INSTRUCTIONS);

    const agyMeta = {
      'antigravity.google/conversation_id': '11111111-1111-1111-1111-111111111111',
      'antigravity.google/root_conversation_id': '11111111-1111-1111-1111-111111111111',
      'antigravity.google/artifacts_dir': '/home/alice/.gemini/antigravity/brain/11111111-1111-1111-1111-111111111111',
    };
    const ocMeta = { 'ai.opencode/sessionID': 'ses_io_1' };

    // Forged args.meta is rejected by MCP -> HTTP -> store
    const forged = await client.callTool({
      name: 'register',
      arguments: { handle: 'junction-manager', meta: { appDataDir: '/evil' } },
      _meta: agyMeta,
    });
    assert.equal(forged.isError, true);

    // Valid register + send + read + ack + receipt + unregister over real MCP transport
    const regA = await client.callTool({
      name: 'register',
      arguments: { handle: 'junction-manager', displayName: 'Junction Manager', description: 'Manages Junction messaging. Contact me for routing help.', ownedRepos: ['~/projects/junction'], tags: ['junction', 'mcp'] },
      _meta: agyMeta,
    });
    assert.equal(regA.isError, undefined);
    const regB = await client.callTool({
      name: 'register',
      arguments: { handle: 'io-manager', displayName: 'IO Manager', description: 'Manages IO Production. Contact me for IO issues.', allowUnregisteredSenders: true },
      _meta: ocMeta,
    });
    assert.equal(regB.isError, undefined);

    // list_agents returns minified JSON compact index by default, descriptions on query, and full diagnostics on verbose: true
    const listCompactRaw = await client.callTool({ name: 'list_agents', arguments: {}, _meta: agyMeta });
    assert.equal(listCompactRaw.isError, undefined);
    assert.equal(listCompactRaw.content[0].text.includes('\n'), false, 'MCP tool JSON should be minified');
    const listCompact = JSON.parse(listCompactRaw.content[0].text);
    assert.equal(listCompact.count, 2);
    assert.deepEqual(listCompact.you, { handle: 'junction-manager', status: 'active' });
    const ioCompact = listCompact.agents.find((a) => a.handle === 'io-manager');
    assert.equal(ioCompact.description, undefined);
    assert.equal(ioCompact.allowUnregisteredSenders, true);
    const juncCompact = listCompact.agents.find((a) => a.handle === 'junction-manager');
    assert.equal(juncCompact.allowUnregisteredSenders, undefined);

    const listQueriedRaw = await client.callTool({ name: 'list_agents', arguments: { query: 'io production' }, _meta: agyMeta });
    const listQueried = JSON.parse(listQueriedRaw.content[0].text);
    assert.deepEqual(listQueried.agents.map((a) => a.handle), ['io-manager']);
    assert.match(listQueried.agents[0].description, /IO Production/);
    assert.ok(listQueried.agents[0].platform);

    const listVerboseRaw = await client.callTool({ name: 'list_agents', arguments: { verbose: true }, _meta: agyMeta });
    const listVerbose = JSON.parse(listVerboseRaw.content[0].text);
    assert.ok(listVerbose.observedAt);
    assert.ok(listVerbose.you.meta);
    assert.ok(listVerbose.agents[0].sessionKey);

    // HTTP GET /api/agents defaults to verbose: true for diagnostics/dashboards and supports ?verbose=false
    const httpFull = await (await fetch(`${url}/api/agents`, { headers: { authorization: `Bearer ${token}` } })).json();
    assert.ok(httpFull.observedAt);
    assert.ok(httpFull.agents[0].sessionKey);
    const httpCompact = await (await fetch(`${url}/api/agents?verbose=false`, { headers: { authorization: `Bearer ${token}` } })).json();
    assert.equal(httpCompact.observedAt, undefined);
    assert.equal(httpCompact.agents[0].sessionKey, undefined);

    const sentRaw = await client.callTool({
      name: 'send_message',
      arguments: { recipients: ['io-manager'], text: 'Ready for review' },
      _meta: agyMeta,
    });
    const sent = JSON.parse(sentRaw.content[0].text);
    assert.ok(sent.messageId);

    const readRaw = await client.callTool({ name: 'read_messages', arguments: {}, _meta: ocMeta });
    const inbox = JSON.parse(readRaw.content[0].text);
    assert.equal(inbox.messages.length, 1);
    assert.equal(inbox.messages[0].text, 'Ready for review');

    await client.callTool({ name: 'ack_message', arguments: { messageId: sent.messageId }, _meta: ocMeta });
    const recRaw = await client.callTool({ name: 'read_receipt', arguments: { messageId: sent.messageId }, _meta: agyMeta });
    assert.equal(JSON.parse(recRaw.content[0].text).deliveries[0].state, 'acknowledged');

    // Unregistered caller can submit feedback via MCP -> stored durably & wakes junction-manager!
    const unregMeta = { 'ai.opencode/sessionID': 'ses_unregistered_feedback' };
    const fbRaw = await client.callTool({
      name: 'feedback',
      arguments: {
        kind: 'feature',
        tool: 'list_agents',
        summary: 'Add space filter hint',
        details: 'Would help if list_agents reminded callers about query search.',
      },
      _meta: unregMeta,
    });
    assert.equal(fbRaw.isError, undefined);
    const fb = JSON.parse(fbRaw.content[0].text);
    assert.equal(fb.notifiedManager, true);
    assert.equal(fb.status, 'open');

    // junction-manager received the wake message with feedback details, and reporter can inspect read_receipt
    const mgrInboxRaw = await client.callTool({ name: 'read_messages', arguments: {}, _meta: agyMeta });
    const mgrInbox = JSON.parse(mgrInboxRaw.content[0].text);
    assert.equal(mgrInbox.messages.length, 1);
    assert.ok(mgrInbox.messages[0].text.includes(fb.feedbackId));
    assert.ok(mgrInbox.messages[0].text.includes('Add space filter hint'));
    assert.equal(mgrInbox.messages[0].senderSessionKey, 'opencode:ses_unregistered_feedback');

    const fbRecRaw = await client.callTool({ name: 'read_receipt', arguments: { messageId: fb.messageId }, _meta: unregMeta });
    assert.equal(fbRecRaw.isError, undefined);
    assert.equal(JSON.parse(fbRecRaw.content[0].text).deliveries[0].recipient, 'junction-manager');

    // junction-manager can replyTo unregistered feedback submitter, and submitter can read & ack over MCP without registering
    const fbReplyRaw = await client.callTool({
      name: 'send_message',
      arguments: { replyTo: fb.messageId, text: 'Shipped your hint request!' },
      _meta: agyMeta,
    });
    assert.equal(fbReplyRaw.isError, undefined);
    const fbReply = JSON.parse(fbReplyRaw.content[0].text);
    assert.equal(fbReply.deliveries[0].recipientSessionKey, 'opencode:ses_unregistered_feedback');
    const unregInboxRaw = await client.callTool({ name: 'read_messages', arguments: { markAck: true }, _meta: unregMeta });
    assert.equal(unregInboxRaw.isError, undefined);
    const unregInbox = JSON.parse(unregInboxRaw.content[0].text);
    assert.equal(unregInbox.messages.length, 1);
    assert.equal(unregInbox.messages[0].text, 'Shipped your hint request!');
    assert.equal(unregInbox.messages[0].state, 'acknowledged');

    // Registered reporter feedback allows junction-manager to reply directly via replyTo
    const regFbRaw = await client.callTool({
      name: 'feedback',
      arguments: { kind: 'friction', summary: 'Need reply', details: 'Testing replyTo from manager.' },
      _meta: ocMeta,
    });
    const regFb = JSON.parse(regFbRaw.content[0].text);
    const mgrReplyRaw = await client.callTool({
      name: 'send_message',
      arguments: { replyTo: regFb.messageId, text: 'Thanks, tracking this!' },
      _meta: agyMeta,
    });
    assert.equal(mgrReplyRaw.isError, undefined);
    assert.equal(JSON.parse(mgrReplyRaw.content[0].text).deliveries[0].recipient, 'io-manager');

    // Deregistered caller is attributed with senderKey + deregistered/formerly (never spoofed as active handle)
    await client.callTool({ name: 'unregister', arguments: {}, _meta: ocMeta });
    const deregFbRaw = await client.callTool({
      name: 'feedback',
      arguments: { kind: 'bug', summary: 'After unregister', details: 'Reporting after stepping down.' },
      _meta: ocMeta,
    });
    const deregFb = JSON.parse(deregFbRaw.content[0].text);
    const deregList = await (await fetch(`${url}/api/feedback`, { headers: { authorization: `Bearer ${token}` } })).json();
    const deregEntry = deregList.feedback.find((f) => f.feedbackId === deregFb.feedbackId);
    assert.equal(deregEntry.senderHandle, null);
    const mgrAfterDereg = JSON.parse((await client.callTool({ name: 'read_messages', arguments: {}, _meta: agyMeta })).content[0].text);
    const deregMsg = mgrAfterDereg.messages.find((m) => m.messageId === deregFb.messageId);
    assert.ok(deregMsg.text.includes('deregistered, formerly io-manager'));

    // junction-manager submitting feedback does NOT self-wake
    const selfFbRaw = await client.callTool({
      name: 'feedback',
      arguments: { kind: 'bug', summary: 'Self note', details: 'Testing self-feedback path.' },
      _meta: agyMeta,
    });
    assert.equal(JSON.parse(selfFbRaw.content[0].text).notifiedManager, false);

    // Offline junction-manager does not get a doomed wake delivery
    store.applyLivenessReport([{ sessionKey: 'antigravity:11111111-1111-1111-1111-111111111111', outcome: 'offline' }]);
    const offlineMgrFb = JSON.parse((await client.callTool({
      name: 'feedback',
      arguments: { kind: 'suggestion', summary: 'While offline', details: 'Stored without doomed wake.' },
      _meta: unregMeta,
    })).content[0].text);
    assert.equal(offlineMgrFb.notifiedManager, false);
    assert.equal(offlineMgrFb.messageId, null);

    // Validation & HTTP edge cases: invalid kind, blank details, >8 KiB details, malformed limit, unknown ID 404, health version/openFeedback
    assert.equal((await client.callTool({ name: 'feedback', arguments: { kind: 'bogus', summary: 'x', details: 'y' }, _meta: unregMeta })).isError, true);
    assert.equal((await client.callTool({ name: 'feedback', arguments: { summary: 'x', details: '   ' }, _meta: unregMeta })).isError, true);
    assert.equal((await client.callTool({ name: 'feedback', arguments: { summary: 'x', details: '😀'.repeat(3000) }, _meta: unregMeta })).isError, true);

    assert.equal((await fetch(`${url}/api/feedback?limit=10abc`, { headers: { authorization: `Bearer ${token}` } })).status, 400);
    assert.equal((await fetch(`${url}/api/feedback?limit=5.5`, { headers: { authorization: `Bearer ${token}` } })).status, 400);
    assert.equal((await fetch(`${url}/api/feedback?limit=`, { headers: { authorization: `Bearer ${token}` } })).status, 400);

    const notFoundUpd = await fetch(`${url}/api/feedback/status`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ id: 'nonexistent-fb-id', status: 'resolved' }),
    });
    assert.equal(notFoundUpd.status, 404);

    // HTTP GET /api/feedback and POST /api/feedback/status work cleanly + health reflects openFeedback and version 2.2.0
    const listFbRes = await fetch(`${url}/api/feedback?status=open`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(listFbRes.status, 200);
    assert.equal((await listFbRes.json()).feedback.length, 5);

    const updFbRes = await fetch(`${url}/api/feedback/status`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ id: fb.feedbackId, status: 'resolved' }),
    });
    assert.equal(updFbRes.status, 200);
    assert.equal((await updFbRes.json()).status, 'resolved');

    const healthBody = await (await fetch(`${url}/health`, { headers: { authorization: `Bearer ${token}` } })).json();
    assert.equal(healthBody.version, '2.2.0');
    assert.equal(healthBody.openFeedback, 4);

    // Missing metadata fails closed
    const unverified = await client.callTool({ name: 'list_agents', arguments: {} });
    assert.equal(unverified.isError, true);
  });

  it('serves stateless Streamable HTTP POST /mcp directly in junction-server with auth, Origin, 405, Accept tolerance, and all 4 vendors', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'junction-v2-mcp-http-'));
    const store = new JunctionStore(join(dir, 'junction.db'));
    const bindings = new ClaudeBindingStore(join(dir, 'claude.db'));
    const token = 'mcp-http-secret-token-0123456789';
    const httpServer = createJunctionHttpServer(store, { token, claudeBindings: bindings });
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${httpServer.address().port}`;
    const mcpUrl = `${url}/mcp`;

    cleanups.push(async () => {
      httpServer.closeIdleConnections?.();
      await new Promise((resolve) => httpServer.close(resolve));
      bindings.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const authHeaders = { authorization: `Bearer ${token}` };
    const toolsListBody = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });

    // 1. Auth, Origin, 405 Allow: POST, 415 Content-Type, 413 payload cap, and Accept tolerance
    assert.equal((await fetch(mcpUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: toolsListBody })).status, 401);
    assert.equal((await fetch(mcpUrl, {
      method: 'POST',
      headers: { ...authHeaders, origin: 'https://evil.example', 'content-type': 'application/json' },
      body: toolsListBody,
    })).status, 403);

    const getRes = await fetch(mcpUrl, { method: 'GET', headers: authHeaders });
    assert.equal(getRes.status, 405);
    assert.equal(getRes.headers.get('allow'), 'POST');
    const delRes = await fetch(mcpUrl, { method: 'DELETE', headers: authHeaders });
    assert.equal(delRes.status, 405);
    assert.equal(delRes.headers.get('allow'), 'POST');

    assert.equal((await fetch(mcpUrl, {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'text/plain' },
      body: toolsListBody,
    })).status, 415);
    assert.equal((await fetch(mcpUrl, {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { pad: 'X'.repeat(270_000) } }),
    })).status, 413);

    // Accept header tolerance: application/json (case-insensitive), */*, omitted all return 200; text/plain returns 406
    for (const accept of ['application/json', 'APPLICATION/JSON', '*/*', undefined]) {
      const hdrs = { ...authHeaders, 'content-type': 'application/json', ...(accept ? { accept } : {}) };
      const r = await fetch(mcpUrl, { method: 'POST', headers: hdrs, body: toolsListBody });
      assert.equal(r.status, 200, `Expected 200 for Accept=${accept ?? '<omitted>'}`);
      assert.equal(r.headers.get('cache-control'), 'no-store');
      const parsed = await r.json();
      assert.equal(parsed.result.tools.length, 9);
    }
    const badAccept = await fetch(mcpUrl, {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json', accept: 'text/plain' },
      body: toolsListBody,
    });
    assert.equal(badAccept.status, 406);

    // 2. Real MCP SDK StreamableHTTPClientTransport client handshake + tools across all 4 vendors
    const ioTitleB64 = Buffer.from('IO Research Hub — 🚀', 'utf8').toString('base64');
    const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
      requestInit: {
        headers: {
          ...authHeaders,
          'x-io-gateway-channel': 'production',
          'x-io-gateway-chat-id': 'chat-http-1',
          'x-io-gateway-session-title-b64': ioTitleB64,
        },
      },
    });
    const client = new Client({ name: 'http-mcp-test-client', version: '1.0.0' });
    await client.connect(transport);
    cleanups.push(async () => {
      await client.close();
    });

    assert.equal(client.getInstructions(), JUNCTION_V2_INSTRUCTIONS);
    const listed = await client.listTools();
    assert.equal(listed.tools.length, 9);

    // Antigravity IO caller via POST /mcp
    const agyId = '11111111-1111-1111-1111-111111111111';
    const agyMeta = {
      'antigravity.google/conversation_id': agyId,
      'antigravity.google/root_conversation_id': agyId,
      'antigravity.google/artifacts_dir': `/home/alice/.gemini/antigravity-cli/brain/${agyId}`,
    };
    const agyReg = JSON.parse((await client.callTool({
      name: 'register',
      arguments: { handle: 'agy-http', displayName: 'Agy HTTP', description: 'Antigravity over Streamable HTTP.' },
      _meta: agyMeta,
    })).content[0].text);
    assert.equal(agyReg.agent.platform, 'IO (Antigravity)');
    assert.equal(agyReg.agent.routeKind, 'push-io-antigravity');
    assert.equal(agyReg.agent.sessionTitle, 'IO Research Hub — 🚀');
    assert.equal(agyReg.agent.meta.ioChatId, 'chat-http-1');

    // Claude IO caller via POST /mcp (uses shared ClaudeBindingStore + X-IO-Gateway-Channel even if hook had ioGateway=0)
    const claudeSid = '22222222-2222-2222-2222-222222222222';
    bindings.recordHookEvent(
      { hook_event_name: 'PreToolUse', tool_use_id: 'tu-http-claude-1', session_id: claudeSid, transcript_path: join(dir, `${claudeSid}.jsonl`) },
      { CLAUDE_CODE_SESSION_ID: claudeSid, CLAUDE_CODE_MESSAGING_SOCKET: join(dir, `${process.pid}.sock`), CLAUDE_CODE_MESSAGING_TOKEN: 't1' }
    );
    const claudeRegRes = await fetch(mcpUrl, {
      method: 'POST',
      headers: {
        ...authHeaders,
        'content-type': 'application/json',
        'x-io-gateway-channel': 'production',
        'x-io-gateway-chat-id': 'chat-http-claude',
        'x-io-gateway-session-title': 'IO Claude HTTP',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'register',
          arguments: { handle: 'claude-http', displayName: 'Claude HTTP', description: 'Claude over Streamable HTTP.' },
          _meta: { 'claudecode/toolUseId': 'tu-http-claude-1' },
        },
      }),
    });
    assert.equal(claudeRegRes.status, 200);
    const claudeReg = JSON.parse((await claudeRegRes.json()).result.content[0].text);
    assert.equal(claudeReg.agent.platform, 'IO (Claude)');
    assert.equal(claudeReg.agent.routeKind, 'push-io-claude');
    assert.equal(claudeReg.agent.sessionTitle, 'IO Claude HTTP');
    assert.equal(claudeReg.agent.meta.ioChatId, 'chat-http-claude');

    // Shared Codex IO caller (channel header only, no chat-id) + OpenCode ephemeral scheduled run (no hijack)
    const codexId = '33333333-3333-3333-3333-333333333333';
    const codexRegRes = await fetch(mcpUrl, {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json', 'x-io-gateway-channel': 'production' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: {
          name: 'register',
          arguments: { handle: 'codex-http', displayName: 'Codex HTTP', description: 'Codex over Streamable HTTP.' },
          _meta: { 'x-codex-turn-metadata': JSON.stringify({ thread_id: codexId }) },
        },
      }),
    });
    const codexReg = JSON.parse((await codexRegRes.json()).result.content[0].text);
    assert.equal(codexReg.agent.platform, 'IO (Codex)');
    assert.equal(codexReg.agent.routeKind, 'push-io-codex');

    const ocSchedRes = await fetch(mcpUrl, {
      method: 'POST',
      headers: {
        ...authHeaders,
        'content-type': 'application/json',
        'x-io-gateway-channel': 'production',
        'x-io-gateway-chat-id': 'chat-http-1',
        'x-io-gateway-ephemeral': '1',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: {
          name: 'list_agents',
          arguments: {},
          _meta: { 'ai.opencode/sessionID': 'ses_oc_ephemeral_http' },
        },
      }),
    });
    assert.equal(ocSchedRes.status, 200);
    // Must NOT hijack agy-http's handle despite sharing chat-http-1
    assert.equal(store.getSessionByHandle('agy-http').sessionKey, `antigravity:${agyId}`);

    // End-to-end send_message + read_messages(markAck: true) over Streamable HTTP
    const sent = JSON.parse((await client.callTool({
      name: 'send_message',
      arguments: { recipients: ['codex-http'], text: 'Hello over Streamable HTTP!' },
      _meta: agyMeta,
    })).content[0].text);
    assert.ok(sent.messageId);
    const codexReadRes = await fetch(mcpUrl, {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json', 'x-io-gateway-channel': 'production' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 13,
        method: 'tools/call',
        params: {
          name: 'read_messages',
          arguments: { markAck: true },
          _meta: { 'openai/threadId': codexId },
        },
      }),
    });
    const codexInbox = JSON.parse((await codexReadRes.json()).result.content[0].text);
    assert.equal(codexInbox.messages.length, 1);
    assert.equal(codexInbox.messages[0].text, 'Hello over Streamable HTTP!');
    assert.equal(codexInbox.messages[0].state, 'acknowledged');

    // Missing caller _meta fails closed with isError: true
    const unverified = await client.callTool({ name: 'list_agents', arguments: {} });
    assert.equal(unverified.isError, true);
  });

  it('enriches shared lanes and resolves hook-less IO Claude workers via notify/lookupSession over notify.sock', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'junction-v2-mcp-lookup-'));
    const store = new JunctionStore(join(dir, 'junction.db'));
    const bindings = new ClaudeBindingStore(join(dir, 'claude.db'));
    const token = 'mcp-lookup-secret-token-0123456789';

    // Mock io-gateway notify.sock implementing notify/lookupSession
    const sockPath = join(dir, 'notify.sock');
    const sharedCodexId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    const schedCodexId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
    const hooklessClaudeId = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
    const lookupCalls = [];
    const gwServer = createServer();
    const gwWss = new WebSocketServer({ server: gwServer });
    gwWss.on('connection', (ws) => {
      ws.on('message', (buf) => {
        const msg = JSON.parse(buf.toString('utf8'));
        if (msg.method !== 'notify/lookupSession') return;
        lookupCalls.push(msg.params);
        if (msg.params.lane === 'codex' && msg.params.nativeId === sharedCodexId) {
          ws.send(JSON.stringify({
            id: msg.id,
            result: {
              found: true,
              chatId: 'io-chat-codex-1',
              channel: 'production',
              lane: 'codex',
              nativeId: sharedCodexId,
              title: 'Shared Codex Manager',
              cwd: '/home/kevin/work/junction',
              ephemeral: false,
            },
          }));
          return;
        }
        if (msg.params.lane === 'codex' && msg.params.nativeId === schedCodexId) {
          ws.send(JSON.stringify({
            id: msg.id,
            result: {
              found: true,
              chatId: 'io-chat-codex-1',
              channel: 'production',
              lane: 'codex',
              nativeId: schedCodexId,
              title: 'Scheduled Run',
              cwd: '/home/kevin/work/junction',
              ephemeral: true,
            },
          }));
          return;
        }
        if (msg.params.chatId === 'io-chat-hookless-claude') {
          ws.send(JSON.stringify({
            id: msg.id,
            result: {
              found: true,
              chatId: 'io-chat-hookless-claude',
              channel: 'production',
              lane: 'claude',
              nativeId: hooklessClaudeId,
              title: 'Managed-Home IO Claude',
              cwd: '/home/kevin/work/io',
              ephemeral: false,
            },
          }));
          return;
        }
        ws.send(JSON.stringify({ id: msg.id, result: { found: false } }));
      });
    });
    await new Promise((resolve) => gwServer.listen(sockPath, resolve));

    const httpServer = createJunctionHttpServer(store, {
      token,
      claudeBindings: bindings,
      ioGateways: [{ socketPath: sockPath }],
    });
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const mcpUrl = `http://127.0.0.1:${httpServer.address().port}/mcp`;

    cleanups.push(async () => {
      httpServer.closeIdleConnections?.();
      await new Promise((resolve) => httpServer.close(resolve));
      gwWss.close();
      await new Promise((resolve) => gwServer.close(resolve));
      bindings.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const callMcp = async (params, extraHeaders = {}) => {
      const r = await fetch(mcpUrl, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          ...extraHeaders,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params }),
      });
      assert.equal(r.status, 200);
      return (await r.json()).result;
    };

    // 1. Shared Codex with ZERO IO headers gets enriched via notify/lookupSession({ lane: 'codex', nativeId })
    const codexRes = await callMcp({
      name: 'register',
      arguments: { handle: 'shared-codex-mgr', description: 'Shared IO Codex manager.' },
      _meta: { 'openai/threadId': sharedCodexId },
    });
    assert.equal(codexRes.isError, undefined);
    const codexAgent = JSON.parse(codexRes.content[0].text).agent;
    assert.equal(codexAgent.platform, 'IO (Codex)');
    assert.equal(codexAgent.routeKind, 'push-io-codex');
    assert.equal(codexAgent.sessionTitle, 'Shared Codex Manager');
    assert.equal(codexAgent.meta.ioChatId, 'io-chat-codex-1');

    // 2. Ephemeral scheduled Codex run sharing io-chat-codex-1 gets ephemeral=true from notify/lookupSession and does NOT hijack handle
    const schedRes = await callMcp({
      name: 'list_agents',
      arguments: {},
      _meta: { 'openai/threadId': schedCodexId },
    });
    assert.equal(schedRes.isError, undefined);
    assert.equal(store.getSessionByHandle('shared-codex-mgr').sessionKey, `codex:${sharedCodexId}`);

    // 3. Hook-less IO Claude worker (empty claude-bindings.db) resolves via X-IO-Chat-Id + X-IO-Lane: claude -> notify/lookupSession({ chatId })
    const claudeRes = await callMcp(
      {
        name: 'register',
        arguments: { handle: 'hookless-claude-mgr', description: 'Managed-home IO Claude.' },
        _meta: { 'claudecode/toolUseId': 'tu-no-hook-recorded' },
      },
      { 'x-io-chat-id': 'io-chat-hookless-claude', 'x-io-lane': 'claude' }
    );
    assert.equal(claudeRes.isError, undefined);
    const claudeAgent = JSON.parse(claudeRes.content[0].text).agent;
    assert.equal(claudeAgent.sessionKey, `claude-code:${hooklessClaudeId}`);
    assert.equal(claudeAgent.platform, 'IO (Claude)');
    assert.equal(claudeAgent.routeKind, 'push-io-claude');
    assert.equal(claudeAgent.sessionTitle, 'Managed-Home IO Claude');
    assert.equal(claudeAgent.meta.ioChatId, 'io-chat-hookless-claude');

    // 4. Security fail-closed: unknown X-IO-Chat-Id, mismatched X-IO-Lane, or unknown/bogus X-IO-Lane are rejected
    const spoofed = await callMcp(
      { name: 'list_agents', arguments: {} },
      { 'x-io-chat-id': 'nonexistent-chat', 'x-io-lane': 'claude' }
    );
    assert.equal(spoofed.isError, true);
    const laneMismatch = await callMcp(
      { name: 'list_agents', arguments: {} },
      { 'x-io-chat-id': 'io-chat-hookless-claude', 'x-io-lane': 'codex' }
    );
    assert.equal(laneMismatch.isError, true);
    const bogusLane = await callMcp(
      { name: 'list_agents', arguments: {} },
      { 'x-io-chat-id': 'io-chat-hookless-claude', 'x-io-lane': 'bogus-lane' }
    );
    assert.equal(bogusLane.isError, true);
    assert.ok(lookupCalls.some((c) => c.chatId === 'io-chat-hookless-claude'));

    // 5. X-IO-Ephemeral without X-IO-Channel must NEVER be dropped or allow handle hijack even if gateway lookup returns ephemeral:false
    const ephemAgyId = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
    const ephemNoChannel = await callMcp(
      {
        name: 'list_agents',
        arguments: {},
        _meta: {
          'antigravity.google/conversation_id': ephemAgyId,
          'antigravity.google/root_conversation_id': ephemAgyId,
          'antigravity.google/artifacts_dir': `/home/alice/.gemini/antigravity-cli/brain/${ephemAgyId}`,
        },
      },
      { 'x-io-chat-id': 'io-chat-codex-1', 'x-io-ephemeral': '1' }
    );
    assert.equal(ephemNoChannel.isError, undefined);
    assert.equal(store.getSessionByHandle('shared-codex-mgr').sessionKey, `codex:${sharedCodexId}`);

    // 6. X-IO-Chat-Id + X-IO-Session-Title without X-IO-Channel (and malformed B64 fallback) still populate IO metadata
    const ocNoChannel = await callMcp(
      {
        name: 'register',
        arguments: { handle: 'oc-no-channel', description: 'OpenCode without X-IO-Channel header.' },
        _meta: { 'ai.opencode/sessionID': 'ses_oc_no_channel' },
      },
      {
        'x-io-chat-id': 'io-chat-oc-no-chan',
        'x-io-session-title-b64': 'not!valid!base64!!!',
        'x-io-session-title': 'Plain Fallback Title',
      }
    );
    assert.equal(ocNoChannel.isError, undefined);
    const ocAgent = JSON.parse(ocNoChannel.content[0].text).agent;
    assert.equal(ocAgent.platform, 'IO (OpenCode)');
    assert.equal(ocAgent.sessionTitle, 'Plain Fallback Title');
    assert.equal(ocAgent.meta.ioChatId, 'io-chat-oc-no-chan');
  });

  it('preserves IO (Antigravity) and IO (Codex) routes across transient notify/lookupSession errors, caches positive lookups, and honors verified not_found', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'junction-v2-mcp-lookup-resilience-'));
    const store = new JunctionStore(join(dir, 'junction.db'));
    const token = 'mcp-lookup-resilience-token-0123456';
    const agyId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const codexId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    const brandNewManagedAgyId = '12121212-1212-4121-8121-121212121212';
    const agyMeta = {
      'antigravity.google/conversation_id': agyId,
      'antigravity.google/root_conversation_id': agyId,
      'antigravity.google/artifacts_dir': `/home/kevin/.agent-gateway/accounts/google/test/.gemini/antigravity-cli/brain/${agyId}`,
    };
    const codexMeta = { 'openai/threadId': codexId };

    let mode = 'found';
    let lookupCount = 0;
    const lookupErrors = [];
    const fakeLookup = async ({ lane, nativeId }) => {
      lookupCount += 1;
      if (mode === 'error') {
        return { status: 'error', reason: 'IO gateway lookup timeout', gatewayUrl: 'ws+unix:/tmp/fake.sock:/' };
      }
      if (mode === 'unsupported') {
        return { status: 'unsupported', reason: 'IO gateway does not support notify/lookupSession (403)', gatewayUrl: 'ws+unix:/tmp/fake.sock:/' };
      }
      if (mode === 'not_found') {
        return { status: 'not_found', gatewayUrl: 'ws+unix:/tmp/fake.sock:/' };
      }
      return {
        status: 'found',
        chatId: lane === 'antigravity' ? 'io-chat-agy-1' : 'io-chat-codex-res-1',
        channel: 'production',
        lane,
        nativeId,
        title: lane === 'antigravity' ? 'Advisor Chat' : 'Codex Chat',
        cwd: '/home/kevin/work/junction',
        ephemeral: false,
        gatewayUrl: 'ws+unix:/tmp/fake.sock:/',
      };
    };

    // Server A with TTL cache disabled to exercise every lookup outcome directly
    const httpNoCache = createJunctionHttpServer(store, {
      token,
      ioGateways: [{ socketPath: '/tmp/fake-notify.sock' }],
      ioSessionLookup: fakeLookup,
      ioLookupCacheTtlMs: 0,
      log: (entry) => {
        if (entry.event === 'io_lookup.error') lookupErrors.push(entry);
      },
    });
    await new Promise((resolve) => httpNoCache.listen(0, '127.0.0.1', resolve));
    const urlNoCache = `http://127.0.0.1:${httpNoCache.address().port}/mcp`;

    // Server B with 60s positive cache enabled
    const httpCached = createJunctionHttpServer(store, {
      token,
      ioGateways: [{ socketPath: '/tmp/fake-notify.sock' }],
      ioSessionLookup: fakeLookup,
      ioLookupCacheTtlMs: 60_000,
    });
    await new Promise((resolve) => httpCached.listen(0, '127.0.0.1', resolve));
    const urlCached = `http://127.0.0.1:${httpCached.address().port}/mcp`;

    cleanups.push(async () => {
      httpNoCache.closeIdleConnections?.();
      httpCached.closeIdleConnections?.();
      await new Promise((resolve) => httpNoCache.close(resolve));
      await new Promise((resolve) => httpCached.close(resolve));
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const callMcp = async (mcpUrl, params) => {
      const r = await fetch(mcpUrl, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params }),
      });
      assert.equal(r.status, 200);
      return (await r.json()).result;
    };

    // 1. Register both IO Antigravity and IO Codex cleanly while lookup succeeds
    const agyReg = JSON.parse((await callMcp(urlNoCache, {
      name: 'register',
      arguments: { handle: 'resilient-agy', description: 'IO Antigravity advisor.' },
      _meta: agyMeta,
    })).content[0].text);
    assert.equal(agyReg.agent.platform, 'IO (Antigravity)');
    assert.equal(agyReg.agent.routeKind, 'push-io-antigravity');
    assert.equal(agyReg.agent.meta.ioGateway, true);
    assert.equal(agyReg.agent.meta.ioChatId, 'io-chat-agy-1');

    const codexReg = JSON.parse((await callMcp(urlNoCache, {
      name: 'register',
      arguments: { handle: 'resilient-codex', description: 'IO Codex manager.' },
      _meta: codexMeta,
    })).content[0].text);
    assert.equal(codexReg.agent.platform, 'IO (Codex)');
    assert.equal(codexReg.agent.routeKind, 'push-io-codex');

    // 2. Transient timeout/error on subsequent MCP calls must NEVER downgrade IO (Antigravity) or IO (Codex)
    mode = 'error';
    await callMcp(urlNoCache, { name: 'list_agents', arguments: {}, _meta: agyMeta });
    await callMcp(urlNoCache, { name: 'list_agents', arguments: {}, _meta: codexMeta });
    assert.equal(store.getSessionByHandle('resilient-agy').platform, 'IO (Antigravity)');
    assert.equal(store.getSessionByHandle('resilient-agy').routeKind, 'push-io-antigravity');
    assert.equal(store.getSessionByHandle('resilient-agy').meta.ioGateway, true);
    assert.equal(store.getSessionByHandle('resilient-codex').platform, 'IO (Codex)');
    assert.equal(store.getSessionByHandle('resilient-codex').routeKind, 'push-io-codex');
    assert.equal(lookupErrors.length, 2);

    // 3. Unsupported lookup (older gateway 403) also preserves existing IO route
    mode = 'unsupported';
    await callMcp(urlNoCache, { name: 'list_agents', arguments: {}, _meta: agyMeta });
    assert.equal(store.getSessionByHandle('resilient-agy').platform, 'IO (Antigravity)');
    assert.equal(store.getSessionByHandle('resilient-agy').routeKind, 'push-io-antigravity');

    // 4. Brand-new managed /.agent-gateway/ Antigravity registration during lookup outage still routes push-io-antigravity
    mode = 'error';
    const newAgyReg = JSON.parse((await callMcp(urlNoCache, {
      name: 'register',
      arguments: { handle: 'brand-new-managed-agy', description: 'Registered during transient lookup stall.' },
      _meta: {
        'antigravity.google/conversation_id': brandNewManagedAgyId,
        'antigravity.google/root_conversation_id': brandNewManagedAgyId,
        'antigravity.google/artifacts_dir': `/home/kevin/.agent-gateway/accounts/google/test/.gemini/antigravity-cli/brain/${brandNewManagedAgyId}`,
      },
    })).content[0].text);
    assert.equal(newAgyReg.agent.routeKind, 'push-io-antigravity');
    assert.equal(newAgyReg.agent.meta.ioGateway, undefined);

    // 5. Verified not_found DOES downgrade (e.g., conversation genuinely moved out of IO)
    mode = 'not_found';
    await callMcp(urlNoCache, { name: 'list_agents', arguments: {}, _meta: agyMeta });
    assert.equal(store.getSessionByHandle('resilient-agy').platform, 'Antigravity CLI');
    assert.equal(store.getSessionByHandle('resilient-agy').routeKind, 'pull-antigravity');
    assert.equal(store.getSessionByHandle('resilient-agy').meta.ioGateway, false);

    // 6. Positive TTL cache serves repeated (lane, nativeId) calls without hitting notify.sock again
    mode = 'found';
    lookupCount = 0;
    await callMcp(urlCached, { name: 'list_agents', arguments: {}, _meta: agyMeta });
    assert.equal(lookupCount, 1);
    assert.equal(store.getSessionByHandle('resilient-agy').platform, 'IO (Antigravity)');
    mode = 'error';
    await callMcp(urlCached, { name: 'list_agents', arguments: {}, _meta: agyMeta });
    assert.equal(lookupCount, 1); // served from positive cache
    assert.equal(store.getSessionByHandle('resilient-agy').platform, 'IO (Antigravity)');
  });

  it('keeps executable bits and node shebang on every bin and scripts entrypoint', () => {
    const v2Root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    for (const sub of ['bin', 'scripts']) {
      const dir = join(v2Root, sub);
      for (const file of readdirSync(dir).filter((f) => f.endsWith('.mjs'))) {
        const full = join(dir, file);
        const mode = statSync(full).mode;
        assert.notEqual(mode & 0o111, 0, `${sub}/${file} must have executable bit set`);
        const firstLine = readFileSync(full, 'utf8').split('\n', 1)[0];
        assert.equal(firstLine, '#!/usr/bin/env node', `${sub}/${file} must start with #!/usr/bin/env node`);
      }
    }
  });
});
