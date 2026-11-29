#!/bin/bash
set -euo pipefail
export PATH=/usr/bin:/bin
# PID 1 owns the serial result. The checked code runs without elevated access.
trap '/check-sigill poweroff' EXIT
mount -t devtmpfs devtmpfs /dev
mount -t proc proc /proc
chmod 600 /dev/console /dev/ttyS0
exec </dev/null >/dev/console 2>&1
ulimit -c 0
test "$(uname -s)" = Linux
test "$(uname -m)" = x86_64
awk '/^flags[[:space:]]*:/ {
  lines++
  if (NF <= 2) bad=1
  for (i=2; i<=NF; i++) if ($i ~ /^avx512/) bad=1
}
END {exit !(lines == 1 && !bad)}' /proc/cpuinfo
sha256sum --check /canaries.sha256
/check-sigill
test "$(node --version)" = v22.22.0
test "$(node -p 'process.versions.modules')" = 127
cd /source
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0=/source
export HOME=/tmp
# A guest user cannot modify root-owned source/canaries or emit serial proof.
setpriv --reuid=65534 --regid=65534 --clear-groups --no-new-privs \
  bash packages/ghostty-vt-node/scripts/check-release-prebuilts.sh > /tmp/native-gate.log 2>&1 || {
  while IFS= read -r line; do printf 'native: %s\n' "$line"; done </tmp/native-gate.log
  exit 1
}
# Place the isolated consumer under the writable, private guest scratch.
setpriv --reuid=65534 --regid=65534 --clear-groups --no-new-privs \
  bash -c 'umask 077; mkdir /tmp/consumer; exec node scripts/verify-preview-native.mjs guest-archive' > /tmp/archive.log 2>&1 || {
  while IFS= read -r line; do printf 'consumer: %s\n' "$line"; done </tmp/archive.log
  exit 1
}
printf '%s\n' 'RC2-TCG Linux x86_64 v22.22.0 127 1 0 SIGILL 0 0'
