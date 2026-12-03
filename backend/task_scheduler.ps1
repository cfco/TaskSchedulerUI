# Windows Task Scheduler bridge for TaskSchedulerUI
# All communication happens through JSON files to avoid encoding / quoting problems.
param(
    [Parameter(Mandatory = $true)][string]$InputFile,
    [Parameter(Mandatory = $true)][string]$OutputFile
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)

function Write-Result {
    param([hashtable]$Result)
    $json = $Result | ConvertTo-Json -Depth 12 -Compress
    [System.IO.File]::WriteAllText($OutputFile, $json, $utf8NoBom)
}

function Fail {
    param([string]$Message)
    Write-Result @{ ok = $false; error = $Message }
    exit 0
}

function Fmt-Date {
    param($Value)
    if ($null -eq $Value) { return $null }
    if ($Value -is [string]) {
        if ([string]::IsNullOrWhiteSpace($Value)) { return $null }
        try { $Value = [datetime]::Parse($Value, [Globalization.CultureInfo]::InvariantCulture) } catch { return $Value }
    }
    if ($Value -lt [datetime]'1601-01-01') { return $null }
    return $Value.ToString('yyyy-MM-dd HH:mm:ss', [Globalization.CultureInfo]::InvariantCulture)
}

function Get-TaskByKey {
    param($Payload, [string]$NameKey = 'name', [string]$PathKey = 'path')
    $name = [string]$Payload.$NameKey
    $taskPath = [string]$Payload.$PathKey
    return Get-ScheduledTask | Where-Object {
        $_.TaskName -eq $name -and $_.TaskPath -eq $taskPath
    } | Select-Object -First 1
}

function Normalize-TaskPath {
    param([string]$Value)
    if ([string]::IsNullOrWhiteSpace($Value)) { return '\' }
    $Value = $Value.Trim()
    if (-not $Value.StartsWith('\')) { $Value = '\' + $Value }
    if (-not $Value.EndsWith('\')) { $Value = $Value + '\' }
    return $Value
}

function Convert-Trigger {
    param($Trigger)
    if ($null -eq $Trigger) { return $null }
    $className = [string]$Trigger.CimClass.CimClassName
    $type = $className -replace '^MSFT_Task', '' -replace 'Trigger$', ''
    $start = Fmt-Date $Trigger.StartBoundary
    $days = @()
    if ($null -ne $Trigger.DaysOfWeek) {
        foreach ($d in $Trigger.DaysOfWeek) { $days += [string]$d }
    }
    $repetition = $null
    $repetitionDuration = $null
    if ($null -ne $Trigger.Repetition) {
        $repetition = [string]$Trigger.Repetition.Interval
        # Windows 用 Duration（ISO8601 持续时间）存储重复时长，不是 StopBoundary
        $durationValue = [string]$Trigger.Repetition.Duration
        if (-not [string]::IsNullOrWhiteSpace($durationValue)) {
            $daysMatch = [regex]::Match($durationValue, '(\d+)D')
            $durationDays = if ($daysMatch.Success) { [int]$daysMatch.Groups[1].Value } else { 0 }
            # 3650 天是我们写入的“近似无限”，不当作用户设置的结束时间
            if ($durationDays -lt 3000) { $repetitionDuration = $durationValue }
        }
    }
    $repeatText = ''
    if ($repetition -match '^PT(\d+)H$') {
        $repeatText = "每 $($Matches[1]) 小时"
    } elseif ($repetition -match '^PT(\d+)M$') {
        $repeatText = "每 $($Matches[1]) 分钟"
    } elseif ($repetition -match '^P(\d+)D$') {
        $repeatText = "每 $($Matches[1]) 天"
    } elseif (-not [string]::IsNullOrWhiteSpace($repetition)) {
        $repeatText = "每 $repetition"
    }
    $text = switch ($type) {
        'Time'     { if ($repeatText) { "$repeatText（自 $start 起）" } else { "一次性：$start" } }
        'Daily'    { "每天 $start（每 $($Trigger.DaysInterval) 天）" }
        'Weekly'   { "每周 $start $($days -join '、')" }
        'Logon'    { '用户登录时' }
        'Boot'     { '计算机启动时' }
        'Idle'     { '计算机空闲时' }
        'Event'    { '发生特定事件时' }
        'SessionStateChange' { '会话状态改变时' }
        default    { $type }
    }
    return [PSCustomObject]@{
        type              = $type
        start             = $start
        daysInterval      = [int]$Trigger.DaysInterval
        weeksInterval     = [int]$Trigger.WeeksInterval
        daysOfWeek        = $days
        repetitionInterval = $repetition
        repetitionDuration = $repetitionDuration
        text              = $text
    }
}

function Get-TaskSummary {
    param($Task)
    $info = $null
    try { $info = Get-ScheduledTaskInfo -InputObject $Task -ErrorAction SilentlyContinue } catch { }
    $triggerList = @()
    foreach ($trg in $Task.Triggers) { $triggerList += (Convert-Trigger $trg) }
    $actionList = @()
    foreach ($act in $Task.Actions) {
        $actionList += [PSCustomObject]@{
            execute          = [string]$act.Execute
            arguments        = [string]$act.Arguments
            workingDirectory = [string]$act.WorkingDirectory
        }
    }
    return [PSCustomObject]@{
        name              = [string]$Task.TaskName
        path              = [string]$Task.TaskPath
        state             = [string]$Task.State
        description       = [string]$Task.Description
        author            = [string]$Task.Author
        runAs             = [string]$Task.Principal.UserId
        logonType         = [string]$Task.Principal.LogonType
        runLevel          = [string]$Task.Principal.RunLevel
        triggers          = $triggerList
        actions           = $actionList
        lastRunTime       = Fmt-Date $info.LastRunTime
        lastResult        = if ($null -eq $info) { $null } else { [int]$info.LastTaskResult }
        nextRunTime       = Fmt-Date $info.NextRunTime
        missedRuns        = if ($null -eq $info) { 0 } else { [int]$info.NumberOfMissedRuns }
    }
}

function Build-Trigger {
    param($TriggerPayload)
    $triggerType = [string]$TriggerPayload.type
    $timeString = [string]$TriggerPayload.time
    if ([string]::IsNullOrWhiteSpace($timeString)) { $timeString = '09:00' }
    $timeValue = [datetime]::ParseExact($timeString, 'HH:mm', [Globalization.CultureInfo]::InvariantCulture)
    $dateString = [string]$TriggerPayload.date
    if ([string]::IsNullOrWhiteSpace($dateString)) { $dateString = (Get-Date).ToString('yyyy-MM-dd') }
    $startValue = [datetime]::ParseExact("$dateString $timeString", 'yyyy-MM-dd HH:mm', [Globalization.CultureInfo]::InvariantCulture)

    switch ($triggerType) {
        'once' {
            return New-ScheduledTaskTrigger -Once -At $startValue
        }
        'daily' {
            $interval = [int]$TriggerPayload.daysInterval
            if ($interval -lt 1) { $interval = 1 }
            return New-ScheduledTaskTrigger -Daily -At $timeValue -DaysInterval $interval
        }
        'weekly' {
            $days = @()
            foreach ($d in $TriggerPayload.daysOfWeek) { $days += [string]$d }
            if ($days.Count -eq 0) { $days = @('Monday') }
            $weeks = [int]$TriggerPayload.weeksInterval
            if ($weeks -lt 1) { $weeks = 1 }
            return New-ScheduledTaskTrigger -Weekly -At $timeValue -DaysOfWeek $days -WeeksInterval $weeks
        }
        { $_ -in @('hourly', 'repeat') } {
            $unit = [string]$TriggerPayload.intervalUnit
            if ([string]::IsNullOrWhiteSpace($unit)) { $unit = 'hour' }
            $value = 0
            if ($triggerType -eq 'hourly' -and $null -eq $TriggerPayload.intervalValue) {
                $value = [int]$TriggerPayload.hoursInterval
            } else {
                $value = [int]$TriggerPayload.intervalValue
            }
            if ($value -lt 1) { $value = 1 }
            switch ($unit) {
                'minute' { $span = New-TimeSpan -Minutes $value }
                'day'    { $span = New-TimeSpan -Days $value }
                default  { $span = New-TimeSpan -Hours $value }
            }
            # 结束时间可选，不填则近似无限（10 年）
            $duration = New-TimeSpan -Days 3650
            $endDateString = [string]$TriggerPayload.endDate
            $endTimeString = [string]$TriggerPayload.endTime
            if (-not [string]::IsNullOrWhiteSpace($endDateString)) {
                try {
                    $endDate = [datetime]::ParseExact($endDateString, 'yyyy-MM-dd', [Globalization.CultureInfo]::InvariantCulture)
                    if (-not [string]::IsNullOrWhiteSpace($endTimeString)) {
                        $endValue = [datetime]::ParseExact("$endDateString $endTimeString", 'yyyy-MM-dd HH:mm', [Globalization.CultureInfo]::InvariantCulture)
                    } else {
                        $endValue = $endDate.AddDays(1).AddMinutes(-1)
                    }
                    if ($endValue -gt $startValue) { $duration = $endValue - $startValue }
                } catch { $duration = New-TimeSpan -Days 3650 }
            }
            return New-ScheduledTaskTrigger -Once -At $startValue -RepetitionInterval $span -RepetitionDuration $duration
        }
        'atlogon' { return New-ScheduledTaskTrigger -AtLogOn }
        'atstartup' { return New-ScheduledTaskTrigger -AtStartup }
        default { Fail "不支持的触发器类型：$triggerType" }
    }
}

try {
    $raw = [System.IO.File]::ReadAllText($InputFile, [Text.Encoding]::UTF8)
    $p = $raw | ConvertFrom-Json
    $action = [string]$p.action

    switch ($action) {
        'list' {
            # 只在需要的文件夹上取运行信息，避免为无关的系统任务逐个调用 Get-ScheduledTaskInfo
            $paths = @($p.paths | Where-Object { -not [string]::IsNullOrWhiteSpace([string]$_) })
            $source = @(Get-ScheduledTask)
            if ($paths.Count -gt 0) {
                $source = @($source | Where-Object { $paths -contains $_.TaskPath })
            }
            $tasks = @()
            foreach ($t in $source) {
                try { $tasks += (Get-TaskSummary $t) } catch { }
            }
            Write-Result @{ ok = $true; tasks = @($tasks) }
        }

        'exportTasks' {
            $paths = @($p.paths | Where-Object { -not [string]::IsNullOrWhiteSpace([string]$_) })
            $source = @(Get-ScheduledTask)
            if ($paths.Count -gt 0) {
                $source = @($source | Where-Object { $paths -contains $_.TaskPath })
            }
            $items = @()
            foreach ($t in $source) {
                try {
                    $xml = [string](Export-ScheduledTask -TaskName $t.TaskName -TaskPath $t.TaskPath)
                    $items += [PSCustomObject]@{
                        name        = [string]$t.TaskName
                        path        = [string]$t.TaskPath
                        xml         = $xml
                        state       = [string]$t.State
                        description = [string]$t.Description
                        enabled     = [bool]$t.Settings.Enabled
                    }
                } catch { }
            }
            Write-Result @{ ok = $true; version = 1; exportedAt = (Get-Date).ToUniversalTime().ToString('o'); tasks = @($items) }
        }

        'detail' {
            $task = Get-TaskByKey $p
            if ($null -eq $task) { Fail "找不到任务：$($p.path)$($p.name)" }
            $summary = Get-TaskSummary $task
            $xml = ''
            try { $xml = [string](Export-ScheduledTask -TaskName $p.name -TaskPath $p.path) } catch { $xml = '（无法导出 XML）' }
            $settings = [PSCustomObject]@{
                enabled            = [bool]$task.Settings.Enabled
                hidden             = [bool]$task.Settings.Hidden
                startWhenAvailable = [bool]$task.Settings.StartWhenAvailable
                runOnlyIfIdle      = [bool]$task.Settings.RunOnlyIfIdle
                wakeToRun          = [bool]$task.Settings.WakeToRun
                executionTimeLimit = [string]$task.Settings.ExecutionTimeLimit
                multipleInstances  = [string]$task.Settings.MultipleInstances
                priority           = [int]$task.Settings.Priority
            }
            Write-Result @{ ok = $true; task = $summary; settings = $settings; xml = $xml }
        }

        { $_ -in @('create', 'update') } {
            $name = ([string]$p.name).Trim()
            if ([string]::IsNullOrWhiteSpace($name)) { Fail '任务名称不能为空。' }
            if ($name -match '[\\/:*?"<>|]') { Fail '任务名称不能包含 \ / : * ? " < > | 等字符。' }
            $taskPath = Normalize-TaskPath ([string]$p.path)

            # action
            $execute = ([string]$p.actionCmd.execute).Trim()
            if ([string]::IsNullOrWhiteSpace($execute)) { Fail '请填写要运行的程序或脚本。' }
            $actionParams = @{ Execute = $execute }
            if (-not [string]::IsNullOrWhiteSpace([string]$p.actionCmd.arguments)) {
                $actionParams.Argument = [string]$p.actionCmd.arguments
            }
            if (-not [string]::IsNullOrWhiteSpace([string]$p.actionCmd.workingDirectory)) {
                $actionParams.WorkingDirectory = [string]$p.actionCmd.workingDirectory
            }
            $act = New-ScheduledTaskAction @actionParams

            # triggers：新版本用 triggers 数组，旧版本单 trigger 也能兼容
            $triggers = @()
            $payloadTriggers = @()
            if ($null -ne $p.triggers) {
                $payloadTriggers = @($p.triggers)
            } elseif ($null -ne $p.trigger) {
                $payloadTriggers = @($p.trigger)
            }
            foreach ($tr in $payloadTriggers) {
                $built = Build-Trigger $tr
                if ($null -ne $built) { $triggers += $built }
            }
            if ($triggers.Count -eq 0) { Fail '请至少保留一个触发器。' }

            # principal
            $runLevel = if ($p.highest) { 'Highest' } else { 'Limited' }
            if ([string]$p.account -eq 'system') {
                $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel $runLevel
            } else {
                $principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel $runLevel
            }

            # settings
            $settings = New-ScheduledTaskSettingsSet
            $settings.Hidden = [bool]$p.hidden
            $settings.StartWhenAvailable = [bool]$p.startWhenAvailable

            if ($action -eq 'update') {
                $originalName = [string]$p.originalName
                $originalPath = Normalize-TaskPath ([string]$p.originalPath)
                $renamed = ($originalName -ne $name) -or ($originalPath -ne $taskPath)
                if ($renamed) {
                    if (-not $p.allowOverwrite) {
                        $existing = Get-TaskByKey @{ name = $name; path = $taskPath }
                        if ($null -ne $existing) {
                            Write-Result @{ ok = $false; exists = $true; error = "目标位置已有任务「$name」（$taskPath），覆盖将替换它，此操作无法撤销。" }
                            exit 0
                        }
                    }
                    Register-ScheduledTask -TaskName $name -TaskPath $taskPath -Action $act -Trigger $triggers -Principal $principal -Settings $settings -Description ([string]$p.description) -Force | Out-Null
                    $oldTask = Get-TaskByKey @{ name = $originalName; path = $originalPath }
                    if ($null -ne $oldTask) { Unregister-ScheduledTask -InputObject $oldTask -Confirm:$false }
                } else {
                    Register-ScheduledTask -TaskName $name -TaskPath $taskPath -Action $act -Trigger $triggers -Principal $principal -Settings $settings -Description ([string]$p.description) -Force | Out-Null
                }
            } else {
                if (-not $p.allowOverwrite) {
                    $existing = Get-TaskByKey @{ name = $name; path = $taskPath }
                    if ($null -ne $existing) {
                        Write-Result @{ ok = $false; exists = $true; error = "任务「$name」已存在于 $taskPath ，覆盖将替换它的触发器、操作和设置，此操作无法撤销。" }
                        exit 0
                    }
                }
                Register-ScheduledTask -TaskName $name -TaskPath $taskPath -Action $act -Trigger $triggers -Principal $principal -Settings $settings -Description ([string]$p.description) -Force | Out-Null
            }
            Write-Result @{ ok = $true; name = $name; path = $taskPath }
        }

        'delete' {
            $task = Get-TaskByKey $p
            if ($null -eq $task) { Fail '任务已不存在。' }
            Unregister-ScheduledTask -InputObject $task -Confirm:$false
            Write-Result @{ ok = $true }
        }

        'run' {
            $task = Get-TaskByKey $p
            if ($null -eq $task) { Fail '找不到任务。' }
            Start-ScheduledTask -InputObject $task
            Write-Result @{ ok = $true }
        }

        'enable' {
            $task = Get-TaskByKey $p
            if ($null -eq $task) { Fail '找不到任务。' }
            Enable-ScheduledTask -InputObject $task | Out-Null
            Write-Result @{ ok = $true }
        }

        'disable' {
            $task = Get-TaskByKey $p
            if ($null -eq $task) { Fail '找不到任务。' }
            Disable-ScheduledTask -InputObject $task | Out-Null
            Write-Result @{ ok = $true }
        }

        'importTasks' {
            $conflict = [string]$p.conflict
            if ([string]::IsNullOrWhiteSpace($conflict)) { $conflict = 'skip' }
            if ($conflict -notin @('skip', 'overwrite', 'rename')) { Fail '不支持的同名任务处理方式。' }
            $remapUser = [bool]$p.remapUser
            $items = @($p.tasks)
            if ($items.Count -eq 0) { Fail '备份文件中没有任务。' }
            $created = 0; $skipped = 0; $failed = 0; $errors = @()
            $stamp = Get-Date -Format 'MMddHHmm'

            foreach ($item in $items) {
                $name = ([string]$item.name).Trim()
                $taskPath = Normalize-TaskPath ([string]$item.path)
                $xmlText = [string]$item.xml
                if ([string]::IsNullOrWhiteSpace($name) -or [string]::IsNullOrWhiteSpace($xmlText)) {
                    $failed++
                    $errors += '备份中存在名称或 XML 为空的任务'
                    continue
                }

                $targetName = $name
                $existing = Get-TaskByKey @{ name = $name; path = $taskPath }
                if ($null -ne $existing) {
                    if ($conflict -eq 'skip') { $skipped++; continue }
                    if ($conflict -eq 'rename') { $targetName = "$name (恢复 $stamp)" }
                }

                try {
                    if ($remapUser) {
                        $doc = New-Object System.Xml.XmlDocument
                        $doc.LoadXml($xmlText)
                        $ns = New-Object System.Xml.XmlNamespaceManager($doc.NameTable)
                        $ns.AddNamespace('t', 'http://schemas.microsoft.com/windows/2004/02/mit/task')
                        foreach ($principal in $doc.SelectNodes('//t:Principals/t:Principal', $ns)) {
                            $logonNode = $principal.SelectSingleNode('t:LogonType', $ns)
                            if ($null -ne $logonNode -and $logonNode.InnerText -eq 'ServiceAccount') { continue }
                            $userNode = $principal.SelectSingleNode('t:UserId', $ns)
                            if ($null -ne $userNode) { $userNode.InnerText = [string]$env:USERNAME }
                        }
                        $xmlText = $doc.OuterXml
                    }
                    Register-ScheduledTask -TaskName $targetName -TaskPath $taskPath -Xml $xmlText -Force | Out-Null
                    if ($item.PSObject.Properties.Name -contains 'enabled' -and [bool]$item.enabled -eq $false) {
                        Disable-ScheduledTask -TaskName $targetName -TaskPath $taskPath -ErrorAction SilentlyContinue | Out-Null
                    }
                    $created++
                } catch {
                    $failed++
                    $errors += "$targetName : $($_.Exception.Message)"
                }
            }
            Write-Result @{ ok = $true; created = $created; skipped = $skipped; failed = $failed; errors = @($errors) }
        }

        'createFolder' {
            $rawPath = ([string]$p.path).Trim()
            if ([string]::IsNullOrWhiteSpace($rawPath) -or $rawPath -eq '\') { Fail '请填写有效的文件夹名称（根目录无需创建）。' }
            if (-not $rawPath.StartsWith('\')) { $rawPath = '\' + $rawPath }
            $segments = @($rawPath.Split('\') | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
            if ($segments.Count -eq 0) { Fail '请填写有效的文件夹名称。' }
            foreach ($seg in $segments) {
                if ($seg -match '[\\/:*?"<>|]') { Fail ('文件夹名称不能包含 \ / : * ? " < > | 等字符：' + $seg) }
            }
            try {
                $service = New-Object -ComObject Schedule.Service
                $service.Connect()
                $folder = $service.GetFolder('\')
                foreach ($seg in $segments) {
                    try {
                        $existing = $folder.GetFolder($seg)
                        $folder = $existing
                    } catch {
                        $folder = $folder.CreateFolder($seg)
                    }
                }
                $normalized = '\' + ($segments -join '\') + '\'
                Write-Result @{ ok = $true; path = $normalized }
            } catch {
                Fail $_.Exception.Message
            }
        }

        'history' {
            $name = [string]$p.name
            # 用「文件夹+任务名」的完整路径匹配，避免短名字误匹配到别的任务
            $fullName = "$([string]$p.path)$name"
            $events = @()
            try {
                $all = Get-WinEvent -FilterHashtable @{
                    LogName   = 'Microsoft-Windows-TaskScheduler/Operational'
                    StartTime = (Get-Date).AddDays(-30)
                } -MaxEvents 500 -ErrorAction Stop
                $needle = $fullName.ToLower()
                $events = @($all | Where-Object { $_.Message -and $_.Message.ToLower().Contains($needle) } | Select-Object -First 30 | ForEach-Object {
                    [PSCustomObject]@{
                        time    = $_.TimeCreated.ToString('yyyy-MM-dd HH:mm:ss', [Globalization.CultureInfo]::InvariantCulture)
                        id      = [int]$_.Id
                        level   = [string]$_.LevelDisplayName
                        message = ([string]$_.Message -replace '\s+', ' ').Trim()
                    }
                })
            } catch {
                Fail '任务历史记录未启用。可在任务计划程序右侧面板点击“启用历史记录”后重试。'
            }
            Write-Result @{ ok = $true; events = @($events) }
        }

        default { Fail "未知操作：$action" }
    }
} catch {
    Fail ($_.Exception.Message)
}
