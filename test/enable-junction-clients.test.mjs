import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ANTIGRAVITY_GRANT,
  ANTIGRAVITY_SIDECAR_KEY,
  CLAUDE_HOOK_CMD,
  applyJsonPatch,
  patchAntigravityConfig,
  patchClaudeSettings,
  rollbackFile,
} from '../scripts/enable-junction-clients.mjs';

const tempDirs = [];
afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop(), { recursive: true, force: true });
});

describe('enable-junction-clients setup script', () => {
  it('idempotently patches Claude settings and Antigravity config, supports dry-run and rollback, and preserves existing entries', () => {
    const dir = mkdtempSync(join(tmpdir(), 'junction-v2-setup-'));
    tempDirs.push(dir);

    const claudePath = join(dir, 'settings.json');
    const agyPath = join(dir, 'config.json');

    const origClaude = {
      hooks: {
        PreToolUse: [{ matcher: 'mcp__other__.*', hooks: [{ type: 'command', command: '/home/alice/.local/bin/other-claude-hook', timeout: 10 }] }],
        SessionStart: [{ hooks: [{ type: 'command', command: '/home/alice/.local/bin/other-claude-hook', timeout: 10 }] }],
      },
      model: 'sonnet',
    };
    const origAgy = {
      sidecars: { 'other-relay': { enabled: true, projectId: 'abc' } },
      userSettings: { globalPermissionGrants: { allow: ['mcp(other/*)'] } },
    };

    writeFileSync(claudePath, JSON.stringify(origClaude, null, 2));
    writeFileSync(agyPath, JSON.stringify(origAgy, null, 2));

    // Dry run does not mutate
    assert.equal(applyJsonPatch(claudePath, patchClaudeSettings, { dryRun: true }).status, 'would-update');
    assert.deepEqual(JSON.parse(readFileSync(claudePath, 'utf8')), origClaude);

    // Real apply updates both cleanly
    assert.equal(applyJsonPatch(claudePath, patchClaudeSettings).status, 'updated');
    assert.equal(applyJsonPatch(agyPath, patchAntigravityConfig).status, 'updated');

    const updatedClaude = JSON.parse(readFileSync(claudePath, 'utf8'));
    assert.equal(updatedClaude.hooks.PreToolUse.length, 2);
    assert.equal(updatedClaude.hooks.PreToolUse[1].matcher, 'mcp__junction__.*');
    assert.equal(updatedClaude.hooks.PreToolUse[1].hooks[0].command, CLAUDE_HOOK_CMD);
    assert.equal(updatedClaude.hooks.SessionStart.length, 2);
    assert.equal(updatedClaude.model, 'sonnet');

    const updatedAgy = JSON.parse(readFileSync(agyPath, 'utf8'));
    assert.equal(updatedAgy.sidecars[ANTIGRAVITY_SIDECAR_KEY].enabled, true);
    assert.equal(updatedAgy.sidecars[ANTIGRAVITY_SIDECAR_KEY].projectId, undefined);
    assert.equal(updatedAgy.sidecars['other-relay'].enabled, true);
    assert.ok(updatedAgy.userSettings.globalPermissionGrants.allow.includes(ANTIGRAVITY_GRANT));
    assert.ok(updatedAgy.userSettings.globalPermissionGrants.allow.includes('mcp(other/*)'));

    // Second run is a no-op
    assert.equal(applyJsonPatch(claudePath, patchClaudeSettings).status, 'already-configured');
    assert.equal(applyJsonPatch(agyPath, patchAntigravityConfig).status, 'already-configured');

    // Rollback restores exact originals
    assert.equal(rollbackFile(claudePath).status, 'restored');
    assert.equal(rollbackFile(agyPath).status, 'restored');
    assert.deepEqual(JSON.parse(readFileSync(claudePath, 'utf8')), origClaude);
    assert.deepEqual(JSON.parse(readFileSync(agyPath, 'utf8')), origAgy);
  });
});
