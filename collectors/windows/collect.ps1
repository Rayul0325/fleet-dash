# fleet-dash Windows collector (spec 4.1, 4.2, 4.4, 4.5, 5.1-5.3, 6.3, 11).
#
# Runs under the Windows PowerShell 5.1 that ships with Windows 11, as the ordinary logged-in
# user. The hub sends this text over the SSH session's standard input; nothing is stored on
# the device and nothing is written to disk (no Add-Type compilation, no temp files).
# Everything is read-only: counters, .NET APIs, WMI queries, and nvidia-smi when present.
#
# THIS FILE MUST STAY PURE ASCII (the SSH input code page is Korean and would corrupt anything
# else). Output is UTF-8 bytes written straight to the standard output stream.
#
# Output: one JSON object per line (spec 4.5): hello, then s (every 2 s), p (every 10 s),
# spec (hourly). Value rules (spec 5.3):
#   - a value this machine can never provide is left out of `series`
#   - a value that is in `series` but could not be read this round goes into `f`, never as 0
#
# Not provided on Windows in this version (owner decision): fan/*/rpm, temp/*, power/system,
# power/cpu, cpu/total/load1, ram/main/pressure.

# ---------------------------------------------------------------- tunables (contract DEFAULTS)
$FastIntervalMs = 2000       # DEFAULTS.fastIntervalMs  cpu, ram, disk rates, net rates, gpu, vram
$ProcsIntervalMs = 10000     # DEFAULTS.procsIntervalMs top process list
$SlowIntervalMs = 60000      # DEFAULTS.slowIntervalMs  disk usage, battery, uptime, ram total
$RareIntervalMs = 3600000    # DEFAULTS.rareIntervalMs  ssd health, spec line
$ProcsTop = 5                # DEFAULTS.procsTop
$Proto = 1                   # PROTO

# Test-only switch: names of query groups to force to fail, e.g. @('net'). Must stay empty in the
# shipped script (a unit test checks this). Group names: cpu ram disk-usage disk-rate net gpu
# uptime battery ssd procs
$TestFailGroups = @()

# Test-only switch: series names whose value is dropped after the group body ran, to check that a
# value silently missing from a round is reported in f. Must stay empty in the shipped script (a
# unit test checks this).
$TestFailNames = @()

# Test-only switch: also announce adapters that are down (used once to record Korean adapter names
# through the real output path on a machine whose Korean-named adapters happen to be unplugged).
# Must stay $false in the shipped script (a unit test checks this).
$TestIncludeDownAdapters = $false

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$Inv = [System.Globalization.CultureInfo]::InvariantCulture
$Utf8 = New-Object System.Text.UTF8Encoding($false)
$Out = [Console]::OpenStandardOutput()
$Clock = [System.Diagnostics.Stopwatch]::StartNew()

# ---------------------------------------------------------------- output
function Emit([string]$line) {
    $b = $Utf8.GetBytes($line + "`n")
    try {
        $Out.Write($b, 0, $b.Length)
        $Out.Flush()
    } catch {
        $script:HubGone = $true   # the main loop stops after this round
        throw
    }
}

function Js([string]$s) {
    $sb = New-Object System.Text.StringBuilder
    [void]$sb.Append('"')
    foreach ($c in $s.ToCharArray()) {
        $n = [int]$c
        if ($n -eq 34) { [void]$sb.Append('\"') }
        elseif ($n -eq 92) { [void]$sb.Append('\\') }
        elseif ($n -eq 8) { [void]$sb.Append('\b') }
        elseif ($n -eq 9) { [void]$sb.Append('\t') }
        elseif ($n -eq 10) { [void]$sb.Append('\n') }
        elseif ($n -eq 12) { [void]$sb.Append('\f') }
        elseif ($n -eq 13) { [void]$sb.Append('\r') }
        elseif ($n -lt 32 -or ($n -ge 55296 -and $n -le 57343)) { [void]$sb.Append('\u' + $n.ToString('x4')) }
        else { [void]$sb.Append($c) }
    }
    [void]$sb.Append('"')
    $sb.ToString()
}

# Minimal JSON writer: $null, bool, string, numbers, dictionaries, arrays.
function ToJson($o) {
    if ($null -eq $o) { return 'null' }
    if ($o -is [string]) { return (Js $o) }
    if ($o -is [bool]) { if ($o) { return 'true' } else { return 'false' } }
    if ($o -is [double] -or $o -is [single] -or $o -is [decimal]) {
        $d = [double]$o
        if ([double]::IsNaN($d) -or [double]::IsInfinity($d)) { throw 'not a finite number' }
        return $d.ToString('0.###', $Inv)
    }
    if ($o -is [int] -or $o -is [long] -or $o -is [uint32] -or $o -is [uint64] -or $o -is [int16] -or $o -is [uint16] -or $o -is [byte]) {
        return ([long]$o).ToString($Inv)
    }
    if ($o -is [System.Collections.IDictionary]) {
        $parts = @()
        foreach ($k in $o.Keys) { $parts += ((Js ([string]$k)) + ':' + (ToJson $o[$k])) }
        return '{' + ($parts -join ',') + '}'
    }
    if ($o -is [System.Collections.IEnumerable]) {
        $parts = @()
        foreach ($x in $o) { $parts += (ToJson $x) }
        return '[' + ($parts -join ',') + ']'
    }
    throw ('cannot serialise ' + $o.GetType().FullName)
}

# Same rule as contract sanitizeTarget: "/" and control characters become "_", trim, empty -> "_".
function Clean-Target([string]$raw) {
    $s = [regex]::Replace($raw, '[/\x00-\x1f\x7f]', '_').Trim()
    if ($s -eq '') { return '_' }
    $s
}

function Round-To([double]$x, [int]$digits) { [math]::Round($x, $digits) }

# NOTE: never call [math]::Min/Max with an integer literal next to a [single]: PowerShell picks the
# Int32 overload and silently truncates (measured: 3.74 became 4). Clamp takes doubles only.
function Clamp([double]$x, [double]$lo, [double]$hi) {
    if ($x -lt $lo) { return $lo }
    if ($x -gt $hi) { return $hi }
    $x
}

# ---------------------------------------------------------------- shared state
$script:V = $null   # values read this round: name -> number
$script:F = $null   # names that were in series but could not be read this round
$script:Groups = New-Object System.Collections.ArrayList
$script:Series = New-Object System.Collections.ArrayList

# A query group: its own try/catch so one failing query only fails its own names (spec 5.3).
function Add-Group([string]$id, [string]$cadence, [string[]]$names, [scriptblock]$body) {
    [void]$script:Groups.Add(@{ id = $id; cadence = $cadence; names = $names; body = $body })
    foreach ($n in $names) { [void]$script:Series.Add($n) }
}

function Run-Group($g) {
    try {
        if ($TestFailGroups -contains $g.id) { throw 'forced failure (test switch)' }
        & $g.body
    } catch { }
    # Test-only: pretend these values were silently not produced by the body.
    foreach ($n in $TestFailNames) { if ($script:V.Contains($n)) { $script:V.Remove($n) } }
    # Accounting runs whether the body threw or ran to the end: a name of this group that the
    # body did not put into V this round is a read failure and goes to F. Bodies skip values that
    # could not be read (a drive that is not ready, a null battery status, a missing wear counter)
    # without throwing, and the hub only infers failures for 2-second values; a slow value that
    # is neither in V nor in F would keep its previous number on screen as if it were current.
    # Every name of a group that runs is supposed to be produced by its body in every round it
    # runs (the first round included: counters are primed during the probes).
    foreach ($n in $g.names) {
        if (-not $script:V.Contains($n)) { if (-not $script:F.Contains($n)) { [void]$script:F.Add($n) } }
    }
}

# ---------------------------------------------------------------- WMI helper (read-only queries)
function Query-Wmi([string]$ns, [string]$q) {
    $s = New-Object System.Management.ManagementObjectSearcher($ns, $q)
    try {
        $r = New-Object System.Collections.ArrayList
        foreach ($x in $s.Get()) { [void]$r.Add($x) }
        , $r.ToArray()
    } finally { $s.Dispose() }
}

try { Add-Type -AssemblyName System.Management } catch { }

# ---------------------------------------------------------------- probes (what can this machine provide?)
$logicalCores = [Environment]::ProcessorCount
$cs = $null
try { $cs = (Query-Wmi 'root\cimv2' 'SELECT Manufacturer,Model,TotalPhysicalMemory,Name FROM Win32_ComputerSystem')[0] } catch { }
$ramTotal = $null
if ($cs -ne $null -and $cs['TotalPhysicalMemory'] -ne $null) { $ramTotal = [double]$cs['TotalPhysicalMemory'] }

# --- cpu
$cpuCat = $null; $cpuPrev = $null; $coreIds = @()
try {
    $cpuCat = New-Object System.Diagnostics.PerformanceCounterCategory('Processor')
    $cpuPrev = $cpuCat.ReadCategory()['% processor time']
    $coreIds = @($cpuPrev.Keys | Where-Object { $_ -match '^\d+$' } | ForEach-Object { [int]$_ } | Sort-Object)
} catch { $cpuCat = $null }
if ($cpuCat -ne $null) {
    $cpuNames = @('cpu/total/usage')
    foreach ($i in $coreIds) { $cpuNames += ('cpu/core' + $i + '/usage') }
    Add-Group 'cpu' 'fast' $cpuNames {
        $cur = $cpuCat.ReadCategory()['% processor time']
        $tot = [System.Diagnostics.CounterSample]::Calculate($cpuPrev['_total'].Sample, $cur['_total'].Sample)
        $script:V['cpu/total/usage'] = Round-To (Clamp $tot 0 100) 1
        foreach ($i in $coreIds) {
            $k = [string]$i
            if (-not $cur.Contains($k)) { continue }
            $c = [System.Diagnostics.CounterSample]::Calculate($cpuPrev[$k].Sample, $cur[$k].Sample)
            $script:V['cpu/core' + $i + '/usage'] = Round-To (Clamp $c 0 100) 1
        }
        $script:cpuPrev = $cur
    }
}

# --- ram (used + swapUsed fast, total slow)
$memAvail = $null; $pfPct = $null; $pageFileBytes = $null
try { $memAvail = New-Object System.Diagnostics.PerformanceCounter('Memory', 'Available Bytes'); [void]$memAvail.NextValue() } catch { $memAvail = $null }
try {
    $pfPct = New-Object System.Diagnostics.PerformanceCounter('Paging File', '% Usage', '_Total'); [void]$pfPct.NextValue()
    $pf = Query-Wmi 'root\cimv2' 'SELECT AllocatedBaseSize FROM Win32_PageFileUsage'
    $sum = 0.0; foreach ($p in $pf) { $sum += [double]$p['AllocatedBaseSize'] }
    if ($sum -gt 0) { $pageFileBytes = $sum * 1048576 } else { $pfPct = $null }
} catch { $pfPct = $null }
if ($memAvail -ne $null -and $ramTotal -ne $null) {
    $ramFast = @('ram/main/used')
    if ($pfPct -ne $null) { $ramFast += 'ram/main/swapUsed' }
    Add-Group 'ram' 'fast' $ramFast {
        $avail = [double]$memAvail.NextValue()
        $script:V['ram/main/used'] = Round-To ($ramTotal - $avail) 0
        if ($script:Series.Contains('ram/main/swapUsed')) {
            $pct = [double]$pfPct.NextValue()
            $script:V['ram/main/swapUsed'] = Round-To ($pct / 100 * $pageFileBytes) 0
        }
    }
}

# --- disk usage (fixed drives) + ram total, slow
$driveLetters = @()
try {
    foreach ($d in [System.IO.DriveInfo]::GetDrives()) {
        if ($d.DriveType -eq [System.IO.DriveType]::Fixed -and $d.IsReady) { $driveLetters += $d.Name.Substring(0, 1) }
    }
} catch { }
$slowNames = @()
if ($ramTotal -ne $null) { $slowNames += 'ram/main/total' }
foreach ($l in $driveLetters) { $t = Clean-Target $l; $slowNames += ('disk/' + $t + '/used'); $slowNames += ('disk/' + $t + '/total') }
if ($slowNames.Count -gt 0) {
    Add-Group 'disk-usage' 'slow' $slowNames {
        if ($ramTotal -ne $null) { $script:V['ram/main/total'] = Round-To $ramTotal 0 }
        foreach ($l in $driveLetters) {
            $t = Clean-Target $l
            try {
                $d = New-Object System.IO.DriveInfo($l)
                $script:V['disk/' + $t + '/total'] = [double]$d.TotalSize
                $script:V['disk/' + $t + '/used'] = [double]($d.TotalSize - $d.TotalFreeSpace)
            } catch { }
        }
        # Refresh the page file size so swapUsed stays right if Windows resized it.
        if ($pfPct -ne $null) {
            try {
                $sum = 0.0
                foreach ($p in (Query-Wmi 'root\cimv2' 'SELECT AllocatedBaseSize FROM Win32_PageFileUsage')) { $sum += [double]$p['AllocatedBaseSize'] }
                if ($sum -gt 0) { $script:pageFileBytes = $sum * 1048576 }
            } catch { }
        }
    }
}

# --- disk rates
$diskRead = $null; $diskWrite = $null
try {
    $diskRead = New-Object System.Diagnostics.PerformanceCounter('PhysicalDisk', 'Disk Read Bytes/sec', '_Total'); [void]$diskRead.NextValue()
    $diskWrite = New-Object System.Diagnostics.PerformanceCounter('PhysicalDisk', 'Disk Write Bytes/sec', '_Total'); [void]$diskWrite.NextValue()
} catch { $diskRead = $null }
if ($diskRead -ne $null) {
    Add-Group 'disk-rate' 'fast' @('disk/all/readRate', 'disk/all/writeRate') {
        $script:V['disk/all/readRate'] = Round-To (Clamp ([double]$diskRead.NextValue()) 0 1e15) 0
        $script:V['disk/all/writeRate'] = Round-To (Clamp ([double]$diskWrite.NextValue()) 0 1e15) 0
    }
}

# --- network (adapters that are up; rates from the interface byte counters)
$nics = @()   # @{ name; id; prevRx; prevTx }
try {
    foreach ($n in [System.Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()) {
        if (-not $TestIncludeDownAdapters -and $n.OperationalStatus -ne [System.Net.NetworkInformation.OperationalStatus]::Up) { continue }
        if ($n.NetworkInterfaceType -eq [System.Net.NetworkInformation.NetworkInterfaceType]::Loopback) { continue }
        try {
            $st = $n.GetIPStatistics()
            $nics += @{ name = (Clean-Target $n.Name); id = $n.Id; prevRx = [double]$st.BytesReceived; prevTx = [double]$st.BytesSent }
        } catch { }   # no readable counters: purely virtual adapter, skip
    }
} catch { }
$netPrevAt = $Clock.ElapsedMilliseconds
if ($nics.Count -gt 0) {
    $netNames = @()
    foreach ($n in $nics) { $netNames += ('net/' + $n.name + '/rxRate'); $netNames += ('net/' + $n.name + '/txRate') }
    Add-Group 'net' 'fast' $netNames {
        $now = $Clock.ElapsedMilliseconds
        $dt = ($now - $netPrevAt) / 1000.0
        $byId = @{}
        foreach ($x in [System.Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()) { $byId[$x.Id] = $x }
        foreach ($n in $nics) {
            try {
                $st = $byId[$n.id].GetIPStatistics()
                $rx = [double]$st.BytesReceived; $tx = [double]$st.BytesSent
                $drx = $rx - $n.prevRx; $dtx = $tx - $n.prevTx
                $n.prevRx = $rx; $n.prevTx = $tx
                if ($dt -gt 0 -and $drx -ge 0 -and $dtx -ge 0) {
                    $script:V['net/' + $n.name + '/rxRate'] = Round-To ($drx / $dt) 0
                    $script:V['net/' + $n.name + '/txRate'] = Round-To ($dtx / $dt) 0
                }
            } catch { }   # this adapter failed this round: its names stay unfilled -> f
        }
        $script:netPrevAt = $now
    }
}

# --- uptime
$upCounter = $null
try { $upCounter = New-Object System.Diagnostics.PerformanceCounter('System', 'System Up Time'); [void]$upCounter.NextValue() } catch { $upCounter = $null }
if ($upCounter -ne $null) {
    Add-Group 'uptime' 'slow' @('uptime/main/seconds') {
        $u = [double]$upCounter.NextValue()
        if ($u -le 0) { throw 'uptime not available' }
        $script:V['uptime/main/seconds'] = Round-To $u 0
    }
}

# --- battery (only when the machine has one; Win32_Battery has no instance on a desktop)
$hasBattery = $false
try { if ((Query-Wmi 'root\cimv2' 'SELECT BatteryStatus FROM Win32_Battery').Count -gt 0) { $hasBattery = $true } } catch { }
if ($hasBattery) {
    Add-Group 'battery' 'slow' @('battery/main/percent', 'battery/main/charging') {
        $bat = (Query-Wmi 'root\cimv2' 'SELECT BatteryStatus,EstimatedChargeRemaining FROM Win32_Battery')[0]
        # Each value is set only when it is known; an unknown one stays out of V and Run-Group
        # reports it in f (an unknown charging state must never be sent as "not charging").
        if ($bat['EstimatedChargeRemaining'] -ne $null) {
            $script:V['battery/main/percent'] = Round-To ([double]$bat['EstimatedChargeRemaining']) 0
        }
        # BatteryStatus codes: 1 discharging, 2 on AC, 3 fully charged, 4 low, 5 critical,
        # 6 charging, 7 charging and high, 8 charging and low, 9 charging and critical,
        # 10 undefined, 11 partially charged. Charging = 6..9; 1..5 and 11 = not charging.
        # Null, 10 or any other code is unknown.
        $bs = $bat['BatteryStatus']
        if ($bs -ne $null) {
            $code = [int]$bs
            if (@(6, 7, 8, 9) -contains $code) { $script:V['battery/main/charging'] = 1 }
            elseif (@(1, 2, 3, 4, 5, 11) -contains $code) { $script:V['battery/main/charging'] = 0 }
        }
    }
}

# --- gpu + vram through nvidia-smi (one call per round, CSV query)
$smi = $null
try {
    $found = Get-Command nvidia-smi -ErrorAction SilentlyContinue
    if ($found) { $smi = $found.Source }
    if (-not $smi) {
        $alt = Join-Path $env:ProgramFiles 'NVIDIA Corporation\NVSMI\nvidia-smi.exe'
        if (Test-Path -LiteralPath $alt) { $smi = $alt }
    }
} catch { $smi = $null }
$smiQuery = '--query-gpu=index,name,utilization.gpu,temperature.gpu,power.draw,fan.speed,memory.used,memory.total'
$smiFields = @('usage', 'temp', 'power', 'fan', 'vramUsed', 'vramTotal')
$smiGpus = @()   # @{ index; name; memTotalBytes }

function Read-Smi {
    $lines = & $smi $smiQuery '--format=csv,noheader,nounits' 2>$null
    if ($LASTEXITCODE -ne 0) { throw 'nvidia-smi failed' }
    $rows = @()
    foreach ($ln in @($lines)) {
        if ([string]::IsNullOrWhiteSpace($ln)) { continue }
        $p = @($ln -split ',' | ForEach-Object { $_.Trim() })
        if ($p.Count -lt 8) { continue }
        $row = @{ index = $p[0]; name = $p[1] }
        for ($i = 0; $i -lt 6; $i++) {
            $x = 0.0
            if ([double]::TryParse($p[2 + $i], [System.Globalization.NumberStyles]::Float, $Inv, [ref]$x)) { $row[$smiFields[$i]] = $x } else { $row[$smiFields[$i]] = $null }
        }
        $rows += , $row
    }
    , $rows
}

if ($smi) {
    try {
        $probe = Read-Smi
        $gpuNames = @()
        foreach ($r in $probe) {
            if ($r.index -notmatch '^\d+$') { continue }
            $n = $r.index
            $smiGpus += @{ index = $n; name = $r.name; memTotalBytes = $(if ($r.vramTotal -ne $null) { $r.vramTotal * 1048576 } else { $null }) }
            if ($r.usage -ne $null) { $gpuNames += ('gpu/' + $n + '/usage') }
            if ($r.temp -ne $null) { $gpuNames += ('gpu/' + $n + '/temp') }
            if ($r.power -ne $null) { $gpuNames += ('gpu/' + $n + '/power') }
            if ($r.fan -ne $null) { $gpuNames += ('gpu/' + $n + '/fan') }
            if ($r.vramUsed -ne $null) { $gpuNames += ('vram/' + $n + '/used') }
            if ($r.vramTotal -ne $null) { $gpuNames += ('vram/' + $n + '/total') }
        }
        if ($gpuNames.Count -gt 0) {
            Add-Group 'gpu' 'fast' $gpuNames {
                $rows = Read-Smi
                foreach ($r in $rows) {
                    $n = $r.index
                    if ($r.usage -ne $null) { $script:V['gpu/' + $n + '/usage'] = Round-To $r.usage 1 }
                    if ($r.temp -ne $null) { $script:V['gpu/' + $n + '/temp'] = Round-To $r.temp 1 }
                    if ($r.power -ne $null) { $script:V['gpu/' + $n + '/power'] = Round-To $r.power 1 }
                    if ($r.fan -ne $null) { $script:V['gpu/' + $n + '/fan'] = Round-To $r.fan 1 }
                    if ($r.vramUsed -ne $null) { $script:V['vram/' + $n + '/used'] = Round-To ($r.vramUsed * 1048576) 0 }
                    if ($r.vramTotal -ne $null) { $script:V['vram/' + $n + '/total'] = Round-To ($r.vramTotal * 1048576) 0 }
                }
            }
        }
    } catch { }
}

# --- ssd health / wear (rare). Only what is actually readable in this session is announced.
# MSFT_PhysicalDisk is read with SELECT *: GetRelated() throws on an object fetched with a partial
# property list (no object path), which silently hid the wear counter.
$ssdDisks = @()   # @{ id; target; health(bool); wear(bool) }
try {
    $ns = 'root\Microsoft\Windows\Storage'
    foreach ($pd in (Query-Wmi $ns 'SELECT * FROM MSFT_PhysicalDisk')) {
        $isSsd = ([int]$pd['MediaType'] -eq 4) -or ([int]$pd['BusType'] -eq 17)
        if (-not $isSsd) { continue }
        $hs = $pd['HealthStatus']
        $canHealth = ($hs -ne $null) -and (@(0, 1, 2) -contains [int]$hs)
        $canWear = $false
        try {
            foreach ($rc in $pd.GetRelated('MSFT_StorageReliabilityCounter')) { if ($rc['Wear'] -ne $null) { $canWear = $true } }
        } catch { }
        if ($canHealth -or $canWear) { $ssdDisks += @{ id = [string]$pd['DeviceId']; target = (Clean-Target ('disk' + [string]$pd['DeviceId'])); health = $canHealth; wear = $canWear } }
    }
} catch { }
if ($ssdDisks.Count -gt 0) {
    $ssdNames = @()
    foreach ($d in $ssdDisks) {
        if ($d.health) { $ssdNames += ('ssd/' + $d.target + '/health') }
        if ($d.wear) { $ssdNames += ('ssd/' + $d.target + '/wear') }
    }
    Add-Group 'ssd' 'rare' $ssdNames {
        foreach ($pd in (Query-Wmi 'root\Microsoft\Windows\Storage' 'SELECT * FROM MSFT_PhysicalDisk')) {
            foreach ($d in $ssdDisks) {
                if ($d.id -ne [string]$pd['DeviceId']) { continue }
                if ($d.health) {
                    $hs = $pd['HealthStatus']
                    if ($hs -ne $null -and (@(0, 1, 2) -contains [int]$hs)) { $script:V['ssd/' + $d.target + '/health'] = [int]$hs }
                }
                if ($d.wear) {
                    foreach ($rc in $pd.GetRelated('MSFT_StorageReliabilityCounter')) {
                        if ($rc['Wear'] -ne $null) { $script:V['ssd/' + $d.target + '/wear'] = [double]$rc['Wear'] }
                    }
                }
            }
        }
    }
}

# ---------------------------------------------------------------- spec card (spec 6.3)
function Get-Spec {
    $spec = [ordered]@{ model = $null; chip = $null; cores = $null; ramTotal = $null; gpus = $null; osName = $null; osVersion = $null; hostname = $null }
    try {
        if ($cs -ne $null) {
            $m = [string]$cs['Model']; $mf = [string]$cs['Manufacturer']
            if ($m.Trim() -ne '') {
                if ($mf.Trim() -ne '' -and -not $m.StartsWith($mf.Trim())) { $spec.model = ($mf.Trim() + ' ' + $m.Trim()) } else { $spec.model = $m.Trim() }
            }
            $spec.hostname = [string]$cs['Name']
        }
    } catch { }
    try {
        $cpu = Query-Wmi 'root\cimv2' 'SELECT Name FROM Win32_Processor'
        if ($cpu.Count -gt 0) { $spec.chip = ([regex]::Replace([string]$cpu[0]['Name'], '\s+', ' ')).Trim() }
    } catch { }
    $spec.cores = $logicalCores
    if ($ramTotal -ne $null) { $spec.ramTotal = [long]$ramTotal }
    try {
        $os = (Query-Wmi 'root\cimv2' 'SELECT Caption,Version FROM Win32_OperatingSystem')[0]
        $spec.osName = ([string]$os['Caption']).Trim()
        $spec.osVersion = [string]$os['Version']
    } catch { }
    if (-not $spec.hostname) { try { $spec.hostname = [Environment]::MachineName } catch { } }
    try {
        $gpus = @()
        foreach ($g in $smiGpus) {
            $mem = $null; if ($g.memTotalBytes -ne $null) { $mem = [long]$g.memTotalBytes }
            $gpus += , ([ordered]@{ name = [string]$g.name; memory = $mem })
        }
        foreach ($v in (Query-Wmi 'root\cimv2' 'SELECT Name FROM Win32_VideoController')) {
            $nm = ([string]$v['Name']).Trim()
            if ($nm -eq '' -or $nm -like '*NVIDIA*' -and $smiGpus.Count -gt 0) { continue }
            if ($nm -like '*Microsoft Basic*' -or $nm -like '*Remote Display*') { continue }
            # AdapterRAM is capped at 4 GB by Windows, so the memory of non-NVIDIA adapters is unknown.
            $gpus += , ([ordered]@{ name = $nm; memory = $null })
        }
        $spec.gpus = $gpus
    } catch { }
    $spec
}

# ---------------------------------------------------------------- process lists (spec 4.5 p line)
$procCat = $null; $procPrev = $null; $gpuCat = $null; $gpuPrev = $null
try { $procCat = New-Object System.Diagnostics.PerformanceCounterCategory('Process'); $procPrev = $procCat.ReadCategory() } catch { $procCat = $null }
try { $gpuCat = New-Object System.Diagnostics.PerformanceCounterCategory('GPU Engine'); $gpuPrev = $gpuCat.ReadCategory() } catch { $gpuCat = $null }

function Strip-Instance([string]$n) { [regex]::Replace($n, '#\d+$', '') }

function Build-Procs {
    if ($TestFailGroups -contains 'procs') { throw 'forced failure (test switch)' }
    $cur = $procCat.ReadCategory()
    $pcpu = $cur['% processor time']; $ppid = $cur['id process']; $pws = $cur['working set - private']
    $oldCpu = $procPrev['% processor time']; $oldPid = $procPrev['id process']
    $rows = @()
    foreach ($k in $pcpu.Keys) {
        if ($k -eq '_total' -or $k -eq 'idle') { continue }
        $inst = $pcpu[$k].InstanceName
        $pid0 = [int]$ppid[$k].Sample.RawValue
        $cpuPct = $null
        if ($oldCpu.Contains($k) -and [int]$oldPid[$k].Sample.RawValue -eq $pid0) {
            $c = [System.Diagnostics.CounterSample]::Calculate($oldCpu[$k].Sample, $pcpu[$k].Sample)
            $cpuPct = Round-To (Clamp ($c / $logicalCores) 0 100) 1
        }
        $ram = $null
        if ($pws.Contains($k)) { $ram = [long]$pws[$k].Sample.RawValue }
        $rows += , @{ name = (Strip-Instance $inst); pid = $pid0; cpu = $cpuPct; ram = $ram; gpu = $null }
    }
    $script:procPrev = $cur

    # per-process GPU: max over engine types of the summed engine utilisation (GPU Engine counters)
    $gpuOk = $false
    $gpuByPid = @{}
    if ($gpuCat -ne $null) {
        try {
            $gc = $gpuCat.ReadCategory()
            $u = $gc['utilization percentage']; $ou = $gpuPrev['utilization percentage']
            $sum = @{}
            foreach ($k in $u.Keys) {
                if (-not $ou.Contains($k)) { continue }
                if ($k -match '^pid_(\d+)_.*_engtype_(.+)$') {
                    $key = $matches[1] + '|' + $matches[2]
                    $v = [System.Diagnostics.CounterSample]::Calculate($ou[$k].Sample, $u[$k].Sample)
                    if ($sum.ContainsKey($key)) { $sum[$key] += $v } else { $sum[$key] = $v }
                }
            }
            foreach ($key in $sum.Keys) {
                $pp = [int]($key.Split('|')[0])
                $val = Clamp ([double]$sum[$key]) 0 100
                if (-not $gpuByPid.ContainsKey($pp) -or $gpuByPid[$pp] -lt $val) { $gpuByPid[$pp] = $val }
            }
            $script:gpuPrev = $gc
            $gpuOk = $true
        } catch { $gpuOk = $false }
    }
    if ($gpuOk) {
        foreach ($r in $rows) {
            # A process with no GPU engine instance has no GPU context: its use is really 0.
            if ($gpuByPid.ContainsKey($r.pid)) { $r.gpu = Round-To $gpuByPid[$r.pid] 1 } else { $r.gpu = 0.0 }
        }
    }

    $top = $ProcsTop
    $byCpu = @($rows | Where-Object { $_.cpu -ne $null } | Sort-Object -Property @{ Expression = { $_.cpu }; Descending = $true } | Select-Object -First $top)
    $byRam = @($rows | Where-Object { $_.ram -ne $null } | Sort-Object -Property @{ Expression = { $_.ram }; Descending = $true } | Select-Object -First $top)
    $byGpu = $null
    if ($gpuOk) {
        $byGpu = @($rows | Where-Object { $_.gpu -ne $null -and $_.gpu -gt 0 } | Sort-Object -Property @{ Expression = { $_.gpu }; Descending = $true } | Select-Object -First $top)
    }
    $shape = { param($list) $o = @(); foreach ($r in $list) { $o += , ([ordered]@{ name = $r.name; pid = $r.pid; cpu = $r.cpu; ram = $r.ram; gpu = $r.gpu }) }; , $o }
    $res = [ordered]@{ t = 'p'; cpu = (& $shape $byCpu); ram = (& $shape $byRam); gpu = $null }
    if ($gpuOk) { $res.gpu = (& $shape $byGpu) }
    $res
}

# ---------------------------------------------------------------- lifetime (hub gone => exit)
# Measured on Windows 11 OpenSSH: when the client vanishes, sshd ends the session but leaves our
# powershell.exe running, and writes to stdout never fail (.NET console streams swallow a broken
# pipe), so neither a failed write nor a stdin end-of-file is a reliable signal. What does work:
# remember the per-session sshd process that is our ancestor and leave as soon as it has exited.
# Standard input end-of-file is honoured too, but only when the hub promised to keep stdin open
# (the bootstrap sets $FleetDashStdinOpen after it saw the end-of-script marker line).
$hubProc = $null
try {
    $byPid = @{}
    $cpid = $procPrev['creating process id']
    foreach ($k in $procPrev['id process'].Keys) {
        $byPid[[int]$procPrev['id process'][$k].Sample.RawValue] = @{ name = $procPrev['id process'][$k].InstanceName; parent = [int]$cpid[$k].Sample.RawValue }
    }
    $up = $byPid[$PID].parent
    for ($hop = 0; $hop -lt 8 -and $byPid.ContainsKey($up); $hop++) {
        if ($byPid[$up].name -like 'sshd*') {
            $hubProc = [System.Diagnostics.Process]::GetProcessById($up)
            $null = $hubProc.Handle     # hold a handle so the process id cannot be reused under us
            break
        }
        $up = $byPid[$up].parent
    }
} catch { $hubProc = $null }

$stdin = $null; $stdinBuf = New-Object byte[] 4096; $stdinTask = $null
if ($FleetDashStdinOpen -eq $true) {
    try {
        $stdin = [Console]::OpenStandardInput()
        $stdinTask = $stdin.ReadAsync($stdinBuf, 0, $stdinBuf.Length)
    } catch { $stdin = $null; $stdinTask = $null }
}

function Check-Hub {
    if ($hubProc -ne $null) {
        try { if ($hubProc.HasExited) { return $false } } catch { return $false }
    }
    if ($stdinTask -ne $null -and $stdinTask.IsCompleted) {
        $n = 0
        try { $n = $stdinTask.Result } catch { $n = 0 }
        if ($n -le 0) { return $false }       # standard input closed: the hub is gone
        $script:stdinTask = $stdin.ReadAsync($stdinBuf, 0, $stdinBuf.Length)   # ignore anything it sends
    }
    return $true
}

# ---------------------------------------------------------------- main
$script:HubGone = $false
$script:nextProcs = 0; $script:nextSlow = 0; $script:nextRare = 0; $script:nextSpec = 0

# Values that are not finite numbers cannot be sent as JSON: they count as read failures (f).
function Finish-Values {
    foreach ($k in @($script:V.Keys)) {
        $x = $script:V[$k]
        if ($x -isnot [double] -and $x -isnot [single]) { continue }
        if ([double]::IsNaN([double]$x) -or [double]::IsInfinity([double]$x)) {
            $script:V.Remove($k)
            if (-not $script:F.Contains($k)) { [void]$script:F.Add($k) }
        }
    }
}

function Do-Round([long]$now) {
    $script:V = [ordered]@{}
    $script:F = New-Object System.Collections.ArrayList
    $doSlow = $now -ge $script:nextSlow
    $doRare = $now -ge $script:nextRare
    foreach ($g in $script:Groups) {
        if ($g.cadence -eq 'fast' -or ($g.cadence -eq 'slow' -and $doSlow) -or ($g.cadence -eq 'rare' -and $doRare)) { Run-Group $g }
    }
    if ($doSlow) { $script:nextSlow += $SlowIntervalMs; if ($script:nextSlow -le $now) { $script:nextSlow = $now + $SlowIntervalMs } }
    if ($doRare) { $script:nextRare += $RareIntervalMs; if ($script:nextRare -le $now) { $script:nextRare = $now + $RareIntervalMs } }
    Finish-Values
    Emit (ToJson ([ordered]@{ t = 's'; v = $script:V; f = @($script:F) }))

    if ($procCat -ne $null -and $now -ge $script:nextProcs) {
        $script:nextProcs += $ProcsIntervalMs; if ($script:nextProcs -le $now) { $script:nextProcs = $now + $ProcsIntervalMs }
        $json = $null
        try { $json = ToJson (Build-Procs) } catch { $json = $null }   # a failed process query only skips this p line
        if ($json -ne $null) { Emit $json }
    }
    if ($now -ge $script:nextSpec) {
        $script:nextSpec += $RareIntervalMs
        $json = $null
        try { $json = ToJson ([ordered]@{ t = 'spec'; spec = (Get-Spec) }) } catch { $json = $null }
        if ($json -ne $null) { Emit $json }
    }
}

try {
    $hello = [ordered]@{ t = 'hello'; proto = $Proto; kind = 'windows'; spec = (Get-Spec); series = @($script:Series) }
    Emit (ToJson $hello)

    $start = $Clock.ElapsedMilliseconds
    $nextFast = $start + $FastIntervalMs
    $script:nextProcs = $start + $FastIntervalMs      # first process list right after the first s line
    $script:nextSlow = $start + $FastIntervalMs       # first slow values ride on the first s line
    $script:nextRare = $start + $FastIntervalMs       # first ssd values ride on the first s line
    $script:nextSpec = $start + $RareIntervalMs
    while (-not $script:HubGone) {
        $wait = $nextFast - $Clock.ElapsedMilliseconds
        if ($wait -gt 0) { Start-Sleep -Milliseconds ([int]$wait) }
        if (-not (Check-Hub)) { break }
        $now = $Clock.ElapsedMilliseconds
        $nextFast += $FastIntervalMs
        if ($nextFast -le $now) { $nextFast = $now + $FastIntervalMs }   # fell behind: resync, no burst
        # An unexpected error inside one round must not end the collector; a failed write does.
        try { Do-Round $now } catch { }
    }
} catch {
    # The hello line could not be written: the hub is gone.
}
exit 0
