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
install_name_tool -id @rpath/libpython3.13.dylib "$lib/libpython3.13.dylib"
rsync -a --exclude '__pycache__' --exclude 'site-packages' --exclude 'test/' \
    "$prefix/lib/python3.13/" "$lib/python3.13/"
# uv rewrites the build metadata to the installing user's absolute prefix.
"$python" -I -B - "$prefix" "$lib"/python3.13/_sysconfigdata_*.py <<'PY'
import runpy
import sys
from pathlib import Path
for filename in sys.argv[2:]:
    path = Path(filename)
    values = runpy.run_path(filename)["build_time_vars"]
    lines = ["import sys", "build_time_vars = {"]
    for key, value in values.items():
        expr = " + sys.prefix + ".join(map(repr, value.split(sys.argv[1]))) if isinstance(value, str) else repr(value)
        lines.append(f"    {key!r}: {expr},")
    path.write_text("\n".join([*lines, "}", ""]))
PY
uv pip install --python "$python" --no-deps --link-mode copy --target "$lib/python3.13/site-packages" \
    -r desktop/requirements-macos.txt
rm -rf "$lib/python3.13/site-packages/bin"
cp coagent.py config.toml VERSION LICENSE NOTICE THIRD_PARTY_LICENSES.md "$engine/"
cp src/*.py "$engine/src/"
cp desktop/bridge.py "$engine/desktop/"
rsync -a --exclude '.DS_Store' --exclude 'prototype-redesign.html' static session_templates "$engine/"
bash desktop/bundle-tmux.sh "$engine"
