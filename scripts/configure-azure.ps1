[CmdletBinding(SupportsShouldProcess)]
param(
    [ValidateSet('development', 'production')]
    [string]$Environment = 'development',
    [string]$SubscriptionId = 'f983f1cf-92b9-42d6-b7a2-0c16231e49ea',
    [string]$ResourceGroup = 'politicalparties',
    [switch]$RotateSecret
)
$ErrorActionPreference = 'Stop'

function Invoke-AzJson {
    param([string[]]$Arguments)
    $json = & az @Arguments --only-show-errors --output json
    if ($LASTEXITCODE -ne 0) { throw "Azure CLI failed: $($Arguments[0..1] -join ' ')" }
    if ($json) { return ($json -join "`n" | ConvertFrom-Json) }
}

$appName = if ($Environment -eq 'production') { 'politicalparties' } else { 'politicalpartiesdev' }
$baseUrl = "https://$appName.azurewebsites.net"
$registrationName = "Political Polls MCP $Environment"
$template = Join-Path $PSScriptRoot '..\infrastructure\polls-storage.bicep'

if (-not $PSCmdlet.ShouldProcess("$SubscriptionId/$ResourceGroup/$appName", 'Provision private poll storage, owner OAuth registration and target app settings')) { return }

$account = Invoke-AzJson -Arguments @('account', 'show', '--subscription', $SubscriptionId)
$owner = Invoke-AzJson -Arguments @('ad', 'signed-in-user', 'show')
foreach ($name in @('politicalparties', 'politicalpartiesdev')) {
    $web = Invoke-AzJson -Arguments @('webapp', 'show', '--subscription', $SubscriptionId, '--resource-group', $ResourceGroup, '--name', $name)
    if (-not $web.identity.principalId) {
        $null = Invoke-AzJson -Arguments @('webapp', 'identity', 'assign', '--subscription', $SubscriptionId, '--resource-group', $ResourceGroup, '--name', $name)
    }
}

$deployment = Invoke-AzJson -Arguments @('deployment', 'group', 'create', '--subscription', $SubscriptionId,
    '--resource-group', $ResourceGroup, '--name', 'political-polls-storage', '--template-file', $template)
$endpoint = $deployment.properties.outputs.blobServiceUrl.value

$registrations = @(Invoke-AzJson -Arguments @('ad', 'app', 'list', '--filter', "displayName eq '$registrationName'"))
if ($registrations.Count -gt 1) { throw "Multiple registrations named $registrationName; resolve before continuing." }
if ($registrations.Count -eq 0) {
    $registration = Invoke-AzJson -Arguments @('ad', 'app', 'create', '--display-name', $registrationName,
        '--sign-in-audience', 'AzureADMyOrg', '--web-redirect-uris', "$baseUrl/oauth/microsoft/callback")
    $null = Invoke-AzJson -Arguments @('ad', 'sp', 'create', '--id', $registration.appId)
} else {
    $registration = $registrations[0]
    $redirects = @($registration.web.redirectUris)
    if ($redirects -notcontains "$baseUrl/oauth/microsoft/callback") {
        $redirects += "$baseUrl/oauth/microsoft/callback"
        $null = Invoke-AzJson -Arguments (@('ad', 'app', 'update', '--id', $registration.appId, '--web-redirect-uris') + $redirects)
    }
}

# Inspect presence only: never print existing app settings or credentials.
$secretPresent = Invoke-AzJson -Arguments @('webapp', 'config', 'appsettings', 'list', '--subscription', $SubscriptionId,
    '--resource-group', $ResourceGroup, '--name', $appName, '--query', "[?name=='AUTH_CLIENT_SECRET'].name | [0]")
$existingClientId = Invoke-AzJson -Arguments @('webapp', 'config', 'appsettings', 'list', '--subscription', $SubscriptionId,
    '--resource-group', $ResourceGroup, '--name', $appName, '--query', "[?name=='AUTH_CLIENT_ID'].value | [0]")
$settings = @{
    PUBLIC_BASE_URL = $baseUrl
    AUTH_TENANT_ID = $account.tenantId
    AUTH_OWNER_ID = $owner.id
    AUTH_CLIENT_ID = $registration.appId
    POLLS_BLOB_SERVICE_URL = $endpoint
    POLLS_BLOB_CONTAINER = $Environment
}
if (-not $secretPresent -or $existingClientId -ne $registration.appId -or $RotateSecret) {
    $credential = Invoke-AzJson -Arguments @('ad', 'app', 'credential', 'reset', '--id', $registration.appId, '--append',
        '--display-name', "polls-$Environment-$(Get-Date -Format yyyyMMdd)", '--years', '1')
    $settings.AUTH_CLIENT_SECRET = $credential.password
}

$settingsFile = Join-Path ([System.IO.Path]::GetTempPath()) "political-polls-$([guid]::NewGuid()).json"
try {
    $settings | ConvertTo-Json | Set-Content -LiteralPath $settingsFile -Encoding UTF8
    $null = Invoke-AzJson -Arguments @('webapp', 'config', 'appsettings', 'set', '--subscription', $SubscriptionId,
        '--resource-group', $ResourceGroup, '--name', $appName, '--settings', "@$settingsFile", '--query', '[].name')
} finally {
    Remove-Item -LiteralPath $settingsFile -Force -ErrorAction SilentlyContinue
    $settings.Clear()
    $credential = $null
}

Write-Output "Configured $Environment. Deploy its branch, then verify $baseUrl/health and connect $baseUrl/mcp using OAuth."
Write-Output 'Review the Microsoft app credential expiry and rotate it before expiration using -RotateSecret.'
