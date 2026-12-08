<#
.SYNOPSIS
  Проверка HTTP-сервиса 1С «ОС_API» для приёмки тестового стенда (ONEC_MODE=os_api, ADR-126): только чтение. [Администратор]

.DESCRIPTION
  По образцу ext\tools\check-api.ps1 заказчика (расширение ОС_API 0.2.64), но только GET-запросы: проверочные
  POST-запросы образца (-TestOrder, -TestRegistration, -TestShipment) сюда не перенесены — записей в 1С скрипт не делает.

  Методы (как в Module.bsl 0.2.64): /ping (версия расширения), /items, /characteristics, /units, /barcodes,
  /warehouses, /price-types, /prices?priceType=<id>, /stock, /item-files, /orders?limit=1, /employees (сотрудники),
  /customers?phone=<тестовый номер> и для единственного найденного клиента /customers/<id>/balance и /bonus.
  По каждому печатается HTTP-код, время и число записей (items). Данные клиентов и сотрудников (имена, телефоны, суммы)
  не печатаются. Версия расширения (/ping → extensionVersion) сравнивается с минимальной (ниже — ошибка) и
  проверенной (выше — предупреждение); значения — ONEC_OSAPI_MIN_VERSION / ONEC_OSAPI_TESTED_VERSION из
  config\worker.env (или api.env), иначе как в pos-api по умолчанию (0.2.9 и 0.2.64), или параметры.

  Вход — Basic, логин и пароль из <InstallRoot>\secrets\onec_user и secrets\onec_password (кладёт
  import-onec-credentials.ps1); значения на экран и в журнал не выводятся. Адрес — корень публикации 1С
  (например http://localhost/uk_main_fr; http:// — только этот же сервер): параметр -BaseUrl или onecOsApiBaseUrl из
  config\install.json; путь сервиса hs/os/api/v1 добавляется сам. Перенаправления не выполняются (пароль не уходит на
  другой адрес). Журнал — logs\check-onec-osapi-*.log.

  Код выхода: 0 — все запросы успешны и версия не ниже минимальной; 1 — есть ошибка.

.PARAMETER TestPhone
  Телефон тестового клиента 996XXXXXXXXX для /customers?phone= (номер не печатается). Без него поиск клиента,
  долг и бонусы пропускаются (предупреждение).

.PARAMETER PriceTypeId
  Вид цен для /prices. Без него — первый из ONEC_OSAPI_PRICE_TYPES (config\worker.env), иначе первый из /price-types.

.EXAMPLE
  # PowerShell «от имени администратора» на сервере стенда:
  D:\Optomstroy\current\scripts\check-onec-osapi.ps1 -TestPhone 996700000001
#>
[CmdletBinding()]
param(
    [string]$InstallRoot = 'D:\Optomstroy',
    [string]$BaseUrl = '',
    [string]$TestPhone = '',
    [string]$PriceTypeId = '',
    [string]$MinVersion = '',
    [string]$TestedVersion = '',
    [ValidateRange(5, 900)][int]$TimeoutSec = 300
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'OptomstroyCommon.ps1')
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch { }

$L = Get-OpsLayout $InstallRoot
if (Test-Path -LiteralPath $L.Logs -PathType Container) { $null = Initialize-OpsLog $L.Logs 'check-onec-osapi' }

# Настройка из config\worker.env (затем api.env): пусто или нет файла — $null.
function Get-CheckEnvValue([string]$Name) {
    foreach ($f in @('worker.env', 'api.env')) {
        $fp = Join-Path $L.Config $f
        if (-not (Test-Path -LiteralPath $fp)) { continue }
        $pairs = Read-OpsEnvTemplate $fp
        if ($pairs.Contains($Name) -and ([string]$pairs[$Name]).Trim()) { return ([string]$pairs[$Name]).Trim() }
    }
    return $null
}

function ConvertTo-CheckVersion([string]$Text, [string]$What) {
    $t = ([string]$Text).Trim()
    if ($t -notmatch '^\d{1,5}(\.\d{1,5}){1,3}$') { throw "$What`: ожидается номер версии вида 0.2.64, получено «$t»" }
    # Недостающие части — нули, как в pos-api (compareOsApiVersions): 0.3 = 0.3.0. У [version]'0.3' Build = -1,
    # и без дополнения 0.3 оказалась бы меньше 0.3.0.
    while (@($t -split '\.').Count -lt 4) { $t += '.0' }
    return [version]$t
}

$script:checkFailed = $false
$script:auth = $null
$script:api = $null

# Только GET: метод запроса задан здесь один раз и параметром не меняется.
function Invoke-CheckGet([string]$Path) {
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $req = [System.Net.HttpWebRequest]::Create($script:api + $Path)
    $req.Method = 'GET'
    $req.Accept = 'application/json'
    $req.Timeout = $TimeoutSec * 1000
    $req.ReadWriteTimeout = $TimeoutSec * 1000
    $req.AllowAutoRedirect = $false
    $req.Proxy = $null
    $req.Headers.Add('Authorization', $script:auth)
    $resp = $null; $code = 0; $text = ''; $err = $null
    try {
        try { $resp = $req.GetResponse() }
        catch {
            $ex = $_.Exception
            while ($null -ne $ex -and -not ($ex -is [System.Net.WebException])) { $ex = $ex.InnerException }
            if ($null -ne $ex -and $null -ne $ex.Response) { $resp = $ex.Response }
            else { $err = $(if ($null -ne $ex) { $ex.Message } else { $_.Exception.Message }) }
        }
        if ($null -ne $resp) {
            $code = [int]$resp.StatusCode
            $sr = New-Object System.IO.StreamReader($resp.GetResponseStream(), [System.Text.Encoding]::UTF8)
            try { $text = $sr.ReadToEnd() } finally { $sr.Close() }
        }
    } finally { if ($null -ne $resp) { $resp.Close() } }
    $sw.Stop()
    $json = $null
    if ($text) { try { $json = $text | ConvertFrom-Json } catch { } }
    return @{ Path = $Path; Code = $code; Ms = $sw.ElapsedMilliseconds; Kb = [math]::Round([System.Text.Encoding]::UTF8.GetByteCount($text) / 1KB, 1); Json = $json; Error = $err }
}

# Строка результата: код, время, число записей. Ошибка API — только код и сообщение 1С (без данных).
function Show-CheckResult($R, [string]$Label = '', [switch]$NeedItems) {
    if (-not $Label) { $Label = $R.Path }
    $j = $R.Json
    if ($R.Error) { $script:checkFailed = $true; Write-OpsLog ('{0,-34} нет ответа: {1}' -f $Label, $R.Error) 'ERROR'; return $false }
    if ($R.Code -lt 200 -or $R.Code -ge 300) {
        $script:checkFailed = $true
        $why = ''
        if ($null -ne $j -and $null -ne $j.PSObject.Properties['error'] -and $null -ne $j.error) { $why = " $($j.error.code): $($j.error.message)" }
        elseif ($R.Code -eq 401) { $why = ' — логин или пароль 1С не подходят (secrets\onec_user / onec_password)' }
        elseif ($R.Code -eq 403) { $why = ' — у пользователя 1С нет прав на этот метод' }
        Write-OpsLog ('{0,-34} HTTP {1}  {2} мс{3}' -f $Label, $R.Code, $R.Ms, $why) 'ERROR'
        return $false
    }
    if ($null -eq $j) { $script:checkFailed = $true; Write-OpsLog ('{0,-34} HTTP {1}  {2} мс  ответ не JSON' -f $Label, $R.Code, $R.Ms) 'ERROR'; return $false }
    $hasItems = $null -ne $j.PSObject.Properties['items']
    if ($NeedItems -and -not $hasItems) { $script:checkFailed = $true; Write-OpsLog ('{0,-34} HTTP {1}  {2} мс  в ответе нет items' -f $Label, $R.Code, $R.Ms) 'ERROR'; return $false }
    $cnt = $(if ($hasItems) { '  записей: ' + @($j.items).Count } else { '' })
    Write-OpsLog ('{0,-34} HTTP {1}  {2} мс  {3} КБ{4}' -f $Label, $R.Code, $R.Ms, $R.Kb, $cnt) 'OK'
    return $true
}

$failedEarly = $true
try {
    # Адрес публикации 1С.
    if (-not $BaseUrl) {
        $ij = Read-OpsJson $L.InstallJson
        if ($null -ne $ij -and $null -ne $ij.PSObject.Properties['onecOsApiBaseUrl'] -and $ij.onecOsApiBaseUrl) { $BaseUrl = [string]$ij.onecOsApiBaseUrl }
        else { throw "адрес публикации 1С не задан: укажите -BaseUrl http://localhost/<публикация> или установите стенд с -StandOnecOsApi (onecOsApiBaseUrl в $($L.InstallJson))" }
    }
    try { $root = ConvertTo-OpsOsApiBaseUrl $BaseUrl } catch { throw ($_.Exception.Message -replace '^-StandOnecOsApi:', 'адрес ОС_API (-BaseUrl или onecOsApiBaseUrl):') }
    $script:api = $root + '/' + $script:OpsOsApiDefaultPath
    if ($TestPhone -and $TestPhone -notmatch '^996\d{9}$') { throw '-TestPhone: ожидается номер вида 996XXXXXXXXX (12 цифр)' }

    if (-not $MinVersion) { $MinVersion = Get-CheckEnvValue 'ONEC_OSAPI_MIN_VERSION' }
    if (-not $MinVersion) { $MinVersion = '0.2.9' }
    if (-not $TestedVersion) { $TestedVersion = Get-CheckEnvValue 'ONEC_OSAPI_TESTED_VERSION' }
    if (-not $TestedVersion) { $TestedVersion = '0.2.64' }
    $vMin = ConvertTo-CheckVersion $MinVersion 'минимальная версия'
    $vTested = ConvertTo-CheckVersion $TestedVersion 'проверенная версия'
    # Для вывода — номера как заданы (сравнение — по дополненным нулями [version]).
    $sMin = ([string]$MinVersion).Trim(); $sTested = ([string]$TestedVersion).Trim()

    # Логин и пароль 1С — только в память (заголовок Authorization), не на экран и не в журнал.
    foreach ($s in $script:OpsOnecCredentialFiles) {
        if (-not (Test-Path -LiteralPath (Join-Path $L.Secrets $s))) { throw "нет secrets\$s`: сначала import-onec-credentials.ps1 (или -OwnUser — отдельный пользователь 1С)" }
    }
    $enc = New-Object System.Text.UTF8Encoding($false)
    $u = ([System.IO.File]::ReadAllText((Join-Path $L.Secrets 'onec_user'), $enc)).Trim([char]0xFEFF, "`r", "`n")
    $p = ([System.IO.File]::ReadAllText((Join-Path $L.Secrets 'onec_password'), $enc)).Trim([char]0xFEFF, "`r", "`n")
    if (-not $u -or -not $p) { throw 'secrets\onec_user или secrets\onec_password пустой' }
    $script:auth = 'Basic ' + [Convert]::ToBase64String($enc.GetBytes($u + ':' + $p))
    $u = $null; $p = $null
    $failedEarly = $false

    Write-OpsLog "ОС_API: $($script:api) (только GET; минимальная версия $sMin, проверенная $sTested)"

    # 1. Связь и версия расширения.
    $ping = Invoke-CheckGet '/ping'
    if (Show-CheckResult $ping) {
        $ev = $null
        if ($null -ne $ping.Json.PSObject.Properties['extensionVersion']) { $ev = [string]$ping.Json.extensionVersion }
        $cv = $(if ($null -ne $ping.Json.PSObject.Properties['configurationVersion']) { [string]$ping.Json.configurationVersion } else { '?' })
        if (-not $ev) { $script:checkFailed = $true; Write-OpsLog '/ping: нет extensionVersion — версию расширения не узнать' 'ERROR' }
        else {
            $v = $null; $sv = ([string]$ev).Trim()
            try { $v = ConvertTo-CheckVersion $ev 'extensionVersion' } catch { $script:checkFailed = $true; Write-OpsLog $_.Exception.Message 'ERROR' }
            if ($null -ne $v) {
                if ($v -lt $vMin) { $script:checkFailed = $true; Write-OpsLog "версия расширения ОС_API $sv ниже минимальной $sMin — POS приостановит обмен (paused_api); обновите расширение" 'ERROR' }
                elseif ($v -gt $vTested) { Write-OpsLog "версия расширения ОС_API $sv выше проверенной $sTested — работать будет, но эту версию мы не проверяли" 'WARN' }
                else { Write-OpsLog "версия расширения ОС_API $sv (минимальная $sMin, проверенная $sTested) — подходит; конфигурация 1С $cv" 'OK' }
            }
        }
    }

    # 2. Справочники каталога, склады, виды цен.
    foreach ($path in @('/items', '/characteristics', '/units', '/barcodes', '/warehouses')) { $null = Show-CheckResult (Invoke-CheckGet $path) -NeedItems }
    $pt = Invoke-CheckGet '/price-types'
    $null = Show-CheckResult $pt -NeedItems

    # 3. Цены одного вида (параметр, ONEC_OSAPI_PRICE_TYPES или первый из /price-types).
    if (-not $PriceTypeId) {
        $cfg = Get-CheckEnvValue 'ONEC_OSAPI_PRICE_TYPES'
        if ($cfg) { $PriceTypeId = (@($cfg.Split(',') | ForEach-Object { $_.Trim() } | Where-Object { $_ }) | Select-Object -First 1) }
    }
    if (-not $PriceTypeId -and $null -ne $pt.Json -and $null -ne $pt.Json.PSObject.Properties['items']) {
        $first = @($pt.Json.items) | Select-Object -First 1
        if ($null -ne $first) { $PriceTypeId = [string]$first.id }
    }
    if ($PriceTypeId) { $null = Show-CheckResult (Invoke-CheckGet ('/prices?priceType=' + [Uri]::EscapeDataString($PriceTypeId))) '/prices?priceType=<id>' -NeedItems }
    else { $script:checkFailed = $true; Write-OpsLog '/prices: нет вида цен (ни -PriceTypeId, ни ONEC_OSAPI_PRICE_TYPES, ни /price-types)' 'ERROR' }

    # 4. Остатки, фото, заказы, сотрудники.
    foreach ($path in @('/stock', '/item-files', '/orders?limit=1', '/employees')) { $null = Show-CheckResult (Invoke-CheckGet $path) -NeedItems }

    # 5. Клиент по тестовому номеру, его долг и бонусы (только коды и количества).
    if (-not $TestPhone) {
        Write-OpsLog '/customers?phone=: пропущено — укажите -TestPhone 996XXXXXXXXX (тестовый клиент), тогда проверятся и /balance, /bonus' 'WARN'
    } else {
        $cu = Invoke-CheckGet ('/customers?phone=' + $TestPhone)
        if (Show-CheckResult $cu '/customers?phone=<тестовый>' -NeedItems) {
            $found = @($cu.Json.items)
            if ($found.Count -ne 1) {
                Write-OpsLog "/customers?phone=<тестовый>: найдено клиентов $($found.Count) — /balance и /bonus проверяются для единственного; пропущено" 'WARN'
            } else {
                $id = [Uri]::EscapeDataString([string]$found[0].id)
                $bal = Invoke-CheckGet ("/customers/$id/balance")
                if (Show-CheckResult $bal '/customers/<id>/balance') {
                    if ($null -eq $bal.Json.PSObject.Properties['balance']) { $script:checkFailed = $true; Write-OpsLog '/customers/<id>/balance: нет поля balance' 'ERROR' }
                    else { Write-OpsLog ('    договоров: {0}, заказов с расчётами: {1} (суммы не печатаются)' -f @($bal.Json.contracts).Count, @($bal.Json.orders).Count) }
                }
                $bon = Invoke-CheckGet ("/customers/$id/bonus")
                if (Show-CheckResult $bon '/customers/<id>/bonus') {
                    if ($null -eq $bon.Json.PSObject.Properties['balance']) { $script:checkFailed = $true; Write-OpsLog '/customers/<id>/bonus: нет поля balance' 'ERROR' }
                    else { Write-OpsLog ('    дисконтных карт: {0} (баллы не печатаются)' -f @($bon.Json.cards).Count) }
                }
            }
        }
    }
} catch {
    $script:checkFailed = $true
    Write-OpsLog $_.Exception.Message 'ERROR'
} finally {
    $script:auth = $null
}

if ($script:checkFailed) {
    Write-OpsLog $(if ($failedEarly) { 'ИТОГ: проверка не выполнена' } else { 'ИТОГ: есть ошибки (см. выше)' }) 'ERROR'
    exit 1
}
Write-OpsLog 'ИТОГ: ОС_API отвечает, все методы чтения проверены' 'OK'
exit 0
