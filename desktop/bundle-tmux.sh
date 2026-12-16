#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 1 ]]; then
    echo "Usage: $0 <engine directory>" >&2
    exit 2
fi

ENGINE_DIR="$(mkdir -p "$1" && cd "$1" && pwd -P)"
BUILD_DIR="$(mktemp -d /tmp/cas-tmux.XXXXXX)"
trap 'rm -rf "$BUILD_DIR"' EXIT

# Versions and SHA256 values match the installed Homebrew receipts, except
# libevent's official release tarball checksum from current Homebrew metadata.
TMUX_URL="https://github.com/tmux/tmux/releases/download/3.7b/tmux-3.7b.tar.gz"
TMUX_SHA256="87f2e99e3b685973f2ca002ffd6ed7e51a5744f7009daae5a15670b6d532db96"
LIBEVENT_URL="https://github.com/libevent/libevent/releases/download/release-2.1.13-stable/libevent-2.1.13-stable.tar.gz"
LIBEVENT_SHA256="f7e9383b8c0baa81b687e5b5eecc01beefaf1b19b64151d95ed61647fe7a315c"
UTF8PROC_URL="https://github.com/JuliaStrings/utf8proc/archive/refs/tags/v2.11.3.tar.gz"
UTF8PROC_SHA256="abfed50b6d4da51345713661370290f4f4747263ee73dc90356299dfc7990c78"

DOWNLOADS="$BUILD_DIR/downloads"
SOURCES="$BUILD_DIR/src"
PREFIX="$BUILD_DIR/prefix"
mkdir -p "$DOWNLOADS" "$SOURCES" "$PREFIX"

fetch() {
    local name="$1" url="$2" expected="$3" archive="$DOWNLOADS/$1.tar.gz"
    curl --fail --location --silent --show-error "$url" --output "$archive"
    printf '%s  %s\n' "$expected" "$archive" | shasum -a 256 -c -
    tar -xzf "$archive" -C "$SOURCES"
}

fetch tmux "$TMUX_URL" "$TMUX_SHA256"
fetch libevent "$LIBEVENT_URL" "$LIBEVENT_SHA256"
fetch utf8proc "$UTF8PROC_URL" "$UTF8PROC_SHA256"

TMUX_SOURCE="$SOURCES/tmux-3.7b"
LIBEVENT_SOURCE="$SOURCES/libevent-2.1.13-stable"
UTF8PROC_SOURCE="$SOURCES/utf8proc-2.11.3"
SDKROOT="$(xcrun --sdk macosx --show-sdk-path)"
CC="$(xcrun --find clang)"
export MACOSX_DEPLOYMENT_TARGET=13.0
export CC
export PKG_CONFIG_LIBDIR="$PREFIX/lib/pkgconfig:$PREFIX/share/pkgconfig"

UTF8PROC_BUILD="$BUILD_DIR/utf8proc-build"
cmake -S "$UTF8PROC_SOURCE" -B "$UTF8PROC_BUILD" \
    -DCMAKE_BUILD_TYPE=Release \
    -DCMAKE_INSTALL_PREFIX="$PREFIX" \
    -DCMAKE_OSX_ARCHITECTURES=arm64 \
    -DCMAKE_OSX_DEPLOYMENT_TARGET=13.0 \
    -DCMAKE_OSX_SYSROOT="$SDKROOT" \
    -DBUILD_SHARED_LIBS=OFF
cmake --build "$UTF8PROC_BUILD" --parallel 2
cmake --install "$UTF8PROC_BUILD"

(
    cd "$LIBEVENT_SOURCE"
    env ac_cv_func_pipe2=no \
        CFLAGS="-O2 -arch arm64 -mmacosx-version-min=13.0 -isysroot $SDKROOT" \
        CPPFLAGS="-I$PREFIX/include -arch arm64 -mmacosx-version-min=13.0 -isysroot $SDKROOT" \
        LDFLAGS="-L$PREFIX/lib -arch arm64 -mmacosx-version-min=13.0 -isysroot $SDKROOT" \
        PKG_CONFIG_PATH= \
        ./configure --prefix="$PREFIX" --disable-shared --enable-static \
            --disable-openssl --disable-debug-mode --disable-samples --disable-libevent-regress
    make -j2
    make install
)

(
    cd "$TMUX_SOURCE"
    env CFLAGS="-O2 -arch arm64 -mmacosx-version-min=13.0 -isysroot $SDKROOT -I$PREFIX/include" \
        CPPFLAGS="-I$PREFIX/include -arch arm64 -mmacosx-version-min=13.0 -isysroot $SDKROOT" \
        LDFLAGS="-L$PREFIX/lib -arch arm64 -mmacosx-version-min=13.0 -isysroot $SDKROOT" \
        PKG_CONFIG_PATH= \
        ./configure --prefix="$PREFIX" --sysconfdir=/etc \
            --enable-utf8proc --with-TERM=screen-256color
    make -j2
    make install
)

BIN_DIR="$ENGINE_DIR/bin"
LICENSE_DIR="$ENGINE_DIR/licenses"
mkdir -p "$BIN_DIR" "$LICENSE_DIR/tmux" "$LICENSE_DIR/libevent" "$LICENSE_DIR/utf8proc"
install -m 755 "$PREFIX/bin/tmux" "$BIN_DIR/tmux"
cp "$TMUX_SOURCE/COPYING" "$LICENSE_DIR/tmux/COPYING"
cp "$LIBEVENT_SOURCE/LICENSE" "$LICENSE_DIR/libevent/LICENSE"
cp "$UTF8PROC_SOURCE/LICENSE.md" "$LICENSE_DIR/utf8proc/LICENSE.md"

TMUX_BIN="$BIN_DIR/tmux"
[[ "$(lipo -archs "$TMUX_BIN")" == "arm64" ]]
MINOS="$(otool -l "$TMUX_BIN" | awk '$1 == "cmd" && $2 == "LC_BUILD_VERSION" {build=1; next} build && $1 == "minos" {print $2; exit}')"
[[ "$MINOS" == "13.0" ]]
if nm -u "$TMUX_BIN" | grep -q '_pipe2$'; then
    echo "tmux references pipe2, which is unavailable on macOS 13" >&2
    exit 1
fi
otool -L "$TMUX_BIN" | awk 'NR > 1 {print $1}' | while IFS= read -r dependency; do
    case "$dependency" in
        /usr/lib/*|/System/Library/*|/System/Volumes/Preboot/Cryptexes/OS/System/Library/*) ;;
        *) echo "Non-system tmux runtime dependency: $dependency" >&2; exit 1 ;;
    esac
done

"$TMUX_BIN" -V
TMUX_TMPDIR="$BUILD_DIR" "$TMUX_BIN" -L portable-smoke -f /dev/null new-session -d -s smoke 'sleep 1'
TMUX_TMPDIR="$BUILD_DIR" "$TMUX_BIN" -L portable-smoke list-sessions
TMUX_TMPDIR="$BUILD_DIR" "$TMUX_BIN" -L portable-smoke kill-server

echo "Portable tmux installed at $TMUX_BIN (arm64, macOS $MINOS minimum)."
echo "Runtime dependencies: system ncurses and macOS system libraries; libevent and utf8proc are static."
