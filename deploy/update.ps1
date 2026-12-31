# PassVaultAiO web - gets the newest package from GitHub.
# The scheduled task PassVaultAiO-Update runs this every few minutes. By hand:
#   powershell -ExecutionPolicy Bypass -File C:\PassVaultAiO\app\deploy\update.ps1
#
# New package -> its own tests -> swap -> health check. When a step fails the
# previous version keeps running (or comes back) and logs\update.log says why.
# The folder data (people, tokens) is never touched.
param(
  [string]$Root = 'C:\PassVaultAiO',
  [string]$Branch = 'web',
  [int]$Port = 8095,
  [string]$WebTask = 'PassVaultAiO-Web',
  [switch]$Force,
  [switch]$NoTask   # trial without administrator rights: a plain process instead of the scheduled task
)

$ErrorActionPreference = 'Stop'
$repo = Join-Path $Root 'repo'
$app  = Join-Path $Root 'app'
$prev = Join-Path $Root 'app.previous'
$logs = Join-Path $Root 'logs'
New-Item -ItemType Directory -Force -Path $app, $logs | Out-Null
$log = Join-Path $logs 'update.log'

function Write-Log([string]$msg) {
  $line = '{0}  {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $msg
  Add-Content -Path $log -Value $line -Encoding UTF8
  Write-Output $line
}

function Find-Exe([string]$name, [string]$fallback) {
  $cmd = Get-Command $name -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($cmd) { return $cmd.Source }
  if (Test-Path $fallback) { return $fallback }
  throw "Không tìm thấy $name. Hãy chạy lại install.ps1."
}

# Exit code and output of a program, without its stderr stopping the script
function Invoke-Tool([string]$exe, [string[]]$arguments) {
  $old = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  try { $out = & $exe @arguments 2>&1 | ForEach-Object { "$_" } | Out-String } finally { $ErrorActionPreference = $old }
  return @{ Code = $LASTEXITCODE; Out = $out.Trim() }
}

function Copy-Tree([string]$from, [string]$to) {
  $null = & robocopy $from $to /MIR /XD .git /NFL /NDL /NJH /NJS /NP /R:3 /W:1
  if ($LASTEXITCODE -ge 8) { throw "Không chép được $from (robocopy mã $LASTEXITCODE)" }
}

$pidFile = Join-Path $Root 'web.pid'
function Stop-Web {
  if ($NoTask) {
    if (Test-Path $pidFile) {
      $p = Get-Process -Id ([int](Get-Content $pidFile)) -ErrorAction SilentlyContinue
      if ($p -and $p.ProcessName -eq 'node') { $p | Stop-Process -Force; $p.WaitForExit(5000) | Out-Null }
      Remove-Item $pidFile
    }
  } elseif (Get-ScheduledTask -TaskName $WebTask -ErrorAction SilentlyContinue) {
    Stop-ScheduledTask -TaskName $WebTask
    Start-Sleep -Seconds 1
  }
}

function Start-Web {
  if ($NoTask) {
    $p = Start-Process -FilePath $node -WindowStyle Hidden -PassThru -ArgumentList @(
      "`"$app\server\server.mjs`"", '--config', "`"$Root\data\config.json`"", '--web', "`"$app\web`"", '--port', $Port, '--log', "`"$logs\web.log`"")
    Set-Content -Path $pidFile -Value $p.Id -Encoding ASCII
  } else {
    Start-ScheduledTask -TaskName $WebTask
  }
}

# Never two updates at once
try { $lock = [System.IO.File]::Open((Join-Path $Root 'update.lock'), 'OpenOrCreate', 'ReadWrite', 'None') }
catch { exit 0 }

try {
  $git  = Find-Exe 'git'  'C:\Program Files\Git\cmd\git.exe'
  $node = Find-Exe 'node' 'C:\Program Files\nodejs\node.exe'
  # SYSTEM works in a folder that an administrator created
  $inRepo = @('-c', 'safe.directory=*', '-C', $repo)

  $r = Invoke-Tool $git ($inRepo + @('fetch', '--quiet', '--depth', '1', 'origin', $Branch))
  if ($r.Code -ne 0) { Write-Log "Không kết nối được GitHub (sẽ thử lại sau): $($r.Out)"; exit 1 }
  $new = (Invoke-Tool $git ($inRepo + @('rev-parse', 'FETCH_HEAD'))).Out

  $deployedFile = Join-Path $Root 'deployed.txt'
  $deployed = if (Test-Path $deployedFile) { (Get-Content $deployedFile -Raw).Trim() } else { '' }
  # Up to date, or this very version already failed
  if (-not $Force -and ($deployed -eq $new -or $deployed -eq "FAILED:$new")) { exit 0 }

  $r = Invoke-Tool $git ($inRepo + @('reset', '--hard', '--quiet', $new))
  if ($r.Code -ne 0) { Write-Log "LỖI git reset: $($r.Out)"; exit 1 }
  $version = (Get-Content (Join-Path $repo 'VERSION') -Raw).Trim()
  Write-Log "Có bản mới: $version"

  function Stop-Failed([string]$why) {
    Write-Log $why
    Set-Content -Path $deployedFile -Value "FAILED:$new" -Encoding ASCII
    exit 1
  }

  # 1) The package's own tests, before anything changes
  $tests = @(Get-ChildItem (Join-Path $repo 'server') -Filter '*.test.mjs' | ForEach-Object { $_.FullName })
  $r = Invoke-Tool $node (@('--test') + $tests)
  if ($tests.Count -eq 0 -or $r.Code -ne 0) { Stop-Failed "KIỂM TRA KHÔNG ĐẠT, giữ bản cũ.`r`n$($r.Out)" }
  foreach ($f in Get-ChildItem (Join-Path $repo 'deploy') -Filter '*.ps1') {
    $bad = $null
    [void][System.Management.Automation.Language.Parser]::ParseFile($f.FullName, [ref]$null, [ref]$bad)
    if ($bad) { Stop-Failed "KIỂM TRA KHÔNG ĐẠT, giữ bản cũ: $($f.Name) có lỗi cú pháp." }
  }

  # 2) Swap: the page is away for a few seconds
  $hadApp = Test-Path (Join-Path $app 'server\server.mjs')
  $hasWeb = $NoTask -or [bool](Get-ScheduledTask -TaskName $WebTask -ErrorAction SilentlyContinue)
  if ($hadApp) { Copy-Tree $app $prev }
  Stop-Web
  $ok = $true; $why = ''
  try {
    Copy-Tree $repo $app
    if ($hasWeb) {
      Start-Web
      $r = Invoke-Tool $node @((Join-Path $repo 'server\health.mjs'), '--port', "$Port")
      $ok = $r.Code -eq 0; $why = $r.Out
    }
  } catch { $ok = $false; $why = $_.Exception.Message }

  if (-not $ok) {
    # 3) Back to the version that worked
    Stop-Web
    if ($hadApp) {
      Copy-Tree $prev $app
      if ($hasWeb) { Start-Web }
      Stop-Failed "BẢN MỚI KHÔNG CHẠY, đã quay lại bản cũ: $why"
    }
    Stop-Failed "BẢN ĐẦU TIÊN KHÔNG CHẠY: $why"
  }

  Set-Content -Path $deployedFile -Value $new -Encoding ASCII
  Write-Log "ĐÃ CẬP NHẬT: $version"
}
catch {
  Write-Log "LỖI: $($_.Exception.Message)"
  exit 1
}
finally {
  $lock.Close()
}
