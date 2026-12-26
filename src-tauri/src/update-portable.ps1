$ErrorActionPreference = 'Stop'
$dst = $env:SM_DST
$stage = "$dst.$env:SM_TOKEN.new"
$backup = "$dst.$env:SM_TOKEN.bak"
$log = "$dst.update.log"
$step = 'wait'
try {
    Wait-Process -Id ([int]$env:SM_OLD_PID) -Timeout 15 -ErrorAction SilentlyContinue
    $step = 'copy'
    [IO.File]::Copy($env:SM_SRC, $stage)
    $step = 'replace'
    for ($i=0; $i -lt 24; $i++) {
        try {
            [IO.File]::Replace($stage, $dst, $backup)
            break
        } catch {
            if ($i -eq 23) { throw }
            Start-Sleep -Milliseconds 250
        }
    }
    $step = 'launch'
    $child = Start-Process -FilePath $dst -ArgumentList "--sm-update=$env:SM_TOKEN" -PassThru
    for ($i=0; $i -lt 150; $i++) {
        if ((Test-Path -LiteralPath $env:SM_RECEIPT) -and ([IO.File]::ReadAllText($env:SM_RECEIPT) -eq $env:SM_VERSION)) {
            [IO.File]::Delete($backup)
            [IO.File]::Delete($env:SM_RECEIPT)
            exit 0
        }
        if ($child.HasExited) { throw 'Application exited before ready' }
        Start-Sleep -Milliseconds 200
    }
    $step = 'timeout'
    throw 'Backup retained'
} catch {
    "Update $env:SM_VERSION failed at $step. $_" | Out-File -FilePath $log -ErrorAction SilentlyContinue
    if ($step -eq 'launch' -and (!$child -or $child.HasExited) -and [IO.File]::Exists($backup)) {
        # Windows PowerShell can coerce a null string argument to an empty path.
        # Use the now-vacant staging path for the failed executable.
        [IO.File]::Replace($backup, $dst, $stage)
        Start-Process -FilePath $dst
    }
    Start-Process -FilePath explorer.exe -ArgumentList (Split-Path $env:SM_SRC)
    exit 1
} finally {
    if ([IO.File]::Exists($stage)) { [IO.File]::Delete($stage) }
}
