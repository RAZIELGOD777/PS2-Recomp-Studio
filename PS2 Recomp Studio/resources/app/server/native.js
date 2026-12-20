// The native engine: ps2-native-recomp (github.com/exoteric33/ps2-native-recomp, MIT).
// The Studio fetches it once, lets it download its own portable toolchain, and
// drives its scripts/port.sh for each game. Everything here is per-game options
// plus the steps the one-click "Play" button chains together.
import fs from "node:fs";
import path from "node:path";
import { FORMAT, language, suffix } from "./translate.js";
import zlib from "node:zlib";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const NATIVE_REPO = "exoteric33/ps2-native-recomp";
export const NATIVE_COMMIT = "3f20af64d60e9f5de98cf018c27e54cdb45672f9"; // the version a fresh setup gets (tested with decompile & rebuild)
const FIRST_COMMIT = "a50471a823c64e0e2893329527820a7c4deed608"; // what Studio 1.0 set up: builds without a recorded version came from it

/** options a game can have, with their defaults (shown in the Studio's Options card) */
export const DEFAULT_OPTS = {
  engine: "native",        // "native" (ps2-native-recomp) or "ps2recomp" (experimental)
  sourceLang: "cpp",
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
  useSource: false,        // play the build made from the selected source folder
  look: "auto",            // picture style at start (PS2_LOOK): auto (the game's own choice / F2), crisp, crisp_edges, soft, soft_edges, sharp, sharp_edges
  sharp2d: "1",            // upscaled text and HUD (PS2_SHARP_2D): 0 plain, 1 sharp, 2 sharpest
  scaleEdges: true,        // smooth polygon edges when upscaled (PS2_SCALE_EDGES)
  mipmap: true,            // texture mipmaps as the PS2 drew them (PS2_MIPMAP=0 turns them off: sharper far textures, more shimmer)
  deinterlace: true,       // weave interlaced pictures (PS2_NO_DEINTERLACE turns it off)
  vsync: "auto",           // PS2_PRESENT_MODE: auto, fifo (vsync), mailbox (no tearing, low lag), immediate (no vsync)
  textures: false,         // use replacement textures from the project's "textures" folder (PS2_TEX_OVERRIDE_DIR)
};
/** options that change what gets built (the others only change how it starts) */
const BUILD_KEYS = ["widescreen", "fastBuild", "exploreFrames", "pnach", "pnachSection"];

/** Collects a program's output without running out of memory: everything goes to `file` (when given), and only
 *  the first and the last `keep` bytes stay in memory (some games print hundreds of MB, e.g. a write loop the engine
 *  logs line by line; JavaScript cannot hold that as one string). Works where runCmd expects an array: it calls push. */
export function boundedCapture(file = null, keep = 8 << 20) {
  let head = "", tail = [], tailLen = 0, total = 0, fd = null;
  if (file) { fs.mkdirSync(path.dirname(file), { recursive: true }); fd = fs.openSync(file, "w"); }
  return {
    push(s) {
      total += s.length;
      if (fd !== null) fs.writeSync(fd, s);
      if (head.length < keep) {
        const room = keep - head.length;
        head += s.slice(0, room);
        s = s.slice(room);
        if (!s) return;
      }
      tail.push(s); tailLen += s.length;
      while (tailLen - tail[0].length > keep) tailLen -= tail.shift().length;
    },
    close() { if (fd !== null) { fs.closeSync(fd); fd = null; } },
    /** first and last part, with a note in between when something was left out */
    join() {
      const t = tail.join("");
      return total <= head.length ? head : head + (total > head.length + t.length ? `\n[… ${((total - head.length - t.length) / 1e6).toFixed(0)} MB left out; the whole output is in the log file …]\n` : "") + t;
    },
  };
}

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
    let capture, tried = [], last = null;
    for (let round = 0; ; round++) {
      capture = boundedCapture();
      const code = await bash(job, args, capture);
      if (code !== 0) throw new Error("The native engine could not build this game (see the log above).");
      // the test run may show that this disc's boot program loads the real game from another file: build that in as well
      const found = round < 8 ? await addLoadedPrograms(job, p, tried) : [];
      if (found.length) { log(job, `This disc boots a loader; the game proper is in ${found.join(", ")}. Building again with ${found.length > 1 ? "them" : "it"}…`, "ui"); continue; }
      const stop = stoppedAt(p);
      if (stop === null) break;
      if (round < 8 && stop !== last && ranOutOfRounds(p, stop)) { last = stop; log(job, "The test run still finds new code. Going on…", "ui"); continue; }
      if (!tried.includes(stopMark(p))) tried.push(stopMark(p));
      log(job, `The test run could not get past the code at 0x${stop.toString(16).toUpperCase()}. Play translates such code while the game runs, but the source you export does not hold it.`, "ui");
      break;
    }
    if (!fs.existsSync(path.join(NATIVE, "generated", name, "table.cpp"))) throw new Error("The engine finished without translated game code (see the log above).");
    const m = capture.join("").match(/Play it natively:\s+(.+)/);
    const q = loadProject(p.id);
    if (tried.length) q.programsTried = [...new Set([...(q.programsTried || []), ...tried])];
    q.native = { name, play: m ? m[1].trim() : null, built: Date.now(), sig: buildSig(q), commit: status().commit };
    saveProject(q);
    await warmLoadedProgram(job, q);
    collect(job, q);
    try { await exportGame(job, q); } catch (e) { log(job, "Could not write the PC Game folder: " + e.message, "stderr"); }
    log(job, "Built. Press Play.", "ui");
  }

  /** the programs the last test run saw the boot program load from the disc (SPS.BIN, MAIN.ELF, ...), as disc paths */
  function loadedPrograms(p) {
    let text = "";
    try { text = fs.readFileSync(path.join(gameDir(p), "explore.log"), "utf8"); } catch { return []; }
    return [...new Set([...text.matchAll(/^\[loadfile\] EE program cdrom0?:[\\/]*([^;\s]+)(?:;\d+)? \(all\): \d+ parts/gmi)].map((m) => m[1].replace(/\\/g, "/").toUpperCase()))]
      .filter((f) => !f.includes("..") && !/[*?[\]]/.test(f));
  }
  /** where the last test run stopped for want of code, or null: a loader that reads the game from the disc by itself ends there */
  function stoppedAt(p) {
    try { const m = fs.readFileSync(path.join(gameDir(p), "explore.log"), "utf8").match(/^\[ee\] stopped after .*: missing code at 0x([0-9A-F]{8})/m); return m ? parseInt(m[1], 16) : null; } catch { return null; }
  }
  const stopMark = (p) => { const a = stoppedAt(p); return a === null ? null : "@" + a.toString(16); };
  const untriedStop = (p, tried = []) => { const m = stopMark(p); return !!m && !tried.includes(m) && !(p.programsTried || []).includes(m); };
  /** disc paths of the programs to build in: the one the test run showed starting (or stopped at the start of), and those lying
   *  beside it, which the same loader starts later (menu, campaign, multiplayer, ...). [] when the disc does not boot a loader */
  async function programsToAdd(job, p, tried) {
    const loaded = missingPrograms(p, tried), stop = untriedStop(p, tried) ? stoppedAt(p) : null;
    if (stop !== null) tried.push(stopMark(p));
    if (!loaded.length && stop === null) return [];
    const out = boundedCapture();
    const code = await runCmd(job, pythonExe(), ["-I", path.join(HERE, "disc_programs.py"), path.join(NATIVE, "scripts"), path.join(gameDir(p), "disc.iso")], { cwd: NATIVE, quiet: true, silent: true, capture: out });
    let list = [];
    try { if (code === 0) list = JSON.parse(out.join("").trim().split("\n").pop()).map(([f, size, entry]) => ({ f: f.toUpperCase(), size, entry })); } catch {}
    const started = new Set([...loaded, ...list.filter((e) => e.entry === stop).map((e) => e.f)]);
    const boot = list.find((e) => e.f === p.elf.toUpperCase()), folders = new Set([...started].map((f) => path.posix.dirname(f)));
    for (const e of list) if (folders.has(path.posix.dirname(e.f)) && e !== boot && e.size !== boot?.size) started.add(e.f);
    const have = new Set(programs(p).map((x) => path.basename(x.file).toUpperCase()));
    return [...started].filter((f) => !tried.includes(f) && !have.has(path.posix.basename(f)));
  }
  const programsDir = (p) => path.join(gameDir(p), "programs");
  /** every program built into the game besides the boot program: [{ file, name }], name as the engine spells it */
  function programs(p) {
    const out = [];
    const walk = (d) => { let l = []; try { l = fs.readdirSync(d, { withFileTypes: true }); } catch {} for (const e of l) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else if (e.isFile()) out.push({ file: f, name: "prog_" + e.name.toUpperCase().replace(/[^A-Z0-9]/g, "_") }); } };
    walk(programsDir(p));
    return out.filter((x, i) => out.findIndex((y) => y.name === x.name) === i).sort((a, b) => (a.name < b.name ? -1 : 1));
  }
  const missingPrograms = (p, tried = []) => { const have = new Set(programs(p).map((x) => path.basename(x.file).toUpperCase())); return loadedPrograms(p).filter((f) => !have.has(path.basename(f)) && !tried.includes(f) && !(p.programsTried || []).includes(f)); };
  /** the engine looks for code in a limited number of rounds and notes each address it stops at: was the last one noted, so that going on helps? */
  function ranOutOfRounds(p, at) {
    let known = [];
    try { known = fs.readFileSync(path.join(gameDir(p), "entries.txt"), "utf8").split(/\s+/); } catch {}
    return known.includes(at.toString(16)) || known.some((t) => /^prog_\w+:/.test(t) && stopIsIn(p, t, at));
  }
  /** entry "prog_NAME:offset" is the address `at` */
  function stopIsIn(p, entry, at) {
    const [name, offset] = entry.split(":"), g = programs(p).find((x) => x.name === name);
    if (!g) return false;
    const b = fs.readFileSync(g.file), n = b.readUInt16LE(44), step = b.readUInt16LE(42);
    const bases = Array.from({ length: n }, (_, i) => b.readUInt32LE(28) + i * step).filter((o) => b.readUInt32LE(o) === 1 && b.readUInt32LE(o + 16)).map((o) => b.readUInt32LE(o + 8));
    return Math.min(...bases) + parseInt(offset, 16) === at;
  }

  /** copies such programs from the disc into the game folder's "programs", which the engine translates like the boot program */
  async function addLoadedPrograms(job, p, tried) {
    const found = [];
    for (const f of await programsToAdd(job, p, tried)) {
      tried.push(f);
      const tmp = fs.mkdtempSync(path.join(gameDir(p), ".program-"));
      try {
        const code = await runCmd(job, pythonExe(), ["-I", path.join(NATIVE, "scripts", "disc.py"), "extract", path.join(gameDir(p), "disc.iso"), tmp, f], { cwd: NATIVE, quiet: true, silent: true });
        const got = path.join(tmp, ...f.split("/"));
        if (code !== 0 || !fs.existsSync(got) || fs.readFileSync(got).subarray(0, 4).toString("latin1") !== "\x7fELF") { log(job, `${f} is not a plain program; Play translates it while the game runs.`, "ui"); continue; }
        fs.mkdirSync(programsDir(p), { recursive: true });
        fs.renameSync(got, path.join(programsDir(p), path.basename(f)));
        found.push(path.basename(f));
      } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
    }
    return found;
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
    const { exe, args, env } = await launch(job, { ...p, opts: { ...p.opts, useSource: false } }, { headless: true });
    const card = path.join(gameDir(p), "warm.ps2");
    await runCmd(job, pythonExe(), ["-I", path.join(NATIVE, "scripts", "mcformat.py"), card, "--force"], { cwd: NATIVE, quiet: true, silent: true });
    const i = args.indexOf("--memcard");
    if (i >= 0) args[i + 1] = card; else args.push("--memcard", card);
    args.push("--frames", "900");
    const capture = boundedCapture();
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
  const builtCommit = (p) => p.native.commit || FIRST_COMMIT;
  const modDir = (p) => path.join(NATIVE, "build", `mod-${nameOf(p)}${suffix(p)}`);
  const sourceDir = (p) => path.join(p.dir, "Source" + suffix(p));
  const sourceInfo = p => p.sourceVersions?.[language(p)] || (language(p) === "cpp" ? p.source : null);
  const sourceReady = p => {
    const meta = sourceInfo(p);
    const exe = path.join(modDir(p), "ps2run" + EXE);
    return fs.existsSync(exe) && (!meta?.format || (meta.built >= meta.at));
  };
  const needsBuild = (p) => baseNeedsBuild(p) || (opts(p).useSource && !sourceReady(p));
  const baseNeedsBuild = (p) => !p.native || !p.native.play || builtSig(p) !== buildSig(p) || builtCommit(p) !== status().commit ||
    !fs.existsSync(path.join(NATIVE, "build", `native-${nameOf(p)}`, "ps2run" + EXE)) || missingPrograms(p).length > 0 || untriedStop(p);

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
    repairDisc(p);
    const env = {};
    if (+o.scale > 1) env.PS2_SCALE = String(Math.min(4, +o.scale));
    if (o.look && o.look !== "auto") env.PS2_LOOK = o.look;
    if (String(o.sharp2d) !== "1") env.PS2_SHARP_2D = String(o.sharp2d);
    if (!o.scaleEdges) env.PS2_SCALE_EDGES = "0";
    if (!o.mipmap) env.PS2_MIPMAP = "0";
    if (!o.deinterlace) env.PS2_NO_DEINTERLACE = "1";
    if (o.vsync && o.vsync !== "auto") env.PS2_PRESENT_MODE = o.vsync;
    if (o.textures) { const t = path.join(p.dir, "textures"); fs.mkdirSync(t, { recursive: true }); env.PS2_TEX_OVERRIDE_DIR = t; }
    if ((o.gpu === "dx12" && IS_WIN) || o.gpu === "vulkan") env.PS2_GPU_BACKEND = o.gpu; // Linux draws with Vulkan
    if (!o.audioStretch) env.PS2_AUDIO_STRETCH = "0";
    return { exe, args, env };
  }

  /** The game folder links to its disc (games/<name>/disc.iso). When the disc moved (another drive, a new mount point), the link
   *  goes nowhere and the game cannot start: point it at where the project finds the disc now. */
  function repairDisc(p) {
    if (IS_WIN) return;
    const link = path.join(gameDir(p), "disc.iso");
    let target;
    try { target = fs.readlinkSync(link); } catch { return; } // not a link (or no game folder): nothing to repair
    if (fs.existsSync(link) || !p.iso || !fs.existsSync(p.iso)) return;
    try { fs.rmSync(link, { force: true }); fs.symlinkSync(p.iso, link); } catch {}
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
    if (opts(p).useSource && !sourceReady(p)) await buildSource(job, p);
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
    const capture = boundedCapture(path.join(p.dir, "logs", "native", "test.log"));
    const code = await runCmd(job, exe, args, { cwd: NATIVE, capture, silent: true, quiet: true, env: { ...env, PS2_GPU_LOW_POWER: "1", PS2_EE_LIVE: "1" } });
    capture.close();
    const text = capture.join("");
    const stop = (text.match(/^\[ee\] (?:stopped|halted)[^\n]*/m) || [""])[0];
    log(job, stop || `Test run ended (code ${code}).`, stop && !/frame limit/.test(stop) ? "stderr" : "ui");
  }

  // ------------------------------------------------------------ source --
  /** names the Studio knows for addresses: the ELF's own symbols, and PS2Recomp's analysis (SDK functions) if it ran */
  function knownNames(p) {
    const all = { "": [...bootNames(p)] };
    for (const g of programs(p)) all[g.name] = [...ghidraNames(path.join(programHome(p, g), "ghidra"), new Map())];
    return all;
  }
  /** where the analysis of a program besides the boot program is kept in the project */
  const programHome = (p, g) => path.join(p.dir, "programs", g.name.replace(/^prog_/, ""));
  /** Ghidra's function names, on top of `names`. Its made-up ones (FUN_00123456) only where nothing better is known */
  function ghidraNames(dir, names) {
    try {
      for (const f of JSON.parse(fs.readFileSync(path.join(dir, "functions.json"), "utf8"))) {
        if (!Number.isInteger(f.entry) || !f.name) continue;
        if (!names.has(f.entry) || !/^FUN_/i.test(f.name)) names.set(f.entry, String(f.name).replace(/[\r\n]/g, " "));
      }
    } catch {}
    return names;
  }
  function bootNames(p) {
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
    return ghidraNames(path.join(p.dir, "ghidra"), names);
  }

  /** copies the translated C++ into the project's Source folder (an older Source is kept) and writes FUNCTIONS.txt and README */
  async function exportSource(job, p) {
    if (baseNeedsBuild(p) || !fs.existsSync(path.join(NATIVE, "generated", nameOf(p), "table.cpp"))) await build(job, p);
    p = loadProject(p.id);
    const gen = path.join(NATIVE, "generated", nameOf(p));
    if (!fs.existsSync(path.join(gen, "table.cpp"))) throw new Error("The engine's translated code is missing: press Build only first.");
    const lang = language(p);
    const target = sourceDir(p);
    const dst = fs.mkdtempSync(path.join(p.dir, ".export-"));
    try {
      for (const f of fs.readdirSync(gen).filter((f) => /\.(cpp|hpp|h|txt)$/i.test(f))) fs.copyFileSync(path.join(gen, f), path.join(dst, f));
      const label = { cpp: "C++", c: "C", rust: "Rust" }[lang];
      log(job, `Writing the game as ${label}…`, "ui");
      const namesFile = path.join(dst, ".names.json"), resultFile = path.join(dst, ".result.json");
      fs.writeFileSync(namesFile, JSON.stringify(knownNames(p)));
      // a process of its own: the Studio's window stays responsive
      const code = await runCmd(job, process.execPath, [path.join(HERE, "translate.js"), dst, lang, namesFile, resultFile], { cwd: dst, quiet: true, env: { ELECTRON_RUN_AS_NODE: "1" } });
      if (code !== 0) throw new Error(`The ${label} source could not be written (see the log above).`);
      const { stats, functions: funcs } = JSON.parse(fs.readFileSync(resultFile, "utf8"));
      fs.rmSync(namesFile); fs.rmSync(resultFile);
      const hex = (a) => "0x" + a.toString(16).toUpperCase().padStart(8, "0");
      const index = [`# ${p.title}: ${funcs.length} functions (address, where its code starts, name if known)`,
        "# Search a unit file for L_<address> to find a function. Names come from Ghidra, the program's own symbols and the PS2 SDK."];
      let program = "";
      for (const f of funcs) {
        if (f.program !== program) { program = f.program; index.push("", program.startsWith("prog_") ? `# ${program.slice(5)}: a program the disc's loader starts` : `# module ${program} (offsets from where it is loaded)`); }
        index.push(`${hex(f.address)}  ${f.at.padEnd(22)} ${f.name}`.trimEnd());
      }
      fs.writeFileSync(path.join(dst, "FUNCTIONS.txt"), index.join("\r\n") + "\r\n");
      if (lang !== "cpp") {
        const ext = lang === "c" ? "c" : "rs";
        fs.writeFileSync(path.join(dst, "README.md"), [
          "# " + p.title + (lang === "c" ? " • C11" : " • Rust 2021"),
          "",
          `This folder is the game's program (the PS2's main processor code) as ${lang === "c" ? "C" : "Rust"}. Edit it, press **Build my source** in the Studio, and Play starts your version.`,
          "",
          "## How the code looks",
          `- \`unit_XXXX.${ext}\` holds 16 KB of the game's code each. \`FUNCTIONS.txt\` says where every function starts.`,
          "- \`c\` is the processor. \`c" + (lang === "c" ? "->" : ".") + "r[A0]\` is register a0: \`.w[0]\` its low 32 bits, \`.d[0]\` 64 bits, \`.sd[0]\` the same signed. \`c" + (lang === "c" ? "->" : ".") + "f[12]\` is a float register, as bits.",
          "- Arguments are in A0 to A3 and T0 to T3, the result in V0. SP is the stack pointer, RA the return address.",
          "- \`ld8\`..\`ld128\` and \`st8\`..\`st128\` read and write PS2 memory. \`c" + (lang === "c" ? "->" : ".") + "budget\` counts processor cycles: leave those lines in place.",
          lang === "c" ? "- A jump inside a unit is a \`goto\`; \`TAIL return unit_XXXX(...)\` goes on in another unit."
            : "- Each PS2 function is a Rust function. Inside it \`entry = N; continue;\` jumps to a block, \`goto(N)\` to another function of the unit, \`tail(UNIT_XXXX, N)\` to another unit.",
          "- \`ps2_...\` calls are services of the PS2 runtime (system calls, vector unit, rare instructions). The runtime itself, with graphics and sound, is the engine's C++.",
          `- \`ee.${lang === "c" ? "h" : "rs"}\` describes the processor and its instructions. \`ee_ops.*\` and \`ee_units.*\` are made by the Studio.`,
          "",
          "Ghidra's decompiled C (ghidra/decomp in the project) is easier to read, but it is for reading only: this folder is what gets built.",
          "Keep in mind: a translation of the game's own code belongs to the game's owner. Keep it on your PC; do not share it.", ""
        ].join("\n"));
      } else fs.writeFileSync(path.join(dst, "README.md"), [
        `# ${p.title}: the game as C++`,
        "",
        "This folder is the game's program (the PS2's main processor code) translated to C++ by ps2-native-recomp.",
        "Edit it, then press **Build my source** in the Studio. Play then starts your version.",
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
      const old = target + "-old-" + Date.now();
      if (fs.existsSync(target)) {
        fs.renameSync(target, old);
        log(job, "Previous source saved in " + old, "ui");
      }
      try { fs.renameSync(dst, target); }
      catch (e) { if (fs.existsSync(old)) fs.renameSync(old, target); throw e; }
      const q = loadProject(p.id);
      const info = { format: FORMAT, at: Date.now(), functions: funcs.length, from: q.native?.commit || null, stats };
      q.sourceVersions = { ...q.sourceVersions, [lang]: info };
      if (lang === "cpp") { q.source = info; delete q.sourceBuilt; }
      saveProject(q);
      log(job, `${funcs.length} functions in ${target}`, "ui");
      return target;
    } finally { fs.rmSync(dst, {recursive:true, force:true}); }
  }

  /** source made by an older Studio or from an older build of the game (say, before its real program was found) */
  function sourceOutdated(p) {
    const i = sourceInfo(p);
    if (!i?.at) return true; // a folder the project has no record of, say from an export that was cut off
    return (language(p) !== "cpp" && (i.format || 1) < FORMAT) || (p.native?.built || 0) > i.at;
  }

  /** code files in the Source folder that were changed after the Studio wrote them */
  function sourceEdits(p) {
    const at = sourceInfo(p)?.at, dir = sourceDir(p);
    if (!at) return [];
    try { return fs.readdirSync(dir).filter((f) => /\.(c|cpp|rs|h|hpp)$/i.test(f) && fs.statSync(path.join(dir, f)).mtimeMs > at + 2000); } catch { return []; }
  }

  /** compiles the project's Source folder into its own program (the normal build stays as it is) */
  async function buildSource(job, p) {
    if (!status().ready) await setup(job);
    if (!fs.existsSync(path.join(sourceDir(p), "table.cpp"))) await exportSource(job, p);
    p = loadProject(p.id);
    log(job, "Compiling your Source folder (the first time all of it, a few minutes; later only the files you changed)…", "ui");
    const code = await bash(job, [posix(path.join(HERE, "studio_source.sh")), posix(NATIVE), nameOf(p), posix(sourceDir(p)), posix(modDir(p)), language(p)]);
    if (code !== 0) throw new Error("Your source did not compile: the errors are in the log above (file and line).");
    const q = loadProject(p.id);
    const lang = language(p);
    const built = Date.now();
    q.sourceVersions = { ...q.sourceVersions, [lang]: { ...sourceInfo(p), built } };
    if (lang === "cpp") q.sourceBuilt = built;
    q.opts = { ...q.opts, useSource: true }; // what you build is what Play starts; the switch goes back to the original
    saveProject(q);
    log(job, `Built in ${{ cpp: "C++", c: "C", rust: "Rust" }[lang]}. Play now starts this version (switch off "Play my source" for the original).`, "ui");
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

  /** Linux: one AppImage in ~/AppImages with the game program, its game folder and the disc (game_appimage.py) */
  async function appimage(job, p) {
    if (IS_WIN) throw new Error("AppImages are for Linux.");
    await ensureBuilt(job, p);
    p = loadProject(p.id);
    const { exe, env } = await launch(job, p);
    const disc = fs.realpathSync(path.join(gameDir(p), "disc.iso"));
    const args = ["-I", path.join(HERE, "game_appimage.py"), "--runner", exe, "--game", gameDir(p), "--disc", disc,
      "--name", safeTitle(p), "--slug", nameOf(p), "--memcard", await card(job, p)];
    if (fs.existsSync(path.join(p.dir, "cover.png"))) args.push("--icon", path.join(p.dir, "cover.png"));
    for (const [k, v] of Object.entries(env)) if (k !== "PS2_TEX_OVERRIDE_DIR") args.push("--env", `${k}=${v}`);
    log(job, `Packing ${p.title} into one AppImage. It holds your disc: keep it for yourself.`, "ui");
    const code = await runCmd(job, "python3", args, { cwd: NATIVE });
    if (code !== 0) throw new Error("Making the AppImage failed (see the log above).");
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
        `Exec="${target.replace(/(["`$\\])/g, "\\$1")}"`, `Path=${NATIVE}`, `Icon=${fs.existsSync(path.join(p.dir, "cover.png")) ? path.join(p.dir, "cover.png") : "applications-games"}`, "Terminal=false", "Categories=Game;", ""].join("\n");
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

  return { NATIVE, baseNeedsBuild, programs, programHome, sourceOutdated, sourceEdits, sourceInfo, sourceReady, appimage, exportSource, buildSource, sourceDir, modDir, status, setup, update, build, play, test, collect, shortcut, exportGame, exportExe, resetCard, shots, needsBuild, opts, nameOf };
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
