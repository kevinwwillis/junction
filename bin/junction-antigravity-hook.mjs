#!/usr/bin/env node
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildAgyPreInvocationHookOutput } from '../src/antigravity-relay.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const relayBinary = resolve(__dirname, 'junction-antigravity-relay.mjs');

let output = {};
try {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const event = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  output = buildAgyPreInvocationHookOutput(event, { relayBinary, env: process.env });
} catch (err) {
  console.error(`junction-antigravity-hook: ${err.message}`);
}
process.stdout.write(`${JSON.stringify(output)}\n`);
