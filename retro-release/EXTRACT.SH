#!/bin/sh
#
#  Unpacks ENiGMA BBS @VERSION@ from ENIGMA.ZIP, next to this script.
#
#      sh EXTRACT.SH [DIR]
#
#  DIR (the current directory if not given) gets enigma-bbs-@VERSION@/. An
#  existing enigma-bbs-@VERSION@/ is never overwritten. Nothing else is run:
#  no npm, no install. The next steps are printed at the end.
#
set -eu

VERSION='@VERSION@'
TOP="enigma-bbs-$VERSION"

fail() {
    echo "EXTRACT.SH: $*" >&2
    exit 1
}

here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd) ||
    fail "cannot find the directory this script is in"
zip="$here/ENIGMA.ZIP"
[ -f "$zip" ] || fail "ENIGMA.ZIP is not next to this script, in $here"

if command -v unzip > /dev/null 2>&1; then
    tool=unzip
elif command -v bsdtar > /dev/null 2>&1; then
    tool=bsdtar
else
    fail "unzip (or bsdtar) is needed to unpack ENIGMA.ZIP. Install unzip" \
        "(apt install unzip, dnf install unzip, brew install unzip) and run this again."
fi

dest=${1:-.}
if [ ! -d "$dest" ]; then
    mkdir -p -- "$dest" || fail "cannot create $dest"
fi
dest=$(CDPATH='' cd -- "$dest" && pwd) || fail "cannot change to $dest"

[ -w "$dest" ] || fail "cannot write to $dest"

target="$dest/$TOP"
if [ -e "$target" ] || [ -L "$target" ]; then
    fail "$target already exists. Move it out of the way," \
        "or give another directory: sh EXTRACT.SH DIR"
fi

if [ "$tool" = unzip ]; then
    #  Info-ZIP unzip restores the executable bits (oputil.js, main.js)
    unzip -q -n "$zip" -d "$dest" || fail "unzip could not unpack $zip"
else
    bsdtar -xf "$zip" -C "$dest" || fail "bsdtar could not unpack $zip"
fi

[ -f "$target/main.js" ] || fail "unpacking $zip did not make $target"

cat << DONE

ENiGMA BBS $VERSION is unpacked in $target

Next steps:

  1. Install Node.js @NODE@. On Linux, also Python 3, make and g++ (Debian:
     build-essential) for the native modules; macOS needs nothing more.
  2. cd "$target"
  3. npm ci
  4. ./oputil.js config new
  5. ./main.js
  6. From another terminal: telnet localhost 8888

See ENIGMA.DOC, "Initial Configuration".
DONE
