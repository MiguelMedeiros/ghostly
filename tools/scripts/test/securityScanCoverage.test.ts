import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { LOCKFILES, NOT_SHIPPED, packagesOf } from "../security-scan.mjs";

/**
 * The Security workflow is green when no lockfile the scan reads holds a known advisory, and a security patch release
 * is cut on that. A lockfile the scan does not read is a part of the product nobody is told about: the Desktop's
 * HyperDHT sidecar, the relay for browsers and Iroh for browsers each ship from a lockfile of their own, and the scan
 * read the root's two and the site's only. This holds its list to the tree: every lockfile is scanned, or named as
 * not shipped with the reason.
 */
const root = resolve(import.meta.dirname, "../../..");

const ECOSYSTEM: Record<string, string> = { "package-lock.json": "npm", "Cargo.lock": "crates.io" };
/** Folders made by an install or a build: no checkout has them. */
const MADE = new Set(["node_modules", "target", "dist", "build", "out"]);

/** Every lockfile of the tree, as `<ecosystem> <path>`. */
function lockfiles(dir = root, folder = ""): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory()) return MADE.has(entry.name) || entry.name.startsWith(".") ? [] : lockfiles(join(dir, entry.name), `${folder}${entry.name}/`);
    return ECOSYSTEM[entry.name] ? [`${ECOSYSTEM[entry.name]} ${folder}${entry.name}`] : [];
  });
}

/** Every Dockerfile of the tree, as a path from the root. */
function dockerfiles(dir = root, folder = ""): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory()) return MADE.has(entry.name) || entry.name.startsWith(".") ? [] : dockerfiles(join(dir, entry.name), `${folder}${entry.name}/`);
    return entry.name === "Dockerfile" ? [`${folder}${entry.name}`] : [];
  });
}

/** Every Gradle build or settings file of the tree, as a path from the root. */
function gradleFiles(dir = root, folder = ""): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory()) return MADE.has(entry.name) || entry.name.startsWith(".") ? [] : gradleFiles(join(dir, entry.name), `${folder}${entry.name}/`);
    return /\.gradle(\.kts)?$/.test(entry.name) ? [`${folder}${entry.name}`] : [];
  });
}

/** A Maven coordinate written out in a build file, `"group:artifact:version"`, with or without an `@aar`. */
const COORDINATE = /"[\w.-]+:[\w.-]+:[\w.+-]+(@\w+)?"/;

describe("The dependency scan's lockfiles", () => {
  const scanned: string[] = LOCKFILES.map((l: { ecosystem: string; file: string }) => `${l.ecosystem} ${l.file}`);
  const left: string[] = Object.keys(NOT_SHIPPED);

  it("reads every lockfile of the repository, or names it as not shipped", () => {
    expect(lockfiles().filter((l) => !scanned.includes(l) && !left.includes(l.split(" ")[1]))).toEqual([]);
  });

  it("reads what ships outside the root: the HyperDHT sidecar, the HyperDHT relay and Iroh for browsers", () => {
    expect(scanned).toContain("npm native/transports/hyperdht/package-lock.json");
    expect(scanned).toContain("npm infra/services/hyperdht-relay/package-lock.json");
    expect(scanned).toContain("crates.io native/transports/iroh-web/Cargo.lock");
  });

  it("leaves out only test infrastructure, each with why", () => {
    expect(left).toEqual(["e2e/infra/atproto/package-lock.json", "e2e/infra/sfu-token/package-lock.json"]);
    for (const why of Object.values(NOT_SHIPPED)) expect(why).toMatch(/\S/);
    expect(left.filter((file) => scanned.some((s) => s.endsWith(` ${file}`)))).toEqual([]);
  });

  // The Android app's Gradle build has no lockfile: AGP, the Kotlin Gradle plugin and the androidx libraries the app
  // ships are named only in its build files, and a scan of lockfiles alone never asks OSV about them.
  it("reads every Gradle build file that names a Maven coordinate", () => {
    const named = gradleFiles().filter((file) => COORDINATE.test(readFileSync(join(root, file), "utf8")));
    expect(named.length).toBeGreaterThan(0);
    expect(named.filter((file) => !scanned.includes(`Maven ${file}`))).toEqual([]);
  });

  it("asks about the Android build's plugins and the libraries the app ships", () => {
    const maven = LOCKFILES.filter((l: { ecosystem: string }) => l.ecosystem === "Maven").flatMap(packagesOf);
    const names = maven.map((p: { name: string }) => p.name);
    for (const name of [
      "com.android.tools.build:gradle",
      "org.jetbrains.kotlin:kotlin-gradle-plugin",
      "androidx.webkit:webkit",
      "androidx.appcompat:appcompat",
      "androidx.activity:activity-ktx",
      "androidx.lifecycle:lifecycle-process",
      "com.google.android.material:material",
    ]) {
      expect(names).toContain(name);
    }
    for (const p of maven) expect(p.version, p.name).toMatch(/^\d[\w.+-]*$/);
  });

  it("lists only lockfiles the repository has", () => {
    expect([...LOCKFILES.map((l: { file: string }) => l.file), ...left].filter((file) => !existsSync(join(root, file)))).toEqual([]);
  });

  // An image that runs `npm install` with no lockfile resolves its packages afresh at every build, with no integrity
  // pinned: neither this scan nor Dependabot ever sees them. npm ci refuses to run without one.
  it("has every image install its npm packages from a lockfile, with npm ci", () => {
    const images = dockerfiles().map((file) => ({ file, text: readFileSync(join(root, file), "utf8") }));
    expect(images.filter(({ text }) => /\bnpm ci\b/.test(text)).length).toBeGreaterThan(3);
    expect(images.filter(({ text }) => /\bnpm (install|i|add)\b/.test(text)).map(({ file }) => file)).toEqual([]);
  });
});
