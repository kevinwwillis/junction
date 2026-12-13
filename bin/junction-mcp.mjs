#!/usr/bin/env node
import { readFileSync, readlinkSync } from 'node:fs';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadConfig } from '../src/config.mjs';
import { createJunctionMcpServer, isIoGatewayEnv } from '../src/mcp-server.mjs';
import { ClaudeBindingStore, defaultClaudeBindingsPath, processAncestry } from '../src/claude-bindings.mjs';
import { ClaudeSocketWorker } from '../src/claude-worker.mjs';
import { CodexAppWorker, resolveCodexAppBridge } from '../src/codex-app-worker.mjs';
import { AntigravityLocalStore, antigravityStateDir, findAntigravityEnginePid } from '../src/antigravity-relay.mjs';
import { isClaudeProcessInfo } from '../src/liveness-monitor.mjs';

const cfg = loadConfig();
if (!cfg.token || cfg.token.length < 16) {
  console.error(`Junction v2 config missing token at ${cfg.configPath}`);
  process.exit(1);
}

// If running inside Antigravity Desktop / standalone agy (not IO-hosted agy acp),
// record our PID once so the global sidecar knows MCP tools are loaded, then close immediately.
const agyEngine = findAntigravityEnginePid();
const ioHostedEnv = isIoGatewayEnv(process.env);
if (agyEngine && !ioHostedEnv) {
  try {
    const agyStore = new AntigravityLocalStore(antigravityStateDir(cfg.stateDir));
    try {
      agyStore.markMcpServing(agyEngine, process.pid);
    } finally {
      agyStore.close();
    }
  } catch {
    // non-fatal
  }
}

function hasClaudeAncestor() {
  for (const pid of processAncestry(process.ppid)) {
    try {
      const exe = readlinkSync(`/proc/${pid}/exe`);
      let comm = '';
      let cmdline = '';
      try { comm = readFileSync(`/proc/${pid}/comm`, 'utf8'); } catch { /* ignore */ }
      try { cmdline = readFileSync(`/proc/${pid}/cmdline`, 'utf8'); } catch { /* ignore */ }
      if (isClaudeProcessInfo({ exe, comm, cmdline })) return true;
    } catch {
      // ignore unreadable ancestor
    }
  }
  return false;
}

let claudeBindings = null;
let claudeWorker = null;
let codexAppWorker = null;
let codexBridge = null;

// When spawned inside OpenAI's Codex Desktop app (/usr/bin/chatgpt), start a
// standby/failover lockfile-guarded CodexAppWorker per live CODEX_APP_TOOLS_PIPE_PATH socket.
if (!agyEngine && !ioHostedEnv) {
  codexBridge = resolveCodexAppBridge(process.env);
  if (codexBridge) {
    try {
      codexAppWorker = new CodexAppWorker({
        junctionUrl: cfg.url,
        token: cfg.token,
        bridge: codexBridge,
        stateDir: cfg.stateDir,
      });
      codexAppWorker.start();
    } catch (err) {
      console.error(`junction-mcp: failed to start CodexAppWorker: ${err.message}`);
      codexAppWorker = null;
    }
  }
}

function ensureClaudeSupport() {
  if (claudeBindings) return claudeBindings;
  try {
    claudeBindings = new ClaudeBindingStore(defaultClaudeBindingsPath(cfg.stateDir));
    if (!ioHostedEnv && !claudeWorker) {
      claudeWorker = new ClaudeSocketWorker({
        junctionUrl: cfg.url,
        token: cfg.token,
        bindings: claudeBindings,
      });
      claudeWorker.start();
    }
  } catch (err) {
    console.error(`junction-mcp: failed to open Claude bindings: ${err.message}`);
  }
  return claudeBindings;
}

// Eagerly start Claude socket delivery when spawned by Claude Code (so idle wakes work even before the
// first tool call); also lazily initialize on first `_meta['claudecode/toolUseId']` if env was scrubbed.
const likelyClaude = !agyEngine && !codexAppWorker && !process.env.CODEX_APP_TOOLS_PIPE_PATH && (
  Boolean(
    process.env.CLAUDE_CODE_MESSAGING_SOCKET
    || process.env.CLAUDE_CODE_HOST_SESSION_ID
    || process.env.CLAUDECODE
    || process.env.CLAUDE_CODE_SESSION_ID
    || process.env.GATEWAY_WORKER_URL
  )
  || hasClaudeAncestor()
);

if (likelyClaude) {
  ensureClaudeSupport();
}

const server = createJunctionMcpServer({
  junctionUrl: cfg.url,
  token: cfg.token,
  getClaudeBindings: ensureClaudeSupport,
  codexAppAvailable: Boolean(codexBridge && codexAppWorker),
});

const transport = new StdioServerTransport();
await server.connect(transport);

const cleanup = () => {
  claudeWorker?.stop();
  codexAppWorker?.stop();
  try { claudeBindings?.close(); } catch { /* ignore */ }
};
process.on('SIGINT', () => { cleanup(); process.exit(0); });
process.on('SIGTERM', () => { cleanup(); process.exit(0); });
process.stdin.on('end', () => { cleanup(); process.exit(0); });
