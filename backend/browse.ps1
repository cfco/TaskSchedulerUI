# Native OpenFileDialog helper for TaskSchedulerUI.
param(
    [Parameter(Mandatory = $true)][string]$InputFile,
    [Parameter(Mandatory = $true)][string]$OutputFile
)

$ErrorActionPreference = 'Stop'
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)

try {
    Add-Type -AssemblyName System.Windows.Forms
    $dialog = New-Object System.Windows.Forms.OpenFileDialog
    $dialog.Title = '选择要运行的程序或脚本'
    $dialog.Filter = '可执行文件 (*.exe;*.bat;*.cmd)|*.exe;*.bat;*.cmd|脚本 (*.ps1;*.py;*.js)|*.ps1;*.py;*.js|所有文件 (*.*)|*.*'
    $dialog.CheckFileExists = $true
    if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
        $json = @{ ok = $true; path = $dialog.FileName } | ConvertTo-Json -Depth 3 -Compress
    } else {
        $json = @{ ok = $true; path = '' } | ConvertTo-Json -Depth 3 -Compress
    }
} catch {
    $json = @{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Depth 3 -Compress
}
[System.IO.File]::WriteAllText($OutputFile, $json, $utf8NoBom)
