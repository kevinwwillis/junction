#!/usr/bin/env node
import { loadConfig } from '../src/config.mjs';
import { ClaudeBindingStore, defaultClaudeBindingsPath } from '../src/claude-bindings.mjs';

try {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (raw) {
    const event = JSON.parse(raw);
    const cfg = loadConfig();
    const store = new ClaudeBindingStore(defaultClaudeBindingsPath(cfg.stateDir));
    try {
      store.recordHookEvent(event, process.env);
    } finally {
      store.close();
    }
  }
} catch (err) {
  // Hook must never block a Claude tool call.
  console.error(`junction-claude-hook: call not recorded: ${err.message}`);
}
