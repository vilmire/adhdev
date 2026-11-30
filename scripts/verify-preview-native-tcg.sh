#!/usr/bin/env bash
set -euo pipefail
# Executed only by the dedicated ephemeral hosted job. The input directory is
# private scratch owned by the Node caller. No network or host mount in QEMU.
scratch=$1
source_sha=$2
repo=$PWD
guest=$scratch/guest
mkdir -p "$guest"/{usr/bin,bin,dev,proc,sys,tmp,etc}
chmod 1777 "$guest/tmp"

cat > "$scratch/ubuntu.list" <<'APT'
deb [arch=amd64 signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] https://archive.ubuntu.com/ubuntu noble main universe
deb [arch=amd64 signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] https://archive.ubuntu.com/ubuntu noble-updates main universe
deb [arch=amd64 signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] https://security.ubuntu.com/ubuntu noble-security main universe
APT
apt_config=(-o "Dir::Etc::sourcelist=$scratch/ubuntu.list" -o 'Dir::Etc::sourceparts=-')
# Hosted OS image packages and guest kernel resolve through signed APT indexes.
sudo -n apt-get "${apt_config[@]}" update >&2
sudo -n env DEBIAN_FRONTEND=noninteractive apt-get "${apt_config[@]}" install -y --no-install-recommends qemu-system-x86 cpio >&2
qemu-system-x86_64 --version > "$scratch/qemu-version"
(
  cd "$scratch"
  kernel=$(apt-cache "${apt_config[@]}" depends linux-image-virtual | awk '/Depends: linux-image-[0-9].*-generic$/ {print $2}')
  [[ "$kernel" =~ ^linux-image-[0-9]+\.[0-9]+\.[0-9]+-[0-9]+-generic$ ]]
  printf '%s\n' "$kernel" > kernel-package
  apt-get "${apt_config[@]}" download "$kernel" >&2
  dpkg-deb --fsys-tarfile "$kernel"_*.deb | tar -xO --wildcards './boot/vmlinuz-*' > vmlinuz
  test -s vmlinuz
  curl --fail --silent --show-error --max-time 90 -o node.tar.xz https://nodejs.org/dist/v22.22.0/node-v22.22.0-linux-x64.tar.xz
  echo '9aa8e9d2298ab68c600bd6fb86a6c13bce11a4eca1ba9b39d79fa021755d7c37  node.tar.xz' | sha256sum --check >&2
  tar -xJf node.tar.xz --strip-components=2 -C "$guest/usr/bin" node-v22.22.0-linux-x64/bin/node
)

copy_binary() {
  local binary library
  binary=$(command -v "$1")
  install -m 755 "$binary" "$guest/usr/bin/$1"
  # Resolve loaders and libraries using the reviewed hosted Ubuntu x64 image.
  while IFS= read -r library; do
    install -D -m 755 "$(realpath "$library")" "$guest$library"
  done < <(ldd "$binary" | awk '{for (i=1; i<=NF; i++) if ($i ~ /^\//) print $i}')
}
for tool in bash git awk tar gzip mount mkdir chmod uname setpriv sha256sum; do
  copy_binary "$tool"
done
while IFS= read -r library; do
  install -D -m 755 "$(realpath "$library")" "$guest$library"
done < <(ldd "$guest/usr/bin/node" | awk '{for (i=1; i<=NF; i++) if ($i ~ /^\//) print $i}')
ln -s ../usr/bin/bash "$guest/bin/bash"
ln -s ../usr/bin/bash "$guest/bin/sh"
git -c core.hooksPath=/dev/null clone --quiet --no-local --depth 1 --no-tags "file://$repo" "$guest/source"
test "$(git -C "$guest/source" rev-parse HEAD)" = "$source_sha"
git -C "$guest/source" remote remove origin
install -m 444 "$scratch/ghostty.tgz" "$guest/ghostty.tgz"
install -m 444 "$scratch/ghostty.expected.json" "$guest/ghostty.expected.json"

# The Node driver constructs immutable ELF64 executables with a single
# RX segment and entry at the exact EVEX instruction or positive control.
install -m 555 "$scratch/avx512" "$scratch/control" "$guest/"
(
  cd "$guest"
  sha256sum avx512 control > canaries.sha256
)
cc -static -O2 -Wall -Wextra -Werror -o "$guest/check-sigill" "$repo/scripts/verify-preview-native-sigill.c"
install -m 755 "$repo/scripts/verify-preview-native-guest.sh" "$guest/init"
(
  cd "$guest"
  find . -print0 | cpio --null -o --format=newc --owner=0:0 | gzip -1 > "$scratch/guest.cpio.gz"
)
if (
  # File size cap applies to the serial stream and prevents unbounded output.
  ulimit -f 8192
  timeout --kill-after=10s 360s qemu-system-x86_64 \
    -accel tcg -cpu Haswell-noTSX -smp 1 -m 2048 \
    -no-reboot -nodefaults -nic none -display none -monitor none \
    -serial "file:$scratch/serial.log" \
    -kernel "$scratch/vmlinuz" -initrd "$scratch/guest.cpio.gz" \
    -append 'console=ttyS0,115200n8 quiet panic=1 rdinit=/init' >&2
); then
  # Force byte-preserving text handling even when boot output contains NULs.
  if grep -a '^RC2-TCG ' "$scratch/serial.log"; then exit 0; fi
else
  printf 'QEMU failed or timed out (exit %s)\n' "$?" >&2
fi
# Ordinary guest output is never treated as Actions commands. Only the narrow
# result record is returned; failures show a bounded, prefixed tail.
if [[ -f "$scratch/serial.log" ]]; then
  tail -40 "$scratch/serial.log" | tr -cd '\11\12\40-\176' | sed 's/^/guest: /' >&2
fi
exit 1
