import { existsSync, readFileSync } from 'node:fs';
import WebSocket from 'ws';

function readOptionalToken(tokenFile) {
  if (!tokenFile || !existsSync(tokenFile)) return null;
  const value = readFileSync(tokenFile, 'utf8').trim();
  return value || null;
}

/**
 * Send a lane-generic `input/notify` notice to an IO Agent Gateway over WebSocket.
 *
 * Returns:
 *   { status: 'delivered', inputSeq, gatewayUrl }
 *   { status: 'not_found', gatewayUrl }     // 404: this gateway does not own (lane, nativeId)
 *   { status: 'error', reason, gatewayUrl } // transient network/protocol failure
 */
export async function sendIoGatewayNotify({
  gatewayUrl,
  tokenFile = null,
  lane,
  nativeId,
  clientId,
  input,
  title = '',
  sender = 'junction',
  timeoutMs = 15_000,
}) {
  const token = readOptionalToken(tokenFile);
  const headers = token ? { 'x-io-gateway-token': token } : undefined;
  const boundedInput = input.length > 4000 ? `${input.slice(0, 3980)}\n[truncated]` : input;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws.close(); } catch { /* ignore */ }
      resolve(value);
    };

    const ws = new WebSocket(gatewayUrl, { headers, handshakeTimeout: timeoutMs });
    const timer = setTimeout(() => {
      finish({ status: 'error', reason: 'IO gateway timeout', gatewayUrl });
    }, timeoutMs);

    ws.on('open', () => {
      try {
        ws.send(JSON.stringify({
          id: 1,
          method: 'input/notify',
          params: {
            lane,
            nativeId,
            clientId,
            sender,
            input: boundedInput,
            ...(title ? { title: title.slice(0, 200) } : {}),
          },
        }));
      } catch (err) {
        finish({ status: 'error', reason: `IO gateway send failed: ${err.message}`, gatewayUrl });
      }
    });

    ws.on('message', (data) => {
      let msg;
      try {
        msg = JSON.parse(data.toString('utf8'));
      } catch {
        return;
      }
      if (msg?.id !== 1) return;
      if (msg.error) {
        if (msg.error.code === 404) {
          finish({ status: 'not_found', gatewayUrl });
        } else {
          finish({
            status: 'error',
            reason: `IO gateway error ${msg.error.code ?? 'unknown'}`,
            gatewayUrl,
          });
        }
        return;
      }
      if (typeof msg.result?.inputSeq === 'number') {
        finish({ status: 'delivered', inputSeq: msg.result.inputSeq, gatewayUrl });
      } else {
        finish({ status: 'error', reason: 'IO gateway reply missing inputSeq', gatewayUrl });
      }
    });

    ws.on('unexpected-response', (_req, res) => {
      finish({ status: 'error', reason: `IO gateway handshake HTTP ${res.statusCode}`, gatewayUrl });
    });

    ws.on('error', (err) => {
      const detail = err?.code || err?.message || 'connection error';
      finish({ status: 'error', reason: `IO gateway error (${detail})`, gatewayUrl });
    });

    ws.on('close', () => {
      if (!settled) {
        finish({ status: 'error', reason: 'IO gateway closed before replying', gatewayUrl });
      }
    });
  });
}
