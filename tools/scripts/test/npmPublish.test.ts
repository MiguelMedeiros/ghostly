import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { versionedJson } from "../bump-version.mjs";
// covers: headless.package

const root = resolve(import.meta.dirname, "../../..");
const read = (file: string) => readFileSync(resolve(root, file), "utf8");
const json = (file: string) => JSON.parse(read(file));

describe("the CLI on npm", () => {
  const cli = json("packages/cli/package.json");

  it("is a public package in the maintainer's npm organization", () => {
    expect(cli.name).toBe("@ghostlytools/cli");
    // A scoped package is private on npm unless it says otherwise.
    expect(cli.publishConfig).toEqual({ access: "public" });
    expect(cli.private).toBeUndefined();
    expect(cli.bin).toEqual({ ghostly: "./dist/ghostly.mjs" });
  });

  it("names this repository, which npm checks against the provenance of every publish", () => {
    expect(cli.repository).toEqual({ type: "git", url: "git+https://github.com/MiguelMedeiros/ghostly.git", directory: "packages/cli" });
  });

  it("moves with every release: bump-version sets its version with the others", () => {
    expect(versionedJson(root)).toContain("packages/cli/package.json");
    expect(cli.version).toBe(json("package.json").version);
  });

  it("is published by one workflow, from a published release, with a short-lived OIDC token", () => {
    const workflow = read(".github/workflows/npm-publish.yml");
    expect(workflow).toMatch(/^ {2}release:\n {4}types: \[published\]$/m);
    expect(workflow).toMatch(/^ {6}id-token: write$/m);
    expect(workflow).toContain('npm publish "$RUNNER_TEMP/cli/ghostlytools-cli-$VERSION.tgz" --provenance --access public --ignore-scripts');
    // A tag that does not match the package's version never reaches npm.
    expect(workflow).toContain('"v$version" != "$TAG"');
  });

  it("authenticates with OIDC only: no npm token, in the workflow or the release docs", () => {
    const workflow = read(".github/workflows/npm-publish.yml");
    // Only the distributable Breez client key, scoped to the build step. Publishing still uses OIDC alone.
    const clientKey = "          VITE_BREEZ_API_KEY: ${{ secrets.VITE_BREEZ_API_KEY }}";
    expect(workflow).toContain(clientKey + "\n        run: npm run build -w @ghostlytools/cli");
    expect(workflow.replace(clientKey, "")).not.toMatch(/NPM_TOKEN|NODE_AUTH_TOKEN|secrets\./);
    expect(read("docs/RELEASING.md")).not.toContain("NPM_TOKEN");
    expect(read("docs/RELEASING.md")).toContain("disallow tokens");
  });
});

/** The workflow's jobs by id, each its own text without comments (a comment above a job sits at the end of the one before). */
function jobs(): Record<string, string> {
  const workflow = read(".github/workflows/npm-publish.yml");
  const body = workflow.slice(workflow.indexOf("\njobs:\n") + 7);
  const out: Record<string, string> = {};
  for (const part of body.split(/^(?= {2}[a-z][a-z-]*:$)/m)) {
    const id = /^ {2}([a-z][a-z-]*):$/m.exec(part)?.[1];
    if (id) out[id] = part.replace(/^ *#.*\n/gm, "");
  }
  return out;
}

describe("npm-publish.yml's tokens", () => {
  const all = jobs();

  it("only the two publish jobs can ask for one, and both run in the npm environment their Trusted Publishers name", () => {
    expect(Object.keys(all).sort()).toEqual(["build-cli", "check-cli", "check-sdk", "publish", "publish-sdk", "verify-sdk"]);
    const withToken = Object.keys(all).filter((id) => /id-token: write/.test(all[id]!)).sort();
    expect(withToken).toEqual(["publish", "publish-sdk"]);
    for (const id of withToken) expect(all[id], id).toMatch(/^ {4}environment: npm$/m);
    expect(read("docs/RELEASING.md")).toContain("environment `npm`");
  });

  it("never checks out, installs, builds or runs a script where a token is: a dependency's install script or build tool could ask for one", () => {
    const withToken = Object.keys(all).filter((id) => /id-token: write/.test(all[id]!));
    for (const id of withToken) {
      for (const step of ["actions/checkout@", "npm ci", "npm install", "npm run", "npm pack", "npx "]) expect(all[id], `${id}: ${step}`).not.toContain(step);
      expect(all[id], id).not.toMatch(/^ +cache:/m);
      expect(all[id], id).not.toMatch(/npm publish (?!.*--ignore-scripts)/);
    }
  });

  it("publishes the CLI tarball build-cli packed from the tag, with no token there", () => {
    const build = all["build-cli"]!;
    expect(build).not.toContain("id-token");
    expect(build).not.toMatch(/^ {4}environment:/m);
    expect(build).toContain("npm ci");
    expect(build).toContain("npm run build -w @ghostlytools/cli");
    expect(build).toContain('npm pack --workspace @ghostlytools/cli --pack-destination "$RUNNER_TEMP/cli"');
    expect(build).toContain("actions/upload-artifact@");
    const publish = all["publish"]!;
    expect(publish).toMatch(/needs: build-cli/);
    expect(publish).toContain("actions/download-artifact@");
    expect(publish).toContain('p.name === "@ghostlytools/cli" && p.version === process.env.VERSION');
    expect(publish).toContain('npm publish "$RUNNER_TEMP/cli/ghostlytools-cli-$VERSION.tgz" --provenance --access public --ignore-scripts');
    expect(all["check-cli"]).toMatch(/needs: \[build-cli, publish\]/);
  });

  it("only main or a v* tag gets into the npm environment: npm's Trusted Publisher does not look at the ref", () => {
    const ref = "github.ref == 'refs/heads/main' || startsWith(github.ref, 'refs/tags/v')";
    for (const id of ["publish", "publish-sdk"]) {
      const cond = /^ {4}if: (.+)$/m.exec(all[id]!)?.[1] ?? "";
      expect(cond === ref || cond.startsWith(`(${ref}) && `), `${id}: ${cond}`).toBe(true);
    }
    // The default branch is not main, so a dispatch by hand names main.
    const releasing = read("docs/RELEASING.md");
    expect(releasing).toContain("gh workflow run npm-publish.yml --ref main -f tag=");
    expect(releasing).not.toMatch(/gh workflow run npm-publish\.yml -f/);
    // A branch's own copy of the workflow drops the check above; the environment's rule is what holds.
    expect(releasing).toContain("Settings → Environments → `npm` → Deployment branches and tags");
    expect(releasing).toContain("the branch `main` and the tag pattern `v*`");
  });

  it("publishes the SDK tarball verify-sdk checked, with no install, build or script where the token is", () => {
    expect(all["verify-sdk"]).toContain("npm run test:sdk-example");
    expect(all["verify-sdk"]).toContain("actions/upload-artifact@");
    const publish = all["publish-sdk"]!;
    expect(publish).toMatch(/needs: verify-sdk/);
    expect(publish).toContain("actions/download-artifact@");
    expect(publish).toContain('npm publish "$RUNNER_TEMP/sdk/ghostlytools-sdk-$VERSION.tgz" --provenance --access public --ignore-scripts');
    for (const step of ["actions/checkout@", "npm ci", "npm install", "npm run"]) expect(publish, step).not.toContain(step);
    expect(publish).not.toMatch(/^ +cache:/m);
    // The checks that install from npm run where no token is.
    expect(all["check-sdk"]).toContain('npm install --no-audit --no-fund --prefer-online "@ghostlytools/sdk@$VERSION"');
    expect(all["check-cli"]).toContain('npm install --no-audit --no-fund --prefer-online "@ghostlytools/cli@$VERSION"');
  });
});

describe("npm-publish.yml's install checks", () => {
  const all = jobs();

  /**
   * A check's wait for npm, its step's own script up to the end of the install loop, run with a fake `sleep` that only
   * adds up the seconds asked for and a fake `npm` whose install finds the version once `servedAfter` of them passed.
   */
  const wait = (id: string, servedAfter: number) => {
    const script = all[id]!.match(/^ {8}run: \|\n((?: {10}.*\n)+)/m)![1].replace(/^ {10}/gm, "");
    const loop = script.slice(0, script.indexOf("\ndone\n") + 6);
    const bin = mkdtempSync(join(tmpdir(), "npm-check-"));
    writeFileSync(join(bin, "sleep"), `#!/bin/sh\necho "$1" >> "${bin}/slept"\n`, { mode: 0o755 });
    writeFileSync(
      join(bin, "npm"),
      [
        "#!/bin/sh",
        '[ "$1" = install ] || exit 0',
        `slept=$(awk '{ s += $1 } END { print s + 0 }' "${bin}/slept" 2>/dev/null || echo 0)`,
        `[ "$slept" -ge ${servedAfter} ] && exit 0`,
        'echo "npm error notarget No matching version found for $5." >&2',
        "exit 1",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const run = spawnSync("bash", ["-e", "-c", loop], { env: { PATH: `${bin}:${process.env.PATH}`, VERSION: "1.17.2" }, encoding: "utf8" });
    const slept = readFileSync(join(bin, "slept"), "utf8").trim().split("\n").reduce((s, n) => s + Number(n), 0);
    rmSync(bin, { recursive: true });
    return { status: run.status, out: run.stdout, slept };
  };
  const minutes = (id: string) => Number(/^ {4}timeout-minutes: (\d+)$/m.exec(all[id]!)?.[1] ?? 360);

  // npm processes a new version before it serves it: from the publish job's end to the version's time on npm, the CLI
  // took 308-793 s over v1.11.1-v1.17.3 (793 s on v1.17.2), the SDK 155-386 s. With ~4 minutes the CLI check was red on
  // every one of those releases until someone re-ran it.
  it.each(["check-cli", "check-sdk"])("%s waits as long as npm took to serve a release", (id) => {
    const { status } = wait(id, 800);
    expect(status).toBe(0);
  });

  it.each(["check-cli", "check-sdk"])("%s fails, named, when npm never serves it, well inside the job's time", (id) => {
    const { status, out, slept } = wait(id, 1e9);
    expect(status).not.toBe(0);
    expect(out).toContain(`::error::@ghostlytools/${id === "check-cli" ? "cli" : "sdk"}@1.17.2 does not install from npm`);
    expect(slept).toBeGreaterThanOrEqual(1000);
    expect(slept + 5 * 60).toBeLessThanOrEqual(minutes(id) * 60);
  });
});
