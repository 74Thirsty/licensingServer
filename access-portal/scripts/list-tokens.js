#!/usr/bin/env node
import { loadState, prepareStore } from '../src/store.js';

try {
  prepareStore();
  const state = loadState();
  const tokens = Object.values(state.tokens)
    .map((token) => ({
      tokenId: token.id,
      subject: token.subject,
      label: token.label,
      grants: token.grants,
      createdAt: token.createdAt,
      expiresAt: token.expiresAt,
      revokedAt: token.revokedAt,
      rotatedFrom: token.rotatedFrom,
      activeSessions: Object.values(state.sessions).filter((s) => s.tokenId === token.id).length,
    }))
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  console.log(JSON.stringify({ tokens }, null, 2));
} catch (error) {
  console.error(`Token list failed: ${error.message}`);
  process.exit(1);
}
