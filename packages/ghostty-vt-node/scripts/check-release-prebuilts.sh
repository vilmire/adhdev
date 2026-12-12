#!/usr/bin/env bash
set -euo pipefail

package=packages/ghostty-vt-node
# Include ignored files because extra ABI directories can otherwise take
# precedence in the loader and end up in the npm tarball.
changes=$(git status --porcelain --untracked-files=all --ignored -- "$package/prebuilt")
if [[ -n "$changes" ]]; then
  echo "Release prebuilts must match the checkout without extra files:" >&2
  printf '%s\n' "$changes" >&2
  exit 1
fi

if [[ "$(uname -s)-$(uname -m)" != Linux-x86_64 ]]; then
  echo "Release load verification requires a Linux x64 runner." >&2
  exit 1
fi
if awk '
  /^flags[[:space:]]*:/ {
    seen = 1
    for (i = 2; i <= NF; i++) if ($i ~ /^avx512/) avx512 = 1
  }
  END { exit !(seen && !avx512) }
' /proc/cpuinfo; then
  echo "Linux x64 runner without AVX-512 at $(git rev-parse HEAD)"
else
  # GitHub-hosted ubuntu-26.04 runners frequently land on AVX-512 VMs.
  # Statically verify every committed Linux x64 ELF binary emits zero AVX-512 (zmm) instructions.
  if ! command -v objdump >/dev/null 2>&1; then
    echo "Release load verification on an AVX-512 runner requires objdump to prove zero AVX-512 instructions." >&2
    exit 1
  fi
  found_elf=0
  while IFS= read -r -d '' elf; do
    found_elf=1
    if objdump -d "$elf" | grep -qiE '\bzmm[0-9]'; then
      echo "Portable Linux x64 prebuilt contains AVX-512 (zmm) instructions: $elf" >&2
      exit 1
    fi
  done < <(find "$package/prebuilt" -path '*/linux-x64-*/*' -type f \( -name '*.node' -o -name '*.so' -o -name '*.so.*' \) -print0)
  if [[ "$found_elf" -ne 1 ]]; then
    echo "No committed Linux x64 prebuilt ELF binaries found under $package/prebuilt." >&2
    exit 1
  fi
  echo "Linux x64 runner (AVX-512 host; static objdump proved 0 zmm instructions) at $(git rev-parse HEAD)"
fi

# Validate all committed bytes before executing any of them.
node "$package/scripts/prebuilt-manifest.mjs" check --all-present
node "$package/scripts/ensure-prebuilt-sonames.mjs" --check --load
node "$package/scripts/check-prebuilts.mjs" --all-present
