#!/usr/bin/env node
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { initConfig, loadConfig } from '../src/config.mjs';
import { renderCodexMcpTomlSection, runDoctor, runSetup, validateClientList } from '../src/setup.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');
const cmd = process.argv[2] || 'help';
const rest = process.argv.slice(3);

const USAGE = [
  'Usage: junction <command> [options]',
  '',
  'Commands:',
  '  setup [options]             Initialize config, systemd --user unit, and detected clients',
  '    --dry-run                   Preview changes without writing files or touching systemd',
  '    --rollback                  Restore pre-Junction .bak-junction-v2 config backups',
  '    --no-service                Skip systemd --user unit installation/start',
  '    --clients <list>            Comma-separated clients: antigravity,claude,opencode,codex',
  '    --wait-for-antigravity-close Wait until Antigravity Desktop exits before patching config.json',
  '    --force                     Patch Antigravity config.json even if the app appears running',
  '  doctor [--json]             Verify Node 24+, config, executable bits, live server, and clients',
  '  init                        Initialize ~/.config/junction/config.json only',
  '  health                      Fetch live server /health JSON',
  '  agents [space] [--query T] [--all]  List or search Phonebook agents',
  '  feedback [status|all]       List submitted agent feedback (open|triaged|resolved|wontfix|all)',
  '  config-snippets             Print manual JSON snippets for all supported clients',
].join('\n');

if (cmd === 'help' || cmd === '--help' || cmd === '-h' || rest.includes('--help') || rest.includes('-h')) {
  console.log(USAGE);
  process.exit(0);
}

function parseSetupArgs(args) {
  const opts = {
    dryRun: false,
    rollback: false,
    noService: false,
    waitForAntigravityClose: false,
    force: false,
    clients: null,
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--rollback') opts.rollback = true;
    else if (arg === '--no-service') opts.noService = true;
    else if (arg === '--wait-for-antigravity-close') opts.waitForAntigravityClose = true;
    else if (arg === '--force') opts.force = true;
    else if (arg.startsWith('--clients=')) {
      const raw = arg.slice('--clients='.length);
      opts.clients = validateClientList(raw.split(',').map((s) => s.trim()).filter(Boolean));
    } else if (arg === '--clients') {
      const val = args[++i];
      if (!val || val.startsWith('-')) {
        throw new Error('--clients requires a comma-separated list: antigravity,claude,opencode,codex');
      }
      opts.clients = validateClientList(val.split(',').map((s) => s.trim()).filter(Boolean));
    } else {
      throw new Error(`Unknown setup option: ${arg}`);
    }
  }
  return opts;
}

try {
  if (cmd === 'setup') {
    const opts = parseSetupArgs(rest);
    const res = await runSetup({ rootDir: repoRoot, ...opts });
    console.log(JSON.stringify(res, null, 2));
    const hasProblem = (res.actions || []).some((a) => a.status === 'deferred-app-running' || a.status === 'failed');
    if (hasProblem) process.exit(2);
  } else if (cmd === 'doctor') {
    for (const arg of rest) {
      if (arg !== '--json') throw new Error(`Unknown doctor option: ${arg}`);
    }
    const report = await runDoctor({ rootDir: repoRoot });
    if (rest.includes('--json')) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      for (const c of report.checks) {
        const icon = c.ok ? 'OK  ' : 'FAIL';
        console.log(`[${icon}] ${c.name}: ${c.detail}`);
      }
      console.log(report.ok ? '\nJunction doctor: all checks passed.' : '\nJunction doctor: one or more checks failed.');
    }
    if (!report.ok) process.exit(1);
  } else if (cmd === 'init') {
    if (rest.length > 0) throw new Error(`Unexpected arguments for init: ${rest.join(' ')}`);
    const cfg = initConfig();
    console.log(JSON.stringify({
      configPath: cfg.configPath,
      url: cfg.url,
      stateDir: cfg.stateDir,
      dbPath: cfg.dbPath,
      ioGateways: cfg.ioGateways,
      tokenInitialized: Boolean(cfg.token),
    }, null, 2));
  } else if (cmd === 'health') {
    if (rest.length > 0) throw new Error(`Unexpected arguments for health: ${rest.join(' ')}`);
    const cfg = loadConfig();
    const res = await fetch(`${cfg.url}/health`, {
      headers: { authorization: `Bearer ${cfg.token}` },
      signal: AbortSignal.timeout(5000),
    });
    console.log(await res.text());
    if (!res.ok) process.exit(1);
  } else if (cmd === 'agents') {
    const cfg = loadConfig();
    const params = new URLSearchParams();
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === '--all' || arg === '--include-inactive') {
        params.set('includeInactive', 'true');
      } else if (arg.startsWith('--query=')) {
        const q = arg.slice('--query='.length);
        if (q) params.set('query', q);
      } else if (arg === '--query') {
        const q = rest[++i];
        if (!q || q.startsWith('-')) throw new Error('--query requires a search string');
        params.set('query', q);
      } else if (!arg.startsWith('-') && !params.has('space')) {
        params.set('space', arg);
      } else {
        throw new Error(`Unknown agents option: ${arg}`);
      }
    }
    const qs = params.toString() ? `?${params.toString()}` : '';
    const res = await fetch(`${cfg.url}/api/agents${qs}`, {
      headers: { authorization: `Bearer ${cfg.token}` },
      signal: AbortSignal.timeout(5000),
    });
    console.log(await res.text());
    if (!res.ok) process.exit(1);
  } else if (cmd === 'feedback') {
    if (rest.length > 1) throw new Error(`Unexpected arguments for feedback: ${rest.slice(1).join(' ')}`);
    const cfg = loadConfig();
    const statusArg = rest[0] || 'open';
    const qs = statusArg === 'all' ? '' : `?status=${encodeURIComponent(statusArg)}`;
    const res = await fetch(`${cfg.url}/api/feedback${qs}`, {
      headers: { authorization: `Bearer ${cfg.token}` },
      signal: AbortSignal.timeout(5000),
    });
    console.log(await res.text());
    if (!res.ok) process.exit(1);
  } else if (cmd === 'config-snippets') {
    if (rest.length > 0) throw new Error(`Unexpected arguments for config-snippets: ${rest.join(' ')}`);
    const mcpBin = resolve(repoRoot, 'bin/junction-mcp.mjs');
    const relayBin = resolve(repoRoot, 'bin/junction-antigravity-relay.mjs');
    const agyHookBin = resolve(repoRoot, 'bin/junction-antigravity-hook.mjs');
    const claudeHookBin = resolve(repoRoot, 'bin/junction-claude-hook.mjs');
    console.log(JSON.stringify({
      antigravity_mcp_config: { junction: { command: mcpBin } },
      antigravity_sidecar_json: {
        command: relayBin,
        restart_policy: 'always',
        display_name: 'Junction messaging',
        description: 'Delivers Junction messages to Antigravity chats across projects and vendors.',
      },
      antigravity_config_json_additions: {
        sidecars: { 'junction-relay': { enabled: true } },
        globalPermissionGrant: 'mcp(junction/*)',
      },
      antigravity_hooks_json_optional_agy: {
        junction: { PreInvocation: [{ type: 'command', command: agyHookBin, timeout: 10 }] },
      },
      claude_mcp_entry: { junction: { command: mcpBin } },
      claude_settings_hooks: {
        PreToolUse: [{ matcher: 'mcp__junction__.*', hooks: [{ type: 'command', command: claudeHookBin, timeout: 10 }] }],
        SessionStart: [{ hooks: [{ type: 'command', command: claudeHookBin, timeout: 10 }] }],
      },
      opencode_mcp_servers_entry: {
        mcp: { servers: { junction: { type: 'local', command: [mcpBin] } } },
      },
      codex_config_toml_section: renderCodexMcpTomlSection(mcpBin),
    }, null, 2));
  } else {
    console.error(`Unknown command: ${cmd}\n\n${USAGE}`);
    process.exit(1);
  }
} catch (err) {
  console.error(`Error: ${err.message}`);
  process.exit(1);
}
