#!/bin/sh
# Chạy kiểm thử rồi đóng gói phần mềm khảo sát thành dist/TDS-Khao-sat-v<phiên bản>.zip
set -eu
VERSION="${1:-1.0}"
HERE="$(cd "$(dirname "$0")" && pwd)"
DIST="$HERE/../dist"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT

node --test "$HERE/tests/tds-core.test.js"

mkdir -p "$STAGE/TDS-Khao-sat" "$DIST"
cp -R "$HERE/TDS-Khao-sat.html" "$HERE/HUONG-DAN.txt" "$HERE/assets" "$STAGE/TDS-Khao-sat/"
ZIP="$DIST/TDS-Khao-sat-v$VERSION.zip"
rm -f "$ZIP"
(cd "$STAGE" && COPYFILE_DISABLE=1 zip -rq -X "$ZIP" TDS-Khao-sat -x '*.DS_Store' '._*')
unzip -l "$ZIP"
