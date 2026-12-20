#!/usr/bin/env bash
# PS2 Recomp Studio: builds a game from an editable source folder instead of the freshly translated one.
#   studio_source.sh <ps2-native-recomp folder> <game name> <source folder> <build folder> [cpp|c|rust]
# It uses the engine's own compiler setup (cxx.sh), shared runtime (runtime.sh) and crash-tolerant ninja (build_units.sh),
# exactly like scripts/port.sh's build_native, only with PS2_GENERATED pointing at the source folder.
set -euo pipefail
ROOT="$1"; name="$2"; src="$3"; out="$4"
here="$ROOT/scripts"
lang="${5:-cpp}"
extra=()
if [ "$lang" != cpp ]; then
  hook="$(cd "$(dirname "$0")" && pwd)/ps2_languages.cmake"
  extra=("-DCMAKE_PROJECT_INCLUDE=$hook" "-DPS2_STUDIO_LANG=$lang")
fi
[ -f "$src/table.cpp" ] && [ -f "$src/units.hpp" ] || { echo "$src has no table.cpp/units.hpp: get the source first" >&2; exit 1; }
py=()
for candidate in python3 python "py -3"; do
  if $candidate -c 'import sys; sys.exit(sys.version_info < (3,))' > /dev/null 2>&1; then py=($candidate); break; fi
done
[ ${#py[@]} -gt 0 ] || { echo "no Python 3 found" >&2; exit 1; }
py+=(-X utf8)
ninja_jobs=
if [ -n "${PS2_JOBS:-}" ]; then ninja_jobs="-j$PS2_JOBS"; fi
. "$here/runtime.sh"
. "$here/build_units.sh"
. "$here/cxx.sh"
shared_runtime
config="${cxx_flags[*]} ${runtime_lib:-own runtime} src=$src lang=$lang hook=${extra[*]}"
if [ ! -f "$out/build.ninja" ] || [ "$(cat "$out/.port-config" 2> /dev/null)" != "$config" ]; then
  echo "== configuring $out"
  cmake -S "$ROOT" -B "$out" -G Ninja -DCMAKE_BUILD_TYPE=$build_type "${cxx_flags[@]}" -DPS2_GENERATED="$src" -DPS2_RUNTIME_LIB="$runtime_lib" "${extra[@]}"
  echo "$config" > "$out/.port-config"
fi
echo "== compiling (only the files you changed are compiled again)"
ps2_ninja "$out" ps2run
echo "== built $out/ps2run"
