#!/usr/bin/env bash
# fetch.sh WORK: downloads the bench's inputs into WORK (nothing of it is stored in the repository) and checks them.
#   WORK/src/lampart.wav   speech, "Lampart-czyta-Anna-Bugajska.wav" by Borys Kozielski, Wikimedia Commons, CC BY 4.0
#   WORK/dnsmos/*.onnx     DNSMOS P.835 and P.808 models, microsoft/DNS-Challenge, CC BY 4.0
set -euo pipefail
work="${1:?usage: fetch.sh WORK}"
mkdir -p "$work/src" "$work/dnsmos"

get() { # URL FILE SHA256
  if [ ! -f "$2" ] || ! echo "$3  $2" | sha256sum -c --status; then
    curl -fsSL -o "$2" "$1"
  fi
  echo "$3  $2" | sha256sum -c
}

get "https://commons.wikimedia.org/wiki/Special:FilePath/Lampart-czyta-Anna-Bugajska.wav" "$work/src/lampart.wav" \
  f65845343e6ba29489bce928f6aa5aa27a3facd89dd742a3b0ac45c7ec7907b6
dns="https://github.com/microsoft/DNS-Challenge/raw/master/DNSMOS/DNSMOS"
get "$dns/sig_bak_ovr.onnx" "$work/dnsmos/sig_bak_ovr.onnx" 269fbebdb513aa23cddfbb593542ecc540284a91849ac50516870e1ac78f6edd
get "$dns/model_v8.onnx" "$work/dnsmos/model_v8.onnx" 9246480c58567bc6affd4200938e77eef49468c8bc7ed3776d109c07456f6e91
