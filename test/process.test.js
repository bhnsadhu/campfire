import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runProcess, shimTarget } from '../src/node/process.js';

const isWin = process.platform === 'win32';

/** @param {number} pid */
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return /** @type {NodeJS.ErrnoException} */ (err).code === 'EPERM';
  }
}

test('npm .cmd launchers resolve to the script they run', () => {
  const npmShim = [
    '@ECHO off',
    'GOTO start',
    ':find_dp0',
    'SET dp0=%~dp0',
    'EXIT /b',
    ':start',
    'SETLOCAL',
    'CALL :find_dp0',
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*',
  ].join('\r\n');
  assert.equal(shimTarget(npmShim, '/npm')?.replace(/\\/g, '/'), '/npm/node_modules/@openai/codex/bin/codex.js');
  assert.equal(shimTarget('@echo off\r\nsome-native.exe %*', '/npm'), null);
});

test('input goes to stdin and output comes back', async () => {
  const r = await runProcess(process.execPath, ['-e', 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(s.toUpperCase()))'], { input: 'hello' });
  assert.equal(r.code, 0);
  assert.equal(r.stdout, 'HELLO');
});

test('a background process holding the pipes does not keep the step waiting', { skip: isWin }, async () => {
  // The agent starts a long-lived child that inherits stdout, then exits.
  const script = 'const {spawn}=require("node:child_process");const c=spawn(process.execPath,["-e","setTimeout(()=>{},30000)"],{stdio:["ignore","inherit","inherit"]});console.log(c.pid);process.exit(0)';
  const started = Date.now();
  const r = await runProcess(process.execPath, ['-e', script], { timeoutMs: 20_000 });
  assert.equal(r.code, 0);
  assert.ok(Date.now() - started < 10_000, 'settled soon after the agent exited');
  const grandchild = Number(r.stdout.trim());
  if (grandchild) process.kill(grandchild, 'SIGKILL');
});

test('cancelling stops the agent and everything it started', { skip: isWin }, async () => {
  const controller = new AbortController();
  const script = 'const {spawn}=require("node:child_process");const c=spawn(process.execPath,["-e","setTimeout(()=>{},30000)"],{stdio:"ignore"});console.log(c.pid);setTimeout(()=>{},30000)';
  /** @type {number[]} */
  const pids = [];
  const promise = runProcess(process.execPath, ['-e', script], {
    signal: controller.signal,
    onStdout: (chunk) => {
      pids.push(Number(chunk.trim()));
      controller.abort();
    },
  });
  const r = await promise;
  assert.equal(r.cancelled, true);
  const grandchild = pids[0];
  assert.ok(grandchild > 0);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(alive(grandchild), false, 'the grandchild was stopped too');
});
