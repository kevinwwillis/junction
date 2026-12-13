import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { homedir, userInfo } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { resolveIoGatewayTarget } from './io-gateway-client.mjs';

export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 43871;

export function ownHomeDir() {
  // Reads from the OS passwd database, ignoring a potentially forged HOME env var.
  return userInfo().homedir;
}

export function defaultConfigPath() {
  return process.env.JUNCTION_CONFIG || join(homedir(), '.config', 'junction', 'config.json');
}

export function defaultStateDir() {
  return process.env.JUNCTION_STATE_DIR || join(homedir(), '.local', 'state', 'junction');
}

export function ensurePrivateDir(dirPath) {
  if (!isAbsolute(dirPath)) throw new Error(`Private directory must be absolute: ${dirPath}`);
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  try { chmodSync(dirPath, 0o700); } catch { /* ignore on non-POSIX */ }
  return dirPath;
}

export function normalizeIoGatewayEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error('Each ioGateways entry must be a JSON object');
  }
  const target = resolveIoGatewayTarget({
    url: entry.url ?? null,
    socketPath: entry.socketPath ?? null,
  });
  const tokenFile = entry.tokenFile === '' || entry.tokenFile === null || entry.tokenFile === undefined
    ? null
    : entry.tokenFile;
  return {
    url: target.url,
    transport: target.transport,
    tokenFile,
  };
}

function parseIoGateways(raw) {
  if (Array.isArray(raw.ioGateways) && raw.ioGateways.length > 0) {
    return raw.ioGateways.map(normalizeIoGatewayEntry);
  }
  if (raw.ioGatewaySocketPath && raw.ioGatewayUrl) {
    throw new Error('Specify either ioGatewayUrl or ioGatewaySocketPath, not both');
  }
  if (raw.ioGatewaySocketPath) {
    return [normalizeIoGatewayEntry({
      socketPath: raw.ioGatewaySocketPath,
      tokenFile: raw.ioGatewayTokenFile,
    })];
  }
  if (raw.ioGatewayUrl) {
    return [normalizeIoGatewayEntry({
      url: raw.ioGatewayUrl,
      tokenFile: raw.ioGatewayTokenFile,
    })];
  }
  return [];
}

function parseConfigObject(raw, configPath, fallbackStateDir, allowEnvOverrides) {
  const host = (allowEnvOverrides && process.env.JUNCTION_HOST) || raw.host || DEFAULT_HOST;
  const port = Number((allowEnvOverrides && process.env.JUNCTION_PORT) || raw.port || DEFAULT_PORT);
  const url = ((allowEnvOverrides && process.env.JUNCTION_URL) || raw.url || `http://${host}:${port}`).replace(/\/+$/, '');
  const token = (allowEnvOverrides && process.env.JUNCTION_TOKEN) || raw.token || '';
  const stateDir = (allowEnvOverrides && process.env.JUNCTION_STATE_DIR) || raw.stateDir || fallbackStateDir;
  const dbPath = raw.dbPath || join(stateDir, 'junction.db');
  const ioGateways = parseIoGateways(raw);
  const opencodeServiceFile = (allowEnvOverrides && process.env.JUNCTION_OPENCODE_SERVICE_FILE)
    || raw.opencodeServiceFile
    || null;
  const codexBin = (allowEnvOverrides && process.env.JUNCTION_CODEX_BIN)
    || raw.codexBin
    || null;
  const codexHome = (allowEnvOverrides && process.env.JUNCTION_CODEX_HOME)
    || raw.codexHome
    || null;

  return {
    configPath,
    host,
    port,
    url,
    token,
    stateDir,
    dbPath,
    ioGateways,
    opencodeServiceFile,
    codexBin,
    codexHome,
  };
}

export function loadConfig(configPath = defaultConfigPath()) {
  let raw = {};
  if (existsSync(configPath)) {
    raw = JSON.parse(readFileSync(configPath, 'utf8'));
  }
  return parseConfigObject(raw, configPath, defaultStateDir(), true);
}

/**
 * Loads config strictly from the OS user's passwd home directory, ignoring
 * HOME and JUNCTION_* environment overrides (prevents token exfiltration when
 * invoked outside a sandbox, e.g. `agy` relay daemon).
 */
export function loadOwnConfig() {
  const home = ownHomeDir();
  const configPath = join(home, '.config', 'junction', 'config.json');
  let raw = {};
  if (existsSync(configPath)) {
    raw = JSON.parse(readFileSync(configPath, 'utf8'));
  }
  return parseConfigObject(raw, configPath, join(home, '.local', 'state', 'junction'), false);
}

export function initConfig(configPath = defaultConfigPath(), overrides = {}) {
  ensurePrivateDir(dirname(configPath));
  let existing = {};
  if (existsSync(configPath)) {
    const parsed = JSON.parse(readFileSync(configPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Invalid config JSON object in ${configPath}`);
    }
    existing = parsed;
  }
  const stateDir = overrides.stateDir || existing.stateDir || defaultStateDir();
  ensurePrivateDir(stateDir);
  const host = overrides.host || existing.host || DEFAULT_HOST;
  const port = Number(overrides.port || existing.port || DEFAULT_PORT);
  const next = {
    host,
    port,
    url: overrides.url || existing.url || `http://${host}:${port}`,
    token: existing.token || randomBytes(32).toString('hex'),
    stateDir,
    ...(existing.dbPath ? { dbPath: existing.dbPath } : {}),
    ioGateways: Array.isArray(existing.ioGateways) ? existing.ioGateways : [],
    ...(existing.ioGatewaySocketPath ? { ioGatewaySocketPath: existing.ioGatewaySocketPath } : {}),
    ...(existing.ioGatewayUrl ? { ioGatewayUrl: existing.ioGatewayUrl } : {}),
    ...(existing.ioGatewayTokenFile ? { ioGatewayTokenFile: existing.ioGatewayTokenFile } : {}),
    ...(existing.opencodeServiceFile ? { opencodeServiceFile: existing.opencodeServiceFile } : {}),
    ...(existing.codexBin ? { codexBin: existing.codexBin } : {}),
    ...(existing.codexHome ? { codexHome: existing.codexHome } : {}),
    ...overrides,
  };
  writeFileSync(configPath, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  try { chmodSync(configPath, 0o600); } catch { /* ignore */ }
  return loadConfig(configPath);
}
