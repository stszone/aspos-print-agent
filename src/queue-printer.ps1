param([Parameter(Mandatory=$true)][string]$Mode)
$Queue = $env:ASPOS_QUEUE_NAME
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

function Get-QueueItems {
    $cim = @(Get-CimInstance Win32_Printer)
    @(Get-Printer | ForEach-Object {
        $printer = $_
        $info = $cim | Where-Object { $_.Name -eq $printer.Name } | Select-Object -First 1
        # PrinterState is a Win32_Printer bitmask; paused (1) can coexist with
        # other states even when PrinterStatus is reported as Normal.
        $statusText = "$($printer.PrinterStatus)" -replace '\s', ''
        $status = if ($info.WorkOffline -or (([uint32]$info.PrinterState -band 1) -ne 0) -or $statusText -match 'Offline|Paused|Error|PaperOut|NotAvailable') { 'offline' } elseif ($statusText -match 'Normal|Idle|Printing') { 'ready' } else { 'unknown' }
        @{ name = $printer.Name; status = $status; is_default = ($info.Default -eq $true) }
    })
}
if ($Mode -eq 'list') {
    ConvertTo-Json -InputObject @(Get-QueueItems) -Compress
    exit 0
}
if ($Mode -ne 'print') { exit 6 }
try {
    $found = @(Get-QueueItems | Where-Object { $_.name -eq $Queue })
    if ($found.Count -eq 0) { exit 3 }
    if ($found[0].status -eq 'offline') { exit 4 }
    Add-Type -TypeDefinition @'
    using System;
    using System.Runtime.InteropServices;
    public static class RawSpool {
        [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] public class DOCINFO { public string pDocName; public string pOutputFile; public string pDataType; }
        [DllImport("winspool.drv", EntryPoint="OpenPrinterW", SetLastError=true, CharSet=CharSet.Unicode)] public static extern bool OpenPrinter(string name, out IntPtr handle, IntPtr defaults);
        [DllImport("winspool.drv", EntryPoint="StartDocPrinterW", SetLastError=true, CharSet=CharSet.Unicode)] public static extern int StartDocPrinter(IntPtr h, int level, [In] DOCINFO info);
        [DllImport("winspool.drv", SetLastError=true)] public static extern bool StartPagePrinter(IntPtr h);
        [DllImport("winspool.drv", SetLastError=true)] public static extern bool WritePrinter(IntPtr h, byte[] bytes, int count, out int written);
        [DllImport("winspool.drv", SetLastError=true)] public static extern bool EndPagePrinter(IntPtr h);
        [DllImport("winspool.drv", SetLastError=true)] public static extern bool EndDocPrinter(IntPtr h);
        [DllImport("winspool.drv", SetLastError=true)] public static extern bool AbortPrinter(IntPtr h);
        [DllImport("winspool.drv", SetLastError=true)] public static extern bool ClosePrinter(IntPtr h);
    }
'@
 } catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 6
}
$started = $false
$handle = [IntPtr]::Zero
try {
    $bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd())
    if (-not [RawSpool]::OpenPrinter($Queue, [ref]$handle, [IntPtr]::Zero)) { $winError = [Runtime.InteropServices.Marshal]::GetLastWin32Error(); throw "OpenPrinter failed (Win32 error $winError)" }
    $doc = [RawSpool+DOCINFO]::new(); $doc.pDocName = 'ASPOS'; $doc.pDataType = 'RAW'
    $job = [RawSpool]::StartDocPrinter($handle, 1, $doc)
    $winError = if ($job -eq 0) { [Runtime.InteropServices.Marshal]::GetLastWin32Error() } else { 0 }
    if ($winError -eq 1804) {
        # A version 4 (XPS) printer driver refuses RAW and takes the same bytes as XPS_PASS.
        $doc.pDataType = 'XPS_PASS'
        $job = [RawSpool]::StartDocPrinter($handle, 1, $doc)
        $winError = if ($job -eq 0) { [Runtime.InteropServices.Marshal]::GetLastWin32Error() } else { 0 }
    }
    if ($job -eq 0) { throw "StartDocPrinter failed (Win32 error $winError)" }
    $started = $true
    if (-not [RawSpool]::StartPagePrinter($handle)) { throw 'StartPagePrinter failed' }
    $offset = 0
    while ($offset -lt $bytes.Length) {
        $part = [byte[]]::new($bytes.Length - $offset)
        [Array]::Copy($bytes, $offset, $part, 0, $part.Length)
        $written = 0
        if (-not [RawSpool]::WritePrinter($handle, $part, $part.Length, [ref]$written)) { $winError = [Runtime.InteropServices.Marshal]::GetLastWin32Error(); throw "WritePrinter failed (Win32 error $winError)" }
        if ($written -le 0 -or $written -gt $part.Length) { throw 'WritePrinter failed (invalid byte count)' }
        $offset += $written
    }
    if (-not [RawSpool]::EndPagePrinter($handle)) { throw 'EndPagePrinter failed' }
    if (-not [RawSpool]::EndDocPrinter($handle)) { throw 'EndDocPrinter failed' }
} catch {
    if ($handle -ne [IntPtr]::Zero) { [void][RawSpool]::AbortPrinter($handle) }
    [Console]::Error.WriteLine($_.Exception.Message)
    if ($started) { exit 1 } else { exit 6 }
} finally {
    if ($handle -ne [IntPtr]::Zero) { [void][RawSpool]::ClosePrinter($handle) }
}
