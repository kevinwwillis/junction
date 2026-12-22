#!/usr/bin/env node
import { ensurePrivateDir, initConfig, loadConfig } from '../src/config.mjs';
import { JunctionStore } from '../src/store.mjs';
import { createJunctionHttpServer } from '../src/http.mjs';
import { PushDispatcher } from '../src/push-dispatcher.mjs';
import { LivenessMonitor } from '../src/liveness-monitor.mjs';
import { ClaudeBindingStore, defaultClaudeBindingsPath } from '../src/claude-bindings.mjs';

const args = new Set(process.argv.slice(2));
const cfg = args.has('--init') ? initConfig() : loadConfig();

if (!cfg.token || cfg.token.length < 16) {
  console.error(`Junction token missing in ${cfg.configPath}. Run "node bin/junction-cli.mjs setup" (or "init") first.`);
  process.exit(1);
}

ensurePrivateDir(cfg.stateDir);
const log = (entry) => {
  process.stdout.write(`${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`);
};

const claudeBindingsPath = defaultClaudeBindingsPath(cfg.stateDir);
let claudeBindings = null;
const getClaudeBindings = () => {
  if (!claudeBindings) {
    claudeBindings = new ClaudeBindingStore(claudeBindingsPath);
  }
  return claudeBindings;
};

const store = new JunctionStore(cfg.dbPath);
const server = createJunctionHttpServer(store, {
  token: cfg.token,
  getClaudeBindings,
  ioGateways: cfg.ioGateways,
  log,
});
const dispatcher = new PushDispatcher(store, {
  ioGateways: cfg.ioGateways,
  opencodeServiceFile: cfg.opencodeServiceFile,
  codexBin: cfg.codexBin,
  codexHome: cfg.codexHome,
  log,
});
const livenessMonitor = new LivenessMonitor(store, {
  claudeBindingsPath,
  ioGateways: cfg.ioGateways,
  opencodeServiceFile: cfg.opencodeServiceFile,
  log,
});

server.listen(cfg.port, cfg.host, () => {
  dispatcher.start();
  livenessMonitor.start();
  log({
    event: 'server.started',
    host: cfg.host,
    port: cfg.port,
    dbPath: cfg.dbPath,
    ioGateways: cfg.ioGateways.map((g) => g.url),
  });
});

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log({ event: 'server.stopping', signal });
  await livenessMonitor.stop();
  await dispatcher.stop();
  server.closeIdleConnections?.();
  await new Promise((resolve) => server.close(resolve));
  try { claudeBindings?.close(); } catch { /* ignore */ }
  store.close();
  log({ event: 'server.stopped' });
  process.exit(0);
}

process.on('SIGINT', () => { void shutdown('SIGINT'); });
process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
