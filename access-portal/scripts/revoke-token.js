#!/usr/bin/env node
import { loadState, saveState, prepareStore } from '../src/store.js';
import { recordEvent, revokeToken } from '../src/auth.js';

const tokenId = process.argv[2];
if (!tokenId) {
  console.error('Usage: node scripts/revoke-token.js <tokenId>');
  process.exit(1);
}

try {
  prepareStore();
  const state = loadState();
  const result = revokeToken(state, tokenId);
  if (!result) {
    console.error(`Token not found: ${tokenId}`);
    process.exit(1);
  }
  recordEvent(state, {
    type: 'token_revoked',
    subject: result.record.subject,
    tokenId,
    sessionsRemoved: result.sessionsRemoved,
  });
  saveState(state);
  console.log(JSON.stringify({
    revoked: true,
    tokenId,
    subject: result.record.subject,
    sessionsRemoved: result.sessionsRemoved,
  }, null, 2));
} catch (error) {
  console.error(`Token revoke failed: ${error.message}`);
  process.exit(1);
}
