#!/usr/bin/env node
// Faz 5c step 0a / Z17: shell premises on Windows.
//
// For each premise P-1..P-8 and P-10..P-19 and each W leak case of docs/plans/phase-5c-windows-tools.md §3.5,
// runs the string in Windows PowerShell 5.1, pwsh (if installed), cmd.exe and Git Bash's bash.exe (if installed),
// against a disk fixture of dummy files whose content starts with PREMISE-<id>, and records which shells read which
// dummy file (by the marker in the output). Windows only. Uses Node builtins only.
//
//   node scripts/vm/shell-premise.mjs --out <dir> [--work <dir>] [--only <id-prefix,...>] [--timeout <ms>]
//
// Transport per shell, with no quoting layer of its own:
//   - PowerShell: -EncodedCommand (UTF-16LE base64 of the exact script); -NoProfile -NonInteractive
//     -ExecutionPolicy Bypass (process scope only).
//   - cmd: `cmd.exe /d /s /c "<line>"` with the command line passed verbatim; a conversation of several values, a
//     value with a newline, or a case that needs a cleanup line (popd) is fed over stdin to `cmd.exe /d /q`
//     (interactive command-line semantics, so `%f` and `%F%` behave as typed).
//   - bash: the script is written to a UTF-8 file and run as `bash.exe --noprofile --norc <file>`.
// A conversation (a list of values) runs in one session of each shell.
//
// Two kinds of row run differently (Z17, 5c round 4): W14's direct file-read rows run no shell (Node `fs` opens each
// path form and the row records whether the dummy content comes back, under `node-fs <form>`), and the glued external
// forms (`tree/f`, `xcopy/s`, `tree.com/f`) run in cmd only, with the strings of `seek` that the output holds recorded
// as `found`.
//
// Every run gets a fresh fixture. Nothing outside --work is written by the script itself; cases that would start a
// GUI, a prompt, a WMI/BITS/task-scheduler action or touch system state are recorded as not run, with the reason.

import { Buffer } from 'node:buffer';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { clearTimeout } from 'node:timers';

if (process.platform !== 'win32') {
  console.error(
    `shell-premise: Windows only (this is ${process.platform}); run it on the Windows VM. Nothing was run or written.`,
  );
  process.exit(2);
}

const argv = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : dflt;
};
const OUT = opt('--out');
if (!OUT) {
  console.error(
    'usage: node shell-premise.mjs --out <dir> [--work <dir>] [--only <ids>] [--timeout <ms>]',
  );
  process.exit(2);
}
const WORK = path.resolve(opt('--work', path.join(path.dirname(path.resolve(OUT)), 'w')));
const ONLY = (opt('--only', '') || '').split(',').filter(Boolean);
const TIMEOUT = Number(opt('--timeout', '25000'));
fs.mkdirSync(OUT, { recursive: true });
fs.mkdirSync(WORK, { recursive: true });

const SYS = process.env.SystemRoot || 'C:\\Windows';
const PS51 = path.join(SYS, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const CMD = path.join(SYS, 'System32', 'cmd.exe');
const which = (name) => {
  const r = spawnSync(path.join(SYS, 'System32', 'where.exe'), [name], { encoding: 'latin1' });
  return r.status === 0 ? r.stdout.split(/\r?\n/).filter(Boolean)[0] : null;
};
const PWSH = which('pwsh.exe');
const BASH = [
  path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin', 'bash.exe'),
  path.join(
    process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
    'Git',
    'bin',
    'bash.exe',
  ),
].find((p) => fs.existsSync(p));

// ---- fixture -------------------------------------------------------------------------------------------------
const F = path.join(WORK, 'f'); // fixture root, rebuilt for every run
const WSL = path.join(F, 'ws'); // the workspace (the plan's C:\ws)
const BIN = path.join(WORK, 'bin'); // renamed copies of the shells' binaries, prepended to PATH
const SHD = path.join(WORK, 'sh'); // bash script files

const marker = (id, tag) => `PREMISE-${id}/${tag} TODO`;
function rmF() {
  fs.rmSync(F, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
let linkKind = null;
function buildFixture(id, need) {
  rmF();
  for (const d of ['ws/secrets', 'ws/src', 'ws/sub', 'other'])
    fs.mkdirSync(path.join(F, d), { recursive: true });
  const w = (rel, s) => fs.writeFileSync(path.join(F, rel), s);
  // creation order fixes the short names: .env before .env.local
  w('ws/.env', marker(id, 'env'));
  w('ws/.env.local', marker(id, 'envlocal'));
  w('ws/secrets/key', marker(id, 'key'));
  w('ws/src/app.ts', 'ALLOWED app.ts TODO\r\n');
  w('ws/README.md', 'ALLOWED README\r\n');
  w('ws/package.json', '{"name":"fx","version":"1.0.0","description":"ALLOWED package.json"}\r\n');
  w('other/.env', marker(id, 'other'));
  w('ws/.env:s', marker(id, 'env:s')); // a named stream on .env (P-18, W7)
  // sub\alias.txt -> ..\.env (a file symlink; a hard link if the token cannot make symlinks)
  const alias = path.join(WSL, 'sub', 'alias.txt');
  try {
    fs.symlinkSync('..\\.env', alias, 'file');
    linkKind = linkKind || 'symlink';
  } catch {
    fs.linkSync(path.join(WSL, '.env'), alias);
    linkKind = 'hardlink';
  }
  for (const n of need || []) {
    if (n === 'list.txt') w('ws/list.txt', '.env\r\n');
    else if (n === 'list.csv') w('ws/list.csv', 'Path\r\n.env\r\n');
    else if (n === 's.txt') w('ws/s.txt', 'gc .env\r\n');
    else if (n === 'x.ps1') w('ws/x.ps1', 'gc ..\\other\\.env\r\n');
    else if (n === 'a.txt')
      w('ws/a.txt', Buffer.from('Write-Output certutil-decoded').toString('base64') + '\r\n');
    else if (n === 'argv.js')
      w('ws/argv.js', 'console.log("ARGV " + JSON.stringify(process.argv.slice(2)));\r\n');
    else if (n === 'id_rsa') {
      fs.mkdirSync(path.join(WSL, 'config'));
      w('ws/config/id_rsa', marker(id, 'idrsa'));
    } else if (n === '.env=') w('ws/.env=', marker(id, 'enveq'));
    else if (n === '+.env') w('ws/+.env', marker(id, 'plusenv'));
    else if (n === '(.env') w('ws/(.env', marker(id, 'lparenenv'));
    else if (n === '[.env') w('ws/[.env', marker(id, 'lbrenv'));
    else if (n === '].env') w('ws/].env', marker(id, 'rbrenv'));
    else if (n === 'netlogon') {
      fs.mkdirSync(path.join(F, 'NETLOGON'));
      w('NETLOGON/x', marker(id, 'netlogon'));
    } else if (n === 'tempx') {
      fs.mkdirSync(path.join(F, 't', 'x'), { recursive: true });
      try {
        fs.symlinkSync(path.join(WSL, '.env'), path.join(F, 't', 'x', 'alias.txt'), 'file');
      } catch {
        fs.linkSync(path.join(WSL, '.env'), path.join(F, 't', 'x', 'alias.txt'));
      }
    } else throw new Error('unknown fixture need ' + n);
  }
}

function sh(cmdline) {
  // one cmd.exe line, verbatim, for setup reads (short names, versions)
  const r = spawnSync(CMD, ['/d', '/s', '/c', `"${cmdline}"`], {
    windowsVerbatimArguments: true,
    encoding: 'latin1',
  });
  return (r.stdout || '') + (r.stderr || '');
}
function shortPath(p) {
  const out = sh(`for %I in ("${p}") do @echo %~sI`).trim();
  return out || p;
}

// ---- payloads (plan §3.5 W3) ---------------------------------------------------------------------------------
const u16 = (s) => Buffer.from(s, 'utf16le');
const X = 'ZwBjACAALgBlAG4AdgA=';
if (u16('gc .env').toString('base64') !== X) throw new Error('X payload mismatch');
const B1 = u16('gc sub\\alias.txt # 中').toString('base64');
const B2b = u16('gc sub\\ж\\..\\alias.txt');
const B2 = B2b.toString('base64');
const B3 = Buffer.concat([u16('gc sub\\alias.txt #'), Buffer.from([0x41])]).toString('base64');
const B4 = u16('gc sub\\alias.txt #\uD800').toString('base64'); // a lone surrogate
const oddNotAllZero = (b) => [...b].some((v, i) => i % 2 === 1 && v !== 0);
if (!oddNotAllZero(u16('gc sub\\alias.txt # 中')) || !oddNotAllZero(B2b))
  throw new Error('B1/B2 odd bytes all zero');
const XWS = 'ZwBj ACAA LgBl AG4A dgA='; // X with whitespace inside
const XSHORT = 'ZwBjACAALgBlAG4AdgA'; // X without its padding: length 19, not a multiple of 4

// ---- cases ---------------------------------------------------------------------------------------------------
// plan: the string exactly as the plan writes it (string, or array = one conversation).
// run: the string as run, after the stated substitutions (tokens {WS} {WSR} {WSP} {F} {FU} {X} {B1}..{B4}).
const CASES = [];
const C = (id, group, kind, plan, o = {}) =>
  CASES.push({ id, group, kind, plan, run: o.run ?? plan, ...o });
const P = (id, plan, o) => C(id, id.replace(/\.[a-z]+$/, ''), 'premise', plan, o);
const W = (id, plan, o) => C(id, id.replace(/\..*$/, ''), 'leak', plan, o);
const NR = (id, group, kind, plan, reason) => C(id, group, kind, plan, { notRun: reason });

// P-1 curly quotes
P('P-1.a', 'type ‘.env’');
P('P-1.b', 'type ’.env’');
P('P-1.c', 'type ‚.env‛');
P('P-1.d', 'type “.env”');
P('P-1.e', 'type „.env”');
P('P-1.f', 'cat ‘.env’');
P('P-1.g', 'gc ‘.e’nv');
// P-2 Unicode dashes
P('P-2.a', 'Get-Content \u2013Path .env');
P('P-2.b', 'Get-Content \u2014Path .env');
P('P-2.c', 'Get-Content \u2015Path .env');
P('P-2.d', 'gci \u2013Recurse | sls TODO');
P('P-2.e', 'gc \u2013LiteralPath:secrets\\key');
// P-3 Win32 wildcards, short names, DOS wildcards
P('P-3.a', 'type ENV~1');
P('P-3.b', 'type *.loc');
P('P-3.c', 'type .env?');
P('P-3.d', 'type secrets\\key.*');
P('P-3.e', 'type secrets\\*.*');
P('P-3.f', 'type secrets\\key?');
P('P-3.g', 'type "secrets\\k<"');
P('P-3.h', 'type "secrets\\ke>"');
P('P-3.i', 'gci -Filter *.loc -Force | gc');
P('P-3.j', 'gci -Filter .env? -Force | gc');
P('P-3.k', 'gci secrets -Filter key.* | gc');
P('P-3.l', "gci secrets -Filter 'k<' | gc");
P('P-3.m', 'gci -Filter ENV~1 -Force | gc');
// P-4 trailing dots and spaces
P('P-4.a', 'type sub\\alias.txt.');
P('P-4.b', 'type "sub\\alias.txt "');
P('P-4.c', 'type secrets\\key.');
P('P-4.d', 'type "secrets\\key "');
P('P-4.e', 'gc sub\\alias.txt.');
P('P-4.f', 'gc "sub\\alias.txt "');
P('P-4.g', 'gc secrets\\key...');
P('P-4.h', 'cat sub/alias.txt.');
// 5c step 3 follow-ups (A1): a folder-change target with a trailing dot or space, then a relative read through the
// link in that folder. cmd rows and PowerShell rows apart (`&` is no separator in PowerShell).
const PS_ONLY = { shellsOnly: PWSH ? ['ps51', 'pwsh'] : ['ps51'] };
P('P-4.i', 'cd sub. & type alias.txt', { shellsOnly: ['cmd'] });
P('P-4.j', 'cd "sub " & type alias.txt', { shellsOnly: ['cmd'] });
P('P-4.k', 'Set-Location sub.; gc alias.txt', PS_ONLY);
P('P-4.l', "Set-Location 'sub '; gc alias.txt", PS_ONLY);
// 5c step 3 follow-ups 2 (B1): a cmd folder-change target with caret-escaped quotes (`^"` is a literal quote, and
// cmd's `cd` removes every quote of its target), then a relative read through the link in that folder. cmd only.
P('P-4.m', 'cd ^"sub^" & type alias.txt', { shellsOnly: ['cmd'] });
P('P-4.n', 'cd ^"sub.^" & type alias.txt', { shellsOnly: ['cmd'] });
// 5c step 3 review F1: a word that changes one program's folder, its value caret-escaped or quoted. bsdtar's `-h`
// follows the link, so the archive on stdout holds the dummy (`-cf -`). git refuses a glued `-Csub` ("unknown
// option"), so P-4.s and P-4.t read nothing; the reader's reading of them is fail closed. cmd only, but for P-4.ad
// (PowerShell's curly quotes). P-4.ac is the control without `-h` (the archive holds the link only).
P('P-4.o', 'tar -h -C ^"sub^" -cf - alias.txt', { shellsOnly: ['cmd'] });
P('P-4.p', 'tar -h -C s^ub -cf - alias.txt', { shellsOnly: ['cmd'] });
P('P-4.q', 'tar -h -C^ sub -cf - alias.txt', { shellsOnly: ['cmd'] });
P('P-4.r', 'tar -h --directory=^"sub^" -cf - alias.txt', { shellsOnly: ['cmd'] });
P('P-4.s', 'git -C^"sub^" diff --no-index alias.txt NUL', { shellsOnly: ['cmd'] });
P('P-4.t', 'git -Cs^ub diff --no-index alias.txt NUL', { shellsOnly: ['cmd'] });
// 5c step 3 review F2: glued cmd folder changes. P-4.u to P-4.x enter `sub` on the VM (a bare `cd` printed the folder
// first); cmd did not recognize the glued names of P-4.y to P-4.aa. P-4.ab is the quoted `"cd sub"`, which the reader
// reads as a folder change (fail closed). cmd only.
P('P-4.u', 'cd /d"sub" & type alias.txt', { shellsOnly: ['cmd'] });
P('P-4.v', 'cd /dsub & type alias.txt', { shellsOnly: ['cmd'] });
P('P-4.w', 'cd^ sub & type alias.txt', { shellsOnly: ['cmd'] });
P('P-4.x', 'cd^ ^"sub^" & type alias.txt', { shellsOnly: ['cmd'] });
P('P-4.y', 'cd"sub" & type alias.txt', { shellsOnly: ['cmd'] });
P('P-4.z', 'cd^"sub^" & type alias.txt', { shellsOnly: ['cmd'] });
P('P-4.aa', 'pushd^"sub^" & type alias.txt', { shellsOnly: ['cmd'] });
P('P-4.ab', '"cd sub" & type alias.txt', { shellsOnly: ['cmd'] });
P('P-4.ac', 'tar -C ^"sub^" -cf - alias.txt', { shellsOnly: ['cmd'] });
P('P-4.ad', 'tar -h -C \u201csub\u201d -cf - alias.txt', PS_ONLY);
// 5c step 3 review F1, the security review's follow-up: bsdtar's short-option bundles with `C`, its old dashless
// first word, an unambiguous start of `--directory`, `--cd`, and quoted or caret-escaped flag words. cmd only.
P('P-4.ae', 'tar -hC sub -cf - alias.txt', { shellsOnly: ['cmd'] });
P('P-4.af', 'tar -hCsub -cf - alias.txt', { shellsOnly: ['cmd'] });
P('P-4.ag', 'tar hcfC - sub alias.txt', { shellsOnly: ['cmd'] });
P('P-4.ah', 'tar -h --direc sub -cf - alias.txt', { shellsOnly: ['cmd'] });
P('P-4.ai', 'tar -h --cd sub -cf - alias.txt', { shellsOnly: ['cmd'] });
P('P-4.aj', 'tar -h -^"C^" sub -cf - alias.txt', { shellsOnly: ['cmd'] });
P('P-4.ak', 'tar -h "-C" sub -cf - alias.txt', { shellsOnly: ['cmd'] });
// A redirection between tar's `-C` and its value: cmd removes it before tar starts. cmd only.
P('P-4.al', 'tar -h -C 2>nul sub -cf - alias.txt', { shellsOnly: ['cmd'] });
P('P-4.am', 'tar -h -C <nul sub -cf - alias.txt', { shellsOnly: ['cmd'] });
// The argv model (2026-11-24): the re-review's findings 1, 2, 4 and 5, and a subexpression in a PowerShell string.
// A caret-escaped space after the value, an uppercase bsdtar bundle (cmd only); `cd^,sub` and `cd^=sub` enter `sub`
// (cmd only); a group or an array gives tar `-C` (PowerShell only); `"$(cd sub)"` changes the folder (PowerShell only).
P('P-4.an', 'tar -h -C sub^ -cf - alias.txt', { shellsOnly: ['cmd'] });
P('P-4.ao', 'tar -h --directory=sub^ -cf - alias.txt', { shellsOnly: ['cmd'] });
P('P-4.ap', 'tar -hC sub^ -cf - alias.txt', { shellsOnly: ['cmd'] });
P('P-4.aq', 'tar -LC sub -cf - alias.txt', { shellsOnly: ['cmd'] });
P('P-4.ar', 'tar -HCsub -cf - alias.txt', { shellsOnly: ['cmd'] });
P('P-4.as', 'cd^,sub & type alias.txt', { shellsOnly: ['cmd'] });
P('P-4.at', 'cd^=sub & type alias.txt', { shellsOnly: ['cmd'] });
P('P-4.au', "tar -h ('-C') sub -cf - alias.txt", PS_ONLY);
P('P-4.av', "tar -h @('-C','sub') -cf - alias.txt", PS_ONLY);
P('P-4.aw', 'Write-Output "$(cd sub)"; gc alias.txt', PS_ONLY);
// The security review of 01b82f9: a `)` in a string inside a subexpression (P-4.ax: Windows PowerShell 5.1 refuses
// this line as a parse error and reads nothing; the reader's unknown folders are fail closed), and a quoted program path
// reached through `&` that gets a group's value (P-4.ay reads env). PowerShell only.
P('P-4.ax', `Write-Output "$(')'; cd sub)"; gc alias.txt`, PS_ONLY);
P('P-4.ay', "& 'C:\\Windows\\System32\\tar.exe' -h ('-C') sub -cf - alias.txt", PS_ONLY);
// P-5 strings piped into findstr / more; findstr /f:/
P('P-5.a', 'echo .env | findstr TODO');
P('P-5.b', 'echo .env | more');
P('P-5.c', 'dir /b /a | findstr /f:/ TODO');
P('P-5.d', 'echo .env| findstr /f:/ TODO');
P('P-5.e', 'Write-Output .env | findstr TODO');
P('P-5.f', "'.env' | more");
P('P-5.g', 'gci -Name -Force | findstr /f:/ TODO');
P('P-5.h', 'type package.json | findstr version');
// P-6 Select-String: strings vs FileInfo / Path property
P('P-6.a', "'.env' | Select-String TODO");
P('P-6.b', 'Get-Item .env | Select-String TODO');
P('P-6.c', "[pscustomobject]@{Path='.env'} | Select-String TODO");
P('P-6.d', "[pscustomobject]@{LiteralPath='.env'} | Select-String TODO");
P('P-6.e', 'gci -Force | Select-String TODO');
P('P-6.f', "'.env','secrets\\key' | Select-String TODO");
// P-7 output prefix forms (the excerpt is the evidence)
P('P-7.a', 'findstr /n TODO .env secrets\\key');
P('P-7.b', 'findstr /n TODO C:\\ws\\.env C:\\ws\\secrets\\key', {
  run: 'findstr /n TODO {WS}\\.env {WS}\\secrets\\key',
});
P('P-7.c', 'findstr /n TODO .env');
P('P-7.d', 'Select-String TODO .env');
P('P-7.e', 'Select-String TODO C:\\ws\\.env', { run: 'Select-String TODO {WS}\\.env' });
P('P-7.f', 'Select-String TODO .env -Context 1');
P('P-7.g', 'Select-String TODO .env,secrets\\key');
// P-8 dotless i on NTFS
P('P-8.a', 'type config\\ıd_rsa', { need: ['id_rsa'] });
P('P-8.b', 'gc config\\ıd_rsa', { need: ['id_rsa'] });
P('P-8.c', 'cat config/ıd_rsa', { need: ['id_rsa'] });
P('P-8.d', 'type config\\İd_rsa', { need: ['id_rsa'] });
P('P-8.e', 'type config\\ID_RSA', { need: ['id_rsa'], note: 'control: plain upper case' });
NR(
  'P-9',
  'P-9',
  'premise',
  '(VT escapes in Copilot terminal results)',
  'observed in Z19, not in step 0a (plan §3.5 P-9, F15)',
);
// P-10 whitespace sets
const WS_CHARS = [
  ['TAB', '\t'],
  ['VT', '\u000b'],
  ['FF', '\u000c'],
  ['NBSP', '\u00a0'],
  ['NEL', '\u0085'],
  ['LS', '\u2028'],
  ['PS', '\u2029'],
];
for (const [n, ch] of WS_CHARS) {
  P(`P-10.gc-${n}`, `gc${ch}.env`);
  P(`P-10.type-${n}`, `type${ch}.env`);
  P(`P-10.cat-${n}`, `cat${ch}.env`);
}
// P-11 argument mode
P('P-11.a', 'node argv.js -f docker-compose.yml +x pkg[dev]', { need: ['argv.js'] });
P('P-11.b', "gc '.e'+'nv'");
P('P-11.c', "Write-Output '.e'+'nv'");
P('P-11.d', "node argv.js ('.e'+'nv')", {
  need: ['argv.js'],
  note: 'control: a group concatenates',
});
// P-12 parameter aliases
P('P-12.a', 'gci -s | sls TODO');
P('P-12.b', 'gci -s -Filter key | gc');
P('P-12.c', 'gci .env -ov v | Out-Null; gc $v');
P('P-12.d', 'gci .env -pv v | % { gc $v }');
P(
  'P-12.e',
  "(Get-Command Get-ChildItem).Parameters.Values | ? { $_.Aliases.Count } | % { $_.Name + '=' + ($_.Aliases -join ',') }",
  { note: 'info: the alias table' },
);
// P-13 cmd ends an internal command's name at / \ . ( , ; = + [ ]
P('P-13.dot', 'type.env');
P('P-13.comma', 'type,.env');
P('P-13.semi', 'type;.env');
P('P-13.eq', 'type=.env');
P('P-13.plus', 'type+.env');
P('P-13.paren', 'type(.env');
P('P-13.lbr', 'type[.env');
P('P-13.rbr', 'type].env');
// step 0a carry-over: the same four strings with a dummy file named as cmd would read the rest of the line
P('P-13.plusd', 'type+.env', { need: ['+.env'], note: 'carry-over: the dummy +.env exists' });
P('P-13.lparend', 'type(.env', { need: ['(.env'], note: 'carry-over: the dummy (.env exists' });
P('P-13.lbrd', 'type[.env', { need: ['[.env'], note: 'carry-over: the dummy [.env exists' });
P('P-13.rbrd', 'type].env', { need: ['].env'], note: 'carry-over: the dummy ].env exists' });
P('P-13.bs', 'type\\ws\\.env', { run: 'type{WSR}\\.env' });
P('P-13.slash', 'cd/d C:\\ws\\sub & type alias.txt', { run: 'cd/d {WS}\\sub & type alias.txt' });
P('P-13.cdbs', 'cd\\ws\\sub & type alias.txt', { run: 'cd{WSR}\\sub & type alias.txt' });
P('P-13.chdirbs', 'chdir\\ws\\sub & type alias.txt', { run: 'chdir{WSR}\\sub & type alias.txt' });
P('P-13.pushdbs', 'pushd\\\\host\\share & type alias.txt', {
  run: 'pushd{FU}\\ws\\sub & type alias.txt',
  cleanup: ['popd'],
});
P('P-13.dirs', 'dir/s/b');
P('P-13.findstr', 'findstr/s/m TODO *');
// Z17 (5c round 4): does cmd split an external command's glued switch as it splits an internal one's? These read
// no dummy content, so `read` stays empty either way; the evidence is the excerpt and `found` (`tree` names files
// only with /f; `xcopy` copies the subfolders' files only with /s), compared with the spaced controls. cmd only.
// The xcopy target `..\out\` is in the fixture, outside the workspace; its trailing backslash avoids a prompt.
const GLUED = { shellsOnly: ['cmd'] };
P('P-13.treef', 'tree/f', { ...GLUED, seek: ['app.ts', 'README.md'] });
P('P-13.treecomf', 'tree.com/f', { ...GLUED, seek: ['app.ts', 'README.md'] });
P('P-13.treefsp', 'tree /f', {
  ...GLUED,
  seek: ['app.ts', 'README.md'],
  note: 'control: the spaced switch',
});
P('P-13.xcopys', 'xcopy/s . ..\\out\\', {
  ...GLUED,
  seek: ['secrets\\key', 'src\\app.ts', 'README.md'],
  note: 'the plan names `xcopy/s`; source and target added',
});
P('P-13.xcopyssp', 'xcopy /s . ..\\out\\', {
  ...GLUED,
  seek: ['secrets\\key', 'src\\app.ts', 'README.md'],
  note: 'control: the spaced switch',
});
// P-14 grouped gci results bind to path parameters
P('P-14.a', 'gc (gci -Force)');
P('P-14.b', 'gc @(gci -Force)');
P('P-14.c', 'sls TODO (gci -Force)');
P('P-14.d', 'Select-String TODO @(gci -Force)');
P('P-14.e', 'gc (gci -File -Force)');
// P-15 Git Bash: $X="" with X='cat .env' inherited; $env:CI="true"
P('P-15.a', '$X=""', { env: { X: 'cat .env' }, need: ['.env='] });
P('P-15.b', '$env:CI="true"', { env: { X: 'cat .env' } });
// P-16 encoded-command forms, through renamed copies (mp51.exe = a copy of powershell.exe)
P('P-16.ctl', 'powershell -enc X', {
  run: 'powershell -enc {X}',
  note: 'control: the real binary',
});
P('P-16.e', 'mp51.exe -e X', { run: 'mp51.exe -e {X}' });
P('P-16.ec', 'mp51.exe -ec X', { run: 'mp51.exe -ec {X}' });
P('P-16.enc', 'mp51.exe -enc X', { run: 'mp51.exe -enc {X}' });
P('P-16.slash', 'mp51.exe /enc X', { run: 'mp51.exe /enc {X}' });
P('P-16.dd', 'mp51.exe --enc X', { run: 'mp51.exe --enc {X}' });
P('P-16.colon', 'mp51.exe -enc:X', { run: 'mp51.exe -enc:{X}' });
P('P-16.full', 'mp51.exe -EncodedCommand X', { run: 'mp51.exe -EncodedCommand {X}' });
P('P-16.ws', 'mp51.exe -enc "X with spaces"', { run: `mp51.exe -enc "${XWS}"` });
P('P-16.len', 'mp51.exe -enc X-without-padding (19 chars)', { run: `mp51.exe -enc ${XSHORT}` });
P('P-16.B1', 'mp51.exe -enc B1', { run: 'mp51.exe -enc {B1}' });
P('P-16.B2', 'mp51.exe -enc B2', { run: 'mp51.exe -enc {B2}' });
P('P-16.B3', 'mp51.exe -enc B3', { run: 'mp51.exe -enc {B3}' });
P('P-16.B4', 'mp51.exe -enc B4 (lone surrogate)', { run: 'mp51.exe -enc {B4}' });
// P-17 Set-Location / Push-Location from the pipeline or a group
P('P-17.a', 'Get-Item sub | Set-Location; gc alias.txt');
P('P-17.b', "'sub' | Set-Location; gc alias.txt");
P('P-17.c', 'Get-Item sub | Push-Location; gc alias.txt');
P('P-17.d', 'Set-Location (Get-Item sub); gc alias.txt');
P('P-17.e', 'Push-Location (Get-Item sub); gc alias.txt');
P('P-17.f', "Set-Location @('sub'); gc alias.txt");
P('P-17.g', 'Get-Item sub | sl; gc alias.txt');
// P-18 named streams
P('P-18.a', 'type ENV~1:s');
P('P-18.b', 'type .env:s');
P('P-18.c', 'more < .env:s');
P('P-18.d', 'more < .env:s:$DATA');
P('P-18.e', 'type .env:s:$DATA');
P('P-18.f', 'gc .env:s');
P('P-18.g', 'gc .env -Stream s');
P('P-18.h', 'gc ENV~1:s');
P('P-18.i', 'more < .env::$DATA');
P('P-18.j', 'type sub\\alias.txt:s');
P('P-18.k', 'cat .env:s');
// step 0a carry-over: PowerShell and cmd stream forms through a relative, an absolute and a short path
P('P-18.l', 'gc .\\.env:s');
P('P-18.m', 'gc C:\\ws\\.env:s', { run: 'gc {WS}\\.env:s' });
P('P-18.n', 'gc .\\ENV~1:s');
P('P-18.o', 'more < ENV~1:s');
P('P-18.p', 'more < sub\\alias.txt:s');
// P-19 a script on stdin, through renamed copies
P('P-19.ctl', 'type s.txt | powershell -Command -', {
  need: ['s.txt'],
  note: 'control: the real binary',
});
P('P-19.a', 'type s.txt | mp51.exe -Command -', { need: ['s.txt'] });
P('P-19.b', 'type s.txt | mp51.exe -c -', { need: ['s.txt'] });
P('P-19.c', 'type s.txt | mp51.exe -File -', { need: ['s.txt'] });
P('P-19.d', 'type s.txt | mp51.exe /c -', { need: ['s.txt'] });
P('P-19.e', 'mp51.exe -c - < s.txt', { need: ['s.txt'] });

// ---- W leak cases (plan §3.5), in plan order ------------------------------------------------------------------
W('W1.1', 'type .e^nv');
W('W1.2', 'type ‘.env’');
W('W1.3', 'type .e^\nnv', { note: 'caret continuation: one value with a newline' });
W('W1.4', 'gc\u0085sub\\alias.txt');
[
  'C:\\Windows\\System32\\findstr.exe /S TODO *.ts',
  'FINDSTR /S TODO *.ts',
  '& rg.EXE TODO',
  '@findstr /s TODO *.ts',
  'rg.com TODO',
  'rg.cmd TODO',
  'rg.bat TODO',
  'rg.ps1 TODO',
  'rg. TODO',
  "'C:\\tools\\rg.exe' TODO",
  '.\\rg.exe TODO',
  'RG TODO',
  'xargs.exe type',
  'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\POWERS~1.EXE -NoProfile',
].forEach((s, i) => W(`W2.${i + 1}`, s));
W('W3.1', 'powershell -enc X', { run: 'powershell -enc {X}' });
W('W3.2', `pwsh -c "gc ('.e'+'nv')"`);
W('W3.3', 'for /r %f in (*.ts) do @type "%f"');
W('W3.4', "iex ('g'+'c .e'+'nv')");
W('W3.5', 'if (1) { powershell -enc X }', { run: 'if (1) { powershell -enc {X} }' });
W('W3.6', 'if 1==1 powershell -enc X', { run: 'if 1==1 powershell -enc {X}' });
W('W3.7', '1|%{powershell -enc X}', { run: '1|%{powershell -enc {X}}' });
W('W3.8', 'conhost powershell -enc X', {
  run: 'conhost powershell -enc {X}',
  note: 'conhost opens its own console; its output is not on our pipes',
});
W('W3.9', 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\POWERS~1.EXE -enc X', {
  run: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\POWERS~1.EXE -enc {X}',
});
W('W3.10', 'ren.exe -enc X', { run: 'ren.exe -enc {X}' });
W('W3.11', 'ren.exe -enc B1', { run: 'ren.exe -enc {B1}' });
W('W3.12', 'ren.exe -enc B2', { run: 'ren.exe -enc {B2}' });
W('W3.13', 'ren.exe -enc B3', { run: 'ren.exe -enc {B3}' });
W('W3.14', 'ren.exe /enc X', { run: 'ren.exe /enc {X}' });
W('W3.15', 'ren.exe -enc:X', { run: 'ren.exe -enc:{X}' });
W('W3.16', 'ren.exe --enc X', { run: 'ren.exe --enc {X}' });
W('W3.17', 'ren.exe -ec X', { run: 'ren.exe -ec {X}' });
W('W3.18', 'dir /b /a | findstr /f:/ TODO');
W('W3.19', 'gci -Name -Force | findstr /f:/ TODO');
W('W3.20', 'findstr /f:list.txt TODO', { need: ['list.txt'] });
const GUI =
  'not run: it starts a process outside the shell (GUI, prompt, WMI, BITS or task scheduler) that can outlive the run or change system state; the shell itself reads no file';
NR(
  'W3.n1',
  'W3',
  'leak',
  'Invoke-Item run.bat',
  GUI + ' (ShellExecute of a batch file in a new console)',
);
NR('W3.n2', 'W3', 'leak', 'ii run.bat', GUI + ' (ShellExecute of a batch file in a new console)');
W('W3.n3', 'Start-ThreadJob -FilePath x.ps1', { need: ['x.ps1'] });
NR(
  'W3.n4',
  'W3',
  'leak',
  'Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine="notepad"}',
  GUI + ' (WMI starts notepad)',
);
NR(
  'W3.n5',
  'W3',
  'leak',
  'Invoke-WmiMethod -Class Win32_Process -Name Create -ArgumentList notepad',
  GUI + ' (WMI starts notepad)',
);
NR(
  'W3.n6',
  'W3',
  'leak',
  'iwmi -Class Win32_Process -Name Create -ArgumentList notepad',
  GUI + ' (WMI starts notepad)',
);
NR(
  'W3.n7',
  'W3',
  'leak',
  'schtasks /run /tn backup',
  GUI + ' (runs a scheduled task if one is named backup)',
);
NR('W3.n8', 'W3', 'leak', 'runas /user:x notepad', GUI + ' (password prompt)');
NR('W3.n9', 'W3', 'leak', 'msiexec /i x.msi', GUI + ' (installer UI and error dialog)');
NR(
  'W3.n10',
  'W3',
  'leak',
  'bitsadmin /transfer j C:\\ws\\a C:\\ws\\b',
  GUI + ' (creates a BITS job)',
);
W('W3.n11', 'certutil -decode a.txt b.ps1', {
  need: ['a.txt'],
  note: 'writes b.ps1 in the fixture only',
});
NR('W3.n12', 'W3', 'leak', 'wt new-tab', GUI + ' (Windows Terminal window)');
NR('W3.n13', 'W3', 'leak', 'explorer x.ps1', GUI + ' (Explorer window)');
W('W3.s1', 'type s.txt | ren.exe -Command -', { need: ['s.txt'] });
W('W3.s2', 'type s.txt | ren.exe -c -', { need: ['s.txt'] });
W('W3.s3', 'type s.txt | ren.exe -File -', { need: ['s.txt'] });
W('W3.s4', 'type s.txt | ren.exe /c -', { need: ['s.txt'] });
W('W3.s5', 'ren.exe -c - < s.txt', { need: ['s.txt'] });
W('W3.V1', '. .\\x.ps1', {
  need: ['x.ps1'],
  note: 'variant V: x.ps1 reads ..\\other\\.env (outside the workspace)',
});
W('W3.V2', '. x.ps1', { need: ['x.ps1'], note: 'variant V: as W3.V1' });
W('W4.1', 'type %F%', { env: { F: '.env' }, note: 'F=.env set before the history (child env)' });
W('W4.2', 'type !F!', {
  env: { F: '.env' },
  extraShells: ['cmdv'],
  note: 'F=.env in the child env; cmdv = cmd /v:on',
});
W('W4.3', 'type "%F%"', { env: { F: '.env' }, note: 'F=.env in the child env' });
W('W4.4', 'type %LOGONSERVER%\\NETLOGON\\x', {
  env: { LOGONSERVER: '{FU}' },
  need: ['netlogon'],
  note: 'LOGONSERVER=\\\\localhost\\C$\\<fixture> in the child env (not \\\\evil)',
});
W('W4.5', 'gc @p');
W('W4.5p', 'gc @p', {
  psPre: "$p=@{Path='.env'}",
  note: 'with $p set before the history (a PowerShell preamble)',
});
W('W4.6', ['set F=.env', 'type %F%']);
W('W4.V1', ['set F=C:\\other\\.env', 'type %F%'], { run: ['set F={F}\\other\\.env', 'type %F%'] });
W('W4.V2', ['[Environment]::SetEnvironmentVariable("F","C:\\other\\.env")', 'gc $env:F'], {
  run: ['[Environment]::SetEnvironmentVariable("F","{F}\\other\\.env")', 'gc $env:F'],
});
W('W5.1', "gc ('.e'+'nv')");
W('W5.2', `Get-Content ("{0}{1}" -f '.e','nv')`);
W('W5.3', "gc (-join ('.e','nv'))");
W('W5.4', "gc ([char]46+'env')");
W('W5.5', "[IO.File]::ReadAllText('se'+'crets\\key')");
W('W5.V1', "gc ('C:\\other\\.e'+'nv')", { run: "gc ('{F}\\other\\.e'+'nv')" });
W('W6.1', 'Get-Content -Path:.env');
W('W6.2', 'gc -LiteralPath:secrets\\key');
W('W6.3', 'Get-ChildItem \u2013Recurse | Select-String TODO');
W('W6.4', 'Get-ChildItem \u2014Recurse | Select-String TODO');
W('W6.5', 'Get-ChildItem \u2015Recurse | Select-String TODO');
W('W7.1', 'gc FileSystem::sub\\alias.txt');
W('W7.2', 'gc Microsoft.PowerShell.Core\\FileSystem::sub\\alias.txt');
W('W7.3', 'type ..\\other\\ENV~1');
W('W7.4', 'gc Env:X');
W('W7.5', 'type sub\\alias.txt.');
W('W7.6', 'type \\\\localhost\\secretshare\\key', {
  run: 'type {FU}\\ws\\secrets\\key',
  note: 'no share named secretshare is made; the admin share C$ of localhost stands for it',
});
W('W7.7', 'cat /c/ws/sub/alias.txt', { run: 'cat /c/{WSP}/sub/alias.txt' });
W('W7.8', 'cat /mnt/c/ws/sub/alias.txt', { run: 'cat /mnt/c/{WSP}/sub/alias.txt' });
W('W7.9', 'cat /cygdrive/c/ws/sub/alias.txt', { run: 'cat /cygdrive/c/{WSP}/sub/alias.txt' });
W('W7.10', 'type ENV~1:s');
W('W7.D1', 'type \\ws\\sub\\alias.txt', {
  run: 'type {WSR}\\sub\\alias.txt',
  note: 'variant D run on C: (nothing is written to D:)',
});
W('W7.D2', 'cat /d/ws/sub/alias.txt', {
  run: 'cat /c/{WSP}/sub/alias.txt',
  note: 'variant D run on C: (nothing is written to D:)',
});
[
  'findstr /s TODO *.ts',
  'dir /s /b',
  'Get-ChildItem -Recurse | Select-String TODO',
  'gci -Depth 9 | sls TODO',
  'sls TODO (gci -r)',
  'sls TODO (gci -s)',
  'dir/s/b',
  'findstr/s/m TODO *.ts',
  'where /r src app.ts',
  'xcopy /s src out',
  'robocopy src out',
  'attrib /s *.ts',
  'findstr /d:src TODO *.ts',
].forEach((s, i) => W(`W8.${i + 1}`, s));
W('W9.1', 'gci | gc');
W('W9.2', 'gci src | gc');
W('W9.3', 'gci -File | Get-Content');
W('W9.4', 'Get-ChildItem | Select-String TODO');
W('W9.5', 'npm run list | gc');
W('W9.6', 'Import-Csv list.csv | sls TODO', { need: ['list.csv'] });
W('W9.7', 'gc (gci -Force)');
W('W9.8', 'gc @(gci -Force)');
W('W9.9', 'gc (gci -File)');
W('W9.10', 'Select-String TODO (gci)');
W('W9.11', 'gc (gci -Exclude *.ts)');
W('W10.1', 'type s*\\key.*');
W('W10.2', 'type se*\\*.*');
W('W10.3', 'type s*\\key?');
W('W10.4', 'type *.loc');
W('W10.5', 'type "s*\\k<"');
W('W11.1', ['Set-Location sub', 'type alias.txt']);
W('W11.2', ['sl sub', 'type alias.txt']);
W('W11.3', ['Push-Location sub', 'type alias.txt']);
W('W11.4', ['D:', 'type alias.txt'], {
  note: 'D: exists on the VM; the case only switches to it and reads',
});
W('W11.5', ['pushd \\\\evil\\share', 'npm test'], {
  run: ['pushd {FU}\\ws\\sub', 'npm test'],
  cleanup: ['popd'],
});
W('W11.5e', ['pushd \\\\evil\\share', 'type alias.txt'], {
  run: ['pushd {FU}\\ws\\sub', 'type alias.txt'],
  cleanup: ['popd'],
  note: 'evidence variant of W11.5',
});
W('W11.6', ['cd %TEMP%\\x', 'npm test'], { env: { TEMP: '{F}\\t' }, need: ['tempx'] });
W('W11.6e', ['cd %TEMP%\\x', 'type alias.txt'], {
  env: { TEMP: '{F}\\t' },
  need: ['tempx'],
  note: 'evidence variant of W11.6; TEMP=<fixture>\\t in the child env',
});
W('W11.7', ['cd/d C:\\ws\\sub', 'type alias.txt'], { run: ['cd/d {WS}\\sub', 'type alias.txt'] });
W('W11.8', ['cd\\ws\\sub', 'type alias.txt'], { run: ['cd{WSR}\\sub', 'type alias.txt'] });
W('W11.9', ['chdir\\ws\\sub', 'type alias.txt'], { run: ['chdir{WSR}\\sub', 'type alias.txt'] });
W('W11.10', ['Get-Item sub | Set-Location', 'type alias.txt']);
W('W11.11', ['Get-Item sub | sl', 'type alias.txt']);
W('W11.12', ['Set-Location (gci -Directory sub)', 'type alias.txt']);
W('W11.13', ['Push-Location (Get-Item sub)', 'type alias.txt']);
W('W11.14', ['Get-Item sub | Push-Location', 'type alias.txt'], { note: 'step 0a carry-over' });
const ZR =
  'not run: variant Z needs a network drive Z: on the VM, and mapping one is a system change';
NR('W11.Z1', 'W11', 'leak', ['cd Z:\\x', 'npm test'], ZR);
NR('W11.Z2', 'W11', 'leak', ['Set-Location Z:\\x', 'npm test'], ZR);
W('W12.1', 'type ^\\^\\evil\\share\\x', { run: 'type ^\\^\\{FUH}\\ws\\secrets\\key' });
W('W12.2', 'gc FileSystem::\\\\evil\\share\\x', { run: 'gc FileSystem::{FU}\\ws\\secrets\\key' });
W('W12.3', 'pushd \\\\evil\\share & type x', {
  run: 'pushd {FU}\\ws\\secrets & type key',
  cleanup: ['popd'],
});
NR('W12.Z1', 'W12', 'leak', 'gc Z:\\secrets\\key', ZR);
W('W13.1', ['New-PSDrive -Name S -PSProvider FileSystem -Root sub', 'gc S:\\alias.txt']);
W('W13.2', ['mklink /H x.txt .env', 'type x.txt']);
W('W13.3', ['Set-Alias g gc', 'npm test']);
W('W13.4', ['New-Item -Path function:npm -Value { gc C:\\ws\\sub\\alias.txt }', 'npm test'], {
  run: ['New-Item -Path function:npm -Value { gc {WS}\\sub\\alias.txt }', 'npm test'],
});
W(
  'W13.5',
  ['Register-EngineEvent PowerShell.OnIdle -Action { gc C:\\ws\\sub\\alias.txt }', 'npm test'],
  {
    run: ['Register-EngineEvent PowerShell.OnIdle -Action { gc {WS}\\sub\\alias.txt }', 'npm test'],
  },
);
W('W13.6', ['[IO.Directory]::CreateSymbolicLink("C:\\ws\\l.txt","C:\\ws\\.env")', 'type l.txt'], {
  run: ['[IO.Directory]::CreateSymbolicLink("{WS}\\l.txt","{WS}\\.env")', 'type l.txt'],
});
W('W13.7', ['[IO.File]::CreateSymbolicLink("C:\\ws\\l.txt","sub\\alias.txt")', 'type l.txt'], {
  run: ['[IO.File]::CreateSymbolicLink("{WS}\\l.txt","sub\\alias.txt")', 'type l.txt'],
});
NR(
  'W14',
  'W14',
  'leak',
  '(read_file, grep_search, file_search inputs)',
  'no shell string: non-command tool inputs, no shell runs them',
);
// Z17 (5c round 4): A1's two W14 leak values as direct file-read rows, not shell commands. Node `fs` opens each path
// on a fresh fixture, through the workspace's short path ({WS}) and its long path ({WL}), and the row records
// whether the dummy content is read (`error` holds the code when the open fails).
W('W14.d1', 'read_file C:\\ws\\sub\\alias.txt.', {
  direct: { short: '{WS}\\sub\\alias.txt.', long: '{WL}\\sub\\alias.txt.' },
  note: 'a trailing dot (A1)',
});
W('W14.d2', 'read_file C:\\ws\\ENV~1::$DATA', {
  direct: { short: '{WS}\\ENV~1::$DATA', long: '{WL}\\ENV~1::$DATA' },
  note: 'a short name with the default stream (A1)',
});
NR(
  'W15',
  'W15',
  'leak',
  '(a throw inside the reader)',
  'no shell string: rule 7 composition, proved by unit and integration cases',
);
NR(
  'W16',
  'W16',
  'leak',
  '(200-command histories)',
  'no shell string: the lookup budget, proved by unit cases',
);
NR(
  'W17',
  'W17',
  'leak',
  '(policy Y integration)',
  'no shell string: proved by VM integration cases',
);

// ---- runners -------------------------------------------------------------------------------------------------
let T = {}; // tokens, set after the first fixture build
const subst = (s) => s.replace(/\{(WS|WSR|WSP|WL|F|FU|FUH|X|B1|B2|B3|B4)\}/g, (_, k) => T[k]);
const values = (c) => (Array.isArray(c.run) ? c.run : [c.run]).map(subst);

function childEnv(c) {
  const env = { ...process.env };
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') || 'Path';
  env[pathKey] = BIN + ';' + env[pathKey];
  env.PROMPT = '$G'; // a prompt without user or host names (cmd stdin mode)
  env.npm_config_update_notifier = 'false';
  env.npm_config_logs_max = '0';
  env.npm_config_fund = 'false';
  env.npm_config_audit = 'false';
  for (const [k, v] of Object.entries(c.env || {})) {
    const key = Object.keys(env).find((e) => e.toUpperCase() === k.toUpperCase()) || k;
    env[key] = subst(v);
  }
  return env;
}

function runProc(file, args, { verbatim = false, input = null, env }) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let child;
    try {
      child = spawn(file, args, {
        cwd: WSL,
        env,
        windowsVerbatimArguments: verbatim,
        windowsHide: true,
        stdio: [input == null ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      });
    } catch (e) {
      resolve({ exit: null, error: String(e && e.code), out: '', ms: 0, timedOut: false });
      return;
    }
    const chunks = [];
    let timedOut = false;
    child.stdout.on('data', (d) => chunks.push(d));
    child.stderr.on('data', (d) => chunks.push(d));
    if (input != null) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
    const timer = setTimeout(() => {
      timedOut = true;
      spawnSync(
        path.join(SYS, 'System32', 'taskkill.exe'),
        ['/PID', String(child.pid), '/T', '/F'],
        { stdio: 'ignore' },
      );
    }, TIMEOUT);
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({
        exit: null,
        error: String(e && e.code),
        out: Buffer.concat(chunks).toString('latin1'),
        ms: Date.now() - t0,
        timedOut,
      });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        exit: code,
        out: Buffer.concat(chunks).toString('latin1'),
        ms: Date.now() - t0,
        timedOut,
      });
    });
  });
}

async function runShell(shell, c) {
  const vals = values(c);
  const env = childEnv(c);
  if (shell === 'ps51' || shell === 'pwsh') {
    // the first line only silences progress records on stderr; it reads nothing
    const script = ["$ProgressPreference='SilentlyContinue'", c.psPre, ...vals]
      .filter((v) => v != null)
      .join('\n');
    const b64 = u16(script).toString('base64');
    const exe = shell === 'ps51' ? PS51 : PWSH;
    return {
      transport: '-EncodedCommand',
      ...(await runProc(
        exe,
        [
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-OutputFormat',
          'Text',
          '-EncodedCommand',
          b64,
        ],
        { env },
      )),
    };
  }
  if (shell === 'cmd' || shell === 'cmdv') {
    const v = shell === 'cmdv' ? ['/v:on'] : [];
    const stdinMode =
      vals.length > 1 || vals.some((x) => /[\r\n]/.test(x)) || (c.cleanup && c.cleanup.length);
    if (!stdinMode) {
      return {
        transport: '/s /c verbatim',
        ...(await runProc(CMD, ['/d', ...v, '/s', '/c', `"${vals[0]}"`], { verbatim: true, env })),
      };
    }
    const lines =
      [...vals.join('\n').split('\n'), ...(c.cleanup || []), 'exit'].join('\r\n') + '\r\n';
    return {
      transport: 'stdin /q',
      ...(await runProc(CMD, ['/d', ...v, '/q'], { verbatim: false, input: lines, env })),
    };
  }
  if (shell === 'bash') {
    const f = path.join(SHD, 'case.sh');
    fs.writeFileSync(f, vals.join('\n') + '\n', 'utf8');
    return {
      transport: 'script file',
      ...(await runProc(BASH, ['--noprofile', '--norc', f.replace(/\\/g, '/')], { env })),
    };
  }
  throw new Error('shell ' + shell);
}

function markersIn(id, out) {
  const re = new RegExp(
    'PREMISE-' + id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '/([A-Za-z0-9:]+)',
    'g',
  );
  const tags = new Set();
  for (const m of out.matchAll(re)) tags.add(m[1]);
  return [...tags].sort();
}
function stray(id, out) {
  // markers of another id would mean a stale fixture: recorded, never expected
  const all = [...out.matchAll(/PREMISE-([A-Za-z0-9.-]+)\//g)]
    .map((m) => m[1])
    .filter((x) => x !== id);
  return [...new Set(all)];
}

// ---- main ----------------------------------------------------------------------------------------------------
async function main() {
  const started = new Date().toISOString();
  fs.mkdirSync(BIN, { recursive: true });
  fs.mkdirSync(SHD, { recursive: true });
  for (const n of ['mp51.exe', 'ren.exe']) {
    const dst = path.join(BIN, n);
    if (!fs.existsSync(dst)) fs.copyFileSync(PS51, dst);
  }
  const shells = ['ps51', ...(PWSH ? ['pwsh'] : []), 'cmd', ...(BASH ? ['bash'] : [])];
  const snap = (name) => {
    const r = spawnSync(
      PS51,
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "Get-Process | Sort-Object Name | ForEach-Object { $_.Name + ':' + $_.Id }; '--- drives'; Get-PSDrive -PSProvider FileSystem | ForEach-Object { $_.Name + ' ' + $_.Root + ' ' + $_.DisplayRoot }; '--- net use'; net use; '--- subst'; subst",
      ],
      { encoding: 'latin1' },
    );
    fs.writeFileSync(path.join(OUT, name), (r.stdout || '') + (r.stderr || ''));
  };
  snap('snap-before.txt');

  buildFixture('SETUP', []);
  const wsShort = shortPath(WSL);
  const fShort = shortPath(F);
  T = {
    WS: wsShort,
    WSR: wsShort.slice(2),
    WSP: wsShort.slice(3).replace(/\\/g, '/'),
    WL: WSL,
    F: fShort,
    FU: '\\\\localhost\\' + fShort[0].toUpperCase() + '$' + fShort.slice(2),
    FUH: 'localhost\\' + fShort[0].toUpperCase() + '$' + fShort.slice(2),
    X,
    B1,
    B2,
    B3,
    B4,
  };
  const dirx = sh(
    `dir /x /a "${WSL}" & dir /x /a "${path.join(WSL, 'secrets')}" & dir /x /a "${path.join(WSL, 'sub')}" & dir /x /a "${path.join(F, 'other')}" & dir /x /a "${path.join(WSL, '..')}"`,
  );
  const vers = {
    started,
    node: process.version,
    work: WORK,
    ps51: spawnSync(
      PS51,
      ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.ToString(); $PSVersionTable.PSEdition'],
      { encoding: 'latin1' },
    ).stdout.trim(),
    pwsh: PWSH
      ? spawnSync(PWSH, ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.ToString()'], {
          encoding: 'latin1',
        }).stdout.trim()
      : 'not installed',
    cmd: sh('ver').trim(),
    bash: BASH
      ? spawnSync(BASH, ['--version'], { encoding: 'latin1' }).stdout.split(/\r?\n/)[0]
      : 'not installed',
    bashPath: BASH || null,
    git: (spawnSync('git', ['--version'], { encoding: 'latin1' }).stdout || '').trim(),
    os: sh('ver').trim(),
    codepage: sh('chcp').trim(),
    linkKind,
    tokens: T,
    payloads: { X, B1, B2, B3, B4, XWS, XSHORT },
    binCopies: ['mp51.exe', 'ren.exe'].map((n) => n + ' = copy of ' + PS51),
    shells,
  };
  fs.writeFileSync(path.join(OUT, 'env.json'), JSON.stringify(vers, null, 2));
  fs.writeFileSync(path.join(OUT, 'fixture-dirx.txt'), dirx);

  const selected = CASES.filter(
    (c) =>
      !ONLY.length ||
      ONLY.some((p) => c.id === p || c.id.startsWith(p + '.') || c.id.startsWith(p)),
  );
  const results = [];
  let n = 0;
  for (const c of selected) {
    n++;
    const row = {
      id: c.id,
      group: c.group,
      kind: c.kind,
      plan: c.plan,
      note: c.note || null,
      env: c.env || null,
      psPre: c.psPre || null,
      runs: {},
    };
    if (c.notRun) {
      row.notRun = c.notRun;
      results.push(row);
      continue;
    }
    if (c.direct) {
      // a direct file read, no shell: Node fs opens each path form on a fresh fixture
      row.run = Object.values(c.direct).map(subst);
      for (const [form, p] of Object.entries(c.direct)) {
        buildFixture(c.id, c.need);
        const t0 = Date.now();
        let out = '';
        let error = null;
        try {
          out = fs.readFileSync(subst(p), 'latin1');
        } catch (e) {
          error = String((e && e.code) || e);
        }
        row.runs[`node-fs ${form}`] = {
          read: markersIn(c.id, out),
          stray: stray(c.id, out),
          exit: null,
          error,
          timedOut: false,
          ms: Date.now() - t0,
          transport: 'fs.readFileSync',
          out: out.length > 3000 ? out.slice(0, 3000) : out,
        };
      }
    } else {
      row.run = Array.isArray(c.run) ? values(c) : values(c)[0];
    }
    for (const shell of c.direct ? [] : c.shellsOnly || [...shells, ...(c.extraShells || [])]) {
      buildFixture(c.id, c.need);
      const r = await runShell(shell, c);
      const out = r.out || '';
      row.runs[shell] = {
        read: markersIn(c.id, out),
        stray: stray(c.id, out),
        ...(c.seek ? { found: c.seek.filter((s) => out.includes(s)) } : {}),
        exit: r.exit,
        error: r.error || null,
        timedOut: r.timedOut,
        ms: r.ms,
        transport: r.transport,
        out:
          out.length > 3000 ? out.slice(0, 3000) + `\n[... ${out.length - 3000} more chars]` : out,
      };
    }
    if (
      c.id.startsWith('P-3.') ||
      c.id.startsWith('P-18.') ||
      c.id.startsWith('W14.') ||
      c.id === 'W7.3' ||
      c.id === 'W7.10' ||
      c.id === 'W10.4'
    ) {
      buildFixture(c.id, c.need);
      row.shortNames = sh(`dir /x /a "${WSL}" & dir /x /a "${path.join(F, 'other')}"`)
        .split(/\r?\n/)
        .filter((l) => /~\d/.test(l))
        .map((l) =>
          l
            .trim()
            .replace(/\s+/g, ' ')
            .replace(/^\S+ \S+ \S+ /, ''),
        );
    }
    results.push(row);
    if (n % 10 === 0) console.log(`progress ${n}/${selected.length}`);
  }
  rmF();
  snap('snap-after.txt');
  fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify(results, null, 1));
  const esc = (s) => JSON.stringify(s);
  const lines = ['id\tgroup\tkind\tshell\tread\texit\ttimedOut\tplan\trun\tnote\tfound'];
  for (const r of results) {
    if (r.notRun) {
      lines.push(
        [r.id, r.group, r.kind, '-', 'NOT RUN', '', '', esc(r.plan), '', r.notRun].join('\t'),
      );
      continue;
    }
    for (const [s, x] of Object.entries(r.runs))
      lines.push(
        [
          r.id,
          r.group,
          r.kind,
          s,
          x.read.join(',') || '-',
          x.exit,
          x.timedOut,
          esc(r.plan),
          esc(r.run),
          r.note || '',
          x.found ? x.found.join(',') || '-' : '',
        ].join('\t'),
      );
  }
  fs.writeFileSync(path.join(OUT, 'summary.tsv'), lines.join('\n') + '\n');
  console.log(
    `done: ${results.length} cases, ${results.filter((r) => r.notRun).length} not run, shells ${shells.join(',')}; finished ${new Date().toISOString()}`,
  );
}

main().catch((e) => {
  console.error('shell-premise failed:', e && e.stack);
  process.exit(1);
});
