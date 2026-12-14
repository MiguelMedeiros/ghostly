#!/usr/bin/env node
/**
 * The files the Tauri bundler runs to make the Linux AppImage, pinned by SHA-256, and the check that the published
 * AppImage starts with the pinned runtime.
 *
 * Left alone, the bundler downloads AppRun, linuxdeploy and linuxdeploy-plugin-appimage into ~/.cache/tauri and runs
 * them, and appimagetool (inside that plugin) downloads the AppImage runtime, the code every Linux launch runs first.
 * Two of them come from `continuous` releases, which change with every upstream build. The bundler downloads a tool
 * only when its file is missing, and the plugin takes its runtime from LDAI_RUNTIME_FILE, so release.yml puts every
 * one here in place, checked, before `tauri build` runs.
 *
 *   node tools/scripts/appimage-tools.mjs prepare <tools-dir> <runtime-file>
 *   node tools/scripts/appimage-tools.mjs check <tools-dir> <runtime-file> <file.AppImage>...
 *
 * `prepare` downloads each file below, refuses one whose SHA-256 differs, and writes the tools under the names the
 * bundler of @tauri-apps/cli 2.12 looks for. `check`, after the build: the bundler fetched nothing else into
 * <tools-dir> (a newer CLI asking for another linuxdeploy would), and each AppImage begins with the pinned runtime, but
 * for the metadata sections appimagetool fills in (RUNTIME_METADATA).
 */
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

/** What the bundler runs, under the name it looks for in its tools directory (tauri-bundler linuxdeploy.rs). */
export const APPIMAGE_TOOLS = [
  {
    name: "AppRun-x86_64",
    url: "https://github.com/tauri-apps/binary-releases/releases/download/apprun-old/AppRun-x86_64",
    sha256: "f30140a43a0a59e46db21bdefdf749b9e9f2c6946e92afabbacf98b8ae73fb4f",
  },
  {
    name: "linuxdeploy-07333c6-x86_64.AppImage",
    url: "https://github.com/tauri-apps/binary-releases/releases/download/linuxdeploy-07333c6/linuxdeploy-x86_64.AppImage",
    sha256: "36a2d7e274d12e1050d0e9ecfe11d339ed54720b2bec464c286d53f8b07f5c62",
  },
  {
    // A dated release, not `continuous`. Its appimagetool takes --runtime-file (LDAI_RUNTIME_FILE).
    name: "linuxdeploy-plugin-appimage.AppImage",
    url: "https://github.com/linuxdeploy/linuxdeploy-plugin-appimage/releases/download/1-alpha-20250213-1/linuxdeploy-plugin-appimage-x86_64.AppImage",
    sha256: "992d502a248e14ab185448ddf6f6e7d25558cb84d4623c354c3af350c25fccb3",
  },
];

/** The AppImage runtime, from a dated type2-runtime release. */
export const APPIMAGE_RUNTIME = {
  url: "https://github.com/AppImage/type2-runtime/releases/download/20251108/runtime-x86_64",
  sha256: "2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d",
};

/** The bundler writes these two itself, from copies built into the CLI. */
const EMBEDDED = ["linuxdeploy-plugin-gtk.sh", "linuxdeploy-plugin-gstreamer.sh"];

/** The runtime's data sections appimagetool writes into the AppImage (MD5 digest, update information, signature). */
export const RUNTIME_METADATA = [".digest_md5", ".upd_info", ".sha256_sig", ".sig_key"];

export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** The pinned file's bytes, or an error naming what came instead. */
export async function download({ url, sha256: pinned }, fetchImpl = fetch) {
  const response = await fetchImpl(url, { redirect: "follow" });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const got = sha256(bytes);
  if (got !== pinned) throw new Error(`${url}: sha256 ${got}, pinned ${pinned}`);
  return bytes;
}

export async function prepare(toolsDir, runtimeFile, fetchImpl = fetch) {
  mkdirSync(toolsDir, { recursive: true });
  for (const tool of APPIMAGE_TOOLS) {
    writeFileSync(join(toolsDir, tool.name), await download(tool, fetchImpl));
    chmodSync(join(toolsDir, tool.name), 0o755);
    console.log(`${tool.name}: sha256 ${tool.sha256}`);
  }
  mkdirSync(dirname(runtimeFile), { recursive: true });
  writeFileSync(runtimeFile, await download(APPIMAGE_RUNTIME, fetchImpl));
  console.log(`runtime: sha256 ${APPIMAGE_RUNTIME.sha256}`);
}

/** What is in <tools-dir> that the bundler did not get from prepare() or from its own CLI. */
export function unexpectedTools(toolsDir) {
  const known = new Set([...APPIMAGE_TOOLS.map((tool) => tool.name), ...EMBEDDED]);
  return readdirSync(toolsDir).filter((name) => !known.has(name));
}

/** [start, end) byte ranges of the named sections of a little-endian ELF64 file. */
export function elfSections(elf, names) {
  if (elf.readUInt32BE(0) !== 0x7f454c46 || elf[4] !== 2 || elf[5] !== 1) throw new Error("not a little-endian ELF64 file");
  const shoff = Number(elf.readBigUInt64LE(0x28));
  const shentsize = elf.readUInt16LE(0x3a);
  const shnum = elf.readUInt16LE(0x3c);
  const shstrndx = elf.readUInt16LE(0x3e);
  const header = (i) => shoff + i * shentsize;
  const strtab = Number(elf.readBigUInt64LE(header(shstrndx) + 0x18));
  const ranges = [];
  for (let i = 0; i < shnum; i++) {
    const at = header(i);
    const nameStart = strtab + elf.readUInt32LE(at);
    const name = elf.toString("latin1", nameStart, elf.indexOf(0, nameStart));
    if (!names.includes(name)) continue;
    const offset = Number(elf.readBigUInt64LE(at + 0x18));
    ranges.push([offset, offset + Number(elf.readBigUInt64LE(at + 0x20))]);
  }
  return ranges;
}

/** Why `appimage` does not begin with `runtime` (but for appimagetool's metadata sections), or null when it does. */
export function runtimeProblem(runtime, appimage, pinned = APPIMAGE_RUNTIME.sha256) {
  if (sha256(runtime) !== pinned) return "the runtime file is not the pinned one";
  if (appimage.length < runtime.length) return "shorter than the runtime";
  const metadata = elfSections(runtime, RUNTIME_METADATA);
  const inMetadata = (i) => metadata.some(([start, end]) => i >= start && i < end);
  for (let i = 0; i < runtime.length; i++) {
    if (runtime[i] !== appimage[i] && !inMetadata(i)) return `byte ${i} differs from the pinned runtime`;
  }
  return null;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [command, toolsDir, runtimeFile, ...appimages] = process.argv.slice(2);
  if (command === "prepare" && toolsDir && runtimeFile) {
    await prepare(toolsDir, runtimeFile);
  } else if (command === "check" && toolsDir && runtimeFile && appimages.length) {
    let failed = false;
    const extra = unexpectedTools(toolsDir);
    if (extra.length) {
      console.error(`✗ the bundler fetched files that are not pinned (tools/scripts/appimage-tools.mjs): ${extra.join(", ")}`);
      failed = true;
    }
    const runtime = readFileSync(runtimeFile);
    for (const file of appimages) {
      const problem = runtimeProblem(runtime, readFileSync(file));
      console.error(`${problem ? "✗" : "✓"} ${file}: ${problem ?? "starts with the pinned AppImage runtime"}`);
      if (problem) failed = true;
    }
    if (failed) process.exit(1);
  } else {
    console.error("usage: appimage-tools.mjs prepare <tools-dir> <runtime-file>\n       appimage-tools.mjs check <tools-dir> <runtime-file> <file.AppImage>...");
    process.exit(2);
  }
}
