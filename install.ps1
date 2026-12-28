$ErrorActionPreference = 'Stop'
$magpie = (Get-Command magpie -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source

& $magpie plugin add $PSScriptRoot
if ($LASTEXITCODE -ne 0) { throw 'Magpie failed to install api4magpie.' }

$failed = @()
foreach ($provider in 'duck2api', 'gpt2api') {
    & $magpie plugin login $provider 1
    if ($LASTEXITCODE -ne 0) { $failed += $provider }
}
if ($failed.Count) { throw "Sign-in failed for $($failed -join ', '). Rerun this script to retry." }
Write-Host 'Ready: duck2api/gpt-5.4-mini and gpt2api/auto'
