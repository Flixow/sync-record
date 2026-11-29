#!/usr/bin/env bash
# Downloads the official `livekit-server` release for the end-to-end tests and prints the path of the executable.
#
#   LIVEKIT_E2E_BIN="$(bash scripts/fetch-livekit-server.sh)" npm run test:e2e
#
# The release tarball is checked against a SHA-256 pinned in this file (taken from the upstream checksums.txt of the release);
# a mismatch deletes the download and fails. Idempotent: a verified binary in the cache is reused without network access.
# Linux amd64/arm64 only (upstream publishes no macOS build: `brew install livekit` and point LIVEKIT_E2E_BIN at it).
# Environment: LIVEKIT_CACHE_DIR (default: .cache/livekit in the repository, which is git-ignored).
set -euo pipefail

VERSION="1.13.11"
SHA_AMD64="1e9ee90ca301e1842b2887fc77cb122759756a9c8aeb4334ee91de3325ec43fb"
SHA_ARM64="2af6ce091d6b3c79d1677f8ff1bbb91a8007f40b2325c059b52d38383c0830b6"

os="$(uname -s)"
arch="$(uname -m)"
if [ "$os" != "Linux" ]; then
  echo "fetch-livekit-server: upstream publishes Linux binaries only; on $os install livekit-server yourself and set LIVEKIT_E2E_BIN" >&2
  exit 2
fi
case "$arch" in
  x86_64 | amd64) asset_arch="amd64"; expected="$SHA_AMD64" ;;
  aarch64 | arm64) asset_arch="arm64"; expected="$SHA_ARM64" ;;
  *) echo "fetch-livekit-server: unsupported CPU $arch" >&2; exit 2 ;;
esac

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cache="${LIVEKIT_CACHE_DIR:-$root/.cache/livekit}/$VERSION-$asset_arch"
bin="$cache/livekit-server"
asset="livekit_${VERSION}_linux_${asset_arch}.tar.gz"
url="https://github.com/livekit/livekit/releases/download/v${VERSION}/${asset}"

if [ -x "$bin" ] && [ -f "$cache/tarball.sha256" ] && [ "$(cat "$cache/tarball.sha256")" = "$expected" ]; then
  echo "$bin"
  exit 0
fi

mkdir -p "$cache"
tmp="$(mktemp -d "$cache/download.XXXXXX")"
trap 'rm -r "$tmp"' EXIT
curl --fail --silent --show-error --location --retry 3 --output "$tmp/$asset" "$url" >&2
actual="$(sha256sum "$tmp/$asset" | cut -d' ' -f1)"
if [ "$actual" != "$expected" ]; then
  echo "fetch-livekit-server: checksum mismatch for $asset (expected $expected, got $actual); nothing installed" >&2
  exit 1
fi
tar -xzf "$tmp/$asset" -C "$tmp" livekit-server
install -m 0755 "$tmp/livekit-server" "$bin"
echo "$expected" > "$cache/tarball.sha256"
echo "$bin"
