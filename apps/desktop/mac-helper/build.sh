#!/bin/sh
set -eu
cd "$(dirname "$0")"
# Keep the installed helper unchanged when its sources are unchanged.
if [ -x vpad-mac-helper ] && [ vpad-mac-helper -nt Sources/main.swift ] && [ vpad-mac-helper -nt build.sh ]; then
    exit 0
fi
cache="$(mktemp -d "${TMPDIR:-/tmp}/vpad-swift.XXXXXXXX")"
trap 'rm -rf "$cache"' EXIT
swiftc -module-cache-path "$cache" -O Sources/main.swift -o vpad-mac-helper -framework AppKit -framework ApplicationServices -framework Carbon
