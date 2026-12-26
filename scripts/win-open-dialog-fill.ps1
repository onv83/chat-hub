param([string]$Names)
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$sig = @"
using System;
using System.Runtime.InteropServices;
public class ChatHubOpenDlg {
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr FindWindow(string c, string t);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr SendMessage(IntPtr h, uint m, IntPtr w, string l);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
}
"@
Add-Type -TypeDefinition $sig
$h=[IntPtr]::Zero
for($i=0; $i -lt 80; $i++){ $h=[ChatHubOpenDlg]::FindWindow("#32770","Открытие"); if($h -ne [IntPtr]::Zero){ break }; Start-Sleep -Milliseconds 100 }
if($h -eq [IntPtr]::Zero){ "NO_DIALOG"; exit 1 }
$edit=$null; $btn=$null
for($k=0; $k -lt 60 -and (-not $edit); $k++){
  try {
    $el=[System.Windows.Automation.AutomationElement]::FromHandle($h)
    $all=$el.FindAll([System.Windows.Automation.TreeScope]::Descendants,[System.Windows.Automation.Condition]::TrueCondition)
    foreach($e in $all){ $c=$e.Current; if($c.AutomationId -eq "1148" -and $c.ClassName -eq "Edit"){ $edit=$e }; if($c.ClassName -eq "Button" -and $c.Name -eq "Открыть"){ $btn=$e } }
  } catch { }
  if(-not $edit){ Start-Sleep -Milliseconds 250 }
}
if(-not $edit){ "NO_EDIT"; exit 1 }
$he=[IntPtr]$edit.Current.NativeWindowHandle
[void][ChatHubOpenDlg]::SendMessage($he, 0x000C, [IntPtr]::Zero, $Names)
"SET_OK"
if($btn){ $hb=[IntPtr]$btn.Current.NativeWindowHandle; [void][ChatHubOpenDlg]::PostMessage($hb, 0x00F5, [IntPtr]::Zero, [IntPtr]::Zero); "INVOKED" } else { "NO_BTN" }
