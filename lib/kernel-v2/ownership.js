'use strict';

// Windows reuses PIDs, so a PID alone cannot prove that the process recorded in
// an ownership file is still the same process. Ownership records therefore carry
// the process start time (.NET DateTime ticks, as emitted by the native helper);
// legacy records without it fall back to comparing the process start with the
// time the lock was written.
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');

const shellSupervisor = path.join(__dirname, '../native/yan-shell-job.exe')
  .replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2');
// .NET DateTime ticks count 100ns intervals from 0001-01-01, while Unix ms
// count from 1970-01-01. The difference is 62135596800000 ms.
const DOTNET_EPOCH_OFFSET_MS = 62135596800000;
// File timestamps and process start times come from the same clock, but allow
// for coarse filesystem/process timestamp resolution before calling a PID reused.
const REUSE_TOLERANCE_MS = 2000;

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
}

function processIdentity(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve('');
  if (process.platform !== 'win32') {
    try { return Promise.resolve(fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' ')[19]); }
    catch { return Promise.resolve(''); }
  }
  return new Promise(resolve => {
    execFile(shellSupervisor, ['--process-start', String(pid)], { windowsHide: true, timeout: 2000 },
      (error, output) => resolve(error ? '' : String(output).trim()));
  });
}

function processStartMs(value) {
  const ticks = Number(value);
  if (!Number.isFinite(ticks) || ticks <= 0) return NaN;
  return ticks / 10000 - DOTNET_EPOCH_OFFSET_MS;
}

// On Windows kill(pid, 0) can return EPERM for an exited process object.
// Enumerate the OS process table when start-time inspection cannot settle it.
// A failed/malformed query is unknown, never evidence that an owner is dead.
// One filtered tasklist call answers both questions. A localized "no match"
// notice (exit code 0, no CSV row) means the PID is absent; empty output or a
// failure stays unknown.
function processInfo(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve({ listed: false, session: null });
  return new Promise(resolve => {
    execFile('tasklist.exe', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'],
      { windowsHide: true, timeout: 5000, maxBuffer: 1024 * 1024 },
      (error, output) => {
        const text = String(output || '').trim();
        if (error || !text) return resolve({ listed: null, session: null });
        const session = sessionFromCsv(text, pid);
        if (session !== null) return resolve({ listed: true, session });
        resolve({ listed: text.includes('"') ? null : false, session: null });
      });
  });
}
const processListed = pid => processInfo(pid).then(info => info.listed);
const processSession = pid => processInfo(pid).then(info => info.session);

function sessionFromCsv(output, pid) {
  for (const line of String(output || '').split(/\r?\n/)) {
    const row = line.match(/^"(?:[^"]|"")*","(\d+)","(?:[^"]|"")*","(\d+)",/);
    if (row && Number(row[1]) === pid) return Number(row[2]);
  }
  return null;
}

function listedProcessFromCsv(output, pid) {
  const lines = String(output || '').trim().split(/\r?\n/).filter(line => line.trim());
  const rows = lines.map(line => line.match(/^"(?:[^"]|"")*","(\d+)",/));
  if (!rows.length || rows.some(row => !row)) return null;
  return rows.some(row => Number(row[1]) === pid);
}

// Returns true only when the recorded owner is still the same live process.
// `aliveOf`/`identityOf` are injectable so the decision stays unit-testable.
async function ownerProcessAlive({ pid, identity, lockMtimeMs, aliveOf = alive,
  identityOf = processIdentity, listedOf, sessionOf, infoOf = processInfo, platform = process.platform,
  toleranceMs = REUSE_TOLERANCE_MS } = {}) {
  if (!aliveOf(pid)) return false;
  const current = await identityOf(pid);
  if (!current && platform === 'win32') {
    let listed, session;
    if (listedOf || sessionOf) {
      listed = await (listedOf || processListed)(pid);
      session = listed === true ? await (sessionOf || processSession)(pid) : null;
    } else ({ listed, session } = await infoOf(pid));
    if (listed === false) return false;
    // Windows services run in session 0; Yan's host and kernel never do, so an
    // unreadable identity there means the recorded PID was reused by the system.
    if (listed === true && session === 0) return false;
  }
  if (identity) {
    // An unreadable identity is not proof of reuse; keep the lock rather than
    // letting two kernels open the same database.
    return !current || current === identity;
  }
  // Legacy owner file without an identity. The recorded process necessarily
  // started before the file was written; a live PID that started later is a
  // reused PID, not the original owner.
  if (process.platform !== 'win32') return true;
  const startedMs = processStartMs(current);
  if (!Number.isFinite(startedMs) || !Number.isFinite(lockMtimeMs)) return true;
  return startedMs <= lockMtimeMs + toleranceMs;
}

module.exports = { ownerProcessAlive, processIdentity, processStartMs, processListed, processSession, processInfo, sessionFromCsv, listedProcessFromCsv, alive, REUSE_TOLERANCE_MS };
