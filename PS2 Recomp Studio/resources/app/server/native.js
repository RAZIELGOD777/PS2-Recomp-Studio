// The native engine: ps2-native-recomp (github.com/exoteric33/ps2-native-recomp, MIT).
// The Studio fetches it once, lets it download its own portable toolchain, and
// drives its scripts/port.sh for each game. Everything here is per-game options
// plus the steps the one-click "Play" button chains together.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const NATIVE_REPO = "exoteric33/ps2-native-recomp";
export const NATIVE_COMMIT = "a50471a823c64e0e2893329527820a7c4deed608"; // the version the Studio was set up against

/** options a game can have, with their defaults (shown in the Studio's Options card) */
export const DEFAULT_OPTS = {
  engine: "native",        // "native" (ps2-native-recomp) or "ps2recomp" (experimental)
  ghidra: false,           // also make a Ghidra project + decompiled C when building
  widescreen: false,       // tell the game the TV is 16:9 (needs a rebuild)
  scale: 1,                // 1 = PS2 resolution, 2 = twice (strong graphics card)
  gpu: "auto",             // "auto", "dx12" or "vulkan"
  fullscreen: false,       // start in full screen (F11 switches)
  fastBuild: false,        // skip the test runs that find code the first pass missed (code is then translated while playing)
  exploreFrames: 3600,     // frames per test run while building
  pnach: "",               // a PCSX2 patch file (.pnach) to build in
  pnachSection: "",        // ...and the section of it to switch on (e.g. "Widescreen 16:9")
  audioStretch: true,      // slow the sound down instead of chopping it when the game runs slow
  useSource: false,        // play the build made from the project's Source folder (your edited C++)
};
/** options that change what gets built (the others only change how it starts) */
const BUILD_KEYS = ["widescreen", "fastBuild", "exploreFrames", "pnach", "pnachSection"];

export function createNative({ TOOLS, runCmd, log, loadProject, saveProject, running }) {
  const NATIVE = path.join(TOOLS, "ps2-native-recomp");
  const IS_WIN = process.platform === "win32";
  const EXE = IS_WIN ? ".exe" : ""; // the engine's programs (ps2run) have no .exe on Linux
  const PWSH = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const toolsDir = () => path.join(NATIVE, "tools", "portable");
  const bashExe = () => path.join(toolsDir(), "mingit", "usr", "bin", "bash.exe");
  // Linux: the system's Python 3 (the engine's scripts need nothing beyond the standard library)
  const pythonExe = () => (IS_WIN ? path.join(toolsDir(), "python", "python.exe") : "python3");
  const posix = (p) => (IS_WIN ? p.replace(/\\/g, "/").replace(/^([A-Za-z]):/, (m, d) => "/" + d.toLowerCase()) : p);
  const psq = (s) => "'" + String(s).replace(/'/g, "''") + "'";
  const nameOf = (p) => ("g" + String(p.serial || p.id).replace(/[^A-Za-z0-9]/g, "").toLowerCase()).slice(0, 32);
  const gameDir = (p) => path.join(NATIVE, "games", nameOf(p));
  const opts = (p) => ({ ...DEFAULT_OPTS, ...(p.opts || {}) });
  const buildSig = (p) => JSON.stringify(BUILD_KEYS.map((k) => opts(p)[k]));

  function status() {
    let ready = false, commit = null;
    try { commit = fs.readFileSync(path.join(NATIVE, ".studio-ready"), "utf8").trim(); ready = true; } catch {}
    return { ready, commit, dir: NATIVE, installed: fs.existsSync(path.join(NATIVE, "scripts", "port.sh")) };
  }

  /** bash (the portable MinGit one) with the native toolchain's environment */
  function bash(job, args, capture) {
    // Linux: the system bash and toolchain (clang, CMake, Ninja, SDL2, Vulkan); PS2_JOBS / PS2_SCALE pass through
    if (!IS_WIN) return runCmd(job, "bash", args, { cwd: NATIVE, capture });
    const env = path.join(toolsDir(), "env.ps1");
    const cmd = `$ErrorActionPreference='Stop'; . ${psq(env)} -Quiet -Keep PS2_JOBS,PS2_SCALE; Set-Location -LiteralPath ${psq(NATIVE)}; & ${psq(bashExe())} ${args.map(psq).join(" ")}; exit $LASTEXITCODE`;
    return runCmd(job, PWSH, ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", cmd], { cwd: NATIVE, capture });
  }

  /** Linux: fetch the engine with git (a later update only fetches what changed); built games and saves stay */
  async function downloadLinux(job, ref) {
    log(job, `Fetching ps2-native-recomp (${ref.length > 12 ? ref.slice(0, 10) : ref})…`, "ui");
    const git = (args) => runCmd(job, "git", args, { cwd: TOOLS });
    let code = 0;
    if (!fs.existsSync(path.join(NATIVE, ".git"))) {
      if (fs.existsSync(NATIVE) && fs.readdirSync(NATIVE).length) throw new Error(`${NATIVE} exists but is not a git checkout: move it away, then press Set up again.`);
      code = await git(["clone", `https://github.com/${NATIVE_REPO}.git`, NATIVE]);
    } else code = await git(["-C", NATIVE, "fetch", "origin"]);
    if (code === 0) code = await git(["-C", NATIVE, "checkout", "--quiet", "--force", ref === "main" ? "origin/main" : ref]);
    if (code !== 0) throw new Error("Could not download ps2-native-recomp (check the internet connection, and that git is installed).");
  }

  async function download(job, ref) {
    if (!IS_WIN) return downloadLinux(job, ref);
    const zip = path.join(TOOLS, "ps2-native-recomp.zip"), tmp = path.join(TOOLS, "ps2-native-recomp.unpack");
    const url = `https://codeload.github.com/${NATIVE_REPO}/zip/${ref}`;
    log(job, `Downloading ps2-native-recomp (${ref.length > 12 ? ref.slice(0, 10) : ref})…`, "ui");
    // a fresh copy is unpacked next to the old one and copied over it, so the downloaded tools, built games and saves stay
    const code = await runCmd(job, PWSH, ["-NoLogo", "-NoProfile", "-Command",
      `$ProgressPreference='SilentlyContinue'; $ErrorActionPreference='Stop'; Invoke-WebRequest -UseBasicParsing -Uri ${psq(url)} -OutFile ${psq(zip)}; ` +
      `if (Test-Path ${psq(tmp)}) { Remove-Item -Recurse -Force ${psq(tmp)} }; Expand-Archive -LiteralPath ${psq(zip)} -DestinationPath ${psq(tmp)}; ` +
      `$d = Get-ChildItem -LiteralPath ${psq(tmp)} -Directory | Select-Object -First 1; New-Item -ItemType Directory -Force ${psq(NATIVE)} | Out-Null; ` +
      `Copy-Item -Path (Join-Path $d.FullName '*') -Destination ${psq(NATIVE)} -Recurse -Force; Remove-Item -Recurse -Force ${psq(tmp)}; Remove-Item -Force ${psq(zip)}`]);
    if (code !== 0) throw new Error("Could not download ps2-native-recomp (check the internet connection).");
  }

  async function setup(job, ref) {
    fs.mkdirSync(TOOLS, { recursive: true });
    if (ref || !status().installed) await download(job, ref || NATIVE_COMMIT);
    let code;
    if (IS_WIN) {
      log(job, "Fetching its build tools (llvm-mingw, CMake, Ninja, Python, MinGit; about 312 MB the first time)…", "ui");
      code = await runCmd(job, PWSH, ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(NATIVE, "scripts", "portable.ps1")], { cwd: NATIVE });
      if (code !== 0) throw new Error("Fetching the native engine's tools failed (see the log above).");
    } else {
      // Linux: the system's tools (Linux/install.sh installs them)
      const missing = [];
      for (const t of ["bash", "git", "clang++", "cmake", "ninja", "python3", "curl"]) {
        if ((await runCmd(job, "bash", ["-c", `command -v ${t}`], { quiet: true, silent: true })) !== 0) missing.push(t);
      }
      if ((await runCmd(job, "pkg-config", ["--exists", "sdl2"], { quiet: true, silent: true })) !== 0) missing.push("SDL2 (development files)");
      if (missing.length) throw new Error(`Missing on this PC: ${missing.join(", ")}. Run Linux/install.sh in the Studio folder (or: sudo pacman -S --needed clang cmake ninja python sdl2-compat curl git).`);
    }
    log(job, "Building the native engine's translator tools…", "ui");
    code = await bash(job, ["scripts/setup.sh", "--native-only"]);
    if (code !== 0) throw new Error("Building the native engine failed (see the log above).");
    fs.writeFileSync(path.join(NATIVE, ".studio-ready"), (ref || NATIVE_COMMIT) + "\n");
    log(job, "Native engine ready.", "ui");
  }

  /** newest version on GitHub's main branch, then setup; built games are rebuilt the next time they are played */
  async function update(job) {
    await setup(job, "main");
    log(job, "Updated. Games are rebuilt with the new version the next time you press Play.", "ui");
  }

  async function build(job, p) {
    if (!status().ready) await setup(job);
    const o = opts(p), name = nameOf(p);
    const args = ["scripts/port.sh", name, posix(p.iso), "--native-only"];
    if (o.fastBuild) args.push("--no-explore");
    else if (o.exploreFrames && +o.exploreFrames !== 3600) args.push("--frames", String(+o.exploreFrames));
    if (o.widescreen) args.push("--widescreen");
    if (o.pnach) {
      if (!fs.existsSync(o.pnach)) throw new Error(`The patch file ${o.pnach} is not there.`);
      args.push("--pnach", posix(o.pnach));
      if (o.pnachSection) args.push("--pnach-section", o.pnachSection);
    }
    log(job, `Building ${p.title} with the native engine${o.fastBuild ? " (fast: no test runs)" : " (it test-runs the game to find all of its code; a few minutes)"}…`, "ui");
    const capture = [];
    const code = await bash(job, args, capture);
    if (code !== 0) throw new Error("The native engine could not build this game (see the log above).");
    const m = capture.join("").match(/Play it natively:\s+(.+)/);
    const q = loadProject(p.id);
    q.native = { name, play: m ? m[1].trim() : null, built: Date.now(), sig: buildSig(q), commit: status().commit };
    saveProject(q);
    await warmLoadedProgram(job, q);
    collect(job, q);
    try { await exportGame(job, q); } catch (e) { log(job, "Could not write the PC Game folder: " + e.message, "stderr"); }
    log(job, "Built. Press Play.", "ui");
  }

  /** Some discs boot a small loader that then starts the real game from another file (LoadExecPS2, e.g. SPS.BIN). port.sh translates
   *  only the boot program, so its test runs stop where the loaded program begins. Play translates such code while the game runs
   *  (PS2_EE_LIVE, on in a window); here it is done once right after the build, without a window, so the first Play does not wait
   *  and the log says what happened instead of a silent stop. The libraries land in the game folder's ee-live cache Play uses. */
  async function warmLoadedProgram(job, p) {
    let text = "";
    try { text = fs.readFileSync(path.join(gameDir(p), "explore.log"), "utf8"); } catch { return; }
    const miss = text.match(/^\[ee\] halted: missing code at 0x([0-9A-F]+)/m);
    if (!miss) return;
    const prog = [...text.matchAll(/^\[loadfile\] EE program (\S+) \([^)]*\): .*entry 0x([0-9A-F]+)/gm)].find((m) => m[2] === miss[1]);
    if (!prog) { log(job, `The build's test run stopped at code it does not have (0x${miss[1]}); Play translates such code while the game runs.`, "ui"); return; }
    const file = prog[1].replace(/^cdrom0?:\\?/i, "").replace(/;\d+$/, "");
    log(job, `This disc boots a loader that starts the game proper from ${file}. Translating ${file} now so Play starts without waiting (about a minute)…`, "ui");
    const { exe, args, env } = await launch(job, p, { headless: true });
    const card = path.join(gameDir(p), "warm.ps2");
    await runCmd(job, pythonExe(), ["-I", path.join(NATIVE, "scripts", "mcformat.py"), card, "--force"], { cwd: NATIVE, quiet: true, silent: true });
    const i = args.indexOf("--memcard");
    if (i >= 0) args[i + 1] = card; else args.push("--memcard", card);
    args.push("--frames", "900");
    const capture = [];
    await runCmd(job, exe, args, { cwd: NATIVE, capture, silent: true, quiet: true, env: { ...env, PS2_GPU_LOW_POWER: "1", PS2_EE_LIVE: "1", PS2_EE_LIVE_QUICK: "off" } });
    const out = capture.join("");
    fs.mkdirSync(path.join(p.dir, "logs", "native"), { recursive: true });
    fs.writeFileSync(path.join(p.dir, "logs", "native", "loaded-program.log"), out);
    const stop = (out.match(/^\[ee\] (?:stopped|halted)[^\n]*/m) || [""])[0];
    if (/switched in|loaded \d+ translated code windows/.test(out) && (!stop || /frame limit/.test(stop))) log(job, `${file} is translated; the game ran on past it.`, "ui");
    else log(job, `Translating ${file} did not get the game going: ${stop || "no translation happened"} (logs/native/loaded-program.log).`, "stderr");
  }

  // builds made before the Studio kept these were made with the default options and the pinned version
  const builtSig = (p) => p.native.sig || JSON.stringify(BUILD_KEYS.map((k) => DEFAULT_OPTS[k]));
  const builtCommit = (p) => p.native.commit || NATIVE_COMMIT;
  const modDir = (p) => path.join(NATIVE, "build", `mod-${nameOf(p)}`);
  const sourceDir = (p) => path.join(p.dir, "Source");
  const needsBuild = (p) => baseNeedsBuild(p) || (opts(p).useSource && !fs.existsSync(path.join(modDir(p), "ps2run" + EXE)));
  const baseNeedsBuild = (p) => !p.native || !p.native.play || builtSig(p) !== buildSig(p) || builtCommit(p) !== status().commit ||
    !fs.existsSync(path.join(NATIVE, "build", `native-${nameOf(p)}`, "ps2run" + EXE));

  /** splits the bash %q-quoted command line port.sh prints */
  function splitBashLine(line) {
    const out = []; let cur = "", has = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (c === "\\" && i + 1 < line.length) { cur += line[++i]; has = true; }
      else if (c === "'") { const j = line.indexOf("'", i + 1); cur += line.slice(i + 1, j < 0 ? line.length : j); i = j < 0 ? line.length : j; has = true; }
      else if (/\s/.test(c)) { if (has) { out.push(cur); cur = ""; has = false; } }
      else { cur += c; has = true; }
    }
    if (has) out.push(cur);
    return out;
  }

  /** the program, its arguments and environment to start this game */
  async function launch(job, p, { headless = false } = {}) {
    const o = opts(p);
    const parts = splitBashLine(p.native.play);
    let exe = parts.shift();
    exe = IS_WIN ? path.join(NATIVE, exe.replace(/\//g, path.sep) + (exe.endsWith(".exe") ? "" : ".exe")) : path.resolve(NATIVE, exe.replace(/\.exe$/i, ""));
    if (o.useSource) exe = path.join(modDir(p), "ps2run" + EXE);
    let args = parts.map((a) => (/^(games|build)\//.test(a) ? path.join(NATIVE, a.replace(/\//g, path.sep)) : a));
    if (headless) args = args.filter((a) => a !== "--window");
    else if (o.fullscreen && !args.includes("--fullscreen")) args.push("--fullscreen");
    if (!args.includes("--memcard")) args.push("--memcard", await card(job, p));
    const env = {};
    if (+o.scale > 1) env.PS2_SCALE = String(+o.scale);
    if ((o.gpu === "dx12" && IS_WIN) || o.gpu === "vulkan") env.PS2_GPU_BACKEND = o.gpu; // Linux draws with Vulkan
    if (!o.audioStretch) env.PS2_AUDIO_STRETCH = "0";
    return { exe, args, env };
  }

  /** the game's memory card (its saves) lives in the project folder; formatted the first time */
  async function card(job, p) {
    const f = path.join(p.dir, "memcard", "native.ps2");
    fs.mkdirSync(path.dirname(f), { recursive: true });
    if (!fs.existsSync(f)) await runCmd(job, pythonExe(), ["-I", path.join(NATIVE, "scripts", "mcformat.py"), f], { cwd: NATIVE });
    return f;
  }

  /** builds what Play needs: the game, and with "useSource" the build from the Source folder */
  async function ensureBuilt(job, p) {
    if (baseNeedsBuild(p)) await build(job, p);
    p = loadProject(p.id);
    if (opts(p).useSource && !fs.existsSync(path.join(modDir(p), "ps2run" + EXE))) await buildSource(job, p);
  }

  async function play(job, p) {
    await ensureBuilt(job, p);
    p = loadProject(p.id);
    if (!fs.existsSync(exportExe(p))) { try { await exportGame(job, p); } catch (e) { log(job, "Could not write the PC Game folder: " + e.message, "stderr"); } }
    const { exe, args, env } = await launch(job, p);
    fs.mkdirSync(path.join(p.dir, "logs"), { recursive: true });
    const logFile = path.join(p.dir, "logs", "native-play.log");
    fs.writeFileSync(logFile, `[PS2RS] ${new Date().toISOString()} ${exe} ${args.join(" ")}\n`);
    log(job, "Starting the game. F1 shows the keys, F11 full screen, F5/F8 quick save/load, F9 marks a problem in the log.", "ui");
    const child = spawn(exe, args, { cwd: NATIVE, windowsHide: false, env: { ...process.env, ...env } });
    running.set(p.id, child);
    const add = (d) => { try { fs.appendFileSync(logFile, d.toString()); } catch {} };
    child.stdout.on("data", add); child.stderr.on("data", add);
    child.on("error", (e) => add(String(e)));
    child.on("close", (c) => { running.delete(p.id); add(`\n[PS2RS] game exited, code ${c}\n`); });
  }

  /** a headless run with button presses; its pictures show in the Studio */
  async function test(job, p) {
    await ensureBuilt(job, p);
    p = loadProject(p.id);
    const t = p.nativeTest || {};
    const frames = +(t.frames || 7200);
    const presses = t.presses || ["300:start", ...Array.from({ length: Math.floor((frames - 600) / 300) }, (_, i) => `${600 + i * 300}:cross`)];
    const { exe, args, env } = await launch(job, p, { headless: true });
    const dir = path.join(p.dir, "logs", "native", "test");
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    fs.mkdirSync(dir, { recursive: true });
    const i = args.indexOf("--memcard");
    const testCard = path.join(gameDir(p), "test.ps2");
    await runCmd(job, pythonExe(), ["-I", path.join(NATIVE, "scripts", "mcformat.py"), testCard, "--force"], { cwd: NATIVE, quiet: true, silent: true });
    if (i >= 0) args[i + 1] = testCard;
    args.push("--frames", String(frames), "--frames-dir", dir, "--frame-every", String(t.every || 600));
    for (const pr of presses) args.push("--press", pr);
    log(job, `Test run: ${frames} frames with Start and then X pressed now and then, without a window. Pictures appear below when it ends.`, "ui");
    const capture = [];
    const code = await runCmd(job, exe, args, { cwd: NATIVE, capture, silent: true, quiet: true, env: { ...env, PS2_GPU_LOW_POWER: "1", PS2_EE_LIVE: "1" } });
    const text = capture.join("");
    fs.writeFileSync(path.join(p.dir, "logs", "native", "test.log"), text);
    const stop = (text.match(/^\[ee\] (?:stopped|halted)[^\n]*/m) || [""])[0];
    log(job, stop || `Test run ended (code ${code}).`, stop && !/frame limit/.test(stop) ? "stderr" : "ui");
  }

  // ------------------------------------------------------------ source --
  /** names the Studio knows for addresses: the ELF's own symbols, and PS2Recomp's analysis (SDK functions) if it ran */
  function knownNames(p) {
    const names = new Map();
    try {
      const cfg = fs.readFileSync(path.join(p.dir, "work", "config.toml"), "utf8");
      for (const m of cfg.matchAll(/"([A-Za-z_][\w]*)@0x([0-9A-Fa-f]+)"/g)) names.set(parseInt(m[2], 16), m[1]);
    } catch {}
    try {
      const elf = fs.readFileSync(path.join(p.dir, "disc", ...p.elf.split("/")));
      const shoff = elf.readUInt32LE(0x20), shnum = elf.readUInt16LE(0x30), shent = elf.readUInt16LE(0x2e);
      const sec = (i) => ({ type: elf.readUInt32LE(shoff + i * shent + 4), off: elf.readUInt32LE(shoff + i * shent + 16), size: elf.readUInt32LE(shoff + i * shent + 20), link: elf.readUInt32LE(shoff + i * shent + 24) });
      for (let i = 0; i < shnum; i++) {
        const s = sec(i);
        if (s.type !== 2) continue; // SYMTAB
        const str = sec(s.link);
        for (let o = s.off; o + 16 <= s.off + s.size; o += 16) {
          const nameOff = elf.readUInt32LE(o), value = elf.readUInt32LE(o + 4), info = elf[o + 12];
          if ((info & 0xf) !== 2 || !value) continue; // functions
          let e = str.off + nameOff; while (elf[e]) e++;
          const n = elf.toString("latin1", str.off + nameOff, e);
          if (n && !names.has(value)) names.set(value, n);
        }
      }
    } catch {}
    return names;
  }

  /** copies the translated C++ into the project's Source folder (an older Source is kept) and writes FUNCTIONS.txt and README */
  async function exportSource(job, p) {
    if (baseNeedsBuild(p)) await build(job, p);
    p = loadProject(p.id);
    const gen = path.join(NATIVE, "generated", nameOf(p));
    if (!fs.existsSync(path.join(gen, "table.cpp"))) throw new Error("The engine's translated code is missing: press Build only first.");
    const dst = sourceDir(p);
    if (fs.existsSync(dst)) {
      const old = `${dst}-old-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}`;
      fs.renameSync(dst, old);
      log(job, `Your previous Source folder is kept as ${path.basename(old)}.`, "ui");
    }
    fs.mkdirSync(dst, { recursive: true });
    const files = fs.readdirSync(gen).filter((f) => /\.(cpp|hpp|h|txt)$/i.test(f));
    for (const f of files) fs.copyFileSync(path.join(gen, f), path.join(dst, f));
    // the index: every function (a call target or a known name) and where its code starts
    const names = knownNames(p);
    const where = new Map(), called = new Set();
    for (const f of files.filter((x) => /^unit_.*\.cpp$/.test(x))) {
      const lines = fs.readFileSync(path.join(dst, f), "utf8").split("\n");
      lines.forEach((l, i) => {
        const m = l.match(/^L_([0-9A-F]{8}):/);
        if (m) where.set(parseInt(m[1], 16), `${f}:${i + 1}`);
        for (const c of l.matchAll(/unit_[0-9A-F]+\(c, \d+u, depth \+ 1u\); else \{ c\.pc = 0x([0-9A-F]{8})u;/g)) called.add(parseInt(c[1], 16));
      });
    }
    const funcs = [...new Set([...called, ...[...names.keys()].filter((a) => where.has(a))])].filter((a) => where.has(a)).sort((a, b) => a - b);
    const hex = (a) => "0x" + a.toString(16).toUpperCase().padStart(8, "0");
    fs.writeFileSync(path.join(dst, "FUNCTIONS.txt"), [
      `# ${p.title}: ${funcs.length} functions (address, where its code starts, name if known)`,
      "# Search a unit file for L_<address>: to find a function. Names come from the disc's program and PS2 SDK signatures.",
      ...funcs.map((a) => `${hex(a)}  ${where.get(a).padEnd(22)} ${names.get(a) || ""}`), ""].join("\r\n"));
    fs.writeFileSync(path.join(dst, "README.md"), [
      `# ${p.title}: the game as C++`,
      "",
      "This folder is the game's program (the PS2's main processor code) translated to C++ by ps2-native-recomp.",
      "Edit it, then press **Build my source** in the Studio and switch on **Play my source**.",
      "",
      "## How the code looks",
      "- `unit_XXXX.cpp` holds 16 KB of the game's code each (`table.cpp` lists them). `FUNCTIONS.txt` says where every function starts.",
      "- Each PS2 instruction became one line of C++, with its address as a label (`L_00171548:`).",
      "- `c` is the processor: `c.r[n]` the 32 registers (`.d[0]` 64-bit, `.sd[0]` signed, `.w[0]` 32-bit), `c.f[n]` the float registers, `c.pc` the program counter.",
      "- Function arguments are in `c.r[4]`..`c.r[7]` (a0-a3) and the result in `c.r[2]` (v0); `c.r[29]` is the stack pointer, `c.r[31]` the return address.",
      "- Memory is read and written with the helpers you see in the code (look at the lines around a load or store and copy their form).",
      "",
      "## Ideas",
      "- Change a constant (a speed, a health value, a timer) where the game loads it.",
      "- Skip something: at the start of a function, set the result and return the way the function's own last lines do.",
      "- Print what the game does: `std::fprintf(stderr, ...)` shows in the Studio's log (logs\\native-play.log).",
      "",
      "Keep in mind: a translation of the game's own code belongs to the game's owner. Keep it on your PC; do not share it.",
      ""].join("\n"));
    const q = loadProject(p.id);
    q.source = { at: Date.now(), functions: funcs.length, from: q.native.commit || null };
    saveProject(q);
    log(job, `Source: ${files.length} files, ${funcs.length} functions, in ${dst}`, "ui");
    return dst;
  }

  /** compiles the project's Source folder into its own program (the normal build stays as it is) */
  async function buildSource(job, p) {
    if (!status().ready) await setup(job);
    if (!fs.existsSync(path.join(sourceDir(p), "table.cpp"))) await exportSource(job, p);
    p = loadProject(p.id);
    log(job, "Compiling your Source folder (the first time all of it, a few minutes; later only the files you changed)…", "ui");
    const code = await bash(job, [posix(path.join(HERE, "studio_source.sh")), posix(NATIVE), nameOf(p), posix(sourceDir(p)), posix(modDir(p))]);
    if (code !== 0) throw new Error("Your source did not compile: the errors are in the log above (file and line).");
    const q = loadProject(p.id);
    q.sourceBuilt = Date.now();
    saveProject(q);
    log(job, opts(q).useSource ? "Built. Play now starts your version." : "Built. Switch on Play my source to play your version.", "ui");
  }

  /** copies the engine's own test-run log and pictures into the project's logs folder */
  function collect(job, p) {
    const g = gameDir(p), dst = path.join(p.dir, "logs", "native");
    fs.mkdirSync(dst, { recursive: true });
    let n = 0;
    try { fs.copyFileSync(path.join(g, "explore.log"), path.join(dst, "explore.log")); n++; } catch {}
    try {
      const shots = fs.readdirSync(path.join(g, "shots")).sort();
      const sd = path.join(dst, "build-shots");
      try { fs.rmSync(sd, { recursive: true, force: true }); } catch {}
      fs.mkdirSync(sd, { recursive: true });
      for (const f of shots) { fs.copyFileSync(path.join(g, "shots", f), path.join(sd, f)); n++; }
    } catch {}
    if (job) log(job, `Copied ${n} file(s) from the build's test runs to logs\\native.`, "ui");
  }

  const safeTitle = (p) => p.title.replace(/[\\/:*?"<>|]/g, "").replace(/\s+/g, " ").trim().slice(0, 80) || nameOf(p);
  const exportDir = (p) => path.join(p.dir, "PC Game");
  // Linux: "<Game>.sh", a start script, takes the place of the Windows launcher .exe
  const exportExe = (p) => path.join(exportDir(p), `${safeTitle(p)}${IS_WIN ? ".exe" : ".sh"}`);
  const shq = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";

  /** the Studio's small launcher program, compiled once with the engine's own compiler */
  async function launcherExe(job) {
    const out = path.join(TOOLS, "studio-launcher.exe");
    const src = path.join(HERE, "launcher.c");
    try { if (fs.statSync(out).mtimeMs >= fs.statSync(src).mtimeMs) return out; } catch {}
    const clang = path.join(toolsDir(), "llvm-mingw", "bin", "clang.exe");
    const code = await runCmd(job, clang, ["-municode", "-mwindows", "-O2", "-s", "-o", out, src], { cwd: TOOLS });
    if (code !== 0) throw new Error("Could not compile the game launcher.");
    return out;
  }

  /** "PC Game" in the project folder: "<Game>.exe" (a launcher) + its .args, and the engine program with its DLLs */
  async function exportGame(job, p) {
    await ensureBuilt(job, p);
    p = loadProject(p.id);
    const { exe, args, env } = await launch(job, p);
    const dir = exportDir(p);
    fs.mkdirSync(dir, { recursive: true });
    if (!IS_WIN) {
      // Linux: a start script with the same program, options and saves as the Studio's Play
      const target = exportExe(p);
      fs.writeFileSync(target, [
        "#!/bin/bash",
        `# made by PS2 Recomp Studio: starts ${safeTitle(p)} (press Play in the Studio after changing options to update it)`,
        `cd ${shq(NATIVE)} || exit 1`,
        ...Object.entries(env).map(([k, v]) => `export ${k}=${shq(v)}`),
        `exec ${[exe, ...args].map(shq).join(" ")} "$@"`, ""].join("\n"));
      fs.chmodSync(target, 0o755);
      fs.writeFileSync(path.join(dir, "README.txt"), [
        `${path.basename(target)} starts the game. It needs:`,
        `  - the disc image: ${args[args.indexOf("--disc") + 1] || p.iso}`,
        `  - the game program the Studio built: ${exe}`,
        `Saves (memory card): ${path.join(p.dir, "memcard")}`,
        "Changed an option in the Studio? Press Play or \"Game .exe\" there and this folder is updated.", ""].join("\n"));
      log(job, `Game program: ${target}`, "ui");
      return target;
    }
    // the launcher starts the engine's own copy of the game program, so the PC Game folder never goes out of date
    const lines = ["# made by PS2 Recomp Studio: what " + safeTitle(p) + ".exe starts", "exe " + exe, "dir " + NATIVE,
      ...Object.entries(env).map(([k, v]) => `env ${k}=${v}`), ...args.map((a) => "arg " + a)];
    const target = exportExe(p);
    // the old program may still run; a new name is tried then
    try { fs.copyFileSync(await launcherExe(job), target); }
    catch (e) { if (e.code === "EBUSY" || e.code === "EPERM") throw new Error("Close the game first, then try again."); throw e; }
    fs.writeFileSync(target.replace(/\.exe$/i, ".args"), lines.join("\r\n") + "\r\n");
    fs.writeFileSync(path.join(dir, "README.txt"), [
      `${safeTitle(p)}.exe starts the game. It needs:`,
      `  - the disc image where it was when the game was made: ${p.iso}`,
      `  - the game program the Studio built: ${exe}`,
      `Saves (memory card): ${path.join(p.dir, "memcard")}`,
      "Changed an option in the Studio? Press Play or \"Game .exe\" there and this folder is updated.", ""].join("\r\n"));
    log(job, `Game program: ${target}`, "ui");
    return target;
  }

  /** a desktop shortcut to the game's .exe */
  async function shortcut(job, p) {
    const target = await exportGame(job, p);
    p = loadProject(p.id);
    if (!IS_WIN) {
      // Linux: an app-menu entry, and the same file on the desktop
      const os = await import("node:os");
      const home = os.homedir();
      const entry = ["[Desktop Entry]", "Type=Application", `Name=${safeTitle(p)}`, `Comment=${p.title} (PS2 Recomp Studio)`,
        `Exec="${target.replace(/(["`$\\])/g, "\\$1")}"`, `Path=${NATIVE}`, "Icon=applications-games", "Terminal=false", "Categories=Game;", ""].join("\n");
      const file = `ps2rs-${nameOf(p)}.desktop`;
      const apps = path.join(home, ".local", "share", "applications");
      fs.mkdirSync(apps, { recursive: true });
      fs.writeFileSync(path.join(apps, file), entry);
      let desk = path.join(home, "Desktop");
      try { const d = (await import("node:child_process")).execFileSync("xdg-user-dir", ["DESKTOP"], { encoding: "utf8" }).trim(); if (d) desk = d; } catch {}
      if (fs.existsSync(desk)) { fs.writeFileSync(path.join(desk, file), entry); fs.chmodSync(path.join(desk, file), 0o755); }
      log(job, `${safeTitle(p)} is in your app menu${fs.existsSync(desk) ? " and on the desktop" : ""}. It starts the game with the options set now.`, "ui");
      return;
    }
    const lnk = path.join(process.env.USERPROFILE || "", "Desktop", `${safeTitle(p)}.lnk`);
    try { fs.rmSync(path.join(p.dir, `Play ${safeTitle(p)}.cmd`), { force: true }); } catch {}
    const code = await runCmd(job, PWSH, ["-NoLogo", "-NoProfile", "-Command",
      `$s = (New-Object -ComObject WScript.Shell).CreateShortcut(${psq(lnk)}); $s.TargetPath = ${psq(target)}; $s.WorkingDirectory = ${psq(path.dirname(target))}; $s.Description = ${psq(p.title + " (PS2 Recomp Studio)")}; $s.Save()`]);
    if (code !== 0) throw new Error("Could not make the shortcut.");
    log(job, `Shortcut on the desktop: ${safeTitle(p)}. It starts the game with the options set now.`, "ui");
  }

  /** a fresh, empty memory card (the old one is kept next to it) */
  async function resetCard(job, p) {
    const f = path.join(p.dir, "memcard", "native.ps2");
    if (fs.existsSync(f)) fs.renameSync(f, f.replace(/\.ps2$/, `-old-${Date.now()}.ps2`));
    await card(job, p);
    log(job, "New, empty memory card made; the old one is kept in the memcard folder.", "ui");
  }

  /** pictures from the last test run (or the build's test runs) */
  function shots(p) {
    const out = [];
    for (const sub of ["test", "build-shots"]) {
      const d = path.join(p.dir, "logs", "native", sub);
      try { for (const f of fs.readdirSync(d).filter((x) => /\.ppm$/i.test(x)).sort()) out.push({ set: sub, file: f }); } catch {}
      if (out.length) break;
    }
    return out;
  }

  return { NATIVE, exportSource, buildSource, sourceDir, modDir, status, setup, update, build, play, test, collect, shortcut, exportGame, exportExe, resetCard, shots, needsBuild, opts, nameOf };
}

/** a PPM (P6) picture as PNG, scaled down to at most maxW wide (for the Studio's picture strip) */
export function ppmToPng(buf, maxW = 320) {
  let pos = 0;
  const token = () => {
    while (pos < buf.length) {
      const c = buf[pos];
      if (c === 0x23) { while (pos < buf.length && buf[pos] !== 0x0a) pos++; }
      else if (c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09) pos++;
      else break;
    }
    const s = pos;
    while (pos < buf.length && ![0x20, 0x0a, 0x0d, 0x09].includes(buf[pos])) pos++;
    return buf.toString("latin1", s, pos);
  };
  if (token() !== "P6") throw new Error("not a P6 picture");
  const w = +token(), h = +token(), max = +token();
  pos++;
  const step = Math.max(1, Math.ceil(w / maxW));
  const ow = Math.floor(w / step), oh = Math.floor(h / step);
  const raw = Buffer.alloc((ow * 3 + 1) * oh);
  for (let y = 0; y < oh; y++) {
    const row = y * (ow * 3 + 1);
    raw[row] = 0;
    for (let x = 0; x < ow; x++) {
      const s = pos + ((y * step) * w + x * step) * 3, d = row + 1 + x * 3;
      raw[d] = max === 255 ? buf[s] : (buf[s] * 255 / max) | 0;
      raw[d + 1] = max === 255 ? buf[s + 1] : (buf[s + 1] * 255 / max) | 0;
      raw[d + 2] = max === 255 ? buf[s + 2] : (buf[s + 2] * 255 / max) | 0;
    }
  }
  const crcTable = ppmToPng.t || (ppmToPng.t = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; }));
  const crc = (b) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(ow, 0); ihdr.writeUInt32BE(oh, 4); ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
