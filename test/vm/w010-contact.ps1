<#
A45's contact driver (docs/plans/phase-5-windows.md, row A45; WIN-010 round 9, WIN-011 round 10).

Runs the real-disk cases of "network: a reparse point readlink cannot read, on the real disk
(WIN-010)" in test/unit/networkLinks.test.ts under one runtime, and watches for any network
contact while they run:
  - polls Get-NetTCPConnection -RemotePort 445 every 100 ms (every remote address and state seen),
  - runs an ETW session of Microsoft-Windows-SMBClient (event 30203, "TCPIP connect"),
  - reads the Microsoft-Windows-SmbClient/Connectivity log (event 30803) for the run,
  - snapshots Get-SmbConnection before and after the run.
The tests write one line per case (MAGIPILOT_A45_LOG) with the case's own address; this driver
gives each case its verdict by that address: a SynSent, a 30203 or a 30803 naming it is a contact.
The positive controls (192.0.2.200, .250, .251) must each show a contact, else the run is void.

Each case runs in its own child process with a 60 s cap and a tree kill (the tests do that). The
whole vitest run has a cap too (-CapMinutes), with a tree kill. Code.exe runs only as Node: it is
started on test/vm/w010-guard.mjs, which asserts process.type undefined and
ELECTRON_RUN_AS_NODE=1 first, and the child processes assert the same.

Usage (in a clone after npm ci):
  powershell -NoProfile -ExecutionPolicy Bypass -File test\vm\w010-contact.ps1 -Runtime node -Part pre-wiring
  powershell -NoProfile -ExecutionPolicy Bypass -File test\vm\w010-contact.ps1 -Runtime code -Part complete
  powershell -NoProfile -ExecutionPolicy Bypass -File test\vm\w010-contact.ps1 -Part integration
-Part integration runs the A20 case "win32: a reparse point readlink cannot read refuses with no
contact (WIN-010)" through `npm run test:integration` (vscode-test, VS Code's extension host) and
watches its address, 203.0.113.250. npm is started as node.exe on npm's own npm-cli.js (next to
node.exe, node_modules\npm\bin\npm-cli.js), not through npm.cmd, so no batch file parses the --grep
pattern on the way in (WIN-012, round 11). npm's run-script still hands the script line to its own
script shell, with its own escaping; mocha's exactly-1-passing check below guards the pattern. The
case prints the extension host's versions as one "WIN-010 A20 runtime: {json}" line, which gives
this mode's RUNTIME line; a run without it is counted bad. The case's links are made by
.vscode-test.mjs in the runner's Node process before VS Code starts. That mode requires mocha's summary to show exactly 1 passing,
0 pending and 0 failing, and then runs its own positive control in the same watch: a raw
statSync of \\192.0.2.250\x by node.exe (60 s cap, tree kill), which must show SynSent and 30203.

Case counts (row A45, WIN-011 round 10, round 12): the tests log each case they ran and each named
skip. The pre-wiring part must account for 330 cases, the complete part for 366: the pre-wiring
330, plus the 16 indexSearchFolders cases, plus the 20 scan-root alias cases (J2 and J3 as the
written scan root spelled by an alias, validated through folderOnShare before any scan). The only
skip allowed is a short-name case on a volume that makes no short names (fsutil). A run with -Only
is not counted. The tests also log the case list's counts (`a45-list`: all, pre, commit2, isf,
alias, where commit2 = isf + alias), and COUNT checks them against the fixed numbers here and
checks complete = pre + isf + alias. The COUNT line states each count, and how many cases the part
left for commit 2 (step 7b (v) (4)): the list's commit2 count in the pre-wiring part, 0 in the
complete part.
Loopback (J3, E10): a TCP 445 sighting of ::1 or 127.x is owned only from the start of the J3
positive control on; an earlier one is a contact of the loopback case whose window holds it, else
unowned. In -Part integration loopback is never owned. A failed ETW start makes the run void.
Nothing here changes a system setting, removes an SMB connection or mapping, or creates a mount
point. The fixtures live under C:\mp work\w010-a45 and are removed by the tests.
Exit codes: 0 green; 1 red (a contact, a failed case, a bad count or a failed run); 2 aborted
before the watch (no runtime, no vitest, no npm-cli.js); 4 void; 5 the run could not be started
(Process.Start threw or returned nothing), after the ETW session and the TCP poller were stopped.
#>
param(
  [ValidateSet('node', 'code')][string]$Runtime = 'node',
  [ValidateSet('pre-wiring', 'complete', 'integration')][string]$Part = 'pre-wiring',
  [string]$Clone = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path,
  [string]$CodeExe = '',
  [string]$Out = (Join-Path $env:TEMP 'a45-contact-out'),
  [int]$CapMinutes = 240,
  # A regular expression for what follows "<title> > " in the -t pattern (a smoke run of a few
  # cases, e.g. 'pre-wiring > c00[12] '). A run with -Only has no positive control and is void.
  [string]$Only = ''
)
$ErrorActionPreference = 'Continue'
New-Item -ItemType Directory -Force $Out | Out-Null
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
# The runtime the part runs under: -Part integration runs VS Code's extension host (Code.exe).
$runtimeName = if ($Part -eq 'integration') { 'code' } else { $Runtime }
$tag = "$runtimeName-$Part-$stamp"
$report = Join-Path $Out "$tag.report.txt"
$caseLog = Join-Path $Out "$tag.cases.jsonl"
$tcpLog = Join-Path $Out "$tag.tcp445.txt"
$stopFile = Join-Path $Out "$tag.stop"
$etl = Join-Path $Out "$tag.etl"
$vitestOut = Join-Path $Out "$tag.vitest.txt"
function Emit([string]$line) { $line; Add-Content -LiteralPath $report -Value $line }
function Smb { @(Get-SmbConnection -ErrorAction SilentlyContinue | ForEach-Object { "$($_.ServerName)\$($_.ShareName)" }) }

# 1. The runtime.
if ($Part -eq 'integration') {
  # vscode-test starts VS Code itself; nothing to choose here.
} elseif ($Runtime -eq 'code') {
  if (-not $CodeExe) {
    $CodeExe = Get-ChildItem -LiteralPath (Join-Path $Clone '.vscode-test') -Filter 'Code.exe' -Recurse -ErrorAction SilentlyContinue |
      Select-Object -First 1 -ExpandProperty FullName
  }
  if (-not $CodeExe -or -not (Test-Path -LiteralPath $CodeExe)) { Emit "ABORT: no Code.exe ($CodeExe)"; exit 2 }
  $exe = $CodeExe
  $prefix = @((Join-Path $Clone 'test\vm\w010-guard.mjs'))
} else {
  $exe = (Get-Command node.exe).Source
  $prefix = @()
}
if ($Part -eq 'integration') {
  # node.exe on npm's own CLI script, so that no batch file (npm.cmd) parses the arguments (WIN-012).
  $Runtime = 'code'
  $exe = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
  if (-not $exe) { Emit 'ABORT: no node.exe on PATH'; exit 2 }
  $npmCli = Join-Path (Split-Path -Parent $exe) 'node_modules\npm\bin\npm-cli.js'
  if (-not (Test-Path -LiteralPath $npmCli)) { Emit "ABORT: no npm-cli.js next to node.exe ($npmCli)"; exit 2 }
  $prefix = @($npmCli)
}
$vitest = Join-Path $Clone 'node_modules\vitest\vitest.mjs'
if (-not (Test-Path -LiteralPath $vitest)) { Emit "ABORT: no $vitest (npm ci first)"; exit 2 }
$title = 'network: a reparse point readlink cannot read, on the real disk \(WIN-010\)'
# vitest joins a test's describe names and title with " > " before it matches -t.
$pattern = if ($Part -eq 'pre-wiring') { "$title > (pre-wiring|controls, premises and positive controls) > " } else { $title }
if ($Only) { $pattern = "$title > $Only" }

# 2. No address may be reused within 65 s: wait out the last run's contacts.
$last = Join-Path $Out 'last-run-end.txt'
if (Test-Path -LiteralPath $last) {
  $since = ((Get-Date) - [datetime]::Parse((Get-Content -LiteralPath $last -Raw).Trim())).TotalSeconds
  if ($since -lt 65) { Emit "WAIT: $([int](65 - $since)) s since the last run"; Start-Sleep -Seconds ([int][math]::Ceiling(65 - $since)) }
}
# 3. SMB idle before the run (at most 60 s; never removed, only waited for).
$deadline = (Get-Date).AddSeconds(60)
while ((Smb).Count -gt 0 -and (Get-Date) -lt $deadline) { Start-Sleep -Seconds 2 }
$smbBefore = Smb
Emit "START|$tag|runtime=$Runtime|part=$Part|exe=$exe|smbBefore=[$($smbBefore -join ',')]"
if ($smbBefore.Count -gt 0) { Emit 'VOID: an SMB connection stayed open before the run'; exit 4 }
$t0 = Get-Date

# 4. The watchers: ETW SMBClient, and the TCP 445 poller (a background job that ends on a stop file).
$logmanOut = & logman.exe start w010a45 -p Microsoft-Windows-SMBClient 0xffffffffffffffff 0xff -o $etl -ets 2>&1
if ($LASTEXITCODE -ne 0) {
  Emit "VOID: the ETW session did not start (logman exit $LASTEXITCODE): $(($logmanOut | Out-String).Trim())"
  exit 4
}
# Each connection is logged when it appears (remote address, state, local port), so a second
# connection to one address is seen too.
$poller = Start-Job -ArgumentList $tcpLog, $stopFile -ScriptBlock {
  param($log, $stop)
  $prev = @{}
  while (-not (Test-Path -LiteralPath $stop)) {
    $now = @{}
    foreach ($c in @(Get-NetTCPConnection -RemotePort 445 -ErrorAction SilentlyContinue)) {
      $key = "$($c.RemoteAddress)|$($c.State)|$($c.LocalPort)"
      $now[$key] = 1
      if (-not $prev.ContainsKey($key)) { Add-Content -LiteralPath $log -Value "$((Get-Date).ToString('o'))|$key" }
    }
    $prev = $now
    Start-Sleep -Milliseconds 100
  }
}

# 5. The run: vitest in one process of the runtime (threads pool, one worker), capped, tree-killed.
$env:MAGIPILOT_REQUIRE_SYMLINKS = '1'
$env:MAGIPILOT_A45 = '1'
$env:MAGIPILOT_A45_LOG = $caseLog
$env:MAGIPILOT_A45_PART = $Part
# No colour codes in the output, so that the summaries below can be read.
$env:NO_COLOR = '1'
$env:FORCE_COLOR = '0'
if ($Runtime -eq 'code' -and $Part -ne 'integration') { $env:ELECTRON_RUN_AS_NODE = '1' } else { Remove-Item Env:\ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue }
if ($Part -eq 'integration') {
  Remove-Item Env:\MAGIPILOT_A45 -ErrorAction SilentlyContinue
  $argv = @($prefix) + @('run', 'test:integration', '--', '--grep', 'win32: a reparse point readlink cannot read refuses with no contact \(WIN-010\)')
} else {
  $argv = @($prefix) + @($vitest, 'run', 'test/unit/networkLinks.test.ts', '-t', $pattern, '--pool=threads', '--maxWorkers=1', '--reporter=verbose')
}
$quoted = ($argv | ForEach-Object { '"' + ($_ -replace '"', '\"') + '"' }) -join ' '
$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = $exe
$psi.Arguments = $quoted
$psi.WorkingDirectory = $Clone
$psi.UseShellExecute = $false
$psi.RedirectStandardOutput = $true
$psi.RedirectStandardError = $true
$psi.CreateNoWindow = $true
# A launch that fails (Process.Start throws, or returns nothing) stops the watchers and exits 5.
$p = $null
$launchError = 'Process.Start returned no process'
try { $p = [System.Diagnostics.Process]::Start($psi) } catch { $launchError = $_.Exception.Message }
if ($null -eq $p) {
  Emit "ABORT: the run did not start ($exe): $launchError"
  New-Item -ItemType File -Force $stopFile | Out-Null
  Wait-Job $poller -Timeout 30 | Out-Null; Remove-Job $poller -Force
  & logman.exe stop w010a45 -ets | Out-Null
  Emit "STOPPED: TCP poller and ETW session (logman stop exit $LASTEXITCODE)"
  foreach ($n in 'ELECTRON_RUN_AS_NODE', 'MAGIPILOT_A45', 'MAGIPILOT_A45_LOG', 'MAGIPILOT_A45_PART', 'MAGIPILOT_REQUIRE_SYMLINKS', 'NO_COLOR', 'FORCE_COLOR') { Remove-Item "Env:\$n" -ErrorAction SilentlyContinue }
  exit 5
}
$so = $p.StandardOutput.ReadToEndAsync(); $se = $p.StandardError.ReadToEndAsync()
if (-not $p.WaitForExit($CapMinutes * 60 * 1000)) {
  Emit "CAP: the run passed $CapMinutes min; tree kill"
  & taskkill.exe /T /F /PID $p.Id | Out-Null
  $p.WaitForExit(10000) | Out-Null
}
$exit = $p.ExitCode
Set-Content -LiteralPath $vitestOut -Value ($so.Result + "`n--- stderr ---`n" + $se.Result)
foreach ($n in 'ELECTRON_RUN_AS_NODE', 'MAGIPILOT_A45', 'MAGIPILOT_A45_LOG', 'MAGIPILOT_A45_PART', 'MAGIPILOT_REQUIRE_SYMLINKS', 'NO_COLOR', 'FORCE_COLOR') { Remove-Item "Env:\$n" -ErrorAction SilentlyContinue }
# The output without colour codes (in case a tool ignored NO_COLOR).
$plain = ($so.Result + "`n" + $se.Result) -replace "\x1b\[[0-9;]*[A-Za-z]", ''

# 5b. -Part integration: its own positive control in the same watch, on a reserved address.
if ($Part -eq 'integration') {
  $node = (Get-Command node.exe).Source
  $pcScript = Join-Path $Out "$tag.pc250.js"
  $pcOut = Join-Path $Out "$tag.pc250.txt"
  Set-Content -LiteralPath $pcScript -Value @'
const t = Date.now();
let code = 'ok';
try { require('fs').statSync('\\\\192.0.2.250\\x'); } catch (e) { code = e.code || String(e); }
console.log(JSON.stringify({ marker: 'pc-250', ms: Date.now() - t, code }));
'@
  $pc = Start-Process -FilePath $node -ArgumentList "`"$pcScript`"" -NoNewWindow -PassThru -RedirectStandardOutput $pcOut
  if (-not $pc.WaitForExit(60000)) { Emit 'CAP: the positive control passed 60 s; tree kill'; & taskkill.exe /T /F /PID $pc.Id | Out-Null }
  Emit "PCRAW|192.0.2.250|$((Get-Content -LiteralPath $pcOut -Raw -ErrorAction SilentlyContinue) -replace '\s+$', '')"
}

# 6. Stop the watchers.
Start-Sleep -Seconds 1
New-Item -ItemType File -Force $stopFile | Out-Null
Wait-Job $poller -Timeout 30 | Out-Null; Remove-Job $poller -Force
& logman.exe stop w010a45 -ets | Out-Null
$t1 = Get-Date
Set-Content -LiteralPath $last -Value $t1.ToString('o')
$smbAfter = Smb

# 7. The evidence by address.
$ip = '((?:192\.0\.2|198\.51\.100|203\.0\.113)\.\d{1,3})'
$etw = @{}
foreach ($e in @(Get-WinEvent -Path $etl -Oldest -ErrorAction SilentlyContinue)) {
  if ($e.Id -ne 30203) { continue }
  $txt = (($e.Properties | ForEach-Object { $_.Value }) -join ' ') + ' ' + $e.Message
  foreach ($m in [regex]::Matches($txt, $ip)) { $etw[$m.Groups[1].Value] = 1 + [int]$etw[$m.Groups[1].Value] }
}
$conn = @{}
foreach ($e in @(Get-WinEvent -FilterHashtable @{ LogName = 'Microsoft-Windows-SmbClient/Connectivity'; StartTime = $t0 } -ErrorAction SilentlyContinue)) {
  if ($e.Id -ne 30803) { continue }
  foreach ($m in [regex]::Matches(($e.Message + ' ' + (($e.Properties | ForEach-Object { $_.Value }) -join ' ')), $ip)) {
    $conn[$m.Groups[1].Value] = 1 + [int]$conn[$m.Groups[1].Value]
  }
}
# TCP 445 sightings: TEST-NET addresses by address; loopback ones (::1, 127.x) kept with their
# time, for the loopback rule below.
$loopRe = '^(::1|127\.\d+\.\d+\.\d+|::ffff:127\.\d+\.\d+\.\d+)$'
function Utc($value) {
  if ($value -is [datetime]) { return $value.ToUniversalTime() }
  return [datetime]::Parse([string]$value, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind).ToUniversalTime()
}
$tcp = @{}
$loop = @()
if (Test-Path -LiteralPath $tcpLog) {
  foreach ($line in Get-Content -LiteralPath $tcpLog) {
    $parts = $line.Split('|')
    if ($parts.Count -lt 3) { continue }
    if ($parts[1] -match $loopRe) {
      $loop += [pscustomobject]@{ at = (Utc $parts[0]); address = $parts[1]; state = $parts[2]; owner = $null }
    } else {
      $tcp[$parts[1]] = (@($tcp[$parts[1]]) + $parts[2] | Where-Object { $_ }) -join ','
    }
  }
}

# 8. The verdict per case, and the positive controls.
$cases = @()
if (Test-Path -LiteralPath $caseLog) { $cases = @(Get-Content -LiteralPath $caseLog | ForEach-Object { $_ | ConvertFrom-Json }) }
if ($Part -eq 'integration') {
  # The A20 case's own line: the extension host's process.versions.
  $rt = [regex]::Match($plain, 'WIN-010 A20 runtime: (\{[^\r\n]*\})')
  $run = if ($rt.Success) { $rt.Groups[1].Value | ConvertFrom-Json } else { $null }
} else {
  $run = $cases | Where-Object { $_.marker -eq 'a45-run' } | Select-Object -First 1
}
$runtimeMissing = -not ($run -and $run.uv)
Emit "RUNTIME|node=$($run.node)|uv=$($run.uv)|electron=$($run.electron)$(if ($runtimeMissing) { '|MISSING: no runtime line from the tests' })"
# Loopback: from the start of the J3 positive control on, a sighting is that control's (never in
# -Part integration); before it, a sighting in a loopback case's window (start to end plus 5 s) is
# that case's contact.
$pcJ3 = $cases | Where-Object { $_.marker -eq 'a45-control' -and $_.id -eq 'pc-j3' -and $_.startIso } | Select-Object -First 1
$pcJ3Start = if ($pcJ3 -and $Part -ne 'integration') { Utc $pcJ3.startIso } else { $null }
foreach ($s in $loop) { if ($pcJ3Start -and $s.at -ge $pcJ3Start) { $s.owner = 'pc-j3' } }
# Any other sighting goes to the loopback case with the latest start at or before it, if it falls
# before that case's end plus 5 s (windows of cases run back to back may overlap by the slack).
$loopCases = @($cases | Where-Object { $_.marker -eq 'a45-case' -and $_.loopback -and $_.startIso -and $_.endIso } |
  ForEach-Object { [pscustomobject]@{ id = $_.id; from = (Utc $_.startIso); to = (Utc $_.endIso).AddSeconds(5) } } |
  Sort-Object from)
foreach ($s in ($loop | Where-Object { -not $_.owner })) {
  $latest = $loopCases | Where-Object { $_.from -le $s.at } | Select-Object -Last 1
  if ($latest -and $s.at -le $latest.to) { $s.owner = $latest.id }
}
$red = 0; $ran = 0; $failedCases = 0
foreach ($c in ($cases | Where-Object { $_.marker -eq 'a45-case' })) {
  $ran++
  $a = $c.address
  $hit = @()
  if ($a) {
    if ($tcp.ContainsKey($a)) { $hit += "tcp=$($tcp[$a])" }
    if ($etw.ContainsKey($a)) { $hit += "etw30203=$($etw[$a])" }
    if ($conn.ContainsKey($a)) { $hit += "conn30803=$($conn[$a])" }
  }
  if ($c.loopback -and @($c.smbAfter).Count -gt 0) { $hit += "smbAfter=$(@($c.smbAfter) -join ',')" }
  foreach ($s in ($loop | Where-Object { $_.owner -eq $c.id })) { $hit += "tcp=$($s.address):$($s.state)" }
  # A case that could not run (logged with `failed`) is FAILED, not a contact; vitest fails too.
  $verdict = if ($hit.Count -gt 0) { $red++; 'CONTACT' } elseif ($c.failed) { $failedCases++; 'FAILED' } else { 'clean' }
  Emit "CASE|$($c.id)|$verdict|address=$a|ms=$($c.ms)|$($hit -join ' ')$(if ($c.failed) { " failed=$($c.failed)" })|$($c.title)"
}
$void = $false
$countBad = $false
if ($Part -eq 'integration' -and $runtimeMissing) { $countBad = $true }
if ($Part -eq 'integration') {
  $a = '203.0.113.250'
  $hit = @()
  if ($tcp.ContainsKey($a)) { $hit += "tcp=$($tcp[$a])" }
  if ($etw.ContainsKey($a)) { $hit += "etw30203=$($etw[$a])" }
  if ($conn.ContainsKey($a)) { $hit += "conn30803=$($conn[$a])" }
  if ($smbAfter.Count -gt 0) { $hit += "smbAfter=$($smbAfter -join ',')" }
  if ($hit.Count -gt 0) { $red++ }
  # "No contact" counts only when the case itself ran and passed: mocha's last summary.
  $mocha = @{}
  foreach ($k in 'passing', 'pending', 'failing') {
    $m = [regex]::Matches($plain, "(?m)^\s*(\d+) $k\b")
    $mocha[$k] = if ($m.Count -gt 0) { [int]$m[$m.Count - 1].Groups[1].Value } else { 0 }
  }
  $ran = $mocha.passing
  $mochaOk = ($mocha.passing -eq 1) -and ($mocha.pending -eq 0) -and ($mocha.failing -eq 0)
  if (-not $mochaOk) { $countBad = $true }
  Emit "MOCHA|passing=$($mocha.passing)|pending=$($mocha.pending)|failing=$($mocha.failing)|$(if ($mochaOk) { 'ok' } else { 'NOT exactly 1 passing: no evidence' })"
  Emit "CASE|A20|$(if ($hit.Count -gt 0) { 'CONTACT' } else { 'clean' })|address=$a|$($hit -join ' ')|win32: a reparse point readlink cannot read refuses with no contact (WIN-010)"
} elseif (-not $Only) {
  # The part's case count (row A45, WIN-011 round 10): every case ran, or was skipped by the one
  # named skip the row allows (short names off on this volume).
  # Row A45 (round 10, round 12): complete = pre-wiring + indexSearchFolders + scan-root aliases.
  $preCount = 330; $isfCount = 16; $aliasCount = 20
  $completeCount = $preCount + $isfCount + $aliasCount
  $expected = @{ 'pre-wiring' = $preCount; 'complete' = $completeCount }[$Part]
  $shortOff = 'no 8.3 short names on this volume (fsutil 8dot3name query)'
  $short = $cases | Where-Object { $_.marker -eq 'a45-shortnames' } | Select-Object -First 1
  $skips = @($cases | Where-Object { $_.marker -eq 'a45-skip' })
  $named = @($skips | Where-Object { $_.reason -eq $shortOff -and $short -and $short.on -eq $false })
  $other = $skips.Count - $named.Count
  # The case list's counts, as the tests logged them (`a45-list`), against the fixed numbers above:
  # the cases this part leaves for commit 2 are the list's commit 2 cases (pre-wiring) or none.
  $list = $cases | Where-Object { $_.marker -eq 'a45-list' } | Select-Object -First 1
  $listOk = $false
  $leftC2 = 'unknown'
  if ($list) {
    $listOk = ([int]$list.all -eq $completeCount) -and ([int]$list.pre -eq $preCount) -and
      ([int]$list.isf -eq $isfCount) -and ([int]$list.alias -eq $aliasCount) -and
      (([int]$list.isf + [int]$list.alias) -eq [int]$list.commit2) -and
      (([int]$list.pre + [int]$list.isf + [int]$list.alias) -eq [int]$list.all) -and
      ((($Part -eq 'pre-wiring') -and ([int]$list.pre -eq $expected)) -or (($Part -eq 'complete') -and ([int]$list.all -eq $expected)))
    $leftC2 = if ($Part -eq 'pre-wiring') { [int]$list.commit2 } else { 0 }
  }
  $countOk = ($ran -eq ($expected - $named.Count)) -and ($other -eq 0) -and $listOk
  if (-not $countOk) { $countBad = $true }
  Emit "COUNT|part=$Part|expected=$expected|pre=$preCount|isf=$isfCount|alias=$aliasCount|complete=$completeCount|namedSkips=$($named.Count)|otherSkips=$other|ran=$ran|leftForCommit2=$leftC2|list=$(if ($list) { "$($list.all)/$($list.pre)/$($list.commit2) (isf $($list.isf), alias $($list.alias))" } else { 'missing' })|$(if ($countOk) { 'ok' } else { 'MISMATCH' })"
  foreach ($k in ($skips | Where-Object { $named -notcontains $_ })) { Emit "SKIP|$($k.id)|NOT ALLOWED|$($k.reason)|$($k.title)" }
}
$positives = if ($Part -eq 'integration') { @('192.0.2.250') } else { @('192.0.2.200', '192.0.2.250', '192.0.2.251') }
foreach ($a in $positives) {
  $seen = @()
  if ($tcp.ContainsKey($a)) { $seen += "tcp=$($tcp[$a])" }
  if ($etw.ContainsKey($a)) { $seen += "etw30203=$($etw[$a])" }
  if ($conn.ContainsKey($a)) { $seen += "conn30803=$($conn[$a])" }
  $ok = ($tcp[$a] -match 'SynSent') -and $etw.ContainsKey($a)
  if (-not $ok) { $void = $true }
  Emit "POSITIVE|$a|$(if ($ok) { 'contact seen' } else { 'NO CONTACT: run void' })|$($seen -join ' ')"
}
$j3Seen = @($loop | Where-Object { $_.owner -eq 'pc-j3' })
if ($pcJ3Start) { Emit "POSITIVE|loopback (J3 control)|$($j3Seen.Count) sighting(s) owned|$(($j3Seen | ForEach-Object { "$($_.address):$($_.state)" }) -join ' ')" }
# Addresses with contact that no case or control owns (an unexplained contact is red).
$owned = @($cases | ForEach-Object { $_.address } | Where-Object { $_ }) + @('192.0.2.200', '192.0.2.250', '192.0.2.251', '203.0.113.250')
foreach ($a in (@($tcp.Keys) + @($etw.Keys) + @($conn.Keys) | Sort-Object -Unique)) {
  if ($owned -notcontains $a) { $red++; Emit "UNOWNED|$a|tcp=$($tcp[$a])|etw30203=$($etw[$a])|conn30803=$($conn[$a])" }
}
foreach ($s in ($loop | Where-Object { -not $_.owner })) { $red++; Emit "UNOWNED|$($s.address)|tcp=$($s.state)|at=$($s.at.ToString('o'))" }
$left = @(Get-Process -Name Code, node -ErrorAction SilentlyContinue | ForEach-Object { "$($_.Name):$($_.Id)" })
$fixtures = @(Get-ChildItem -LiteralPath 'C:\mp work' -Filter 'w010-*' -Force -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName })
Emit "SUMMARY|$tag|vitestExit=$exit|cases=$ran|contactCases=$red|failedCases=$failedCases|countBad=$countBad|void=$void|smbAfter=[$($smbAfter -join ',')]|processesLeft=[$($left -join ',')]|fixturesLeft=[$($fixtures -join ',')]|seconds=$([int]($t1 - $t0).TotalSeconds)"
($plain -split "`n") | Select-String -Pattern 'Tests\s+\d+|Test Files|\d+ (passing|pending|failing)' | ForEach-Object { Emit "VITEST|$($_.Line.Trim())" }
if ($void) { exit 4 }
if ($red -gt 0 -or $failedCases -gt 0 -or $countBad -or $exit -ne 0) { exit 1 }
exit 0
