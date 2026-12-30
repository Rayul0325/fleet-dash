#!/bin/bash
# Build helper/out/fleet-helper for Apple Silicon Macs with the system compiler only.
# No downloads, no third-party code, no sudo. Safe to run repeatedly.
#
# Exit codes: 0 built and smoke-tested | 3 no usable compiler/SDK | 4 compile failed
#             5 broken source tree (VERSION/source missing or malformed) | 6 built file does not run
#
# Minimum macOS: 11.0 (the first release that runs on Apple Silicon), so the same file runs on every
# Apple Silicon Mac regardless of how recent its macOS is. Newer-only APIs are not used.

set -u

# builtins only up to the compiler check, so an empty PATH is reported as "no compiler", not a crash
HERE="${BASH_SOURCE[0]%/*}"
[ "$HERE" = "${BASH_SOURCE[0]}" ] && HERE="."
HERE="$(cd "$HERE" && pwd)" || exit 5
SRC="$HERE/fleet-helper.c"
OUT_DIR="$HERE/out"
OUT="$OUT_DIR/fleet-helper"
MIN_MACOS="11.0"

fail() { # fail <code> <message in plain Korean>
  printf '%s\n' "$2" >&2
  exit "$1"
}

command -v xcrun >/dev/null 2>&1 || fail 3 "컴파일러(clang)를 찾지 못했습니다. 맥에 개발 도구(Xcode Command Line Tools)가 설치되어 있어야 합니다."
xcrun --sdk macosx --find clang >/dev/null 2>&1 || fail 3 "컴파일러(clang)를 찾지 못했습니다. 맥에 개발 도구(Xcode Command Line Tools)가 설치되어 있어야 합니다."
xcrun --sdk macosx --show-sdk-path >/dev/null 2>&1 || fail 3 "맥용 개발 키트(SDK)를 찾지 못했습니다. 개발 도구가 제대로 설치되어 있는지 확인해 주세요."

[ -f "$SRC" ] || fail 5 "보조 프로그램 소스(fleet-helper.c)를 찾지 못했습니다."
[ -f "$HERE/VERSION" ] || fail 5 "VERSION 파일을 찾지 못했습니다."
VERSION="$(head -n 1 "$HERE/VERSION" | tr -d '\r\n ')"
case "$VERSION" in
  "" | *[!0-9A-Za-z._+-]*) fail 5 "VERSION 파일의 내용이 올바르지 않습니다(영문·숫자·점·하이픈만 쓸 수 있습니다)." ;;
esac

mkdir -p "$OUT_DIR" || fail 5 "출력 폴더를 만들 수 없습니다: $OUT_DIR"
# build inside a scratch folder under out/ (same volume, so the final mv is atomic) and under the final
# file name, so the code-signature identifier reads "fleet-helper"
TMPD="$(mktemp -d "$OUT_DIR/.build.XXXXXX")" || fail 5 "임시 폴더를 만들 수 없습니다: $OUT_DIR"
TMP="$TMPD/fleet-helper"
trap 'rm -rf "$TMPD"' EXIT

if ! xcrun --sdk macosx clang -O2 -arch arm64 -mmacosx-version-min="$MIN_MACOS" -Wall -Wextra \
  -DFLEET_HELPER_VERSION="\"$VERSION\"" \
  -framework IOKit -framework CoreFoundation \
  -o "$TMP" "$SRC"; then
  fail 4 "보조 프로그램을 만드는 중 컴파일이 실패했습니다. 위의 컴파일러 메시지를 확인해 주세요."
fi

# smoke test: the file must run and print exactly the version from VERSION
GOT="$("$TMP" --version 2>/dev/null)" || fail 6 "만들어진 보조 프로그램이 실행되지 않습니다."
[ "$GOT" = "$VERSION" ] || fail 6 "만들어진 보조 프로그램의 버전($GOT)이 VERSION 파일($VERSION)과 다릅니다."

mv -f "$TMP" "$OUT" || fail 5 "만든 파일을 제자리로 옮기지 못했습니다."
rm -rf "$TMPD"
trap - EXIT
printf 'built %s %s\n' "$OUT" "$VERSION"
