#!/usr/bin/env bash
# Runs solana-test-validator in WSL on the Acrux chain ports, in the foreground.
# usage: validator.sh <state-dir> <slots-per-epoch> [extra solana-test-validator args]
# Writes the validator's Linux PID to <state-dir>/validator.pid and logs to <state-dir>/validator.log.
set -euo pipefail
export PATH="$HOME/.local/share/solana/install/active_release/bin:/usr/local/bin:/usr/bin:/bin"

state="$1"
slots_per_epoch="$2"
shift 2
chain="$(cd "$(dirname "$0")/.." && pwd)"
authority="${ACRUX_TEST_AUTHORITY:-$chain/keys/dev/local-authority.json}"
port="${ACRUX_TEST_RPC_PORT:-4990}"
hub_registry="$(sed -n 's/^hub_registry = "\(.*\)"/\1/p' "$chain/Anchor.toml")"

lock_dir="${XDG_RUNTIME_DIR:-$HOME/.cache}"
mkdir -p "$lock_dir"
exec 9>"$lock_dir/acruxv1-solana-test-validator.lock"
if ! flock -n 9; then
  echo 'An Acrux v1 Solana test validator is already running.' >&2
  exit 1
fi

mkdir -p "$state"
echo $$ > "$state/validator.pid"
export RUST_LOG=warn
exec solana-test-validator \
  --ledger "$state/ledger" --reset --quiet \
  --bind-address 127.0.0.1 \
  --rpc-port "$port" --faucet-port "$((port + 2))" --gossip-port "$((port + 3))" --dynamic-port-range "$((port + 4))-$((port + 25))" \
  --slots-per-epoch "$slots_per_epoch" \
  --mint "$(solana-keygen pubkey "$authority")" \
  --upgradeable-program "$hub_registry" "$chain/target/deploy/hub_registry.so" "$authority" \
  "$@" > "$state/validator.log" 2>&1
