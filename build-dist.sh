#!/bin/sh
# Copies the files to host for the Flipper One Web Recovery page into dist/
# and zips them. Serve the folder over https as is; it needs no server code.
set -e
cd "$(dirname "$0")"
rm -rf dist web-recovery.zip
mkdir -p dist/assets
cp index.html recovery.css recovery.js picoboot.js rockusb.js dist/
cp assets/*.png dist/assets/
chmod -R a+rX dist
(cd dist && zip -qr ../web-recovery.zip .)
echo "dist/ and web-recovery.zip:"; (cd dist && find . -type f | sort)
