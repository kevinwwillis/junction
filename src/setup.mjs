import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseToml } from 'smol-toml';
import { defaultConfigPath, initConfig, loadConfig } from './config.mjs';
import {
  ANTIGRAVITY_GRANT,
  ANTIGRAVITY_SIDECAR_KEY,
  patchAntigravityConfig,
  patchClaudeSettings,
  rollbackFile,
} from '../scripts/enable-junction-clients.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(__dirname, '..');
export const VALID_CLIENTS = new Set(['antigravity', 'claude', 'opencode', 'codex']);
export const CODEX_JUNCTION_ENV_VARS = [
  'IO_GATEWAY_NOTIFY_SOCKET',
  'IO_GATEWAY_CHANNEL',
  'IO_GATEWAY_SESSION_TITLE',
  'GATEWAY_WORKER_URL',
  'CODEX_APP_TOOLS_PIPE_PATH',
  'CODEX_APP_TOOLS_CALLER_HOST_ID',
  'CODEX_MCP_NODE_PATH',
  'CODEX_ELECTRON_RESOURCES_PATH',
  'CODEX_APP_RUNTIME_CLI_PATH',
  'CODEX_CLI_PATH',
  'CODEX_HOME',
];

export function resolveBinPaths(rootDir = REPO_ROOT) {
  return {
    serverBin: resolve(rootDir, 'bin/junction-server.mjs'),
    mcpBin: resolve(rootDir, 'bin/junction-mcp.mjs'),
    relayBin: resolve(rootDir, 'bin/junction-antigravity-relay.mjs'),
    agyHookBin: resolve(rootDir, 'bin/junction-antigravity-hook.mjs'),
    claudeHookBin: resolve(rootDir, 'bin/junction-claude-hook.mjs'),
    cliBin: resolve(rootDir, 'bin/junction-cli.mjs'),
  };
}

function systemdQuoteArg(value) {
  const escaped = String(value)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/%/g, '%%');
  return `"${escaped}"`;
}

function systemdEscapePath(value) {
  // systemd WorkingDirectory= does not strip quotes; only % specifiers need escaping.
  return String(value).replace(/%/g, '%%');
}

export function renderSystemdUnit({
  nodePath = process.execPath,
  serverBin = resolveBinPaths().serverBin,
  rootDir = REPO_ROOT,
} = {}) {
  return `[Unit]
Description=Junction cross-vendor agent messaging server (127.0.0.1:43871)
After=network.target

[Service]
Type=simple
WorkingDirectory=${systemdEscapePath(rootDir)}
ExecStart=${systemdQuoteArg(nodePath)} ${systemdQuoteArg(serverBin)}
Restart=on-failure
RestartSec=2
Environment=NODE_ENV=production
NoNewPrivileges=true
UMask=0077

[Install]
WantedBy=default.target
`;
}

export function patchMcpServersJson(data, mcpBin) {
  const next = (data && typeof data === 'object' && !Array.isArray(data)) ? structuredClone(data) : {};
  if (!next.mcpServers || typeof next.mcpServers !== 'object' || Array.isArray(next.mcpServers)) {
    next.mcpServers = {};
  }
  const existing = next.mcpServers.junction;
  const alreadyMatches = existing && typeof existing === 'object' && existing.command === mcpBin;
  if (alreadyMatches) {
    return { next, changed: false };
  }
  next.mcpServers.junction = { command: mcpBin };
  return { next, changed: true };
}

export function patchOpenCodeJson(data, mcpBin) {
  const next = (data && typeof data === 'object' && !Array.isArray(data)) ? structuredClone(data) : {};
  if (!next.mcp || typeof next.mcp !== 'object' || Array.isArray(next.mcp)) next.mcp = {};
  if (!next.mcp.servers || typeof next.mcp.servers !== 'object' || Array.isArray(next.mcp.servers)) {
    next.mcp.servers = {};
  }
  const existing = next.mcp.servers.junction;
  const alreadyMatches = existing
    && existing.type === 'local'
    && Array.isArray(existing.command)
    && existing.command.length === 1
    && existing.command[0] === mcpBin;
  if (alreadyMatches) {
    return { next, changed: false };
  }
  next.mcp.servers.junction = { type: 'local', command: [mcpBin] };
  return { next, changed: true };
}

export function renderCodexMcpTomlSection(mcpBin, { nodePath = process.execPath, envVars = CODEX_JUNCTION_ENV_VARS, approvalMode = 'approve' } = {}) {
  const envList = envVars.map((k) => JSON.stringify(k)).join(', ');
  const lines = [
    '[mcp_servers.junction]',
    `command = ${JSON.stringify(nodePath)}`,
    `args = [${JSON.stringify(mcpBin)}]`,
    `env_vars = [${envList}]`,
  ];
  if (approvalMode) {
    lines.push(`default_tools_approval_mode = ${JSON.stringify(approvalMode)}`);
  }
  return lines.join('\n');
}

function findTomlTopLevelSectionBounds(lines, targetPath) {
  let inMultiline = null; // '"""' or "'''"
  let bracketDepth = 0;
  let braceDepth = 0;
  let startIdx = -1;

  const isJunctionHeader = (headerText) => {
    try {
      const probe = parseToml(`${headerText}\n__ok = 1\n`);
      return probe?.mcp_servers?.junction?.__ok === 1 && Object.keys(probe.mcp_servers.junction).length === 1;
    } catch {
      return false;
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const atTopOfStatement = !inMultiline && bracketDepth === 0 && braceDepth === 0;
    const trimmed = line.trim();
    if (atTopOfStatement && trimmed.startsWith('[')) {
      if (startIdx >= 0) {
        return { startIdx, endIdx: i };
      }
      if (targetPath === 'mcp_servers.junction' && isJunctionHeader(trimmed)) {
        startIdx = i;
        continue;
      }
    }

    // Track multiline strings & bracket/brace nesting so `[` inside multiline arrays/strings
    // never splits a TOML section prematurely.
    let inSingle = false;
    let inDouble = false;
    for (let j = 0; j < line.length; j++) {
      const ch = line[j];
      const next3 = line.slice(j, j + 3);
      if (inMultiline) {
        if (inMultiline === '"""' && ch === '\\') { j += 1; continue; }
        if (next3 === inMultiline) {
          inMultiline = null;
          j += 2;
        }
        continue;
      }
      if (inDouble) {
        if (ch === '\\') { j += 1; continue; }
        if (ch === '"') inDouble = false;
        continue;
      }
      if (inSingle) {
        if (ch === "'") inSingle = false;
        continue;
      }
      if (ch === '#') break;
      if (next3 === '"""' || next3 === "'''") {
        inMultiline = next3;
        j += 2;
        continue;
      }
      if (ch === '"') { inDouble = true; continue; }
      if (ch === "'") { inSingle = true; continue; }
      if (ch === '[') bracketDepth += 1;
      else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
      else if (ch === '{') braceDepth += 1;
      else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
    }
  }
  return startIdx >= 0 ? { startIdx, endIdx: lines.length } : null;
}

function splitTomlStatements(sectionLines) {
  const statements = [];
  let current = [];
  let inMultiline = null;
  let bracketDepth = 0;
  let braceDepth = 0;

  for (const line of sectionLines) {
    current.push(line);
    let inSingle = false;
    let inDouble = false;
    for (let j = 0; j < line.length; j++) {
      const ch = line[j];
      const next3 = line.slice(j, j + 3);
      if (inMultiline) {
        if (inMultiline === '"""' && ch === '\\') { j += 1; continue; }
        if (next3 === inMultiline) { inMultiline = null; j += 2; }
        continue;
      }
      if (inDouble) {
        if (ch === '\\') { j += 1; continue; }
        if (ch === '"') inDouble = false;
        continue;
      }
      if (inSingle) {
        if (ch === "'") inSingle = false;
        continue;
      }
      if (ch === '#') break;
      if (next3 === '"""' || next3 === "'''") { inMultiline = next3; j += 2; continue; }
      if (ch === '"') { inDouble = true; continue; }
      if (ch === "'") { inSingle = true; continue; }
      if (ch === '[') bracketDepth += 1;
      else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
      else if (ch === '{') braceDepth += 1;
      else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
    }
    if (!inMultiline && bracketDepth === 0 && braceDepth === 0) {
      statements.push(current);
      current = [];
    }
  }
  if (current.length > 0) statements.push(current);
  return statements;
}

export function patchCodexConfigToml(rawText, mcpBin, { nodePath = process.execPath } = {}) {
  const source = typeof rawText === 'string' ? rawText : '';
  let parsed = {};
  if (source.trim()) {
    try {
      parsed = parseToml(source);
    } catch (err) {
      throw new Error(`Invalid Codex TOML config: ${err.message}`);
    }
  }

  const existingEntry = parsed?.mcp_servers?.junction;
  const existingEnvVars = Array.isArray(existingEntry?.env_vars)
    ? existingEntry.env_vars.filter((v) => typeof v === 'string' && v.trim())
    : [];
  const mergedEnvVars = [...new Set([...existingEnvVars, ...CODEX_JUNCTION_ENV_VARS])];

  const lines = source.split(/\r?\n/);
  const bounds = findTomlTopLevelSectionBounds(lines, 'mcp_servers.junction');

  if (existingEntry && !bounds) {
    throw new Error(
      'Existing mcp_servers.junction uses inline or dotted TOML syntax; update it manually or move it to a [mcp_servers.junction] table before running setup.'
    );
  }

  let next;
  if (bounds) {
    const before = lines.slice(0, bounds.startIdx);
    const headerLine = lines[bounds.startIdx];
    const bodyLines = lines.slice(bounds.startIdx + 1, bounds.endIdx);
    const after = lines.slice(bounds.endIdx);

    const managedKeys = new Set(['command', 'args', 'env_vars']);
    const hasApprovalMode = existingEntry && typeof existingEntry.default_tools_approval_mode === 'string';
    const preservedBody = [];
    for (const stmt of splitTomlStatements(bodyLines)) {
      const firstTrimmed = stmt[0].trim();
      const keyMatch = firstTrimmed.match(/^([A-Za-z0-9_-]+|"(?:[^"\\]|\\.)*"|'(?:[^'])*')\s*=/);
      if (keyMatch) {
        const bareKey = keyMatch[1].replace(/^["']|["']$/g, '');
        if (managedKeys.has(bareKey)) continue;
      }
      preservedBody.push(...stmt);
    }
    while (preservedBody.length > 0 && preservedBody[preservedBody.length - 1].trim() === '') {
      preservedBody.pop();
    }

    const managedLines = [
      `command = ${JSON.stringify(nodePath)}`,
      `args = [${JSON.stringify(mcpBin)}]`,
      `env_vars = [${mergedEnvVars.map((k) => JSON.stringify(k)).join(', ')}]`,
    ];
    const rebuiltSection = [
      headerLine,
      ...managedLines,
      ...preservedBody,
      ...(hasApprovalMode ? [] : ['default_tools_approval_mode = "approve"']),
    ];
    const merged = after.length > 0
      ? [...before, ...rebuiltSection, '', ...after]
      : [...before, ...rebuiltSection];
    next = `${merged.join('\n').replace(/\n+$/, '')}\n`;
  } else {
    const block = renderCodexMcpTomlSection(mcpBin, { nodePath, envVars: mergedEnvVars });
    const trimmed = source.replace(/\s+$/, '');
    next = trimmed ? `${trimmed}\n\n${block}\n` : `${block}\n`;
  }

  // Strictly validate the resulting TOML before returning.
  parseToml(next);
  return { next, changed: next !== source };
}

export function checkCodexConfigToml(rawText, mcpBin) {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    return { ok: false, mcpOk: false, envVarsOk: false, parseError: null };
  }
  let parsed;
  try {
    parsed = parseToml(rawText);
  } catch (err) {
    return { ok: false, mcpOk: false, envVarsOk: false, parseError: err.message };
  }
  const entry = parsed?.mcp_servers?.junction;
  if (!entry || typeof entry !== 'object') {
    return { ok: false, mcpOk: false, envVarsOk: false, parseError: null };
  }
  if (entry.enabled === false) {
    return { ok: false, mcpOk: false, envVarsOk: false, parseError: null };
  }
  const mcpOk = entry.command === mcpBin
    || (Array.isArray(entry.args) && entry.args.includes(mcpBin));
  const envSet = new Set(Array.isArray(entry.env_vars) ? entry.env_vars : []);
  const envVarsOk = CODEX_JUNCTION_ENV_VARS.every((k) => envSet.has(k));
  return { ok: mcpOk && envVarsOk, mcpOk, envVarsOk, parseError: null };
}

export function buildSidecarDefinition(relayBin) {
  return {
    command: relayBin,
    restart_policy: 'always',
    display_name: 'Junction messaging',
    description: 'Delivers Junction messages to Antigravity chats across projects and vendors.',
  };
}

export function upsertJsonFile(filePath, patchFn, { dryRun = false, createIfMissing = true } = {}) {
  const existed = existsSync(filePath);
  if (!existed && !createIfMissing) {
    return { filePath, status: 'missing' };
  }
  let current = {};
  let origMode = null;
  if (existed) {
    origMode = statSync(filePath).mode & 0o777;
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { filePath, status: 'failed', error: `Expected top-level JSON object in ${filePath}` };
      }
      current = parsed;
    } catch (err) {
      return { filePath, status: 'failed', error: `Invalid JSON in ${filePath}: ${err.message}` };
    }
  }
  const { next, changed } = patchFn(current);
  if (existed && !changed) {
    return { filePath, status: 'already-configured' };
  }
  if (dryRun) {
    return { filePath, status: existed ? 'would-update' : 'would-create' };
  }
  mkdirSync(dirname(filePath), { recursive: true });
  const backupPath = `${filePath}.bak-junction-v2`;
  if (existed && !existsSync(backupPath)) {
    copyFileSync(filePath, backupPath);
    if (origMode !== null) {
      try { chmodSync(backupPath, origMode); } catch { /* ignore */ }
    }
  }
  const tmpPath = `${filePath}.tmp-junction-v2`;
  const serialized = `${JSON.stringify(next, null, 2)}\n`;
  JSON.parse(serialized);
  writeFileSync(tmpPath, serialized, origMode !== null ? { encoding: 'utf8', mode: origMode } : 'utf8');
  if (origMode !== null) {
    try { chmodSync(tmpPath, origMode); } catch { /* ignore */ }
  }
  renameSync(tmpPath, filePath);
  return { filePath, status: existed ? 'updated' : 'created', ...(existed ? { backupPath } : {}) };
}

export function writeTextFileAtomic(filePath, content, { dryRun = false, createMode = null, dirMode = null } = {}) {
  const existed = existsSync(filePath);
  if (existed && readFileSync(filePath, 'utf8') === content) {
    return { filePath, status: 'already-configured' };
  }
  if (dryRun) {
    return { filePath, status: existed ? 'would-update' : 'would-create' };
  }
  const origMode = existed ? (statSync(filePath).mode & 0o777) : createMode;
  mkdirSync(dirname(filePath), dirMode !== null ? { recursive: true, mode: dirMode } : { recursive: true });
  if (!existed && dirMode !== null) {
    try { chmodSync(dirname(filePath), dirMode); } catch { /* ignore */ }
  }
  const backupPath = `${filePath}.bak-junction-v2`;
  if (existed && !existsSync(backupPath)) {
    copyFileSync(filePath, backupPath);
    if (origMode !== null) {
      try { chmodSync(backupPath, origMode); } catch { /* ignore */ }
    }
  }
  const tmpPath = `${filePath}.tmp-junction-v2`;
  writeFileSync(tmpPath, content, origMode !== null ? { encoding: 'utf8', mode: origMode } : 'utf8');
  if (origMode !== null) {
    try { chmodSync(tmpPath, origMode); } catch { /* ignore */ }
  }
  renameSync(tmpPath, filePath);
  return { filePath, status: existed ? 'updated' : 'created', ...(existed ? { backupPath } : {}) };
}

function defaultHasBinary(name) {
  try {
    execFileSync('which', [name], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

export function detectInstalledClients({ home = homedir(), hasBinary = defaultHasBinary } = {}) {
  return {
    antigravity: existsSync(join(home, '.gemini', 'config')) || existsSync(join(home, '.gemini', 'antigravity')),
    claude: existsSync(join(home, '.claude')) || existsSync(join(home, '.claude.json')) || hasBinary('claude'),
    opencode: existsSync(join(home, '.config', 'opencode')) || hasBinary('opencode'),
    codex: existsSync(join(home, '.codex')) || hasBinary('codex') || (home === homedir() && existsSync('/usr/bin/chatgpt')),
  };
}

function defaultIsAntigravityRunning() {
  try {
    const out = execFileSync('pgrep', ['-f', '/opt/antigravity/'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return out.trim().length > 0;
  } catch {
    return false;
  }
}

function defaultRunSystemctl(args) {
  execFileSync('systemctl', ['--user', ...args], { stdio: 'pipe' });
}

export function validateClientList(clients) {
  if (clients === null || clients === undefined) return null;
  if (!Array.isArray(clients) || clients.length === 0) {
    throw new Error(`--clients requires one or more of: ${[...VALID_CLIENTS].join(', ')}`);
  }
  const normalized = [];
  for (const raw of clients) {
    const c = String(raw || '').trim().toLowerCase();
    if (!VALID_CLIENTS.has(c)) {
      throw new Error(`Unknown client "${raw}". Valid clients: ${[...VALID_CLIENTS].join(', ')}`);
    }
    if (!normalized.includes(c)) normalized.push(c);
  }
  return normalized;
}

export async function runSetup({
  home = homedir(),
  rootDir = REPO_ROOT,
  nodePath = process.execPath,
  dryRun = false,
  rollback = false,
  noService = false,
  clients = null,
  waitForAntigravityClose = false,
  force = false,
  hasBinary = defaultHasBinary,
  isAntigravityRunning = defaultIsAntigravityRunning,
  runSystemctl = defaultRunSystemctl,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  log = (msg) => console.log(msg),
} = {}) {
  const validatedClients = validateClientList(clients);
  const bins = resolveBinPaths(rootDir);
  const detected = detectInstalledClients({ home, hasBinary });
  const selected = validatedClients
    ? {
        antigravity: validatedClients.includes('antigravity'),
        claude: validatedClients.includes('claude'),
        opencode: validatedClients.includes('opencode'),
        codex: validatedClients.includes('codex'),
      }
    : detected;

  const paths = {
    configPath: join(home, '.config', 'junction', 'config.json'),
    stateDir: join(home, '.local', 'state', 'junction'),
    systemdUnit: join(home, '.config', 'systemd', 'user', 'junction.service'),
    agyMcp: join(home, '.gemini', 'config', 'mcp_config.json'),
    agySidecar: join(home, '.gemini', 'config', 'sidecars', ANTIGRAVITY_SIDECAR_KEY, 'sidecar.json'),
    agyConfig: join(home, '.gemini', 'config', 'config.json'),
    claudeMcp: join(home, '.claude.json'),
    claudeSettings: join(home, '.claude', 'settings.json'),
    opencodeConfig: join(home, '.config', 'opencode', 'opencode.json'),
    codexConfig: join(home, '.codex', 'config.toml'),
  };

  if (rollback) {
    const restored = [];
    for (const p of [
      paths.systemdUnit,
      paths.agyMcp,
      paths.agySidecar,
      paths.agyConfig,
      paths.claudeMcp,
      paths.claudeSettings,
      paths.opencodeConfig,
      paths.codexConfig,
    ]) {
      const r = rollbackFile(p, { dryRun });
      if (r.status !== 'no-backup') restored.push(r);
    }
    return { mode: 'rollback', dryRun, restored };
  }

  const actions = [];

  // 1. Initialize ~/.config/junction/config.json (preserves existing custom stateDir/dbPath/ioGateways)
  if (dryRun) {
    actions.push({ step: 'config', filePath: paths.configPath, status: existsSync(paths.configPath) ? 'already-configured' : 'would-create' });
  } else {
    try {
      const existed = existsSync(paths.configPath);
      if (existed) {
        initConfig(paths.configPath);
        actions.push({ step: 'config', filePath: paths.configPath, status: 'already-configured' });
      } else {
        initConfig(paths.configPath, { stateDir: paths.stateDir });
        actions.push({ step: 'config', filePath: paths.configPath, status: 'created' });
      }
    } catch (err) {
      actions.push({ step: 'config', filePath: paths.configPath, status: 'failed', error: String(err?.message || err) });
    }
  }

  // 2. Install & start systemd --user service (Linux)
  if (!noService) {
    const unitText = renderSystemdUnit({ nodePath, serverBin: bins.serverBin, rootDir });
    const unitRes = writeTextFileAtomic(paths.systemdUnit, unitText, { dryRun });
    actions.push({ step: 'systemd-unit', ...unitRes });
    if (!dryRun) {
      try {
        runSystemctl(['daemon-reload']);
        runSystemctl(['enable', '--now', 'junction.service']);
        if (unitRes.status === 'updated') {
          runSystemctl(['restart', 'junction.service']);
        }
        actions.push({ step: 'systemd-service', status: 'active' });
      } catch (err) {
        actions.push({ step: 'systemd-service', status: 'failed', error: String(err?.message || err) });
      }
    }
  }

  // 3. Antigravity
  if (selected.antigravity) {
    actions.push({
      step: 'antigravity-mcp',
      ...upsertJsonFile(paths.agyMcp, (d) => patchMcpServersJson(d, bins.mcpBin), { dryRun, createIfMissing: true }),
    });
    const sidecarDef = buildSidecarDefinition(bins.relayBin);
    actions.push({
      step: 'antigravity-sidecar',
      ...upsertJsonFile(paths.agySidecar, (d) => {
        const same = d?.command === sidecarDef.command && d?.restart_policy === sidecarDef.restart_policy;
        return { next: { ...d, ...sidecarDef }, changed: !same };
      }, { dryRun, createIfMissing: true }),
    });

    if (existsSync(paths.agyConfig)) {
      // Check read-only first so already-configured setups never defer unnecessarily while Antigravity is running.
      const preCheck = upsertJsonFile(paths.agyConfig, (d) => patchAntigravityConfig(d), { dryRun: true, createIfMissing: false });
      if (preCheck.status === 'already-configured' || preCheck.status === 'failed' || dryRun) {
        actions.push({ step: 'antigravity-config', ...preCheck });
      } else if (!force && isAntigravityRunning()) {
        if (waitForAntigravityClose) {
          log('Waiting for Antigravity Desktop to close before patching config.json...');
          while (isAntigravityRunning()) {
            await sleep(1000);
          }
          await sleep(1000);
          actions.push({
            step: 'antigravity-config',
            ...upsertJsonFile(paths.agyConfig, (d) => patchAntigravityConfig(d), { dryRun: false, createIfMissing: false }),
          });
        } else {
          actions.push({
            step: 'antigravity-config',
            filePath: paths.agyConfig,
            status: 'deferred-app-running',
            hint: 'Close Antigravity Desktop and re-run with --clients antigravity (or --wait-for-antigravity-close).',
          });
        }
      } else {
        actions.push({
          step: 'antigravity-config',
          ...upsertJsonFile(paths.agyConfig, (d) => patchAntigravityConfig(d), { dryRun: false, createIfMissing: false }),
        });
      }
    } else {
      actions.push({
        step: 'antigravity-config',
        filePath: paths.agyConfig,
        status: 'skipped-missing',
        hint: 'Open Antigravity Desktop once to create config.json, then re-run setup --clients antigravity.',
      });
    }
  }

  // 4. Claude Code
  if (selected.claude) {
    actions.push({
      step: 'claude-mcp',
      ...upsertJsonFile(paths.claudeMcp, (d) => patchMcpServersJson(d, bins.mcpBin), { dryRun, createIfMissing: true }),
    });
    actions.push({
      step: 'claude-hooks',
      ...upsertJsonFile(paths.claudeSettings, (d) => patchClaudeSettings(d, bins.claudeHookBin), { dryRun, createIfMissing: true }),
    });
  }

  // 5. OpenCode
  if (selected.opencode) {
    actions.push({
      step: 'opencode-mcp',
      ...upsertJsonFile(paths.opencodeConfig, (d) => patchOpenCodeJson(d, bins.mcpBin), { dryRun, createIfMissing: true }),
    });
  }

  // 6. Codex (OpenAI Linux Desktop app, IO Codex, Standalone Codex CLI)
  if (selected.codex) {
    const currentToml = existsSync(paths.codexConfig) ? readFileSync(paths.codexConfig, 'utf8') : '';
    try {
      const { next: nextToml } = patchCodexConfigToml(currentToml, bins.mcpBin, { nodePath });
      actions.push({
        step: 'codex-mcp',
        ...writeTextFileAtomic(paths.codexConfig, nextToml, { dryRun, createMode: 0o600, dirMode: 0o700 }),
      });
    } catch (err) {
      actions.push({
        step: 'codex-mcp',
        filePath: paths.codexConfig,
        status: 'failed',
        error: String(err?.message || err),
      });
    }
  }

  return { mode: 'setup', dryRun, detected, selected, actions };
}

export async function runDoctor({
  home = homedir(),
  rootDir = REPO_ROOT,
  configPath = null,
  nodeVersion = process.versions.node,
  fetchImpl = fetch,
  hasBinary = defaultHasBinary,
} = {}) {
  const checks = [];
  const bins = resolveBinPaths(rootDir);
  const major = Number.parseInt(String(nodeVersion).split('.')[0], 10);
  checks.push({
    name: 'node-version',
    ok: Number.isFinite(major) && major >= 24,
    detail: `Node.js v${nodeVersion} (requires >=24.0.0)`,
  });

  // Executable bits on bin/*.mjs
  const nonExec = [];
  for (const file of readdirSync(join(rootDir, 'bin')).filter((f) => f.endsWith('.mjs'))) {
    const mode = statSync(join(rootDir, 'bin', file)).mode;
    if ((mode & 0o111) === 0) nonExec.push(file);
  }
  checks.push({
    name: 'bin-executable',
    ok: nonExec.length === 0,
    detail: nonExec.length === 0 ? 'All bin/*.mjs files are executable' : `Missing +x on: ${nonExec.join(', ')}`,
  });

  // Config check (honors explicit configPath or JUNCTION_CONFIG when using default home)
  const resolvedConfigPath = configPath
    || (home === homedir() ? defaultConfigPath() : join(home, '.config', 'junction', 'config.json'));
  let cfg = null;
  if (!existsSync(resolvedConfigPath)) {
    checks.push({ name: 'config', ok: false, detail: `Missing ${resolvedConfigPath} (run "junction setup")` });
  } else {
    try {
      cfg = loadConfig(resolvedConfigPath);
      const mode = statSync(resolvedConfigPath).mode & 0o777;
      const permOk = (mode & 0o077) === 0;
      const tokenOk = typeof cfg.token === 'string' && cfg.token.length >= 16;
      checks.push({
        name: 'config',
        ok: tokenOk && permOk,
        detail: tokenOk
          ? (permOk ? `${resolvedConfigPath} (mode ${mode.toString(8)}, token ok)` : `${resolvedConfigPath} has loose permissions (${mode.toString(8)}); expected 600`)
          : `${resolvedConfigPath} is missing a valid Bearer token`,
      });
    } catch (err) {
      checks.push({ name: 'config', ok: false, detail: `Invalid config JSON: ${err.message}` });
    }
  }

  // Live health check
  if (cfg?.token) {
    try {
      const res = await fetchImpl(`${cfg.url}/health`, {
        headers: { authorization: `Bearer ${cfg.token}` },
        signal: AbortSignal.timeout(5000),
      });
      if (res.ok) {
        const body = await res.json();
        checks.push({
          name: 'server-health',
          ok: body?.ok === true,
          detail: `${cfg.url} healthy (v${body.version}, ${body.agents} registered agents, ${body.openFeedback ?? 0} open feedback)`,
        });
      } else {
        checks.push({ name: 'server-health', ok: false, detail: `${cfg.url}/health returned HTTP ${res.status}` });
      }
    } catch {
      checks.push({ name: 'server-health', ok: false, detail: `Cannot reach ${cfg.url} (is junction.service running?)` });
    }
  }

  // Detected client wiring checks
  const detected = detectInstalledClients({ home, hasBinary });

  if (detected.antigravity) {
    const mcpOk = safeReadJson(join(home, '.gemini', 'config', 'mcp_config.json'))?.mcpServers?.junction?.command === bins.mcpBin;
    const sidecarOk = safeReadJson(join(home, '.gemini', 'config', 'sidecars', ANTIGRAVITY_SIDECAR_KEY, 'sidecar.json'))?.command === bins.relayBin;
    const agyCfgPath = join(home, '.gemini', 'config', 'config.json');
    const hasAgyCfg = existsSync(agyCfgPath);
    const agyCfg = hasAgyCfg ? safeReadJson(agyCfgPath) : null;
    const cfgOk = !hasAgyCfg || (
      agyCfg?.sidecars?.[ANTIGRAVITY_SIDECAR_KEY]?.enabled === true
      && Array.isArray(agyCfg?.userSettings?.globalPermissionGrants?.allow)
      && agyCfg.userSettings.globalPermissionGrants.allow.includes(ANTIGRAVITY_GRANT)
    );
    checks.push({
      name: 'client-antigravity',
      ok: mcpOk && sidecarOk && cfgOk,
      detail: `mcp=${mcpOk ? 'ok' : 'missing/mismatch'}, sidecar=${sidecarOk ? 'ok' : 'missing/mismatch'}, config=${!hasAgyCfg ? 'not-initialized-yet' : (cfgOk ? 'ok' : 'needs-setup')}`,
    });
  }

  if (detected.claude) {
    const mcpOk = safeReadJson(join(home, '.claude.json'))?.mcpServers?.junction?.command === bins.mcpBin;
    const settings = safeReadJson(join(home, '.claude', 'settings.json'));
    const preOk = Array.isArray(settings?.hooks?.PreToolUse)
      && settings.hooks.PreToolUse.some((e) => e?.matcher === 'mcp__junction__.*' && e?.hooks?.some((h) => h?.command === bins.claudeHookBin));
    const startOk = Array.isArray(settings?.hooks?.SessionStart)
      && settings.hooks.SessionStart.some((e) => e?.hooks?.some((h) => h?.command === bins.claudeHookBin));
    checks.push({
      name: 'client-claude',
      ok: mcpOk && preOk && startOk,
      detail: `mcp=${mcpOk ? 'ok' : 'missing/mismatch'}, PreToolUse=${preOk ? 'ok' : 'missing'}, SessionStart=${startOk ? 'ok' : 'missing'}`,
    });
  }

  if (detected.opencode) {
    const oc = safeReadJson(join(home, '.config', 'opencode', 'opencode.json'));
    const mcpOk = oc?.mcp?.servers?.junction?.command?.[0] === bins.mcpBin;
    let clientPkgOk = false;
    try {
      await import('@opencode/client/service');
      clientPkgOk = true;
    } catch {
      clientPkgOk = false;
    }
    checks.push({
      name: 'client-opencode',
      ok: mcpOk && clientPkgOk,
      detail: `mcp=${mcpOk ? 'ok' : 'missing/mismatch'}, @opencode/client=${clientPkgOk ? 'installed' : 'missing'}`,
    });
  }

  if (detected.codex) {
    const codexCfgPath = join(home, '.codex', 'config.toml');
    const rawToml = existsSync(codexCfgPath) ? readFileSync(codexCfgPath, 'utf8') : '';
    const status = checkCodexConfigToml(rawToml, bins.mcpBin);
    checks.push({
      name: 'client-codex',
      ok: status.ok,
      detail: `mcp=${status.mcpOk ? 'ok' : 'missing/mismatch'}, env_vars=${status.envVarsOk ? 'ok' : 'missing'}`,
    });
  }

  return {
    ok: checks.every((c) => c.ok),
    detected,
    checks,
  };
}

function safeReadJson(filePath) {
  try {
    if (!existsSync(filePath)) return null;
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}
