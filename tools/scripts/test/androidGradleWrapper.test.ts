import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
// covers: android.app.boot

/**
 * Every Android build (CI's and `tauri android` on a developer's machine) runs ./gradlew, which runs the committed
 * gradle-wrapper.jar, a binary a diff does not show. The jar must be the one Gradle publishes for the version the
 * wrapper names, and the distribution it downloads must be pinned by its checksum.
 *
 * To bump Gradle: run `./gradlew wrapper --gradle-version <ver> --distribution-type bin` in apps/desktop/gen/android,
 * then set the three values below from Gradle's own files (also listed at https://gradle.org/release-checksums/):
 *   https://services.gradle.org/distributions/gradle-<ver>-wrapper.jar.sha256
 *   https://services.gradle.org/distributions/gradle-<ver>-bin.zip.sha256
 * and put the second one in gradle-wrapper.properties as distributionSha256Sum.
 */
const GRADLE = "9.9.4";
const WRAPPER_JAR_SHA256 = "621008afc4f5d59357fcf06ffa644dd5aade5e091bdc363742710445f73cdaf8";
const DISTRIBUTION_SHA256 = "b2e9488498a2495d12f499d55c9a16fc48b1961ef051d384e13276e333de9f9b";

const WRAPPER = join(import.meta.dirname, "../../../apps/desktop/gen/android/gradle/wrapper");
const properties = () =>
  Object.fromEntries(
    readFileSync(join(WRAPPER, "gradle-wrapper.properties"), "utf8")
      .split("\n")
      .filter((line) => line.includes("=") && !line.startsWith("#"))
      .map((line) => [line.slice(0, line.indexOf("=")).trim(), line.slice(line.indexOf("=") + 1).trim().replaceAll("\\", "")]),
  );

it("runs the wrapper jar Gradle publishes for the version it names", () => {
  const jar = createHash("sha256").update(readFileSync(join(WRAPPER, "gradle-wrapper.jar"))).digest("hex");
  expect(jar).toBe(WRAPPER_JAR_SHA256);
});

it("downloads that version's distribution from Gradle, pinned by its checksum", () => {
  const { distributionUrl, distributionSha256Sum } = properties();
  expect(distributionUrl).toBe(`https://services.gradle.org/distributions/gradle-${GRADLE}-bin.zip`);
  expect(distributionSha256Sum).toBe(DISTRIBUTION_SHA256);
});

it("waits out a slow services.gradle.org and tries again, instead of failing the build at its first 10 s", () => {
  // The wrapper's defaults are a 10 s timeout and one attempt: a slow minute there failed CI's APK builds, merge train
  // batches included. The wrapper reads these three from its properties (WrapperConfiguration).
  const { networkTimeout, retries, retryBackOffMs } = properties();
  expect(Number(networkTimeout)).toBeGreaterThanOrEqual(60_000);
  expect(Number(retries)).toBeGreaterThanOrEqual(3);
  expect(Number(retryBackOffMs)).toBeGreaterThanOrEqual(5_000);
});
