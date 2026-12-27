param([Parameter(Mandatory=$true)][string]$Mode, [string]$Queue, [string]$File, [string]$Directory)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
if ($Mode -eq 'secure') {
    $acl = [System.Security.AccessControl.DirectorySecurity]::new()
    $acl.SetAccessRuleProtection($true, $false)
    $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
    $rule = [System.Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
    $acl.AddAccessRule($rule)
    Set-Acl -LiteralPath $Directory -AclObject $acl
    exit 0
}
if ($Mode -eq 'list') {
    $default = (Get-CimInstance Win32_Printer -Filter 'Default = TRUE' -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Name)
    $items = @(Get-Printer | ForEach-Object {
        $status = if ($_.PrinterStatus -match 'Offline|Paused|Error|PaperOut|NotAvailable') { 'offline' } elseif ($_.PrinterStatus -match 'Normal|Idle|Printing') { 'ready' } else { 'unknown' }
        @{ name = $_.Name; status = $status; is_default = ($_.Name -eq $default) }
    })
    ConvertTo-Json -InputObject $items -Compress
    exit 0
}
if ($Mode -ne 'print') { exit 1 }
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
$handle = [IntPtr]::Zero
try {
    $bytes = [IO.File]::ReadAllBytes($File)
    if (-not [RawSpool]::OpenPrinter($Queue, [ref]$handle, [IntPtr]::Zero)) { throw 'OpenPrinter failed' }
    $doc = [RawSpool+DOCINFO]::new(); $doc.pDocName = 'ASPOS'; $doc.pDataType = 'RAW'
    if ([RawSpool]::StartDocPrinter($handle, 1, $doc) -eq 0) { throw 'StartDocPrinter failed' }
    if (-not [RawSpool]::StartPagePrinter($handle)) { throw 'StartPagePrinter failed' }
    $offset = 0
    while ($offset -lt $bytes.Length) {
        $part = [byte[]]::new($bytes.Length - $offset)
        [Array]::Copy($bytes, $offset, $part, 0, $part.Length)
        $written = 0
        if (-not [RawSpool]::WritePrinter($handle, $part, $part.Length, [ref]$written) -or $written -le 0 -or $written -gt $part.Length) { throw 'WritePrinter failed' }
        $offset += $written
    }
    if (-not [RawSpool]::EndPagePrinter($handle)) { throw 'EndPagePrinter failed' }
    if (-not [RawSpool]::EndDocPrinter($handle)) { throw 'EndDocPrinter failed' }
} catch {
    if ($handle -ne [IntPtr]::Zero) { [void][RawSpool]::AbortPrinter($handle) }
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
} finally {
    if ($handle -ne [IntPtr]::Zero) { [void][RawSpool]::ClosePrinter($handle) }
}
