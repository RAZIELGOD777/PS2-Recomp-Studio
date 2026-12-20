#!/usr/bin/env python3
"""Packs one built PS2 game into a single AppImage (Linux): the game program (ps2run), its game folder from the engine
(translated code, VU programs, files read from the disc), the disc image and the libraries the program needs.

Used by PS2 Recomp Studio's "Make AppImage" button:
  python3 -I game_appimage.py --runner build/native-x/ps2run --game games/x --disc Game.iso --name "Game" --slug x
         [--icon cover.png] [--env KEY=VALUE ...] [--out ~/AppImages]

The AppImage keeps nothing it writes inside itself: on the first start the game folder is copied to
~/.local/share/PS2RS-apps/<slug>/game (code translated while playing is added there), and the memory card, quick saves
and keys live in ~/.local/share/PS2RS-apps/<slug>/ too.
"""
import argparse
import importlib.util
import os
import shutil
import subprocess
import sys
from pathlib import Path

MAKER = Path.home() / ".local/share/appimage-maker/appimage_maker.py"

RUN_SH = r"""#!/bin/sh
# starts @NAME@ from inside its AppImage; everything the game writes goes to ~/.local/share/PS2RS-apps/@SLUG@
HERE="$(dirname "$(readlink -f "$0")")"
DATA="${XDG_DATA_HOME:-$HOME/.local/share}/PS2RS-apps/@SLUG@"
mkdir -p "$DATA"
STAMP="$(cat "$HERE/game.stamp" 2>/dev/null)"
if [ ! -d "$DATA/game" ] || [ "$(cat "$DATA/game.stamp" 2>/dev/null)" != "$STAMP" ]; then
  # first start, or a newer AppImage: a fresh copy of the game folder (it is small; the disc stays in the AppImage)
  rm -rf "$DATA/game.new" && cp -r "$HERE/game" "$DATA/game.new" && chmod -R u+w "$DATA/game.new" &&
    rm -rf "$DATA/game" && mv "$DATA/game.new" "$DATA/game" && printf '%s' "$STAMP" > "$DATA/game.stamp"
fi
ln -sfn "$HERE/disc.iso" "$DATA/game/disc.iso"
[ -e "$DATA/memcard.ps2" ] || cp "$HERE/memcard.ps2" "$DATA/memcard.ps2" 2>/dev/null
chmod u+w "$DATA/memcard.ps2" 2>/dev/null
@ENV@
cd "$DATA" || exit 1
exec "$HERE/ps2run" --disc "$HERE/disc.iso" --window --game-dir "$DATA/game" --memcard "$DATA/memcard.ps2" "$@"
"""

# written by a run, not needed to start one
SKIP = {"disc.iso", "explore_ram.bin", "shots", "warm.ps2", "explore.ps2", "logs"}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--runner", required=True)
    ap.add_argument("--game", required=True)
    ap.add_argument("--disc", required=True)
    ap.add_argument("--name", required=True)
    ap.add_argument("--slug", required=True)
    ap.add_argument("--icon")
    ap.add_argument("--memcard")
    ap.add_argument("--env", action="append", default=[])
    ap.add_argument("--out", default=str(Path.home() / "AppImages"))
    a = ap.parse_args()

    spec = importlib.util.spec_from_file_location("appimage_maker", MAKER)
    if not spec:
        sys.exit("AppImage Maker is not installed (%s)" % MAKER)
    am = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(am)
    if not am.RUNTIME.is_file():
        sys.exit("the AppImage runtime is missing: %s" % am.RUNTIME)
    if not shutil.which("mksquashfs"):
        sys.exit("mksquashfs is not installed (sudo pacman -S squashfs-tools)")

    disc = Path(a.disc).resolve()
    if not disc.is_file():
        sys.exit("the disc image is not there: %s" % a.disc)
    out_dir = Path(a.out).expanduser()
    out_dir.mkdir(parents=True, exist_ok=True)
    out = out_dir / ("%s-x86_64.AppImage" % am.safe_name(a.name))
    # built next to the output (a big disc does not fit everywhere /tmp is in memory)
    work = out_dir / (".build-" + a.slug)
    shutil.rmtree(work, ignore_errors=True)
    app = work / "AppDir"
    (app / "app").mkdir(parents=True)
    try:
        print("Copying the game program and its game folder ...", flush=True)
        shutil.copy2(a.runner, app / "app" / "ps2run")
        shutil.copytree(a.game, app / "app" / "game", symlinks=False,
                        ignore=lambda d, names: [n for n in names if (n in SKIP or n.endswith(".lock")) and Path(d) == Path(a.game)])
        (app / "app" / "game.stamp").write_text(str(os.stat(a.runner).st_mtime_ns))
        if a.memcard and Path(a.memcard).is_file():
            shutil.copy2(a.memcard, app / "app" / "memcard.ps2")
        print("Copying the disc (%.1f GB) ..." % (disc.stat().st_size / 1e9), flush=True)
        shutil.copyfile(disc, app / "app" / "disc.iso")
        env = "\n".join("export %s='%s'" % (k, v.replace("'", "'\\''")) for k, v in (e.split("=", 1) for e in a.env if "=" in e))
        run = app / "app" / "run.sh"
        run.write_text(RUN_SH.replace("@NAME@", a.name).replace("@SLUG@", a.slug).replace("@ENV@", env))
        run.chmod(0o755)

        print("Finding libraries ...", flush=True)
        am.bundle_libs([app / "app" / "ps2run"], app / "usr" / "lib", print)
        am.make_appdir(app, a.name, Path("app/run.sh"), [], a.icon, {"categories": "Game;"}, print)

        print("Compressing (a few minutes for a DVD) ...", flush=True)
        sq = work / "app.squashfs"
        r = subprocess.run(["mksquashfs", str(app), str(sq), "-root-owned", "-noappend", "-comp", "zstd", "-quiet"],
                           capture_output=True, text=True)
        if r.returncode != 0:
            sys.exit("mksquashfs failed: " + (r.stderr or r.stdout)[-500:])
        tmp = out.with_suffix(".AppImage.part")
        with open(tmp, "wb") as fo:
            fo.write(am.RUNTIME.read_bytes())
            with open(sq, "rb") as fi:
                shutil.copyfileobj(fi, fo, 1 << 22)
        tmp.chmod(0o755)
        tmp.replace(out)
    finally:
        shutil.rmtree(work, ignore_errors=True)
    print("Done: %s (%.1f GB)" % (out, out.stat().st_size / 1e9), flush=True)


if __name__ == "__main__":
    main()
