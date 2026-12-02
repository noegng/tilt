#!/usr/bin/env bash
# Local demo network: solana-test-validator with Phoenix's mainnet binaries + Tilt (demo-clock build).
# Usage: scripts/local-validator.sh <ledger-dir>
set -euo pipefail
here="$(cd "$(dirname "$0")/../../.." && pwd)"
cache="$here/programs/tilt/target/deploy/.cache"
tilt="${TILT_SO:-$here/programs/tilt/target/deploy-demo/tilt.so}"
ledger="${1:?ledger dir}"
exec solana-test-validator --reset --quiet --ledger "$ledger" \
  --bpf-program EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih "$cache/phoenix_eternal-mainnet.so" \
  --bpf-program EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy "$cache/phoenix_ember_program-mainnet.so" \
  --bpf-program RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj "$cache/phoenix_hawkeye-mainnet.so" \
  --bpf-program F1ightu9cujFYo34k9CabifLrJT8qzfDVM2Q7BqhJn2W "$cache/phoenix_flight-mainnet.so" \
  --bpf-program FLickryJ5sBSyBRj7sSzMnsP93jvPxEqNKjvG49q9CEU "$cache/phoenix_flicker-mainnet.so" \
  --bpf-program TiX6EPBiwmSssTqAB3LmdfSuhsEyo25qjcXFSFAVyEy "$tilt"
