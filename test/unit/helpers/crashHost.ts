// Host process used by watchdog.test.ts (run with `node --import tsx`).
// Modes:
//   idle    – start a fake CLI (keeps stdin open), report pids, wait to be killed
//   active  – same, but close the fake CLI's stdin first (a request in flight)
//   natural – run a short child, report the watchdog pid and return without dispose/exit
//   active-no-watchdog – the negative control: no watchdog
//   bad-snapshot (win32) – the watchdog's helpers point below a SystemRoot that does not exist,
//                   so its snapshot fails (D7: then it kills nothing)
//   deactivate-failing-kill (win32) – after READY the host disposes with a tree kill that fails
//                   (L5's kill seam), prints DISPOSED and waits to be killed
import { ProcessRegistry } from '../../../src/core/process/runner';

const mode = process.argv[2] ?? 'idle';
const win = process.platform === 'win32';
// "active-no-watchdog" is the negative control: it shows the test can detect a leak.
const registry = new ProcessRegistry({
  watchdog: mode !== 'active-no-watchdog',
  ...(mode === 'deactivate-failing-kill'
    ? { killTreesSync: () => ({ ran: false, terminated: new Set<number>() }) }
    : {}),
});

// The fake CLI ignores stdin EOF on purpose (worst case) and owns a grandchild. On win32 the
// grandchild is a detached node process that holds stdout (T5): the only shape that escapes the
// kernel's kill of the CLI with its host, so only the watchdog can end it.
const GRANDCHILD = win
  ? `spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { detached: true, stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true }); grandchild.unref();`
  : `spawn('sleep', ['60'], { stdio: 'ignore' });`;
const FAKE_CLI = `
const { spawn } = require('node:child_process');
const grandchild = ${GRANDCHILD}
console.log('GRANDCHILD ' + grandchild.pid);
process.stdin.on('end', () => {});
process.stdin.resume();
setInterval(() => {}, 1000);
`;

async function main(): Promise<void> {
  if (mode === 'natural') {
    const handle = registry.start(process.execPath, ['-e', 'console.log("ok")'], {
      cwd: process.cwd(),
    });
    await handle.done;
    console.log(`DONE ${registry.watchdogPid ?? 0}`);
    return; // no dispose, no process.exit: the host must still exit by itself
  }
  const env = { ...process.env };
  // bad-snapshot: the watchdog is started inside start() and takes its helper paths from
  // SystemRoot then; the CLI itself gets the real environment.
  if (mode === 'bad-snapshot') process.env.SystemRoot = 'C:\\magipilot-no-such-root';
  const handle = registry.start(process.execPath, ['-e', FAKE_CLI], {
    cwd: process.cwd(),
    env,
    onLine: (line) => {
      if (line.startsWith('GRANDCHILD ')) {
        if (mode.startsWith('active') || mode === 'bad-snapshot') handle.end();
        console.log(`READY ${handle.pid} ${line.split(' ')[1]} ${registry.watchdogPid ?? 0}`);
        if (mode === 'deactivate-failing-kill') {
          registry.dispose();
          console.log('DISPOSED');
        }
      }
    },
  });
  if (mode === 'bad-snapshot') process.env.SystemRoot = env.SystemRoot;
  await new Promise(() => undefined); // wait to be SIGKILLed
}

void main();
