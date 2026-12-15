#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 1 ]]; then
    echo "Usage: $0 <Contents/Resources/engine directory>" >&2
    exit 2
fi

ENGINE_INPUT="$1"
mkdir -p "$ENGINE_INPUT"
ENGINE_DIR="$(cd "$ENGINE_INPUT" && pwd -P)"
BIN_DIR="$ENGINE_DIR/bin"
LIB_DIR="$ENGINE_DIR/lib"
LICENSE_DIR="$ENGINE_DIR/licenses"
mkdir -p "$BIN_DIR" "$LIB_DIR" "$LICENSE_DIR"

BREW_PREFIX="$(brew --prefix)"
TMUX_PREFIX="$(brew --prefix tmux)"
TMUX_SOURCE="$TMUX_PREFIX/bin/tmux"
TMUX_COPY="$BIN_DIR/tmux"
if [[ ! -x "$TMUX_SOURCE" ]]; then
    echo "Homebrew tmux executable not found: $TMUX_SOURCE" >&2
    exit 1
fi

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/coagentspace-tmux-bundle.XXXXXX")"
trap 'rm -rf "$WORK_DIR"' EXIT
COPIED_MAP="$WORK_DIR/copied-map"
LICENSED_FORMULAS="$WORK_DIR/licensed-formulas"
: > "$COPIED_MAP"
: > "$LICENSED_FORMULAS"

formula_for_path() {
    local source="$1"
    local relative
    case "$source" in
        "$BREW_PREFIX"/opt/*) relative="${source#"$BREW_PREFIX"/opt/}" ;;
        "$BREW_PREFIX"/Cellar/*) relative="${source#"$BREW_PREFIX"/Cellar/}" ;;
        *)
            echo "Cannot identify Homebrew formula for dependency: $source" >&2
            return 1
            ;;
    esac
    printf '%s\n' "${relative%%/*}"
}

copy_formula_licenses() {
    local formula="$1"
    local formula_prefix license relative destination count=0
    formula_prefix="$(brew --prefix "$formula")"
    while IFS= read -r license; do
        [[ -n "$license" ]] || continue
        relative="${license#"$formula_prefix"/}"
        destination="$LICENSE_DIR/$formula/$relative"
        mkdir -p "$(dirname "$destination")"
        cp -p "$license" "$destination"
        count=$((count + 1))
    done < <(find -L "$formula_prefix" -maxdepth 4 -type f \( -iname 'LICENSE*' -o -iname 'COPYING*' -o -iname 'NOTICE*' -o -iname 'COPYRIGHT*' \) -print | sort)
    if [[ "$count" -eq 0 ]]; then
        echo "No third-party license file found for Homebrew formula: $formula" >&2
        return 1
    fi
    printf '%s\n' "$formula" >> "$LICENSED_FORMULAS"
}

is_system_path() {
    case "$1" in
        /usr/lib/*|/System/Library/*|/System/Volumes/Preboot/Cryptexes/OS/System/Library/*) return 0 ;;
        *) return 1 ;;
    esac
}

rpaths_for_image() {
    otool -l "$1" | awk '$1 == "cmd" && $2 == "LC_RPATH" { in_rpath=1; next } in_rpath && $1 == "path" { print $2; in_rpath=0 }'
}

resolve_dependency() {
    local dependency="$1"
    local source_image="$2"
    local candidate suffix rpath base
    case "$dependency" in
        /*) candidate="$dependency" ;;
        @loader_path/*) candidate="$(dirname "$source_image")/${dependency#@loader_path/}" ;;
        @executable_path/*) candidate="$(dirname "$TMUX_SOURCE")/${dependency#@executable_path/}" ;;
        @rpath/*)
            suffix="${dependency#@rpath/}"
            candidate=""
            while IFS= read -r rpath; do
                case "$rpath" in
                    @loader_path/*) base="$(dirname "$source_image")/${rpath#@loader_path/}" ;;
                    @executable_path/*) base="$(dirname "$TMUX_SOURCE")/${rpath#@executable_path/}" ;;
                    *) base="$rpath" ;;
                esac
                if [[ -e "$base/$suffix" ]]; then
                    candidate="$base/$suffix"
                    break
                fi
            done < <(rpaths_for_image "$source_image")
            ;;
        *) candidate="" ;;
    esac
    if [[ -z "$candidate" || ! -e "$candidate" ]]; then
        echo "Unable to resolve tmux dependency '$dependency' from $source_image" >&2
        return 1
    fi
    printf '%s\n' "$candidate"
}

cp -L "$TMUX_SOURCE" "$TMUX_COPY"
chmod 755 "$TMUX_COPY"
copy_formula_licenses tmux

declare -a SOURCES IMAGES
SOURCES=("$TMUX_SOURCE")
IMAGES=("$TMUX_COPY")
index=0
while [[ $index -lt ${#IMAGES[@]} ]]; do
    SOURCE_IMAGE="${SOURCES[$index]}"
    IMAGE="${IMAGES[$index]}"
    index=$((index + 1))

    while IFS= read -r dependency; do
        [[ -n "$dependency" ]] || continue
        if is_system_path "$dependency"; then
            continue
        fi
        SOURCE_DEPENDENCY="$(resolve_dependency "$dependency" "$SOURCE_IMAGE")"
        if is_system_path "$SOURCE_DEPENDENCY"; then
            continue
        fi

        FORMULA="$(formula_for_path "$SOURCE_DEPENDENCY")"
        LIB_NAME="$(basename "$SOURCE_DEPENDENCY")"
        LIB_COPY="$LIB_DIR/$LIB_NAME"
        existing_source="$(awk -F '|' -v dest="$LIB_COPY" '$2 == dest { print $1; exit }' "$COPIED_MAP")"
        if [[ -n "$existing_source" && "$existing_source" != "$SOURCE_DEPENDENCY" ]]; then
            echo "Two Homebrew dependencies map to the same bundled name: $LIB_NAME" >&2
            exit 1
        fi
        if [[ -z "$existing_source" ]]; then
            cp -L "$SOURCE_DEPENDENCY" "$LIB_COPY"
            chmod 755 "$LIB_COPY"
            install_name_tool -id "@loader_path/$LIB_NAME" "$LIB_COPY"
            printf '%s|%s\n' "$SOURCE_DEPENDENCY" "$LIB_COPY" >> "$COPIED_MAP"
            SOURCES+=("$SOURCE_DEPENDENCY")
            IMAGES+=("$LIB_COPY")
        fi

        if ! grep -Fxq "$FORMULA" "$LICENSED_FORMULAS"; then
            copy_formula_licenses "$FORMULA"
        fi

        if [[ "$IMAGE" == "$TMUX_COPY" ]]; then
            replacement="@executable_path/../lib/$LIB_NAME"
        else
            replacement="@loader_path/$LIB_NAME"
        fi
        if [[ "$dependency" != "$replacement" ]]; then
            install_name_tool -change "$dependency" "$replacement" "$IMAGE"
        fi
    done < <(otool -L "$SOURCE_IMAGE" | awk 'NR > 1 { print $1 }')
done

for IMAGE in "${IMAGES[@]}"; do
    while IFS= read -r rpath; do
        case "$rpath" in
            @*|/usr/lib/*|/System/Library/*|/System/Volumes/Preboot/Cryptexes/OS/System/Library/*) ;;
            *) install_name_tool -delete_rpath "$rpath" "$IMAGE" ;;
        esac
    done < <(rpaths_for_image "$IMAGE")

    while IFS= read -r dependency; do
        [[ -n "$dependency" ]] || continue
        case "$dependency" in
            @*|/usr/lib/*|/System/Library/*|/System/Volumes/Preboot/Cryptexes/OS/System/Library/*) ;;
            *) echo "Non-portable dependency remains in $IMAGE: $dependency" >&2; exit 1 ;;
        esac
    done < <(otool -L "$IMAGE" | awk 'NR > 1 { print $1 }')
done

for ((index=${#IMAGES[@]} - 1; index >= 0; index--)); do
    codesign --force --sign - --timestamp=none "${IMAGES[$index]}"
    codesign --verify --strict "${IMAGES[$index]}"
done

echo "Bundled $((${#IMAGES[@]})) tmux image(s) in $ENGINE_DIR/bin and $ENGINE_DIR/lib"
echo "Third-party licenses are in $LICENSE_DIR"
