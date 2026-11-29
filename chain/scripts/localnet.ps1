# Starts the local Solana validator for the Hub Registry (in WSL, a fresh chain each start)
# with hub_registry deployed and the registry initialized with the local values.
#
#   powershell -ExecutionPolicy Bypass -File scripts\localnet.ps1                  start
#   powershell -ExecutionPolicy Bypass -File scripts\localnet.ps1 -SlotsPerEpoch 150
#   powershell -ExecutionPolicy Bypass -File scripts\localnet.ps1 -Stop            stop
#
# RPC 127.0.0.1:4990, WebSocket 4991, faucet 4992, gossip 4993, dynamic range 4994-5015.
# State lives in .ledger\: ledger\, validator.log, validator.pid (the validator's PID
# inside WSL) and wsl.pid (the wsl.exe process that holds it).
param(
    [int]$SlotsPerEpoch = 75,
    [switch]$Stop
)

$chain = Split-Path -Parent $PSScriptRoot
$state = Join-Path $chain '.ledger'
$pidFile = Join-Path $state 'validator.pid'
$hostPidFile = Join-Path $state 'wsl.pid'

function ConvertTo-WslPath([string]$path) {
    '/mnt/' + $path.Substring(0, 1).ToLower() + $path.Substring(2).Replace('\', '/')
}

function Stop-Localnet {
    if (Test-Path $pidFile) {
        $linuxPid = (Get-Content $pidFile -TotalCount 1).Trim()
        & wsl.exe --exec kill $linuxPid 2>$null
        Remove-Item $pidFile -Force
    }
    if (Test-Path $hostPidFile) {
        $hostPid = [int](Get-Content $hostPidFile -TotalCount 1).Trim()
        try { Wait-Process -Id $hostPid -Timeout 20 -ErrorAction Stop } catch {}
        Remove-Item $hostPidFile -Force
    }
}

if ($Stop) {
    Stop-Localnet
    Write-Output 'Local validator stopped.'
    exit 0
}

if (Test-Path $pidFile) {
    Write-Output 'A local validator from an earlier start is recorded in .ledger\validator.pid. Run with -Stop first.'
    exit 1
}
if (-not (Test-Path (Join-Path $chain 'target\deploy\hub_registry.so'))) {
    Write-Output 'target\deploy\hub_registry.so is missing. Build first: anchor build --no-idl -- --arch v0'
    exit 1
}
if ($SlotsPerEpoch -lt 32) {
    Write-Output 'SlotsPerEpoch must be 32 or more.'
    exit 1
}

New-Item -ItemType Directory -Force $state | Out-Null
$arguments = @('--exec', 'bash', (ConvertTo-WslPath (Join-Path $chain 'scripts\validator.sh')), (ConvertTo-WslPath $state), "$SlotsPerEpoch")
$process = Start-Process wsl.exe -ArgumentList $arguments -WindowStyle Hidden -PassThru
[IO.File]::WriteAllText($hostPidFile, "$($process.Id)")

Push-Location $chain
& node scripts\init-localnet.mjs
$code = $LASTEXITCODE
# Acrux Net's genesis hubs and their twelve validators, so the registry reads like the net.
if ($code -eq 0) { & node scripts\seed-genesis-hubs.mjs; $code = $LASTEXITCODE }
Pop-Location
if ($code -ne 0) {
    Write-Output 'The registry was not initialized. See .ledger\validator.log.'
    Stop-Localnet
    exit 1
}
$seconds = [math]::Round($SlotsPerEpoch * 0.4)
Write-Output "Epoch          $SlotsPerEpoch slots, about $seconds s"
Write-Output "Validator PID  $((Get-Content $pidFile -TotalCount 1).Trim()) (WSL), wsl.exe $($process.Id)"
