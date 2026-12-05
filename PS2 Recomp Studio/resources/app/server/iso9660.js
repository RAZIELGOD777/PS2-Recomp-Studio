// Reads a PlayStation 2 disc image (ISO 9660, 2048-byte sectors; also
// 2352-byte "raw" .bin images) and copies its files out.
import fs from "node:fs";
import path from "node:path";

export function openIso(file) {
  const fd = fs.openSync(file, "r");
  const size = fs.fstatSync(fd).size;
  // sector layout: plain 2048, or raw 2352 with the data at +24 (mode 2) / +16 (mode 1)
  const probe = (sec, off) => { const b = Buffer.alloc(6); fs.readSync(fd, b, 0, 6, 16 * sec + off); return b.toString("latin1", 1, 6) === "CD001"; };
  let sector = 2048, offset = 0;
  if (probe(2048, 0)) { sector = 2048; offset = 0; }
  else if (probe(2352, 24)) { sector = 2352; offset = 24; }
  else if (probe(2352, 16)) { sector = 2352; offset = 16; }
  else { fs.closeSync(fd); throw new Error("This is not a PS2 disc image (no ISO 9660 volume found)."); }
  const read = (lba, bytes) => {
    const out = Buffer.alloc(bytes);
    let done = 0;
    while (done < bytes) {
      const n = Math.min(2048, bytes - done);
      fs.readSync(fd, out, done, n, (lba + Math.floor(done / 2048)) * sector + offset);
      done += n;
    }
    return out;
  };
  const pvd = read(16, 2048);
  const volume = pvd.toString("latin1", 40, 72).trim();
  const root = pvd.subarray(156, 156 + 34);
  const iso = { fd, size, sector, offset, volume, read };
  iso.rootLba = root.readUInt32LE(2);
  iso.rootSize = root.readUInt32LE(10);
  iso.close = () => fs.closeSync(fd);
  return iso;
}

/** Every file: { path: "MODULES/X.IRX", lba, size } */
export function listFiles(iso) {
  const out = [];
  const walk = (lba, size, prefix, depth) => {
    if (depth > 16) return;
    const d = iso.read(lba, size);
    let i = 0;
    while (i < d.length) {
      const len = d[i];
      if (len === 0) { i = (Math.floor(i / 2048) + 1) * 2048; continue; }
      const rec = d.subarray(i, i + len);
      const nameLen = rec[32];
      const raw = rec.toString("latin1", 33, 33 + nameLen);
      const flba = rec.readUInt32LE(2), fsize = rec.readUInt32LE(10);
      const isDir = (rec[25] & 2) !== 0;
      i += len;
      if (raw === "\0" || raw === "\x01") continue;
      const name = raw.replace(/;\d+$/, "").replace(/\.$/, "");
      if (isDir) walk(flba, fsize, prefix + name + "/", depth + 1);
      else out.push({ path: prefix + name, lba: flba, size: fsize });
    }
  };
  walk(iso.rootLba, iso.rootSize, "", 0);
  return out;
}

/** Copies the files (up to maxSize bytes each, 0 = all) into `dest`, skipping ones already there at the right size. */
export async function extractAll(iso, dest, maxSize, onProgress) {
  const files = listFiles(iso).filter((f) => !maxSize || f.size <= maxSize);
  const total = files.reduce((s, f) => s + f.size, 0);
  let done = 0;
  for (const f of files) {
    const outPath = path.join(dest, ...f.path.split("/"));
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    try { if (fs.statSync(outPath).size === f.size) { done += f.size; continue; } } catch {}
    const out = fs.openSync(outPath, "w");
    const chunk = 1 << 20; // 1 MB
    for (let pos = 0; pos < f.size; pos += chunk) {
      const n = Math.min(chunk, f.size - pos);
      const buf = iso.read(f.lba + pos / 2048, n);
      fs.writeSync(out, buf);
      done += n;
      if (onProgress) onProgress(done, total, f.path);
      if ((pos / chunk) % 64 === 0) await new Promise((r) => setImmediate(r));
    }
    fs.closeSync(out);
  }
  return files;
}

/** The boot ELF named in SYSTEM.CNF (BOOT2 = cdrom0:\SLUS_201.65;1) */
export function bootElf(iso) {
  const files = listFiles(iso);
  const cnf = files.find((f) => f.path.toUpperCase() === "SYSTEM.CNF");
  if (!cnf) return null;
  const text = iso.read(cnf.lba, cnf.size).toString("latin1");
  const m = text.match(/BOOT2\s*=\s*cdrom0?:\\?([^;\r\n]+)/i);
  const vm = text.match(/VMODE\s*=\s*(\w+)/i);
  return m ? { elf: m[1].replace(/\\/g, "/"), vmode: vm ? vm[1] : "NTSC", cnf: text } : null;
}
