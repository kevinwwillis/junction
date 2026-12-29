import { readFileSync } from 'node:fs';
import { isAbsolute, posix } from 'node:path';
import WebSocket from 'ws';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const NOTIFY_MAX_INPUT_CHARS = 4_000;
const NOTIFY_TITLE_MAX_CHARS = 200;
const TOKEN_INVALID_RE = /[^\x21-\x7e]/;
const UNIX_SOCKET_PATH_INVALID_RE = /[\s\x00-\x1f\x7f:#?]/;
const UNIX_REQ_PATH_INVALID_RE = /[\s\x00-\x1f\x7f#]/;

function validateUnixSocketPath(rawPath, label = rawPath) {
  if (typeof rawPath !== 'string') {
    throw new Error('Unix socket path must be a string');
  }
  const trimmed = rawPath.trim();
  if (
    !trimmed
    || trimmed !== rawPath
    || UNIX_SOCKET_PATH_INVALID_RE.test(trimmed)
    || !posix.isAbsolute(trimmed)
    || trimmed.endsWith('/')
  ) {
    throw new Error(`Invalid Unix socket path: ${label}`);
  }
  const normalized = posix.normalize(trimmed);
  if (normalized === '/' || normalized.endsWith('/')) {
    throw new Error(`Invalid Unix socket path: ${label}`);
  }
  return normalized;
}

/**
 * Formats an absolute POSIX Unix domain socket path as a `ws+unix:` URL
 * compatible with `ws` and local IO gateways.
 */
export function wsUnixUrl(socketPath) {
  if (typeof socketPath !== 'string') {
    throw new Error('Unix socket path must be a string');
  }
  const trimmed = socketPath.trim();
  const normalized = validateUnixSocketPath(trimmed, socketPath);
  const assembled = `ws+unix:${normalized}:/`;
  const parsed = new URL(assembled);
  if (parsed.hash) {
    throw new Error(`Unix socket URL cannot contain a fragment: ${socketPath}`);
  }
  return assembled;
}

/**
 * Parses and validates an IO gateway URL (`ws+unix:...`, loopback `ws://...`,
 * or `wss://...`). Refuses non-loopback plaintext `ws://`, embedded credentials,
 * and URL fragments.
 */
export function parseIoGatewayUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error('IO gateway URL is required');
  }
  const trimmed = rawUrl.trim();
  if (/^ws\+unix:/i.test(trimmed)) {
    let rest = trimmed.slice('ws+unix:'.length);
    if (rest.startsWith('///')) {
      rest = rest.slice(2);
    } else if (rest.startsWith('//')) {
      throw new Error(`Invalid ws+unix URL (unexpected authority): ${rawUrl}`);
    }
    const colonIdx = rest.indexOf(':');
    const rawPath = colonIdx >= 0 ? rest.slice(0, colonIdx) : rest;
    const reqPath = colonIdx >= 0 ? rest.slice(colonIdx + 1) : '/';
    if (!reqPath || !reqPath.startsWith('/') || UNIX_REQ_PATH_INVALID_RE.test(reqPath)) {
      throw new Error(`Invalid ws+unix request path: ${rawUrl}`);
    }
    const normalizedPath = validateUnixSocketPath(rawPath, rawUrl);
    const assembled = `ws+unix:${normalizedPath}:${reqPath}`;
    let parsedUnix;
    try {
      parsedUnix = new URL(assembled);
    } catch {
      throw new Error(`Invalid ws+unix URL: ${rawUrl}`);
    }
    if (parsedUnix.hash) {
      throw new Error(`IO gateway URL cannot contain a fragment: ${rawUrl}`);
    }
    return {
      url: assembled,
      transport: 'unix',
      socketPath: normalizedPath,
      loopback: true,
    };
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid IO gateway URL: ${rawUrl}`);
  }

  if (parsed.hash) {
    throw new Error(`IO gateway URL cannot contain a fragment: ${rawUrl}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('IO gateway URL cannot contain embedded credentials');
  }

  if (parsed.protocol === 'wss:') {
    return {
      url: parsed.toString(),
      transport: 'tcp',
      loopback: LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase()),
    };
  }

  if (parsed.protocol !== 'ws:') {
    throw new Error(`IO gateway URL must use ws+unix:, loopback ws://, or wss:// (got ${parsed.protocol})`);
  }

  const host = parsed.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error(`Refusing non-loopback plaintext ws:// IO gateway URL: ${parsed.hostname}`);
  }

  return {
    url: parsed.toString(),
    transport: 'tcp',
    loopback: true,
  };
}

function readTokenFileStrict(tokenFile) {
  if (typeof tokenFile !== 'string' || !tokenFile.trim()) {
    throw new Error('IO gateway token file path cannot be empty');
  }
  const trimmedPath = tokenFile.trim();
  if (!isAbsolute(trimmedPath)) {
    throw new Error(`IO gateway token file must be an absolute path: ${tokenFile}`);
  }
  let raw;
  try {
    raw = readFileSync(trimmedPath, 'utf8');
  } catch (err) {
    const code = err?.code;
    throw new Error(`Failed to read IO gateway token file ${trimmedPath}${code ? ` (${code})` : ''}`);
  }
  const token = raw.trim();
  if (!token || TOKEN_INVALID_RE.test(token)) {
    throw new Error(`IO gateway token file ${trimmedPath} is empty or invalid`);
  }
  return token;
}

/**
 * Resolves and validates an IO gateway target (`socketPath` or `url`/`gatewayUrl`)
 * without reading tokens yet.
 */
export function resolveIoGatewayTarget({ gatewayUrl = null, url = null, socketPath = null } = {}) {
  const rawUrl = url ?? gatewayUrl ?? null;
  if (rawUrl && socketPath) {
    throw new Error('Specify either url or socketPath for an IO gateway, not both');
  }
  const candidate = socketPath ? wsUnixUrl(socketPath) : rawUrl;
  if (!candidate) {
    throw new Error('IO gateway requires either url or socketPath');
  }
  return parseIoGatewayUrl(candidate);
}

/**
 * Send a lane-generic `input/notify` notice to an IO Agent Gateway over a
 * local Unix domain socket (`socketPath` / `ws+unix:`) or loopback WebSocket.
 *
 * When `wake === false`, probes `notify/capabilities` over the same WebSocket
 * first and fails closed (`status: 'unsupported'`) unless the gateway explicitly
 * advertises `capabilities.silentNotify === true`. The gateway replies with
 * either `deferred: true` (queued until the next real turn) or
 * `deferred: false` + numeric `inputSeq` (joined an already-running real turn).
 *
 * Returns:
 *   { status: 'delivered', inputSeq, deferred, queuedCount?, wakeDisposition?, gatewayUrl }
 *   { status: 'held', reason, wakeDisposition?, gatewayUrl }
 *   { status: 'not_found', gatewayUrl }     // 404: this gateway does not own (lane, nativeId)
 *   { status: 'unsupported', reason, gatewayUrl } // wake:false refused fail-closed by older gateway
 *   { status: 'error', reason, gatewayUrl, authError? } // network/auth/protocol failure
 */
export async function sendIoGatewayNotify({
  gatewayUrl = null,
  socketPath = null,
  tokenFile = null,
  lane = null,
  nativeId = null,
  chatId = null,
  clientId,
  input,
  title = '',
  sender = 'junction',
  wake = true,
  meta = null,
  timeoutMs = 15_000,
}) {
  const fallbackUrl = gatewayUrl || socketPath || '';
  if (typeof wake !== 'boolean') {
    return {
      status: 'error',
      reason: 'IO gateway wake option must be a boolean',
      gatewayUrl: fallbackUrl,
      authError: false,
    };
  }
  const hasChatId = typeof chatId === 'string' && chatId.trim().length > 0;
  const hasLaneNative = typeof lane === 'string' && lane.trim().length > 0
    && typeof nativeId === 'string' && nativeId.trim().length > 0;
  if (!hasChatId && !hasLaneNative) {
    return {
      status: 'error',
      reason: 'IO gateway notify requires either chatId or (lane, nativeId)',
      gatewayUrl: fallbackUrl,
      authError: false,
    };
  }
  let target;
  try {
    target = resolveIoGatewayTarget({ gatewayUrl, socketPath });
  } catch (err) {
    return {
      status: 'error',
      reason: err instanceof Error ? err.message : String(err),
      gatewayUrl: fallbackUrl,
      authError: false,
    };
  }

  let token = null;
  if (tokenFile !== null && tokenFile !== undefined) {
    try {
      token = readTokenFileStrict(tokenFile);
    } catch (err) {
      return {
        status: 'error',
        reason: err instanceof Error ? err.message : String(err),
        gatewayUrl: target.url,
        authError: true,
      };
    }
  }

  if (typeof input !== 'string' || !input || input.includes('\0')) {
    return {
      status: 'error',
      reason: 'IO gateway input must be a non-empty string without NUL bytes',
      gatewayUrl: target.url,
      authError: false,
    };
  }

  const headers = token ? { 'x-io-gateway-token': token } : undefined;
  const boundedInput = input.length > NOTIFY_MAX_INPUT_CHARS
    ? `${input.slice(0, NOTIFY_MAX_INPUT_CHARS - 20)}\n[truncated]`
    : input;
  const boundedTitle = typeof title === 'string' ? title.trim().slice(0, NOTIFY_TITLE_MAX_CHARS) : '';

  return new Promise((resolve) => {
    let settled = false;
    let ws = null;
    let timer = null;
    let phase = wake ? 'notify' : 'capabilities';
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { ws?.close(); } catch { /* ignore */ }
      resolve(value);
    };

    const sendNotifyFrame = () => {
      phase = 'notify';
      const targetParams = hasLaneNative
        ? { lane, nativeId }
        : { chatId: chatId.trim() };
      ws.send(JSON.stringify({
        id: 1,
        method: 'input/notify',
        params: {
          ...targetParams,
          clientId,
          sender,
          input: boundedInput,
          ...(wake === false ? { wake: false } : {}),
          ...(boundedTitle ? { title: boundedTitle } : {}),
          ...(meta && typeof meta === 'object' ? { meta } : {}),
        },
      }));
    };

    try {
      ws = new WebSocket(target.url, {
        ...(headers ? { headers } : {}),
        handshakeTimeout: timeoutMs,
      });
    } catch (err) {
      finish({
        status: 'error',
        reason: `IO gateway connect error: ${err instanceof Error ? err.message : String(err)}`,
        gatewayUrl: target.url,
        authError: false,
      });
      return;
    }

    timer = setTimeout(() => {
      finish({ status: 'error', reason: 'IO gateway timeout', gatewayUrl: target.url, authError: false });
    }, timeoutMs);

    ws.on('open', () => {
      try {
        if (wake === false) {
          ws.send(JSON.stringify({
            id: 0,
            method: 'notify/capabilities',
            params: {},
          }));
        } else {
          sendNotifyFrame();
        }
      } catch (err) {
        finish({
          status: 'error',
          reason: `IO gateway send failed: ${err.message}`,
          gatewayUrl: target.url,
          authError: false,
        });
      }
    });

    ws.on('message', (data) => {
      let msg;
      try {
        msg = JSON.parse(data.toString('utf8'));
      } catch {
        return;
      }

      if (phase === 'capabilities') {
        if (msg?.id !== 0 && !(msg?.id === null && msg?.error)) return;
        if (msg.error) {
          if (msg.error.code === 401) {
            finish({
              status: 'error',
              reason: `IO gateway error ${msg.error.code}${msg.error.message ? `: ${msg.error.message}` : ''}`,
              gatewayUrl: target.url,
              authError: true,
            });
            return;
          }
          finish({
            status: 'unsupported',
            reason: `IO gateway does not support notify/capabilities (${msg.error.code ?? 'error'})`,
            gatewayUrl: target.url,
          });
          return;
        }
        if (msg.result?.capabilities?.silentNotify === true) {
          try {
            sendNotifyFrame();
          } catch (err) {
            finish({
              status: 'error',
              reason: `IO gateway send failed: ${err.message}`,
              gatewayUrl: target.url,
              authError: false,
            });
          }
        } else {
          finish({
            status: 'unsupported',
            reason: 'IO gateway does not advertise capabilities.silentNotify',
            gatewayUrl: target.url,
          });
        }
        return;
      }

      if (msg?.id !== 1 && !(msg?.id === null && msg?.error)) return;
      if (msg.error) {
        if (msg.error.code === 404) {
          finish({ status: 'not_found', gatewayUrl: target.url });
        } else {
          const isAuth = msg.error.code === 401 || msg.error.code === 403;
          finish({
            status: 'error',
            reason: `IO gateway error ${msg.error.code ?? 'unknown'}${msg.error.message ? `: ${msg.error.message}` : ''}`,
            gatewayUrl: target.url,
            authError: isAuth,
          });
        }
        return;
      }
      const wakeDisposition = typeof msg.result?.wakeDisposition === 'string' && msg.result.wakeDisposition.trim()
        ? msg.result.wakeDisposition.trim().slice(0, 64)
        : null;
      if (msg.result?.held === true) {
        finish({
          status: 'held',
          reason: typeof msg.result.reason === 'string' && msg.result.reason.trim()
            ? msg.result.reason.trim().slice(0, 300)
            : 'Held by IO gateway',
          wakeDisposition: wakeDisposition || 'held',
          gatewayUrl: target.url,
        });
        return;
      }
      if (wake === false) {
        if (msg.result?.deferred === true) {
          finish({
            status: 'delivered',
            deferred: true,
            inputSeq: typeof msg.result.inputSeq === 'number' ? msg.result.inputSeq : null,
            queuedCount: typeof msg.result.queuedCount === 'number' ? msg.result.queuedCount : null,
            ...(wakeDisposition ? { wakeDisposition } : {}),
            gatewayUrl: target.url,
          });
        } else if (msg.result?.deferred === false && typeof msg.result?.inputSeq === 'number') {
          finish({
            status: 'delivered',
            deferred: false,
            inputSeq: msg.result.inputSeq,
            ...(wakeDisposition ? { wakeDisposition } : {}),
            gatewayUrl: target.url,
          });
        } else {
          finish({
            status: 'unsupported',
            reason: 'IO gateway silent notify reply missing valid deferred boolean (or inputSeq when deferred: false)',
            gatewayUrl: target.url,
          });
        }
        return;
      }
      if (typeof msg.result?.inputSeq === 'number') {
        finish({
          status: 'delivered',
          deferred: false,
          inputSeq: msg.result.inputSeq,
          ...(wakeDisposition ? { wakeDisposition } : {}),
          gatewayUrl: target.url,
        });
      } else {
        finish({
          status: 'error',
          reason: 'IO gateway reply missing inputSeq',
          gatewayUrl: target.url,
          authError: false,
        });
      }
    });

    ws.on('unexpected-response', (_req, res) => {
      const code = res.statusCode ?? 0;
      const isAuth = code === 401 || code === 403;
      finish({
        status: 'error',
        reason: `IO gateway handshake HTTP ${code}`,
        gatewayUrl: target.url,
        authError: isAuth,
      });
    });

    ws.on('error', (err) => {
      const errCode = err?.code;
      const isAuth = target.transport === 'unix' && (errCode === 'EACCES' || errCode === 'EPERM');
      const detail = errCode || err?.message || 'connection error';
      finish({
        status: 'error',
        reason: `IO gateway error (${detail})`,
        gatewayUrl: target.url,
        authError: isAuth,
      });
    });

    ws.on('close', () => {
      if (!settled) {
        finish({
          status: 'error',
          reason: 'IO gateway closed before replying',
          gatewayUrl: target.url,
          authError: false,
        });
      }
    });
  });
}

const VALID_IO_LANES = new Set(['claude', 'codex', 'antigravity', 'opencode']);

/**
 * Query IO Agent Gateway's read-only `notify/lookupSession` RPC over `notify.sock`
 * (or loopback WS) by `{ lane, nativeId }` or `{ chatId }`.
 *
 * Returns:
 *   { status: 'found', chatId, channel, lane, nativeId, title, cwd, ephemeral, gatewayUrl }
 *   { status: 'not_found', gatewayUrl }
 *   { status: 'unsupported', reason, gatewayUrl }
 *   { status: 'error', reason, gatewayUrl, authError? }
 */
export async function lookupIoGatewaySession({
  gatewayUrl = null,
  socketPath = null,
  tokenFile = null,
  lane = null,
  nativeId = null,
  chatId = null,
  timeoutMs = 5_000,
}) {
  const fallbackUrl = gatewayUrl || socketPath || '';
  const hasChatId = typeof chatId === 'string' && chatId.trim().length > 0;
  const hasLanePair = typeof lane === 'string' && VALID_IO_LANES.has(lane) && typeof nativeId === 'string' && nativeId.trim().length > 0;
  if (!hasChatId && !hasLanePair) {
    return {
      status: 'error',
      reason: 'lookupIoGatewaySession requires chatId or (lane, nativeId)',
      gatewayUrl: fallbackUrl,
      authError: false,
    };
  }

  let target;
  try {
    target = resolveIoGatewayTarget({ gatewayUrl, socketPath });
  } catch (err) {
    return {
      status: 'error',
      reason: err instanceof Error ? err.message : String(err),
      gatewayUrl: fallbackUrl,
      authError: false,
    };
  }

  let token = null;
  if (tokenFile !== null && tokenFile !== undefined) {
    try {
      token = readTokenFileStrict(tokenFile);
    } catch (err) {
      return {
        status: 'error',
        reason: err instanceof Error ? err.message : String(err),
        gatewayUrl: target.url,
        authError: true,
      };
    }
  }

  const headers = token ? { 'x-io-gateway-token': token } : undefined;
  const params = hasChatId
    ? { chatId: chatId.trim().slice(0, 128) }
    : { lane, nativeId: nativeId.trim().slice(0, 200) };

  return new Promise((resolve) => {
    let settled = false;
    let ws = null;
    let timer = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { ws?.close(); } catch { /* ignore */ }
      resolve(value);
    };

    try {
      ws = new WebSocket(target.url, {
        ...(headers ? { headers } : {}),
        handshakeTimeout: timeoutMs,
      });
    } catch (err) {
      finish({
        status: 'error',
        reason: `IO gateway connect error: ${err instanceof Error ? err.message : String(err)}`,
        gatewayUrl: target.url,
        authError: false,
      });
      return;
    }

    timer = setTimeout(() => {
      try { ws?.terminate?.(); } catch { /* ignore */ }
      finish({ status: 'error', reason: 'IO gateway lookup timeout', gatewayUrl: target.url, authError: false });
    }, timeoutMs);

    ws.on('open', () => {
      try {
        ws.send(JSON.stringify({
          id: 1,
          method: 'notify/lookupSession',
          params,
        }));
      } catch (err) {
        finish({
          status: 'error',
          reason: `IO gateway lookup send failed: ${err.message}`,
          gatewayUrl: target.url,
          authError: false,
        });
      }
    });

    ws.on('message', (data) => {
      let msg;
      try {
        msg = JSON.parse(data.toString('utf8'));
      } catch {
        return;
      }
      if (msg?.id !== 1 && !(msg?.id === null && msg?.error)) return;
      if (msg.error) {
        if (msg.error.code === 401) {
          finish({
            status: 'error',
            reason: `IO gateway error ${msg.error.code}${msg.error.message ? `: ${msg.error.message}` : ''}`,
            gatewayUrl: target.url,
            authError: true,
          });
          return;
        }
        finish({
          status: 'unsupported',
          reason: `IO gateway does not support notify/lookupSession (${msg.error.code ?? 'error'})`,
          gatewayUrl: target.url,
        });
        return;
      }
      if (msg.result?.found === true) {
        const resLane = typeof msg.result.lane === 'string' ? msg.result.lane.trim().toLowerCase() : '';
        const resNativeId = typeof msg.result.nativeId === 'string' ? msg.result.nativeId.trim() : '';
        if (!VALID_IO_LANES.has(resLane) || !resNativeId) {
          finish({
            status: 'error',
            reason: 'IO gateway notify/lookupSession reply missing valid lane/nativeId',
            gatewayUrl: target.url,
            authError: false,
          });
          return;
        }
        finish({
          status: 'found',
          chatId: typeof msg.result.chatId === 'string' && msg.result.chatId.trim() ? msg.result.chatId.trim().slice(0, 128) : null,
          channel: typeof msg.result.channel === 'string' && msg.result.channel.trim() ? msg.result.channel.trim().slice(0, 64) : null,
          lane: resLane,
          nativeId: resNativeId.slice(0, 200),
          title: typeof msg.result.title === 'string' && msg.result.title.trim() ? msg.result.title.trim().slice(0, 200) : null,
          cwd: typeof msg.result.cwd === 'string' ? msg.result.cwd : null,
          ephemeral: Boolean(msg.result.ephemeral),
          gatewayUrl: target.url,
        });
        return;
      }
      finish({ status: 'not_found', gatewayUrl: target.url });
    });

    ws.on('unexpected-response', (_req, res) => {
      const code = res.statusCode ?? 0;
      finish({
        status: 'error',
        reason: `IO gateway handshake HTTP ${code}`,
        gatewayUrl: target.url,
        authError: code === 401 || code === 403,
      });
    });

    ws.on('error', (err) => {
      const errCode = err?.code;
      finish({
        status: 'error',
        reason: `IO gateway error (${errCode || err?.message || 'connection error'})`,
        gatewayUrl: target.url,
        authError: target.transport === 'unix' && (errCode === 'EACCES' || errCode === 'EPERM'),
      });
    });

    ws.on('close', () => {
      if (!settled) {
        finish({
          status: 'error',
          reason: 'IO gateway closed before replying',
          gatewayUrl: target.url,
          authError: false,
        });
      }
    });
  });
}
