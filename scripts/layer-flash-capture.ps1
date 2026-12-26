param(
  [Parameter(Mandatory = $true)][int]$ProcessId,
  [Parameter(Mandatory = $true)][string]$Out,
  [int]$DurationMs = 9000,
  [int]$SaveEvery = 10,
  [string]$Mode = 'print',
  [string]$ReadyFile = '',
  # Область «области чата» в координатах кадра: x,y,w,h. Считаем в ней
  # однородный фон оболочки: исчезновение native-поверхности webview видно как
  # «плоский кадр» (пользователь описывает его как чёрную/серую область).
  [string]$Region = ''
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;

public class LayerFrame {
  public int Width, Height, Magenta, Lime, Black, Blue, Flat, Region;
  private Bitmap bitmap;
  public void Attach(Bitmap value) { bitmap = value; }
  public void Save(string path) { if (bitmap != null) bitmap.Save(path, ImageFormat.Png); }
  public void Dispose() { if (bitmap != null) { bitmap.Dispose(); bitmap = null; } }
}

public class LayerCapture {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

  [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(IntPtr hwnd, int attr, out RECT rect, int size);
  [DllImport("user32.dll")] private static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] private static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] private static extern bool ShowWindow(IntPtr hWnd, int command);
  [DllImport("user32.dll")] private static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] private static extern bool PrintWindow(IntPtr hWnd, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] private static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);
  [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] private static extern IntPtr GetWindow(IntPtr hWnd, uint cmd);

  private const uint SWP_NOSIZE = 0x0001;
  private const uint SWP_NOMOVE = 0x0002;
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

  public static void Prepare(IntPtr hwnd) {
    SetProcessDPIAware();
    ShowWindow(hwnd, 9);
    SetWindowPos(hwnd, new IntPtr(-1), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE);
    BringWindowToTop(hwnd);
    SetForegroundWindow(hwnd);
  }

  public static void Release(IntPtr hwnd) {
    SetWindowPos(hwnd, new IntPtr(-2), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE);
  }

  public static LayerFrame Capture(IntPtr hwnd, bool print, int rx, int ry, int rw, int rh) {
    RECT r;
    DwmGetWindowAttribute(hwnd, 9, out r, Marshal.SizeOf(typeof(RECT)));
    if (r.Right <= r.Left || r.Bottom <= r.Top) GetWindowRect(hwnd, out r);
    int w = r.Right - r.Left;
    int h = r.Bottom - r.Top;
    var frame = new LayerFrame { Width = w, Height = h };
    var bmp = new Bitmap(w, h, PixelFormat.Format32bppArgb);
    using (var graphics = Graphics.FromImage(bmp)) {
      bool printed = false;
      if (print) {
        IntPtr hdc = graphics.GetHdc();
        try { printed = PrintWindow(hwnd, hdc, 2); } finally { graphics.ReleaseHdc(hdc); }
      }
      // PrintWindow берёт поверхность самого окна даже под другим окном;
      // CopyFromScreen — реальный экран (ловит и native-слои).
      if (!printed) graphics.CopyFromScreen(r.Left, r.Top, 0, 0, new Size(w, h));
    }
    var data = bmp.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
    try {
      int stride = data.Stride;
      byte[] buffer = new byte[stride * h];
      Marshal.Copy(data.Scan0, buffer, 0, buffer.Length);
      int magenta = 0, lime = 0, black = 0, blue = 0, flat = 0, region = 0;
      for (int y = 0; y < h; y += 2) {
        int row = y * stride;
        for (int x = 0; x < w; x += 2) {
          int i = row + x * 4;
          byte b = buffer[i];
          byte g = buffer[i + 1];
          byte rr = buffer[i + 2];
          if (rr > 200 && g < 70 && b > 200) magenta++;
          else if (rr < 70 && g > 200 && b < 70) lime++;
          else if (rr < 12 && g < 12 && b < 12) black++;
          else if (rr < 60 && g < 60 && b > 140) blue++;
          // «Плоский кадр»: фон оболочки (--bg #1e1f22 / #212121) в области
          // чата. Исчезнувшая native-поверхность webview даёт именно его.
          if (rx >= 0 && x >= rx && x < rx + rw && y >= ry && y < ry + rh) {
            region++;
            if (rr >= 26 && rr <= 40 && g >= 26 && g <= 40 && b >= 26 && b <= 44 && (rr - g) <= 4 && (b - g) <= 8) flat++;
          }
        }
      }
      frame.Magenta = magenta;
      frame.Lime = lime;
      frame.Black = black;
      frame.Blue = blue;
      frame.Flat = flat;
      frame.Region = region;
    } finally {
      bmp.UnlockBits(data);
    }
    frame.Attach(bmp);
    return frame;
  }
}
'@ -ReferencedAssemblies System.Drawing

$hwnd = [LayerCapture]::FindMainWindow($ProcessId)
if ($hwnd -eq [IntPtr]::Zero) { throw "window not found for pid $ProcessId" }
[LayerCapture]::Prepare($hwnd)

# Область чата в координатах кадра. Пустая строка — не считать «плоские» пиксели.
$rx = -1; $ry = -1; $rw = 0; $rh = 0
if ($Region) {
  $parts = $Region.Split(',')
  if ($parts.Length -eq 4) {
    $rx = [int]$parts[0]; $ry = [int]$parts[1]; $rw = [int]$parts[2]; $rh = [int]$parts[3]
  }
}

New-Item -ItemType Directory -Force -Path $Out | Out-Null
$csv = Join-Path $Out 'frames.csv'
"frame;ms;magenta;lime;black;blue;width;height;saved;flat;region" | Set-Content -Encoding UTF8 $csv
if ($ReadyFile) { Set-Content -Encoding ASCII -Path $ReadyFile -Value 'ready' }

$watch = [System.Diagnostics.Stopwatch]::StartNew()
$index = 0
try {
  while ($watch.ElapsedMilliseconds -lt $DurationMs) {
    $frame = [LayerCapture]::Capture($hwnd, ($Mode -ne 'screen'), $rx, $ry, $rw, $rh)
    $flatShare = if ($frame.Region -gt 0) { $frame.Flat / $frame.Region } else { 0 }
    $save = ($frame.Magenta -gt 300) -or ($frame.Lime -gt 300) -or ($frame.Black -gt 20000) -or ($flatShare -gt 0.8) -or (($index % $SaveEvery) -eq 0)
    $saved = 0
    if ($save) {
      $path = Join-Path $Out ('frame_{0:D5}.png' -f $index)
      $frame.Save($path)
      $saved = 1
    }
    ('{0};{1};{2};{3};{4};{5};{6};{7};{8};{9};{10}' -f $index, $watch.ElapsedMilliseconds, $frame.Magenta, $frame.Lime, $frame.Black, $frame.Blue, $frame.Width, $frame.Height, $saved, $frame.Flat, $frame.Region) |
      Add-Content -Encoding UTF8 $csv
    $frame.Dispose()
    $index++
    Start-Sleep -Milliseconds 5
  }
} finally {
  [LayerCapture]::Release($hwnd)
}
Write-Output "frames=$index"
