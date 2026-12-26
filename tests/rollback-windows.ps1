# Only replace disposable files, using the production PowerShell updater.
$ErrorActionPreference = 'Stop'
if ($env:RUNNER_ENVIRONMENT -ne 'github-hosted') { throw 'Requires an isolated runner' }
$work = Join-Path $env:RUNNER_TEMP ([guid]::NewGuid().ToString())
New-Item -ItemType Directory -Path $work | Out-Null
$env:SM_SRC = Join-Path $work 'new.exe'
$env:SM_DST = Join-Path $work 'previous.exe'
$env:SM_VERSION = (Get-Content -Raw 'package.json' | ConvertFrom-Json).version
$env:SM_OLD_PID = '999999'
$env:SM_RECEIPT = Join-Path $work 'receipt'
$env:SM_TOKEN = [guid]::NewGuid().ToString()
$source = @'
using System;
using System.IO;
class SmokeApp {
  static void Main(string[] args) {
    string receipt = Environment.GetEnvironmentVariable("SM_RECEIPT");
    if (args.Length == 0) File.WriteAllText(receipt + ".restored", "restored");
    if (Environment.GetEnvironmentVariable("MODE") == "success") {
      File.WriteAllText(receipt, Environment.GetEnvironmentVariable("SM_VERSION"));
      System.Threading.Thread.Sleep(900);
    }
  }
}
'@
Add-Type -TypeDefinition $source -OutputAssembly $env:SM_SRC -OutputType WindowsApplication
Copy-Item $env:SM_SRC $env:SM_DST
[IO.File]::AppendAllText($env:SM_DST,'previous')
$original = (Get-FileHash $env:SM_DST).Hash
$env:MODE = 'failure'
powershell.exe -NoProfile -NonInteractive -File src-tauri/src/update-portable.ps1
if ($LASTEXITCODE -ne 1) { throw 'Expected early exit' }
Start-Sleep -Seconds 2
if ((Get-FileHash $env:SM_DST).Hash -ne $original -or !(Test-Path "$env:SM_RECEIPT.restored")) { throw 'Original application was not restored' }
Write-Output 'Restored original portable application after early exit'
$env:MODE = 'success'
powershell.exe -NoProfile -NonInteractive -File src-tauri/src/update-portable.ps1
if ($LASTEXITCODE -ne 0 -or (Get-FileHash $env:SM_DST).Hash -ne (Get-FileHash $env:SM_SRC).Hash) { throw 'Replacement failed' }
Write-Output 'Portable replacement and readiness confirmation OK'
