<#
.SYNOPSIS
  Start Doughjo with its secrets supplied by Keylo.

.DESCRIPTION
  `keylo run` hands the app its API keys and E*TRADE login as environment
  variables (the app reads them once at startup, then removes them from its
  environment). `keylo run` is a "use", which can ride Keylo's session unlock,
  so this costs at most one Windows Hello prompt instead of one per secret read.

  Started any other way, the app still works: it falls back to reading each
  secret with `keylo get` when needed (one prompt per read).

.PARAMETER Dev
  Run the debug build (`tauri dev`) from this repo instead, inside the
  Visual Studio developer shell the build needs.

.PARAMETER Port
  Dev server port for -Dev (default 1420). Use another if 1420 is taken.
#>
param(
    [switch]$Dev,
    [int]$Port = 1420
)
$ErrorActionPreference = 'Stop'

$ApiSecret   = 'ETrade/etrade-api-key'
$LoginSecret = 'ETrade/etrade-login'
$secrets = @(
    '--env', "ETRADE_CONSUMER_KEY=${ApiSecret}:key_id",
    '--env', "ETRADE_CONSUMER_SECRET=${ApiSecret}:secret",
    '--env', "ETRADE_USERNAME=${LoginSecret}:username",
    '--env', "ETRADE_PASSWORD=${LoginSecret}:password"
)

# The secrets may be limited to `doughjo` (keylo set NAME --allow-command doughjo):
# Keylo then only starts a program it finds on PATH by that bare name, run
# directly (no cmd, npx or script in between). So both modes run `doughjo`.
if ($Dev) {
    # Debug build: build doughjo.exe pointed at the Vite dev server, start Vite
    # on its own, put target\debug first on PATH, and run `doughjo` under
    # Keylo. (No hot Rust rebuilds: rerun this script after a Rust change;
    # frontend edits still hot-reload.)
    $repo = Split-Path -Parent $PSScriptRoot
    $vs = 'C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools'
    Import-Module "$vs\Common7\Tools\Microsoft.VisualStudio.DevShell.dll"
    Enter-VsDevShell -VsInstallPath $vs -SkipAutomaticLocation -DevCmdArguments '-arch=x64 -host_arch=x64' 2>&1 | Out-Null
    Set-Location $repo

    $env:TAURI_CONFIG = (@{ build = @{ devUrl = "http://localhost:$Port" } } | ConvertTo-Json -Compress -Depth 3)
    cargo build --manifest-path src-tauri/Cargo.toml --no-default-features
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    Remove-Item Env:TAURI_CONFIG

    $vite = Start-Process -FilePath 'cmd.exe' -ArgumentList '/c', 'npm', 'run', 'dev', '--', '--port', "$Port", '--strictPort' -PassThru -WindowStyle Hidden
    try {
        $env:Path = (Join-Path $repo 'src-tauri\target\debug') + ';' + $env:Path
        & keylo run @secrets -- doughjo --via-keylo
    } finally {
        # Stop Vite (and the node process cmd started) when the app closes.
        taskkill /PID $vite.Id /T /F 2>&1 | Out-Null
    }
} else {
    # Installed app: its folder is on PATH (the installer adds it).
    & keylo run @secrets -- doughjo --via-keylo
}
exit $LASTEXITCODE
