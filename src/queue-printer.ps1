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
    # Built in memory, not with Add-Type: that one runs the C# compiler, which does not work on
    # every computer (seen: "Could not execute CVTRES.EXE"), and then nothing prints.
    $name = New-Object System.Reflection.AssemblyName 'AsposRawSpool'
    $access = [System.Reflection.Emit.AssemblyBuilderAccess]::Run
    $module = [AppDomain]::CurrentDomain.DefineDynamicAssembly($name, $access).DefineDynamicModule('AsposRawSpool')
    $type = $module.DefineType('RawSpool', 'Public, Class')
    $import = [System.Runtime.InteropServices.DllImportAttribute]
    $fields = [System.Reflection.FieldInfo[]]@($import.GetField('EntryPoint'), $import.GetField('SetLastError'), $import.GetField('CharSet'))
    function Add-SpoolCall([string]$Method, [string]$Entry, [type]$Returns, [type[]]$Takes) {
        $call = $type.DefineMethod($Method, 'Public, Static, PinvokeImpl', $Returns, $Takes)
        $call.SetImplementationFlags([System.Reflection.MethodImplAttributes]::PreserveSig)
        $values = [object[]]@($Entry, $true, [System.Runtime.InteropServices.CharSet]::Unicode)
        $call.SetCustomAttribute((New-Object System.Reflection.Emit.CustomAttributeBuilder(
            $import.GetConstructor([type[]]@([string])), [object[]]@('winspool.drv'), $fields, $values)))
    }
    $ptr = [IntPtr]; $int = [int]
    Add-SpoolCall 'OpenPrinter' 'OpenPrinterW' ([bool]) @([string], $ptr.MakeByRefType(), $ptr)
    Add-SpoolCall 'StartDocPrinter' 'StartDocPrinterW' $int @($ptr, $int, $ptr)
    Add-SpoolCall 'WritePrinter' 'WritePrinter' ([bool]) @($ptr, [byte[]], $int, $int.MakeByRefType())
    foreach ($simple in 'StartPagePrinter', 'EndPagePrinter', 'EndDocPrinter', 'AbortPrinter', 'ClosePrinter') {
        Add-SpoolCall $simple $simple ([bool]) @($ptr)
    }
    $RawSpool = $type.CreateType()
    # DOC_INFO_1: three pointers to text (document name, output file, data type).
    function Start-RawDocument([IntPtr]$Printer, [string]$DataType) {
        $marshal = [System.Runtime.InteropServices.Marshal]
        $title = $marshal::StringToHGlobalUni('ASPOS'); $kind = $marshal::StringToHGlobalUni($DataType)
        $info = $marshal::AllocHGlobal(3 * [IntPtr]::Size)
        try {
            $marshal::WriteIntPtr($info, 0, $title)
            $marshal::WriteIntPtr($info, [IntPtr]::Size, [IntPtr]::Zero)
            $marshal::WriteIntPtr($info, 2 * [IntPtr]::Size, $kind)
            $id = $RawSpool::StartDocPrinter($Printer, 1, $info)
            if ($id -eq 0) { return $marshal::GetLastWin32Error(), 0 }
            return 0, $id
        } finally { foreach ($p in $info, $title, $kind) { $marshal::FreeHGlobal($p) } }
    }
 } catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 6
}
$started = $false
$handle = [IntPtr]::Zero
try {
    $bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd())
    if (-not $RawSpool::OpenPrinter($Queue, [ref]$handle, [IntPtr]::Zero)) { $winError = [Runtime.InteropServices.Marshal]::GetLastWin32Error(); throw "OpenPrinter failed (Win32 error $winError)" }
    $winError, $job = Start-RawDocument $handle 'RAW'
    # A version 4 (XPS) printer driver refuses RAW and takes the same bytes as XPS_PASS.
    if ($winError -eq 1804) { $winError, $job = Start-RawDocument $handle 'XPS_PASS' }
    if ($job -eq 0) { throw "StartDocPrinter failed (Win32 error $winError)" }
    $started = $true
    if (-not $RawSpool::StartPagePrinter($handle)) { throw 'StartPagePrinter failed' }
    $offset = 0
    while ($offset -lt $bytes.Length) {
        $part = [byte[]]::new($bytes.Length - $offset)
        [Array]::Copy($bytes, $offset, $part, 0, $part.Length)
        $written = 0
        if (-not $RawSpool::WritePrinter($handle, $part, $part.Length, [ref]$written)) { $winError = [Runtime.InteropServices.Marshal]::GetLastWin32Error(); throw "WritePrinter failed (Win32 error $winError)" }
        if ($written -le 0 -or $written -gt $part.Length) { throw 'WritePrinter failed (invalid byte count)' }
        $offset += $written
    }
    if (-not $RawSpool::EndPagePrinter($handle)) { throw 'EndPagePrinter failed' }
    if (-not $RawSpool::EndDocPrinter($handle)) { throw 'EndDocPrinter failed' }
} catch {
    if ($handle -ne [IntPtr]::Zero) { [void]$RawSpool::AbortPrinter($handle) }
    [Console]::Error.WriteLine($_.Exception.Message)
    if ($started) { exit 1 } else { exit 6 }
} finally {
    if ($handle -ne [IntPtr]::Zero) { [void]$RawSpool::ClosePrinter($handle) }
}
