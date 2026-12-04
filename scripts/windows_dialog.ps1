param(
    [Parameter(Mandatory)][int]$AppId,
    [Parameter(Mandatory)][string]$Title,
    [Parameter(Mandatory)][string]$FileName
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$element = [Windows.Automation.AutomationElement]
$condition = [Windows.Automation.PropertyCondition]
$root = $element::RootElement
$byPid = $condition::new($element::ProcessIdProperty, $AppId)
$byTitle = $condition::new($element::NameProperty, $Title)
$target = [Windows.Automation.AndCondition]::new($byPid, $byTitle)
$deadline = [DateTime]::UtcNow.AddSeconds(22)
do {
    $dialog = $root.FindFirst([Windows.Automation.TreeScope]::Children, $target)
    if ($null -eq $dialog) {
        foreach ($window in $root.FindAll([Windows.Automation.TreeScope]::Children, $byPid)) {
            $dialog = $window.FindFirst([Windows.Automation.TreeScope]::Descendants, $target)
            if ($null -ne $dialog) { break }
        }
    }
    if ($null -ne $dialog) { break }
    Start-Sleep -Milliseconds 150
} while ([DateTime]::UtcNow -lt $deadline)
if ($null -eq $dialog) {
    $windows = $root.FindAll([Windows.Automation.TreeScope]::Children, $byPid)
    $names = @($windows | ForEach-Object { "name=$($_.Current.Name) class=$($_.Current.ClassName) hwnd=$($_.Current.NativeWindowHandle)" }) -join ', ' 
    throw "Dialog '$Title' did not open. App windows: $names"
}

$descendants = [Windows.Automation.TreeScope]::Descendants
$edit = $null
foreach ($id in @('1001', '1148')) {
    $byId = $condition::new($element::AutomationIdProperty, $id)
    $byEdit = $condition::new($element::ControlTypeProperty, [Windows.Automation.ControlType]::Edit)
    $edit = $dialog.FindFirst($descendants, [Windows.Automation.AndCondition]::new($byEdit, $byId))
    if ($null -ne $edit) { break }
}
if ($null -eq $edit) {
    $byEdit = $condition::new($element::ControlTypeProperty, [Windows.Automation.ControlType]::Edit)
    $edit = $dialog.FindFirst($descendants, $byEdit)
}
if ($null -eq $edit) { throw 'The dialog filename edit field was not found.' }
$edit.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).SetValue($FileName)
$button = $dialog.FindFirst($descendants, $condition::new($element::AutomationIdProperty, '1'))
if ($null -eq $button) { throw 'The dialog confirmation button was not found.' }
$button.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
