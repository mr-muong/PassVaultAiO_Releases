# PassVaultAiO web - installs ONCE on the Windows 10/11 computer that hosts it.
# Open PowerShell with "Run as administrator", then:
#
#   Set-ExecutionPolicy -Scope Process Bypass -Force
#   .\install.ps1
#
# Running it again is safe: people, tokens and Cloudflare settings are kept.
# The page only answers on this computer (127.0.0.1) until a Cloudflare Tunnel
# route and an Access application lead to it.
param(
  [string]$RepoUrl = 'https://github.com/mr-muong/PassVaultAiO_Releases.git',
  [string]$Branch = 'web',
  [string]$Root = 'C:\PassVaultAiO',
  [int]$Port = 8095,
  [int]$EveryMinutes = 5,
  [switch]$NoTask   # trial without administrator rights: no tasks, no folder rights, no questions
)

$ErrorActionPreference = 'Stop'
function Step([string]$m) { Write-Host "`n==> $m" -ForegroundColor Cyan }
function Ok([string]$m)   { Write-Host "    OK  $m" -ForegroundColor Green }
function Warn([string]$m) { Write-Host "    !!  $m" -ForegroundColor Yellow }

$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin -and -not $NoTask) { throw 'Hãy mở PowerShell bằng "Run as administrator" rồi chạy lại.' }

function Find-Exe([string]$name, [string]$fallback, [string]$wingetId) {
  foreach ($try in 1, 2) {
    $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
    $cmd = Get-Command $name -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($cmd) { return $cmd.Source }
    if (Test-Path $fallback) { return $fallback }
    if ($try -eq 1) {
      if (-not (Get-Command winget -ErrorAction SilentlyContinue)) { throw "Thiếu $name và máy chưa có winget. Hãy tự cài $wingetId rồi chạy lại." }
      Write-Host "    Đang cài $wingetId ..."
      & winget install --id $wingetId -e --scope machine --silent --accept-package-agreements --accept-source-agreements | Out-Host
    }
  }
  throw "Cài $wingetId chưa thành công. Hãy cài tay rồi chạy lại."
}

function Set-FolderRights([string]$folder, [string[]]$grants) {
  & icacls $folder /inheritance:r /grant:r $grants | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "Không đặt được quyền cho $folder" }
}

Step '1/6  Git và Node.js'
$git  = Find-Exe 'git'  'C:\Program Files\Git\cmd\git.exe'  'Git.Git'
$node = Find-Exe 'node' 'C:\Program Files\nodejs\node.exe' 'OpenJS.NodeJS.LTS'
$major = [int](& $node -p 'process.versions.node.split(String.fromCharCode(46))[0]')
if ($major -lt 20) { throw "Node.js $major quá cũ, cần bản 20 trở lên. Hãy cập nhật Node.js rồi chạy lại." }
Ok "Git và Node.js $major"

Step "2/6  Thư mục $Root"
New-Item -ItemType Directory -Force -Path $Root, "$Root\data", "$Root\logs", "$Root\app" | Out-Null
if (-not $NoTask) {
  # The web server runs as LOCAL SERVICE (S-1-5-19), which has few rights: it
  # reads the app and the settings, and writes only its log. Nobody but
  # administrators may change what runs here or read the tokens.
  $sys = '*S-1-5-18:(OI)(CI)F'; $adm = '*S-1-5-32-544:(OI)(CI)F'
  Set-FolderRights $Root @($sys, $adm, '*S-1-5-19:(OI)(CI)RX')
  Set-FolderRights "$Root\data" @($sys, $adm, '*S-1-5-19:(OI)(CI)R')
  Set-FolderRights "$Root\logs" @($sys, $adm, '*S-1-5-19:(OI)(CI)M')
}
$config = "$Root\data\config.json"
if (Test-Path $config) { Ok 'giữ nguyên email và token đã có' }
else {
  [System.IO.File]::WriteAllText($config, "{ `"users`": [] }`n", (New-Object System.Text.UTF8Encoding($false)))
  Ok 'đã tạo file cài đặt trống'
}

Step '3/6  Tải bản web'
$repo = Join-Path $Root 'repo'
$ErrorActionPreference = 'Continue'   # git reports progress on stderr
if (Test-Path (Join-Path $repo '.git')) { & $git -c safe.directory=* -C $repo remote set-url origin $RepoUrl }
else { & $git clone --quiet --depth 1 --branch $Branch $RepoUrl $repo }
$code = $LASTEXITCODE
$ErrorActionPreference = 'Stop'
if ($code -ne 0) { throw "Không tải được nhánh $Branch từ $RepoUrl" }
Ok $repo

Step '4/6  Tác vụ chạy trang web khi bật máy'
if ($NoTask) { Warn 'chạy thử: không tạo tác vụ' }
else {
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
                -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
  $service = New-ScheduledTaskPrincipal -UserId 'S-1-5-19' -LogonType ServiceAccount
  $action = New-ScheduledTaskAction -Execute $node -WorkingDirectory "$Root\app" `
              -Argument "`"$Root\app\server\server.mjs`" --config `"$config`" --web `"$Root\app\web`" --port $Port --log `"$Root\logs\web.log`""
  Register-ScheduledTask -TaskName 'PassVaultAiO-Web' -Action $action -Trigger (New-ScheduledTaskTrigger -AtStartup) `
    -Settings $settings -Principal $service -Description 'PassVaultAiO - trang web (chỉ nghe trên máy này)' -Force | Out-Null
  Ok 'PassVaultAiO-Web'
}

Step '5/6  Kiểm tra và chạy bản đầu tiên'
$update = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "$repo\deploy\update.ps1", '-Root', $Root, '-Branch', $Branch, '-Port', $Port, '-Force')
if ($NoTask) { $update += '-NoTask' }
& powershell.exe $update | Out-Host
if ($LASTEXITCODE -ne 0) { throw "Bản web chưa chạy được. Xem $Root\logs\update.log và $Root\logs\web.log" }
Ok "đang chạy ở http://localhost:$Port"

Step "6/6  Tác vụ tự cập nhật (mỗi $EveryMinutes phút)"
if ($NoTask) { Warn 'chạy thử: không tạo tác vụ' }
else {
  $action = New-ScheduledTaskAction -Execute 'powershell.exe' `
              -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$Root\app\deploy\update.ps1`" -Root `"$Root`" -Branch $Branch -Port $Port"
  $every = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes $EveryMinutes)
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
                -ExecutionTimeLimit (New-TimeSpan -Minutes 10) -MultipleInstances IgnoreNew
  $system = New-ScheduledTaskPrincipal -UserId 'S-1-5-18' -LogonType ServiceAccount -RunLevel Highest
  Register-ScheduledTask -TaskName 'PassVaultAiO-Update' -Action $action -Trigger @($every, (New-ScheduledTaskTrigger -AtStartup)) `
    -Settings $settings -Principal $system -Description 'PassVaultAiO - tự cập nhật từ GitHub' -Force | Out-Null
  Ok 'PassVaultAiO-Update'
}

$accounts = "$Root\app\server\accounts.mjs"
if (-not $NoTask -and -not (Get-Content $config -Raw | ConvertFrom-Json).users) {
  if ((Read-Host "`nThêm email và kho GitHub ngay bây giờ? (c/k)") -match '^[cyCY]') { & $node $accounts add }
}
Write-Host "`nXONG." -ForegroundColor Green
Write-Host "Thêm người dùng:      node $accounts add"
Write-Host "Cài đặt Cloudflare:   node $accounts cloudflare"
Write-Host "Nhật ký:              $Root\logs"
