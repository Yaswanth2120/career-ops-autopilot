import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'autopilot', 'bin', 'scheduled-run.sh');

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'autopilot-run-'));
  mkdirSync(join(dir, 'data'), { recursive: true });
  return dir;
}
function env(dir, extra = {}) {
  return { ...process.env, AUTOPILOT_DATA_DIR: dir, AUTOPILOT_SKIP_NET_CHECK: '1', ...extra };
}
const logOf = dir => readFileSync(join(dir, 'data', 'logs', 'autopilot-scan.log'), 'utf8');

test('runs the task, timestamps its output, and releases the lock', () => {
  const dir = sandbox();
  try {
    const r = spawnSync('/bin/bash', [SCRIPT, 'scan'], { env: env(dir, { AUTOPILOT_TEST_CMD: 'echo hello from task' }) });
    assert.equal(r.status, 0, r.stderr.toString());
    const log = logOf(dir);
    assert.match(log, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d{4} \[scan\] hello from task$/m);
    assert.match(log, /end: exit 0/);
    assert.equal(existsSync(join(dir, 'data', '.autopilot-scan.lock')), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a second concurrent run exits 75 without running', async () => {
  const dir = sandbox();
  try {
    const first = spawn('/bin/bash', [SCRIPT, 'scan'], { env: env(dir, { AUTOPILOT_TEST_CMD: 'sleep 2; echo first done' }) });
    const firstExit = new Promise(res => first.on('exit', res));
    for (let i = 0; i < 50 && !existsSync(join(dir, 'data', '.autopilot-scan.lock', 'pid')); i++) await new Promise(r => setTimeout(r, 50));
    const second = spawnSync('/bin/bash', [SCRIPT, 'scan'], { env: env(dir, { AUTOPILOT_TEST_CMD: 'echo second ran' }) });
    assert.equal(second.status, 75);
    assert.equal(await firstExit, 0);
    const log = logOf(dir);
    assert.match(log, /another run is active/);
    assert.doesNotMatch(log, /second ran/);
    assert.match(log, /first done/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a stale lock from a dead process is cleared', () => {
  const dir = sandbox();
  try {
    mkdirSync(join(dir, 'data', '.autopilot-scan.lock'));
    writeFileSync(join(dir, 'data', '.autopilot-scan.lock', 'pid'), '999999');
    const r = spawnSync('/bin/bash', [SCRIPT, 'scan'], { env: env(dir, { AUTOPILOT_TEST_CMD: 'echo ran' }) });
    assert.equal(r.status, 0);
    assert.match(logOf(dir), /clearing stale lock/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('pause file skips the run', () => {
  const dir = sandbox();
  try {
    writeFileSync(join(dir, 'data', 'autopilot.paused'), '');
    const r = spawnSync('/bin/bash', [SCRIPT, 'scan'], { env: env(dir, { AUTOPILOT_TEST_CMD: 'echo should not run' }) });
    assert.equal(r.status, 0);
    assert.match(logOf(dir), /paused/);
    assert.doesNotMatch(logOf(dir), /should not run/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('time limit stops a hung task with exit 124', () => {
  const dir = sandbox();
  try {
    const r = spawnSync('/bin/bash', [SCRIPT, 'scan'], { env: env(dir, { AUTOPILOT_TEST_CMD: 'sleep 30', AUTOPILOT_MAX_SECONDS: '1' }), timeout: 15000 });
    assert.equal(r.status, 124);
    assert.match(logOf(dir), /time limit of 1s hit/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('log rotates past the size cap and keeps a bounded number of copies', () => {
  const dir = sandbox();
  try {
    const e = env(dir, { AUTOPILOT_TEST_CMD: 'head -c 400 /dev/zero | tr "\\0" x; echo', AUTOPILOT_LOG_MAX_BYTES: '300', AUTOPILOT_LOG_KEEP: '2' });
    for (let i = 0; i < 4; i++) assert.equal(spawnSync('/bin/bash', [SCRIPT, 'scan'], { env: e }).status, 0);
    const base = join(dir, 'data', 'logs', 'autopilot-scan.log');
    assert.ok(existsSync(`${base}.1`));
    assert.ok(existsSync(`${base}.2`));
    assert.equal(existsSync(`${base}.3`), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the task exit code is passed through', () => {
  const dir = sandbox();
  try {
    const r = spawnSync('/bin/bash', [SCRIPT, 'scan'], { env: env(dir, { AUTOPILOT_TEST_CMD: 'exit 3' }) });
    assert.equal(r.status, 3);
    assert.match(logOf(dir), /end: exit 3/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
