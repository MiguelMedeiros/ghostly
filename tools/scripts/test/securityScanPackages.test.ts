import { describe, expect, it } from "vitest";
import { gradlePackages, npmPackages, packagesOf } from "../security-scan.mjs";

/**
 * The scan asks OSV about each package by its name and version. An npm alias (`"old-lodash": "npm:lodash@4.17.15"`)
 * sits at `node_modules/old-lodash` and names the real package in the entry: asked about `old-lodash`, OSV knows
 * nothing, and an advisory on lodash 4.17.15 never reaches the workflow.
 */
describe("The dependency scan's npm packages", () => {
  const packages = npmPackages("tools/scripts/test/fixtures/alias-lock.json");

  it("names an aliased package by the package it installs, not by its alias", () => {
    expect(packages.map((p: { name: string; version: string }) => `${p.name}@${p.version}`).sort()).toEqual(["@other/real@2.0.0", "lodash@4.17.15", "lodash@4.17.20"]);
  });

  it("keeps each entry's lockfile and whether it is a dev dependency", () => {
    expect(packages.find((p: { name: string }) => p.name === "@other/real")).toMatchObject({ ecosystem: "npm", dev: true, lockfile: "tools/scripts/test/fixtures/alias-lock.json" });
  });
});

/**
 * The Android app's Gradle build has no lockfile: its Maven coordinates are written out in its build files, and OSV
 * knows a Maven package as `group:artifact`. Asked about nothing, the scan stays green over an advisory on any of them.
 */
describe("The dependency scan's Maven packages", () => {
  const file = "tools/scripts/test/fixtures/build.gradle.kts.txt";
  const packages = gradlePackages(file);
  const ids = packages.map((p: { name: string; version: string }) => `${p.name}@${p.version}`);

  it("reads each coordinate the build file writes out, once, named group:artifact", () => {
    expect(ids).toEqual([
      "com.android.tools.build:gradle@9.3.1",
      "org.jetbrains.kotlin:kotlin-gradle-plugin@2.2.10",
      "androidx.webkit:webkit@1.14.0",
      "com.example:packed@1.0.0",
      "junit:junit@4.13.2",
      "androidx.test.espresso:espresso-core@3.5.0",
    ]);
  });

  it("marks what only the tests build with as a dev dependency, and keeps the file", () => {
    const dev = packages.filter((p: { dev: boolean }) => p.dev).map((p: { name: string }) => p.name);
    expect(dev).toEqual(["junit:junit", "androidx.test.espresso:espresso-core"]);
    expect(packages.every((p: { ecosystem: string; lockfile: string }) => p.ecosystem === "Maven" && p.lockfile === file)).toBe(true);
  });

  it("is the reader the scan picks for a Maven entry", () => {
    expect(packagesOf({ ecosystem: "Maven", file })).toEqual(packages);
  });
});
