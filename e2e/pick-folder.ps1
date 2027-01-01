param(
  [Parameter(Mandatory = $true)][string]$TargetPath,
  [Parameter(Mandatory = $true)][int]$BrowserPid,
  [int]$TimeoutSeconds = 20
)

[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

function Log([string]$msg) {
  [Console]::Out.WriteLine($msg)
}

[void][System.Reflection.Assembly]::LoadWithPartialName("System.Windows.Forms")

$csCode = @"
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public class Win32Pick {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

  [DllImport("user32.dll")]
  public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

  [DllImport("user32.dll")]
  public static extern bool EnumChildWindows(IntPtr hWndParent, EnumWindowsProc lpEnumFunc, IntPtr lParam);

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

  [DllImport("user32.dll")]
  private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

  [DllImport("user32.dll")]
  public static extern int GetDlgCtrlID(IntPtr hWnd);

  [DllImport("user32.dll")]
  public static extern IntPtr GetDlgItem(IntPtr hDlg, int nIDDlgItem);

  [DllImport("user32.dll")]
  public static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);

  [DllImport("user32.dll")]
  public static extern IntPtr GetAncestor(IntPtr hWnd, uint gaFlags);


  [DllImport("user32.dll")]
  public static extern IntPtr WindowFromPoint(POINT pt);

  [DllImport("user32.dll")]
  public static extern bool IsChild(IntPtr hWndParent, IntPtr hWnd);

  [DllImport("user32.dll")]
  public static extern bool IsWindowVisible(IntPtr hWnd);

  [DllImport("user32.dll")]
  public static extern bool IsWindowEnabled(IntPtr hWnd);

  [DllImport("user32.dll")]
  public static extern bool IsWindow(IntPtr hWnd);

  [DllImport("user32.dll")]
  public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

  [DllImport("user32.dll")]
  public static extern bool SetForegroundWindow(IntPtr hWnd);

  [DllImport("user32.dll")]
  public static extern bool BringWindowToTop(IntPtr hWnd);

  [DllImport("user32.dll")]
  public static extern IntPtr SetFocus(IntPtr hWnd);

  [DllImport("user32.dll")]
  public static extern IntPtr GetFocus();

  [DllImport("user32.dll")]
  public static extern IntPtr GetForegroundWindow();

  [DllImport("user32.dll")]
  public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);


  [DllImport("user32.dll")]
  public static extern bool SetCursorPos(int X, int Y);

  [DllImport("user32.dll")]
  private static extern bool GetCursorPos(out POINT lpPoint);

  [DllImport("user32.dll")]
  public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, UIntPtr dwExtraInfo);

  [DllImport("user32.dll")]
  public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);

  [DllImport("user32.dll")]
  public static extern bool SetProcessDPIAware();

  [DllImport("kernel32.dll")]
  private static extern uint GetCurrentThreadId();

  [StructLayout(LayoutKind.Sequential)]
  public struct RECT {
    public int Left;
    public int Top;
    public int Right;
    public int Bottom;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct POINT {
    public int X;
    public int Y;
  }


  [DllImport("user32.dll", EntryPoint = "SendMessageW", CharSet = CharSet.Unicode)]
  private static extern int SendTextBuf(IntPtr hWnd, int Msg, int wParam, StringBuilder lParam);

  [DllImport("user32.dll", EntryPoint = "SendMessageW", CharSet = CharSet.Unicode)]
  private static extern IntPtr SendTextStr(IntPtr hWnd, int Msg, IntPtr wParam, string lParam);

  public static string EditTextOf(IntPtr hWnd) {
    StringBuilder sb = new StringBuilder(2048);
    int n = SendTextBuf(hWnd, 13, sb.Capacity, sb);
    return sb.ToString();
  }

  public static void SetEditTextRaw(IntPtr hWnd, string txt) {
    SendTextStr(hWnd, 12, IntPtr.Zero, txt);
  }

  public static int PidOf(IntPtr hWnd) {
    uint pidVal = 0;
    GetWindowThreadProcessId(hWnd, out pidVal);
    return (int)pidVal;
  }

  public static int TidOf(IntPtr hWnd) {
    uint pidVal = 0;
    return (int)GetWindowThreadProcessId(hWnd, out pidVal);
  }

  public static int MyTid() {
    return (int)GetCurrentThreadId();
  }

  public static string TextOf(IntPtr hWnd) {
    StringBuilder sb = new StringBuilder(1024);
    GetWindowText(hWnd, sb, sb.Capacity);
    return sb.ToString();
  }

  public static string ClassOf(IntPtr hWnd) {
    StringBuilder sb = new StringBuilder(256);
    GetClassName(hWnd, sb, sb.Capacity);
    return sb.ToString();
  }

  public static int[] RectOf(IntPtr hWnd) {
    RECT r;
    GetWindowRect(hWnd, out r);
    return new int[] { r.Left, r.Top, r.Right, r.Bottom };
  }

  public static int[] Cursor() {
    POINT p;
    GetCursorPos(out p);
    return new int[] { p.X, p.Y };
  }

  public static List<IntPtr> TopWindows() {
    List<IntPtr> list = new List<IntPtr>();
    EnumWindows(delegate(IntPtr hWnd, IntPtr lParam) {
      list.Add(hWnd);
      return true;
    }, IntPtr.Zero);
    return list;
  }

  public static List<IntPtr> ChildWindows(IntPtr parent) {
    List<IntPtr> list = new List<IntPtr>();
    EnumChildWindows(parent, delegate(IntPtr hWnd, IntPtr lParam) {
      list.Add(hWnd);
      return true;
    }, IntPtr.Zero);
    return list;
  }
}
"@
Add-Type -TypeDefinition $csCode -ReferencedAssemblies System.Windows.Forms, System.Drawing
[void][Win32Pick]::SetProcessDPIAware()

$whereText = -join ([char[]]@(20445,23384,21040,20309,22788))
$allowText = -join ([char[]]@(20801,35768))
$notAllowText = -join ([char[]]@(19981,20801,35768))
$pickText = -join ([char[]]@(36873,25321,25991,20214,22841))
$cancelText = -join ([char[]]@(21462,28040))
$folderText = -join ([char[]]@(25991,20214,22841))

function Test-OwnsWindow([IntPtr]$h) {
  if ($h -eq [IntPtr]::Zero) { return $false }
  if ([Win32Pick]::PidOf($h) -eq $BrowserPid) { return $true }
  $owner = [Win32Pick]::GetWindow($h, 4)
  if ($owner -ne [IntPtr]::Zero -and [Win32Pick]::PidOf($owner) -eq $BrowserPid) { return $true }
  $ro = [Win32Pick]::GetAncestor($h, 3)
  if ($ro -ne [IntPtr]::Zero -and [Win32Pick]::PidOf($ro) -eq $BrowserPid) { return $true }
  return $false
}

function Get-TargetDialog {
  foreach ($h in [Win32Pick]::TopWindows()) {
    if (-not [Win32Pick]::IsWindowVisible($h)) { continue }
    if ([Win32Pick]::ClassOf($h) -ne '#32770') { continue }
    if (-not [Win32Pick]::TextOf($h).Contains($whereText)) { continue }
    if (Test-OwnsWindow $h) { return $h }
  }
  return [IntPtr]::Zero
}

function Test-OnScreen([int]$x, [int]$y) {
  $pt = New-Object System.Drawing.Point($x, $y)
  foreach ($s in [System.Windows.Forms.Screen]::AllScreens) {
    if ($s.Bounds.Contains($pt)) { return $true }
  }
  return $false
}

function Test-PointInTarget([IntPtr]$rootHwnd, [int]$x, [int]$y) {
  if (-not (Test-OwnsWindow $rootHwnd)) { return $false }
  $pt = New-Object Win32Pick+POINT
  $pt.X = $x
  $pt.Y = $y
  $at = [Win32Pick]::WindowFromPoint($pt)
  if ($at -eq [IntPtr]::Zero) { return $false }
  if ($at -eq $rootHwnd) { return $true }
  if ([Win32Pick]::IsChild($rootHwnd, $at)) { return $true }
  if ([Win32Pick]::GetAncestor($at, 2) -eq $rootHwnd) { return $true }
  if ([Win32Pick]::PidOf($rootHwnd) -eq $BrowserPid -and [Win32Pick]::PidOf($at) -eq $BrowserPid) { return $true }
  return $false
}


function Invoke-RawClick([int]$x, [int]$y) {
  [void][Win32Pick]::SetCursorPos($x, $y)
  Start-Sleep -Milliseconds 90
  $cp = [Win32Pick]::Cursor()
  [Win32Pick]::mouse_event(2, 0, 0, 0, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 50
  [Win32Pick]::mouse_event(4, 0, 0, 0, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 130
  return $cp
}

function Invoke-SafeClick([IntPtr]$rootHwnd, [double]$cx, [double]$cy) {
  $x = [int][math]::Round($cx)
  $y = [int][math]::Round($cy)
  if (-not (Test-OnScreen $x $y)) {
    Log "CLICK_ABORT offscreen $x,$y"
    return $false
  }
  if (-not (Test-PointInTarget $rootHwnd $x $y)) {
    Log "CLICK_ABORT not in target $x,$y"
    return $false
  }
  $cp = Invoke-RawClick $x $y
  Log "CLICK at $x,$y cursor=$($cp -join ',')"
  return $true
}


function Enter-Foreground([IntPtr]$rootHwnd) {
  if (-not [Win32Pick]::IsWindow($rootHwnd)) { return $false }
  for ($try = 0; $try -lt 5; $try++) {
    if ([Win32Pick]::GetForegroundWindow() -eq $rootHwnd) { return $true }
    $fgNow = [Win32Pick]::GetForegroundWindow()
    $myTid = [Win32Pick]::MyTid()
    $fgTid = [Win32Pick]::TidOf($fgNow)
    $tTid = [Win32Pick]::TidOf($rootHwnd)
    [Win32Pick]::keybd_event(135, 0, 0, [UIntPtr]::Zero)
    [Win32Pick]::keybd_event(135, 0, 2, [UIntPtr]::Zero)
    [void][Win32Pick]::AttachThreadInput($myTid, $fgTid, $true)
    [void][Win32Pick]::AttachThreadInput($myTid, $tTid, $true)
    [void][Win32Pick]::BringWindowToTop($rootHwnd)
    [void][Win32Pick]::SetForegroundWindow($rootHwnd)
    [void][Win32Pick]::SetFocus($rootHwnd)
    [void][Win32Pick]::AttachThreadInput($myTid, $tTid, $false)
    [void][Win32Pick]::AttachThreadInput($myTid, $fgTid, $false)
    Start-Sleep -Milliseconds 150
    if ([Win32Pick]::GetForegroundWindow() -eq $rootHwnd) { return $true }

    if ([Win32Pick]::ClassOf($rootHwnd) -eq '#32770') {
      $r = [Win32Pick]::RectOf($rootHwnd)
      $tx = $r[0] + 400
      $ty = $r[1] + 18
      if ((Test-OnScreen $tx $ty) -and (Test-PointInTarget $rootHwnd $tx $ty)) {
        [void](Invoke-RawClick $tx $ty)
        Start-Sleep -Milliseconds 150
      } else {
        Log "Titlebar click skipped"
      }
    }
    if ([Win32Pick]::GetForegroundWindow() -eq $rootHwnd) { return $true }
    Log ("Fg retry " + $try + " fg=" + [Win32Pick]::GetForegroundWindow().ToInt64() + " want=" + $rootHwnd.ToInt64())
  }
  return ([Win32Pick]::GetForegroundWindow() -eq $rootHwnd)
}

function Send-CtrlKey([IntPtr]$rootHwnd, [byte]$vk) {
  if ([Win32Pick]::GetForegroundWindow() -ne $rootHwnd) { return $false }
  [Win32Pick]::keybd_event(17, 0, 0, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 30
  [Win32Pick]::keybd_event($vk, 0, 0, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 30
  [Win32Pick]::keybd_event($vk, 0, 2, [UIntPtr]::Zero)
  [Win32Pick]::keybd_event(17, 0, 2, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 50
  return $true
}


function Set-ClipText([string]$txt) {
  try {
    Set-Clipboard -Value $txt -ErrorAction Stop
    return $true
  } catch {
    Log ("Clipboard ERR: " + $_.Exception.Message)
    return $false
  }
}

function Get-BottomEditHwnd([IntPtr]$dlg) {
  $byId = [IntPtr]::Zero
  $byY = [IntPtr]::Zero
  $maxY = -1
  foreach ($k in [Win32Pick]::ChildWindows($dlg)) {
    if ([Win32Pick]::ClassOf($k) -ne 'Edit') { continue }
    if (-not [Win32Pick]::IsWindowVisible($k)) { continue }
    if ([Win32Pick]::GetDlgCtrlID($k) -eq 1152) { $byId = $k }
    $r = [Win32Pick]::RectOf($k)
    if ($r[1] -gt $maxY) { $maxY = $r[1]; $byY = $k }
  }
  if ($byId -ne [IntPtr]::Zero) { return $byId }
  return $byY
}

function Set-EditValue([IntPtr]$dlg, [IntPtr]$editHwnd, [string]$val) {
  $normVal = $val.TrimEnd('\')
  for ($t = 0; $t -lt 4; $t++) {
    if (-not (Enter-Foreground $dlg)) {
      Log "Edit set: foreground failed"
      Start-Sleep -Milliseconds 300
      continue
    }
    $er = [Win32Pick]::RectOf($editHwnd)
    $ex = ($er[0] + $er[2]) / 2
    $ey = ($er[1] + $er[3]) / 2
    $cOk = Invoke-SafeClick $dlg $ex $ey
    if ($cOk) {
      [void](Send-CtrlKey $dlg 65)
      if (Set-ClipText $val) {
        [void](Send-CtrlKey $dlg 86)
        Start-Sleep -Milliseconds 300
      }
    }
    $got = [Win32Pick]::EditTextOf($editHwnd)
    Log ("Paste try " + $t + ": cur='" + $got + "'")
    if ($got.TrimEnd('\') -ieq $normVal) { return $true }
    [Win32Pick]::SetEditTextRaw($editHwnd, $val)
    Start-Sleep -Milliseconds 200
    $got2 = [Win32Pick]::EditTextOf($editHwnd)
    Log ("Raw set try " + $t + ": cur='" + $got2 + "'")
    if ($got2.TrimEnd('\') -ieq $normVal) { return $true }
  }
  return $false
}


$dlg = [IntPtr]::Zero
for ($i = 0; $i -lt 30; $i++) {
  $dlg = Get-TargetDialog
  if ($dlg -ne [IntPtr]::Zero) { break }
  Start-Sleep -Milliseconds 300
}
Log "Dialog HWND = $($dlg.ToInt64())"
if ($dlg -eq [IntPtr]::Zero) { exit 2 }

$editHwnd = Get-BottomEditHwnd $dlg
Log "Bottom edit HWND = $($editHwnd.ToInt64()) initial='" + [Win32Pick]::EditTextOf($editHwnd) + "'"
$setOk = Set-EditValue $dlg $editHwnd $TargetPath
Log "Set-EditValue result = $setOk final='" + [Win32Pick]::EditTextOf($editHwnd) + "'"

for ($sel = 0; $sel -lt 4 -and [Win32Pick]::IsWindow($dlg); $sel++) {
  [void](Enter-Foreground $dlg)
  $btnOk = [Win32Pick]::GetDlgItem($dlg, 1)
  $br = [Win32Pick]::RectOf($btnOk)
  $bx = ($br[0] + $br[2]) / 2
  $by = ($br[1] + $br[3]) / 2
  $sc = Invoke-SafeClick $dlg $bx $by
  Log "Select click #$sel ok=$sc"
  Start-Sleep -Milliseconds 1500
  if (-not [Win32Pick]::IsWindow($dlg)) { break }
  Log "Dialog still open after select click #$sel; editText='" + [Win32Pick]::EditTextOf($editHwnd) + "'"
}
Log "Dialog IsWindow after select = $([Win32Pick]::IsWindow($dlg))"

$AE = [System.Windows.Automation.AutomationElement]
$scope = [System.Windows.Automation.TreeScope]::Descendants
$cond = New-Object System.Windows.Automation.PropertyCondition($AE::NameProperty, $allowText)

for ($b = 0; $b -lt 20; $b++) {
  $foundCount = 0
  foreach ($h in [Win32Pick]::TopWindows()) {
    $hp = [Win32Pick]::PidOf($h)
    if ($hp -ne $BrowserPid) { continue }
    if (-not [Win32Pick]::IsWindowVisible($h)) { continue }
    try {
      $root = $AE::FromHandle($h)
      $els = $root.FindAll($scope, $cond)
      $foundCount += $els.Count
      for ($i = 0; $i -lt $els.Count; $i++) {
        $el = $els.Item($i)
        $r = $el.Current.BoundingRectangle
        $cls = $el.Current.ClassName
        Log ("Allow el win=" + $h.ToInt64() + " cls=" + $cls + " x=" + $r.X + " y=" + $r.Y + " w=" + $r.Width + " h=" + $r.Height)
        if ($r.Width -le 0 -or $r.Height -le 0) { continue }
        $cx = $r.X + $r.Width / 2
        $cy = $r.Y + $r.Height / 2
        [void](Enter-Foreground $h)
        $ck = Invoke-SafeClick $h $cx $cy
        Log "Allow click ok=$ck"
      }
    } catch {
      Log ("Bubble search err: " + $_.Exception.Message)
    }
  }
  if ($foundCount -eq 0 -and $b -ge 4) { break }
  Start-Sleep -Milliseconds 500
}
exit 0
