#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { loadOwnConfig } from '../src/config.mjs';
import {
  AgentApiClient,
  AntigravityLocalStore,
  AntigravityRelayRunner,
  acquireRelayLock,
  antigravityStateDir,
  findAntigravityEnginePid,
} from '../src/antigravity-relay.mjs';

// Read strictly from the OS user's own config file (ignoring HOME / JUNCTION_* env overrides)
// so a command invoked outside the sandbox cannot exfiltrate the Junction Bearer token.
const cfg = loadOwnConfig();
if (!cfg.token || cfg.token.length < 16) {
  console.error(`Junction Antigravity relay stopped: token missing in ${cfg.configPath}`);
  process.exit(1);
}

const enginePid = findAntigravityEnginePid();
if (!enginePid) {
  console.error('Junction Antigravity relay stopped: no Antigravity engine process found above this process.');
  process.exit(1);
}

const exe = `/proc/${enginePid}/exe`;
const api = new AgentApiClient({ exe, env: process.env });
const stateFolder = antigravityStateDir(cfg.stateDir);

let scopedChatId = null;
const envChat = process.env.ANTIGRAVITY_CONVERSATION_ID;
if (envChat) {
  const root = await api.getRootConversationId(envChat);
  if (!root) {
    console.error('Junction Antigravity relay stopped: Antigravity did not confirm this chat.');
    process.exit(1);
  }
  scopedChatId = root;
}

// Single-instance lock per Antigravity engine + scope prevents overlapping sidecars or duplicate daemons from racing.
let lock = null;
for (let attempt = 0; attempt < 5; attempt++) {
  lock = acquireRelayLock(stateFolder, enginePid, scopedChatId);
  if (lock) break;
  if (scopedChatId) {
    console.log('Junction Antigravity relay is already running for this chat.');
    process.exit(0);
  }
  // A sidecar being replaced may still be exiting: wait briefly before retrying.
  await new Promise((r) => setTimeout(r, 1000));
}
if (!lock) {
  console.log('Junction Antigravity relay is already running for this Antigravity process.');
  process.exit(0);
}

const localStore = new AntigravityLocalStore(stateFolder);
const runner = new AntigravityRelayRunner({
  junctionUrl: cfg.url,
  token: cfg.token,
  api,
  localStore,
  enginePid,
  appDataDir: process.env.ANTIGRAVITY_APP_DATA_DIR || null,
  scopedChatId,
});

runner.start();
console.log(scopedChatId ? `Junction Antigravity relay running for chat ${scopedChatId}.` : 'Junction Antigravity relay is running.');

const cleanupAndExit = (code = 0) => {
  clearInterval(watchdog);
  runner.stop();
  try { localStore.close(); } catch { /* ignore */ }
  lock.release();
  process.exit(code);
};

const watchdog = setInterval(() => {
  if (!existsSync(`/proc/${enginePid}`)) cleanupAndExit(0);
}, 2000);

process.on('SIGINT', () => cleanupAndExit(0));
process.on('SIGTERM', () => cleanupAndExit(0));
