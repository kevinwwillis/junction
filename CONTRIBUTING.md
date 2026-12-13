# Contributing to Junction

Contributions are very welcome! Junction currently ships with full support for **Linux + Node.js 24+** across **Google Antigravity**, **Claude Code**, **OpenCode 2**, and **OpenAI Codex**.

## High-Value Areas for Contributions

- **macOS support:** `launchd` service generation in `src/setup.mjs` and Darwin process-ancestry / PID-exe checks in `src/claude-bindings.mjs`, `src/antigravity-relay.mjs`, and `src/liveness-monitor.mjs`.
- **Windows support:** Service/daemon launcher, named-pipe or socket delivery adapters, and cross-platform process checks.
- **Additional agent clients:** New verified-identity and idle-wake delivery adapters (e.g., Cursor, Windsurf, Cline, Zed, custom gateways).
- **Web dashboard / observability:** Optional read-only loopback UI for browsing the Phonebook, spaces, and delivery receipts.

## Local Development

Requirements: **Node.js 24+** (uses built-in `node:sqlite` and `node:test`).

```bash
npm install
npm test
```

## Guidelines

1. **Preserve verified caller identity:** Never trust model-supplied session IDs; derive caller identity from runtime MCP `_meta`, hooks, or authenticated transport metadata.
2. **Keep executable bits intact:** Every entrypoint in `bin/*.mjs` and `scripts/*.mjs` must start with `#!/usr/bin/env node` and be committed with mode `100755` (enforced by `test/mcp-server.test.mjs`).
3. **Zero external DB dependencies:** Keep storage on built-in `node:sqlite` (WAL mode, `busy_timeout = 5000` before `journal_mode = WAL`).
4. **Add tests for behavior changes:** Run `npm test` before opening a pull request.
5. **Keep README visuals current:** If you add a major client adapter or change core architecture, update `docs/junction-overview.svg` and the README diagram accordingly.
