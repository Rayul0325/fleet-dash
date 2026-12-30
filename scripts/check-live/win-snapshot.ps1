# Read-only snapshot of a Windows PC for the live check: what is in the user's temp folder and profile
# root, what is in PowerShell's own cache folder, and which powershell processes exist.
# Sent over the SSH session's standard input by scripts/check-live (never stored on the device, writes
# nothing). PURE ASCII on purpose (the SSH input code page is Korean); the JSON it prints is ASCII too.
#
# __SINCE_MS__ is replaced by the sender with a number: entries created or modified at or after that
# time (device clock, ms since 1970) are listed by name in `recent`. 0 lists nothing special.

$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'
$sinceMs = [int64]__SINCE_MS__
$epoch = New-Object DateTime 1970,1,1,0,0,0,([DateTimeKind]::Utc)
$sinceTicks = $epoch.AddMilliseconds($sinceMs).Ticks

function Ms($d) {
    if ($d -eq $null) { return $null }
    return [int64](($d.ToUniversalTime() - $epoch).TotalMilliseconds)
}

# Top level of a folder: name, is-folder, modified, created.
function TopLevel($path) {
    $list = New-Object System.Collections.ArrayList
    foreach ($x in (Get-ChildItem -LiteralPath $path -Force)) {
        [void]$list.Add(@{ n = [string]$x.Name; d = [bool]$x.PSIsContainer; m = (Ms $x.LastWriteTimeUtc); c = (Ms $x.CreationTimeUtc) })
    }
    return ,$list
}

# Everything under the user's temp folder: file count, newest modification, and (when a since-time was
# given) the names of files created or modified since then.
$tempFiles = 0
$newestTicks = [int64]0
$capped = $false
$recent = New-Object System.Collections.ArrayList
$tempPath = $env:TEMP
foreach ($f in (Get-ChildItem -LiteralPath $tempPath -Recurse -Force -File)) {
    $tempFiles++
    $t = $f.LastWriteTimeUtc.Ticks
    if ($t -gt $newestTicks) { $newestTicks = $t }
    if ($sinceMs -gt 0 -and ($t -ge $sinceTicks -or $f.CreationTimeUtc.Ticks -ge $sinceTicks)) {
        if ($recent.Count -lt 60) { [void]$recent.Add($f.FullName.Substring($tempPath.Length)) }
    }
    if ($tempFiles -ge 300000) { $capped = $true; break }
}
$newestMs = $null
if ($newestTicks -gt 0) { $newestMs = [int64](([DateTime]::new($newestTicks, [DateTimeKind]::Utc) - $epoch).TotalMilliseconds) }

$psCacheDir = Join-Path $env:LOCALAPPDATA 'Microsoft\Windows\PowerShell'
$profileEntries = TopLevel $env:USERPROFILE
$psCacheEntries = TopLevel $psCacheDir

$procs = New-Object System.Collections.ArrayList
foreach ($p in (Get-Process -Name powershell, pwsh)) {
    [void]$procs.Add(@{ id = [int]$p.Id; start = (Ms $p.StartTime); name = [string]$p.ProcessName })
}

$result = @{
    now = (Ms (Get-Date))
    ownPid = [int]$PID
    temp = @{ files = $tempFiles; newestMs = $newestMs; capped = $capped; recent = $recent }
    profile = $profileEntries
    psCache = $psCacheEntries
    procs = $procs
}
$json = $result | ConvertTo-Json -Depth 6 -Compress
$ascii = [regex]::Replace($json, '[^\x00-\x7F]', { param($m) '\u' + ([int][char]$m.Value).ToString('x4') })
$bytes = (New-Object System.Text.UTF8Encoding($false)).GetBytes($ascii + "`n")
$out = [Console]::OpenStandardOutput()
$out.Write($bytes, 0, $bytes.Length)
$out.Flush()
