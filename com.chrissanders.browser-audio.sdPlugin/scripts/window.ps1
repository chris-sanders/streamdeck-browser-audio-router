<#
  Save or restore a window's position, relative to the monitor it is on.

  -Mode Save    -ProcessIds "1,2,3"                       -> prints placement JSON
  -Mode Restore -ProcessIds "1,2,3" -Placement <base64 json> -> waits for the window, then places it
  -Mode Close   -ProcessIds "1,2,3"                       -> asks every window to close, like clicking X

  Both arguments are plain text so they survive being passed with -File.

  The window is the largest visible top-level window owned by any of the processes.
  Positions are stored relative to the monitor's work area (the screen minus the taskbar),
  and the monitor is found again by its device name, then by its size and position,
  then falls back to the primary monitor. Runs per-monitor DPI aware so coordinates are
  real pixels on every monitor.
#>
param(
  [Parameter(Mandatory)][ValidateSet('Save', 'Restore', 'Close')] [string] $Mode,
  [Parameter(Mandatory)] [string] $ProcessIds,
  [string] $Placement = '',
  [int] $TimeoutSec = 30
)
$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class Win {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Auto)]
  public struct MONITORINFOEX {
    public int cbSize; public RECT rcMonitor; public RECT rcWork; public uint dwFlags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string szDevice;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct WINDOWPLACEMENT {
    public int length; public int flags; public int showCmd;
    public int ptMinX, ptMinY, ptMaxX, ptMaxY; public RECT rcNormalPosition;
  }
  public delegate bool EnumWindowsProc(IntPtr h, IntPtr l);
  public delegate bool MonitorEnumProc(IntPtr m, IntPtr hdc, ref RECT r, IntPtr l);

  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool GetWindowPlacement(IntPtr h, ref WINDOWPLACEMENT p);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int cy, uint flags);
  [DllImport("user32.dll")] public static extern IntPtr MonitorFromWindow(IntPtr h, uint flags);
  [DllImport("user32.dll", CharSet = CharSet.Auto)] public static extern bool GetMonitorInfo(IntPtr m, ref MONITORINFOEX mi);
  [DllImport("user32.dll")] public static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr clip, MonitorEnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);

  public static void DpiAware() { try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { } }

  public static List<IntPtr> WindowsOf(HashSet<uint> pids) {
    var list = new List<IntPtr>();
    EnumWindows((h, l) => {
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (pids.Contains(pid) && IsWindowVisible(h) && GetWindowTextLength(h) > 0 && GetWindow(h, 4) == IntPtr.Zero) list.Add(h);
      return true;
    }, IntPtr.Zero);
    return list;
  }

  public static MONITORINFOEX Info(IntPtr m) {
    var mi = new MONITORINFOEX(); mi.cbSize = Marshal.SizeOf(typeof(MONITORINFOEX)); GetMonitorInfo(m, ref mi); return mi;
  }

  public static List<MONITORINFOEX> Monitors() {
    var list = new List<MONITORINFOEX>();
    EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, (IntPtr m, IntPtr hdc, ref RECT r, IntPtr l) => { list.Add(Info(m)); return true; }, IntPtr.Zero);
    return list;
  }
}
'@

[Win]::DpiAware()
$pids = [System.Collections.Generic.HashSet[uint32]]::new()
foreach ($p in ($ProcessIds -split ',')) { if ($p.Trim()) { [void]$pids.Add([uint32]$p.Trim()) } }

function Find-MainWindow {
  $best = [IntPtr]::Zero; $bestArea = 0
  foreach ($h in [Win]::WindowsOf($pids)) {
    $r = New-Object Win+RECT; [void][Win]::GetWindowRect($h, [ref]$r)
    $area = ($r.Right - $r.Left) * ($r.Bottom - $r.Top)
    if ($area -gt $bestArea) { $best = $h; $bestArea = $area }
  }
  return $best
}

if ($Mode -eq 'Save') {
  $h = Find-MainWindow
  if ($h -eq [IntPtr]::Zero) { throw 'No visible window found for those processes.' }
  $wp = New-Object Win+WINDOWPLACEMENT; $wp.length = [Runtime.InteropServices.Marshal]::SizeOf($wp)
  [void][Win]::GetWindowPlacement($h, [ref]$wp)
  $mon = [Win]::Info([Win]::MonitorFromWindow($h, 2))
  $r = New-Object Win+RECT
  # A maximized window is saved as "fill this monitor's work area, then maximize".
  if ($wp.showCmd -eq 3) { $r = $mon.rcWork } else { [void][Win]::GetWindowRect($h, [ref]$r) }
  [pscustomobject]@{
    monitor   = $mon.szDevice
    monitorW  = $mon.rcMonitor.Right - $mon.rcMonitor.Left
    monitorH  = $mon.rcMonitor.Bottom - $mon.rcMonitor.Top
    monitorX  = $mon.rcMonitor.Left
    monitorY  = $mon.rcMonitor.Top
    x         = $r.Left - $mon.rcWork.Left
    y         = $r.Top - $mon.rcWork.Top
    w         = $r.Right - $r.Left
    h         = $r.Bottom - $r.Top
    maximized = ($wp.showCmd -eq 3)
  } | ConvertTo-Json -Compress
  exit 0
}

if ($Mode -eq 'Close') {
  # WM_CLOSE to each browser window: the same as clicking its X, so the browser exits normally
  # and saves its session. Posted to all windows at once.
  $wins = [Win]::WindowsOf($pids)
  foreach ($h in $wins) { [void][Win]::PostMessage($h, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero) }
  Write-Output "asked $($wins.Count) window(s) to close"
  exit 0
}

# Restore
$p = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Placement)) | ConvertFrom-Json
$deadline = (Get-Date).AddSeconds($TimeoutSec)
do {
  $h = Find-MainWindow
  if ($h -eq [IntPtr]::Zero) { Start-Sleep -Milliseconds 500 }
} until ($h -ne [IntPtr]::Zero -or (Get-Date) -gt $deadline)
if ($h -eq [IntPtr]::Zero) { throw 'Window did not appear in time.' }

$mons = [Win]::Monitors()
$mon = $mons | Where-Object { $_.szDevice -eq $p.monitor -and ($_.rcMonitor.Right - $_.rcMonitor.Left) -eq $p.monitorW -and ($_.rcMonitor.Bottom - $_.rcMonitor.Top) -eq $p.monitorH } | Select-Object -First 1
if (-not $mon) { $mon = $mons | Where-Object { ($_.rcMonitor.Right - $_.rcMonitor.Left) -eq $p.monitorW -and ($_.rcMonitor.Bottom - $_.rcMonitor.Top) -eq $p.monitorH -and $_.rcMonitor.Left -eq $p.monitorX -and $_.rcMonitor.Top -eq $p.monitorY } | Select-Object -First 1 }
if (-not $mon) { $mon = $mons | Where-Object { $_.szDevice -eq $p.monitor } | Select-Object -First 1 }
if (-not $mon) { $mon = $mons | Where-Object { ($_.dwFlags -band 1) -eq 1 } | Select-Object -First 1 }

[void][Win]::ShowWindow($h, 9)  # restore from minimized/maximized first, so the move sticks
$x = $mon.rcWork.Left + $p.x
$y = $mon.rcWork.Top + $p.y
[void][Win]::SetWindowPos($h, [IntPtr]::Zero, $x, $y, $p.w, $p.h, 0x0014)  # SWP_NOZORDER | SWP_NOACTIVATE
if ($p.maximized) { [void][Win]::ShowWindow($h, 3) }
Write-Output "placed on $($mon.szDevice) at $x,$y $($p.w)x$($p.h) maximized=$($p.maximized)"
