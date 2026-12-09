import { isDeepStrictEqual } from 'node:util';

let cachedServicePromise = null;
async function loadOpenCodeService() {
  if (!cachedServicePromise) {
    cachedServicePromise = import('@opencode/client/service')
      .then((m) => m.Service)
      .catch(() => null);
  }
  return cachedServicePromise;
}

/**
 * Push a durable synthetic wake input to a standalone OpenCode 2 server.
 *
 * OpenCode returns the prior event unchanged when a message ID is reused with
 * different text, so we verify id, sessionID, type, delivery, and deep-equal
 * payload (key-order independent) before confirming delivery.
 */
export async function sendOpenCodeSynthetic({
  sessionId,
  deliveryId,
  messageId,
  text,
  serviceFile = null,
  discover = null,
  headersFor = null,
  fetchImpl = fetch,
  timeoutMs = 15_000,
}) {
  let discoverFn = discover;
  let headersFn = headersFor;
  if (!discoverFn || !headersFn) {
    const Service = await loadOpenCodeService();
    if (!Service) {
      return { status: 'error', reason: 'Optional dependency @opencode/client is not installed' };
    }
    discoverFn = discoverFn || ((opts) => Service.discover(opts));
    headersFn = headersFn || ((endpoint) => Service.headers(endpoint));
  }
  let endpoint;
  try {
    endpoint = await discoverFn(serviceFile ? { file: serviceFile } : {});
  } catch (err) {
    return { status: 'error', reason: `OpenCode discovery failed: ${err.message}` };
  }
  if (!endpoint?.url) {
    return { status: 'error', reason: 'No running standalone OpenCode service discovered' };
  }

  const payload = {
    id: `msg_jnc_${deliveryId}`,
    text,
    description: 'Junction message',
    metadata: { junctionMessageId: messageId, junctionDeliveryId: deliveryId },
    delivery: 'queue',
    resume: true,
  };

  let response;
  try {
    const targetUrl = new URL(`/api/session/${encodeURIComponent(sessionId)}/synthetic`, endpoint.url);
    response = await fetchImpl(targetUrl, {
      method: 'POST',
      headers: {
        ...headersFn(endpoint),
        'content-type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return { status: 'error', reason: 'OpenCode HTTP request unavailable' };
  }

  if (response.status === 404) {
    return { status: 'failed', reason: 'OpenCode session not found (404)' };
  }
  if (!response.ok) {
    return { status: 'error', reason: `OpenCode returned HTTP ${response.status}` };
  }

  try {
    const body = await response.json();
    const admitted = body?.data ?? body;
    const expectedPayload = {
      text: payload.text,
      description: payload.description,
      metadata: payload.metadata,
    };
    const valid = admitted?.id === payload.id
      && admitted?.sessionID === sessionId
      && admitted?.type === 'synthetic'
      && admitted?.delivery === 'queue'
      && isDeepStrictEqual(admitted?.payload, expectedPayload);

    if (!valid) {
      return { status: 'error', reason: 'OpenCode did not confirm exact destination and payload' };
    }
    return {
      status: 'delivered',
      evidence: {
        source: 'opencode-synthetic',
        eventId: admitted.id,
        sessionId,
      },
    };
  } catch {
    return { status: 'error', reason: 'OpenCode returned malformed JSON response' };
  }
}

/**
 * Passive zero-token read-only inspection of a standalone OpenCode session.
 * Returns { status: 'alive', title, updatedAt } | { status: 'not_found' } | { status: 'error', reason }.
 */
export async function inspectOpenCodeSession({
  sessionId,
  serviceFile = null,
  discover = null,
  headersFor = null,
  fetchImpl = fetch,
  timeoutMs = 10_000,
}) {
  let discoverFn = discover;
  let headersFn = headersFor;
  if (!discoverFn || !headersFn) {
    const Service = await loadOpenCodeService();
    if (!Service) {
      return { status: 'error', reason: 'Optional dependency @opencode/client is not installed' };
    }
    discoverFn = discoverFn || ((opts) => Service.discover(opts));
    headersFn = headersFn || ((endpoint) => Service.headers(endpoint));
  }
  let endpoint;
  try {
    endpoint = await discoverFn(serviceFile ? { file: serviceFile } : {});
  } catch (err) {
    return { status: 'error', reason: `OpenCode discovery failed: ${err.message}` };
  }
  if (!endpoint?.url) {
    return { status: 'error', reason: 'No running standalone OpenCode service discovered' };
  }

  let response;
  try {
    const targetUrl = new URL(`/api/session/${encodeURIComponent(sessionId)}`, endpoint.url);
    response = await fetchImpl(targetUrl, {
      method: 'GET',
      headers: headersFn(endpoint),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return { status: 'error', reason: 'OpenCode HTTP request unavailable' };
  }

  if (response.status === 404) {
    return { status: 'not_found' };
  }
  if (!response.ok) {
    return { status: 'error', reason: `OpenCode returned HTTP ${response.status}` };
  }

  try {
    const body = await response.json();
    const data = body?.data ?? body;
    if (!data || typeof data !== 'object' || data.id !== sessionId) {
      return { status: 'error', reason: 'OpenCode response did not confirm session ID' };
    }
    const title = typeof data.title === 'string' && data.title.trim() ? data.title.trim() : null;
    const rawUpdated = data?.time?.updated ?? data?.updatedAt ?? null;
    let updatedAt = null;
    if (typeof rawUpdated === 'number' && Number.isFinite(rawUpdated)) {
      const ms = rawUpdated > 1e12 ? rawUpdated : rawUpdated * 1000;
      updatedAt = new Date(ms).toISOString();
    } else if (typeof rawUpdated === 'string' && Number.isFinite(Date.parse(rawUpdated))) {
      updatedAt = new Date(Date.parse(rawUpdated)).toISOString();
    }
    return { status: 'alive', title, updatedAt };
  } catch {
    return { status: 'error', reason: 'OpenCode returned malformed JSON response' };
  }
}
