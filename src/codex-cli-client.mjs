import { execFile } from 'node:child_process';
import { accessSync, constants as fsConstants } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const CODEX_THREAD_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const QUEUED_LINE_RE = /Queued message\s+([0-9a-f-]+)\s+for thread\s+([0-9a-f-]+)/i;
const NOT_FOUND_RE = /no rollout found|thread\b[^\n]*\bnot found|session\b[^\n]*\bnot found|unknown thread|thread\b[^\n]*\bdoes not exist/i;

function isExecutableFile(p) {
  if (typeof p !== 'string' || !isAbsolute(p)) return false;
  try {
    accessSync(p, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveCodexCliBin({ codexBin = null, env = process.env } = {}) {
  if (typeof codexBin === 'string' && codexBin.trim()) {
    return codexBin.trim();
  }
  const envBin = typeof env?.CODEX_CLI_PATH === 'string' ? env.CODEX_CLI_PATH.trim() : '';
  if (envBin && isExecutableFile(envBin)) {
    return envBin;
  }
  const localBin = join(homedir(), '.local', 'bin', 'codex');
  if (isExecutableFile(localBin)) {
    return localBin;
  }
  return 'codex';
}

export function resolveCodexHome({ codexHome = null, env = process.env } = {}) {
  if (typeof codexHome === 'string' && codexHome.trim() && isAbsolute(codexHome.trim())) {
    return codexHome.trim();
  }
  const envHome = typeof env?.CODEX_HOME === 'string' ? env.CODEX_HOME.trim() : '';
  if (envHome && isAbsolute(envHome)) {
    return envHome;
  }
  return join(homedir(), '.codex');
}

function buildCodexChildEnv(env, codexHome) {
  const next = {};
  for (const [k, v] of Object.entries(env || {})) {
    if (v === undefined) continue;
    if (
      k.startsWith('JUNCTION_')
      || k.startsWith('IO_GATEWAY_')
      || k.startsWith('CODEX_APP_TOOLS_')
      || k === 'GATEWAY_WORKER_URL'
    ) {
      continue;
    }
    next[k] = v;
  }
  next.CODEX_HOME = codexHome;
  return next;
}

/**
 * Delivers a Junction wake payload to a standalone Codex CLI thread via the
 * official local Codex daemon (`codex app-server daemon start` + `codex queue --resume`).
 *
 * Returns:
 *   { status: 'delivered', evidence: { source: 'codex-queue', queuedMessageId, threadId } }
 *   { status: 'failed', reason }   // terminal: thread not found, invalid input, or queued-without-resume (never re-enqueues duplicates)
 *   { status: 'error', reason }    // transient: daemon/CLI unavailable before queueing
 */
export async function sendCodexCliQueue({
  threadId,
  text,
  codexBin = null,
  codexHome = null,
  env = process.env,
  execFileImpl = execFileAsync,
  timeoutMs = 15_000,
}) {
  if (typeof threadId !== 'string' || !CODEX_THREAD_ID_RE.test(threadId)) {
    return { status: 'failed', reason: `Invalid Codex thread ID: ${threadId}` };
  }
  if (typeof text !== 'string' || !text || text.includes('\0')) {
    return { status: 'failed', reason: 'Codex queue message must be a non-empty string without NUL bytes' };
  }

  const bin = resolveCodexCliBin({ codexBin, env });
  const home = resolveCodexHome({ codexHome, env });
  const childEnv = buildCodexChildEnv(env, home);

  // Ensure the local Codex daemon is running BEFORE calling `codex queue --resume`
  // so the message is never queued-without-resume and retried into duplicates.
  try {
    await execFileImpl(bin, ['app-server', 'daemon', 'version'], {
      env: childEnv,
      timeout: Math.min(timeoutMs, 5_000),
      maxBuffer: 1024 * 1024,
    });
  } catch {
    try {
      await execFileImpl(bin, ['app-server', 'daemon', 'start'], {
        env: childEnv,
        timeout: Math.max(timeoutMs, 15_000),
        maxBuffer: 2 * 1024 * 1024,
      });
    } catch (startErr) {
      const detail = String(startErr?.stderr || startErr?.message || startErr).trim().slice(0, 300);
      return { status: 'error', reason: `Codex local daemon could not start: ${detail}` };
    }
  }

  try {
    const { stdout = '', stderr = '' } = await execFileImpl(
      bin,
      ['queue', `--thread=${threadId}`, `--message=${text}`, '--resume'],
      {
        env: childEnv,
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
      }
    );
    const outText = String(stdout);
    const errText = String(stderr);
    const match = outText.match(QUEUED_LINE_RE);
    const queuedForTarget = Boolean(match && match[2].toLowerCase() === threadId.toLowerCase());

    if (/could not resume thread/i.test(errText)) {
      if (queuedForTarget) {
        // Message is already durably enqueued in Codex; do NOT return retryable error
        // which would re-run `codex queue --message` and enqueue duplicate copies.
        return {
          status: 'failed',
          reason: `Codex queued message ${match[1]} for thread ${threadId} but could not resume thread (not retrying to avoid duplicates)`,
        };
      }
      return {
        status: 'error',
        reason: `Codex could not resume thread ${threadId}`,
      };
    }

    if (!queuedForTarget) {
      return {
        status: 'error',
        reason: `Unexpected codex queue output: ${outText.trim().slice(0, 200) || '(empty)'}`,
      };
    }

    return {
      status: 'delivered',
      evidence: {
        source: 'codex-queue',
        queuedMessageId: match[1],
        threadId,
      },
    };
  } catch (err) {
    const stdoutText = String(err?.stdout || '');
    const queuedMatch = stdoutText.match(QUEUED_LINE_RE);
    if (queuedMatch && queuedMatch[2].toLowerCase() === threadId.toLowerCase()) {
      return {
        status: 'failed',
        reason: `Codex queued message ${queuedMatch[1]} for thread ${threadId} before exiting with error (not retrying to avoid duplicates)`,
      };
    }
    const combined = `${err?.stderr || ''}\n${stdoutText}\n${err?.message || err}`.trim();
    if (NOT_FOUND_RE.test(combined)) {
      return {
        status: 'failed',
        reason: `Codex thread ${threadId} not found (${combined.slice(0, 200)})`,
      };
    }
    return {
      status: 'error',
      reason: `codex queue failed: ${combined.slice(0, 300)}`,
    };
  }
}
