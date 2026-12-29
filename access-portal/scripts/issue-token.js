#!/usr/bin/env node
import { config } from '../src/config.js';
import { loadState, saveState, prepareStore } from '../src/store.js';
import { issueToken, recordEvent } from '../src/auth.js';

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
const subject = args.subject || args._[0];
if (!subject) {
  console.error('Usage: node scripts/issue-token.js --subject <name> --grants product:level[,product:level] [--label <text>] [--ttl-days 30]');
  process.exit(1);
}
const grants = String(args.grants || '')
  .split(',')
  .map((g) => g.trim())
  .filter(Boolean);
const label = typeof args.label === 'string' ? args.label : '';
const ttlDays = args['ttl-days'] !== undefined ? Number(args['ttl-days']) : 30;

try {
  prepareStore();
  const state = loadState();
  const { record, token } = issueToken({ subject, label, grants, ttlDays });
  state.tokens[record.id] = record;
  recordEvent(state, {
    type: 'token_issued',
    subject: record.subject,
    tokenId: record.id,
    grants: record.grants,
    expiresAt: record.expiresAt,
  });
  saveState(state);
  console.log(JSON.stringify({
    tokenId: record.id,
    subject: record.subject,
    label: record.label,
    grants: record.grants,
    expiresAt: record.expiresAt,
    token,
    dataDir: config.dataDir,
  }, null, 2));
  console.error('The token is shown once. Store it securely. Only its hash is saved on disk.');
} catch (error) {
  console.error(`Token issue failed: ${error.message}`);
  process.exit(1);
}
