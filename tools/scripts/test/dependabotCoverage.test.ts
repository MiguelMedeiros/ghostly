import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * A folder with a lockfile (or a Dockerfile, or a Gradle build) of its own that .github/dependabot.yml does not list
 * gets no update pull request, and its advisories pile up unseen. This holds the file to the tree: every lockfile,
 * Dockerfile and Gradle build is under a `directory` of its ecosystem, and every `directory` it lists exists (a moved
 * folder is caught here).
 */
const root = resolve(import.meta.dirname, "../../..");

/** A Gradle build is its settings file's folder: Dependabot reads the subprojects (app/, buildSrc/) from there. */
const ECOSYSTEM: Record<string, string> = {
  "package-lock.json": "npm",
  "Cargo.lock": "cargo",
  Dockerfile: "docker",
  "settings.gradle": "gradle",
  "settings.gradle.kts": "gradle",
};
/** Folders made by an install or a build: no checkout has them. */
const MADE = new Set(["node_modules", "target", "dist", "build", "out"]);

/** Every lockfile, Dockerfile and Gradle build of the tree, as `<ecosystem> /<folder>`. */
function manifests(dir = root, folder = ""): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory()) return MADE.has(entry.name) || entry.name.startsWith(".") ? [] : manifests(join(dir, entry.name), `${folder}/${entry.name}`);
    return ECOSYSTEM[entry.name] ? [`${ECOSYSTEM[entry.name]} ${folder || "/"}`] : [];
  });
}

/**
 * The repository's own composite actions, as `github-actions /.github/actions/<name>`. `directory: /` reads only
 * .github/workflows and a root action.yml: an action in a folder of its own is read only when that folder is listed.
 */
function compositeActions(): string[] {
  const actions = join(root, ".github/actions");
  return readdirSync(actions, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && ["action.yml", "action.yaml"].some((file) => existsSync(join(actions, entry.name, file))))
    .map((entry) => `github-actions /.github/actions/${entry.name}`);
}

/** Every `<ecosystem> <directory>` the configuration lists. */
function watched(text: string): string[] {
  return text.split(/^ {2}- package-ecosystem: /m).slice(1).flatMap((block) => {
    const ecosystem = block.match(/^[\w-]+/)![0];
    const one = block.match(/^ {4}directory: (\S+)$/m)?.[1];
    const many = block.match(/^ {4}directories: \[(.+)\]$/m)?.[1].split(",").map((d) => d.trim());
    return [...(one ? [one] : []), ...(many ?? [])].map((directory) => `${ecosystem} ${directory}`);
  });
}

/** Every Node image a Dockerfile of the tree builds on, as `<file> node:<major>`. */
function nodeImages(dir = root, folder = ""): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory()) return MADE.has(entry.name) || entry.name.startsWith(".") ? [] : nodeImages(join(dir, entry.name), `${folder}/${entry.name}`);
    if (entry.name !== "Dockerfile") return [];
    return [...readFileSync(join(dir, entry.name), "utf8").matchAll(/^FROM node:(\d+)/gm)].map((from) => `${folder}/Dockerfile node:${from[1]}`);
  });
}

/**
 * Node's long-term lines: the even majors up to 26, and every major from 27 on (one release a year since then, each
 * long-term). 23 and 25 were supported for eight months.
 */
const longTerm = (major: number) => major >= 27 || major % 2 === 0;

/** The block of one npm folder, as written. */
const npmBlock = (text: string, directory: string) => text.split(/^ {2}- package-ecosystem: /m).find((block) => block.startsWith("npm\n") && block.includes(`\n    directory: ${directory}\n`)) ?? "";

describe("Dependabot's configuration", () => {
  const text = readFileSync(join(root, ".github/dependabot.yml"), "utf8");
  const config = watched(text);

  // hyperdht has four copies behind three lockfiles and a patch named by version (tools/patches): a group that moved
  // the root's alone left the sidecar and the relay behind and the patch misnamed. Its update is a pull request of
  // its own at the root, and no version update at all in the two other folders.
  it("offers hyperdht alone at the root, never in the weekly group, and nowhere else", () => {
    const group = npmBlock(text, "/").match(/^ {6}npm:\n((?: {8}.*\n)+)/m)?.[1] ?? "";
    expect(group).toMatch(/^ {8}patterns: \["\*"\]$/m);
    expect(group).toMatch(/^ {8}exclude-patterns: \[hyperdht\]$/m);
    for (const directory of ["/native/transports/hyperdht", "/infra/services/hyperdht-relay"])
      expect(npmBlock(text, directory)).toMatch(/^ {6}- dependency-name: hyperdht\n {8}update-types: \["version-update:semver-major", "version-update:semver-minor", "version-update:semver-patch"\]$/m);
  });

  it("reads both forms a block names its folders in", () => {
    const sample = [
      "updates:",
      "  - package-ecosystem: npm",
      "    directory: /",
      "    groups:",
      "      npm:",
      '        patterns: ["*"]',
      "  - package-ecosystem: docker",
      "    directories: [/apps/web, /apps/website]",
    ].join("\n");
    expect(watched(sample)).toEqual(["npm /", "docker /apps/web", "docker /apps/website"]);
  });

  it("watches every lockfile, Dockerfile and Gradle build in the repository", () => {
    expect(manifests().filter((m) => !config.includes(m))).toEqual([]);
  });

  it("watches every composite action of the repository", () => {
    expect(compositeActions().length).toBeGreaterThan(0);
    expect(compositeActions().filter((m) => !config.includes(m))).toEqual([]);
  });

  it("leaves a Node image on the major its Dockerfile names", () => {
    const docker = text.split(/^ {2}- package-ecosystem: /m).find((block) => block.startsWith("docker"))!;
    expect(docker).toMatch(/^ {4}ignore:\n {6}- dependency-name: node\n {8}update-types: \["version-update:semver-major"\]$/m);
  });

  it("builds every image on a long-term Node", () => {
    expect(nodeImages().length).toBeGreaterThan(0);
    expect(nodeImages().filter((image) => !longTerm(Number(image.split("node:")[1])))).toEqual([]);
  });

  it("lists only folders the repository has", () => {
    expect(config.filter((entry) => !existsSync(join(root, entry.split(" ")[1])))).toEqual([]);
  });
});
