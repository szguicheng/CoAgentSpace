#!/usr/bin/env bash
# Build a private, relocatable Python runtime without copying a developer's venv or data.
set -euo pipefail
cd "$(dirname "$0")/.."
engine="${1:?expected an empty engine directory}"
python="$(uv python find --managed-python 3.13)"
prefix="$(dirname "$(dirname "$python")")"
lib="$engine/.venv/lib"
mkdir -p "$engine"/{desktop,src} "$engine/.venv/bin" "$lib/python3.13"
cp "$python" "$engine/.venv/bin/python"
cp "$prefix/lib/libpython3.13.dylib" "$lib/"
rsync -a --exclude '__pycache__' --exclude 'site-packages' --exclude 'test/' \
    "$prefix/lib/python3.13/" "$lib/python3.13/"
uv pip install --python "$python" --no-deps --link-mode copy --target "$lib/python3.13/site-packages" \
    -r desktop/requirements-macos.txt
rm -rf "$lib/python3.13/site-packages/bin"
cp coagent.py config.toml VERSION LICENSE NOTICE THIRD_PARTY_LICENSES.md "$engine/"
cp src/*.py "$engine/src/"
cp desktop/bridge.py "$engine/desktop/"
rsync -a --exclude '.DS_Store' static session_templates "$engine/"
find "$engine/.venv" -type f \( -name '*.so' -o -name '*.dylib' -o -name python \) -exec codesign --sign - --force --timestamp=none {} \; 2>/dev/null
"$engine/.venv/bin/python" -I -B -c 'import mcp, fastapi, uvicorn, websockets'
bash desktop/bundle-tmux.sh "$engine"
