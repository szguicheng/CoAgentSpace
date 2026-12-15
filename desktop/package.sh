#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd -P)"
BUILD_PROFILE="debug"
CARGO_ARGS=(--manifest-path desktop/Cargo.toml --target-dir desktop/target)

if [[ $# -gt 1 ]]; then
    echo "Usage: $0 [--release]" >&2
    exit 2
fi

if [[ $# -eq 1 ]]; then
    if [[ "$1" == "--release" ]]; then
        BUILD_PROFILE="release"
        CARGO_ARGS+=(--release)
    elif [[ "$1" == "--help" || "$1" == "-h" ]]; then
        echo "Usage: $0 [--release]"
        exit 0
    else
        echo "Usage: $0 [--release]" >&2
        exit 2
    fi
fi

if [[ "$(uname -s)" != "Darwin" ]]; then
    echo "CoAgentSpace.app packaging requires macOS." >&2
    exit 1
fi

cd "$REPO_ROOT"
cargo build --locked "${CARGO_ARGS[@]}"

APP_BUNDLE="${COAGENT_DIST_DIR:-$SCRIPT_DIR/dist}/CoAgentSpace.app"
EXECUTABLE="$SCRIPT_DIR/target/$BUILD_PROFILE/coagentspace-desktop"
if [[ ! -x "$EXECUTABLE" ]]; then
    echo "Built executable was not found at $EXECUTABLE" >&2
    exit 1
fi

rm -rf "$APP_BUNDLE"
mkdir -p "$APP_BUNDLE/Contents/MacOS" "$APP_BUNDLE/Contents/Resources"
cp "$EXECUTABLE" "$APP_BUNDLE/Contents/MacOS/coagentspace-desktop"
cp "$SCRIPT_DIR/Info.plist" "$APP_BUNDLE/Contents/Info.plist"
cp "$SCRIPT_DIR/icons/icon.icns" "$APP_BUNDLE/Contents/Resources/icon.icns"
if [[ "$BUILD_PROFILE" == release ]]; then
    bash "$SCRIPT_DIR/bundle-engine.sh" "$APP_BUNDLE/Contents/Resources/engine"
else
    printf '%s\n' "$REPO_ROOT" > "$APP_BUNDLE/Contents/Resources/runtime-root.txt"
fi

codesign --force --sign - --timestamp=none "$APP_BUNDLE"
codesign --verify --deep --strict "$APP_BUNDLE"
echo "Created $APP_BUNDLE"
