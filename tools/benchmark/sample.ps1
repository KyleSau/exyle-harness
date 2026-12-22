# Windows PowerShell 5.1. Emit one JSON line per sample for this process tree only.
param(
    [Parameter(Mandatory = $true)][ValidateRange(1, 2147483647)][int]$RootId,
    [ValidateRange(1, 60000)][int]$IntervalMs = 500
)

$ErrorActionPreference = 'Stop'
$root = [System.Diagnostics.Process]::GetProcessById($RootId)
$category = [System.Diagnostics.PerformanceCounterCategory]::new('Process')
$timer = [System.Diagnostics.Stopwatch]::StartNew()
$labels = @{}
$identified = $false
while (-not $root.HasExited) {
    $start = $timer.ElapsedMilliseconds
    # All counters come from one snapshot. Instance suffixes (#1, #2, ...) can
    # change between samples even for a process that never exited.
    $snapshot = $category.ReadCategory()
    $at = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    if ($root.HasExited) { break }
    $ids = $snapshot['ID Process']
    $parents = $snapshot['Creating Process ID']
    # Elapsed Time's raw value is the process start timestamp. Windows can
    # recycle a dead parent's PID while one of its old children is still alive.
    $started = $snapshot['Elapsed Time']
    $resident = $snapshot['Working Set - Private']
    $working = $snapshot['Working Set']
    $committed = $snapshot['Private Bytes']
    $cpu = $snapshot['% Processor Time']
    if (!$ids -or !$parents -or !$started -or !$resident -or !$working -or !$committed -or !$cpu) {
        throw 'The required Windows Process performance counters are unavailable.'
    }

    $instances = @{}
    $children = @{}
    foreach ($entry in $ids.Values) {
        $id = [int]$entry.RawValue
        if ($id -le 0) { continue }
        $instance = $entry.InstanceName
        $instances[$id] = $instance
        $parent = [int]$parents[$instance].RawValue
        if (!$children.ContainsKey($parent)) {
            $children[$parent] = [System.Collections.Generic.List[int]]::new()
        }
        $children[$parent].Add($id)
    }

    if ($instances.ContainsKey($RootId)) {
        $pending = [System.Collections.Generic.Queue[int]]::new()
        $pending.Enqueue($RootId)
        $rows = while ($pending.Count) {
            $id = $pending.Dequeue()
            if (!$instances.ContainsKey($id)) { continue }
            $instance = $instances[$id]
            $instances.Remove($id)
            [pscustomobject]@{
                pid = $id
                ppid = [int]$parents[$instance].RawValue
                name = $instance -replace '#\d+$', ''
                privateWs = $resident[$instance].RawValue
                workingSet = $working[$instance].RawValue
                privateBytes = $committed[$instance].RawValue
                # The raw time counter is cumulative in units of 100 ns.
                cpuMs = $cpu[$instance].RawValue / 10000.0
            }
            foreach ($child in $children[$id]) {
                if ($instances.ContainsKey($child) -and
                    $started[$instances[$child]].RawValue -ge $started[$instance].RawValue) {
                    $pending.Enqueue($child)
                }
            }
        }
        # Label a settled tree once. Keep only known roles, never command lines.
        if (!$identified -and $start -ge 4000) {
            $identified = $true
            $filter = ($rows | ForEach-Object { "ProcessId=$($_.pid)" }) -join ' OR '
            foreach ($proc in (Get-CimInstance Win32_Process -Filter $filter -Property ProcessId,CommandLine -ErrorAction SilentlyContinue)) {
                $cmd = $proc.CommandLine
                $id = [int]$proc.ProcessId
                if ($id -eq $RootId) { $labels[$id] = 'main' }
                elseif ($cmd -match '--type=(renderer|gpu-process|utility)') { $labels[$id] = $Matches[1] }
                elseif ($cmd -match '(computer|media|search|superbot)-mcp\.js') { $labels[$id] = $Matches[1] }
                elseif ($cmd -match '@playwright') { $labels[$id] = 'playwright' }
                elseif ($cmd -match 'computer-host\.ps1') { $labels[$id] = 'automation' }
            }
        }
        foreach ($row in $rows) {
            if ($labels.ContainsKey($row.pid)) { $row | Add-Member -NotePropertyName role -NotePropertyValue $labels[$row.pid] }
        }
        [Console]::WriteLine((ConvertTo-Json -InputObject @{ at = $at; rows = @($rows) } -Depth 3 -Compress))
    }
    $wait = $IntervalMs - ($timer.ElapsedMilliseconds - $start)
    if ($wait -gt 0 -and $root.WaitForExit([int]$wait)) { break }
}
