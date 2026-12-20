# PS2 Recomp Studio

A desktop app that turns a PS2 game **you own** (your own disc image) into a native Windows or Linux program. It drives the [ps2-native-recomp](https://github.com/exoteric33/ps2-native-recomp) engine (MIT): it translates the game's code to C++, test-runs it without a window to find all of its code (including programs the game loads later from the disc), and builds a game you start with Play.

**No games, disc images or BIOS files are included.** Please don't share games built with this.

## Install
Download the Windows or Linux package from **Releases**, or on Linux use this source:
- **Windows 10/11:** unzip and run `PS2 Recomp Studio.exe`. The first setup downloads the engine and its own build tools (about 312 MB).
- **Linux:** `bash Linux/install.sh` once (installs clang, CMake, Ninja, SDL2, Python and git, and downloads Electron), then `bash Linux/ps2-studio.sh`. Arch/CachyOS, Ubuntu/Debian or Fedora.

First run: press **Set up engine now** (it downloads and builds the engine, a few minutes). Then add your disc image (.iso) and press Play: the first time this builds the game (a few minutes). A Vulkan-capable graphics card is needed.

## Decompile & rebuild (C, C++ or Rust)
Choose a language and press **Decompile & rebuild**. The Studio writes the whole game program as source code and builds the game from it. Edit a file, press **Build my source**, and Play starts your version (switch off *Play my source* for the original). `FUNCTIONS.txt` in the source folder lists where every function starts.
- The code follows the PS2's processor step by step. The PS2 runtime (graphics, sound, system) stays the engine's C++.
- Discs that boot a small loader are handled: the programs it starts are translated too.
- C runs as fast as C++; Rust is somewhat slower and needs `rustc` ([rustup.rs](https://rustup.rs)).
- Optional: [Ghidra](https://ghidra-sre.org) 12 or newer with [ghidra-emotionengine-reloaded](https://github.com/chaoticgd/ghidra-emotionengine-reloaded) gives the functions names.
- Tested on Linux. On Windows this part is new and not tested yet.

Not affiliated with Sony. Licence: GPL-3.0 (the engine it downloads keeps its MIT licence). See `NOTICES.md`.
