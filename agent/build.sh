#!/usr/bin/env bash
# Reproducible release build of the STB agent (run from anywhere; needs Go on PATH).
#   bash agent/build.sh [VERSION]      (default VERSION 0.2.1)
# Produces dist/earnapp-agent-linux-arm64 (default: HG680-P / S905X Armbian, `uname -m` = aarch64)
# and dist/earnapp-agent-linux-armv7 (fallback for a 32-bit userland, `uname -m` = armv7l),
# refuses a binary that contains fake/test code ("FAKE_"), and prints one sha256 line per binary.
set -euo pipefail

VERSION="${1:-0.2.1}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
out="$here/../dist"
mkdir -p "$out"
cd "$here"

# -buildvcs=false: the binary does not depend on the git state (same checksum before and after a commit).
export CGO_ENABLED=0 GOTOOLCHAIN=local GOFLAGS="-mod=readonly -buildvcs=false"
ldflags="-s -w -X main.version=$VERSION"

GOOS=linux GOARCH=arm64 go vet ./...
GOOS=linux GOARCH=arm64 go build -trimpath -ldflags "$ldflags" -o "$out/earnapp-agent-linux-arm64" ./cmd/agent
GOOS=linux GOARCH=arm GOARM=7 go build -trimpath -ldflags "$ldflags" -o "$out/earnapp-agent-linux-armv7" ./cmd/agent

for b in "$out/earnapp-agent-linux-arm64" "$out/earnapp-agent-linux-armv7"; do
  if grep -q 'FAKE_' "$b"; then
    echo "build.sh: $b contains FAKE_ (fake collector code in a release build)" >&2
    exit 1
  fi
done

echo "# $(go version) version=$VERSION ldflags=\"$ldflags\" -trimpath -buildvcs=false CGO_ENABLED=0"
cd "$out"
sha256sum earnapp-agent-linux-arm64 earnapp-agent-linux-armv7
