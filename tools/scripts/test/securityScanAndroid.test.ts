import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { APK_BUILD, apkPackages, crateGradleFiles, gradlePackages, mavenNewer, tauriAndroidPackages } from "../security-scan.mjs";
// covers: android.app.boot

/**
 * The APK links more than its own build file names: each Tauri crate it builds with (tauri, the tauri-plugin-* ones)
 * carries an Android library, a Gradle project inside the crate, with dependencies of its own. Tauri 2.12.2's asks for
 * jackson-databind 2.15.3, which has advisories, and a scan of the app's build files alone stayed green over it. Gradle
 * links the highest version any module asks for, so the scan reads the crates' build files at the versions Cargo.lock
 * gives and asks OSV about the version the APK resolves.
 */
type Package = { ecosystem: string; name: string; version: string; dev: boolean; lockfile: string };

const root = resolve(import.meta.dirname, "../../..");
const fixture = (name: string) => readFileSync(resolve(import.meta.dirname, "fixtures", name), "utf8");
const TAURI_ANDROID = fixture("tauri-android.build.gradle.kts.txt");

/** A .crate as cargo packages one: a gzipped tar whose paths start with `<name>-<version>/` (GNU headers). */
function crateOf(files: Record<string, string>) {
  const blocks: Buffer[] = [];
  const entry = (name: string, type: string, body: Buffer) => {
    const header = Buffer.alloc(512);
    header.write(name.slice(0, 100), 0);
    header.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124);
    header.write(type, 156);
    header.write("ustar  \0", 257);
    blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  };
  for (const [name, text] of Object.entries(files)) {
    // A path past 100 characters goes in a GNU long-name entry before its own.
    if (name.length > 100) entry("././@LongLink", "L", Buffer.from(`${name}\0`));
    entry(name, "0", Buffer.from(text));
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

const LONG = `tauri-plugin-notification-2.8.1/${"deep/".repeat(20)}android/build.gradle.kts`;
const CRATES: Record<string, Buffer> = {
  "tauri-2.12.2": crateOf({ "tauri-2.12.2/Cargo.toml": "", "tauri-2.12.2/mobile/android/build.gradle.kts": TAURI_ANDROID }),
  "tauri-plugin-notification-2.8.1": crateOf({
    "tauri-plugin-notification-2.8.1/android/build.gradle.kts": 'dependencies {\n    implementation("com.fasterxml.jackson.core:jackson-databind:2.15.3")\n}\n',
    "tauri-plugin-notification-2.8.1/android/settings.gradle": "",
    [LONG]: 'implementation("com.example:not-read:1.0.0")',
  }),
  "tauri-plugin-updater-2.14.1": crateOf({ "tauri-plugin-updater-2.14.1/src/lib.rs": "" }),
};
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const LOCK = [
  ["tauri", "2.12.2"],
  ["tauri-plugin-notification", "2.8.1"],
  ["tauri-plugin-updater", "2.14.1"],
  ["serde", "1.0.228"],
]
  .map(([name, version]) => `[[package]]\nname = "${name}"\nversion = "${version}"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\nchecksum = "${sha256(CRATES[`${name}-${version}`] ?? Buffer.alloc(0))}"\n`)
  .join("\n");

describe("The Android libraries of the Tauri crates", () => {
  it("reads only the Android library's build file out of a .crate, long paths included", () => {
    expect(crateGradleFiles(CRATES["tauri-2.12.2"]).map((f: { path: string }) => f.path)).toEqual(["mobile/android/build.gradle.kts"]);
    expect(crateGradleFiles(CRATES["tauri-plugin-notification-2.8.1"]).map((f: { path: string }) => f.path)).toEqual(["android/build.gradle.kts"]);
  });

  it("downloads the tauri and tauri-plugin-* crates of Cargo.lock, and nothing it ships only for tests", async () => {
    const asked: string[] = [];
    const download = async (name: string, version: string) => {
      asked.push(`${name}-${version}`);
      return CRATES[`${name}-${version}`];
    };
    const packages: Package[] = await tauriAndroidPackages(LOCK, download);
    expect(asked).toEqual(["tauri-2.12.2", "tauri-plugin-notification-2.8.1", "tauri-plugin-updater-2.14.1"]);
    expect(packages.map((p) => `${p.name}@${p.version} ${p.lockfile}`)).toEqual([
      "androidx.core:core-ktx@1.7.0 Cargo.lock: tauri 2.12.2 mobile/android/build.gradle.kts",
      "androidx.appcompat:appcompat@1.6.0 Cargo.lock: tauri 2.12.2 mobile/android/build.gradle.kts",
      "com.google.android.material:material@1.7.0 Cargo.lock: tauri 2.12.2 mobile/android/build.gradle.kts",
      "com.fasterxml.jackson.core:jackson-databind@2.15.3 Cargo.lock: tauri 2.12.2 mobile/android/build.gradle.kts",
      "com.fasterxml.jackson.datatype:jackson-datatype-json-org@2.15.3 Cargo.lock: tauri 2.12.2 mobile/android/build.gradle.kts",
      "com.fasterxml.jackson.core:jackson-databind@2.15.3 Cargo.lock: tauri-plugin-notification 2.8.1 android/build.gradle.kts",
    ]);
  });

  it("refuses a .crate whose SHA-256 is not the one Cargo.lock pins", async () => {
    const download = async (name: string, version: string) => (name === "tauri" ? crateOf({ [`tauri-${version}/mobile/android/build.gradle.kts`]: "" }) : CRATES[`${name}-${version}`]);
    await expect(tauriAndroidPackages(LOCK, download)).rejects.toThrow(/tauri 2\.12\.2.*SHA-256/);
  });
});

describe("What the APK resolves", () => {
  it("compares Maven versions as Gradle orders the ones our builds write", () => {
    expect(mavenNewer("2.18.12", "2.15.3")).toBeGreaterThan(0);
    expect(mavenNewer("1.10.1", "1.9.0")).toBeGreaterThan(0);
    expect(mavenNewer("1.13.0", "1.13.0-alpha01")).toBeGreaterThan(0);
    expect(mavenNewer("1.7.0", "1.7.0")).toBe(0);
  });

  it("is the highest version any of its modules asks for, from the module that asks for it", () => {
    const pkg = (name: string, version: string, lockfile: string, dev = false): Package => ({ ecosystem: "Maven", name, version, dev, lockfile });
    expect(
      apkPackages([
        pkg("com.google.android.material:material", "1.12.0", APK_BUILD),
        pkg("junit:junit", "4.13.2", APK_BUILD, true),
        pkg("com.google.android.material:material", "1.13.0", "Cargo.lock: tauri-plugin-dialog 2.8.4 android/build.gradle.kts"),
        pkg("com.google.android.material:material", "1.7.0", "Cargo.lock: tauri 2.12.2 mobile/android/build.gradle.kts"),
      ]),
    ).toEqual([
      pkg("com.google.android.material:material", "1.13.0", "Cargo.lock: tauri-plugin-dialog 2.8.4 android/build.gradle.kts"),
      pkg("junit:junit", "4.13.2", APK_BUILD, true),
    ]);
  });

  // jackson-databind and jackson-core 2.15.3 have advisories fixed in 2.18.11; jackson-core comes in through databind.
  it("links jackson past its advisories over what Tauri's Android library asks for", () => {
    const tauri = gradlePackages("tools/scripts/test/fixtures/tauri-android.build.gradle.kts.txt");
    const resolved: Package[] = apkPackages([...gradlePackages(APK_BUILD), ...tauri]);
    for (const name of ["com.fasterxml.jackson.core:jackson-databind", "com.fasterxml.jackson.core:jackson-core"]) {
      const at = resolved.find((p) => p.name === name);
      expect(at?.lockfile, name).toBe(APK_BUILD);
      expect(mavenNewer(at!.version, "2.18.11"), `${name} ${at?.version}`).toBeGreaterThanOrEqual(0);
    }
  });
});
