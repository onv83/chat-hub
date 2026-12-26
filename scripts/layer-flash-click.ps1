param(
  [Parameter(Mandatory = $true)][int]$ProcessId,
  [double]$XFraction = 0.65,
  [double]$YFraction = 0.55,
  [string]$Button = 'left'
)

# Настоящий клик мышью по окну ChatHub (не CDP-синтетика): только он
# воспроизводит исчезновение native-поверхности <webview> при клике в гостя.
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public class LayerClick {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

  [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(IntPtr hwnd, int attr, out RECT rect, int size);
  [DllImport("user32.dll")] private static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] private static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] private static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
  [DllImport("user32.dll")] private static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);
  [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] private static extern IntPtr GetWindow(IntPtr hWnd, uint cmd);
  [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr hWnd);

  private const uint GW_OWNER = 4;

  public static IntPtr FindMainWindow(int pid) {
    IntPtr best = IntPtr.Zero;
    int bestArea = 0;
    EnumWindows(delegate(IntPtr hWnd, IntPtr lParam) {
      uint owner;
      GetWindowThreadProcessId(hWnd, out owner);
      if (owner != (uint)pid) return true;
      if (!IsWindowVisible(hWnd)) return true;
      if (GetWindow(hWnd, GW_OWNER) != IntPtr.Zero) return true;
      RECT r;
      if (!GetWindowRect(hWnd, out r)) return true;
      int area = (r.Right - r.Left) * (r.Bottom - r.Top);
      if (area > bestArea) { bestArea = area; best = hWnd; }
      return true;
    }, IntPtr.Zero);
    return best;
  }

  public static string Click(int pid, double xFraction, double yFraction, bool right) {
    SetProcessDPIAware();
    IntPtr hwnd = FindMainWindow(pid);
    if (hwnd == IntPtr.Zero) throw new Exception("window not found for pid " + pid);
    SetForegroundWindow(hwnd);
    System.Threading.Thread.Sleep(120);
    RECT r;
    DwmGetWindowAttribute(hwnd, 9, out r, Marshal.SizeOf(typeof(RECT)));
    if (r.Right <= r.Left || r.Bottom <= r.Top) GetWindowRect(hwnd, out r);
    int x = r.Left + (int)Math.Round((r.Right - r.Left) * xFraction);
    int y = r.Top + (int)Math.Round((r.Bottom - r.Top) * yFraction);
    SetCursorPos(x, y);
    System.Threading.Thread.Sleep(80);
    uint down = right ? 0x0008u : 0x0002u;
    uint up = right ? 0x0010u : 0x0004u;
    mouse_event(down, 0, 0, 0, UIntPtr.Zero);
    System.Threading.Thread.Sleep(60);
    mouse_event(up, 0, 0, 0, UIntPtr.Zero);
    return x + "," + y;
  }
}
'@

$point = [LayerClick]::Click($ProcessId, $XFraction, $YFraction, ($Button -eq 'right'))
Write-Output ('clicked=' + $point + ';button=' + $Button)
