import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

export function stateFilePath() {
  return path.join(config.dataDir, 'portal-state.json');
}

function defaultState() {
  return {
    version: 1,
    tokens: {},
    sessions: {},
    rateLimits: {},
    lockouts: {},
    authEvents: [],
  };
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

export function loadState() {
  const file = stateFilePath();
  if (!fs.existsSync(file)) return defaultState();
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`Cannot read portal state: ${error.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Cannot read portal state: root must be an object');
  }
  return { ...defaultState(), ...parsed };
}

export function saveState(state) {
  const file = stateFilePath();
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Keep the audit log bounded so the state file stays small.
  if (Array.isArray(state.authEvents) && state.authEvents.length > 5000) {
    state.authEvents = state.authEvents.slice(-5000);
  }
  const payload = `${JSON.stringify(state, null, 2)}\n`;
  const tmp = path.join(dir, `.portal-state.${process.pid}.${Date.now()}.tmp`);
  try {
    const fd = fs.openSync(tmp, 'w', 0o600);
    try {
      fs.writeSync(fd, payload);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* ignore */
    }
    throw error;
  }
}

export function prepareStore() {
  fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  const file = stateFilePath();
  if (!fs.existsSync(file)) saveState(defaultState());
  fs.accessSync(file, fs.constants.R_OK | fs.constants.W_OK);
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    /* best effort */
  }
}

export function appendAuthEvent(state, event) {
  state.authEvents.push({
    id: `evt_${Date.now()}_${Math.random().toString(16).slice(2, 10)}`,
    at: new Date().toISOString(),
    ...event,
  });
}
