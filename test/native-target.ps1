param(
  [Parameter(Mandatory = $true)][string]$ResultFile,
  [Parameter(Mandatory = $true)][string]$TextFile
)

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$form = [System.Windows.Forms.Form]::new()
$form.Text = 'exyle native automation test'
$form.StartPosition = 'Manual'
$form.Location = [System.Drawing.Point]::new(80, 80)
$form.Size = [System.Drawing.Size]::new(420, 230)
$form.TopMost = $true

$button = [System.Windows.Forms.Button]::new()
$button.Text = 'exyle test button'
$button.AccessibleName = 'exyle test button'
$button.Location = [System.Drawing.Point]::new(24, 24)
$button.Size = [System.Drawing.Size]::new(180, 36)
$button.add_Click({ [IO.File]::WriteAllText($ResultFile, 'native click worked') })
$form.Controls.Add($button)

$text = [System.Windows.Forms.TextBox]::new()
$text.Name = 'exyleTextTarget'
$text.AccessibleName = 'exyle text target'
$text.Location = [System.Drawing.Point]::new(24, 84)
$text.Size = [System.Drawing.Size]::new(340, 30)
$text.add_TextChanged({ [IO.File]::WriteAllText($TextFile, $text.Text, [Text.UTF8Encoding]::new($false)) })
$form.Controls.Add($text)

$form.Add_Shown({ $form.Activate() })
[void]$form.ShowDialog()
