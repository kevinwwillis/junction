import { dirname, isAbsolute, join, basename } from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { JunctionError } from './errors.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const JUNCTION_V2_INSTRUCTIONS = [
  'Junction is a local cross-vendor, cross-project agent Phonebook and messaging hub (Antigravity, Claude Code, OpenCode, Codex) with automatic idle wake.',
  'Standing project/topic managers register once with `register` using a `<domain>-<role>` handle (not a bare repo name), a pure job-title `displayName` (no vendor suffix; `platform` is auto-detected), `ownedRepos`, `tags`, and a 1-2 sentence `description` ("Manages <scope>. Contact me for <requests>.").',
  'Subagents and throwaway chats do not register.',
  'IO lists standing team members automatically — do not pick a handle or unregister while on the team; when IO asks, call `register` with only `description` (plus `displayName` if IO names one), in your own words, never your job text.',
  'Use `list_agents` (compact index by default; pass multi-word `query` for filtered results with full descriptions, or `verbose: true` for diagnostics) to discover peers; `send_message` wakes idle recipients automatically (full text inline <1,500 chars; doorbell + `read_messages` >=1,500 chars up to 64 KB); call `ack_message` after reading and never poll `read_receipt` in a loop.',
  'You cannot message an unregistered session — if a peer is not in `list_agents`, ask the user to have that agent register first.',
  'Pass `takeover: true` only when intentionally replacing an active owner (transfers their unread messages for that handle to you); call `unregister` when stepping down.',
  'Hit a bug, friction, or missing feature in Junction? Call `feedback` (works even if unregistered) to send bug reports or feature requests directly to `junction-manager`.',
  'You do not need to read internal architecture docs to use Junction.',
].join(' ');

const toolDef = (name, description, properties, required = []) => ({
  name,
  description,
  inputSchema: {
    type: 'object',
    properties,
    required,
    additionalProperties: false,
  },
});

export const JUNCTION_V2_TOOLS = [
  toolDef(
    'register',
    'Register or update this session in the Junction Phonebook. Every standing project/topic manager should register with a clear <domain>-<role> handle (never a bare repo name), a pure job-title displayName (no vendor suffix — platform is auto-detected), ownedRepos, tags, and a 1-2 sentence description stating what you manage and when other agents should contact you. Omitted optional fields are preserved on re-register. Claiming an active handle held by another session requires takeover: true (which audits, notifies the displaced session if live, and transfers unacknowledged messages for that handle to you); dormant/offline handles can be claimed without takeover: true.',
    {
      handle: {
        type: 'string',
        description: 'Lowercase <domain>-<role> slug naming your ROLE, not a bare repo name (e.g. "api-manager", "frontend-manager", "junction-manager" — never bare "my-repo"). Must match ^[a-z][a-z0-9-]{0,49}$. Required on initial registration; optional when updating your already-registered session (e.g. refreshing your description).',
      },
      displayName: {
        type: 'string',
        description: 'Pure human job title for this role (e.g. "Backend API Manager", "Docs Maintainer"). Do NOT append "(Antigravity)" or other vendor suffixes — Junction auto-detects platform.',
      },
      description: {
        type: 'string',
        description: 'Required on initial registration (1-2 sentences written for OTHER agents). Pattern: "Manages <ongoing systems/repos/decisions>. Contact me for <concrete requests>." Preserved automatically on partial re-register; passing description updates descriptionUpdatedAt and marks it agent-authored.',
      },
      tags: {
        type: 'array',
        items: { type: 'string' },
        maxItems: 20,
        description: 'Optional short lowercase topic keywords for Phonebook search (e.g. ["api", "postgres", "auth", "docker"]).',
      },
      ownedRepos: {
        type: 'array',
        items: { type: 'string' },
        maxItems: 20,
        description: 'Optional repo or folder paths this agent owns (e.g. ["~/projects/backend", "~/projects/web"]).',
      },
      workspace: {
        type: 'string',
        description: 'Optional single repo/folder path alias merged into ownedRepos.',
      },
      spaces: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional extra space IDs to join in addition to "general".',
      },
      takeover: {
        type: 'boolean',
        description: 'Pass true only when intentionally replacing an active owner (transfers their unread messages for this handle to you). Not required for dormant or offline handles.',
      },
      allowUnregisteredSenders: {
        type: 'boolean',
        description: 'Optional opt-in open-intake flag (default false, preserved on partial re-register). When true, unregistered sessions (e.g. ad-hoc chats or subagents) may send direct messages to your handle in space "general" without registering a Phonebook handle, and you can replyTo wake them back ephemerally.',
      },
    }
  ),
  toolDef(
    'unregister',
    'Cleanly step down from Junction: releases your handle, removes space memberships, and marks this session deregistered while keeping historical receipts and audit logs intact.',
    {}
  ),
  toolDef(
    'list_agents',
    'Browse or search the Junction Phonebook. Returns a compact index by default (handle, displayName, status, tags, ownedRepos; active first, then dormant) to save context tokens. Pass query (space-separated keywords, all must match) to filter and include full description and platform; pass verbose: true for full diagnostic metadata (sessionKey, routeKind, sessionTitle, unreadCount, registeredAt, lastSeenAt, lastContactAgo, spaces, and you.meta).',
    {
      space: { type: 'string', description: 'Optional space ID to filter by.' },
      query: { type: 'string', description: 'Optional case-insensitive multi-word search (space-separated tokens, all must match across handle, displayName, description, tags, ownedRepos, platform, and sessionTitle). Matching agents include full description and platform.' },
      includeInactive: { type: 'boolean', description: 'Also include offline and deregistered sessions.' },
      includeUnnamed: { type: 'boolean', description: 'Include sessions whose handle was displaced by a takeover.' },
      verbose: { type: 'boolean', description: 'Return full diagnostic metadata per agent (sessionKey, routeKind, sessionTitle, unreadCount, timestamps, spaces, full you.meta). Defaults to false (compact index).' },
    }
  ),
  toolDef(
    'send_message',
    'Send a message to one or more registered agents (by handle or sessionKey), reply to a message, or broadcast to agents in a space. Short messages (<1,500 chars) wake the recipient with the full text inline; longer messages (up to 64 KB) send a doorbell with a preview. Set wake: false (or send to a space with defaultWake: false) for silent/no-wake delivery: never wakes idle sessions; on IO it joins an already-running real turn (otherwise deferred until the next real turn), and on non-IO runtimes it parks in Junction inbox for read_messages (explicit wake: true overrides a silent space default). Unregistered callers may send direct messages (and replyTo replies from them) in space "general" only to recipients registered with allowUnregisteredSenders: true; those managers can replyTo to wake the unregistered sender natively without registering them.',
    {
      recipients: { type: 'array', items: { type: 'string' }, minItems: 0, maxItems: 64, description: 'Recipient handles or sessionKeys (can reach both active and dormant agents). Omit when using broadcast: true or replying to the original sender. On IO-managed team spaces, recipients may be [] (or omitted) to post a numbered team note without waking anyone.' },
      text: { type: 'string', minLength: 1, maxLength: 65536, description: 'Message text (up to 64 KB).' },
      space: { type: 'string', description: 'Target space ID (defaults to "general", or inferred from replyTo).' },
      replyTo: { type: 'string', description: 'Optional messageId being replied to.' },
      broadcast: { type: 'boolean', description: 'Send to all other active registered members in the space (when wake is false, also queues silently for dormant members; skips offline/deregistered agents).' },
      wake: { type: 'boolean', description: 'Whether to wake idle recipients (defaults to the target space\'s defaultWake, which is true unless configured false). Set false for silent/no-wake delivery; set true to override a silent space default for urgent messages.' },
      delivery: { type: 'string', enum: ['queue', 'steer'], description: 'Optional delivery mode for active turns on IO team spaces ("queue" default, or "steer" for urgent mid-turn steering).' },
      clientMessageId: { type: 'string', description: 'Optional idempotency key for safe retries.' },
    },
    ['text']
  ),
  toolDef(
    'read_messages',
    'Read messages addressed to this session (unread inbox by default, or a specific messageId), or read shared numbered history in a team space you belong to (pass space + scope:"space" or afterSeq/beforeSeq).',
    {
      messageId: { type: 'string', description: 'Fetch a specific message addressed to this session.' },
      space: { type: 'string', description: 'Filter inbox by space ID, or target space for scope:"space" numbered history.' },
      scope: { type: 'string', enum: ['inbox', 'space'], description: 'Read mode: "inbox" (default, messages addressed to you) or "space" (full shared numbered history for a team space you belong to).' },
      afterSeq: { type: 'integer', minimum: 0, description: 'Return numbered space messages with seq > afterSeq (implies scope:"space"; requires space).' },
      beforeSeq: { type: 'integer', minimum: 1, description: 'Return numbered space messages with seq < beforeSeq (implies scope:"space"; requires space).' },
      unreadOnly: { type: 'boolean', description: 'Only return unacknowledged messages in inbox mode (default true unless messageId is set).' },
      limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Max messages to return (default 20 in inbox mode, 30 in space mode; max 50 inbox / 100 space).' },
      markAck: { type: 'boolean', description: 'If true, acknowledge returned messages addressed to you in the same call.' },
    }
  ),
  toolDef(
    'ack_message',
    'Explicitly acknowledge one or more messages addressed to this session after reading them.',
    {
      messageId: { type: 'string', description: 'Single messageId to acknowledge.' },
      messageIds: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 50, description: 'Multiple messageIds to acknowledge.' },
    }
  ),
  toolDef(
    'read_receipt',
    'Inspect per-recipient delivery states (queued, leased, sent, delivered, deferred, held, acknowledged, failed) and diagnostics for a message you sent or received.',
    {
      messageId: { type: 'string', description: 'Message ID to inspect.' },
    },
    ['messageId']
  ),
  toolDef(
    'manage_space',
    'List, create, join, leave, or update named Junction spaces (including optional defaultWake: false for silent-by-default spaces).',
    {
      action: { type: 'string', enum: ['list', 'create', 'join', 'leave', 'update'] },
      space: { type: 'string', description: 'Space ID (required for create, join, leave, update).' },
      name: { type: 'string', description: 'Optional display name when creating or updating a space.' },
      defaultWake: { type: 'boolean', description: 'Optional default wake behavior for messages in this space (default true; valid on create/update; cannot be set false on "general").' },
    },
    ['action']
  ),
  toolDef(
    'feedback',
    'Send Junction bug reports, friction notes, or feature requests directly to junction-manager (stored durably and wakes junction-manager). Works even if this session is not registered in Junction.',
    {
      kind: {
        type: 'string',
        enum: ['bug', 'feature', 'friction', 'suggestion'],
        description: 'Category of feedback (default "suggestion").',
      },
      summary: {
        type: 'string',
        minLength: 1,
        maxLength: 200,
        description: 'Short one-line summary of the issue, friction, or feature request.',
      },
      details: {
        type: 'string',
        minLength: 1,
        maxLength: 8192,
        description: 'Concrete details (up to 8 KiB UTF-8): what you tried, what happened vs. expected, or what capability would help.',
      },
      tool: {
        type: 'string',
        minLength: 1,
        maxLength: 60,
        description: 'Optional Junction tool or surface this relates to (e.g. "register", "list_agents", "send_message", "wake", "opencode").',
      },
    },
    ['summary', 'details']
  ),
];

/**
 * Returns true when the current process runs inside an IO Agent Gateway worker
 * (Claude, OpenCode, or Antigravity `agy acp` child with non-secret IO markers).
 */
export function isIoGatewayEnv(env = process.env) {
  return Boolean(
    (typeof env?.IO_GATEWAY_NOTIFY_SOCKET === 'string' && env.IO_GATEWAY_NOTIFY_SOCKET.trim())
    || (typeof env?.IO_GATEWAY_CHANNEL === 'string' && env.IO_GATEWAY_CHANNEL.trim())
    || (typeof env?.GATEWAY_WORKER_URL === 'string' && env.GATEWAY_WORKER_URL.trim())
  );
}

function isTruthyEnvFlag(value) {
  if (typeof value !== 'string') return false;
  const norm = value.trim().toLowerCase();
  return norm === '1' || norm === 'true' || norm === 'yes';
}

function extractIoGatewayContext(env = process.env, { forceIoGateway = false } = {}) {
  const ioEphemeral = isTruthyEnvFlag(env?.IO_GATEWAY_EPHEMERAL);
  if (!forceIoGateway && !isIoGatewayEnv(env)) {
    return { ioGateway: false, ioTitle: null, ioChatId: null, ioEphemeral };
  }
  const ioTitle = typeof env?.IO_GATEWAY_SESSION_TITLE === 'string' && env.IO_GATEWAY_SESSION_TITLE.trim()
    ? env.IO_GATEWAY_SESSION_TITLE.trim().slice(0, 200)
    : null;
  const ioChatId = !ioEphemeral && typeof env?.IO_GATEWAY_CHAT_ID === 'string' && env.IO_GATEWAY_CHAT_ID.trim()
    ? env.IO_GATEWAY_CHAT_ID.trim().slice(0, 128)
    : null;
  return { ioGateway: true, ioTitle, ioChatId, ioEphemeral };
}

function extractCodexThreadId(meta) {
  const candidates = [];
  for (const key of ['openai/threadId', 'openai/thread_id', 'codexThreadId', 'codex_thread_id', 'threadId', 'thread_id']) {
    if (Object.prototype.hasOwnProperty.call(meta, key)) {
      candidates.push(meta[key]);
    }
  }
  if (Object.prototype.hasOwnProperty.call(meta, 'x-codex-turn-metadata')) {
    let decoded = meta['x-codex-turn-metadata'];
    if (typeof decoded === 'string') {
      try {
        decoded = JSON.parse(decoded);
      } catch {
        throw new JunctionError('INVALID_CALLER', 'Invalid Codex x-codex-turn-metadata JSON', 400);
      }
    }
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
      throw new JunctionError('INVALID_CALLER', 'Invalid Codex x-codex-turn-metadata object', 400);
    }
    if (Object.prototype.hasOwnProperty.call(decoded, 'thread_id')) {
      candidates.push(decoded.thread_id);
    }
  }
  if (Object.prototype.hasOwnProperty.call(meta, 'thread')) {
    const nested = meta.thread;
    if (!nested || typeof nested !== 'object' || Array.isArray(nested)) {
      throw new JunctionError('INVALID_CALLER', 'Invalid Codex thread metadata object', 400);
    }
    if (Object.prototype.hasOwnProperty.call(nested, 'id')) {
      candidates.push(nested.id);
    }
  }
  if (candidates.length === 0) return null;
  const normalized = [];
  for (const value of candidates) {
    if (typeof value !== 'string' || !UUID_RE.test(value.trim())) {
      throw new JunctionError('INVALID_CALLER', 'Invalid Codex thread ID in MCP metadata', 400);
    }
    normalized.push(value.trim().toLowerCase());
  }
  const unique = new Set(normalized);
  if (unique.size !== 1) {
    throw new JunctionError('INVALID_CALLER', 'Conflicting Codex thread IDs in MCP metadata', 400);
  }
  return normalized[0];
}

/**
 * Extract verified caller identity from MCP request `_meta` (and Claude hook DB).
 * Never trusts model-supplied arguments for identity.
 */
export function resolveCallerIdentity(
  meta = {},
  { claudeBindings = null, getClaudeBindings = null, env = process.env, codexAppAvailable = null } = {}
) {
  const m = meta && typeof meta === 'object' ? meta : {};

  // 1. Google Antigravity: requires conversation_id, root_conversation_id, artifacts_dir.
  // Subagents collapse onto their root_conversation_id.
  const agyChat = m['antigravity.google/conversation_id'];
  const agyRoot = m['antigravity.google/root_conversation_id'];
  const agyArtifacts = m['antigravity.google/artifacts_dir'];
  if (typeof agyChat === 'string' && typeof agyRoot === 'string' && typeof agyArtifacts === 'string') {
    if (!UUID_RE.test(agyChat) || !UUID_RE.test(agyRoot) || !isAbsolute(agyArtifacts) || basename(agyArtifacts) !== agyChat) {
      throw new JunctionError('INVALID_CALLER', 'Invalid Antigravity caller metadata', 400);
    }
    const brainDir = dirname(agyArtifacts);
    const recordsDir = join(brainDir, agyRoot);
    const appDataDir = dirname(brainDir);
    const { ioGateway, ioTitle, ioChatId, ioEphemeral } = extractIoGatewayContext(env);
    return {
      vendor: 'antigravity',
      nativeId: agyRoot,
      meta: {
        recordsDir,
        appDataDir,
        sourceConversationId: agyChat,
        collapsedSubagent: agyChat !== agyRoot,
        ioGateway,
        ...(ioTitle ? { sessionTitle: ioTitle } : {}),
        ...(ioChatId ? { ioChatId } : {}),
        ...(ioEphemeral ? { ioEphemeral: true } : {}),
      },
    };
  }

  // 2. OpenCode (standalone or IO OpenCode): supplies _meta["ai.opencode/sessionID"].
  const ocSession = m['ai.opencode/sessionID'];
  if (typeof ocSession === 'string' && ocSession.trim()) {
    const { ioGateway, ioTitle, ioChatId, ioEphemeral } = extractIoGatewayContext(env);
    return {
      vendor: 'opencode',
      nativeId: ocSession.trim(),
      meta: {
        ...(ioGateway ? { ioGateway: true } : {}),
        ...(ioTitle ? { sessionTitle: ioTitle } : {}),
        ...(ioChatId ? { ioChatId } : {}),
        ...(ioEphemeral ? { ioEphemeral: true } : {}),
      },
    };
  }

  // 3. Claude Code (Desktop App, CLI, or IO Claude): resolves claudecode/toolUseId via PreToolUse hook DB.
  const claudeToolUseId = m['claudecode/toolUseId'];
  if (typeof claudeToolUseId === 'string' && claudeToolUseId.trim()) {
    const bindings = claudeBindings || (typeof getClaudeBindings === 'function' ? getClaudeBindings() : null);
    if (!bindings) {
      throw new JunctionError('UNAVAILABLE', 'Claude hook binding store is not configured for junction-mcp', 503);
    }
    const resolved = bindings.resolveCaller(claudeToolUseId.trim());
    if (!resolved) {
      throw new JunctionError(
        'UNVERIFIED_CALLER',
        'No verified Claude Code hook record for this tool call. Ensure junction-claude-hook is installed in ~/.claude/settings.json (PreToolUse + SessionStart).',
        403
      );
    }
    const ioGateway = Boolean(resolved.ioGateway || isIoGatewayEnv(env));
    const ioCtx = extractIoGatewayContext(env, { forceIoGateway: ioGateway });
    return {
      vendor: 'claude-code',
      nativeId: resolved.sessionId,
      meta: {
        ioGateway,
        claudeDesktop: ioGateway ? false : resolved.claudeDesktop,
        ...(ioGateway && ioCtx.ioTitle ? { sessionTitle: ioCtx.ioTitle } : {}),
        ...(ioGateway && ioCtx.ioChatId ? { ioChatId: ioCtx.ioChatId } : {}),
        ...(ioCtx.ioEphemeral ? { ioEphemeral: true } : {}),
      },
    };
  }

  // 4. OpenAI Codex (IO Codex, Codex Desktop app, or Standalone Codex CLI):
  // verifies executor-injected thread ID metadata (x-codex-turn-metadata / threadId / openai/threadId).
  const codexThreadId = extractCodexThreadId(m);
  if (codexThreadId) {
    const { ioGateway, ioTitle, ioChatId, ioEphemeral } = extractIoGatewayContext(env);
    const rawPipe = typeof env?.CODEX_APP_TOOLS_PIPE_PATH === 'string' ? env.CODEX_APP_TOOLS_PIPE_PATH.trim() : '';
    const callerHostId = typeof env?.CODEX_APP_TOOLS_CALLER_HOST_ID === 'string' && env.CODEX_APP_TOOLS_CALLER_HOST_ID.trim()
      ? env.CODEX_APP_TOOLS_CALLER_HOST_ID.trim()
      : 'local';
    if (!ioGateway && rawPipe && callerHostId !== 'local') {
      throw new JunctionError(
        'UNSUPPORTED_CALLER',
        `Remote Codex Desktop host "${callerHostId}" is not supported by local Junction`,
        400
      );
    }
    const codexApp = !ioGateway && Boolean(rawPipe) && (codexAppAvailable === null ? true : Boolean(codexAppAvailable));
    return {
      vendor: 'codex',
      nativeId: codexThreadId,
      meta: {
        ioGateway,
        codexApp,
        ...(ioTitle ? { sessionTitle: ioTitle } : {}),
        ...(ioChatId ? { ioChatId } : {}),
        ...(ioEphemeral ? { ioEphemeral: true } : {}),
      },
    };
  }

  // Optional explicit testing override only when JUNCTION_TEST_CALLER is set (never enabled in prod).
  if (env.JUNCTION_TEST_CALLER) {
    const parsed = JSON.parse(env.JUNCTION_TEST_CALLER);
    if (parsed?.vendor && parsed?.nativeId) {
      return { vendor: parsed.vendor, nativeId: parsed.nativeId, meta: parsed.meta || {} };
    }
  }

  throw new JunctionError(
    'UNVERIFIED_CALLER',
    'Could not determine verified caller identity from MCP request metadata (expected Antigravity, OpenCode, Claude Code, or Codex metadata).',
    403
  );
}

export async function callJunctionRpc({ url, token, method, caller, args = {}, fetchImpl = fetch }) {
  const res = await fetchImpl(`${url.replace(/\/+$/, '')}/api/rpc`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ method, caller, args }),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new JunctionError('INTERNAL_ERROR', `Junction server returned non-JSON (HTTP ${res.status})`, res.status);
  }
  if (!res.ok) {
    const err = parsed?.error;
    throw new JunctionError(err?.code || 'INTERNAL_ERROR', err?.message || `HTTP ${res.status}`, res.status);
  }
  return parsed;
}

function firstHeaderValue(headers, name) {
  if (!headers || typeof headers !== 'object') return '';
  const raw = headers[name];
  if (typeof raw === 'string') return raw.trim();
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string' && item.trim()) return item.trim();
    }
  }
  return '';
}

const VENDOR_TO_IO_LANE = {
  'claude-code': 'claude',
  codex: 'codex',
  antigravity: 'antigravity',
  opencode: 'opencode',
};

const IO_LANE_TO_VENDOR = {
  claude: 'claude-code',
  codex: 'codex',
  antigravity: 'antigravity',
  opencode: 'opencode',
};

const BASE64_STRICT_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function decodeStrictBase64Utf8(raw) {
  if (typeof raw !== 'string' || !raw || raw.length > 1024) return '';
  const normalized = raw.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized.length % 4 === 0
    ? normalized
    : normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  if (!BASE64_STRICT_RE.test(padded)) return '';
  try {
    const decoded = Buffer.from(padded, 'base64').toString('utf8').trim();
    if (!decoded || decoded.includes('\0')) return '';
    return decoded.slice(0, 200);
  } catch {
    return '';
  }
}

/**
 * Maps trusted authenticated IO HTTP headers on `POST /mcp` into the same
 * `IO_GATEWAY_*` env keys consumed by `resolveCallerIdentity` (supporting both
 * `X-IO-Gateway-*` and shared AQUA/IO `X-IO-*` header names).
 */
export function envFromMcpHttpHeaders(headers = {}) {
  const env = {};
  const channel = firstHeaderValue(headers, 'x-io-gateway-channel') || firstHeaderValue(headers, 'x-io-channel');
  const notifySocket = firstHeaderValue(headers, 'x-io-gateway-notify-socket');
  const ioFlag = firstHeaderValue(headers, 'x-io-gateway');
  if (channel) {
    env.IO_GATEWAY_CHANNEL = channel;
  } else if (isTruthyEnvFlag(ioFlag)) {
    env.IO_GATEWAY_CHANNEL = '1';
  }
  if (notifySocket) {
    env.IO_GATEWAY_NOTIFY_SOCKET = notifySocket;
  }
  const chatId = firstHeaderValue(headers, 'x-io-gateway-chat-id') || firstHeaderValue(headers, 'x-io-chat-id');
  if (chatId) {
    env.IO_GATEWAY_CHAT_ID = chatId;
  }
  const lane = (firstHeaderValue(headers, 'x-io-gateway-lane') || firstHeaderValue(headers, 'x-io-lane')).toLowerCase();
  if (lane) {
    // Preserve any non-empty lane string (even unknown/invalid) so lane-mismatch guards fail closed.
    env.IO_GATEWAY_LANE = lane.slice(0, 64);
  }
  const ephemeral = firstHeaderValue(headers, 'x-io-gateway-ephemeral') || firstHeaderValue(headers, 'x-io-ephemeral');
  if (ephemeral) {
    env.IO_GATEWAY_EPHEMERAL = ephemeral;
  }
  const titleB64 = firstHeaderValue(headers, 'x-io-gateway-session-title-b64') || firstHeaderValue(headers, 'x-io-session-title-b64');
  const decodedTitle = decodeStrictBase64Utf8(titleB64);
  if (decodedTitle) {
    env.IO_GATEWAY_SESSION_TITLE = decodedTitle;
  }
  if (!env.IO_GATEWAY_SESSION_TITLE) {
    const title = firstHeaderValue(headers, 'x-io-gateway-session-title') || firstHeaderValue(headers, 'x-io-session-title');
    if (title) {
      env.IO_GATEWAY_SESSION_TITLE = title.slice(0, 200);
    }
  }
  // Any authenticated IO transport header on POST /mcp implies IO-hosted context
  // so X-IO-Chat-Id / X-IO-Lane / X-IO-Ephemeral / X-IO-Session-Title are never silently dropped
  // when X-IO-Channel is omitted (hook-less callers without _meta still fail closed via lookupIoSession).
  if (
    !env.IO_GATEWAY_CHANNEL
    && !env.IO_GATEWAY_NOTIFY_SOCKET
    && (env.IO_GATEWAY_CHAT_ID || env.IO_GATEWAY_LANE || env.IO_GATEWAY_EPHEMERAL || env.IO_GATEWAY_SESSION_TITLE)
  ) {
    env.IO_GATEWAY_CHANNEL = '1';
  }
  return env;
}

function applyIoLookupMeta(vendor, existingMeta = {}, looked = null) {
  if (!looked || looked.found !== true) return existingMeta;
  const next = { ...existingMeta, ioGateway: true };
  if (vendor === 'claude-code') next.claudeDesktop = false;
  if (vendor === 'codex') next.codexApp = false;
  if (vendor === 'opencode') next.confirmedStandaloneOpencode = false;
  if (looked.title && !next.sessionTitle) next.sessionTitle = looked.title;
  if (looked.ephemeral) {
    next.ioEphemeral = true;
    delete next.ioChatId;
  } else if (looked.chatId && next.ioEphemeral !== true) {
    next.ioChatId = looked.chatId;
  }
  return next;
}

export function createJunctionMcpServer({
  junctionUrl = null,
  token = null,
  dispatchRpc = null,
  lookupIoSession = null,
  statelessHttp = false,
  claudeBindings = null,
  getClaudeBindings = null,
  codexAppAvailable = null,
  fetchImpl = fetch,
  env = process.env,
}) {
  const server = new Server(
    { name: 'junction-v2', version: '2.2.0' },
    { capabilities: { tools: {} }, instructions: JUNCTION_V2_INSTRUCTIONS }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: JUNCTION_V2_TOOLS,
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const method = request.params.name;
    const args = request.params.arguments ?? {};
    const requestMeta = request.params._meta ?? extra?._meta ?? {};
    try {
      let caller;
      try {
        caller = resolveCallerIdentity(requestMeta, { claudeBindings, getClaudeBindings, codexAppAvailable, env });
      } catch (resolveErr) {
        const headerChatId = typeof env?.IO_GATEWAY_CHAT_ID === 'string' ? env.IO_GATEWAY_CHAT_ID.trim() : '';
        const headerLane = typeof env?.IO_GATEWAY_LANE === 'string' ? env.IO_GATEWAY_LANE.trim().toLowerCase() : '';
        const canLookupByChatId = resolveErr instanceof JunctionError
          && (resolveErr.code === 'UNVERIFIED_CALLER' || resolveErr.code === 'UNAVAILABLE')
          && typeof lookupIoSession === 'function'
          && Boolean(headerChatId);
        if (!canLookupByChatId) throw resolveErr;

        const looked = await lookupIoSession({ chatId: headerChatId });
        if (!looked || looked.found !== true) throw resolveErr;
        if (headerLane && looked.lane !== headerLane) {
          throw new JunctionError(
            'UNVERIFIED_CALLER',
            `IO gateway session lane "${looked.lane}" does not match header X-IO-Lane "${headerLane}"`,
            403
          );
        }
        const vendor = IO_LANE_TO_VENDOR[looked.lane];
        if (!vendor || !looked.nativeId) throw resolveErr;
        const headerEphemeral = isTruthyEnvFlag(env?.IO_GATEWAY_EPHEMERAL);
        const headerTitle = typeof env?.IO_GATEWAY_SESSION_TITLE === 'string' && env.IO_GATEWAY_SESSION_TITLE.trim()
          ? env.IO_GATEWAY_SESSION_TITLE.trim().slice(0, 200)
          : null;
        caller = {
          vendor,
          nativeId: looked.nativeId,
          meta: applyIoLookupMeta(
            vendor,
            {
              ...(headerTitle ? { sessionTitle: headerTitle } : {}),
              ...(headerEphemeral ? { ioEphemeral: true } : {}),
            },
            looked
          ),
        };
      }

      // Enrich shared-process IO lanes (e.g. io-codex.service / shared OpenCode / headerless Antigravity)
      // via gateway-verified notify/lookupSession({ lane, nativeId }) when per-chat headers are absent.
      // On stateless HTTP POST /mcp, never let a transient lookup timeout/error assert ioGateway: false
      // and downgrade an existing IO-hosted session to a non-IO pull/CLI route.
      if (
        typeof lookupIoSession === 'function'
        && caller.meta?.ioChatId === undefined
        && caller.meta?.ioEphemeral !== true
      ) {
        const lane = VENDOR_TO_IO_LANE[caller.vendor];
        if (lane) {
          const looked = await lookupIoSession({ lane, nativeId: caller.nativeId });
          if (looked?.found === true) {
            caller = {
              ...caller,
              meta: applyIoLookupMeta(caller.vendor, caller.meta, looked),
            };
          } else if (
            statelessHttp
            && caller.meta?.ioGateway === false
            && (looked?.status === 'error' || looked?.status === 'unsupported')
          ) {
            const { ioGateway: _dropped, ...restMeta } = caller.meta;
            caller = { ...caller, meta: restMeta };
          }
        }
      }

      const result = typeof dispatchRpc === 'function'
        ? await dispatchRpc({ method, caller, args })
        : await callJunctionRpc({
            url: junctionUrl,
            token,
            method,
            caller,
            args,
            fetchImpl,
          });
      return {
        content: [{ type: 'text', text: JSON.stringify(result) }],
      };
    } catch (error) {
      const code = error instanceof JunctionError ? error.code : 'INTERNAL_ERROR';
      const message = error instanceof Error ? error.message : String(error);
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify({ error: { code, message } }) }],
      };
    }
  });

  return server;
}
