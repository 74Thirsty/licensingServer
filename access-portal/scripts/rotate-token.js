#!/usr/bin/env node
import { config } from '../src/config.js';
import { loadState, saveState, prepareStore } from '../src/store.js';
import { recordEvent, rotateToken } from '../src/auth.js';

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) out[key] = true;
      else {
        out[key] = next;
        i += 1;
      }
    } else {
      out._.push(arg);
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const tokenId = args._[0];
if (!tokenId) {
  console.error('Usage: node scripts/rotate-token.js <tokenId> [--ttl-days 30] [--label <text>]');
  process.exit(1);
}
const options = {};
if (args['ttl-days'] !== undefined) options.ttlDays = Number(args['ttl-days']);
if (typeof args.label === 'string') options.label = args.label;

try {
  prepareStore();
  const state = loadState();
  const result = rotateToken(state, tokenId, options);
  if (!result) {
    console.error(`Token not found: ${tokenId}`);
    process.exit(1);
  }
  recordEvent(state, {
    type: 'token_rotated',
    subject: result.newRecord.subject,
    oldTokenId: result.oldRecord.id,
    newTokenId: result.newRecord.id,
    sessionsRemoved: result.sessionsRemoved,
  });
  saveState(state);
  console.log(JSON.stringify({
    tokenId: result.newRecord.id,
    rotatedFrom: result.oldRecord.id,
    subject: result.newRecord.subject,
    label: result.newRecord.label,
    grants: result.newRecord.grants,
    expiresAt: result.newRecord.expiresAt,
    token: result.token,
    sessionsRemoved: result.sessionsRemoved,
    dataDir: config.dataDir,
  }, null, 2));
  console.error('The new token is shown once. The old token is revoked and its sessions are terminated.');
} catch (error) {
  console.error(`Token rotation failed: ${error.message}`);
  process.exit(1);
}
