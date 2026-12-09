import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JunctionStore } from '../src/store.mjs';
import { createJunctionHttpServer } from '../src/http.mjs';
import { renderSystemdUnit, runDoctor, runSetup } from '../src/setup.mjs';

const cleanups = [];
afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()();
  }
});

describe('junction setup and junction doctor', () => {
  it('renders portable systemd unit with unquoted WorkingDirectory and quoted ExecStart paths', () => {
    const unit = renderSystemdUnit({
      nodePath: '/usr/local/bin/node',
      serverBin: '/opt/My Projects/100%junction/bin/junction-server.mjs',
      rootDir: '/opt/My Projects/100%junction',
    });
    assert.ok(unit.includes('WorkingDirectory=/opt/My Projects/100%%junction\n'));
    assert.ok(unit.includes('ExecStart="/usr/local/bin/node" "/opt/My Projects/100%%junction/bin/junction-server.mjs"\n'));
    assert.ok(!unit.includes('/home/'));
  });

  it('sets up detected clients idempotently with backups, preserves 0600 modes, passes doctor against live server, and supports rollback', async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'junction-oss-home-'));
    cleanups.push(() => rmSync(fakeHome, { recursive: true, force: true }));

    // Seed pre-existing Antigravity, Claude, and OpenCode config dirs
    mkdirSync(join(fakeHome, '.gemini', 'config'), { recursive: true });
    mkdirSync(join(fakeHome, '.claude'), { recursive: true });
    mkdirSync(join(fakeHome, '.config', 'opencode'), { recursive: true });

    const origAgyCfg = { sidecars: {}, userSettings: { globalPermissionGrants: { allow: [] } } };
    const origClaudeJson = { mcpServers: { existing: { command: '/bin/true' } } };
    const origClaudeSettings = { hooks: {} };
    const origOc = { mcp: { servers: {} } };

    writeFileSync(join(fakeHome, '.gemini', 'config', 'config.json'), JSON.stringify(origAgyCfg, null, 2));
    writeFileSync(join(fakeHome, '.claude.json'), JSON.stringify(origClaudeJson, null, 2), { mode: 0o600 });
    chmodSync(join(fakeHome, '.claude.json'), 0o600);
    writeFileSync(join(fakeHome, '.claude', 'settings.json'), JSON.stringify(origClaudeSettings, null, 2));
    writeFileSync(join(fakeHome, '.config', 'opencode', 'opencode.json'), JSON.stringify(origOc, null, 2));

    // Dry-run touches nothing
    const dry = await runSetup({
      home: fakeHome,
      dryRun: true,
      hasBinary: () => false,
      isAntigravityRunning: () => false,
      runSystemctl: () => { throw new Error('should not call systemctl on dry-run'); },
    });
    assert.equal(existsSync(join(fakeHome, '.config', 'junction', 'config.json')), false);
    assert.ok(dry.actions.some((a) => a.step === 'systemd-unit' && a.status === 'would-create'));

    // Real setup with mocked systemctl
    const sysCalls = [];
    const res = await runSetup({
      home: fakeHome,
      hasBinary: () => false,
      isAntigravityRunning: () => false,
      runSystemctl: (args) => sysCalls.push(args.join(' ')),
    });
    assert.equal(res.detected.antigravity, true);
    assert.equal(res.detected.claude, true);
    assert.equal(res.detected.opencode, true);
    assert.ok(sysCalls.includes('daemon-reload'));
    assert.ok(sysCalls.includes('enable --now junction.service'));
    assert.equal(existsSync(join(fakeHome, '.config', 'systemd', 'user', 'junction.service')), true);

    // Original 0600 permissions on ~/.claude.json must be preserved!
    assert.equal(statSync(join(fakeHome, '.claude.json')).mode & 0o777, 0o600);

    // Start live HTTP server using generated config token on ephemeral port and update config URL for doctor
    const cfgPath = join(fakeHome, '.config', 'junction', 'config.json');
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
    assert.deepEqual(cfg.ioGateways, []);
    const store = new JunctionStore(join(fakeHome, '.local', 'state', 'junction', 'junction.db'));
    const srv = createJunctionHttpServer(store, { token: cfg.token });
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = srv.address().port;
    cfg.port = port;
    cfg.url = `http://127.0.0.1:${port}`;
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), { mode: 0o600 });
    cleanups.push(async () => {
      srv.closeIdleConnections?.();
      await new Promise((resolve) => srv.close(resolve));
      store.close();
    });

    // Doctor reports all checks passing!
    const doc = await runDoctor({ home: fakeHome, hasBinary: () => false });
    assert.equal(doc.ok, true, JSON.stringify(doc.checks, null, 2));

    // Re-running setup while Antigravity is running succeeds cleanly when already configured
    const res2 = await runSetup({
      home: fakeHome,
      noService: true,
      hasBinary: () => false,
      isAntigravityRunning: () => true,
    });
    assert.ok(res2.actions.every((a) => a.status === 'already-configured'));

    // Rollback restores original client configs cleanly
    const rb = await runSetup({ home: fakeHome, rollback: true });
    assert.ok(rb.restored.length >= 4);
    assert.deepEqual(JSON.parse(readFileSync(join(fakeHome, '.claude.json'), 'utf8')), origClaudeJson);
    assert.deepEqual(JSON.parse(readFileSync(join(fakeHome, '.gemini', 'config', 'config.json'), 'utf8')), origAgyCfg);
  });

  it('rejects --help side effects, unknown flags, invalid --clients, and reports corrupt JSON cleanly', async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'junction-oss-edge-'));
    cleanups.push(() => rmSync(fakeHome, { recursive: true, force: true }));
    const cli = join(import.meta.dirname, '..', 'bin', 'junction-cli.mjs');

    // --help must exit 0 without creating config
    const helpOut = execFileSync(process.execPath, [cli, 'setup', '--help', '--no-service'], {
      env: { ...process.env, HOME: fakeHome },
      encoding: 'utf8',
    });
    assert.ok(helpOut.includes('Usage: junction'));
    assert.equal(existsSync(join(fakeHome, '.config', 'junction', 'config.json')), false);

    // Unknown flag and invalid --clients must exit non-zero
    assert.throws(() => execFileSync(process.execPath, [cli, 'setup', '--dryrun'], { env: { ...process.env, HOME: fakeHome }, stdio: 'pipe' }));
    assert.throws(() => execFileSync(process.execPath, [cli, 'setup', '--clients=bogus', '--no-service'], { env: { ...process.env, HOME: fakeHome }, stdio: 'pipe' }));
    assert.throws(() => execFileSync(process.execPath, [cli, 'setup', '--clients', '--dry-run'], { env: { ...process.env, HOME: fakeHome }, stdio: 'pipe' }));

    // Corrupt JSON in opencode.json returns status: 'failed' with filePath instead of throwing unlabeled SyntaxError
    mkdirSync(join(fakeHome, '.config', 'opencode'), { recursive: true });
    writeFileSync(join(fakeHome, '.config', 'opencode', 'opencode.json'), '{ broken json', 'utf8');
    const res = await runSetup({
      home: fakeHome,
      noService: true,
      clients: ['opencode'],
      hasBinary: () => false,
    });
    const ocAct = res.actions.find((a) => a.step === 'opencode-mcp');
    assert.equal(ocAct.status, 'failed');
    assert.ok(ocAct.error.includes('opencode.json'));
  });
});
