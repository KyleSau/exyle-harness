param(
  [string]$OutputDir = '',
  [switch]$SelfTest
)

$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
if ($OutputDir) { New-Item -ItemType Directory -Force $OutputDir | Out-Null }

Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms

$source = @'
using System;
using System.Runtime.InteropServices;

public static class ExyleNativeInput {
  [StructLayout(LayoutKind.Sequential)]
  public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint flags; public uint time; public IntPtr extra; }
  [StructLayout(LayoutKind.Sequential)]
  public struct KEYBDINPUT { public ushort vk; public ushort scan; public uint flags; public uint time; public IntPtr extra; }
  [StructLayout(LayoutKind.Sequential)]
  public struct HARDWAREINPUT { public uint message; public ushort low; public ushort high; }
  [StructLayout(LayoutKind.Explicit)]
  public struct UNION { [FieldOffset(0)] public MOUSEINPUT mouse; [FieldOffset(0)] public KEYBDINPUT key; [FieldOffset(0)] public HARDWAREINPUT hardware; }
  [StructLayout(LayoutKind.Sequential)]
  public struct INPUT { public uint type; public UNION data; }

  [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint count, INPUT[] inputs, int size);
  [DllImport("user32.dll", SetLastError = true)] static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
  [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr context);

  const uint MOVE = 0x0001, ABSOLUTE = 0x8000, VIRTUAL = 0x4000;
  const uint LEFT_DOWN = 0x0002, LEFT_UP = 0x0004, RIGHT_DOWN = 0x0008, RIGHT_UP = 0x0010;
  const uint WHEEL = 0x0800, KEY_UP = 0x0002, UNICODE = 0x0004;

  static int Size() { return Marshal.SizeOf(typeof(INPUT)); }
  static void Send(INPUT[] inputs) {
    uint sent = SendInput((uint)inputs.Length, inputs, Size());
    if (sent != inputs.Length) throw new InvalidOperationException("SendInput failed with Win32 error " + Marshal.GetLastWin32Error());
  }
  static INPUT Mouse(int x, int y, uint data, uint flags) {
    INPUT input = new INPUT(); input.type = 0;
    input.data.mouse.dx = x; input.data.mouse.dy = y; input.data.mouse.mouseData = data; input.data.mouse.flags = flags;
    return input;
  }
  static INPUT Absolute(double x, double y) {
    int left = GetSystemMetrics(76), top = GetSystemMetrics(77), width = GetSystemMetrics(78), height = GetSystemMetrics(79);
    int nx = (int)Math.Round((x - left) * 65535.0 / Math.Max(1, width - 1));
    int ny = (int)Math.Round((y - top) * 65535.0 / Math.Max(1, height - 1));
    return Mouse(Math.Max(0, Math.Min(65535, nx)), Math.Max(0, Math.Min(65535, ny)), 0, MOVE | ABSOLUTE | VIRTUAL);
  }
  static INPUT Key(ushort code, uint flags) {
    INPUT input = new INPUT(); input.type = 1; input.data.key.scan = code; input.data.key.flags = flags;
    return input;
  }

  public static string Ping() {
    SetProcessDpiAwarenessContext(new IntPtr(-4));
    IntPtr desktop = OpenInputDesktop(0, false, 0x0100);
    if (desktop == IntPtr.Zero) throw new InvalidOperationException("OpenInputDesktop failed with Win32 error " + Marshal.GetLastWin32Error());
    CloseDesktop(desktop);
    Send(new INPUT[] { Mouse(0, 0, 0, MOVE) });
    return "input-serve";
  }
  public static void Click(double x, double y, bool right, bool twice) {
    INPUT[] inputs = new INPUT[twice ? 6 : 3];
    inputs[0] = Absolute(x, y);
    uint down = right ? RIGHT_DOWN : LEFT_DOWN, up = right ? RIGHT_UP : LEFT_UP;
    inputs[1] = Mouse(0, 0, 0, down); inputs[2] = Mouse(0, 0, 0, up);
    if (twice) { inputs[3] = Mouse(0, 0, 0, down); inputs[4] = Mouse(0, 0, 0, up); inputs[5] = Mouse(0, 0, 0, 0); }
    Send(inputs);
  }
  public static void Scroll(double x, double y, int delta) {
    Send(new INPUT[] { Absolute(x, y), Mouse(0, 0, unchecked((uint)delta), WHEEL) });
  }
  public static void Type(string text) {
    INPUT[] inputs = new INPUT[text.Length * 2];
    for (int i = 0; i < text.Length; i++) {
      inputs[i * 2] = Key(text[i], UNICODE);
      inputs[i * 2 + 1] = Key(text[i], UNICODE | KEY_UP);
    }
    if (inputs.Length > 0) Send(inputs);
  }
}
'@
Add-Type -TypeDefinition $source -Language CSharp

function Num($value) {
  $n = [double]$value
  if ([double]::IsNaN($n) -or [double]::IsInfinity($n)) { return 0 }
  return [Math]::Round($n)
}

function Finite($value) {
  $n = [double]$value
  return (-not [double]::IsNaN($n) -and -not [double]::IsInfinity($n))
}

function Rect($element) {
  $r = $element.Current.BoundingRectangle
  return @{ x = (Num ($r.X + $r.Width / 2)); y = (Num ($r.Y + $r.Height / 2)); width = (Num $r.Width); height = (Num $r.Height) }
}

$actionTypes = @('Button', 'Edit', 'CheckBox', 'RadioButton', 'ComboBox', 'MenuItem', 'TabItem', 'ListItem', 'Hyperlink', 'SplitButton', 'TreeItem')
function Read-Elements($element, [int]$depth, [System.Collections.Generic.List[object]]$items) {
  if ($depth -lt 0 -or $items.Count -ge 250) { return }
  try {
    $children = $element.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
    foreach ($child in $children) {
      if ($items.Count -ge 250) { break }
      $current = $child.Current
      $type = $current.ControlType.ProgrammaticName.Replace('ControlType.', '')
      $r = $current.BoundingRectangle
      $named = [bool]$current.Name -or $type -eq 'Edit'
      if ($named -and -not $current.IsOffscreen -and (Finite $r.Width) -and (Finite $r.Height) -and $r.Width -gt 0 -and $r.Height -gt 0 -and $actionTypes -contains $type) {
        $box = Rect $child
        $name = if ($current.Name) { [string]$current.Name } elseif ($current.AutomationId) { [string]$current.AutomationId } else { 'Text input' }
        $items.Add(@{ name = $name; automationId = [string]$current.AutomationId; type = $type; x = $box.x; y = $box.y; width = $box.width; height = $box.height; pid = $current.ProcessId })
      }
    }
  } catch {}
}

function Windows {
  $windows = @()
  $root = [System.Windows.Automation.AutomationElement]::RootElement
  $children = $root.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)
  foreach ($child in $children) {
    try {
      $current = $child.Current
      if (-not $current.Name) { continue }
      $process = Get-Process -Id $current.ProcessId -ErrorAction SilentlyContinue
      $r = $current.BoundingRectangle
      $windows += @{ title = [string]$current.Name; pid = $current.ProcessId; process = if ($process) { $process.ProcessName } else { '' }; offscreen = [bool]$current.IsOffscreen; x = (Num $r.X); y = (Num $r.Y); width = (Num $r.Width); height = (Num $r.Height) }
    } catch {}
  }
  return @($windows)
}

function Snapshot([string]$directory, [bool]$includeControls, [int]$targetPid = 0) {
  $bounds = [System.Windows.Forms.SystemInformation]::VirtualScreen
  $bitmap = [System.Drawing.Bitmap]::new($bounds.Width, $bounds.Height)
  $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
  $file = Join-Path $directory ('screen-' + [Guid]::NewGuid().ToString('N') + '.png')
  try {
    $graphics.CopyFromScreen($bounds.Left, $bounds.Top, 0, 0, $bitmap.Size)
    $bitmap.Save($file, [System.Drawing.Imaging.ImageFormat]::Png)
  } finally {
    $graphics.Dispose()
    $bitmap.Dispose()
  }
  $items = [System.Collections.Generic.List[object]]::new()
  if ($includeControls) {
    $root = [System.Windows.Automation.AutomationElement]::RootElement
    $children = $root.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)
    foreach ($child in $children) {
      if ($targetPid -and $child.Current.ProcessId -ne $targetPid) { continue }
      Read-Elements $child 6 $items
    }
  }
  return @{ screenshot = $file; width = $bounds.Width; height = $bounds.Height; left = $bounds.Left; top = $bounds.Top; coordinates = 'physical pixels'; controls = @($items) }
}

function Invoke-Request($request) {
  $op = [string]$request.op
  switch ($op) {
    'ping' { return @{ capability = [ExyleNativeInput]::Ping(); platform = 'win32' } }
    'windows' { return @{ windows = @(Windows) } }
    'snapshot' { return (Snapshot $OutputDir ([bool]$request.controls) ([int]$request.pid)) }
    'click' {
      [ExyleNativeInput]::Click([double]$request.x, [double]$request.y, [bool]$request.right, [bool]$request.twice)
      return @{ clicked = $true; x = $request.x; y = $request.y }
    }
    'scroll' {
      [ExyleNativeInput]::Scroll([double]$request.x, [double]$request.y, [int]$request.delta)
      return @{ scrolled = $true }
    }
    'type' {
      $text = [string]$request.text
      if ($text.Length -gt 10000) { throw 'Text is limited to 10,000 characters per action.' }
      [ExyleNativeInput]::Type($text)
      return @{ typedCharacters = $text.Length }
    }
    'key' {
      $keys = [string]$request.keys
      if ($keys.Length -gt 80) { throw 'The key chord is too long.' }
      [System.Windows.Forms.SendKeys]::SendWait($keys)
      return @{ pressed = $keys }
    }
    'launch' {
      $path = [string]$request.path
      $start = [System.Diagnostics.ProcessStartInfo]::new()
      $start.FileName = $path
      $start.UseShellExecute = $true
      if ($request.arguments) { $start.Arguments = [string]$request.arguments }
      $process = [System.Diagnostics.Process]::Start($start)
      return @{ launched = $path; pid = $process.Id }
    }
    default { throw "Unknown computer operation: $op" }
  }
}

if ($SelfTest) {
  $result = Invoke-Request @{ op = 'ping' }
  [Console]::Out.WriteLine(($result | ConvertTo-Json -Depth 5 -Compress))
  exit 0
}

[ExyleNativeInput]::Ping() | Out-Null
while ($null -ne ($line = [Console]::In.ReadLine())) {
  if (-not $line.Trim()) { continue }
  try {
    $request = $line | ConvertFrom-Json
    $result = Invoke-Request $request
    $reply = @{ ok = $true; result = $result }
  } catch {
    $reply = @{ ok = $false; error = $_.Exception.Message }
  }
  [Console]::Out.WriteLine(($reply | ConvertTo-Json -Depth 8 -Compress))
}
