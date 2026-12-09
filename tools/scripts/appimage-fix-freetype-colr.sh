#!/usr/bin/env bash
# Adds a FreeType COLRv1 ABI compatibility shim to bundled libwebkit2gtk inside
# the Linux AppImage.
#
# The AppImage is built on Ubuntu 22.04 (FreeType 2.11), where WebKitGTK's Skia
# expects the pre-2.13 FT_ColorStopIterator (16 bytes), FT_COLR_Paint (80 bytes)
# and FT_ColorStop (2.14 stop_offset). linuxdeploy excludes libfreetype.so.6 so
# the host copy is loaded at runtime; on distributions with FreeType >= 2.13 and
# a COLRv1 emoji font (such as Fedora's Noto-COLRv1.ttf), the larger 2.13+
# structures otherwise overflow Skia's stack buffers and abort WebKitWebProcess
# whenever an emoji is drawn.
#
# Attaching the shim via DT_NEEDED on bundled libwebkit2gtk-4.1.so (whose
# RUNPATH is $ORIGIN) keeps child processes launched outside the AppImage (such
# as system browsers opened via xdg-open) free of LD_PRELOAD.
#
# Needs squashfs-tools, a C compiler and patchelf.
# Usage: appimage-fix-freetype-colr.sh <file.AppImage>...
set -euo pipefail

script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
compat_src="$script_dir/appimage-freetype-colr-compat.c"
shim_name="libghostly-ft-colr-compat.so"

for appimage in "$@"; do
  appimage=$(realpath "$appimage")
  work=$(mktemp -d)

  offset=$("$appimage" --appimage-offset)
  unsquashfs -q -no-progress -d "$work/root" -o "$offset" "$appimage"

  webkit_libs=()
  while IFS= read -r -d '' wk; do
    webkit_libs+=("$wk")
  done < <(find "$work/root/usr/lib" -maxdepth 1 -type f -name 'libwebkit2gtk-4.1.so*' -print0)

  if [ "${#webkit_libs[@]}" -eq 0 ]; then
    echo "no bundled libwebkit2gtk-4.1.so found in $appimage" >&2
    rm -rf "$work"
    exit 1
  fi

  needs_patch=0
  for wk in "${webkit_libs[@]}"; do
    if ! readelf -d "$wk" | grep -Fq "[$shim_name]"; then
      needs_patch=1
    fi
  done
  if [ "$needs_patch" -eq 0 ] && [ -f "$work/root/usr/lib/$shim_name" ]; then
    echo "$shim_name already wired in $(basename "$appimage"); left unchanged"
    rm -rf "$work"
    continue
  fi

  "${CC:-cc}" -O2 -shared -fPIC -Wall -Wextra -Werror "$compat_src" \
    -o "$work/root/usr/lib/$shim_name" -ldl -lpthread

  for wk in "${webkit_libs[@]}"; do
    if ! readelf -d "$wk" | grep -Fq "[$shim_name]"; then
      patchelf --add-needed "$shim_name" "$wk"
    fi
    echo "wired $shim_name into $(basename "$appimage"): usr/lib/$(basename "$wk")"
  done

  mksquashfs "$work/root" "$work/image.squashfs" -root-owned -noappend -comp zstd -b 131072 -quiet -no-progress
  head -c "$offset" "$appimage" > "$work/new.AppImage"
  cat "$work/image.squashfs" >> "$work/new.AppImage"
  chmod 755 "$work/new.AppImage"
  mv "$work/new.AppImage" "$appimage"
  rm -rf "$work"
done
