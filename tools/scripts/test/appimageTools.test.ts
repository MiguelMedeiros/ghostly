import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { APPIMAGE_RUNTIME, APPIMAGE_TOOLS, download, elfSections, prepare, runtimeProblem, sha256, unexpectedTools } from "../appimage-tools.mjs";
// covers: desktop.bundle-wiring

const ROOT = join(import.meta.dirname, "../../..");
const release = readFileSync(join(ROOT, ".github/workflows/release.yml"), "utf8");

/** build-tauri's steps, by name. */
function steps() {
  const job = release.slice(release.indexOf("\n  build-tauri:\n"), release.indexOf("\n  # Ghostly Browser"));
  return job.split("\n      - name: ").slice(1).map((text) => ({ name: text.slice(0, text.indexOf("\n")), text }));
}

/**
 * The Linux leg of release.yml lets the Tauri bundler run AppRun, linuxdeploy and linuxdeploy-plugin-appimage, and
 * appimagetool put an AppImage runtime at the head of the published AppImage. Each came from a mutable URL with no
 * checksum, in the step that held the updater signing key.
 */
describe("release.yml's Linux AppImage", () => {
  it("builds without the updater key, from tools and a runtime pinned by SHA-256", () => {
    const all = steps();
    const index = (name: string) => all.findIndex((step) => step.name === name);
    const build = all[index("Build Tauri app")].text;
    // The other platforms keep their key and their updater bundles; Linux gets neither in the step that runs linuxdeploy.
    expect(build).toContain("TAURI_SIGNING_PRIVATE_KEY: ${{ matrix.platform != 'ubuntu-22.04' && secrets.TAURI_SIGNING_PRIVATE_KEY || '' }}\n");
    expect(build).toContain("TAURI_SIGNING_PRIVATE_KEY_PASSWORD: ${{ matrix.platform != 'ubuntu-22.04' && secrets.TAURI_SIGNING_PRIVATE_KEY_PASSWORD || '' }}\n");
    expect(build).toContain("args: ${{ matrix.args }}${{ matrix.platform != 'ubuntu-22.04' && ' --config apps/desktop/tauri.release.conf.json' || '' }}\n");

    const pin = index("Pin the AppImage tools");
    expect(pin).toBeGreaterThanOrEqual(0);
    expect(pin).toBeLessThan(index("Build Tauri app"));
    expect(all[pin].text).toContain('node tools/scripts/appimage-tools.mjs prepare "${XDG_CACHE_HOME:-$HOME/.cache}/tauri" "$RUNNER_TEMP/appimage-runtime"');
    expect(all[pin].text).toContain('echo "LDAI_RUNTIME_FILE=$RUNNER_TEMP/appimage-runtime" >> "$GITHUB_ENV"');

    const check = index("AppImage carries the pinned runtime");
    expect(check).toBeGreaterThan(index("Drop bundled libwayland from AppImage"));
    expect(check).toBeLessThan(index("Sign the repacked AppImage again"));
    expect(all[check].text).toContain("node tools/scripts/appimage-tools.mjs check ");

    // The key reaches no other step that runs on Linux than `tauri signer`'s.
    const withKey = all.filter((step) => step.text.includes("secrets.TAURI_SIGNING_PRIVATE_KEY")).map((step) => step.name);
    expect(withKey).toEqual(["Build Tauri app", "Sign the repacked AppImage again"]);
  });

  it("pins dated releases only, never `continuous`", () => {
    for (const { url, sha256: pinned } of [...APPIMAGE_TOOLS, APPIMAGE_RUNTIME]) {
      expect(url).not.toMatch(/\/continuous\//);
      expect(pinned).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(APPIMAGE_TOOLS.map((tool) => tool.name)).toEqual(["AppRun-x86_64", "linuxdeploy-07333c6-x86_64.AppImage", "linuxdeploy-plugin-appimage.AppImage"]);
  });
});

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

const serve = (files: Map<string, Buffer>) => async (url: string) => {
  const body = files.get(url);
  return body ? new Response(body) : new Response(null, { status: 404 });
};

describe("prepare", () => {
  it("refuses a file whose SHA-256 is not the pinned one", async () => {
    const pin = { url: "https://example.test/tool", sha256: sha256(Buffer.from("the pinned build")) };
    await expect(download(pin, serve(new Map([[pin.url, Buffer.from("the next continuous build")]])))).rejects.toThrow(/sha256 [0-9a-f]{64}, pinned/);
    await expect(download(pin, serve(new Map([[pin.url, Buffer.from("the pinned build")]])))).resolves.toEqual(Buffer.from("the pinned build"));
  });

  it("leaves the bundler nothing to run when the downloads are not the pinned files", async () => {
    dir = mkdtempSync(join(tmpdir(), "appimage-tools-"));
    const files = new Map([...APPIMAGE_TOOLS, APPIMAGE_RUNTIME].map(({ url }) => [url, Buffer.from(`not ${url}`)]));
    await expect(prepare(join(dir, "tauri"), join(dir, "runtime"), serve(files))).rejects.toThrow(/pinned/);
    expect(readdirSync(join(dir, "tauri"))).toEqual([]);
  });
});

/** A little-endian ELF64 file holding `.text` and `.digest_md5`, as the AppImage runtime does. */
function elf() {
  const text = Buffer.alloc(64, 0x90);
  const digest = Buffer.alloc(16);
  const names = Buffer.from("\0.text\0.digest_md5\0.shstrtab\0", "latin1");
  const textAt = 64;
  const digestAt = textAt + text.length;
  const namesAt = digestAt + digest.length;
  const shoff = namesAt + names.length;
  const sections = Buffer.alloc(4 * 64);
  const section = (i: number, name: number, offset: number, size: number) => {
    sections.writeUInt32LE(name, i * 64);
    sections.writeBigUInt64LE(BigInt(offset), i * 64 + 0x18);
    sections.writeBigUInt64LE(BigInt(size), i * 64 + 0x20);
  };
  section(1, names.indexOf(".text"), textAt, text.length);
  section(2, names.indexOf(".digest_md5"), digestAt, digest.length);
  section(3, names.indexOf(".shstrtab"), namesAt, names.length);
  const header = Buffer.alloc(64);
  header.writeUInt32BE(0x7f454c46, 0);
  header[4] = 2;
  header[5] = 1;
  header.writeBigUInt64LE(BigInt(shoff), 0x28);
  header.writeUInt16LE(64, 0x3a);
  header.writeUInt16LE(4, 0x3c);
  header.writeUInt16LE(3, 0x3e);
  return { bytes: Buffer.concat([header, text, digest, names, sections]), textAt, digestAt };
}

describe("the AppImage's runtime", () => {
  it("is the pinned runtime, but for the digest appimagetool writes into it", () => {
    const runtime = elf();
    const pinned = sha256(runtime.bytes);
    expect(elfSections(runtime.bytes, [".digest_md5"])).toEqual([[runtime.digestAt, runtime.digestAt + 16]]);

    const image = Buffer.concat([runtime.bytes, Buffer.from("hsqs the squashfs image")]);
    image.fill(0xab, runtime.digestAt, runtime.digestAt + 16);
    expect(runtimeProblem(runtime.bytes, image, pinned)).toBeNull();

    const otherCode = Buffer.from(image);
    otherCode[runtime.textAt + 3] = 0xcc;
    expect(runtimeProblem(runtime.bytes, otherCode, pinned)).toBe(`byte ${runtime.textAt + 3} differs from the pinned runtime`);
    expect(runtimeProblem(runtime.bytes, image, sha256(Buffer.from("another runtime")))).toBe("the runtime file is not the pinned one");
  });

  it("names a tool the bundler fetched that is not pinned", () => {
    dir = mkdtempSync(join(tmpdir(), "appimage-tools-"));
    for (const name of [...APPIMAGE_TOOLS.map((tool) => tool.name), "linuxdeploy-plugin-gtk.sh", "linuxdeploy-plugin-gstreamer.sh"]) writeFileSync(join(dir, name), "");
    expect(unexpectedTools(dir)).toEqual([]);
    writeFileSync(join(dir, "linuxdeploy-1234567-x86_64.AppImage"), "");
    expect(unexpectedTools(dir)).toEqual(["linuxdeploy-1234567-x86_64.AppImage"]);
  });
});
