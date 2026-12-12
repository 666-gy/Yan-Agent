'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ownerProcessAlive, processIdentity, processStartMs } = require('../lib/kernel-v2/ownership');
const { OpenCodeV2Sidecar } = require('../lib/kernel-v2/sidecar');

const DOTNET_EPOCH_OFFSET_MS = 62135596800000;
const toTicks = ms => String((ms + DOTNET_EPOCH_OFFSET_MS) * 10000);

test('a matching process identity keeps a live owner', async () => {
  const alive = await ownerProcessAlive({ pid: 42, identity: 'start-1', lockMtimeMs: 0,
    aliveOf: () => true, identityOf: async () => 'start-1' });
  assert.equal(alive, true);
});

test('a reused PID with a different start identity is not the owner', async () => {
  const alive = await ownerProcessAlive({ pid: 42, identity: 'start-1', lockMtimeMs: 0,
    aliveOf: () => true, identityOf: async () => 'start-2' });
  assert.equal(alive, false);
});

test('an unreadable identity never steals a live owner', async () => {
  const alive = await ownerProcessAlive({ pid: 42, identity: 'start-1', lockMtimeMs: 0,
    aliveOf: () => true, identityOf: async () => '', listedOf: async () => null });
  assert.equal(alive, true);
});

test('a dead PID is never the owner', async () => {
  const alive = await ownerProcessAlive({ pid: 42, identity: 'start-1', lockMtimeMs: 0,
    aliveOf: () => false, identityOf: async () => 'start-1' });
  assert.equal(alive, false);
});

test('legacy owner files treat a process started after the lock as a reused PID', async () => {
  const lockMtimeMs = Date.parse('2026-10-31T13:52:47Z');
  const startedAt = Date.parse('2026-11-02T11:01:06Z');
  const alive = await ownerProcessAlive({ pid: 3820, lockMtimeMs,
    aliveOf: () => true, identityOf: async () => toTicks(startedAt) });
  assert.equal(alive, false);
});

test('legacy owner files keep a process that started before the lock', async () => {
  const lockMtimeMs = Date.parse('2026-10-31T13:52:47Z');
  const startedAt = Date.parse('2026-10-31T13:00:00Z');
  const alive = await ownerProcessAlive({ pid: 3820, lockMtimeMs,
    aliveOf: () => true, identityOf: async () => toTicks(startedAt) });
  assert.equal(alive, true);
});

test('legacy owner files stay conservative when the start time is unavailable', async () => {
  const alive = await ownerProcessAlive({ pid: 3820, lockMtimeMs: Date.now(),
    aliveOf: () => true, identityOf: async () => '', listedOf: async () => null });
  assert.equal(alive, true);
});

test('processStartMs converts .NET process start ticks', () => {
  const ms = Date.parse('2026-11-02T11:01:06Z');
  assert.equal(processStartMs(toTicks(ms)), ms);
});

test('Windows EPERM ghost PID does not retain either a current or legacy lock', async () => {
  for (const identity of ['old-start', undefined]) {
    assert.equal(await ownerProcessAlive({ pid: 8528, identity, platform: 'win32',
      aliveOf: () => true, identityOf: async () => '', listedOf: async () => false }), false);
  }
});

test('unreadable live process and failed process enumeration retain ownership', async () => {
  for (const listed of [true, null]) {
    assert.equal(await ownerProcessAlive({ pid: 8528, identity: 'old-start', platform: 'win32',
      aliveOf: () => true, identityOf: async () => '', listedOf: async () => listed }), true);
  }
});

test('a Windows service PID (session 0) with unreadable identity is a reused PID', async () => {
  for (const identity of ['old-start', undefined]) {
    assert.equal(await ownerProcessAlive({ pid: 1892, identity, platform: 'win32',
      aliveOf: () => true, identityOf: async () => '', listedOf: async () => true, sessionOf: async () => 0 }), false);
  }
  for (const session of [1, null]) {
    assert.equal(await ownerProcessAlive({ pid: 1892, identity: 'old-start', platform: 'win32',
      aliveOf: () => true, identityOf: async () => '', listedOf: async () => true, sessionOf: async () => session }), true);
  }
});

test('session parsing reads the session number of the requested PID only', () => {
  const { sessionFromCsv } = require('../lib/kernel-v2/ownership');
  const csv = '"svchost.exe","1892","Services","0","43,856 K"';
  assert.equal(sessionFromCsv(csv, 1892), 0);
  assert.equal(sessionFromCsv('"electron.exe","5968","Console","1","231,504 K"', 5968), 1);
  assert.equal(sessionFromCsv(csv, 5968), null);
  assert.equal(sessionFromCsv('INFO: No tasks are running', 1892), null);
});

test('process table parsing distinguishes absence from failed or malformed output', () => {
  const { listedProcessFromCsv } = require('../lib/kernel-v2/ownership');
  const csv = '"System Idle Process","0","Services","0","8 K"\r\n"Yan Agent.exe","1234","Console","1","12,000 K"';
  assert.equal(listedProcessFromCsv(csv, 8528), false);
  assert.equal(listedProcessFromCsv(csv, 1234), true);
  assert.equal(listedProcessFromCsv('', 8528), null);
  assert.equal(listedProcessFromCsv('ERROR: access denied', 8528), null);
  assert.equal(listedProcessFromCsv(csv + '\nmalformed', 8528), null);
});

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-v2-owner-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sidecar = new OpenCodeV2Sidecar({ appRoot: path.resolve(__dirname, '..'), dataDir: dir, storageDir: dir });
  fs.mkdirSync(path.dirname(sidecar.paths.lock), { recursive: true });
  return { dir, sidecar, lock: sidecar.paths.lock };
}

test('acquire reclaims a legacy lock whose recorded PID was reused', async (t) => {
  const { sidecar, lock } = fixture(t);
  fs.writeFileSync(lock, JSON.stringify({ owner: 'old-owner', hostPID: process.ppid }));
  const old = new Date(Date.now() - 3600000);
  fs.utimesSync(lock, old, old);

  await sidecar.acquire();
  assert.equal(JSON.parse(fs.readFileSync(lock, 'utf8')).owner, sidecar.owner);
  sidecar.release();
  assert.equal(fs.existsSync(lock), false);
});

test('acquire keeps a live legacy owner when the process started before the lock', async (t) => {
  const { sidecar, lock } = fixture(t);
  fs.writeFileSync(lock, JSON.stringify({ owner: 'old-owner', hostPID: process.ppid }));
  const future = new Date(Date.now() + 10000);
  fs.utimesSync(lock, future, future);

  await assert.rejects(sidecar.acquire(), /already owned by a live process/);
  assert.equal(JSON.parse(fs.readFileSync(lock, 'utf8')).owner, 'old-owner');
});

test('acquire records the current process identity for later reuse checks', async (t) => {
  const { sidecar, lock } = fixture(t);
  await sidecar.acquire();
  const record = JSON.parse(fs.readFileSync(lock, 'utf8'));
  assert.equal(record.hostPID, process.pid);
  assert.equal(record.hostIdentity, await processIdentity(process.pid));
  sidecar.release();
});
