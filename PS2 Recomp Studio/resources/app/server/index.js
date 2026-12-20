// PS2 Recomp Studio: backend. Serves the UI and runs the pipeline:
// disc image -> files + boot ELF -> analyze -> recompile (PS2Recomp) -> build exe -> play / learn.
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { openIso, extractAll, bootElf, listFiles } from "./iso9660.js";
import { createNative, ppmToPng, DEFAULT_OPTS } from "./native.js";
import { ghidraAnalyze, ghidraOpen, ghidraStatus } from "./ghidra.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP = path.join(HERE, "..");
const ROOT = process.env.PS2RS_ROOT || path.join(APP, "..", "..");
const PROJECTS = path.join(ROOT, "Projects");
const REMOTE = path.join(ROOT, "remote");
const TOOLS = process.platform === "win32" ? path.join(process.env.LOCALAPPDATA || os.homedir(), "PS2RS") : path.join(os.homedir(), ".ps2rs");
const REPO = path.join(TOOLS, "PS2Recomp");
const REPO_URL = "https://github.com/ran-j/PS2Recomp.git";
const REPO_COMMIT = "e5636981a1c9de368f6b71e819c3dc188dfedbf4"; // the version this Studio was built and tested against
const TOOLS_BUILD = path.join(TOOLS, "tools-build");
const DEPS = path.join(TOOLS, "deps");
const EXE_SUFFIX = process.platform === "win32" ? ".exe" : "";
fs.mkdirSync(PROJECTS, { recursive: true });
fs.mkdirSync(REMOTE, { recursive: true });

const fnv = (s) => { let h = 0x811c9dc5; for (const c of Buffer.from(s)) { h ^= c; h = Math.imul(h, 16777619) >>> 0; } return h.toString(16).toUpperCase().padStart(8, "0"); };
const safe = (s) => s.replace(/[^A-Za-z0-9 _-]+/g, " ").trim().replace(/\s+/g, "_").slice(0, 48) || "Game";
const fwd = (p) => p.replace(/\\/g, "/");

// ------------------------------------------------------------ projects --
function projDir(id) {
  const d = path.join(PROJECTS, path.basename(String(id)));
  if (!fs.existsSync(path.join(d, "project.json"))) throw new Error("No such project.");
  return d;
}
function runnerExe(p) {
  for (const cfg of ["RelWithDebInfo", "Release", "Debug", ""]) {
    const e = path.join(p.dir, "build", "ps2xRuntime", cfg, "ps2EntryRunner" + EXE_SUFFIX);
    if (fs.existsSync(e)) return e;
  }
  return null;
}
/** Linux: a project made on Windows names its disc as "D:\PS2\Game.iso". Find the same
 *  folder path on a mounted drive (/run/media/<user>/<drive>/PS2/Game.iso, /media, /mnt). */
const isoFound = new Map();
function resolveIso(iso) {
  if (!iso || process.platform === "win32" || fs.existsSync(iso)) return iso;
  if (isoFound.has(iso) && fs.existsSync(isoFound.get(iso))) return isoFound.get(iso);
  // "D:\PS2\Game.iso" from Windows, or a Linux path on a drive that is mounted elsewhere now
  // (/run/media/<user>/<old drive>/PS2/Game.iso, /media/<user>/<drive>/..., /mnt/<drive>/...)
  const user = os.userInfo().username;
  const m = String(iso).match(/^[A-Za-z]:[\\/](.*)$/) ||
    String(iso).match(new RegExp(`^/(?:run/media/${user}|media/${user}|media|mnt)/[^/]+/(.*)$`));
  if (!m) return iso;
  const rel = m[1].split(/[\\/]+/).filter(Boolean);
  const roots = [];
  for (const base of [`/run/media/${user}`, `/media/${user}`, "/media", "/mnt"]) {
    try { for (const e of fs.readdirSync(base, { withFileTypes: true })) if (e.isDirectory()) roots.push(path.join(base, e.name)); } catch {}
  }
  for (const r of roots) {
    const c = path.join(r, ...rel);
    if (fs.existsSync(c)) { isoFound.set(iso, c); return c; }
  }
  return iso;
}

function loadProject(id) {
  const d = projDir(id);
  const p = JSON.parse(fs.readFileSync(path.join(d, "project.json"), "utf8"));
  // the disc as found on this PC; project.json keeps the path it was added with
  const iso = resolveIso(p.iso);
  if (iso !== p.iso) { p.isoSaved = p.iso; p.iso = iso; }
  p.id = path.basename(d);
  p.dir = d;
  p.exe = runnerExe(p);
  p.learned = readLearned(p).length;
  p.steps = p.steps || {};
  p.extracted = fs.existsSync(path.join(d, "disc", ".extracted"));
  return p;
}
const saveProject = (p) => {
  const { id, dir, exe, learned, extracted, isoSaved, ...rest } = p;
  if (isoSaved) rest.iso = isoSaved; // keep the path the project was added with (e.g. D:\... from Windows)
  fs.writeFileSync(path.join(p.dir, "project.json"), JSON.stringify(rest, null, 2));
};
function listProjects() {
  return fs.readdirSync(PROJECTS, { withFileTypes: true }).filter((e) => e.isDirectory() && fs.existsSync(path.join(PROJECTS, e.name, "project.json")))
    .map((e) => { try { return loadProject(e.name); } catch { return null; } }).filter(Boolean)
    .sort((a, b) => (b.updated || 0) - (a.updated || 0));
}

function addDisc(isoPath) {
  isoPath = String(isoPath || "").trim().replace(/^"|"$/g, "");
  if (!isoPath || !fs.existsSync(isoPath)) throw new Error("Disc image not found.");
  if (fs.statSync(isoPath).isDirectory()) {
    if (fs.existsSync(path.join(isoPath, "project.json"))) return loadProject(path.basename(isoPath));
    throw new Error("That is a folder, not a disc image (.iso).");
  }
  const iso = openIso(isoPath);
  let boot;
  try { boot = bootElf(iso); } finally { iso.close(); }
  if (!boot) throw new Error("No SYSTEM.CNF with a BOOT2 line: this does not look like a PS2 game disc.");
  const title = path.basename(isoPath).replace(/\.[^.]+$/, "").replace(/\s*[\[(].*?[\])]\s*/g, " ").trim() || boot.elf;
  const serial = path.basename(boot.elf).replace(/[._]/g, "").replace(/^([A-Z]{4})(\d+)$/, "$1-$2");
  const id = `${safe(title)}_${fnv(boot.elf + fs.statSync(isoPath).size)}`;
  const d = path.join(PROJECTS, id);
  fs.mkdirSync(d, { recursive: true });
  if (!fs.existsSync(path.join(d, "project.json"))) {
    fs.writeFileSync(path.join(d, "project.json"), JSON.stringify({ title, iso: isoPath, elf: boot.elf, serial, vmode: boot.vmode, created: Date.now(), updated: Date.now(), steps: {} }, null, 2));
  }
  return loadProject(id);
}

// learned entry points (code the game ran that the analysis missed)
function readLearned(p) {
  try { return fs.readFileSync(path.join(p.dir, "learned_entries.txt"), "utf8").split(/\r?\n/).filter((l) => /^0x[0-9A-F]+$/i.test(l.trim())).map((l) => l.trim().toUpperCase().replace(/^0X/, "0x")); } catch { return []; }
}
function addLearned(p, addrs) {
  const have = new Set(readLearned(p));
  let added = 0;
  for (const a of addrs) { const k = "0x" + a.replace(/^0x/i, "").toUpperCase().replace(/^0+(?=.)/, ""); if (!have.has(k)) { have.add(k); added++; } }
  if (added) fs.writeFileSync(path.join(p.dir, "learned_entries.txt"), "# entry points learned from test runs\n" + [...have].sort().join("\n") + "\n");
  return added;
}

// ---------------------------------------------------------------- jobs --
const jobs = new Map();
let jobSeq = 0;
function newJob(project, step) {
  const job = { id: ++jobSeq, project, step, status: "running", lines: [], started: Date.now(), child: null, progress: null };
  jobs.set(job.id, job);
  if (jobs.size > 30) jobs.delete(Math.min(...jobs.keys()));
  return job;
}
function log(job, text, kind = "out") {
  for (const l of String(text).split(/\r?\n/)) if (l.length) job.lines.push({ k: kind, t: l.slice(0, 2000) });
  if (job.lines.length > 8000) job.lines.splice(0, job.lines.length - 8000);
  if (job.logFile) try { fs.appendFileSync(job.logFile, String(text).replace(/\r?\n$/, "") + "\n"); } catch {}
}
function runCmd(job, cmd, args, opts = {}) {
  return new Promise((resolve) => {
    if (!opts.quiet) log(job, `> ${path.basename(cmd)} ${args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(" ")}`, "cmd");
    let child;
    try { child = spawn(cmd, args, { cwd: opts.cwd, env: { ...process.env, ...(opts.env || {}) }, windowsHide: true }); }
    catch (e) { log(job, String(e.message), "stderr"); return resolve(-1); }
    job.child = child;
    const keep = (d, k) => { if (opts.capture) opts.capture.push(d.toString()); if (!opts.silent) log(job, d.toString(), k); };
    child.stdout.on("data", (d) => keep(d, "out"));
    child.stderr.on("data", (d) => keep(d, "stderr"));
    let timer = null;
    if (opts.timeoutMs) timer = setTimeout(() => { try { child.kill(); } catch {} }, opts.timeoutMs);
    child.on("error", (e) => { log(job, e.message, "stderr"); if (timer) clearTimeout(timer); resolve(-1); });
    child.on("close", (code) => { if (timer) clearTimeout(timer); job.child = null; resolve(code ?? -1); });
  });
}
function which(name) {
  return new Promise((resolve) => execFile(process.platform === "win32" ? "where" : "which", [name], { windowsHide: true }, (err, out) => resolve(err ? null : String(out).split(/\r?\n/)[0].trim() || null)));
}
async function findVS() {
  const vswhere = "C:\\Program Files (x86)\\Microsoft Visual Studio\\Installer\\vswhere.exe";
  if (!fs.existsSync(vswhere)) return null;
  const out = await new Promise((r) => execFile(vswhere, ["-all", "-products", "*", "-requires", "Microsoft.VisualStudio.Component.VC.Tools.x86.x64", "-format", "json", "-utf8"], { windowsHide: true }, (e, o) => r(String(o || "[]"))));
  let arr = [];
  try { arr = JSON.parse(out); } catch {}
  const list = arr.map((v) => {
    const major = parseInt(String(v.installationVersion).split(".")[0], 10);
    const gen = major === 17 ? "Visual Studio 17 2022" : major >= 18 ? `Visual Studio ${major} ${2026 + (major - 18)}` : null;
    const cmake = path.join(v.installationPath, "Common7", "IDE", "CommonExtensions", "Microsoft", "CMake", "CMake", "bin", "cmake.exe");
    return { path: v.installationPath, major, gen, cmake: fs.existsSync(cmake) ? cmake : null };
  }).filter((v) => v.gen).sort((a, b) => b.major - a.major);
  return list[0] || null;
}
async function cmakeGen() {
  if (process.platform !== "win32") return { cmake: (await which("cmake")) || "cmake", gen: ["-G", "Ninja"], configArgs: [], buildCfg: [] };
  const vs = await findVS();
  if (!vs) throw new Error("Visual Studio 2022 (or newer) with 'Desktop development with C++' is needed. Install it (Community is free), then try again.");
  const cmake = (await which("cmake")) || vs.cmake;
  if (!cmake) throw new Error("CMake was not found (it comes with Visual Studio's C++ tools).");
  return { cmake, gen: ["-G", vs.gen, "-A", "x64"], configArgs: [], buildCfg: ["--config", "RelWithDebInfo"], vs };
}

// --------------------------------------------------------------- steps --
const BIG_FILE = 64 * 1024 * 1024; // files larger than this are read from the mounted disc image, not copied
const workDir = (p) => path.join(p.dir, "work");
const outDir = (p) => path.join(p.dir, "output");
const discDir = (p) => path.join(p.dir, "disc");
const elfPath = (p) => path.join(discDir(p), ...p.elf.split("/"));

async function stepSetup(job) {
  const git = await which("git");
  if (!git) throw new Error("Git is needed to fetch PS2Recomp. Install Git for Windows (git-scm.com), then press Set up again.");
  fs.mkdirSync(TOOLS, { recursive: true });
  if (!fs.existsSync(path.join(REPO, ".git"))) {
    log(job, "Fetching PS2Recomp (the open-source PS2 recompiler this Studio builds on)…", "ui");
    let code = await runCmd(job, git, ["clone", REPO_URL, REPO]);
    if (code !== 0) throw new Error("Could not download PS2Recomp (git clone failed).");
  }
  await runCmd(job, git, ["-C", REPO, "fetch", "--quiet", "origin"], { quiet: true });
  let code = await runCmd(job, git, ["-C", REPO, "checkout", "--quiet", "--force", REPO_COMMIT]);
  if (code !== 0) log(job, "Could not switch PS2Recomp to the tested version; using what is there.", "stderr");
  patchRuntimeCmake(job);
  patchRuntimeMain(job);
  patchRuntimeStatus(job);
  patchIopPrintf(job);
  patchIopSprintf(job);
  patchIopTrace(job);
  patchIopNestedWait(job);
  patchMpegTrace(job);
  patchMpegCbSlots(job);
  writeStudioOverrides(p);
  const cm = await cmakeGen();
  log(job, `Building the recompiler tools${cm.vs ? " with " + cm.vs.gen : ""} (first time: several minutes)…`, "ui");
  code = await runCmd(job, cm.cmake, ["-S", REPO, "-B", TOOLS_BUILD, ...cm.gen, "-DPS2X_BUILD_RUNTIME=OFF", "-DPS2X_BUILD_TEST=OFF", "-DPS2X_BUILD_STUDIO=OFF", `-DFETCHCONTENT_BASE_DIR=${fwd(DEPS)}`]);
  if (code !== 0) throw new Error("CMake could not configure PS2Recomp (see the log).");
  code = await runCmd(job, cm.cmake, ["--build", TOOLS_BUILD, ...(process.platform === "win32" ? ["--config", "Release"] : []), "--target", "ps2_recomp", "ps2_analyzer", "--parallel"]);
  if (code !== 0) throw new Error("Building PS2Recomp failed (see the log).");
  if (!toolPath("ps2_recomp") || !toolPath("ps2_analyzer")) throw new Error("The tools built but were not found.");
  log(job, "Tools ready.", "ui");
}
function toolPath(name) {
  for (const sub of [path.join(name.replace("ps2_", "ps2x").replace("recomp", "Recomp").replace("analyzer", "Analyzer"))]) {
    for (const cfg of ["Release", ""]) {
      const p = path.join(TOOLS_BUILD, sub, cfg, name + EXE_SUFFIX);
      if (fs.existsSync(p)) return p;
    }
  }
  return null;
}
/** lets ps2xRuntime build a game's generated code from the project folder */
function patchRuntimeCmake(job) {
  const p = path.join(REPO, "ps2xRuntime", "CMakeLists.txt");
  let s = fs.readFileSync(p, "utf8");
  if (s.includes("PS2X_RUNNER_DIR")) return;
  const nl = s.includes("\r\n") ? "\r\n" : "\n";
  s = s.replace(/\r\n/g, "\n");
  const a = 'file(GLOB RUNNER_SRC_FILES CONFIGURE_DEPENDS\n    "${CMAKE_CURRENT_SOURCE_DIR}/src/runner/*.cpp"\n)';
  const b = '    foreach(PS2X_RUNNER_GENERATED_HEADER IN ITEMS\n        "${CMAKE_CURRENT_SOURCE_DIR}/include/ps2_recompiled_functions.h"\n        "${CMAKE_CURRENT_SOURCE_DIR}/include/ps2_recompiled_stubs.h")';
  const c = "target_link_libraries(ps2EntryRunner\n    PRIVATE\n    ps2_runtime\n)";
  if (!s.includes(a) || !s.includes(b) || !s.includes(c)) { log(job, "Warning: PS2Recomp's runtime CMakeLists changed; the per-game build folder patch was not applied.", "stderr"); return; }
  s = s.replace(a, 'set(PS2X_RUNNER_DIR "${CMAKE_CURRENT_SOURCE_DIR}/src/runner" CACHE PATH "Folder with the game\'s generated code")\nfile(GLOB RUNNER_SRC_FILES CONFIGURE_DEPENDS\n    "${PS2X_RUNNER_DIR}/*.cpp"\n)');
  s = s.replace(b, '    foreach(PS2X_RUNNER_GENERATED_HEADER IN ITEMS\n        "${PS2X_RUNNER_DIR}/ps2_recompiled_functions.h"\n        "${PS2X_RUNNER_DIR}/ps2_recompiled_stubs.h"\n        "${CMAKE_CURRENT_SOURCE_DIR}/include/ps2_recompiled_functions.h"\n        "${CMAKE_CURRENT_SOURCE_DIR}/include/ps2_recompiled_stubs.h")');
  s = s.replace(c, c + '\ntarget_include_directories(ps2EntryRunner BEFORE PRIVATE "${PS2X_RUNNER_DIR}")');
  fs.writeFileSync(p, s.replace(/\n/g, nl));
  log(job, "PS2Recomp runtime: per-game build folders enabled.", "ui");
}

/** PS2X_MPEG_TRACE=1 turns on PS2Recomp's movie-decoder messages (first 150 per spot) without the very slow full logging build */
function patchMpegTrace(job) {
  const p = path.join(REPO, "ps2xRuntime", "src", "lib", "Kernel", "Stubs", "MPEG.cpp");
  let s = fs.readFileSync(p, "utf8");
  if (s.includes("ps2rsMpegTrace3")) return;
  if (s.includes("ps2rsMpegTrace")) { if (job) log(job, "Updating the movie trace in MPEG.cpp (restore the original first with: git checkout in PS2Recomp)", "ui"); }
  const nl = s.includes("\r\n") ? "\r\n" : "\n";
  s = s.replace(/\r\n/g, "\n");
  if (!s.includes("#include <deque>\n")) { if (job) log(job, "Warning: PS2Recomp's MPEG.cpp changed; movie trace not added.", "stderr"); return; }
  s = s.split("PS2_IF_AGRESSIVE_LOGS(").join("PS2RS_MPEG_LOG(");
  // Movies whose players wait for some sound before showing the first picture (Soul Reaver 2)
  // dead-locked: only 8 decoded pictures may wait, so the sound behind them was never read.
  s = s.replace("constexpr size_t kMaxDecodedPicturesAhead = 8u;", "constexpr size_t kMaxDecodedPicturesAhead = 48u; // ps2rs: was 8");
  // trace stream callbacks (type, size, whether the game's function exists, what it returned)
  s = s.replace("            if (!rdram || !callerCtx || !runtime || callback.func == 0u || !runtime->hasFunction(callback.func))\n",
    "            // ps2rsMpegTrace2 ps2rsMpegTrace3\n            PS2RS_MPEG_LOG(std::cerr << \"[MPEG:StrCb] type=\" << event.streamType << \" func=0x\" << std::hex << callback.func << \" data=0x\" << event.dataAddr << std::dec << \" len=\" << event.len << \" known=\" << (runtime && runtime->hasFunction(callback.func)) << std::endl);\n            if (!rdram || !callerCtx || !runtime || callback.func == 0u || !runtime->hasFunction(callback.func))\n");
  s = s.replace("            invocation.onComplete = [runtime, cbDataAddr](const R5900Context &, R5900Context &)\n            {\n",
    "            invocation.onComplete = [runtime, cbDataAddr](const R5900Context &done, R5900Context &)\n            {\n                PS2RS_MPEG_LOG(std::cerr << \"[MPEG:StrCb:done] v0=\" << getRegU32(&done, 2) << std::endl);\n");
  s = s.replace("            const uint32_t cbDataAddr = runtime->guestMalloc(kMpegCallbackDataSize, 16u);\n",
    "            const uint32_t cbDataAddr = runtime->guestMalloc(kMpegCallbackDataSize, 16u);\n            PS2RS_MPEG_LOG(std::cerr << \"[MPEG:StrCb:alloc] 0x\" << std::hex << cbDataAddr << std::dec << std::endl);\n");
  if (!s.includes("#define PS2RS_MPEG_LOG")) s = s.replace("#include <deque>\n", "#include <deque>\n#include <cstdlib>\n// ps2rsMpegTrace: PS2X_MPEG_TRACE=1 prints the movie decoder's steps\n#define PS2RS_MPEG_LOG(code) do { static const bool ps2rsOn = std::getenv(\"PS2X_MPEG_TRACE\") != nullptr; static int ps2rsN = 0; if (ps2rsOn && ps2rsN < 150) { ++ps2rsN; code; } } while (0)\n");
  fs.writeFileSync(p, s.replace(/\n/g, nl));
}

/** Movie stream callbacks got their data block from the runtime's guest heap; games with their own
 *  allocator (Soul Reaver 2) leave that heap empty, so every sound callback was silently dropped.
 *  Fall back to a small reserved ring of blocks. */
function patchMpegCbSlots(job) {
  const p = path.join(REPO, "ps2xRuntime", "src", "lib", "Kernel", "Stubs", "MPEG.cpp");
  let s = fs.readFileSync(p, "utf8");
  if (s.includes("ps2rsCbSlots")) return;
  const nl = s.includes("\r\n") ? "\r\n" : "\n";
  s = s.replace(/\r\n/g, "\n");
  const a = "            const uint32_t cbDataAddr = runtime->guestMalloc(kMpegCallbackDataSize, 16u);\n";
  if (!s.includes(a)) { if (job) log(job, "Warning: PS2Recomp's MPEG.cpp changed; movie sound callback fix not added.", "stderr"); return; }
  s = s.replace(a, [
    "            uint32_t cbDataAddr = runtime->guestMalloc(kMpegCallbackDataSize, 16u);",
    "            if (cbDataAddr == 0u) // ps2rsCbSlots: the game owns the heap; use reserved blocks",
    "            {",
    "                static uint32_t s_slotsTop = 0u;",
    "                static uint32_t s_nextSlot = 0u;",
    "                constexpr uint32_t kSlots = 512u;",
    "                if (s_slotsTop == 0u)",
    "                    s_slotsTop = runtime->reserveAsyncCallbackStack(kSlots * kMpegCallbackDataSize, 16u);",
    "                if (s_slotsTop != 0u)",
    "                    cbDataAddr = s_slotsTop - kSlots * kMpegCallbackDataSize + (s_nextSlot++ % kSlots) * kMpegCallbackDataSize;",
    "            }",
  ].join("\n") + "\n");
  fs.writeFileSync(p, s.replace(/\n/g, nl));
}

/** An IOP RPC server that waits on a semaphore for its worker thread (WaitSema inside the RPC
 *  handler) got control back at once in PS2Recomp, so the EE read a stale reply (e.g. the wrong
 *  file handle in Soul Reaver 2's loader). Now the other IOP threads run until it is signalled. */
function patchIopNestedWait(job) {
  const kh = path.join(REPO, "ps2xIOP", "src", "emulator", "core", "iop_kernel.h");
  const kc = path.join(REPO, "ps2xIOP", "src", "emulator", "core", "iop_kernel.cpp");
  const em = path.join(REPO, "ps2xIOP", "src", "emulator", "iop_emulator.cpp");
  const edit = (file, fnEdit) => {
    let s = fs.readFileSync(file, "utf8");
    const nl = s.includes("\r\n") ? "\r\n" : "\n";
    s = s.replace(/\r\n/g, "\n");
    if (s.includes("ps2rsNestedWait")) return true;
    const out = fnEdit(s);
    if (!out) { if (job) log(job, `Warning: ${path.basename(file)} changed; nested IOP waits not added.`, "stderr"); return false; }
    fs.writeFileSync(file, out.replace(/\n/g, nl));
    return true;
  };
  edit(kh, (s) => {
    const a = "        explicit IopKernel(IopMemory &memory) noexcept;\n";
    if (!s.includes(a)) return null;
    s = s.replace(a, a + "\n        // ps2rsNestedWait: runs the other IOP threads for a while (set by the emulator)\n        std::function<void()> ps2rsNestedWait;\n");
    return s.includes("#include <functional>") ? s : s.replace("#include <map>\n", "#include <map>\n#include <functional>\n");
  });
  edit(kc, (s) => {
    const a = "            else if (ordinal == 9)\n                setV0(-419);\n            else if (m_currentThread != nullptr)\n";
    if (!s.includes(a)) return null;
    return s.replace(a,
      "            else if (ordinal == 9)\n                setV0(-419);\n" +
      "            else if (m_currentThread == nullptr && ps2rsNestedWait)\n" +
      "            {\n" +
      "                // ps2rsNestedWait: called outside a thread (an RPC handler): let the other threads run\n" +
      "                auto sem = m_semaphores.find(id);\n" +
      "                for (int i = 0; i < 20000 && sem != m_semaphores.end() && sem->second.current <= 0; ++i)\n" +
      "                {\n" +
      "                    ps2rsNestedWait();\n" +
      "                    sem = m_semaphores.find(id);\n" +
      "                }\n" +
      "                if (sem != m_semaphores.end() && sem->second.current > 0) { --sem->second.current; setV0(0); }\n" +
      "                else setV0(-1);\n" +
      "            }\n" +
      "            else if (m_currentThread != nullptr)\n");
  });
  edit(em, (s) => {
    const a = "              loadcore(memory, imports)\n        {\n            reset();\n";
    if (!s.includes(a)) return null;
    return s.replace(a, a + "            // ps2rsNestedWait\n            kernel.ps2rsNestedWait = [this]() { runCycles(kDefaultSlice); };\n");
  });
}

/** Logs the IOP's disc reads and IOP->EE transfers (first few hundred) so stalls in game loaders can be traced */
function patchIopTrace(job) {
  const edits = [
    [path.join(REPO, "ps2xIOP", "src", "emulator", "imports", "iop_cdvd.cpp"),
      "            case 6: // sceCdRead\n                if (readSectors(a0, a1, a2))\n",
      "            case 6: // sceCdRead\n                { static int ps2rsTrace = 0; if (ps2rsTrace++ < 300) { char b[128]; std::snprintf(b, sizeof(b), \"[ps2rs cdvd] read lsn=%u count=%u dst=%08x ra=%08x\", a0, a1, a2, cpu.gpr[31]); host.log(LogLevel::Info, b); } }\n                if (readSectors(a0, a1, a2))\n"],
    [path.join(REPO, "ps2xIOP", "src", "emulator", "imports", "iop_cdvd.cpp"),
      "            case 10: // sceCdSearchFile\n                cpu.gpr[2] = searchFile(a0, a1) ? 1u : 0u;\n",
      "            case 10: // sceCdSearchFile\n                cpu.gpr[2] = searchFile(a0, a1) ? 1u : 0u;\n                { char b[200]; std::snprintf(b, sizeof(b), \"[ps2rs cdvd] search '%s' -> %u lsn=%u size=%u at %08x ra=%08x\", memory.readString(a1, 128u).c_str(), cpu.gpr[2], memory.read32(a0), memory.read32(a0 + 4u), a0, cpu.gpr[31]); host.log(LogLevel::Info, b); }\n"],
    [path.join(REPO, "ps2xIOP", "src", "emulator", "services", "iop_rpc.cpp"),
      "            const uint32_t dmaId = m_nextDmaId++;\n",
      "            { static int ps2rsTrace = 0; if (ps2rsTrace++ < 300) for (uint32_t i = 0u; i < pendingCount; ++i) { char b[128]; std::snprintf(b, sizeof(b), \"[ps2rs sif] iop %08x -> ee %08x size %u\", pending[i].source, pending[i].destination, pending[i].size); m_host.log(LogLevel::Info, b); } }\n            const uint32_t dmaId = m_nextDmaId++;\n"],
  ];
  const cleaned = new Set();
  for (const [file, a, b] of edits) {
    let s = fs.readFileSync(file, "utf8");
    const nl = s.includes("\r\n") ? "\r\n" : "\n";
    s = s.replace(/\r\n/g, "\n");
    if (s.includes(b)) continue;
    if (!cleaned.has(file)) { cleaned.add(file); s = s.replace(/^.*\[ps2rs (cdvd|sif)\].*\n/gm, ""); } // an older version of this trace
    if (!s.includes(a)) { if (job) log(job, `Warning: ${path.basename(file)} changed; trace not added.`, "stderr"); continue; }
    s = s.replace(a, b);
    if (!s.includes("#include <cstdio>")) s = "#include <cstdio>\n" + s;
    fs.writeFileSync(file, s.replace(/\n/g, nl));
  }
}

/** IOP sprintf/vsprintf copied the format string without filling it in ("\%s;1"), so games' IOP
 *  loaders asked the disc for files that don't exist. This fills in the arguments. */
function patchIopSprintf(job) {
  const p = path.join(REPO, "ps2xIOP", "src", "emulator", "imports", "iop_sysclib.cpp");
  let s = fs.readFileSync(p, "utf8");
  if (s.includes("ps2rsFormat")) return;
  const nl = s.includes("\r\n") ? "\r\n" : "\n";
  s = s.replace(/\r\n/g, "\n");
  const start = s.indexOf("        case 19: // sprintf");
  const endMark = "            setV0(static_cast<uint32_t>(format.size()));\n            return true;\n        }\n";
  const end = s.indexOf(endMark, start);
  if (start < 0 || end < 0) { if (job) log(job, "Warning: PS2Recomp's iop_sysclib.cpp changed; IOP sprintf left as is.", "stderr"); return; }
  const body = [
    "        case 19: // sprintf(dst, fmt, ...)",
    "        case 42: // vsprintf(dst, fmt, va_list)",
    "        {",
    "            // ps2rsFormat: fill in %s/%d/%x/%c/%u",
    "            const std::string f = m_memory.readString(a1, 4096u);",
    "            const uint32_t sp = cpu.gpr[29];",
    "            int argi = 2;",
    "            uint32_t va = a2;",
    "            const auto arg = [&]() -> uint32_t {",
    "                if (ordinal == 42) { const uint32_t v = m_memory.read32(va); va += 4u; return v; }",
    "                const int i = argi++;",
    "                return i < 4 ? cpu.gpr[4 + i] : m_memory.read32(sp + 4u * static_cast<uint32_t>(i));",
    "            };",
    "            std::string out;",
    "            for (size_t i = 0; i < f.size(); ++i)",
    "            {",
    "                if (f[i] != '%' || i + 1 >= f.size()) { out += f[i]; continue; }",
    "                size_t j = i + 1;",
    "                while (j < f.size() && std::string(\"-+ #0123456789.lh\").find(f[j]) != std::string::npos) ++j;",
    "                if (j >= f.size()) break;",
    "                const char c = f[j];",
    "                std::string spec = f.substr(i, j - i);",
    "                spec.erase(std::remove(spec.begin(), spec.end(), 'l'), spec.end());",
    "                spec.erase(std::remove(spec.begin(), spec.end(), 'h'), spec.end());",
    "                char buf[96];",
    "                if (c == '%') out += '%';",
    "                else if (c == 's') { const std::string v = m_memory.readString(arg(), 1024u); std::snprintf(buf, sizeof(buf), (spec + \"s\").c_str(), \"\"); if (spec.size() > 1) { char b2[1100]; std::snprintf(b2, sizeof(b2), (spec + \"s\").c_str(), v.c_str()); out += b2; } else out += v; }",
    "                else if (c == 'c') out += static_cast<char>(arg() & 0xFFu);",
    "                else if (c == 'd' || c == 'i') { std::snprintf(buf, sizeof(buf), (spec + \"d\").c_str(), static_cast<int>(arg())); out += buf; }",
    "                else if (c == 'u' || c == 'x' || c == 'X' || c == 'o') { std::snprintf(buf, sizeof(buf), (spec + c).c_str(), static_cast<unsigned>(arg())); out += buf; }",
    "                else if (c == 'p') { std::snprintf(buf, sizeof(buf), \"%x\", static_cast<unsigned>(arg())); out += buf; }",
    "                else out += f.substr(i, j - i + 1);",
    "                i = j;",
    "            }",
    "            for (size_t i = 0; i <= out.size(); ++i)",
    "                m_memory.write8(a0 + static_cast<uint32_t>(i), i < out.size() ? static_cast<uint8_t>(out[i]) : 0u);",
    "            setV0(static_cast<uint32_t>(out.size()));",
    "            return true;",
    "        }",
  ].join("\n") + "\n";
  s = s.slice(0, start) + body + s.slice(end + endMark.length);
  if (!s.includes("#include <cstdio>")) s = s.replace("#include <cctype>\n", "#include <cctype>\n#include <cstdio>\n#include <algorithm>\n");
  fs.writeFileSync(p, s.replace(/\n/g, nl));
}

/** IOP printf prints its format string only; fill in %s/%d/%x so the game's messages say what failed */
function patchIopPrintf(job) {
  const p = path.join(REPO, "ps2xIOP", "src", "emulator", "imports", "iop_stdio.cpp");
  let s = fs.readFileSync(p, "utf8");
  if (s.includes("ps2rsFormat")) return;
  const nl = s.includes("\r\n") ? "\r\n" : "\n";
  s = s.replace(/\r\n/g, "\n");
  const a = '        case 4: // printf\n            logString("[IOP printf] ", a0);\n            return true;\n';
  if (!s.includes(a)) { if (job) log(job, "Warning: PS2Recomp's iop_stdio.cpp changed; IOP printf left as is.", "stderr"); return; }
  const fmt = [
    "        case 4: // printf",
    "        {",
    "            // ps2rsFormat: fill in the arguments (a1..a3, then the stack)",
    "            const std::string f = m_memory.readString(a0, 2048u);",
    "            std::string out;",
    "            int argi = 1;",
    "            const auto arg = [&]() -> uint32_t { const int i = argi++; return i <= 3 ? cpu.gpr[4 + i] : m_memory.read32(cpu.gpr[29] + 0x10u + 4u * (i - 4)); };",
    "            for (size_t i = 0; i < f.size(); ++i)",
    "            {",
    "                if (f[i] != '%' || i + 1 >= f.size()) { out += f[i]; continue; }",
    "                size_t j = i + 1;",
    "                while (j < f.size() && std::string(\"-+ #0123456789.lh\").find(f[j]) != std::string::npos) ++j;",
    "                if (j >= f.size()) break;",
    "                const char c = f[j];",
    "                const std::string spec = f.substr(i, j - i);",
    "                char buf[64];",
    "                if (c == '%') out += '%';",
    "                else if (c == 's') out += m_memory.readString(arg(), 512u);",
    "                else if (c == 'c') out += static_cast<char>(arg() & 0xFFu);",
    "                else if (c == 'd' || c == 'i') { std::snprintf(buf, sizeof(buf), (spec + \"d\").c_str(), static_cast<int>(arg())); out += buf; }",
    "                else if (c == 'u' || c == 'x' || c == 'X' || c == 'o') { std::snprintf(buf, sizeof(buf), (spec + c).c_str(), static_cast<unsigned>(arg())); out += buf; }",
    "                else if (c == 'p') { std::snprintf(buf, sizeof(buf), \"%08x\", static_cast<unsigned>(arg())); out += buf; }",
    "                else out += f.substr(i, j - i + 1);",
    "                i = j;",
    "            }",
    "            m_host.log(LogLevel::Info, std::string(\"[IOP printf] \") + out);",
    "            setV0(static_cast<uint32_t>(out.size()));",
    "            return true;",
    "        }",
  ].join("\n") + "\n";
  s = s.replace(a, fmt);
  if (!s.includes("#include <cstdio>")) s = s.replace('#include <string>\n', '#include <string>\n#include <cstdio>\n');
  fs.writeFileSync(p, s.replace(/\n/g, nl));
}

/** PS2X_STATUS_FILE: every 5 s the runtime appends its state there and saves the picture next to it (.png) */
function patchRuntimeStatus(job) {
  const p = path.join(REPO, "ps2xRuntime", "src", "lib", "ps2_runtime.cpp");
  let s = fs.readFileSync(p, "utf8");
  if (s.includes("PS2X_STATUS_FILE")) return;
  const nl = s.includes("\r\n") ? "\r\n" : "\n";
  s = s.replace(/\r\n/g, "\n");
  const a = "        UploadFrame(frameTex, this, presentWidth, presentHeight);\n";
  if (!s.includes(a)) { if (job) log(job, "Warning: PS2Recomp's ps2_runtime.cpp changed; status file not added.", "stderr"); return; }
  const add = [
    "        {",
    "            static const char *ps2rsStatus = std::getenv(\"PS2X_STATUS_FILE\") ? std::getenv(\"PS2X_STATUS_FILE\") : \"ps2rs_status.txt\";",
    "            static uint64_t ps2rsTick = 0;",
    "            if (ps2rsStatus && *ps2rsStatus && ((++ps2rsTick) % 300) == 0)",
    "            {",
    "                const GSRegisters &gs = m_memory.gs();",
    "                const auto snap = m_eeScheduler->snapshot();",
    "                if (FILE *f = std::fopen(ps2rsStatus, \"a\"))",
    "                {",
    "                    std::fprintf(f, \"tick=%llu pc=0x%x ra=0x%x pmode=0x%llx dispfb1=0x%llx display1=0x%llx dma=%llu gif=%llu gsw=%llu vif=%llu cycle=%llu running=%d\\n\",",
    "                        (unsigned long long)ps2rsTick, m_debugPc.load(), m_debugRa.load(), (unsigned long long)gs.pmode, (unsigned long long)gs.dispfb1, (unsigned long long)gs.display1,",
    "                        (unsigned long long)m_memory.dmaStartCount(), (unsigned long long)m_memory.gifCopyCount(), (unsigned long long)m_memory.gsWriteCount(), (unsigned long long)m_memory.vifWriteCount(),",
    "                        (unsigned long long)snap.eeCycle, snap.runningThreadId);",
    "                    for (const auto &t : snap.threads)",
    "                        std::fprintf(f, \"  thread %d pc=0x%x ra=0x%x entry=0x%x prio=%d status=%d wait=%d waitId=%d\\n\", t.id, t.pc, t.ra, t.entry, t.currentPriority, (int)t.status, (int)t.waitReason, t.waitId);",
    "                    for (const auto &m : snap.semaphores)",
    "                        std::fprintf(f, \"  sema %d count=%d waiters=%u\\n\", m.id, m.count, m.waiters);",
    "                    std::fclose(f);",
    "                }",
    "                Image ps2rsImg = LoadImageFromTexture(frameTex);",
    "                ExportImage(ps2rsImg, (std::string(ps2rsStatus) + \".png\").c_str());",
    "                UnloadImage(ps2rsImg);",
    "            }",
    "        }",
  ].join("\n") + "\n";
  s = s.replace(a, a + add);
  if (!s.includes("#include <cstdio>")) s = "#include <cstdio>\n#include <cstdlib>\n#include <string>\n" + s;
  fs.writeFileSync(p, s.replace(/\n/g, nl));
}

/** lets the Studio point the runtime at a mounted disc and a save folder (PS2X_CD_ROOT, PS2X_MC_ROOT, PS2X_CD_IMAGE) */
function patchRuntimeMain(job) {
  const p = path.join(REPO, "ps2xRuntime", "src", "main.cpp");
  let s = fs.readFileSync(p, "utf8");
  if (s.includes("PS2X_CD_ROOT")) return;
  const nl = s.includes("\r\n") ? "\r\n" : "\n";
  s = s.replace(/\r\n/g, "\n");
  const a = '        if (!runtime.loadELF(filePathStr))\n        {\n            std::cerr << "Failed to load ELF file: " << filePathStr << std::endl;\n            return 1;\n        }\n';
  if (!s.includes(a)) { if (job) log(job, "Warning: PS2Recomp's main.cpp changed; disc/save folder overrides not added.", "stderr"); return; }
  s = s.replace(a, a + [
    "",
    "        // PS2 Recomp Studio: the disc can be a mounted image, saves live in the project",
    "        {",
    "            PS2Runtime::IoPaths io = PS2Runtime::getIoPaths();",
    "            if (const char *v = std::getenv(\"PS2X_CD_ROOT\")) { if (*v) io.cdRoot = v; }",
    "            if (const char *v = std::getenv(\"PS2X_MC_ROOT\")) { if (*v) io.mcRoot = v; }",
    "            if (const char *v = std::getenv(\"PS2X_HOST_ROOT\")) { if (*v) io.hostRoot = v; }",
    "            if (const char *v = std::getenv(\"PS2X_CD_IMAGE\")) { if (*v) io.cdImage = v; }",
    "            PS2Runtime::setIoPaths(io);",
    "        }",
    "",
  ].join("\n"));
  if (!s.includes("#include <cstdlib>")) s = "#include <cstdlib>\n" + s;
  fs.writeFileSync(p, s.replace(/\n/g, nl));
  if (job) log(job, "PS2Recomp runtime: disc and save folder overrides added.", "ui");
}

async function stepExtract(job, p) {
  if (fs.existsSync(path.join(discDir(p), ".extracted"))) { log(job, "Disc files already copied out.", "ui"); return; }
  log(job, `Copying the files out of ${path.basename(p.iso)}…`, "ui");
  const iso = openIso(p.iso);
  try {
    let last = 0;
    const files = await extractAll(iso, discDir(p), BIG_FILE, (done, total, name) => {
      job.progress = done / total;
      const pct = Math.floor((done / total) * 100);
      if (pct >= last + 5) { last = pct; log(job, `  ${pct}%  ${name}`, "out"); }
    });
    fs.writeFileSync(path.join(discDir(p), ".extracted"), files.map((f) => `${f.path}\t${f.lba}\t${f.size}`).join("\n"));
    log(job, `${files.length} files copied.`, "ui");
  } finally { iso.close(); }
  job.progress = null;
}

/** makes `dst` match `src`, touching only files whose content differs; returns how many changed */
function syncDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  const want = new Set(fs.readdirSync(src));
  let changed = 0;
  for (const f of want) {
    const a = path.join(src, f), b = path.join(dst, f);
    if (!fs.statSync(a).isFile()) continue;
    const da = fs.readFileSync(a);
    let same = false;
    try { same = fs.statSync(b).size === da.length && fs.readFileSync(b).equals(da); } catch {}
    if (!same) { fs.writeFileSync(b, da); changed++; }
  }
  for (const f of fs.readdirSync(dst)) if (!want.has(f) && !f.startsWith("zz_studio_")) { try { fs.rmSync(path.join(dst, f)); changed++; } catch {} }
  return changed;
}

// SDK functions the analyzer's signature list misses in some games, found by the
// IOP server they talk to. They loop forever on a real PS2 server the runtime
// doesn't run, so they must use the runtime's own version.
const SID_FUNCTIONS = { 0x8000059a: "sceCdDiskReady" };
function sidStubs(p, cfgText) {
  const out = [];
  try {
    const d = fs.readFileSync(elfPath(p));
    const phoff = d.readUInt32LE(0x1c), phnum = d.readUInt16LE(0x2c), phsz = d.readUInt16LE(0x2a);
    for (let k = 0; k < phnum; k++) {
      const ph = phoff + k * phsz;
      if (d.readUInt32LE(ph) !== 1 || !(d.readUInt32LE(ph + 24) & 1)) continue; // loadable + executable
      const off = d.readUInt32LE(ph + 4), va = d.readUInt32LE(ph + 8), size = d.readUInt32LE(ph + 16);
      const w = (i) => d.readUInt32LE(off + i * 4);
      const n = Math.floor(size / 4);
      for (let i = 0; i < n - 1; i++) {
        const x = w(i);
        if (x >>> 26 !== 0xf || (x & 0xffff) !== 0x8000) continue; // lui rt, 0x8000
        const rt = (x >>> 16) & 31;
        for (let j = i + 1; j < Math.min(i + 6, n); j++) {
          const y = w(j);
          if (y >>> 26 === 0xd && ((y >>> 21) & 31) === rt) {
            const name = SID_FUNCTIONS[(0x80000000 | (y & 0xffff)) >>> 0];
            if (!name) break;
            // walk back to the function's stack setup: addiu sp, sp, -N
            let k2 = i;
            while (k2 > 0 && i - k2 < 400 && !(((w(k2) >>> 16) === 0x27bd) && (w(k2) & 0x8000))) k2--;
            const addr = va + k2 * 4;
            const tag = `${name}@0x${addr.toString(16).toUpperCase().padStart(8, "0")}`;
            if (!cfgText.includes(`"${name}@`) && !out.includes(tag)) out.push(tag);
            break;
          }
        }
      }
    }
  } catch {}
  return out;
}

function writeConfig(p, outputFolder) {
  const cfgPath = path.join(workDir(p), "config.toml");
  let s = fs.readFileSync(cfgPath, "utf8");
  s = s.replace(/^input\s*=.*$/m, `input = "${fwd(elfPath(p))}"`);
  s = s.replace(/^output\s*=.*$/m, `output = "${fwd(outputFolder || outDir(p))}/"`);
  s = s.replace(/\r\n/g, "\n");
  s = s.replace(/^  "[^"\n]*", # learned\n/gm, "");
  s = s.replace(/^  "[^"\n]*", # found by server id\n/gm, "");
  const extra = sidStubs(p, s);
  if (extra.length) s = s.replace(/^stubs = \[\n/m, (m) => m + extra.map((a) => `  "${a}", # found by server id\n`).join(""));
  const learned = readLearned(p);
  if (learned.length) {
    const lines = learned.map((a) => `  "${a}", # learned\n`).join("");
    if (/^entry_points = \[\n/m.test(s)) s = s.replace(/^entry_points = \[\n/m, (m) => m + lines);
    else s = s.replace(/^\[general\]\n/m, (m) => m + "entry_points = [\n" + lines + "]\n");
  }
  fs.writeFileSync(cfgPath, s);
}

async function stepAnalyze(job, p) {
  if (!toolPath("ps2_analyzer")) await stepSetup(job);
  if (!fs.existsSync(path.join(discDir(p), ".extracted"))) await stepExtract(job, p);
  fs.mkdirSync(workDir(p), { recursive: true });
  log(job, "Finding the game's functions and its PS2 library calls…", "ui");
  const code = await runCmd(job, toolPath("ps2_analyzer"), [elfPath(p), "config.toml"], { cwd: workDir(p), silent: true });
  if (code !== 0) throw new Error("The analyzer failed.");
  writeConfig(p);
  const cfg = fs.readFileSync(path.join(workDir(p), "config.toml"), "utf8");
  const stubs = (cfg.match(/"[A-Za-z_]\w*@0x[0-9A-Fa-f]+"/g) || []).length;
  log(job, `Analysis done: ${stubs} PS2 library functions recognised and routed to the runtime.`, "ui");
}

async function stepRecompile(job, p) {
  if (!fs.existsSync(path.join(workDir(p), "config.toml"))) await stepAnalyze(job, p);
  // recompile into a fresh folder, then copy over only the files that changed,
  // so the next build only recompiles those (a full build takes a long time)
  const fresh = path.join(p.dir, "output_new");
  fs.rmSync(fresh, { recursive: true, force: true });
  fs.mkdirSync(fresh, { recursive: true });
  writeConfig(p, fresh);
  log(job, "Recompiling the R5900 code to C++…", "ui");
  const lines = [];
  const code = await runCmd(job, toolPath("ps2_recomp"), ["config.toml"], { cwd: workDir(p), silent: true, capture: lines });
  const text = lines.join("");
  fs.writeFileSync(path.join(workDir(p), "recomp.log"), text);
  const warn = (text.match(/\[warning\]/g) || []).length;
  if (code !== 0) { log(job, text.split(/\r?\n/).slice(-30).join("\n"), "stderr"); throw new Error("Recompiling failed (see work\\recomp.log)."); }
  const changed = syncDir(fresh, outDir(p));
  fs.rmSync(fresh, { recursive: true, force: true });
  writeConfig(p);
  const files = fs.readdirSync(outDir(p)).filter((f) => f.endsWith(".cpp")).length;
  log(job, `Recompiled into ${files} C++ files (${warn} warnings, see work\\recomp.log); ${changed} file(s) changed since the last build.`, "ui");
}

/** project.json "skipFunctions": ["0x1d3000", ...] makes those game functions return at once
 *  (e.g. Soul Reaver 2's intro movie player). Written as zz_studio_overrides.cpp next to the game code. */
function writeStudioOverrides(p) {
  const file = path.join(outDir(p), "zz_studio_overrides.cpp");
  const skips = (Array.isArray(p.skipFunctions) ? p.skipFunctions : []).map((a) => parseInt(String(a), 16)).filter((n) => n > 0);
  const body = [
    "// PS2 Recomp Studio: game functions skipped for this project (project.json \"skipFunctions\").",
    "#include \"ps2_runtime.h\"",
    "#include \"game_overrides.h\"",
    "#include <cstdio>",
    "namespace",
    "{",
    "    void ps2rsSkipped(uint8_t *, R5900Context *ctx, PS2Runtime *) { ctx->r[2] = _mm_setzero_si128(); }",
    "    void ps2rsApplySkips(PS2Runtime &rt)",
    "    {",
    ...skips.map((a) => `        if (!rt.replaceFunction(0x${a.toString(16)}u, &ps2rsSkipped)) std::fprintf(stderr, "[studio] could not skip 0x${a.toString(16)}\\n");`),
    "    }",
    "}",
    skips.length ? "PS2_REGISTER_GAME_OVERRIDE(\"studio skips\", \"\", 0, 0, ps2rsApplySkips)" : "",
    "",
  ].join("\n");
  let old = null; try { old = fs.readFileSync(file, "utf8"); } catch {}
  if (old !== body) fs.writeFileSync(file, body);
}

async function stepBuild(job, p) {
  if (!fs.existsSync(path.join(outDir(p), "register_functions.cpp"))) await stepRecompile(job, p);
  patchRuntimeCmake(job);
  patchRuntimeMain(job);
  patchRuntimeStatus(job);
  patchIopPrintf(job);
  patchIopSprintf(job);
  patchIopTrace(job);
  patchIopNestedWait(job);
  patchMpegTrace(job);
  patchMpegCbSlots(job);
  writeStudioOverrides(p);
  const cm = await cmakeGen();
  const build = path.join(p.dir, "build");
  killGame(p);
  if (!fs.existsSync(path.join(build, "CMakeCache.txt"))) {
    log(job, "Configuring the runtime build (first time downloads raylib, ImGui and FFmpeg)…", "ui");
    const args = ["-S", REPO, "-B", build, ...cm.gen, "-DPS2X_BUILD_RECOMP=OFF", "-DPS2X_BUILD_ANALYZER=OFF", "-DPS2X_BUILD_TEST=OFF", "-DPS2X_BUILD_STUDIO=OFF",
      "-DPS2X_ENABLE_AGRESSIVE_LOGS=OFF", "-DPS2X_SHOW_WINDOWS_CONSOLE=OFF", `-DPS2X_RUNNER_DIR=${fwd(outDir(p))}`, `-DFETCHCONTENT_BASE_DIR=${fwd(DEPS)}`];
    if (process.platform === "win32") args.push("-DCMAKE_CXX_FLAGS_RELWITHDEBINFO=/O2 /Ob1 /DNDEBUG /bigobj", "-DCMAKE_C_FLAGS_RELWITHDEBINFO=/O2 /DNDEBUG");
    else args.push("-DCMAKE_BUILD_TYPE=RelWithDebInfo", "-DCMAKE_CXX_FLAGS_RELWITHDEBINFO=-O1 -g0", "-DCMAKE_CXX_FLAGS=-msse4.2 -mavx2");
    const code = await runCmd(job, cm.cmake, args);
    if (code !== 0) throw new Error("CMake could not configure the runtime (see the log).");
  }
  log(job, "Compiling the game (thousands of files: the first build takes a while)…", "ui");
  const code = await runCmd(job, cm.cmake, ["--build", build, ...cm.buildCfg, "--target", "ps2EntryRunner", "--parallel", ...(process.platform === "win32" ? ["--", "/v:minimal", "/nologo"] : [])]);
  if (code !== 0) throw new Error("The build failed (see the log).");
  const exe = runnerExe(p);
  if (!exe) throw new Error("The build finished but the exe was not found.");
  log(job, `Built ${exe}`, "ui");
}

const running = new Map();
function killGame(p) {
  const c = running.get(p.id);
  if (c) { try { c.kill(); } catch {} running.delete(p.id); }
}

/** Mounts the disc image in Windows (no copying); returns its root folder, e.g. "E:\\", or null. */
function mountIso(isoPath) {
  if (process.platform !== "win32") return Promise.resolve(null);
  const q = isoPath.replace(/'/g, "''");
  const ps = `$ErrorActionPreference='Stop'; $i = Get-DiskImage -ImagePath '${q}'; if (-not $i.Attached) { Mount-DiskImage -ImagePath '${q}' | Out-Null; Start-Sleep -Milliseconds 800 }; $l = (Get-DiskImage -ImagePath '${q}' | Get-Volume).DriveLetter; [Console]::Out.Write($l)`;
  return new Promise((resolve) => execFile("powershell", ["-NoProfile", "-Command", ps], { windowsHide: true, timeout: 30000 }, (e, out) => {
    const l = String(out || "").trim();
    resolve(!e && /^[A-Z]$/i.test(l) ? `${l}:\\` : null);
  }));
}
/** Where the game reads its disc: the mounted image, or (if mounting is not possible) a full copy. */
async function discRoot(job, p) {
  const root = await mountIso(p.iso);
  if (root && fs.existsSync(path.join(root, "SYSTEM.CNF"))) return root;
  if (process.platform === "win32" && job) log(job, "Could not mount the disc image in Windows; copying the whole disc instead (this needs a few GB once)…", "ui");
  const marker = path.join(discDir(p), ".full");
  if (!fs.existsSync(marker)) {
    const iso = openIso(p.iso);
    try { await extractAll(iso, discDir(p), 0, (d, t) => { if (job) job.progress = d / t; }); } finally { iso.close(); }
    fs.writeFileSync(marker, "all files copied\n");
    if (job) job.progress = null;
  }
  return discDir(p);
}

/** Runs the game; returns its log text. timeoutMs = test run. */
async function runGame(job, p, timeoutMs) {
  const cdRoot = await discRoot(job, p);
  if (job) log(job, `Disc: ${cdRoot}`, "out");
  return new Promise((resolve) => {
    const exe = runnerExe(p);
    fs.mkdirSync(path.join(p.dir, "logs"), { recursive: true });
    const logFile = path.join(p.dir, "logs", "play.log");
    fs.writeFileSync(logFile, `[PS2RS] ${new Date().toISOString()} ${exe} ${elfPath(p)}\n`);
    fs.mkdirSync(path.join(p.dir, "memcard"), { recursive: true });
    const statusFile = path.join(p.dir, "logs", "status.txt");
    try { fs.rmSync(statusFile, { force: true }); } catch {}
    const env = { ...process.env, PS2X_CD_ROOT: cdRoot, PS2X_MC_ROOT: path.join(p.dir, "memcard"), PS2X_STATUS_FILE: statusFile, PS2X_MPEG_TRACE: "1" };
    const child = spawn(exe, [elfPath(p)], { cwd: discDir(p), windowsHide: false, env });
    running.set(p.id, child);
    let text = "";
    const add = (d) => { const s = d.toString(); text += s; if (text.length > 4e6) text = text.slice(-2e6); try { fs.appendFileSync(logFile, s); } catch {} };
    child.stdout.on("data", add);
    child.stderr.on("data", add);
    let timer = null;
    if (timeoutMs) timer = setTimeout(() => { try { child.kill(); } catch {} }, timeoutMs);
    child.on("error", (e) => { add(String(e)); });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      running.delete(p.id);
      try { fs.appendFileSync(logFile, `\n[PS2RS] game exited, code ${code}\n`); } catch {}
      const added = addLearned(loadProject(p.id), missingTargets(text));
      if (job && added) log(job, `Learned ${added} new code entry point(s) from this run.`, "ui");
      resolve({ text, code, added });
    });
  });
}
function missingTargets(text) {
  const out = new Set();
  for (const m of text.matchAll(/missing-target\][^\n]*?target=0x([0-9a-fA-F]+)/g)) out.add(m[1]);
  for (const m of text.matchAll(/(?:function not found|no function at|unresolved (?:call|jump)[^\n]*?)\D*0x([0-9a-fA-F]{6,8})/gi)) out.add(m[1]);
  return [...out].filter((a) => parseInt(a, 16) >= 0x100000);
}

async function stepPlay(job, p) {
  if (!p.exe) await stepBuild(job, p);
  p = loadProject(p.id);
  killGame(p);
  log(job, "Starting the game. Its output goes to logs\\play.log. Close the game window when done.", "ui");
  runGame(job, p, 0);
}

async function stepLearn(job, p, rounds = 6, seconds = 60) {
  if (!runnerExe(p)) await stepBuild(job, p);
  for (let round = 1; round <= rounds; round++) {
    p = loadProject(p.id);
    log(job, `Round ${round}: running the game for ${seconds} seconds…`, "ui");
    const r = await runGame(job, p, seconds * 1000);
    summarize(job, r.text);
    if (!r.added) { log(job, "No new code found in this run.", "ui"); break; }
    await stepRecompile(job, p);
    await stepBuild(job, p);
  }
}

function summarize(job, text) {
  const pick = (re) => { const s = new Set(); for (const m of text.matchAll(re)) s.add(m[1]); return [...s]; };
  const todo = pick(/TODO[_A-Z]*\(?["']?([A-Za-z_]\w+)/g).slice(0, 20);
  const unimpl = pick(/(?:unimplemented|not implemented|unhandled)[^\n]*?([A-Za-z_][\w:]{3,})/gi).slice(0, 20);
  const fatal = text.match(/(fatal exception[^\n]*|Failed to [^\n]*|abort[^\n]*)/i);
  if (todo.length) log(job, `Library calls not done yet: ${todo.join(", ")}`, "out");
  if (unimpl.length) log(job, `Unhandled: ${unimpl.join(", ")}`, "out");
  if (fatal) log(job, `Stopped: ${fatal[1]}`, "stderr");
  const tail = text.split(/\r?\n/).filter((l) => l.trim() && !/^INFO:|ALSA/.test(l)).slice(-12);
  if (tail.length) log(job, "Last lines:\n" + tail.join("\n"), "out");
}

async function stepAll(job, p) {
  if (!toolPath("ps2_recomp")) await stepSetup(job);
  await stepExtract(job, p);
  await stepAnalyze(job, p);
  await stepRecompile(job, p);
  await stepBuild(job, p);
  await stepLearn(job, loadProject(p.id), 3, 45);
}

async function stepForget(job, p) {
  const f = path.join(p.dir, "learned_entries.txt");
  if (fs.existsSync(f)) fs.renameSync(f, path.join(p.dir, `learned_entries_old_${Date.now()}.txt`));
  log(job, "Learned entry points set aside. Press Recompile + Build to rebuild without them.", "ui");
}

// ------------------------------------------------------- native engine --
const native = createNative({ TOOLS, runCmd, log, loadProject, saveProject, running });

/** one click: build if needed (with the game's options), then play */
async function stepGo(job, p) {
  const o = native.opts(p);
  if (o.engine === "ps2recomp") {
    if (!p.exe) await stepAll(job, p);
    await stepPlay(job, loadProject(p.id));
    return;
  }
  await native.play(job, p);
}

/** shows a folder in the file manager (Explorer on Windows) */
function openFolder(d) { const c = spawn(process.platform === "win32" ? "explorer" : "xdg-open", [d], { detached: true, stdio: "ignore" }); c.on("error", () => {}); c.unref(); }

// -------------------------------------------------------------- Ghidra --
// A Ghidra project of the game's boot ELF with the Emotion Engine processor
// (ghidra-emotionengine-reloaded): Ghidra's ELF loader, auto-analysis, decompiled C.
async function stepGhidra(job, p) {
  const elf = elfPath(p);
  if (!fs.existsSync(elf)) {
    // only the ELF is needed: take it from the disc image
    const iso = openIso(p.iso);
    try {
      const f = listFiles(iso).find((x) => x.path.toUpperCase() === p.elf.toUpperCase());
      if (!f) throw new Error(`${p.elf} is not on the disc.`);
      fs.mkdirSync(path.dirname(elf), { recursive: true });
      fs.writeFileSync(elf, iso.read(f.lba, f.size));
    } finally { iso.close(); }
  }
  const common = { log: (t, k) => log(job, t, k === "out" ? "ui" : k), track: (c) => (job.child = c), language: "r5900:LE:32:default", loader: null,
    missingHint: "the PS2 CPU needs ghidra-emotionengine-reloaded: github.com/chaoticgd/ghidra-emotionengine-reloaded" };
  log(job, `Ghidra: ${p.elf} with the Emotion Engine (R5900) processor. Decompiling a whole PS2 game takes a while (progress below).`, "ui");
  await ghidraAnalyze({ ...common, projectDir: p.dir, image: elf });
  // the game proper, when the disc boots a loader: analysed the same way, its C next to the loader's
  for (const g of native.programs(p)) {
    const home = native.programHome(p, g), name = path.basename(g.file);
    log(job, `Ghidra: ${name}, the program the loader starts…`, "ui");
    fs.mkdirSync(home, { recursive: true });
    await ghidraAnalyze({ ...common, projectDir: home, image: g.file });
    fs.copyFileSync(path.join(home, "ghidra", "decomp", "all.c"), path.join(p.dir, "ghidra", "decomp", name + ".c"));
  }
}
/** everything the game is made of has been through Ghidra */
const ghidraDone = (p) => fs.existsSync(path.join(p.dir, "ghidra", "decomp", "all.c")) && native.programs(p).every((g) => fs.existsSync(path.join(native.programHome(p, g), "ghidra", "decomp", "all.c")));

async function decompileBuild(job, p) {
  // the engine's build first: its test run shows which programs the disc really starts
  if (native.baseNeedsBuild(p)) { await native.build(job, p); p = loadProject(p.id); }
  if (!ghidraDone(p)) {
    const g = ghidraStatus({ cpu: "r5900:LE:32:default" });
    if (g.found && g.cpus.cpu) await stepGhidra(job, p);
    else log(job, "Ghidra with the PS2 processor was not found: going on without function names.", "ui");
  } else log(job, "Reusing the project's Ghidra analysis. Use Analyse & decompile to refresh it.", "ui");
  p = loadProject(p.id);
  if (!fs.existsSync(path.join(native.sourceDir(p), "table.cpp"))) await native.exportSource(job, p);
  else if (native.sourceOutdated(p) && native.sourceEdits(p).length) {
    const edits = native.sourceEdits(p);
    log(job, `Building your edited source (${edits.slice(0, 5).join(", ")}${edits.length > 5 ? ", …" : ""}). It is older than the game's latest build: Get fresh source writes new code and keeps this folder as a copy.`, "ui");
  } else if (native.sourceOutdated(p)) {
    log(job, "This source was made by an older Studio or from an older build of the game: writing it again (the old folder is kept).", "ui");
    await native.exportSource(job, p);
  } else log(job, "Building the source you have, with your edits. Get fresh source starts over from the game.", "ui");
  await native.buildSource(job, loadProject(p.id));
}
const STEPS = { decompileBuild, go: stepGo, nativeSetup: (j) => native.setup(j), nativeUpdate: (j) => native.update(j), nativeBuild: async (j, p) => { await native.build(j, p); if (native.opts(loadProject(p.id)).ghidra) await stepGhidra(j, loadProject(p.id)); }, ghidra: stepGhidra, nativePlay: (j, p) => native.play(j, p), nativeTest: (j, p) => native.test(j, p), nativeCollect: async (j, p) => native.collect(j, p), shortcut: (j, p) => native.shortcut(j, p), appimage: async (j, p) => { await native.appimage(j, p); openFolder(path.join(os.homedir(), "AppImages")); }, exportSource: async (j, p) => { const d = await native.exportSource(j, p); openFolder(d); }, buildSource: (j, p) => native.buildSource(j, p), checkExe: async (j, p) => {
    const t = native.exportExe(p), logs = path.join(p.dir, "memcard", "logs");
    const before = new Set(fs.existsSync(logs) ? fs.readdirSync(logs) : []);
    const c = spawn(t, [], { detached: true, cwd: path.dirname(t) }); c.unref();
    await new Promise((r) => setTimeout(r, 10000));
    const now = fs.existsSync(logs) ? fs.readdirSync(logs).filter((f) => !before.has(f)) : [];
    log(j, now.length ? `The game .exe started the game (new log ${now[0]}).` : "No new game log after 10 s: the .exe did not start the game.", now.length ? "ui" : "stderr");
  }, exportGame: async (j, p) => { const t = await native.exportGame(j, p); if (process.platform === "win32") spawn("explorer", ["/select,", t], { detached: true }); else openFolder(path.dirname(t)); }, resetCard: (j, p) => native.resetCard(j, p), setup: stepSetup, extract: stepExtract, analyze: stepAnalyze, recompile: stepRecompile, build: stepBuild, play: stepPlay, learn: (j, p) => stepLearn(j, p), all: stepAll, forget: stepForget };

async function startStep(id, step, logFile) {
  const fn = STEPS[step];
  if (!fn) throw new Error("Unknown step.");
  const p = ["setup", "nativeSetup", "nativeUpdate"].includes(step) ? null : loadProject(id);
  const pid = p ? p.id : "_setup";
  for (const j of jobs.values()) if (j.project === pid && j.status === "running") throw new Error("Something is already running for this game.");
  const job = newJob(pid, step);
  job.logFile = logFile || null;
  job.done = (async () => {
    try {
      await fn(job, p);
      job.status = "success";
      if (p) { const q = loadProject(p.id); q.steps[step] = { ok: true, at: Date.now() }; q.updated = Date.now(); saveProject(q); }
    } catch (e) {
      log(job, e.message || String(e), "stderr");
      job.status = "failed";
      if (p) { const q = loadProject(p.id); q.steps[step] = { ok: false, at: Date.now(), error: e.message }; saveProject(q); }
    }
  })();
  return job;
}

// Steps requested by dropping a file in <Studio>\remote (used by Claude to
// run builds and test runs while you watch). Only the Studio's own steps run.
let remoteBusy = false;
setInterval(async () => {
  if (remoteBusy || !remoteEnabled()) return;
  let files = [];
  try { for (const n of fs.readdirSync(REMOTE)) if (n.endsWith(".next")) fs.renameSync(path.join(REMOTE, n), path.join(REMOTE, n.replace(/\.next$/, ".json")));
    files = fs.readdirSync(REMOTE).filter((f) => f.endsWith(".json")); } catch { return; }
  if (!files.length) return;
  remoteBusy = true;
  const f = files.sort()[0];
  const base = path.join(REMOTE, f.replace(/\.json$/, ""));
  try {
    const req = JSON.parse(fs.readFileSync(path.join(REMOTE, f), "utf8"));
    fs.renameSync(path.join(REMOTE, f), base + ".taken");
    fs.writeFileSync(base + ".log", `[remote] ${req.step} ${req.project || ""}\n`);
    let project = req.project;
    let status = "success";
    if (req.step === "restart") { fs.writeFileSync(base + ".result", JSON.stringify({ status: "success" })); for (const c of running.values()) { try { c.kill(); } catch {} } setTimeout(() => { if (globalThis.__ps2rsRestart) globalThis.__ps2rsRestart(); }, 500); return; }
    if (req.step === "ping") { fs.writeFileSync(base + ".result", JSON.stringify({ status: "success", version: 25 })); remoteBusy = false; return; }
    if (req.step === "add") { const pr = addDisc(req.iso); project = pr.id; fs.appendFileSync(base + ".log", `project ${pr.id}\n`); }
    else { const job = await startStep(project, req.step, base + ".log"); await job.done; status = job.status; }
    // more steps for the same game, one after another, stopping at the first failure
    for (const step of Array.isArray(req.then) ? req.then : []) {
      if (status !== "success") break;
      fs.appendFileSync(base + ".log", `\n[remote] ${step} ${project}\n`);
      const job = await startStep(project, step, base + ".log");
      await job.done;
      status = job.status;
    }
    fs.writeFileSync(base + ".result", JSON.stringify({ status, project }, null, 2));
  } catch (e) {
    try { fs.writeFileSync(base + ".result", JSON.stringify({ status: "failed", error: String(e.message || e) })); } catch {}
  }
  remoteBusy = false;
}, 2000);
function remoteEnabled() { try { return !fs.existsSync(path.join(ROOT, "remote.off")); } catch { return true; } }

/** Linux: a file dialog with zenity (Linux/install.sh installs it); patterns like "*.iso *.bin" */
function zenityPick(title, name, patterns) {
  return new Promise((resolve) => execFile("zenity", ["--file-selection", `--title=${title}`, `--file-filter=${name} | ${patterns}`, "--file-filter=All files | *"],
    (e, out) => resolve(e ? null : String(out || "").trim() || null)));
}

function pickIso() {
  if (process.platform !== "win32") return zenityPick("Choose a PS2 disc image", "PS2 disc images", "*.iso *.ISO *.bin *.BIN");
  return new Promise((resolve) => {
    const ps = `Add-Type -AssemblyName System.Windows.Forms; $f = New-Object System.Windows.Forms.OpenFileDialog; $f.Filter = 'PS2 disc images (*.iso;*.bin)|*.iso;*.bin|All files|*.*'; $f.Title = 'Choose a PS2 disc image'; if ($f.ShowDialog() -eq 'OK') { [Console]::Out.Write($f.FileName) }`;
    execFile("powershell", ["-NoProfile", "-STA", "-Command", ps], { windowsHide: true }, (e, out) => resolve(String(out || "").trim() || null));
  });
}

function pickFile(filter) {
  if (process.platform !== "win32") return zenityPick("Choose a file", filter.split("|")[0].trim(), filter.split("|")[1] || "*");
  return new Promise((resolve) => {
    const ps = `Add-Type -AssemblyName System.Windows.Forms; $f = New-Object System.Windows.Forms.OpenFileDialog; $f.Filter = '${filter.replace(/'/g, "''")}'; if ($f.ShowDialog() -eq 'OK') { [Console]::Out.Write($f.FileName) }`;
    execFile("powershell", ["-NoProfile", "-STA", "-Command", ps], { windowsHide: true }, (e, out) => resolve(String(out || "").trim() || null));
  });
}

// ---------------------------------------------------------------- http --
function send(res, code, body, type = "application/json") {
  res.writeHead(code, { "content-type": type, "cache-control": "no-store" });
  res.end(type === "application/json" ? JSON.stringify(body) : body);
}
const bodyOf = (req) => new Promise((r) => { let s = ""; req.on("data", (d) => (s += d)); req.on("end", () => { try { r(JSON.parse(s || "{}")); } catch { r({}); } }); });

async function handle(req, res) {
  const u = new URL(req.url, "http://x");
  try {
    if (u.pathname === "/" || u.pathname === "/index.html") return send(res, 200, fs.readFileSync(path.join(APP, "dist", "index.html")), "text/html; charset=utf-8");
    if (u.pathname === "/api/projects") {
      return send(res, 200, { root: ROOT, toolsReady: !!(toolPath("ps2_recomp") && toolPath("ps2_analyzer")), remote: remoteEnabled(),
        setupJob: [...jobs.values()].filter((j) => j.project === "_setup").map((j) => ({ id: j.id, step: j.step, status: j.status })).pop() || null,
        native: native.status(), defaults: DEFAULT_OPTS,
        projects: listProjects().map((p) => ({ ...p, gameExe: fs.existsSync(native.exportExe(p)) ? native.exportExe(p) : null, hasSource: fs.existsSync(path.join(native.sourceDir(p), "table.cpp")), sourceExe: !!native.sourceReady(p), source: native.sourceInfo(p), sourceBuilt: native.sourceInfo(p)?.built || (!native.sourceInfo(p)?.format && native.opts(p).sourceLang === "cpp" ? p.sourceBuilt : null), opts: native.opts(p), needsBuild: native.needsBuild(p), ghidraDecomp: fs.existsSync(path.join(p.dir, "ghidra", "decomp", "all.c")), ghidraProject: fs.existsSync(path.join(p.dir, "ghidra", "game.gpr")), shots: native.shots(p).length, cover: fs.existsSync(path.join(p.dir, "cover.png")) ? Math.round(fs.statSync(path.join(p.dir, "cover.png")).mtimeMs) : 0, running: running.has(p.id), job: [...jobs.values()].filter((j) => j.project === p.id).map((j) => ({ id: j.id, step: j.step, status: j.status, progress: j.progress })).pop() || null })) });
    }
    if (u.pathname === "/api/tools") { const vs = process.platform === "win32" ? await findVS() : null; return send(res, 200, { vs: vs ? vs.gen : null, git: !!(await which("git")), cmake: !!((await which("cmake")) || (vs && vs.cmake)), tools: !!toolPath("ps2_recomp"), native: native.status(), rustc: !!(await which("rustc")) || fs.existsSync(path.join(os.homedir(), ".cargo", "bin", "rustc")), ghidra: ghidraStatus({ cpu: "r5900:LE:32:default" }) }); }
    if (u.pathname === "/api/cover") {
      const p = loadProject(u.searchParams.get("id"));
      const f = path.join(p.dir, "cover.png");
      if (!fs.existsSync(f)) return send(res, 404, { error: "no cover" });
      return send(res, 200, fs.readFileSync(f), "image/png");
    }
    if (u.pathname === "/api/shots") { const p = loadProject(u.searchParams.get("id")); return send(res, 200, { shots: native.shots(p) }); }
    if (u.pathname === "/api/shot") {
      const p = loadProject(u.searchParams.get("id"));
      const set = u.searchParams.get("set") === "build-shots" ? "build-shots" : "test", file = path.basename(u.searchParams.get("file") || "");
      const big = u.searchParams.get("big") === "1";
      return send(res, 200, ppmToPng(fs.readFileSync(path.join(p.dir, "logs", "native", set, file)), big ? 1280 : 320), "image/png");
    }
    if (req.method === "POST") {
      const b = await bodyOf(req);
      if (u.pathname === "/api/pick") { const f = await pickIso(); if (!f) return send(res, 200, { cancelled: true }); const pr = addDisc(f); fetchCovers(); return send(res, 200, { project: pr }); }
      if (u.pathname === "/api/add") { const pr = addDisc(b.path); fetchCovers(); return send(res, 200, { project: pr }); }
      if (u.pathname === "/api/run") { const j = await startStep(b.id, b.step); return send(res, 200, { job: j.id }); }
      if (u.pathname === "/api/stop") { if (b.id) { const p = loadProject(b.id); killGame(p); } for (const j of jobs.values()) if ((!b.id || j.project === b.id) && j.child) try { j.child.kill(); } catch {} return send(res, 200, { ok: true }); }
      if (u.pathname === "/api/open") {
        const p = loadProject(b.id);
        const where = { logs: path.join(p.dir, "logs"), memcard: path.join(p.dir, "memcard"), native: native.NATIVE, source: native.sourceDir(p), ghidra: path.join(p.dir, "ghidra", "decomp") }[b.what] || p.dir;
        fs.mkdirSync(where, { recursive: true });
        spawn(process.platform === "win32" ? "explorer" : "xdg-open", [where], { detached: true });
        return send(res, 200, { ok: true });
      }
      if (u.pathname === "/api/ghidra-open") { const p = loadProject(b.id); return send(res, 200, { gpr: ghidraOpen(p.dir) }); }
      if (u.pathname === "/api/options") {
        const p = loadProject(b.id);
        const o = { ...native.opts(p) };
        for (const [k, v] of Object.entries(b.opts || {})) if (k in DEFAULT_OPTS) o[k] = typeof DEFAULT_OPTS[k] === "number" ? +v || DEFAULT_OPTS[k] : typeof DEFAULT_OPTS[k] === "boolean" ? !!v : String(v);
        if (!["cpp","c","rust"].includes(o.sourceLang)) throw new Error("Select C, C++ or Rust.");
        if (o.sourceLang !== native.opts(p).sourceLang && [...jobs.values()].some(j => j.project === p.id && j.status === "running")) throw new Error("Wait for the current job before switching languages.");
        p.opts = o; saveProject(p);
        return send(res, 200, { opts: o, needsBuild: native.needsBuild(loadProject(p.id)) });
      }
      if (u.pathname === "/api/pickPnach") { const f = await pickFile("PCSX2 patch (*.pnach)|*.pnach|All files (*.*)|*.*"); return send(res, 200, { file: f || null }); }
      if (u.pathname === "/api/remote") { const f = path.join(ROOT, "remote.off"); if (b.on) { try { fs.rmSync(f); } catch {} } else fs.writeFileSync(f, "Remote steps are off. Delete this file (or use the switch in the Studio) to turn them on.\n"); return send(res, 200, { remote: remoteEnabled() }); }
    }
    const m = u.pathname.match(/^\/api\/job\/(\d+)$/);
    if (m) { const j = jobs.get(+m[1]); if (!j) return send(res, 404, { error: "gone" }); const from = +(u.searchParams.get("from") || 0); return send(res, 200, { status: j.status, step: j.step, progress: j.progress, lines: j.lines.slice(from), total: j.lines.length }); }
    send(res, 404, { error: "not found" });
  } catch (e) {
    send(res, 400, { error: e.message || String(e) });
  }
}

// ------------------------------------------------------------- covers --
// Box art from the libretro thumbnails collection (Sony - PlayStation 2), saved as <project>/cover.png;
// a game with none gets cover.miss so it is not looked up again.
const COVER_REPO = "libretro-thumbnails/Sony_-_PlayStation_2";
let coverNames = null, coverBusy = false;
function coverNorm(s) {
  return String(s).replace(/\.png$/i, "").replace(/\([^)]*\)|\[[^\]]*\]/g, " ").toLowerCase().replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ").split(" ").filter(Boolean)
    .map((w) => ({ ii: "2", iii: "3", iv: "4", the: "", a: "" }[w] ?? w)).filter(Boolean).join(" ");
}
function coverBest(title, names) {
  const t = coverNorm(title); if (!t) return null;
  const tw = new Set(t.split(" "));
  let best = null;
  for (const n of names) {
    const nn = coverNorm(n);
    let score = nn === t ? 1000 : 0;
    if (!score) { const nw = new Set(nn.split(" ")); let c = 0; for (const w of tw) if (nw.has(w)) c++; const j = (2 * c) / (tw.size + nw.size); if (j >= 0.8) score = Math.round(j * 900); }
    if (!score) continue;
    const r = n.includes("(USA") ? 0 : n.includes("(Europe") ? 1 : 2;
    if (!best || score > best[0] || (score === best[0] && r < best[1])) best = [score, r, n];
  }
  return best && best[2];
}
async function coverList() {
  if (coverNames) return coverNames;
  const cache = path.join(TOOLS, "covers", "ps2-boxarts.txt");
  try { if (Date.now() - fs.statSync(cache).mtimeMs < 30 * 86400e3) return (coverNames = fs.readFileSync(cache, "utf8").split("\n").filter(Boolean)); } catch {}
  // the whole collection is too big for one listing, so: the top folder, then the box-art folder in it
  const get = async (u) => { const r = await fetch(u, { headers: { "user-agent": "ps2-recomp-studio" } }); if (!r.ok) throw new Error("cover list: HTTP " + r.status); return r.json(); };
  const top = await get(`https://api.github.com/repos/${COVER_REPO}/git/trees/master`);
  const dir = (top.tree || []).find((e) => e.path === "Named_Boxarts");
  if (!dir) throw new Error("cover list: no Named_Boxarts folder");
  const list = ((await get(`https://api.github.com/repos/${COVER_REPO}/git/trees/${dir.sha}`)).tree || []).map((e) => e.path).filter((p) => p.endsWith(".png"));
  if (list.length) { fs.mkdirSync(path.dirname(cache), { recursive: true }); fs.writeFileSync(cache, list.join("\n")); }
  return (coverNames = list);
}
/** serial -> game name, from PCSX2's game index (cached for 30 days), for discs added before their name was known */
async function serialNames() {
  const cache = path.join(TOOLS, "covers", "ps2-serials.tsv");
  try { if (Date.now() - fs.statSync(cache).mtimeMs < 30 * 86400e3) return new Map(fs.readFileSync(cache, "utf8").split("\n").filter(Boolean).map((l) => l.split("\t"))); } catch {}
  const r = await fetch("https://raw.githubusercontent.com/PCSX2/pcsx2/master/bin/resources/GameIndex.yaml", { headers: { "user-agent": "ps2-recomp-studio" } });
  if (!r.ok) throw new Error("game index: HTTP " + r.status);
  const map = new Map();
  let serial = null;
  for (const line of (await r.text()).split("\n")) {
    const m = line.match(/^([A-Z]{4}-\d{5}):\s*$/);
    if (m) { serial = m[1]; continue; }
    const n = serial && line.match(/^\s+name:\s*"?(.*?)"?\s*$/);
    if (n) { map.set(serial, n[1].replace(/\\"/g, '"')); serial = null; }
  }
  fs.mkdirSync(path.dirname(cache), { recursive: true });
  fs.writeFileSync(cache, [...map].map(([k, v]) => `${k}\t${v}`).join("\n"));
  return map;
}

/** fetch missing covers in the background; quietly gives up when offline (and tries again next start) */
async function fetchCovers() {
  if (coverBusy) return; coverBusy = true;
  try {
    // games named only by their serial ("SLUS-20828") get their real name
    const unnamed = listProjects().filter((p) => /^[A-Z]{4}-\d{5}$/.test(p.title));
    if (unnamed.length) {
      const names = await serialNames().catch(() => new Map());
      for (const p of unnamed) {
        const n = names.get(p.title);
        if (!n) continue;
        const q = loadProject(p.id); q.title = n; saveProject(q);
        try { fs.rmSync(path.join(p.dir, "cover.miss"), { force: true }); } catch {}
      }
    }
    const want = listProjects().filter((p) => !fs.existsSync(path.join(p.dir, "cover.png")) && !fs.existsSync(path.join(p.dir, "cover.miss")));
    if (!want.length) return;
    const names = await coverList();
    for (const p of want) {
      const n = coverBest(p.title, names);
      if (!n) { fs.writeFileSync(path.join(p.dir, "cover.miss"), `no box art found for "${p.title}"\n`); continue; }
      const r = await fetch(`https://raw.githubusercontent.com/${COVER_REPO}/master/Named_Boxarts/${encodeURIComponent(n)}`, { headers: { "user-agent": "ps2-recomp-studio" } });
      if (!r.ok) continue;
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length > 1000) { fs.writeFileSync(path.join(p.dir, "cover.png.part"), buf); fs.renameSync(path.join(p.dir, "cover.png.part"), path.join(p.dir, "cover.png")); }
    }
  } catch {} finally { coverBusy = false; }
}
export { coverBest, coverNorm, fetchCovers };

export function startServer({ port = 0, host = "127.0.0.1" } = {}) {
  return new Promise((resolve) => {
    const server = http.createServer(handle);
    server.listen(port, host, () => { resolve({ server, port: server.address().port }); fetchCovers(); });
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startServer({ port: +(process.env.PORT || 5175) }).then(({ port }) => console.log(`PS2 Recomp Studio on http://127.0.0.1:${port}/`));
}
