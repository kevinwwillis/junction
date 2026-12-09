#!/usr/bin/env node
/**
 * One-command setup helper for Junction v2 guarded client configs:
 *  - ~/.claude/settings.json  (PreToolUse + SessionStart junction-claude-hook)
 *  - ~/.gemini/config/config.json  (sidecars.junction-relay + mcp(junction/*))
 *
 * Idempotent, creates .bak-junction-v2 backups before writing, writes atomically,
 * and refuses to touch Antigravity's config.json while Antigravity is running
 * (use --wait-for-antigravity-close to wait until you close the App, then apply).
 *
 * Usage:
 *   node scripts/enable-junction-clients.mjs [--wait-for-antigravity-close] [--dry-run] [--claude-only] [--antigravity-only] [--rollback]
 */
import { copyFileSync, chmodSync, existsSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const v2Root = resolve(__dirname, '..');
export const CLAUDE_HOOK_CMD = resolve(v2Root, 'bin/junction-claude-hook.mjs');
export const ANTIGRAVITY_SIDECAR_KEY = 'junction-relay';
export const ANTIGRAVITY_GRANT = 'mcp(junction/*)';

export function patchClaudeSettings(data, hookCmd = CLAUDE_HOOK_CMD) {
  const next = (data && typeof data === 'object' && !Array.isArray(data)) ? structuredClone(data) : {};
  if (!next.hooks || typeof next.hooks !== 'object') next.hooks = {};
  if (!Array.isArray(next.hooks.PreToolUse)) next.hooks.PreToolUse = [];
  if (!Array.isArray(next.hooks.SessionStart)) next.hooks.SessionStart = [];

  const hasPre = next.hooks.PreToolUse.some(
    (entry) => entry?.matcher === 'mcp__junction__.*'
      && Array.isArray(entry?.hooks)
      && entry.hooks.some((h) => h?.command === hookCmd)
  );
  if (!hasPre) {
    next.hooks.PreToolUse.push({
      matcher: 'mcp__junction__.*',
      hooks: [{ type: 'command', command: hookCmd, timeout: 10 }],
    });
  }

  const hasStart = next.hooks.SessionStart.some(
    (entry) => Array.isArray(entry?.hooks) && entry.hooks.some((h) => h?.command === hookCmd)
  );
  if (!hasStart) {
    next.hooks.SessionStart.push({
      hooks: [{ type: 'command', command: hookCmd, timeout: 10 }],
    });
  }

  return { next, changed: !hasPre || !hasStart };
}

export function patchAntigravityConfig(data) {
  const next = (data && typeof data === 'object' && !Array.isArray(data)) ? structuredClone(data) : {};
  let changed = false;

  if (!next.sidecars || typeof next.sidecars !== 'object') next.sidecars = {};
  if (next.sidecars[ANTIGRAVITY_SIDECAR_KEY]?.enabled !== true) {
    next.sidecars[ANTIGRAVITY_SIDECAR_KEY] = {
      ...(next.sidecars[ANTIGRAVITY_SIDECAR_KEY] || {}),
      enabled: true,
    };
    // Ensure no projectId restricts cross-project delivery on the global sidecar.
    delete next.sidecars[ANTIGRAVITY_SIDECAR_KEY].projectId;
    changed = true;
  }

  if (!next.userSettings || typeof next.userSettings !== 'object') next.userSettings = {};
  if (!next.userSettings.globalPermissionGrants || typeof next.userSettings.globalPermissionGrants !== 'object') {
    next.userSettings.globalPermissionGrants = {};
  }
  if (!Array.isArray(next.userSettings.globalPermissionGrants.allow)) {
    next.userSettings.globalPermissionGrants.allow = [];
  }
  if (!next.userSettings.globalPermissionGrants.allow.includes(ANTIGRAVITY_GRANT)) {
    next.userSettings.globalPermissionGrants.allow.push(ANTIGRAVITY_GRANT);
    changed = true;
  }

  return { next, changed };
}

export function applyJsonPatch(filePath, patchFn, { dryRun = false } = {}) {
  if (!existsSync(filePath)) {
    throw new Error(`Config file not found: ${filePath}`);
  }
  const current = JSON.parse(readFileSync(filePath, 'utf8'));
  const { next, changed } = patchFn(current);
  if (!changed) {
    return { filePath, status: 'already-configured' };
  }
  if (dryRun) {
    return { filePath, status: 'would-update', next };
  }
  const origMode = statSync(filePath).mode & 0o777;
  const backupPath = `${filePath}.bak-junction-v2`;
  if (!existsSync(backupPath)) {
    copyFileSync(filePath, backupPath);
    try { chmodSync(backupPath, origMode); } catch { /* ignore */ }
  }
  const tmpPath = `${filePath}.tmp-junction-v2`;
  const serialized = `${JSON.stringify(next, null, 2)}\n`;
  JSON.parse(serialized); // verify valid JSON before swap
  writeFileSync(tmpPath, serialized, { encoding: 'utf8', mode: origMode });
  try { chmodSync(tmpPath, origMode); } catch { /* ignore */ }
  renameSync(tmpPath, filePath);
  return { filePath, status: 'updated', backupPath };
}

export function rollbackFile(filePath, { dryRun = false } = {}) {
  const backupPath = `${filePath}.bak-junction-v2`;
  if (!existsSync(backupPath)) {
    return { filePath, status: 'no-backup' };
  }
  if (dryRun) {
    return { filePath, status: 'would-restore', backupPath };
  }
  copyFileSync(backupPath, filePath);
  return { filePath, status: 'restored', backupPath };
}

function isAntigravityAppRunning() {
  try {
    const out = execFileSync('pgrep', ['-f', '/opt/antigravity/'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return out.trim().length > 0;
  } catch {
    return false;
  }
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const dryRun = args.has('--dry-run');
  const rollback = args.has('--rollback');
  const waitForClose = args.has('--wait-for-antigravity-close');
  const force = args.has('--force');
  const claudeOnly = args.has('--claude-only');
  const agyOnly = args.has('--antigravity-only');

  const home = homedir();
  const claudeSettings = join(home, '.claude', 'settings.json');
  const agyConfig = join(home, '.gemini', 'config', 'config.json');

  if (rollback) {
    if (!agyOnly) console.log('Claude settings:', rollbackFile(claudeSettings, { dryRun }));
    if (!claudeOnly) console.log('Antigravity config:', rollbackFile(agyConfig, { dryRun }));
    return;
  }

  if (!agyOnly) {
    const res = applyJsonPatch(claudeSettings, (d) => patchClaudeSettings(d), { dryRun });
    console.log(`Claude settings (${claudeSettings}): ${res.status}`);
  }

  if (!claudeOnly) {
    if (!dryRun && !force && isAntigravityAppRunning()) {
      if (!waitForClose) {
        console.log('\nAntigravity App is currently running (it overwrites config.json on exit).');
        console.log('Close Antigravity App and re-run with --antigravity-only, OR run:');
        console.log(`  node ${resolve(__dirname, 'enable-junction-clients.mjs')} --wait-for-antigravity-close`);
        process.exitCode = 2;
        return;
      }
      process.stdout.write('Waiting for Antigravity App to close...');
      while (isAntigravityAppRunning()) {
        await new Promise((r) => setTimeout(r, 1000));
        process.stdout.write('.');
      }
      console.log(' closed!');
      await new Promise((r) => setTimeout(r, 1000));
    }

    const res = applyJsonPatch(agyConfig, (d) => patchAntigravityConfig(d), { dryRun });
    console.log(`Antigravity config (${agyConfig}): ${res.status}`);
    if (!dryRun && (res.status === 'updated' || res.status === 'already-configured')) {
      console.log('\nAll done! You can reopen Antigravity App now.');
    }
  }
}

const isDirectRun = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  main().catch((err) => {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  });
}
