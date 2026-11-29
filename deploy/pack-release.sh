#!/usr/bin/env bash
# Packs a CLI release into backend/dist-pack/release/: Linux and Windows binaries, each with the
# local genesis, the placements and the two genesis programs; a source tarball; SHA256SUMS.
# Usage, from Git Bash: bash backend/deploy/pack-release.sh <version> <linux acrux binary> [bridge rule]
#   The Linux binary comes from the Dockerfile's build stage (docker build -f deploy/Dockerfile
#   --target build -t acrux-release-build:<version> backend, then docker cp <container>:/acrux).
#   The Windows one is backend/node/target/release/acrux.exe. A bridge rule file, once the bridge is
#   live, is packed as chain/bridge.json so node follow re-executes the bridge from its slot.
set -euo pipefail
export PATH="/usr/bin:$PATH"
V=${1:?version}; LINUX=${2:?linux binary}; RULE=${3:-}
B=$(cd "$(dirname "$0")/.." && pwd)
RULE=${RULE:-$B/deploy/host/bridge-mainnet.json}
S=$(mktemp -d)
trap 'rm -rf "$S"' EXIT
R=$B/dist-pack/release
C=$(sed -n 's/.*"version": "\(.*\)".*/\1/p' "$B/contract/package.json" | head -1)  # the contract packed beside it
SDK=$(sed -n 's/.*"version": "\(.*\)".*/\1/p' "$B/sdk/package.json" | head -1)
LINUX=$(cd "$(dirname "$LINUX")" && pwd)/$(basename "$LINUX")
[ -z "$RULE" ] || RULE=$(cd "$(dirname "$RULE")" && pwd)/$(basename "$RULE")
cd "$S"
mkdir stage
packer="$B/deploy/pack-source.py"
source_archive="$S/stage/acrux-$V-src.tar.gz"
if command -v cygpath >/dev/null; then
  packer=$(cygpath -m "$packer")
  source_archive=$(cygpath -m "$source_archive")
fi
python "$packer" "$V" "$source_archive"

readme() { # $1 = binary name
  cat <<EOF
acrux $V

The Acrux node and CLI: New Constellation on Alpenglow.

  $1 net up --genesis local-chain/genesis/acrux-net.json
      a local Acrux net: 12 validators in FRA, NYC and TYO, JSON-RPC on 4930, events on 4931
      its chain carries on from the last finalized cblock at the next start (--fresh begins a new one)
  $1 node follow https://rpc.acrux.computer --genesis chain/genesis/acrux-net.json
      follow Acrux Net: re-execute every finalized slot and check its state hash; a follower that
      falls behind starts again from a fresh snapshot and carries on
  $1 replay --rpc <solana rpc url> --slot <n>
      one Solana mainnet block through Acrux's merge and four tracks, beside its leader's order
  $1 keygen --out key.json
  $1 send --rpc https://rpc.acrux.computer --keypair key.json --to <address> --lamports 1000000 --n 3 --t 2
  $1 hub register|join|leave|move|release ...
  $1 lab run --scenario last-look --seed s --out run

local-chain/ holds the development genesis, demo pool and Hub Registry for an offline network.
chain/ also includes the public bridge activation rule and historical placements for following Acrux Net.
Every command: $1 --help. Docs: https://acrux.computer/docs
EOF
}

for os in linux windows; do
  d=stage/acrux-$V-$os-x86_64
  mkdir -p "$d/chain/genesis" "$d/chain/placements" "$d/chain/target/deploy"
  cp "$B/chain/genesis/acrux-net.json" "$d/chain/genesis/"
  cp "$B"/chain/placements/*.json "$d/chain/placements/"
  if [ -n "$RULE" ]; then cp "$RULE" "$d/chain/bridge.json"; fi
  cp "$B/chain/target/deploy/demo_pool.so" "$B/chain/target/deploy/hub_registry.so" "$d/chain/target/deploy/"
  mkdir "$d/local-chain"
  cp -R "$d/chain/genesis" "$d/chain/target" "$d/local-chain/"
done
cp "$LINUX" stage/acrux-$V-linux-x86_64/acrux && chmod 755 stage/acrux-$V-linux-x86_64/acrux
cp "$B/node/target/release/acrux.exe" stage/acrux-$V-windows-x86_64/acrux.exe
readme acrux > stage/acrux-$V-linux-x86_64/README.txt
readme acrux.exe | sed 's/$/\r/' > stage/acrux-$V-windows-x86_64/README.txt

cli_packer="$B/deploy/pack-cli.py"
if command -v cygpath >/dev/null; then cli_packer=$(cygpath -m "$cli_packer"); fi
for os in linux windows; do
  python "$cli_packer" "stage/acrux-$V-$os-x86_64"
done

mkdir -p "$R"

cp stage/acrux-$V-linux-x86_64.tar.gz stage/acrux-$V-windows-x86_64.zip stage/acrux-$V-src.tar.gz "$R/"
cp "$B/dist-pack/acrux-contract-$C.tgz" "$R/"
cp "$B/dist-pack/acrux-sdk-$SDK.tgz" "$R/"
(cd "$R" && { grep -Fv -e "acrux-$V-" -e "acrux-contract-$C.tgz" -e "acrux-sdk-$SDK.tgz" SHA256SUMS 2>/dev/null || true; } > SHA256SUMS.next; sha256sum acrux-$V-linux-x86_64.tar.gz acrux-$V-windows-x86_64.zip acrux-$V-src.tar.gz acrux-contract-$C.tgz acrux-sdk-$SDK.tgz | sed "s/ \*/  /" >> SHA256SUMS.next; mv SHA256SUMS.next SHA256SUMS)
ls -la "$R" | grep -E "$V|$C"
