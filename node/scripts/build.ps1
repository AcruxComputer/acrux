$ErrorActionPreference = 'Stop'
$nodeRoot = Split-Path -Parent $PSScriptRoot
$env:CARGO_TARGET_DIR = Join-Path $nodeRoot 'target'
# The static OpenSSL built once by the vendored openssl-sys, kept outside the build profiles.
$native = Join-Path $nodeRoot 'target/openssl'
if (-not (Test-Path (Join-Path $native 'lib/libcrypto.lib'))) { $native = $null }
if ($native) {
  $env:OPENSSL_DIR = $native
  $env:OPENSSL_NO_VENDOR = '1'
  $env:OPENSSL_STATIC = '1'
} elseif (-not $env:PERL) {
  throw 'Set PERL to a complete Perl distribution (e.g. Strawberry Perl) for the first vendored OpenSSL build.'
}
$env:OPENSSL_RUST_USE_NASM = '0'
Push-Location -LiteralPath $nodeRoot
try {
  $symbols=Join-Path $nodeRoot "target/openssl/lib/ossl_static.pdb"
  if ((Test-Path $symbols) -and ($args -contains "--release")) { New-Item -ItemType Directory -Force -Path (Join-Path $nodeRoot "target/release/deps") | Out-Null; Copy-Item -LiteralPath $symbols -Destination (Join-Path $nodeRoot "target/release/deps/ossl_static.pdb") }
  $cargoCommand = 'build'
  $cargoArguments = $args
  if ($args.Count -gt 0 -and $args[0] -eq 'test') {
    $cargoCommand = 'test'
    $cargoArguments = @($args | Select-Object -Skip 1)
  }
  cargo $cargoCommand --locked @cargoArguments
  if ($LASTEXITCODE -ne 0) { throw "Cargo $cargoCommand failed." }
} finally { Pop-Location }