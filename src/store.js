import fs from 'fs';
import path from 'path';
import { loadEnvFile } from './env.js';

loadEnvFile();

const DATA_FILE = path.resolve(
  process.env.DATA_FILE
  || (process.env.STATE_DIRECTORY && path.join(process.env.STATE_DIRECTORY, 'data.json'))
  || path.join(process.cwd(), 'data.json'),
);

const DEFAULT_STATE = {
  products: {},
  licenses: {},
  activations: {},
  audit: [],
  lockouts: {},
};

function clone(v) {
  return JSON.parse(JSON.stringify(v));
}

export function dataFilePath() {
  return DATA_FILE;
}

function syncDirectory(dir) {
  let fd;
  try {
    fd = fs.openSync(dir, 'r');
    fs.fsyncSync(fd);
  } catch {
    // Directory fsync is not supported on every filesystem.
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function writeInPlace(payload) {
  const fd = fs.openSync(DATA_FILE, 'w', 0o600);
  try {
    fs.writeSync(fd, payload);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function loadState() {
  if (!fs.existsSync(DATA_FILE)) return clone(DEFAULT_STATE);
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  } catch (error) {
    throw new Error(`Cannot read licensing state from ${DATA_FILE}: ${error.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Cannot read licensing state from ${DATA_FILE}: state root must be an object`);
  }
  return { ...clone(DEFAULT_STATE), ...parsed };
}

export function saveState(state) {
  const payload = `${JSON.stringify(state, null, 2)}\n`;
  const dir = path.dirname(DATA_FILE);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(DATA_FILE)}.${process.pid}.tmp`);
  try {
    const fd = fs.openSync(tmp, 'w', 0o600);
    try {
      fs.writeSync(fd, payload);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, DATA_FILE);
    syncDirectory(dir);
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* temp file may not exist */ }
    try {
      writeInPlace(payload);
    } catch (fallbackError) {
      throw new Error(
        `Failed to save licensing state to ${DATA_FILE} (${error.code || error.message}); in-place fallback failed (${fallbackError.code || fallbackError.message})`,
      );
    }
  }
}

export function prepareStore() {
  const dir = path.dirname(DATA_FILE);
  fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(DATA_FILE)) saveState(clone(DEFAULT_STATE));
  fs.accessSync(DATA_FILE, fs.constants.R_OK | fs.constants.W_OK);
}
