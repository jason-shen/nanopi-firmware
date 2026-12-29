#!/bin/bash
set -euo pipefail

img=$1
disk=${2#/dev/}

[ -s "$img" ] || { echo "No image at $img, run make build first"; exit 1; }
[[ $disk =~ ^disk[0-9]+$ ]] || { echo "Usage: make flash DISK=disk6 (see make disks)"; exit 1; }

if ! diskutil list external physical | grep -q "^/dev/$disk "; then
	echo "$disk is not an external disk"
	exit 1
fi

diskutil list "$disk"
echo "Everything on $disk will be erased."
read -r -p "Type $disk to continue: " answer
[ "$answer" = "$disk" ] || { echo "Cancelled"; exit 1; }

diskutil unmountDisk "$disk"
# rdisk skips the buffer cache and is many times faster on macOS.
sudo dd if="$img" of="/dev/r$disk" bs=4m
sync
diskutil eject "$disk"
