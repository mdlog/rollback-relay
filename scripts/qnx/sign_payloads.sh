#!/usr/bin/env bash
# sign_payloads.sh - build the OTA payloads the QNX VM demo pushes.
#
#   scripts/qnx/sign_payloads.sh [out_dir]      (default qnx/build/ota)
#
# - a per-build dev ed25519 signer key pair in qnx/build/keys/ (the private
#   half never leaves the build directory and is not committed; production
#   would sign with an HSM-held key - an explicit non-goal);
# - for each candidate firmware in qnx/build/qnx (fwapp-v2, fwapp-v2-bad) a
#   manifest signed with `relay sign` (the host CLI, same canonical bytes the
#   C verifier on the target checks);
# - a tampered manifest: v2's manifest with its image_hash swapped for
#   v2-bad's, so the signature no longer covers it (the reject beat).
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
out="${1:-$root/qnx/build/ota}"
keys="$root/qnx/build/keys"
bins="${QNX_BINS_DIR:-$root/qnx/build/qnx}"
mkdir -p "$out" "$keys"

if [ ! -f "$keys/dev.pem" ]; then
  openssl genpkey -algorithm ed25519 -out "$keys/dev.pem"
  chmod 600 "$keys/dev.pem"
fi
openssl pkey -in "$keys/dev.pem" -pubout -out "$keys/dev.pub"

relay() { bash "$root/bin/relay" "$@"; }
ts="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

for fw in fwapp-v2 fwapp-v2-bad; do
  if [ ! -f "$bins/$fw" ]; then
    echo "sign_payloads: $bins/$fw not built (run: make -C qnx qnx)" >&2
    exit 1
  fi
  cp "$bins/$fw" "$out/$fw.img"
  relay sign --key "$keys/dev.pem" --image "$out/$fw.img" --slot B --timestamp "$ts" --version 2 > "$out/$fw.json"
  relay verify --manifest "$out/$fw.json" --payload "$out/$fw.img" --key-dir "$keys" > /dev/null
done

# Same signature, different image hash: the signature no longer verifies.
bad_hash="$(grep -o '"image_hash": "[^"]*"' "$out/fwapp-v2-bad.json")"
sed "s|\"image_hash\": \"[^\"]*\"|$bad_hash|" "$out/fwapp-v2.json" > "$out/tampered.json"
if relay verify --manifest "$out/tampered.json" --payload "$out/fwapp-v2-bad.img" --key-dir "$keys" > /dev/null 2>&1; then
  echo "sign_payloads: tampered manifest unexpectedly verifies" >&2
  exit 1
fi

echo "sign_payloads: payloads and manifests in $out, signer key id:"
relay verify --manifest "$out/fwapp-v2.json" --payload "$out/fwapp-v2.img" --key-dir "$keys" | sed -n 1p
