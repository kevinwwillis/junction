import { createServer } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { JunctionError, requirePlainObject, requireString, requireThat } from './errors.mjs';
import { createJunctionMcpServer, envFromMcpHttpHeaders } from './mcp-server.mjs';
import { lookupIoGatewaySession } from './io-gateway-client.mjs';

export const MAX_BODY_BYTES = 256 * 1024; // 256 KiB transport cap (accommodates 64 KiB UTF-8 body + JSON framing)

export function sha256Hex(token) {
  return createHash('sha256').update(token).digest('hex');
}

function constantTimeEquals(a, b) {
  const bufA = Buffer.from(sha256Hex(a), 'hex');
  const bufB = Buffer.from(sha256Hex(b), 'hex');
  return timingSafeEqual(bufA, bufB);
}

async function readJsonBody(req) {
  const contentType = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  requireThat(contentType === 'application/json', 'Expected Content-Type: application/json', 'INVALID_ARGUMENT', 415);
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    requireThat(total <= MAX_BODY_BYTES, `Request body exceeds ${MAX_BODY_BYTES} bytes`, 'PAYLOAD_TOO_LARGE', 413);
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new JunctionError('INVALID_ARGUMENT', 'Invalid JSON body', 400);
  }
}

function sendJson(res, status, data, extraHeaders = null) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...(extraHeaders || {}),
  });
  res.end(JSON.stringify(data));
}

function dispatchJunctionRpc(store, method, caller, args) {
  switch (method) {
    case 'register':
      return store.register(caller, args);
    case 'unregister':
      return store.unregister(caller, args);
    case 'list_agents':
      return store.listAgents(caller, args);
    case 'send_message':
      return store.sendMessage(caller, args);
    case 'read_messages':
      return store.readMessages(caller, args);
    case 'ack_message':
      return store.ackMessage(caller, args);
    case 'read_receipt':
      return store.readReceipt(caller, args);
    case 'manage_space':
      return store.manageSpace(caller, args);
    case 'feedback':
      return store.submitFeedback(caller, args);
    default:
      throw new JunctionError('INVALID_ARGUMENT', `Unknown RPC method: ${method}`, 400);
  }
}

function normalizeMcpAcceptHeader(req) {
  const raw = typeof req.headers.accept === 'string' ? req.headers.accept.trim() : '';
  const lower = raw.toLowerCase();
  if (!lower || lower.includes('*/*') || lower.includes('application/json')) {
    req.headers.accept = 'application/json, text/event-stream';
  }
}

function parseCaller(body) {
  requireThat(body.caller && typeof body.caller === 'object' && !Array.isArray(body.caller), 'caller object is required');
  const vendor = requireString(body.caller.vendor, 'caller.vendor', { min: 1, max: 40 });
  const nativeId = requireString(body.caller.nativeId, 'caller.nativeId', { min: 1, max: 200 });
  const meta = body.caller.meta && typeof body.caller.meta === 'object' && !Array.isArray(body.caller.meta)
    ? body.caller.meta
    : {};
  return { vendor, nativeId, meta };
}

export function createJunctionHttpServer(store, {
  token,
  claudeBindings = null,
  getClaudeBindings = null,
  ioGateways = [],
  ioSessionLookup = lookupIoGatewaySession,
  ioLookupCacheTtlMs = 60_000,
  log = () => {},
} = {}) {
  requireThat(typeof token === 'string' && token.length >= 16, 'Server token must be at least 16 characters');

  const ioLookupCache = new Map();
  const MAX_IO_LOOKUP_CACHE = 500;
  const cacheTtlMs = Number.isFinite(ioLookupCacheTtlMs) && ioLookupCacheTtlMs > 0 ? ioLookupCacheTtlMs : 0;

  const lookupIoSession = Array.isArray(ioGateways) && ioGateways.length > 0 && typeof ioSessionLookup === 'function'
    ? async ({ lane = null, nativeId = null, chatId = null } = {}) => {
        const cacheKey = cacheTtlMs > 0 && !chatId && lane && nativeId ? `${lane}:${nativeId}` : null;
        if (cacheKey) {
          const cached = ioLookupCache.get(cacheKey);
          if (cached) {
            if (Date.now() < cached.expiresAt) {
              return { ...cached.value };
            }
            ioLookupCache.delete(cacheKey);
          }
        }
        let anyError = false;
        let anyUnsupported = false;
        let lastReason = null;
        for (const gw of ioGateways) {
          if (!gw || (!gw.url && !gw.socketPath)) continue;
          try {
            const res = await ioSessionLookup({
              gatewayUrl: gw.url ?? null,
              socketPath: gw.socketPath ?? null,
              tokenFile: gw.tokenFile ?? null,
              lane,
              nativeId,
              chatId,
            });
            if (res?.status === 'found') {
              const value = { found: true, ...res };
              if (cacheKey) {
                if (ioLookupCache.size >= MAX_IO_LOOKUP_CACHE) {
                  const oldestKey = ioLookupCache.keys().next().value;
                  if (oldestKey !== undefined) ioLookupCache.delete(oldestKey);
                }
                ioLookupCache.set(cacheKey, { value, expiresAt: Date.now() + cacheTtlMs });
              }
              return value;
            }
            if (res?.status === 'error') {
              anyError = true;
              lastReason = res.reason || 'IO gateway lookup error';
            } else if (res?.status === 'unsupported') {
              anyUnsupported = true;
              if (!lastReason) lastReason = res.reason || 'IO gateway lookup unsupported';
            }
          } catch (err) {
            anyError = true;
            lastReason = err instanceof Error ? err.message : String(err);
          }
        }
        if (anyError) {
          log({
            event: 'io_lookup.error',
            lane: lane || null,
            hasChatId: Boolean(chatId),
            reason: lastReason,
          });
          return { found: false, status: 'error', reason: lastReason };
        }
        if (anyUnsupported) {
          return { found: false, status: 'unsupported', reason: lastReason };
        }
        return { found: false, status: 'not_found' };
      }
    : null;

  return createServer({ requestTimeout: 30_000, headersTimeout: 10_000 }, async (req, res) => {
    const started = performance.now();
    try {
      // Never accept cross-origin browser requests on loopback RPC
      requireThat(!req.headers.origin, 'Browser origin requests are rejected', 'FORBIDDEN', 403);

      const authMatch = /^Bearer (\S+)$/.exec(req.headers.authorization || '');
      requireThat(authMatch && constantTimeEquals(authMatch[1], token), 'Authentication required', 'UNAUTHORIZED', 401);

      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const path = url.pathname;

      if (path === '/mcp') {
        if (req.method !== 'POST') {
          return sendJson(
            res,
            405,
            { error: { code: 'METHOD_NOT_ALLOWED', message: 'Stateless MCP endpoint accepts POST only' } },
            { allow: 'POST' }
          );
        }
        const parsedBody = await readJsonBody(req);
        normalizeMcpAcceptHeader(req);
        const mcpEnv = envFromMcpHttpHeaders(req.headers);
        const mcpServer = createJunctionMcpServer({
          claudeBindings,
          getClaudeBindings,
          lookupIoSession,
          statelessHttp: true,
          codexAppAvailable: false,
          env: mcpEnv,
          dispatchRpc: ({ method, caller, args }) => {
            const rpcStarted = performance.now();
            const result = dispatchJunctionRpc(store, method, caller, args);
            log({
              event: 'rpc.ok',
              transport: 'mcp-http',
              method,
              vendor: caller.vendor,
              durationMs: Math.round(performance.now() - rpcStarted),
            });
            return result;
          },
        });
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: true,
        });
        res.setHeader('cache-control', 'no-store');
        try {
          await mcpServer.connect(transport);
          await transport.handleRequest(req, res, parsedBody);
        } finally {
          await transport.close().catch(() => {});
          await mcpServer.close().catch(() => {});
        }
        return;
      }

      if (req.method === 'GET' && path === '/health') {
        return sendJson(res, 200, store.health());
      }

      if (req.method === 'GET' && path === '/api/agents') {
        const space = url.searchParams.get('space') || undefined;
        const query = url.searchParams.get('query') || undefined;
        const includeInactive = url.searchParams.get('includeInactive') === 'true' ? true : undefined;
        const verbose = url.searchParams.get('verbose') === 'false' ? false : true;
        const args = {
          ...(space ? { space } : {}),
          ...(query ? { query } : {}),
          ...(includeInactive ? { includeInactive } : {}),
          verbose,
        };
        return sendJson(res, 200, store.listAgents(null, args));
      }

      if (req.method === 'GET' && path === '/api/receipts') {
        const rawParams = url.searchParams.getAll('messageIds');
        requireThat(rawParams.length > 0, 'messageIds query parameter is required');
        const messageIds = [];
        for (const param of rawParams) {
          for (const part of param.split(',')) {
            const trimmed = part.trim();
            requireThat(trimmed.length > 0, 'messageIds must not contain empty entries');
            messageIds.push(trimmed);
          }
        }
        const batch = store.getReceiptsBatch(messageIds);
        log({
          event: 'receipts.batch',
          requested: messageIds.length,
          found: Object.keys(batch.receipts).length,
          durationMs: Math.round(performance.now() - started),
        });
        return sendJson(res, 200, batch);
      }

      if (req.method === 'GET' && path === '/api/liveness/antigravity') {
        const appDataDir = requireString(url.searchParams.get('appDataDir'), 'appDataDir', { min: 1, max: 500 });
        const sessions = store.listSessionsForLiveness({ vendor: 'antigravity', appDataDir });
        return sendJson(res, 200, { sessions });
      }

      if (req.method === 'POST' && path === '/api/liveness/report') {
        const body = requirePlainObject(await readJsonBody(req), ['reports']);
        const summary = store.applyLivenessReport(body.reports);
        log({ event: 'liveness.report', ...summary, durationMs: Math.round(performance.now() - started) });
        return sendJson(res, 200, summary);
      }

      if (req.method === 'POST' && path === '/api/sessions/rebind') {
        const body = requirePlainObject(await readJsonBody(req), ['fromSessionKey', 'from', 'to', 'reason']);
        const result = store.rebindSession(body);
        log({
          event: 'session.rebind',
          rebound: result.rebound,
          reason: body.reason || result.reason || null,
          handle: result.handle || null,
          retargetedDeliveries: result.retargetedDeliveries,
          requeuedDeliveries: result.requeuedDeliveries,
          durationMs: Math.round(performance.now() - started),
        });
        return sendJson(res, 200, result);
      }

      if (req.method === 'POST' && path === '/api/sessions/provision') {
        const body = requirePlainObject(await readJsonBody(req), [
          'ioChatId', 'vendor', 'nativeId', 'handle', 'displayName', 'description',
          'tags', 'ownedRepos', 'spaces', 'allowUnregisteredSenders',
          'teamRunId', 'workerId', 'sessionTitle', 'meta',
        ]);
        const result = store.provisionSession(body);
        log({
          event: 'session.provision',
          provisioned: result.provisioned,
          alreadyRegistered: result.alreadyRegistered,
          handle: result.handle || null,
          durationMs: Math.round(performance.now() - started),
        });
        return sendJson(res, 200, result);
      }

      if (req.method === 'POST' && path === '/api/sessions/deprovision') {
        const body = requirePlainObject(await readJsonBody(req), [
          'ioChatId', 'sessionKey', 'handle', 'teamRunId', 'workerId', 'reason',
        ]);
        const result = store.deprovisionSession(body);
        log({
          event: 'session.deprovision',
          deprovisioned: result.deprovisioned,
          count: result.count,
          cancelledDeliveries: result.cancelledDeliveries,
          reason: body.reason || null,
          durationMs: Math.round(performance.now() - started),
        });
        return sendJson(res, 200, result);
      }

      if (req.method === 'GET' && path === '/api/feedback') {
        const status = url.searchParams.get('status') || null;
        const limitRaw = url.searchParams.get('limit');
        const limit = limitRaw === null
          ? 50
          : (/^\d+$/.test(limitRaw) ? Number.parseInt(limitRaw, 10) : Number.NaN);
        return sendJson(res, 200, store.listFeedback({ status, limit }));
      }

      if (req.method === 'POST' && path === '/api/feedback/status') {
        const body = requirePlainObject(await readJsonBody(req), ['id', 'status']);
        const updated = store.updateFeedbackStatus(body);
        log({ event: 'feedback.status', feedbackId: updated.feedbackId, status: updated.status, durationMs: Math.round(performance.now() - started) });
        return sendJson(res, 200, updated);
      }

      if (req.method === 'POST' && path === '/api/rpc') {
        const body = requirePlainObject(await readJsonBody(req), ['method', 'caller', 'args']);
        const method = requireString(body.method, 'method', { min: 1, max: 60 });
        const caller = parseCaller(body);
        const args = body.args === undefined ? {} : body.args;

        const result = dispatchJunctionRpc(store, method, caller, args);
        log({ event: 'rpc.ok', method, vendor: caller.vendor, durationMs: Math.round(performance.now() - started) });
        return sendJson(res, 200, result);
      }

      if (req.method === 'POST' && path === '/api/deliveries/claim') {
        const body = requirePlainObject(await readJsonBody(req), [
          'routeKinds', 'owner', 'nativeIds', 'appDataDir', 'limit', 'leaseMs', 'includeSent',
        ]);
        const deliveries = store.claimDeliveries(body);
        return sendJson(res, 200, { deliveries });
      }

      if (req.method === 'POST' && path === '/api/deliveries/complete') {
        const body = requirePlainObject(await readJsonBody(req), [
          'deliveryId', 'leaseId', 'outcome', 'evidence', 'error', 'retryAfterMs', 'nextRouteKind', 'incrementAttempt',
        ]);
        const result = store.completeLease(
          requireString(body.deliveryId, 'deliveryId'),
          requireString(body.leaseId, 'leaseId'),
          {
            outcome: body.outcome,
            evidence: body.evidence ?? null,
            error: body.error ?? null,
            retryAfterMs: body.retryAfterMs ?? 0,
            nextRouteKind: body.nextRouteKind ?? null,
            incrementAttempt: body.incrementAttempt ?? false,
          }
        );
        return sendJson(res, 200, result);
      }

      throw new JunctionError('NOT_FOUND', `Unknown route: ${req.method} ${path}`, 404);
    } catch (error) {
      const isKnown = error instanceof JunctionError;
      const status = isKnown ? error.status : 500;
      const code = isKnown ? error.code : 'INTERNAL_ERROR';
      const message = isKnown ? error.message : 'Internal server error';
      log({
        event: 'http.error',
        code,
        status,
        durationMs: Math.round(performance.now() - started),
        ...(!isKnown ? { detail: String(error?.message || error).slice(0, 300) } : {}),
      });
      if (res.headersSent || res.writableEnded) return;
      return sendJson(res, status, { error: { code, message } });
    }
  });
}
