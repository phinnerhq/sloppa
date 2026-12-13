#!/usr/bin/env bash
set -euo pipefail

install_sloppa() {
  local asset bin=sloppa dir=${SLOPPA_INSTALL_DIR:-"$HOME/.local/bin"}
  case "$(uname -sm)" in
    "Linux x86_64") asset=sloppa-linux-x64.tar.gz ;;
    MINGW*" x86_64"|MSYS*" x86_64") asset=sloppa-windows-x64.exe; bin=sloppa.exe ;;
    *) echo "Sloppa binaries are available for Linux and Windows x64 only." >&2; exit 1 ;;
  esac

  local metadata url digest hash
  metadata=$(curl -fsSL https://api.github.com/repos/phinnerhq/sloppa/releases/latest |
    jq -er --arg name "$asset" '.assets[] | select(.name == $name) | [.browser_download_url, .digest] | @tsv') ||
    { echo "Could not find $asset in the latest Sloppa release." >&2; exit 1; }
  read -r url digest <<< "${metadata%$'\r'}"

  mkdir -p -- "$dir"
  tmp=$(mktemp -d "$dir/.sloppa.XXXXXXXX")
  trap 'rm -rf -- "$tmp"' EXIT
  curl -fsSL "$url" -o "$tmp/$asset"
  hash=$(sha256sum -b < "$tmp/$asset")
  if [[ $digest != "sha256:${hash%% *}" ]]; then
    echo "SHA-256 verification failed for $asset." >&2
    exit 1
  fi

  if [[ $bin == sloppa ]]; then
    tar -xOzf "$tmp/$asset" sloppa > "$tmp/$bin"
  else
    mv -- "$tmp/$asset" "$tmp/$bin"
  fi
  chmod 755 "$tmp/$bin"
  mv -fT -- "$tmp/$bin" "$dir/$bin"
  echo "Installed $dir/$bin"
  if [[ :$PATH: != *":$dir:"* ]]; then
    echo "Add $dir to your PATH to run sloppa."
  fi
}

install_sloppa
