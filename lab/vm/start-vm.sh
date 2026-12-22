#!/usr/bin/env bash
# Boots an Ubuntu 24.04 cloud image under KVM. State lives in /vm (a host
# folder): base image, copy-on-write disk and cloud-init seed. SSH to the guest
# is forwarded to container port 2222; the guest reaches the outside only
# through QEMU user networking.
set -euo pipefail
cd /vm
IMG_URL="${IMG_URL:-https://cloud-images.ubuntu.com/releases/24.04/release/ubuntu-24.04-server-cloudimg-amd64.img}"
[ -f base.img ] || curl -fsSL -o base.img "$IMG_URL"
[ -f disk.qcow2 ] || { qemu-img create -f qcow2 -F qcow2 -b base.img disk.qcow2 "${DISK_SIZE:-60G}"; }
[ -f seed.iso ] || cloud-localds seed.iso user-data meta-data
exec qemu-system-x86_64 -enable-kvm -cpu host -smp "${CPUS:-4}" -m "${MEMORY:-12G}" \
  -drive file=disk.qcow2,if=virtio -drive file=seed.iso,if=virtio,format=raw \
  -netdev user,id=n0,hostfwd=tcp::2222-:22,hostfwd=tcp::18789-:18789 -device virtio-net-pci,netdev=n0 \
  -nographic -serial mon:stdio
