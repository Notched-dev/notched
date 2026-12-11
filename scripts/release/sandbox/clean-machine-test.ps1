# Notched clean-machine install test. Runs inside Windows Sandbox (a fresh Windows with no Node, no Claude Code, no
# repository), started by the .wsb file that make-wsb.mjs writes. Everything it learns goes to C:\notched-test\results;
# the sandbox and everything installed in it is thrown away when its window closes.
#
# Phases, each logged with what was run and what came back:
#   1. No Node: install silently, then see what `notched` and Desktop do.
#   2. With Node (the host's Node folder, mapped read-only): doctor, the install preview, install --yes, the hook on a
#      prompt and a stop in a sample project with no key, Desktop again.
#   3. Uninstall: install --remove --yes, then the uninstaller; check PATH and the program folder.
# The sandbox has networking turned off, so anything that needs the network shows up as a failure here.

$ErrorActionPreference = "Continue"
$root = "C:\notched-test"
$results = Join-Path $root "results"
$log = Join-Path $results "log.txt"
$summary = New-Object System.Collections.Generic.List[string]
New-Item -ItemType Directory -Force $results | Out-Null
Set-Content -Path $log -Value "Notched clean-machine test, $(Get-Date -Format o)`r`n" -Encoding utf8

function Write-Log([string]$text) { Add-Content -Path $log -Value $text -Encoding utf8 }

function Add-Result([string]$name, [bool]$ok, [string]$detail) {
  $line = "{0}  {1}  {2}" -f ($(if ($ok) { "PASS" } else { "FAIL" })), $name, $detail
  $summary.Add($line)
  Write-Log "== $line"
}

# Runs a command line through cmd (as a user typing it would), logs it, and returns exit code and output.
function Invoke-Logged([string]$label, [string]$commandLine, [string]$workDir = $env:USERPROFILE, [string]$stdin = $null) {
  Write-Log "`r`n--- $label`r`n> $commandLine   (in $workDir)"
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = "cmd.exe"
  $psi.Arguments = "/d /s /c `"$commandLine`""
  $psi.WorkingDirectory = $workDir
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.RedirectStandardInput = $true
  $process = [System.Diagnostics.Process]::Start($psi)
  if ($stdin) { $process.StandardInput.Write($stdin) }
  $process.StandardInput.Close()
  $stdoutTask = $process.StandardOutput.ReadToEndAsync()
  $stderrTask = $process.StandardError.ReadToEndAsync()
  if (-not $process.WaitForExit(180000)) { $process.Kill(); Write-Log "(killed after 180 s)" }
  $out = $stdoutTask.Result + $stderrTask.Result
  Write-Log $out.TrimEnd()
  Write-Log "(exit $($process.ExitCode))"
  return @{ Code = $process.ExitCode; Out = $out }
}

# PATH as a new terminal would see it: machine plus user, read from the registry.
function Update-SessionPath([string]$extra = "") {
  $machine = [Environment]::GetEnvironmentVariable("Path", "Machine")
  $user = [Environment]::GetEnvironmentVariable("Path", "User")
  $env:Path = (@($machine, $user, $extra) | Where-Object { $_ }) -join ";"
}

function Test-Desktop([string]$label) {
  $exe = Join-Path $env:LOCALAPPDATA "Programs\Notched\apps\desktop\Notched Desktop-win32-x64\Notched Desktop.exe"
  if (-not (Test-Path $exe)) { Add-Result "$label desktop-exe" $false "not found: $exe"; return }
  $process = Start-Process -FilePath $exe -PassThru
  Start-Sleep -Seconds 20
  $alive = -not $process.HasExited
  $ids = @(Get-Process -Name "Notched Desktop" -ErrorAction SilentlyContinue | ForEach-Object { $_.Id })
  $ports = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { $ids -contains $_.OwningProcess } | ForEach-Object { $_.LocalPort })
  $page = "no listening port"
  foreach ($port in $ports) {
    try {
      $response = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$port/" -TimeoutSec 10
      $page = "GET / on $port -> $($response.StatusCode), $($response.Content.Length) bytes"
      break
    } catch { $page = "GET / on $port failed: $($_.Exception.Message)" }
  }
  Add-Result "$label desktop" ($alive -and $page -like "*-> 200*") "process alive after 20 s: $alive; $page"
  Get-Process -Name "Notched Desktop" -ErrorAction SilentlyContinue | Stop-Process -Force
}

$installer = Get-ChildItem (Join-Path $root "installer") -Filter "Notched-Setup-*.exe" | Select-Object -First 1
if (-not $installer) { Add-Result "installer" $false "no Notched-Setup-*.exe in $root\installer"; Set-Content (Join-Path $results "summary.txt") $summary; exit 1 }
Write-Log "Installer: $($installer.Name)"
Write-Log "Windows: $([Environment]::OSVersion.VersionString); user: $env:USERNAME"
$nodeBefore = Get-Command node -ErrorAction SilentlyContinue
Add-Result "clean-start" ($null -eq $nodeBefore) "node on PATH before the test: $(if ($nodeBefore) { $nodeBefore.Source } else { 'none' })"

# ---------- Phase 1: no Node ----------
$userPathBefore = [Environment]::GetEnvironmentVariable("Path", "User")
Write-Log "User PATH before install: [$userPathBefore]"
$installLog = Join-Path $results "installer-log.txt"
$setup = Start-Process -FilePath $installer.FullName -ArgumentList "/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART", "/LOG=`"$installLog`"" -PassThru
# A silent install must finish on its own: a dialog it waits on (as a plain MsgBox did) is a failure, not a pause.
$finished = $setup.WaitForExit(300000)
if (-not $finished) { Get-Process -Name "Notched-Setup*", "*.tmp" -ErrorAction SilentlyContinue | Stop-Process -Force }
$app = Join-Path $env:LOCALAPPDATA "Programs\Notched"
$userPathAfter = [Environment]::GetEnvironmentVariable("Path", "User")
Add-Result "install-silent" $finished "finished within 5 minutes without anyone clicking: $finished"
Add-Result "install" ($finished -and $setup.ExitCode -eq 0 -and (Test-Path "$app\bin\notched.cmd")) "exit $(if ($finished) { $setup.ExitCode } else { 'none, killed' }); notched.cmd present: $(Test-Path "$app\bin\notched.cmd")"
Add-Result "install-path" ($userPathAfter -like "*$app\bin*") "user PATH after install: [$userPathAfter]"
$startMenu = Join-Path ([Environment]::GetFolderPath("Programs")) "Notched.lnk"
Add-Result "start-menu" (Test-Path $startMenu) $startMenu

Update-SessionPath
$noNode = Invoke-Logged "notched doctor without Node" "notched doctor"
Add-Result "no-node-message" ($noNode.Code -ne 0 -and $noNode.Out -match "Node\.js") "exit $($noNode.Code); says what is missing: $($noNode.Out -match 'Node\.js'); first line: $(($noNode.Out -split "`n")[0].Trim())"
Test-Desktop "no-node"

# ---------- Phase 2: with Node ----------
$nodeDir = Join-Path $root "node"
Update-SessionPath $nodeDir
$version = Invoke-Logged "node version" "node --version"
Add-Result "node-mapped" ($version.Code -eq 0) $version.Out.Trim()

$project = Join-Path $env:USERPROFILE "sample-project"
New-Item -ItemType Directory -Force $project | Out-Null
Set-Content -Path (Join-Path $project "package.json") -Value '{ "name": "sample-project", "version": "1.0.0", "scripts": { "test": "node -e \"process.exit(0)\"" } }' -Encoding ascii
& git --version 2>$null | Out-Null
Write-Log "git available: $($LASTEXITCODE -eq 0)"

$bare = Invoke-Logged "notched with no arguments" "notched" $project
Add-Result "command-list" ($bare.Out -match "doctor") "exit $($bare.Code)"
$doctor = Invoke-Logged "notched doctor (before install)" "notched doctor" $project
Add-Result "doctor" ($doctor.Code -eq 0 -or $doctor.Out.Length -gt 0) "exit $($doctor.Code)"
$preview = Invoke-Logged "notched install (preview)" "notched install" $project
$claudeSettings = Join-Path $env:USERPROFILE ".claude\settings.json"
Add-Result "install-preview-writes-nothing" (-not (Test-Path $claudeSettings) -and -not (Test-Path (Join-Path $env:USERPROFILE ".notched\hook"))) "exit $($preview.Code)"
$apply = Invoke-Logged "notched install --yes" "notched install --yes" $project
$hookFile = Join-Path $env:USERPROFILE ".notched\hook\notched-hook.mjs"
Add-Result "install-yes" ($apply.Code -eq 0 -and (Test-Path $hookFile) -and (Test-Path $claudeSettings)) "exit $($apply.Code); hook copied: $(Test-Path $hookFile); Claude settings written: $(Test-Path $claudeSettings)"
if (Test-Path $claudeSettings) { Write-Log "`r`n--- settings.json after install`r`n$(Get-Content $claudeSettings -Raw)" }
$doctorAfter = Invoke-Logged "notched doctor (after install)" "notched doctor" $project
Add-Result "doctor-after-install" ($doctorAfter.Code -eq 0) "exit $($doctorAfter.Code)"

# The hook as Claude Code would call it, with no key anywhere.
$session = "sandbox-session"
$prompt = @{ session_id = $session; hook_event_name = "UserPromptSubmit"; cwd = $project; prompt = "Add a README that explains the test script." } | ConvertTo-Json -Compress
$promptRun = Invoke-Logged "hook: UserPromptSubmit, no key" "node `"$hookFile`" --machine" $project $prompt
Add-Result "hook-prompt-no-key" ($promptRun.Code -eq 0) "exit $($promptRun.Code)"
$readme = Join-Path $project "README.md"
Set-Content -Path $readme -Value "Run npm test." -Encoding ascii
# The sandbox has no git, so the hook learns of the edit only from the tool call, as Claude Code reports it.
$write = @{ session_id = $session; hook_event_name = "PostToolUse"; cwd = $project; tool_name = "Write"; tool_input = @{ file_path = $readme; content = "Run npm test." }; tool_response = @{ filePath = $readme; success = $true } } | ConvertTo-Json -Compress -Depth 4
$writeRun = Invoke-Logged "hook: PostToolUse Write" "node `"$hookFile`" --machine" $project $write
Add-Result "hook-tool-call" ($writeRun.Code -eq 0) "exit $($writeRun.Code)"
$stop = @{ session_id = $session; hook_event_name = "Stop"; cwd = $project; stop_hook_active = $false } | ConvertTo-Json -Compress
$stopRun = Invoke-Logged "hook: Stop, no key" "node `"$hookFile`" --machine" $project $stop
Add-Result "hook-stop-no-key" ($stopRun.Code -eq 0 -or $stopRun.Code -eq 2) "exit $($stopRun.Code)"
$receipts = @(Get-ChildItem -Recurse -Filter "*.receipt.json" -Path (Join-Path $project ".notched") -ErrorAction SilentlyContinue)
Add-Result "receipt-written" ($receipts.Count -gt 0) "$($receipts.Count) receipt(s)"
if ($receipts.Count -gt 0) {
  Copy-Item $receipts[0].FullName (Join-Path $results "sample.receipt.json")
  # The gate ran the project's own check (npm run test, which exits 0) on a machine that only has Node and npm.
  $receiptText = Get-Content $receipts[0].FullName -Raw
  $verdict = if ($receiptText -match '"verdict":\s*"(\w+)"') { $Matches[1] } else { "none" }
  Add-Result "gate-ran-checks" ($receipts[0].Name -notmatch "not-checked" -and $verdict -eq "PASS") "receipt $($receipts[0].Name), verdict $verdict"
  $verify = Invoke-Logged "notched receipt verify" "notched receipt verify --input `"$($receipts[0].FullName)`"" $project
  Add-Result "receipt-verify" ($verify.Code -eq 0) "exit $($verify.Code)"
}
Test-Desktop "with-node"

# ---------- Phase 3: uninstall ----------
$remove = Invoke-Logged "notched install --remove --yes" "notched install --remove --yes" $project
$settingsText = if (Test-Path $claudeSettings) { Get-Content $claudeSettings -Raw } else { "" }
Add-Result "remove-hooks" ($remove.Code -eq 0 -and $settingsText -notmatch "notched-hook") "exit $($remove.Code)"
$uninstaller = Get-ChildItem $app -Filter "unins*.exe" | Select-Object -First 1
if ($uninstaller) {
  # The uninstaller copies itself to a temporary file and exits; the copy does the work. Wait for the program folder's
  # command to go (or 2 minutes), not for the first process.
  $un = Start-Process -FilePath $uninstaller.FullName -ArgumentList "/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART" -PassThru
  $un.WaitForExit(120000) | Out-Null
  for ($i = 0; $i -lt 60 -and (Test-Path "$app\bin\notched.cmd"); $i++) { Start-Sleep -Seconds 2 }
  Start-Sleep -Seconds 3
  $userPathFinal = [Environment]::GetEnvironmentVariable("Path", "User")
  Add-Result "uninstall" ($un.ExitCode -eq 0 -and -not (Test-Path "$app\bin\notched.cmd")) "exit $($un.ExitCode); program folder left: $(Test-Path $app)"
  Add-Result "uninstall-path" ($userPathFinal -eq $userPathBefore) "user PATH after uninstall: [$userPathFinal]"
  Add-Result "user-data-kept" (Test-Path (Join-Path $env:USERPROFILE ".notched")) "~/.notched kept on purpose"
} else {
  Add-Result "uninstall" $false "no unins*.exe in $app"
}

Set-Content -Path (Join-Path $results "summary.txt") -Value $summary -Encoding utf8
Write-Log "`r`nDone $(Get-Date -Format o)"
Set-Content -Path (Join-Path $results "done.txt") -Value "done" -Encoding ascii
