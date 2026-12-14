import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { codeFiles as repoCode, knownFiles, workspacePackages } from "../affected/files.mjs";
import { braceAlternatives, bundleReaches, checkPaths, featureGrep, globToRegExp, integrationReached, namedPaths, packageImports, parseUnitGroup, plan, specsImporting, testsReaching, testsReading, throughCoreBarrel, TYPECHECK_WHOLE, TYPECHECKS, UNIT_ALONE, UNIT_HALVED, UNIT_HALVED_FROM, UNIT_PROJECTS, UNIT_START_SECONDS, unitEstimate, unitGroupOf, unitLoads, unitPartsOf, withoutTypeImports, workspaceExports } from "../affected/select.mjs";
import { shardByTime, TimedShards } from "../../vitest.shards.ts";

// A small repository: a few features, a paths map, specs tagged with them, and core modules behind a barrel.
const inventory = {
  features: [
    { id: "app.home" },
    { id: "payments.chat.send" },
    { id: "payments.chat.request" },
    { id: "payments.cashu.melt" },
    { id: "groups.create" },
    { id: "proofs.ssh.verify" },
    { id: "calls.video" },
  ],
  paths: {
    "apps/ui/src/components/PaymentComposer.tsx": ["payments.chat.*"],
    "apps/ui/src/components/Group*.tsx": ["groups.*"],
    "apps/ui/src/App.tsx": ["*"],
    "packages/core/src/sshsig.ts": ["proofs.ssh.*"],
    "packages/core/src/index.ts": ["*"],
    "apps/ui/src/components/CallOverlay.tsx": ["calls.video"],
    "{docs/**,**/*.md}": [],
    "apps/desktop/**": [],
  },
};

const e2eFiles: Record<string, string> = {
  "e2e/support/paired.ts": `import { test } from "./fixtures";\nexport const pair = 1;`,
  "e2e/support/fixtures.ts": `export const test = 1;`,
  "e2e/support/mint.ts": `export const mint = 1;`,
  "e2e/web/chat-payments.spec.ts": `import { pair } from "../support/paired";\ntest("pays", { tag: ["@feature:payments.chat.send", "@feature:payments.chat.request"] }, () => {});`,
  "e2e/web/wallet-cashu.spec.ts": `import { mint } from "../support/mint";\ntest.describe("cashu", { tag: "@feature:payments.cashu.melt" }, () => {});`,
  "e2e/web/groups.spec.ts": `import { pair } from "../support/paired.ts";\ntest("g", { tag: ["@feature:groups.create"] }, () => {});`,
  "e2e/web/home.spec.ts": `test("h", { tag: ["@feature:app.home"] }, () => {});`,
  "e2e/extension/ssh.spec.ts": `test("s", { tag: ["@feature:proofs.ssh.verify", "@client:extension"] }, () => {});`,
  "e2e/desktop/smoke.spec.ts": `test("d", { tag: ["@feature:app.home"] }, () => {});`,
  "e2e/matrix/matrix.spec.ts": `import { pair } from "../support/paired";
test("m", { tag: ["@feature:payments.chat.send"] }, () => {});`,
};

const changed = (...paths: string[]) => paths.map((p) => ({ path: p, exists: !p.startsWith("-") })).map((c) => ({ ...c, path: c.path.replace(/^-/, "") }));
const byName = <T extends { name: string }>(xs: T[]) => Object.fromEntries(xs.map((x) => [x.name, x]));

describe("globs", () => {
  it("reads *, ** and {a,b}", () => {
    expect(globToRegExp("src/*.ts").test("src/a.ts")).toBe(true);
    expect(globToRegExp("src/*.ts").test("src/x/a.ts")).toBe(false);
    expect(globToRegExp("src/**/*.ts").test("src/a.ts")).toBe(true);
    expect(globToRegExp("src/**/*.ts").test("src/x/y/a.ts")).toBe(true);
    expect(globToRegExp("src/**").test("src/x/y/a.ts")).toBe(true);
    expect(globToRegExp("src/*Wallet*.tsx").test("src/ArkWalletPanel.tsx")).toBe(true);
    expect(globToRegExp("{docs/**,**/*.md}").test("docs/TESTING.md")).toBe(true);
    expect(globToRegExp("{docs/**,**/*.md}").test("e2e/README.md")).toBe(true);
    expect(globToRegExp("{docs/**,**/*.md}").test("e2e/README.mdx")).toBe(false);
    expect(globToRegExp("a.b").test("axb")).toBe(false);
  });

  it("builds a --grep that matches a feature tag and not a longer id", () => {
    const re = new RegExp(featureGrep(["payments.chat.send"]));
    expect(re.test("pays @feature:payments.chat.send @gated")).toBe(true);
    expect(re.test("pays @feature:payments.chat.send")).toBe(true);
    expect(re.test("pays @feature:payments.chat.send-all")).toBe(false);
    expect(re.test("pays @feature:payments.chat.sender")).toBe(false);
    expect(re.test("pays @feature:payments.chat.send.x")).toBe(false);
  });
});

describe("a UI-only change", () => {
  const p = plan({ changed: changed("apps/ui/src/components/PaymentComposer.tsx"), inventory, e2eFiles });

  it("runs vitest related where the UI is imported, and nowhere else", () => {
    const unit = byName(p.unit);
    expect(unit.ui.mode).toBe("related");
    expect(unit.ui.files).toEqual(["apps/ui/src/components/PaymentComposer.tsx"]);
    expect(unit.extension.mode).toBe("related");
    for (const name of ["core", "browser", "sdk", "matrix"]) expect(unit[name].mode).toBe("skip");
    // Of the scripts, only the one that checks the UI's imports are declared.
    expect(unit.scripts.files).toEqual(["tools/scripts/test/workspaceDepsDeclared.test.ts"]);
  });

  it("lints the file and typechecks what compiles apps/ui/src/, not the packages under it", () => {
    expect(p.lint).toMatchObject({ mode: "files", files: ["apps/ui/src/components/PaymentComposer.tsx"] });
    const tc = byName(p.typecheck);
    for (const name of ["ui (root tsconfig)", "extension", "extension tests", "web"]) expect(tc[name].mode).toBe("run");
    for (const name of ["core", "browser", "sdk", "e2e"]) expect(tc[name].mode).toBe("skip");
    expect(p.rust.every((r) => r.mode === "skip")).toBe(true);
  });

  it("runs the e2e tests tagged with the features the paths map names", () => {
    expect(p.e2e.mode).toBe("select");
    expect(p.e2e.features).toEqual(["payments.chat.request", "payments.chat.send"]);
    expect(p.e2e.taggedSpecs).toEqual(["e2e/web/chat-payments.spec.ts"]);
    expect(p.e2e.wholeSpecs).toEqual([]);
    expect(new RegExp(p.e2e.grep!).test("x @feature:payments.chat.send")).toBe(true);
    expect(new RegExp(p.e2e.grep!).test("x @feature:payments.cashu.melt")).toBe(false);
  });
});

describe("a core change", () => {
  const codeFiles: Record<string, string> = {
    "packages/core/src/index.ts": `export * from "./bytes";\nexport * from "./sshsig";\nexport * from "./groupSession";\nexport { DhtDelivery, type DeliveryMode } from "./dhtDelivery";`,
    "packages/core/src/bytes.ts": `export function hex() {}\nexport const B = 1;`,
    "packages/core/src/sshsig.ts": `import { hex } from "./bytes";\nexport function verifySshSig() {}\nexport type SshSig = {};`,
    "packages/core/src/groupSession.ts": `import { verifySshSig } from "./sshsig";\nexport class GroupSession {}`,
    "packages/core/src/dhtDelivery.ts": `export class DhtDelivery {}\nexport type DeliveryMode = "a";`,
    "packages/core/test/sshsig.test.ts": `import { verifySshSig } from "../src/sshsig";`,
    "packages/core/test/barrel.test.ts": `import {\n  GroupSession,\n  hex,\n} from "../src";`,
    "packages/core/test/bytes.test.ts": `import { hex } from "../src/bytes";`,
    "packages/browser/src/proofs/ssh.ts": `import { verifySshSig, hex } from "@ghostly/core";`,
    "packages/browser/src/engine/groups.ts": `import { GroupSession as S } from '@ghostly/core';`,
    "packages/browser/src/shared/types.ts": `import type { GroupSession } from "@ghostly/core";\nexport type T = import("@ghostly/core").SshSig;`,
    "packages/browser/src/engine/dht.ts": `import { DhtDelivery, type SshSig } from "@ghostly/core";`,
    "packages/browser/src/platform/crypto.ts": `import * as core from "@ghostly/core";`,
    "packages/browser/test/paymentMock.test.ts": `const { X } = await import("@ghostly/core");`,
    "packages/browser/test/typesOnly.test.ts": `type C = typeof import("@ghostly/core");`,
    "packages/sdk/src/core.ts": `export * from "@ghostly/core";`,
    "apps/ui/src/components/GroupMembersDialog.tsx": `import { GroupSession } from "@ghostly/core";`,
  };

  it("follows the barrel to the importers of the changed module's names, and core modules importing it", () => {
    expect(throughCoreBarrel(["packages/core/src/sshsig.ts"], codeFiles)).toEqual([
      "apps/ui/src/components/GroupMembersDialog.tsx",
      "packages/browser/src/engine/groups.ts", // GroupSession: groupSession.ts imports sshsig.ts
      "packages/browser/src/platform/crypto.ts", // import * as core
      "packages/browser/src/proofs/ssh.ts",
      "packages/browser/test/paymentMock.test.ts", // await import(): may use anything
      "packages/core/test/barrel.test.ts", // GroupSession through "../src"
      "packages/core/test/sshsig.test.ts",
      "packages/sdk/src/core.ts", // export *
    ]);
  });

  it("leaves out type-only importers and importers of other modules", () => {
    const got = throughCoreBarrel(["packages/core/src/dhtDelivery.ts"], codeFiles);
    expect(got).toContain("packages/browser/src/engine/dht.ts");
    expect(got).not.toContain("packages/browser/src/shared/types.ts");
    expect(got).not.toContain("packages/browser/test/typesOnly.test.ts");
    expect(got).not.toContain("packages/browser/src/proofs/ssh.ts");
  });

  it("follows an import of a core subpath (@ghostly/core/miniApp) to that module only", () => {
    const files = {
      "packages/core/src/miniApp.ts": `export const MINI_APP_LIMITS = {};`,
      "packages/core/src/index.ts": `export * from "./sshsig";`,
      "apps/mini/chess/test/mockBroker.ts": `import { MINI_APP_LIMITS, type MiniAppApi } from "@ghostly/core/miniApp";`,
      "apps/mini/chess/src/game.ts": `import type { MiniAppApi } from "@ghostly/core/miniApp";`,
      "apps/mini/chess/src/other.ts": `import { x } from "@ghostly/core/other";`,
    };
    expect(throughCoreBarrel(["packages/core/src/miniApp.ts"], files)).toEqual(["apps/mini/chess/test/mockBroker.ts"]);
  });

  it("hands each project the importers under it instead of the core module", () => {
    const p = plan({ changed: changed("packages/core/src/sshsig.ts"), inventory, e2eFiles, codeFiles });
    const unit = byName(p.unit);
    expect(unit.core.files).toEqual(["packages/core/test/barrel.test.ts", "packages/core/test/sshsig.test.ts"]);
    expect(unit.browser.files).toEqual(["packages/browser/src/engine/groups.ts", "packages/browser/src/platform/crypto.ts", "packages/browser/src/proofs/ssh.ts", "packages/browser/test/paymentMock.test.ts"]);
    expect(unit.ui.files).toContain("apps/ui/src/components/GroupMembersDialog.tsx");
    expect(unit.sdk.files).toContain("packages/sdk/src/core.ts");
    expect(Object.values(unit).flatMap((u) => u.files ?? [])).not.toContain("packages/core/src/sshsig.ts");
    // Every package that imports core is typechecked: an API change breaks the importers, not core.
    expect(p.typecheck.every((t) => t.mode === "run")).toBe(true);
    expect(p.e2e).toMatchObject({ mode: "select", features: ["proofs.ssh.verify"], taggedSpecs: ["e2e/extension/ssh.spec.ts"] });
  });

  it("without the sources it passes the core module to vitest as it is", () => {
    const p = plan({ changed: changed("packages/core/src/sshsig.ts"), inventory, e2eFiles });
    expect(byName(p.unit).browser.files).toEqual(["packages/core/src/sshsig.ts"]);
  });
});

describe("tests that import across workspaces", () => {
  // packages/browser/test/chatConnection.test.ts imports the app's component by relative path: apps/ui/src/ is not among
  // the browser project's sources, so a change to it used to skip these tests (CI caught the break in #287).
  const codeFiles: Record<string, string> = {
    "apps/ui/src/components/ChatConnection.tsx": `import { useI18n } from "../contexts/I18nContext";\nimport { icon } from "./icons/index.js";`,
    "apps/ui/src/components/icons/index.ts": `export const icon = 1;`,
    "apps/ui/src/contexts/I18nContext.tsx": `import en from "../i18n/en.json";`,
    "apps/ui/src/components/Other.tsx": `export const other = 1;`,
    "packages/browser/test/chatConnection.test.ts": `import { ChatConnection } from "../../../apps/ui/src/components/ChatConnection";\nimport { I18nProvider } from "../../../apps/ui/src/contexts/I18nContext";`,
    "packages/browser/test/storage.test.ts": `import { save } from "../../../apps/ui/src/lib/storage";`,
    "packages/browser/test/helpers/fake.ts": `export const fake = 1;`,
    "e2e/matrix/blocks.ts": `import { fake } from "../../packages/browser/test/helpers/fake";`,
    "e2e/matrix/table.test.ts": `import { rows } from "./matrix";`,
    "e2e/matrix/rails.test.ts": `import { blocks } from "./blocks.ts";`,
  };

  it("a change to apps/ui/src/components/ChatConnection.tsx runs packages/browser/test/chatConnection.test.ts", () => {
    const p = plan({ changed: changed("apps/ui/src/components/ChatConnection.tsx"), inventory, e2eFiles, codeFiles });
    const unit = byName(p.unit);
    expect(unit.browser).toMatchObject({ mode: "related", files: ["packages/browser/test/chatConnection.test.ts"] });
    expect(unit.browser.reason).toContain("1 test file(s) importing the change by relative path");
    // Projects whose sources hold apps/ui/src/ still get the changed file itself.
    expect(unit.ui.files).toEqual(["apps/ui/src/components/ChatConnection.tsx"]);
    expect(unit.core.mode).toBe("skip");
    expect(unit.matrix.mode).toBe("skip");
  });

  it("follows the imports through other files, index files, .js specifiers and non-code files", () => {
    for (const file of ["apps/ui/src/contexts/I18nContext.tsx", "apps/ui/src/components/icons/index.ts", "apps/ui/src/i18n/en.json", "-apps/ui/src/components/icons/index.ts"]) {
      const p = plan({ changed: changed(file), inventory, e2eFiles, codeFiles });
      expect(byName(p.unit).browser.files, file).toEqual(["packages/browser/test/chatConnection.test.ts"]);
    }
    expect(byName(plan({ changed: changed("apps/ui/src/components/Other.tsx"), inventory, e2eFiles, codeFiles }).unit).browser.mode).toBe("skip");
  });

  it("reaches another project's tests through its helpers", () => {
    const p = plan({ changed: changed("packages/browser/test/helpers/fake.ts"), inventory, e2eFiles, codeFiles });
    expect(byName(p.unit).matrix.files).toEqual(["e2e/matrix/rails.test.ts"]);
  });

  it("a file renamed or deleted inside a project's sources runs the tests that still import the old path", () => {
    // test-affected.mjs diffs with --no-renames: a rename is the old path (deleted) and the new one. vitest is given
    // only files that exist, so the tests importing the old path were never selected and failed first in the batch.
    const files: Record<string, string> = {
      "tools/scripts/tarball.mjs": `export function tarGz() {}`,
      "tools/scripts/prepare-translation-runtime.mjs": `import { tarGz } from "./tarball.mjs";`,
      "tools/scripts/test/tarGz.test.ts": `import { tarGz } from "../tar-gz.mjs";`,
      "tools/scripts/test/translationRuntime.test.ts": `import { tarGz } from "../tar-gz.mjs";\nimport "../prepare-translation-runtime.mjs";`,
      "tools/scripts/test/other.test.ts": `import { x } from "../other.mjs";`,
    };
    const rename = changed("-tools/scripts/tar-gz.mjs", "tools/scripts/tarball.mjs", "tools/scripts/prepare-translation-runtime.mjs");
    const scripts = byName(plan({ changed: rename, inventory, e2eFiles, codeFiles: files }).unit).scripts;
    expect(scripts.mode).toBe("related");
    expect(scripts.files).toEqual([
      "tools/scripts/tarball.mjs", "tools/scripts/prepare-translation-runtime.mjs",
      "tools/scripts/test/tarGz.test.ts", "tools/scripts/test/translationRuntime.test.ts",
    ]);
    // A delete alone, too.
    expect(byName(plan({ changed: changed("-tools/scripts/tar-gz.mjs"), inventory, e2eFiles, codeFiles: files }).unit).scripts.files)
      .toEqual(["tools/scripts/test/tarGz.test.ts", "tools/scripts/test/translationRuntime.test.ts"]);
  });

  it("a file under tools/scripts its tests read from disk runs them, named or read through a script they import", () => {
    // vitest related follows imports only: a changed test-durations.json, quarantine.json or fixture ran no test.
    const files: Record<string, string> = {
      "tools/scripts/test-shards.mjs": `export const list = () => readFileSync(join(root, "tools/scripts/integration-tests.json"), "utf8");`,
      "tools/scripts/test/test-shards.test.ts": `import { list } from "../test-shards.mjs";\nconst seconds = readFileSync(join(repo, "tools/scripts/test-durations.json"), "utf8");`,
      "tools/scripts/test/quarantine.test.ts": `import { list } from "../test-shards.mjs";`,
      "tools/scripts/test/storeKeys.test.ts": `const script = join(root, "tools/scripts/store-keys.sh");`,
      "tools/scripts/test/smoke.test.ts": `spawnSync(process.execPath, ["--import", resolve(import.meta.dirname, "fixtures/device.mjs")]);`,
      // A whole folder named (every script, every test) is not a read of each file in it.
      "tools/scripts/test/scriptArguments.test.ts": "spawnSync(process.execPath, [`tools/scripts/${script}`]);\nreaddirSync(join(root, \"tools/scripts/test\"));",
      "tools/scripts/test/other.test.ts": `import { x } from "../other.mjs";`,
    };
    const scripts = (file: string) => byName(plan({ changed: changed(file), inventory, e2eFiles, codeFiles: files }).unit).scripts;
    expect(scripts("tools/scripts/test-durations.json").files).toEqual(["tools/scripts/test-durations.json", "tools/scripts/test/test-shards.test.ts"]);
    expect(scripts("tools/scripts/integration-tests.json").files).toEqual(["tools/scripts/integration-tests.json", "tools/scripts/test/quarantine.test.ts", "tools/scripts/test/test-shards.test.ts"]);
    expect(scripts("tools/scripts/store-keys.sh").files).toEqual(["tools/scripts/store-keys.sh", "tools/scripts/test/storeKeys.test.ts"]);
    expect(scripts("tools/scripts/test/fixtures/device.mjs").files).toEqual(["tools/scripts/test/fixtures/device.mjs", "tools/scripts/test/smoke.test.ts"]);
    // A deleted one too, and a .txt fixture (no code: nothing for vitest related).
    expect(scripts("-tools/scripts/store-keys.sh").files).toEqual(["tools/scripts/test/storeKeys.test.ts"]);
    files["tools/scripts/test/gradle.test.ts"] = `const file = "tools/scripts/test/fixtures/build.gradle.kts.txt";`;
    expect(scripts("tools/scripts/test/fixtures/build.gradle.kts.txt")).toMatchObject({ mode: "related", files: ["tools/scripts/test/gradle.test.ts"] });
    // Code still goes to vitest related by itself; a file nothing names adds no test.
    expect(scripts("tools/scripts/other.mjs").files).toEqual(["tools/scripts/other.mjs"]);
    expect(scripts("tools/scripts/test/fixtures/unread.json").files).toEqual(["tools/scripts/test/fixtures/unread.json"]);
  });

  it("keeps to the test files the project runs", () => {
    expect(testsReaching(["packages/browser/test/helpers/fake.ts"], codeFiles, ["packages/browser/test/**"])).toEqual([]);
    expect(testsReaching(["apps/ui/src/components/ChatConnection.tsx"], codeFiles, ["e2e/matrix/*"])).toEqual([]);
  });

  it("reads each file's imports once, however many projects a plan asks about", () => {
    // plan() asks once per unit project (test-affected.mjs once more each for the integration files), and each call
    // scanned every code file of the repository again: 1.8 s of a run's 2.6 s CPU, in every draft runner's group.
    const reads = new Map<string, number>();
    const counted: Record<string, string> = Object.defineProperties(
      {},
      Object.fromEntries(Object.entries(codeFiles).map(([path, text]) => [path, { enumerable: true, get: () => (reads.set(path, (reads.get(path) ?? 0) + 1), text) }])),
    );
    for (const tests of [["packages/browser/test/**"], ["e2e/matrix/*"], ["packages/browser/test/**"]]) {
      expect(testsReaching(["apps/ui/src/contexts/I18nContext.tsx"], counted, tests)).toEqual(tests[0] === "e2e/matrix/*" ? [] : ["packages/browser/test/chatConnection.test.ts"]);
    }
    expect([...reads.values()]).toEqual(Object.keys(codeFiles).map(() => 1));
    // Another exports map is another graph: a package name it maps is followed there.
    const pkgs = { "@ghostly/ui-chat": [[".", "apps/ui/src/components/ChatConnection.tsx"]] } as Record<string, [string, string][]>;
    const withName: Record<string, string> = { ...codeFiles, "e2e/matrix/chat.test.ts": `import { ChatConnection } from "@ghostly/ui-chat";` };
    expect(testsReaching(["apps/ui/src/components/ChatConnection.tsx"], withName, ["e2e/matrix/*"])).toEqual([]);
    expect(testsReaching(["apps/ui/src/components/ChatConnection.tsx"], withName, ["e2e/matrix/*"], pkgs)).toEqual(["e2e/matrix/chat.test.ts"]);
  });

  it("names the integration test files a project's plan reaches, which test:affected runs only with --integration", () => {
    const list = ["packages/cli/test/twoPeers.test.ts", "packages/cli/test/daemon.test.ts", "packages/browser/test/dhtNode.test.ts"];
    const files = {
      "packages/cli/test/twoPeers.test.ts": `import { runCli } from "./support/cli";`,
      "packages/cli/test/daemon.test.ts": `import { serve } from "../src/host";`,
      "packages/cli/test/support/cli.ts": "export const runCli = () => {};",
    };
    const cli = { tests: ["packages/cli/test/**"] };
    // Related: the listed files among its files, or importing one of them.
    expect(integrationReached({ ...cli, mode: "related", files: ["packages/cli/test/support/cli.ts"] }, list, files)).toEqual(["packages/cli/test/twoPeers.test.ts"]);
    expect(integrationReached({ ...cli, mode: "related", files: ["packages/cli/test/daemon.test.ts"] }, list, files)).toEqual(["packages/cli/test/daemon.test.ts"]);
    // Whole: all of the project's; another project's never; a skipped project none.
    expect(integrationReached({ ...cli, mode: "whole" }, list, files)).toEqual(["packages/cli/test/twoPeers.test.ts", "packages/cli/test/daemon.test.ts"]);
    expect(integrationReached({ ...cli, mode: "skip" }, list, files)).toEqual([]);
  });

  it("finds the real chatConnection test from the real component", () => {
    const root = join(import.meta.dirname, "..", "..", "..");
    const real = Object.fromEntries(["packages/browser/test/chatConnection.test.ts", "apps/ui/src/components/ChatConnection.tsx"].map((f) => [f, readFileSync(join(root, f), "utf8")]));
    expect(testsReaching(["apps/ui/src/components/ChatConnection.tsx"], real, ["packages/browser/test/**"])).toEqual(["packages/browser/test/chatConnection.test.ts"]);
  });
});

describe("the CLI", () => {
  // Most CLI tests run the built binary (test/support/cli.ts spawns dist/ghostly.mjs), so no import links them to
  // what it is built from: packages/cli/src and the parts of @ghostly/browser and @ghostly/core it bundles.
  const codeFiles: Record<string, string> = {
    "packages/cli/src/bin.ts": `import { run } from "./main";`,
    "packages/cli/src/main.ts": `import { chats } from "./commands";\nimport { startEngine } from "@ghostly/browser/engine/node";\nimport { hex } from "@ghostly/core";`,
    "packages/cli/src/commands/index.ts": `export const chats = 1;`,
    "packages/cli/src/args.ts": `export const parse = 1;`,
    "packages/cli/test/args.test.ts": `import { parse } from "../src/args";`,
    "packages/cli/test/support/cli.ts": `export const BIN = "dist/ghostly.mjs";`,
    "packages/cli/test/daemon.test.ts": `import { ghostly } from "./support/cli";`,
    "packages/browser/src/engine/node.ts": `import { community } from "./community.ts";`,
    "packages/browser/src/engine/community.ts": `export const community = 1;`,
    "packages/browser/src/components/Picker.tsx": `export const Picker = 1;`,
    "packages/core/src/index.ts": `export * from "./bytes";`,
    "packages/core/src/bytes.ts": `export function hex() {}`,
  };
  const RUNNER = "packages/cli/test/support/cli.ts";
  const cli = (files: string[], sources: Record<string, string> | undefined = codeFiles) =>
    byName(plan({ changed: changed(...files), inventory, e2eFiles, codeFiles: sources }).unit).cli;

  it("reads what the binary is built from, through relative imports and workspace packages", () => {
    expect([...bundleReaches("packages/cli/src/bin.ts", codeFiles)].sort()).toEqual([
      "packages/browser/src/engine/community",
      "packages/browser/src/engine/node",
      "packages/cli/src/bin",
      "packages/cli/src/commands/index",
      "packages/cli/src/main",
      "packages/core/src/bytes",
      "packages/core/src/index",
    ]);
  });

  it("a change under packages/cli runs the tests that import it, and the binary's when the binary takes it in", () => {
    expect(cli(["packages/cli/src/commands/index.ts"])).toMatchObject({ mode: "related", files: ["packages/cli/src/commands/index.ts", RUNNER] });
    expect(cli(["packages/cli/src/args.ts"])).toMatchObject({ mode: "related", files: ["packages/cli/src/args.ts"] });
    expect(cli(["-packages/cli/src/commands/index.ts"]).files).toContain(RUNNER);
    expect(cli(["packages/cli/test/args.test.ts"])).toMatchObject({ mode: "related", files: ["packages/cli/test/args.test.ts"] });
  });

  it("a browser or core change the binary bundles runs the binary's tests too", () => {
    expect(cli(["packages/browser/src/engine/community.ts"])).toMatchObject({ mode: "related", files: ["packages/browser/src/engine/community.ts", RUNNER] });
    expect(cli(["packages/browser/src/engine/community.ts"]).reason).toContain("the built CLI");
    expect(cli(["packages/core/src/bytes.ts"]).files).toContain(RUNNER);
    expect(cli(["packages/browser/src/components/Picker.tsx"]).files).not.toContain(RUNNER);
    expect(cli(["apps/ui/src/components/Other.tsx"]).mode).toBe("skip");
  });

  it("without the sources, a change under what the binary can bundle runs its tests", () => {
    expect(cli(["packages/browser/src/engine/community.ts"], undefined).files).toEqual(["packages/browser/src/engine/community.ts", RUNNER]);
  });

  it("its configs and the build before its tests run it whole", () => {
    for (const file of ["packages/cli/vitest.config.ts", "packages/cli/vite.config.ts", "packages/cli/test/support/build.ts", "packages/cli/package.json"]) {
      expect(cli([file]).mode, file).toBe("whole");
    }
  });

  it("matches the real package: its globalSetup runs it whole, and the runner and entry are where it says", () => {
    const root = join(import.meta.dirname, "..", "..", "..");
    const project = UNIT_PROJECTS.find((p) => p.name === "cli")!;
    const config = readFileSync(join(root, "packages/cli/vitest.config.ts"), "utf8");
    const setups = [...config.matchAll(/globalSetup:\s*\[([^\]]*)\]/g)].flatMap((m) => [...m[1].matchAll(/["']([^"']+)["']/g)].map((s) => `packages/cli/${s[1]}`));
    expect(setups.length).toBeGreaterThan(0);
    for (const setup of setups) expect(project.whole).toContain(setup);
    expect(readFileSync(join(root, project.bundle!.runner), "utf8")).toContain("dist/ghostly.mjs");
    expect(readFileSync(join(root, "packages/cli/vite.config.ts"), "utf8")).toContain(`ssr: "${project.bundle!.entry.replace("packages/cli/", "")}"`);
  });
});

describe("imports by package name", () => {
  // packages/browser/test/irohWeb.test.ts loads the committed wasm through `import("@ghostly/iroh-web")`: no relative
  // path leads there, so a rebuilt packages/iroh-web/pkg used to run no browser test.
  const packages = workspaceExports({
    "packages/iroh-web/package.json": JSON.stringify({ name: "@ghostly/iroh-web", exports: { ".": "./pkg/ghostly_iroh_web.js", "./wasm": "./pkg/ghostly_iroh_web_bg.wasm" } }),
    "packages/browser/package.json": JSON.stringify({ name: "@ghostly/browser", exports: { "./*": "./src/*.ts" } }),
    "packages/core/package.json": JSON.stringify({ name: "@ghostly/core", exports: { ".": "./src/index.ts", "./miniApp": "./src/miniApp.ts" } }),
    "packages/sdk/package.json": JSON.stringify({ name: "@ghostlytools/sdk", exports: { ".": { types: "./dist/index.d.ts", default: "./dist/index.js" } } }),
    "infra/relay/package.json": JSON.stringify({ name: "relay", main: "relay.mjs" }),
    "apps/web/package.json": JSON.stringify({ name: "@ghostly/web", private: true }),
  });
  const codeFiles: Record<string, string> = {
    "packages/iroh-web/pkg/ghostly_iroh_web.js": `export function initSync() {}`,
    "packages/browser/src/platform/irohWeb.ts": `export const load = () => import("@ghostly/iroh-web");`,
    "packages/browser/src/engine/node.ts": `import { load } from "../platform/irohWeb";`,
    "packages/browser/test/irohWeb.test.ts": `const m = await import("@ghostly/iroh-web");\nconst wasm = createRequire(import.meta.url).resolve("@ghostly/iroh-web/wasm");`,
    "packages/browser/test/engine.test.ts": `import { start } from "../src/engine/node";`,
    "packages/browser/test/other.test.ts": `import { x } from "@ghostly/other";`,
    "packages/core/src/index.ts": `export * from "./bytes";`,
    "packages/core/src/bytes.ts": `export const hex = 1;`,
    "e2e/matrix/bytes.test.ts": `import { hex } from "@ghostly/core";`,
    "e2e/matrix/node.test.ts": `import { start } from "@ghostly/browser/engine/node";`,
  };

  it("reads each workspace's exports, conditions and main", () => {
    expect(packages).toEqual({
      "@ghostly/iroh-web": [[".", "packages/iroh-web/pkg/ghostly_iroh_web.js"], ["./wasm", "packages/iroh-web/pkg/ghostly_iroh_web_bg.wasm"]],
      "@ghostly/browser": [["./*", "packages/browser/src/*.ts"]],
      "@ghostly/core": [[".", "packages/core/src/index.ts"], ["./miniApp", "packages/core/src/miniApp.ts"]],
      "@ghostlytools/sdk": [[".", "packages/sdk/dist/index.js"]],
      relay: [[".", "infra/relay/relay.mjs"]],
    });
    expect(packageImports(codeFiles["packages/browser/test/irohWeb.test.ts"], packages)).toEqual(["packages/iroh-web/pkg/ghostly_iroh_web", "packages/iroh-web/pkg/ghostly_iroh_web_bg.wasm"]);
    expect(packageImports(`import "@ghostly/browser/engine/node.ts";\nimport x from "@ghostly/core/miniApp";\nimport y from "@ghostly/core/nope";\nimport z from "react";`, packages)).toEqual(["packages/browser/src/engine/node", "packages/core/src/miniApp"]);
  });

  it("fills every * of an exports target, as Node does", () => {
    const pkgs = { "@ghostly/x": [["./*", "packages/x/src/*/*.ts"]] };
    expect(packageImports(`import "@ghostly/x/a";`, pkgs)).toEqual(["packages/x/src/a/a"]);
  });

  it("a rebuilt packages/iroh-web/pkg runs the browser tests that load it, directly or through the engine", () => {
    const browser = (file: string) => byName(plan({ changed: changed(file), inventory, e2eFiles, codeFiles, packages }).unit).browser;
    expect(browser("packages/iroh-web/pkg/ghostly_iroh_web.js")).toMatchObject({ mode: "related", files: ["packages/browser/test/engine.test.ts", "packages/browser/test/irohWeb.test.ts"] });
    expect(browser("packages/iroh-web/pkg/ghostly_iroh_web_bg.wasm")).toMatchObject({ mode: "related", files: ["packages/browser/test/irohWeb.test.ts"] });
  });

  it("follows a subpath into another project's sources, but not @ghostly/core's barrel (throughCoreBarrel reads it)", () => {
    expect(testsReaching(["packages/browser/src/platform/irohWeb.ts"], codeFiles, ["e2e/matrix/*"], packages)).toEqual(["e2e/matrix/node.test.ts"]);
    expect(testsReaching(["packages/core/src/bytes.ts"], codeFiles, ["e2e/matrix/*"], packages)).toEqual([]);
  });

  it("the built CLI takes in what it imports by package name", () => {
    const files = {
      "packages/cli/src/bin.ts": `const iroh = await import("@ghostly/iroh-web");`,
      "packages/iroh-web/pkg/ghostly_iroh_web.js": `export function initSync() {}`,
    };
    expect(bundleReaches("packages/cli/src/bin.ts", files, packages)).toContain("packages/iroh-web/pkg/ghostly_iroh_web");
    expect(byName(plan({ changed: changed("packages/iroh-web/pkg/ghostly_iroh_web.js"), inventory, e2eFiles, codeFiles: files, packages }).unit).cli.files).toEqual(["packages/cli/test/support/cli.ts"]);
  });
});

describe("the real repository's import graph", () => {
  // test-affected.mjs reads it through tools/scripts/affected/files.mjs. It used to read a list of folders, so a chain
  // through native/ or apps/web/'s own files was cut: a change to native/transports/hyperdht/redial.mjs ran 1 of the
  // 8 browser tests that reach it (through endpoint.mjs) and no CLI test, apps/web/appsTestFlag.ts none of the 3 UI
  // tests that reach it (through apps/web/runnerPolicy.ts), and a rebuilt @ghostly/iroh-web no browser test.
  const root = join(import.meta.dirname, "..", "..", "..");
  let real: { codeFiles: Record<string, string>; packages: Record<string, [string, string][]>; e2eFiles: Record<string, string> } | undefined;
  const load = () => {
    if (real) return real;
    const known = knownFiles(root);
    const codeFiles = repoCode(root, known);
    return (real = { codeFiles, packages: workspacePackages(root, known), e2eFiles: Object.fromEntries(Object.entries(codeFiles).filter(([p]) => p.startsWith("e2e/"))) });
  };
  const realPlan = (...files: string[]) => {
    const { codeFiles, packages, e2eFiles } = load();
    const inventory = JSON.parse(readFileSync(join(root, "e2e/features.json"), "utf8"));
    return byName(plan({ changed: changed(...files), inventory, e2eFiles, codeFiles, packages }).unit);
  };

  it("estimates each run from the recorded seconds: a core change's UI run is long enough to cut, a UI leaf's is not", () => {
    const { codeFiles, packages, e2eFiles } = load();
    const inventory = JSON.parse(readFileSync(join(root, "e2e/features.json"), "utf8"));
    const seconds: Record<string, number> = JSON.parse(readFileSync(join(root, "tools/scripts/test-durations.json"), "utf8"));
    const units = (...files: string[]) => plan({ changed: changed(...files), inventory, e2eFiles, codeFiles, packages, seconds }).unit;
    const uiTests = Object.keys(codeFiles).filter((f) => /\.test\.tsx?$/.test(f) && (f.startsWith("apps/ui/src/") || f.startsWith("packages/react/test/")));
    // packages/core/src/text.ts: vitest ran 795 UI files for it (8.5 minutes on one runner).
    const core = units("packages/core/src/text.ts");
    const ui = byName(core).ui as unknown as { estimate: { tests: number; seconds: number } };
    expect(ui.estimate.tests).toBeGreaterThan(uiTests.length * 0.8);
    expect(ui.estimate.seconds).toBeGreaterThan(UNIT_HALVED_FROM.ui * 2);
    expect(unitPartsOf("ui", 4, core).map((p) => p.shard)).toEqual(["1/2", "2/2"]);
    // A UI file only its own test imports.
    const leaf = units("apps/ui/src/desktop/lnurlFetch.ts");
    expect((byName(leaf).ui as unknown as { estimate: { tests: number; seconds: number } }).estimate.seconds).toBeLessThan(UNIT_HALVED_FROM.ui);
    expect(unitPartsOf("ui", 4, leaf)).toEqual([{ group: 1, shard: null }]);
    // Its config: every UI test file, whole.
    const whole = byName(units("apps/ui/vitest.ui.config.ts")).ui as unknown as { mode: string; estimate: { tests: number } };
    expect(whole).toMatchObject({ mode: "whole", estimate: { tests: uiTests.length } });
    // A project that skips has no estimate, nor does a plan made without the record.
    expect(byName(leaf).core).not.toHaveProperty("estimate");
    expect(realPlan("packages/core/src/text.ts").ui).not.toHaveProperty("estimate");
  }, 30_000);

  it("reads every TypeScript/JavaScript file git knows, and the workspaces' package names", () => {
    const { codeFiles, packages } = load();
    for (const file of ["native/transports/hyperdht/endpoint.mjs", "apps/web/runnerPolicy.ts", "infra/services/hyperdht-relay/relay.mjs", "packages/browser/test/irohWeb.test.ts"]) {
      expect(Object.keys(codeFiles), file).toContain(file);
    }
    expect(packages["@ghostly/iroh-web"]).toContainEqual([".", "packages/iroh-web/pkg/ghostly_iroh_web.js"]);
  });

  it("a change behind native/, apps/web/ or @ghostly/iroh-web runs the tests that reach it", { timeout: 30_000 }, () => {
    const unit = realPlan("native/transports/hyperdht/redial.mjs", "packages/iroh-web/pkg/ghostly_iroh_web_bg.wasm", "apps/web/appsTestFlag.ts");
    expect(unit.browser.files).toEqual(expect.arrayContaining([
      "packages/browser/test/hyperdhtRedial.test.ts",
      "packages/browser/test/hyperdhtEndpointBuffered.test.ts",
      "packages/browser/test/hyperdhtEndpointClose.test.ts",
      "packages/browser/test/hyperdhtEndpointEphemeral.test.ts",
      "packages/browser/test/hyperdhtEndpointRedial.test.ts",
      "packages/browser/test/hyperdhtEndpointShared.test.ts",
      "packages/browser/test/hyperdhtRelay.test.ts",
      "packages/browser/test/nativeMigration.test.ts",
      "packages/browser/test/irohWeb.test.ts",
      "packages/browser/test/irohWebRelays.test.ts",
    ]));
    // The built CLI loads endpoint.mjs (src/runtime/engine.ts), and with it redial.mjs.
    expect(unit.cli.files).toContain("packages/cli/test/support/cli.ts");
    expect(unit.ui.files).toEqual(expect.arrayContaining([
      "apps/ui/src/test/apps/runnerCheck.test.ts",
      "apps/ui/src/test/apps/runnerRetry.test.tsx",
      "apps/ui/src/test/security/contentSecurityPolicy.test.ts",
    ]));
  });

  it("a file few tests reach still runs only those", { timeout: 30_000 }, () => {
    // native/ is read now too: one of its files that only a scripts test imports must not pull in anything else.
    const unit = realPlan("native/translation/protocol.mjs");
    const picked = Object.values(unit).flatMap((u) => (u.mode === "whole" ? [`${u.name}: whole`] : u.files ?? []));
    expect(picked).toEqual(["tools/scripts/test/translationRuntime.test.ts"]);
    expect(realPlan("native/transports/hyperdht/redial.mjs").browser.files.length).toBeLessThan(20);
  });

  it("a UI locale file reaches the code that says its strings and the key checks", { timeout: 30_000 }, () => {
    // fileAnnouncements.test.tsx checks chat.announce.fileOffer through lib/fileAnnounce.ts.
    expect(realPlan("apps/ui/src/locales/en/chat.json").ui.files).toEqual(expect.arrayContaining(["apps/ui/src/lib/fileAnnounce.ts", "apps/ui/src/test/i18n/keys.test.ts"]));
    expect(realPlan("apps/ui/src/locales/ja/home.json").ui.files).not.toContain("apps/ui/src/lib/fileAnnounce.ts");
  });

  it("a data file under tools/scripts runs the scripts tests that read it", { timeout: 30_000 }, () => {
    // Each of these ran no test in the draft tier (vitest related: "No affected test files found"): a re-recorded
    // test-durations.json that broke the integration runners' time cap went red first in the train's batch.
    const cases: [string, string[]][] = [
      ["tools/scripts/test-durations.json", ["affected", "test-shards"]],
      ["tools/scripts/integration-tests.json", ["test-shards", "quarantine"]],
      ["tools/scripts/quarantine.json", ["test-shards", "quarantine"]],
      ["tools/scripts/store-keys.sh", ["storeKeys"]],
      ["tools/scripts/appimage-drop-wayland-libs.sh", ["verifyUpdaterSignatures"]],
      ["tools/scripts/test/fixtures/alias-lock.json", ["securityScanPackages"]],
      ["tools/scripts/test/fixtures/android-smoke-device.mjs", ["androidSmokeTimeout"]],
      ["tools/scripts/test/fixtures/build.gradle.kts.txt", ["securityScanPackages"]],
      ["tools/scripts/test/fixtures/build-unread.gradle.kts.txt", ["securityScanCoverage"]],
    ];
    for (const [file, tests] of cases) {
      const scripts = realPlan(file).scripts;
      expect(scripts.mode, file).toBe("related");
      expect(scripts.files, file).toEqual(expect.arrayContaining(tests.map((t) => `tools/scripts/test/${t}.test.ts`)));
    }
    // A script still goes to vitest related itself (its importers), and a whole folder named is no read of each file.
    expect(realPlan("tools/scripts/tar-gz.mjs").scripts.files).toContain("tools/scripts/tar-gz.mjs");
    expect(realPlan("tools/scripts/store-keys.sh").scripts.files).not.toContain("tools/scripts/test/scriptArguments.test.ts");
  });

  // A tsc program runs only when a changed file matches its `sources`, so they have to name every file it reaches from
  // its tsconfig's `include`: the browser one compiles 71 apps/ui/src files and was skipped when one of them changed.
  it("each type check's sources hold every file its tsc program reaches", { timeout: 60_000 }, () => {
    const { codeFiles, packages } = load();
    const known = new Set(knownFiles(root));
    const whole = TYPECHECK_WHOLE.map(globToRegExp);
    const byModule = new Map(Object.keys(codeFiles).map((p) => [p.replace(/\.(?:d\.ts|[cm]?[jt]sx?)$/, ""), p]));
    const outside: Record<string, string[]> = {};
    for (const t of TYPECHECKS as { name: string; cmd: string[]; sources: string[] }[]) {
      const p = t.cmd.indexOf("-p");
      const target = p < 0 ? "tsconfig.json" : t.cmd[p + 1];
      const config = target.endsWith(".json") ? target : `${target}/tsconfig.json`;
      const dir = config.slice(0, config.lastIndexOf("/") + 1);
      const include: string[] = JSON.parse(readFileSync(join(root, config), "utf8")).include;
      const roots = include.map((i) => globToRegExp(`${dir}${/[*.]/.test(i.split("/").pop() ?? "") ? i : `${i}/**`}`));
      const entries = Object.keys(codeFiles).filter((f) => /\.tsx?$/.test(f) && roots.some((re) => re.test(f)));
      expect(entries.length, t.name).toBeGreaterThan(0);
      const sources = [...t.sources.map(globToRegExp), ...whole];
      outside[t.name] = [...bundleReaches(entries, codeFiles, packages)]
        .map((m) => byModule.get(m) ?? byModule.get(`${m}/index`) ?? m)
        .filter((f) => known.has(f) && !sources.some((re) => re.test(f)))
        .sort();
    }
    expect(Object.fromEntries(Object.entries(outside).filter(([, files]) => files.length))).toEqual({});
  });
});

describe("fallbacks", () => {
  it("a lockfile or root package.json runs everything", () => {
    for (const file of ["package-lock.json", "package.json", "tools/patches/sodium.patch"]) {
      const p = plan({ changed: changed(file), inventory, e2eFiles });
      expect(p.unit.every((u) => u.mode === "whole")).toBe(true);
      expect(p.lint.mode).toBe("whole");
      expect(p.typecheck.every((t) => t.mode === "run")).toBe(true);
      expect(p.e2e.mode).toBe("whole");
      expect(p.e2e.reasons.join()).toContain(file);
    }
  });

  it('a package.json whose "scripts" alone changed installs nothing new: it is left out', () => {
    const p = plan({ changed: [{ path: "package.json", exists: true, scriptsOnly: true }], inventory, e2eFiles });
    expect(p.scriptsOnly).toEqual(["package.json"]);
    expect(p.unit.filter((u) => u.name !== "scripts").every((u) => u.mode === "skip")).toBe(true);
    expect(p.lint.mode).toBe("skip");
    expect(p.e2e.mode).toBe("skip");
  });

  it("the root package.json's scripts alone still run the scripts tests that read its postinstall", () => {
    const p = plan({ changed: [{ path: "package.json", exists: true, scriptsOnly: true }], inventory, e2eFiles });
    const scripts = byName(p.unit).scripts;
    expect(scripts.mode).toBe("related");
    expect(scripts.files).toEqual(["tools/scripts/test/releaseInstallScripts.test.ts", "tools/scripts/test/webAppsTestFlag.test.ts"]);
    // A workspace's package.json is not the root's: only the test that reads that one runs.
    const site = byName(plan({ changed: [{ path: "apps/website/package.json", exists: true, scriptsOnly: true }], inventory, e2eFiles }).unit).scripts;
    expect(site.files).toEqual(["tools/scripts/test/websiteSteps.test.ts"]);
  });

  it("core's index.ts runs every project that imports core whole, and every spec", () => {
    const p = plan({ changed: changed("packages/core/src/index.ts"), inventory, e2eFiles, codeFiles: {} });
    const unit = byName(p.unit);
    for (const name of ["core", "browser", "sdk", "extension", "ui", "cli"]) expect(unit[name].mode).toBe("whole");
    expect(unit.matrix.mode).toBe("skip");
    expect(unit.scripts.files).toEqual(["tools/scripts/test/workspaceDepsDeclared.test.ts"]);
    expect(p.e2e.mode).toBe("whole");
    expect(p.e2e.specs).not.toContain("e2e/desktop/smoke.spec.ts");
  });

  it("a file with no paths entry runs every spec, and says which file", () => {
    const p = plan({ changed: changed("apps/ui/src/components/NewThing.tsx"), inventory, e2eFiles });
    expect(p.e2e.mode).toBe("whole");
    expect(p.e2e.reasons).toEqual([expect.stringContaining("apps/ui/src/components/NewThing.tsx has no entry")]);
  });

  it('a file mapped to "*" runs every spec', () => {
    expect(plan({ changed: changed("apps/ui/src/App.tsx"), inventory, e2eFiles }).e2e.mode).toBe("whole");
  });

  it("a config no import graph sees runs its project whole", () => {
    expect(byName(plan({ changed: changed("apps/ui/vitest.ui.config.ts"), inventory, e2eFiles }).unit).ui.mode).toBe("whole");
    expect(byName(plan({ changed: changed("apps/ui/src/test/setup.ts"), inventory, e2eFiles }).unit).ui.mode).toBe("whole");
    expect(plan({ changed: changed("eslint.config.mjs"), inventory, e2eFiles }).lint.mode).toBe("whole");
    expect(plan({ changed: changed("tools/eslint/noGroupHas.mjs"), inventory, e2eFiles }).lint.mode).toBe("whole");
    expect(plan({ changed: changed("tsconfig.json"), inventory, e2eFiles }).typecheck.every((t) => t.mode === "run")).toBe(true);
    expect(plan({ changed: changed("e2e/playwright.config.ts"), inventory, e2eFiles }).e2e.mode).toBe("whole");
  });
});

describe("e2e files", () => {
  it("a changed spec runs whole; a deleted one runs nothing", () => {
    const p = plan({ changed: changed("e2e/web/home.spec.ts", "-e2e/web/gone.spec.ts"), inventory, e2eFiles });
    expect(p.e2e).toMatchObject({ mode: "select", wholeSpecs: ["e2e/web/home.spec.ts"], taggedSpecs: [], none: ["e2e/web/gone.spec.ts"] });
  });

  it("a changed helper runs the specs that import it, directly or through another helper", () => {
    expect([...specsImporting("e2e/support/fixtures.ts", e2eFiles)].sort()).toEqual(["e2e/matrix/matrix.spec.ts", "e2e/web/chat-payments.spec.ts", "e2e/web/groups.spec.ts"]);
    const p = plan({ changed: changed("e2e/support/mint.ts"), inventory, e2eFiles });
    expect(p.e2e.wholeSpecs).toEqual(["e2e/web/wallet-cashu.spec.ts"]);
    expect(p.typecheck.find((t) => t.name === "e2e")!.mode).toBe("run");
  });

  it("a file the specs read from disk runs them through the paths map; one with no entry runs nothing", () => {
    const withFixture = { ...inventory, paths: { ...inventory.paths, "e2e/fixtures/wallet/**": ["payments.cashu.*"] } };
    const p = plan({ changed: changed("e2e/fixtures/wallet/mint.json"), inventory: withFixture, e2eFiles });
    expect(p.e2e).toMatchObject({ mode: "select", taggedSpecs: ["e2e/web/wallet-cashu.spec.ts"], none: [] });
    expect(plan({ changed: changed("e2e/fixtures/other/data.json"), inventory: withFixture, e2eFiles }).e2e).toMatchObject({ mode: "skip", none: ["e2e/fixtures/other/data.json"] });
  });

  it("the matrix's specs (a config of their own) are never picked", () => {
    expect(plan({ changed: changed("apps/ui/src/components/PaymentComposer.tsx"), inventory, e2eFiles }).e2e.taggedSpecs).not.toContain("e2e/matrix/matrix.spec.ts");
    expect(plan({ changed: changed("e2e/matrix/matrix.spec.ts"), inventory, e2eFiles }).e2e).toMatchObject({ mode: "skip", none: ["e2e/matrix/matrix.spec.ts"] });
    expect(specsImporting("e2e/support/paired.ts", e2eFiles)).toContain("e2e/matrix/matrix.spec.ts");
    expect(plan({ changed: changed("e2e/support/paired.ts"), inventory, e2eFiles }).e2e.wholeSpecs).toEqual(["e2e/web/chat-payments.spec.ts", "e2e/web/groups.spec.ts"]);
  });

  it("Desktop specs are never picked; a Desktop change leaves a note", () => {
    const p = plan({ changed: changed("e2e/desktop/smoke.spec.ts", "apps/desktop/src/main.rs"), inventory, e2eFiles });
    expect(p.e2e.mode).toBe("skip");
    expect(p.e2e.desktop).toEqual(["e2e/desktop/smoke.spec.ts", "apps/desktop/src/main.rs"]);
  });
});

describe("the rest", () => {
  it("the Android app's Kotlin runs the check of its comments, and nothing else does", () => {
    const mode = (...files: string[]) => byName(plan({ changed: changed(...files), inventory, e2eFiles }).unit)["android kotlin"].mode;
    expect(mode("apps/desktop/gen/android/app/src/main/java/tools/ghostly/app/CameraCapture.kt")).toBe("whole");
    expect(mode("apps/desktop/gen/android/build.gradle.kts")).toBe("whole");
    expect(mode("apps/desktop/gen/android/app/src/main/AndroidManifest.xml")).toBe("skip");
    expect(mode("apps/desktop/src/lib.rs")).toBe("skip");
  });

  it("a file the scripts' tests read from disk runs them, as no import graph shows it", () => {
    const mode = (...files: string[]) => byName(plan({ changed: changed(...files), inventory, e2eFiles }).unit).scripts.mode;
    for (const file of [
      ".github/workflows/e2e.yml",
      ".github/dependabot.yml",
      "apps/web/nginx.conf",
      "apps/web/nginx-services.conf",
      "apps/web/Dockerfile",
      "apps/desktop/tauri.conf.json",
      "e2e/features.json",
      "apps/desktop/gen/android/gradle/wrapper/gradle-wrapper.jar",
      "apps/desktop/gen/android/gradle/wrapper/gradle-wrapper.properties",
    ]) {
      expect(mode(file), file).toBe("whole");
    }
    expect(mode("tools/scripts/ci-changes.mjs")).toBe("related");
  });

  it("a doc, crate or config a scripts test reads from disk runs that test", () => {
    // A draft's tier is all the train waits for: a README link, a RELEASING.md line or an iroh-web source edited
    // without its rebuild went red only in the train's batches.
    const scripts = (...files: string[]) => byName(plan({ changed: changed(...files), inventory, e2eFiles }).unit).scripts;
    const cases: [string, string][] = [
      ["README.md", "readme.test.ts"],
      ["docs/INSTALLATION.md", "readme.test.ts"],
      ["docs/WEB.md", "androidReleased.test.ts"],
      ["docs/ANDROID.md", "androidReleased.test.ts"],
      ["apps/website/content/home.ts", "androidReleased.test.ts"],
      ["docs/RELEASING.md", "chromeWebStore.test.ts"],
      ["docs/RELEASING.md", "npmPublish.test.ts"],
      ["docs/RELEASING.md", "webLatest.test.ts"],
      ["CHANGELOG.md", "bumpVersion.test.ts"],
      ["apps/desktop/src/translate.rs", "translationRuntimes.test.ts"],
      ["e2e/playwright.config.ts", "e2eWorkflow.test.ts"],
      ["rust-toolchain.toml", "rustToolchain.test.ts"],
      // Read through a constant (`read(ACTION)`), so the by-name guard below can't see it.
      [".github/actions/node-npm/action.yml", "npmCacheWorkflow.test.ts"],
      ["native/transports/iroh-web/src/lib.rs", "irohWebBuild.test.ts"],
      ["packages/iroh-web/pkg/ghostly_iroh_web_bg.wasm", "irohWebBuild.test.ts"],
      // It lists the files with git, so no path of them is in its text: an import added or a dependency dropped.
      ["packages/browser/src/shared/features.ts", "workspaceDepsDeclared.test.ts"],
      ["packages/browser/package.json", "workspaceDepsDeclared.test.ts"],
      ["apps/ui/src/components/rich/highlight.ts", "workspaceDepsDeclared.test.ts"],
      ["apps/mini/chess/package.json", "workspaceDepsDeclared.test.ts"],
      // Named through a list or a parameter (`ports(file)`, COPIES), or found by walking the tree.
      ["infra/docker-compose.yml", "composePorts.test.ts"],
      ["apps/website/docker-compose.yml", "composePorts.test.ts"],
      ["infra/services/hyperdht-relay/package-lock.json", "hyperdhtOneVersion.test.ts"],
      ["native/transports/hyperdht/package-lock.json", "hyperdhtOneVersion.test.ts"],
      ["infra/services/pkarr-relay/Dockerfile", "dependabotCoverage.test.ts"],
      ["apps/desktop/gen/android/settings.gradle", "dependabotCoverage.test.ts"],
      [".github/actions/playwright-chromium/action.yml", "dependabotCoverage.test.ts"],
      ["infra/services/pkarr-relay/package-lock.json", "securityScanCoverage.test.ts"],
      ["e2e/infra/sfu-token/package-lock.json", "sfuToken.test.ts"],
      ["e2e/infra/sfu-token/package.json", "sfuToken.test.ts"],
      ["e2e/infra/atproto/package-lock.json", "sfuToken.test.ts"],
      ["infra/services/hyperdht-relay/package-lock.json", "sfuToken.test.ts"],
      ["infra/services/pkarr-relay/package-lock.json", "sfuToken.test.ts"],
    ];
    for (const [file, test] of cases) {
      const p = scripts(file);
      expect(p.mode, file).toBe("related");
      expect(p.files, file).toContain(`tools/scripts/test/${test}`);
    }
    // Only those: a doc no scripts test reads still runs nothing.
    expect(scripts("docs/TESTING.md").mode).toBe("skip");
    expect(scripts("infra/services/push-relay/README.md").mode).toBe("skip");
  });

  it("every repository file a scripts test reads by name runs that test", { timeout: 60_000 }, () => {
    // `read("x")`, `json("x")`, `readFileSync(join(root, "x"))` and the like, for an existing file: outside
    // tools/scripts a new read must come with an entry in the scripts project's `reads`, and inside it (a JSON list, a
    // fixture, a shell script a test runs: vitest related sees only imports) the plan finds the test by the name it
    // writes. So must a path from the test's own folder (`new URL("../../../x", import.meta.url)`, `resolve(__dirname,
    // "fixtures/x")`), any "tools/scripts/…" literal, and a script a test runs with node in a folder it names:
    // `spawn(process.execPath, ["server.mjs"], { cwd: resolve(SERVICES, service) })`, with SERVICES and each service a
    // literal of the file.
    const root = join(import.meta.dirname, "..", "..", "..");
    const dir = join(root, "tools/scripts/test");
    const read = /\b(?:read|json|readFileSync|copyFileSync|cpSync)\(\s*(?:(?:join|resolve)\(\s*root\s*,\s*)?["'`]([^"'`$]+)["'`]/g;
    const near = /(?:\bnew URL\(|\b(?:join|resolve)\(\s*(?:import\.meta\.dirname|__dirname)\s*,)\s*["'`]((?:\.\.?\/)?[^"'`$]+)["'`]/g;
    const own = /["'`](tools\/scripts\/[\w./-]+)["'`]/g;
    // What test-affected.mjs gives the plan: every file's text, for the reads it finds under tools/scripts.
    const known = knownFiles(root);
    const codeFiles = repoCode(root, known);
    const packages = workspacePackages(root, known);
    const runs = /\bprocess\.execPath\s*,\s*\[?\s*["'`]([^"'`$]+)["'`]/g;
    const literal = /["'`]([\w./-]+)["'`]/g;
    const is = (path: string, kind: "isFile" | "isDirectory") => !/^(?:\.\.|\/)/.test(path) && existsSync(join(root, path)) && statSync(join(root, path))[kind]();
    const missed = new Set<string>();
    for (const name of readdirSync(dir).filter((n) => n.endsWith(".test.ts"))) {
      const text = readFileSync(join(dir, name), "utf8");
      const files = [...text.matchAll(read)].map((m) => m[1]);
      for (const [, path] of text.matchAll(near)) files.push(relative(root, resolve(dir, path)));
      for (const [, path] of text.matchAll(own)) files.push(path);
      const scripts = [...text.matchAll(runs)].map((m) => m[1]);
      if (scripts.length) {
        const names = [...new Set([...text.matchAll(literal)].map((m) => m[1]))];
        const folders = ["", ...names.flatMap((n) => [n, relative(root, resolve(dir, n))])].filter((f) => f === "" || is(f, "isDirectory"));
        const subs = ["", ...names.filter((n) => /^[\w-][\w.-]*$/.test(n))];
        for (const folder of folders) for (const sub of subs) for (const script of scripts) files.push(join(folder, sub, script));
      }
      for (const file of new Set(files)) {
        if (!is(file, "isFile")) continue;
        const inside = file.startsWith("tools/scripts/");
        const p = byName(plan({ changed: changed(file), inventory, e2eFiles, ...(inside ? { codeFiles, packages } : {}) }).unit).scripts;
        if (p.mode !== "whole" && !p.files?.includes(`tools/scripts/test/${name}`)) missed.add(`${name} reads ${file}`);
      }
    }
    expect([...missed]).toEqual([]);
  });

  it("a file a test of another project reads from disk by its name runs that test", () => {
    // Only the scripts project had a `reads` list: a changed nginx-headers.conf, tauri.conf.json or docs/CLI.md ran
    // none of the app's or the CLI's tests that read it, and they went red first in the train's batch.
    const codeFiles = {
      "apps/ui/src/test/security/csp.test.ts": `const read = (path: string) => readFileSync(join(import.meta.dirname, "../../../../..", path), "utf8");
const web = () => read("apps/web/nginx-headers.conf");`,
      "apps/ui/src/test/ui/ink.test.ts": `const SRC = join(fileURLToPath(import.meta.url), "../../..");\nconst CSS = readFileSync(join(SRC, "index.css"), "utf8");`,
      "apps/ui/src/test/app/sounds.test.ts": `const main = readFileSync(join(import.meta.dirname, "..", "..", "..", "..", "web", "src", "main.tsx"), "utf8");`,
      "apps/ui/src/test/pwa/icons.test.ts": "for (const icon of icons) read(`apps/web/public${icon.src}`);",
      "apps/ui/src/test/chat/bubble.test.tsx": `import { Bubble } from "../../components/Bubble";\nvi.mock("../../lib/sounds");`,
      "packages/cli/test/agentDocs.test.ts": `const ROOT = resolve(import.meta.dirname, "../../..");\nconst DOCS = ["packages/cli/SKILL.md", "docs/AI-AGENTS.md"];
for (const doc of [...DOCS, "docs/CLI.md"]) readFileSync(resolve(ROOT, doc), "utf8");`,
      "packages/cli/test/appInit.test.ts": `paths: { "@ghostlytools/sdk/app": [resolve(import.meta.dirname, "../../sdk/src/app.ts")] }`,
      "packages/core/test/atproto.test.ts": "const fixture = (name: string) => readFileSync(new URL(`./fixtures/atproto/${name}`, import.meta.url));",
      "apps/extension/test/locales.test.ts": `const LOCALES = join(import.meta.dirname, "..", "public", "_locales");`,
    };
    const run = (file: string) => Object.fromEntries(plan({ changed: changed(file), inventory, e2eFiles, codeFiles }).unit
      .filter((u) => u.mode !== "skip").map((u) => [u.name, (u.files ?? []).filter((f: string) => f.includes(".test."))]));
    expect(run("apps/web/nginx-headers.conf").ui).toEqual(["apps/ui/src/test/security/csp.test.ts"]);
    expect(run("apps/ui/src/index.css").ui).toEqual(["apps/ui/src/test/ui/ink.test.ts"]);
    expect(run("apps/web/src/main.tsx").ui).toEqual(["apps/ui/src/test/app/sounds.test.ts"]);
    expect(run("apps/web/public/icon-512.png").ui).toEqual(["apps/ui/src/test/pwa/icons.test.ts"]);
    expect(run("docs/CLI.md")).toEqual({ cli: ["packages/cli/test/agentDocs.test.ts"] });
    expect(run("packages/cli/SKILL.md").cli).toEqual(["packages/cli/test/agentDocs.test.ts"]);
    expect(run("-docs/AI-AGENTS.md").cli).toEqual(["packages/cli/test/agentDocs.test.ts"]);
    expect(run("packages/sdk/src/app.ts").cli).toEqual(["packages/cli/test/appInit.test.ts"]);
    expect(run("packages/core/test/fixtures/atproto/repo.car").core).toEqual(["packages/core/test/atproto.test.ts"]);
    expect(run("apps/extension/public/_locales/de/messages.json").extension).toEqual(["apps/extension/test/locales.test.ts"]);
    // What it imports is vitest's to follow, and a file no test names runs none of them.
    expect(run("apps/ui/src/components/Bubble.tsx").ui).toEqual([]);
    expect(run("apps/ui/src/lib/sounds.ts").ui).toEqual([]);
    expect(run("docs/TESTING.md")).toEqual({});
    expect(run("apps/web/nginx.conf").ui).toBeUndefined();
  });

  it("looks up each folder a test names once, however many files the change has", () => {
    // Each folder a test named was compared with every changed file: 4.2 s of a 6.4 s plan over an 852-file diff.
    let reads = 0;
    const list = [...Array.from({ length: 400 }, (_, i) => `apps/ui/src/c${i}/f.ts`), "apps/web/public/icons/icon-512.png"];
    const changedFiles = new Proxy(list, { get: (t, k, r) => ((typeof k === "string" && /^\d+$/.test(k) && reads++), Reflect.get(t, k, r)) });
    const files = {
      "apps/ui/src/test/pwa/icons.test.ts": [...Array.from({ length: 400 }, (_, i) => `read("docs/d${i}");`), `read("apps/web/public");`].join("\n"),
      "apps/ui/src/test/pwa/other.test.ts": `read("apps/web/private");`,
    };
    expect(testsReading(changedFiles, files)).toEqual(["apps/ui/src/test/pwa/icons.test.ts"]);
    expect(reads).toBeLessThan(list.length * 5);
  });

  it("a UI locale file runs the tests of the code that uses its strings, and the tests that read the locales", () => {
    // The UI's test config reads the locale files with readFileSync (localesAtOnce), so they are in no import graph:
    // a draft changing only en/chat.json ran 2 of the 806 UI tests, none that checks a chat string.
    const codeFiles = {
      "apps/ui/src/lib/fileAnnounce.ts": `export const offer = (t) => t("chat.announce.fileOffer", { name });`,
      "apps/ui/src/components/FileStage.tsx": "export const Stage = ({ stage }) => <span>{t(`chat.stage.${stage}`)}</span>;",
      "apps/ui/src/components/HomeEmpty.tsx": `export const HomeEmpty = () => <p>{t("home.empty")}</p>;`,
      "apps/ui/src/components/Chatty.tsx": `export const Chatty = () => <p>{t("chatTranslate.on")}</p>;`,
      "apps/ui/src/test/chat/fileAnnouncements.test.tsx": `import { offer } from "../../lib/fileAnnounce";\nexpect(heard).toEqual(["Alice wants to send report.pdf"]);`,
      "apps/ui/src/test/i18n/locales.ts": `import { loadedLocale } from "../../locales";`,
      "apps/ui/src/test/i18n/keys.test.ts": `import english from "../../locales/en";\nimport { LOCALES } from "./locales";`,
      "apps/ui/src/test/i18n/plurals.test.ts": `import { LOCALES, lookup } from "./locales";`,
      "apps/ui/src/test/home/home.test.tsx": `import { HomeEmpty } from "../../components/HomeEmpty";`,
      // t()'s helpers are no locale: a test saying a string through englishT names its key.
      "apps/ui/src/test/lib/listText.test.ts": `import { englishT } from "../../locales/translate";`,
    };
    const ui = (...files: string[]) => byName(plan({ changed: changed(...files), inventory, e2eFiles, codeFiles }).unit).ui;
    const readers = ["apps/ui/src/test/i18n/keys.test.ts", "apps/ui/src/test/i18n/plurals.test.ts"];
    const chat = ui("apps/ui/src/locales/en/chat.json");
    expect(chat.mode).toBe("related");
    expect([...chat.files].sort()).toEqual(["apps/ui/src/components/FileStage.tsx", "apps/ui/src/lib/fileAnnounce.ts", "apps/ui/src/locales/en/chat.json", ...readers]);
    expect(chat.reason).toContain("using a changed locale file's strings");
    // Another language's file, a deleted one too (its keys go missing).
    expect([...ui("-apps/ui/src/locales/fr/home.json").files].sort()).toEqual(["apps/ui/src/components/HomeEmpty.tsx", ...readers]);
    // A JSON elsewhere in the UI is no locale.
    expect(ui("apps/ui/src/lib/countries.json").files).toEqual(["apps/ui/src/lib/countries.json"]);
  });

  describe("the real repository", () => {
    const root = join(import.meta.dirname, "..", "..", "..");
    const projects = UNIT_PROJECTS.filter((p) => p.tests.length && !p.reads);
    const tests: Record<string, string> = {};
    const walk = (dir: string): void => {
      for (const name of readdirSync(join(root, dir))) {
        const path = `${dir}/${name}`;
        if (name === "node_modules" || name === "dist") continue;
        if (statSync(join(root, path)).isDirectory()) walk(path);
        else if (/\.test\.[cm]?[jt]sx?$/.test(name) && projects.some((p) => p.tests.some((g) => globToRegExp(g).test(path)))) tests[path] = readFileSync(join(root, path), "utf8");
      }
    };
    for (const dir of ["apps/ui/src", "apps/extension/test", "apps/mini", "packages", "e2e/matrix"]) walk(dir);

    it("a config, crate, doc or skill the app's, the extension's or the CLI's tests read runs those tests", { timeout: 30_000 }, () => {
      const cases: [string, string, string[]][] = [
        ["apps/web/nginx-headers.conf", "ui", ["apps/ui/src/test/security/contentSecurityPolicy.test.ts"]],
        ["apps/desktop/tauri.conf.json", "ui", ["apps/ui/src/test/security/contentSecurityPolicy.test.ts", "apps/ui/src/test/desktop/windowFirstMouse.test.ts", "apps/ui/src/test/chat/messageBubble.test.tsx"]],
        ["apps/extension/public/manifest.json", "ui", ["apps/ui/src/test/security/contentSecurityPolicy.test.ts"]],
        ["apps/desktop/src/hyperdht.rs", "ui", ["apps/ui/src/test/i18n/errorText.test.ts"]],
        ["native/transports/src/iroh_transport.rs", "ui", ["apps/ui/src/test/i18n/errorText.test.ts"]],
        ["apps/web/index.html", "ui", ["apps/ui/src/test/pwa/installPrompt.test.tsx"]],
        ["apps/website/lib/pageMeta.ts", "ui", ["apps/ui/src/test/pwa/installPrompt.test.tsx"]],
        ["packages/sdk/src/app.ts", "cli", ["packages/cli/test/appInit.test.ts"]],
        ["docs/CLI.md", "cli", ["packages/cli/test/agentDocs.test.ts"]],
        ["docs/AI-AGENTS.md", "cli", ["packages/cli/test/agentDocs.test.ts", "packages/cli/test/agentConduct.test.ts"]],
        ["packages/cli/SKILL.md", "cli", ["packages/cli/test/agentDocs.test.ts", "packages/cli/test/agentConduct.test.ts"]],
        ["apps/extension/public/_locales/en/messages.json", "extension", ["apps/extension/test/manifestLocales.test.ts"]],
      ];
      for (const [file, project, readers] of cases) {
        const p = byName(plan({ changed: changed(file), inventory, e2eFiles, codeFiles: tests }).unit)[project];
        expect(p.mode, file).toBe("related");
        expect(p.files, file).toEqual(expect.arrayContaining(readers));
      }
      // A doc none of them reads still runs none of them.
      const names = projects.map((p) => p.name);
      const doc = plan({ changed: changed("docs/TESTING.md"), inventory, e2eFiles, codeFiles: tests }).unit;
      expect(doc.filter((u) => names.includes(u.name)).every((u) => u.mode === "skip")).toBe(true);
    });

    it("every repository file a test reads by name runs that test", { timeout: 30_000 }, () => {
      // `read("x")`, `readFileSync(join(ROOT, "x"))`, `join(import.meta.dirname, "../../..", "x")` and the like: each
      // existing file such a call names must be among the paths plan() sees the test name (namedPaths).
      const reads = /\b(?:read|json|source|root|readFileSync|readdirSync|existsSync|statSync)\(\s*(?:(?:join|resolve)\(\s*[\w.]+(?:\([^()]*\))?\s*,\s*)?((?:["'][^"'`$\n]+["']\s*,\s*)*["'][^"'`$\n]+["'])/g;
      const missed: string[] = [];
      for (const [test, text] of Object.entries(tests)) {
        const dir = test.split("/").slice(0, -1).join("/");
        const named = namedPaths(test, text);
        for (const [, args] of text.matchAll(reads)) {
          const name = [...args.matchAll(/["']([^"']+)["']/g)].map((m) => m[1]).join("/");
          const file = [root, join(root, dir), join(root, test)].map((base) => join(base, name)).find((f) => f.startsWith(`${root}/`) && existsSync(f) && statSync(f).isFile());
          if (!file) continue;
          const path = file.slice(root.length + 1);
          if (!named.some((n) => n.path === path || (n.dir && path.startsWith(`${n.path}/`)))) missed.push(`${test} reads ${path}`);
        }
      }
      expect(Object.keys(tests).length).toBeGreaterThan(1000);
      expect(missed).toEqual([]);
    });
  });

  it("a file whose named paths CI's gates must cover runs the check of them, which reads it from disk", () => {
    // ci-changes.test.ts reads the website's scripts, the packages' code, the crates' Rust and the published documents
    // (with their WISPs' change files) for the paths they name or link to:
    // no import graph shows it. A draft's tier is all the train waits for, so a website script naming an uncovered
    // file went red only in the train's batches (2026-11-03, three in a row). It reads the rest of the site's code too
    // (browser checks, lib, app, components) for the paths they open from a folder.
    const mode = (...files: string[]) => byName(plan({ changed: changed(...files), inventory, e2eFiles }).unit)["ci gates"]?.mode;
    for (const file of ["apps/website/scripts/privacy-hosts.test.mjs", "apps/website/e2e/agents-page.spec.ts", "apps/website/lib/release.ts", "apps/website/app/privacy/page.tsx", "packages/browser/src/proofs/domain.ts", "packages/cli/test/x.test.ts", "apps/extension/src/background.ts", "apps/desktop/src/lib.rs", "native/transports/src/lib.rs", "docs/PROTOCOL.md", "docs/DHT-DELIVERY.md", "docs/wisps/1200-marketplace.md", "docs/wisps/numbering.json", "docs/wisps/changes/1200-marketplace/2026-11-20-files-grant-starts-empty.md"]) {
      expect(mode(file), file).toBe("whole");
    }
    // It also follows every local action the CI workflow and the workflows it calls use: a change to one ran it only
    // in batches. Those workflows themselves run it through the scripts project, which holds it and runs whole.
    expect(mode(".github/actions/node-npm/action.yml")).toBe("whole");
    const scripts = (file: string) => byName(plan({ changed: changed(file), inventory, e2eFiles }).unit).scripts.mode;
    for (const file of [".github/workflows/ci.yml", ".github/workflows/desktop-macos.yml"]) expect(scripts(file), file).toBe("whole");
    for (const file of ["apps/website/app/globals.css", "apps/ui/src/App.tsx", "docs/TESTING.md", "apps/desktop/gen/android/build.gradle.kts"]) expect(mode(file), file).toBe("skip");
  });

  it("Rust runs for the Desktop crates, and Cargo.lock runs it", () => {
    const r = (...files: string[]) => Object.fromEntries(plan({ changed: changed(...files), inventory, e2eFiles }).rust.map((x) => [x.name, x.mode]));
    expect(r("apps/desktop/src/lib.rs")).toEqual({ desktop: "run" });
    expect(r("native/transports/src/lib.rs")).toEqual({ desktop: "run" });
    expect(r("Cargo.lock")).toEqual({ desktop: "run" });
    expect(r("rust-toolchain.toml")).toEqual({ desktop: "run" });
    expect(r("docs/README.md")).toEqual({ desktop: "skip" });
  });

  it("docs run nothing", () => {
    const p = plan({ changed: changed("docs/TESTING.md", "e2e/README.md"), inventory, e2eFiles });
    expect(p.unit.every((u) => u.mode === "skip")).toBe(true);
    expect(p.lint.mode).toBe("skip");
    expect(p.typecheck.every((t) => t.mode === "skip")).toBe(true);
    expect(p.e2e.mode).toBe("skip");
  });

  it("a changed test runs itself", () => {
    const p = plan({ changed: changed("packages/browser/test/nwc.test.ts"), inventory, e2eFiles });
    expect(byName(p.unit).browser).toMatchObject({ mode: "related", files: ["packages/browser/test/nwc.test.ts"] });
    expect(byName(p.unit).core.mode).toBe("skip");
  });

  it("checkPaths flags a pattern no feature matches", () => {
    expect(checkPaths(inventory)).toEqual([]);
    expect(checkPaths({ features: inventory.features, paths: { "src/x.ts": ["payment.*", "groups.create"] } })).toEqual(['paths["src/x.ts"]: "payment.*" matches no feature']);
  });

  it("checkPaths, given the repository's files, flags a glob no file matches", () => {
    // A renamed or deleted file's glob maps nothing: its features are lost for the file that took its place.
    const paths = { "src/gone.ts": ["groups.create"], "src/{a,b}.ts": ["groups.create"] };
    expect(checkPaths({ features: inventory.features, paths }, ["src/a.ts", "src/b.ts"])).toEqual(['paths["src/gone.ts"]: matches no file of the repository']);
    expect(checkPaths({ features: inventory.features, paths })).toEqual([]);
  });

  it("checkPaths flags a brace alternative no file matches, even when another one does", () => {
    // One live alternative hid a renamed file named next to it in the same braces, and its features with it.
    const paths = { "apps/ui/src/{hooks/useOnline.ts,gone/Old.tsx}": ["groups.create"] };
    expect(checkPaths({ features: inventory.features, paths }, ["apps/ui/src/hooks/useOnline.ts"])).toEqual([
      'paths["apps/ui/src/{hooks/useOnline.ts,gone/Old.tsx}"]: "apps/ui/src/gone/Old.tsx" matches no file of the repository',
    ]);
    // A glob nothing matches is named once, not once per alternative.
    expect(checkPaths({ features: inventory.features, paths }, ["src/b.ts"])).toEqual([
      'paths["apps/ui/src/{hooks/useOnline.ts,gone/Old.tsx}"]: matches no file of the repository',
    ]);
  });

  it("checkPaths tests each alternative of every brace group in a glob, wildcards included", () => {
    const paths = { "{a,b}/{c,d}.ts": ["groups.create"], "{src/**,lib/*.ts}": ["groups.create"] };
    const files = ["a/c.ts", "b/c.ts", "src/deep/x.ts", "lib/y.ts"];
    expect(checkPaths({ features: inventory.features, paths }, files)).toEqual(['paths["{a,b}/{c,d}.ts"]: "{a,b}/d.ts" matches no file of the repository']);
    expect(checkPaths({ features: inventory.features, paths }, [...files, "b/d.ts"])).toEqual([]);
    expect(checkPaths({ features: inventory.features, paths }, ["a/c.ts", "a/d.ts", "src/x.ts"])).toEqual([
      'paths["{a,b}/{c,d}.ts"]: "b/{c,d}.ts" matches no file of the repository',
      'paths["{src/**,lib/*.ts}"]: "lib/*.ts" matches no file of the repository',
    ]);
  });

  it("braceAlternatives narrows one group at a time; braces don't nest", () => {
    expect(braceAlternatives("src/x.ts")).toEqual([]);
    expect(braceAlternatives("{a,b}/{c,d}")).toEqual(["a/{c,d}", "b/{c,d}", "{a,b}/c", "{a,b}/d"]);
    expect(braceAlternatives("src/{,x/}a.ts")).toEqual(["src/a.ts", "src/x/a.ts"]);
    // A nested group is no glob globToRegExp reads: checkPaths names it instead of passing it.
    expect(checkPaths({ features: inventory.features, paths: { "{a,{b,c}}": ["groups.create"] } }, ["a", "b"])).toEqual(["glob {b: { without }"]);
  });
});

describe("--unit-group: the draft tier's unit projects over a few runners", () => {
  const names = UNIT_PROJECTS.map((u) => u.name);
  const groups = (count: number) => Array.from({ length: count }, (_, i) => names.filter((n) => unitGroupOf(n, count) === i + 1));
  /** Group i (1-based) of `count`: each project it runs, with its `--shard` there (none: all of it). */
  const runs = (count: number) => Array.from({ length: count }, (_, i) => names.flatMap((n) => unitPartsOf(n, count).filter((p) => p.group === i + 1).map((p) => (p.shard ? `${n} ${p.shard}` : n))));
  /** The plan's unit projects: these run, each with its estimate (the recorded seconds of what it reaches), the rest skip. */
  const planned = (seconds: Record<string, number>) => names.map((name) => (name in seconds ? { name, mode: "related", estimate: { tests: 1, seconds: seconds[name] } } : { name, mode: "skip" }));

  it("puts ui, browser and cli on runners of their own and everything else on the last", () => {
    expect(UNIT_ALONE.filter((n) => !names.includes(n))).toEqual([]);
    expect(groups(4)).toEqual([["ui"], ["browser"], ["cli"], names.filter((n) => !UNIT_ALONE.includes(n))]);
  });

  it("runs the cli in two halves: the first on its own runner, the second beside the small projects on the last", () => {
    expect(UNIT_HALVED).toEqual(["cli", "ui"]);
    expect(UNIT_HALVED.filter((n) => !UNIT_ALONE.includes(n))).toEqual([]);
    // Without the plan's estimates the ui is not cut (unitPartsOf's units: below).
    const [ui, browser, cli, last] = runs(4);
    expect([ui, browser, cli]).toEqual([["ui"], ["browser"], ["cli 1/2"]]);
    expect(last.sort()).toEqual([...names.filter((n) => !UNIT_ALONE.includes(n)), "cli 2/2"].sort());
    // Every other project is in one group, all of it, as before the halves.
    for (const count of [1, 2, 3, 4, 5, 8]) for (const n of names.filter((x) => !UNIT_HALVED.includes(x))) expect(unitPartsOf(n, count)).toEqual([{ group: unitGroupOf(n, count), shard: null }]);
    // With no runner of its own (3 groups or fewer) the cli is not cut: the last group runs all of it.
    for (const count of [1, 2, 3]) expect(unitPartsOf("cli", count)).toEqual([{ group: count, shard: null }]);
  });

  it("runs every project in exactly one group, or each half of it in exactly one, whatever the count", () => {
    for (const count of [1, 2, 3, 4, 5, 8]) expect(groups(count).flat().sort()).toEqual([...names].sort());
    expect(groups(1)).toEqual([names]);
    expect(groups(2)).toEqual([["ui"], names.filter((n) => n !== "ui")]);
    for (const count of [1, 2, 3, 4, 5, 8]) {
      const all = runs(count).flat();
      for (const n of names) {
        const parts = all.filter((r) => r === n || r === `${n} 1/2` || r === `${n} 2/2`).sort();
        expect(parts).toEqual(UNIT_HALVED.includes(n) && !(n in UNIT_HALVED_FROM) && count > 3 ? [`${n} 1/2`, `${n} 2/2`] : [n]);
      }
      // A long ui run: each half in one group, never both in the same one.
      const long = planned({ ui: 760, browser: 1000, cli: 800, core: 600 });
      const halves = unitPartsOf("ui", count, long);
      expect(halves.map((h) => h.shard)).toEqual(count > 1 ? ["1/2", "2/2"] : [null]);
      expect(new Set(halves.map((h) => h.group)).size).toBe(halves.length);
      for (const h of halves) expect(h.group).toBeGreaterThanOrEqual(1);
      for (const h of halves) expect(h.group).toBeLessThanOrEqual(count);
    }
  });

  it("cuts a long UI run in two halves, the second on the group the plan predicts lightest", () => {
    // A core change: all of the UI (760 s recorded), the browser's 1000 s, the cli's 800 s (400 a half): group 3 holds
    // only the cli's first half, lighter than the browser's group and than the last (the cli's other half and core).
    expect(unitPartsOf("ui", 4, planned({ ui: 760, browser: 1000, cli: 800, core: 600 }))).toEqual([{ group: 1, shard: "1/2" }, { group: 3, shard: "2/2" }]);
    // The browser reaches a few files: its group is the lightest (the last group was the only place before).
    expect(unitPartsOf("ui", 4, planned({ ui: 760, browser: 30, cli: 800, core: 600 }))).toEqual([{ group: 1, shard: "1/2" }, { group: 2, shard: "2/2" }]);
    // With a fifth runner, the empty fourth.
    expect(unitPartsOf("ui", 5, planned({ ui: 760, browser: 1000, cli: 800, core: 600 }))).toEqual([{ group: 1, shard: "1/2" }, { group: 4, shard: "2/2" }]);
    // A tie goes to the first: nothing else runs.
    expect(unitPartsOf("ui", 4, planned({ ui: 760 }))).toEqual([{ group: 1, shard: "1/2" }, { group: 2, shard: "2/2" }]);
    // All of it (its config changed) is cut without an estimate.
    expect(unitPartsOf("ui", 4, names.map((name) => ({ name, mode: name === "ui" ? "whole" : "skip" })))).toEqual([{ group: 1, shard: "1/2" }, { group: 2, shard: "2/2" }]);
    // The groups' predictions, a Vitest start each part: the ui's halves in groups 1 and 3, the cli's in 3 and 4.
    const s = UNIT_START_SECONDS;
    expect(unitLoads(planned({ ui: 760, browser: 1000, cli: 800, core: 600 }), 4)).toEqual([380 + s, 1000 + s, 400 + s + 380 + s, 400 + s + 600 + s]);
  });

  it("leaves a short UI run whole on its own runner: a second Vitest start would cost more than it saves", () => {
    expect(UNIT_HALVED_FROM).toEqual({ ui: 180 });
    for (const seconds of [0, 20, UNIT_HALVED_FROM.ui - 1]) expect(unitPartsOf("ui", 4, planned({ ui: seconds, browser: 1000, cli: 800 }))).toEqual([{ group: 1, shard: null }]);
    expect(unitPartsOf("ui", 4, planned({ ui: UNIT_HALVED_FROM.ui }))).toEqual([{ group: 1, shard: "1/2" }, { group: 2, shard: "2/2" }]);
    // No estimate (a plan made without the record): all of it, as before.
    expect(unitPartsOf("ui", 4)).toEqual([{ group: 1, shard: null }]);
    expect(unitPartsOf("ui", 4, names.map((name) => ({ name, mode: "related" })))).toEqual([{ group: 1, shard: null }]);
    expect(unitPartsOf("ui", 1, planned({ ui: 760 }))).toEqual([{ group: 1, shard: null }]);
  });

  it("keeps the cli's halves on groups 3 and 4 whatever the plan predicts", () => {
    for (const units of [[], planned({ ui: 760 }), planned({ ui: 760, browser: 30, cli: 800, core: 600 }), planned({ cli: 10 }), planned({ cli: 5000, ui: 5000 })]) {
      expect(unitPartsOf("cli", 4, units)).toEqual([{ group: 3, shard: "1/2" }, { group: 4, shard: "2/2" }]);
    }
  });

  it("reads <i>/<n> with 1 ≤ i ≤ n", () => {
    expect(parseUnitGroup("2/4")).toEqual({ index: 2, count: 4 });
    expect(parseUnitGroup("1/1")).toEqual({ index: 1, count: 1 });
    for (const bad of ["0/4", "5/4", "2", "2/", "/4", "a/b", "2/4/1", " 2/4", "", undefined]) expect(parseUnitGroup(bad)).toBeNull();
  });

  const script = join(import.meta.dirname, "..", "test-affected.mjs");
  const affected = (...args: string[]) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8", timeout: 60_000 });

  it("refuses a group it cannot read before it plans anything", () => {
    const r = affected("--unit-group", "5/4", "--list");
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("--unit-group 5/4: give <i>/<n>");
  });

  it("plans only its group's projects: a core change in group 1 of 4 runs ui, the others say whose they are", () => {
    const r = affected("--list", "--no-e2e", "--unit-group", "1/4", "--files", "packages/core/src/http.ts");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("unit (vitest): group 1 of 4 (--unit-group)");
    expect(r.stdout).toMatch(/\n {2}related ui +/);
    expect(r.stdout).toMatch(/\n {2}other {3}browser +group 2 runs it \(related: /);
    expect(r.stdout).toMatch(/\n {2}other {3}core +group 4 runs it \(related: /);
  }, 60_000);

  it("says a project nothing reaches is skipped, never that another group runs it", () => {
    // Group 1 of 4 told the author that group 4 runs core's tests, and group 4 skipped them: they ran nowhere.
    const r = affected("--no-e2e", "--no-rust", "--no-lint", "--no-typecheck", "--unit-group", "1/4", "--files", "docs/TESTING.md");
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/\n {2}skip {4}core +nothing it imports changed\n/);
    expect(r.stdout).toContain("· skipped unit core: nothing it imports changed");
    expect(r.stdout).not.toContain("runs it");
  }, 60_000);

  it("plans the cli's halves for a change that reaches it: half 1/2 in group 3, half 2/2 in group 4, neither elsewhere", () => {
    const list = (group: string, file: string) => affected("--list", "--no-e2e", "--no-rust", "--no-lint", "--no-typecheck", "--unit-group", group, "--files", file);
    const [g1, g3, g4] = ["1/4", "3/4", "4/4"].map((g) => list(g, "packages/cli/src/args.ts"));
    for (const r of [g1, g3, g4]) expect(r.status).toBe(0);
    expect(g3.stdout).toMatch(/\n {2}related cli +half 1\/2 \(vitest --shard; group 4 runs 2\/2\): /);
    expect(g4.stdout).toMatch(/\n {2}related cli +half 2\/2 \(vitest --shard; group 3 runs 1\/2\): /);
    expect(g1.stdout).toMatch(/\n {2}other {3}cli +groups 3 and 4 run it in halves \(related: /);
    // A change the cli never sees plans as before: no half anywhere, and a skipped cli says so in every group (a leaf
    // of the UI, which reaches too few UI tests to cut them).
    const [u3, u4] = ["3/4", "4/4"].map((g) => list(g, "apps/ui/src/desktop/lnurlFetch.ts"));
    for (const r of [u3, u4]) {
      expect(r.status).toBe(0);
      expect(r.stdout).toMatch(/\n {2}skip {4}cli +nothing it imports changed\n/);
      expect(r.stdout).not.toContain("half");
    }
  }, 120_000);

  it("plans a core change's UI run in halves: 1/2 in group 1, 2/2 in the group every runner predicts lightest", () => {
    // packages/core/src/text.ts reaches most of the UI's tests: one runner ran its 795 files for 8.5 minutes.
    const list = (group: string, file: string) => affected("--list", "--no-e2e", "--no-rust", "--no-lint", "--no-typecheck", "--unit-group", group, "--files", file);
    const out = ["1/4", "2/4", "3/4", "4/4"].map((g) => list(g, "packages/core/src/text.ts"));
    for (const r of out) expect(r.status).toBe(0);
    const second = Number(/\n {2}related ui +half 1\/2 \(vitest --shard; group (\d) runs 2\/2\): /.exec(out[0].stdout)?.[1]);
    expect([2, 3, 4]).toContain(second);
    expect(out[second - 1].stdout).toMatch(/\n {2}related ui +half 2\/2 \(vitest --shard; group 1 runs 1\/2\): /);
    for (const [i, r] of out.entries()) if (i !== 0 && i !== second - 1) expect(r.stdout).toMatch(new RegExp(`\\n {2}other {3}ui +groups 1 and ${second} run it in halves \\(related: `));
    // Every runner predicts the same, and the half went where the others' load was least.
    const predicted = out.map((r) => /\n {2}groups {2}predicted (.*) \(recorded seconds/.exec(r.stdout)?.[1]);
    expect(new Set(predicted).size).toBe(1);
    const loads = predicted[0]!.split(", ").map((g) => Number(/ (\d+) s$/.exec(g)?.[1]));
    // Group 1 runs the ui's first half alone: the second takes as long, a start included.
    const without = loads.map((l, i) => (i === second - 1 ? l - loads[0] : l));
    for (const g of [2, 3, 4]) expect(without[second - 1]).toBeLessThanOrEqual(without[g - 1] + 2);
    // The cli's halves stay on groups 3 and 4.
    expect(out[2].stdout).toMatch(/\n {2}related cli +half 1\/2 \(vitest --shard; group 4 runs 2\/2\): /);
  }, 120_000);

  it("estimates a run by the imports left at run time: a test reached only through `import type` is not counted", () => {
    // esbuild drops type-only imports, so `vitest related` never follows them. Counted, a change to
    // packages/browser/src/devices/turn.ts put 806 UI files (838 s) in the estimate and cut the UI in halves; the two
    // halves ran 6 and 8 files.
    const files: Record<string, string> = {
      "packages/browser/src/turn.ts": "export type Turn = { at: number };\nexport const turn = () => 1;",
      "packages/browser/src/types.ts": `import type { Turn } from "./turn";\nexport type Shared = { turn: Turn };`,
      "packages/browser/src/names.ts": `import { type Turn } from "./turn";\nexport type { Turn } from "./turn";\nexport const name = (t: Turn) => String(t.at);`,
      "packages/browser/src/run.ts": `import { type Turn, turn } from "./turn";\nexport const run = (): Turn => ({ at: turn() });`,
      "packages/browser/test/types.test.ts": `import type { Shared } from "../src/types";\nimport { name } from "../src/names";`,
      "packages/browser/test/run.test.ts": `import { run } from "../src/run";`,
      "packages/browser/test/turn.test.ts": `import { turn } from "../src/turn";`,
    };
    const seconds = { "packages/browser/test/types.test.ts": 600, "packages/browser/test/run.test.ts": 10, "packages/browser/test/turn.test.ts": 5 };
    const unit = { mode: "related", tests: ["packages/browser/test/**"], files: ["packages/browser/src/turn.ts"] };
    expect(unitEstimate(unit, files, seconds)).toEqual({ tests: 2, seconds: 15 });
    // What the plan hands vitest itself (a test outside a project's sources) still follows every import.
    expect(testsReaching(["packages/browser/src/turn.ts"], files, ["packages/browser/test/**"])).toEqual(["packages/browser/test/run.test.ts", "packages/browser/test/turn.test.ts", "packages/browser/test/types.test.ts"]);
    expect(withoutTypeImports(`import type * as T from "./a";\nexport type * from "./b";\nimport x, { type Y } from "./c";\nimport { type Z } from "./d";`)).toBe(`;\n;\nimport x, { type Y } from "./c";\n;`);
  });

  it("is what ci.yml's draft tier runs: one runner per group, each project of UNIT_ALONE on its own", () => {
    const ci = readFileSync(join(import.meta.dirname, "..", "..", "..", ".github", "workflows", "ci.yml"), "utf8");
    const job = /^ {2}affected-tests:\n((?: {4}.*\n|\n)+)/m.exec(ci)?.[1] ?? "";
    const list = /^ {8}group: \[([\d, ]+)\]$/m.exec(job)?.[1].split(",").map(Number) ?? [];
    const count = list.length;
    expect(list).toEqual(Array.from({ length: count }, (_, i) => i + 1));
    expect(count).toBeGreaterThan(UNIT_ALONE.length);
    expect(job).toContain(`name: Affected unit tests (draft \${{ matrix.group }}/${count})`);
    expect(job).toMatch(new RegExp(`run: node tools/scripts/test-affected\\.mjs .*--unit-group \\$\\{\\{ matrix\\.group \\}\\}/${count}( |$)`, "m"));
    // CI Success gets one result for every group: it names the range, and each group names its own failures.
    expect(ci).toContain(`check "Affected unit tests (draft 1/${count} to ${count}/${count})" "$AFFECTED" "$AFFECTED_GATE" "one or more groups"`);
  });

  it("names, in CI, its group's job and each unit project that failed, the job the run page shows", () => {
    const bin = mkdtempSync(join(tmpdir(), "affected-npx-"));
    try {
      // Every vitest run fails at once.
      writeFileSync(join(bin, "npx"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      const run = (env: Record<string, string>) =>
        spawnSync(process.execPath, [script, "--no-e2e", "--no-rust", "--no-lint", "--no-typecheck", "--unit-group", "1/4", "--files", "packages/core/src/http.ts"], {
          encoding: "utf8",
          timeout: 60_000,
          env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}`, ...env },
        });
      const ci = run({ GITHUB_ACTIONS: "true" });
      expect(ci.status).toBe(1);
      // packages/core/src/http.ts reaches enough of the UI to cut it: group 1 runs its first half.
      expect(ci.stdout.split("\n").filter((l) => l.startsWith("::error::"))).toEqual(["::error::Affected unit tests (draft 1/4): unit ui (half 1/2) failed"]);
      // Not in a terminal.
      expect(run({ GITHUB_ACTIONS: "" }).stdout).not.toContain("::error::");
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  }, 60_000);

  it("reads a changed or new file whose name has a non-ASCII character or a space as it is, and plans its project", () => {
    // Git quotes such a name in a plain list ("caf\303\251"): no file on disk by that name, so it read as deleted and
    // the UI's tests were skipped. A throwaway repository with the script and what it reads.
    const repo = join(import.meta.dirname, "..", "..", "..");
    const dir = mkdtempSync(join(tmpdir(), "affected-names-"));
    try {
      const copied = ["tools/scripts/test-affected.mjs", "tools/scripts/affected", "e2e/infra/env.mjs", "e2e/features.json", "tools/scripts/integration-tests.json", "tools/scripts/test-durations.json", "package.json"];
      for (const path of copied) cpSync(join(repo, path), join(dir, path), { recursive: true });
      mkdirSync(join(dir, "apps/ui/src/test"), { recursive: true });
      writeFileSync(join(dir, "apps/ui/src/naïve.ts"), "export const a = 1;\n");
      const git = (...args: string[]) => {
        const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8" });
        expect(r.status, r.stderr).toBe(0);
      };
      git("init", "-q", "-b", "dev");
      git("add", "-A");
      git("commit", "-qm", "base");
      // A tracked file changed, and a test file not added yet.
      writeFileSync(join(dir, "apps/ui/src/naïve.ts"), "export const a = 2;\n");
      writeFileSync(join(dir, "apps/ui/src/test/café plan.test.ts"), "it('runs', () => {});\n");
      const r = spawnSync(process.execPath, ["tools/scripts/test-affected.mjs", "--base", "HEAD", "--list", "--no-e2e", "--no-rust", "--no-lint", "--no-typecheck", "--no-stack"], {
        cwd: dir,
        encoding: "utf8",
        timeout: 60_000,
      });
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain("2 changed file(s)");
      expect(r.stdout).toContain("\n    apps/ui/src/naïve.ts\n    apps/ui/src/test/café plan.test.ts\n");
      expect(r.stdout).toMatch(/\n {2}related ui +vitest related over 2 changed file\(s\) \(1 test file\(s\) among them\)\n/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("the cli's and the UI's halves (tools/vitest.shards.ts): vitest --shard cut by time", () => {
  const repo = join(import.meta.dirname, "..", "..", "..");
  const cliTests = (readdirSync(join(repo, "packages/cli/test"), { recursive: true }) as string[]).filter((f) => f.endsWith(".test.ts")).map((f) => `packages/cli/test/${f}`).sort();
  const seconds: Record<string, number> = JSON.parse(readFileSync(join(repo, "tools/scripts/test-durations.json"), "utf8"));
  // A file the record lacks weighs what shardByTime weighs it, the record's median: weighed 0.3 s here, a pull request
  // adding one CLI test could make the first half the lighter by this count only, and fail every run of it.
  const known = Object.values(seconds).sort((x, y) => x - y);
  const typical = known[Math.floor(known.length / 2)];
  const load = (files: string[]) => files.reduce((sum, f) => sum + (seconds[f] ?? typical), 0);
  const NEW_CLI_TESTS = ["aNew", "cashuWithdrawOnchainWayOn", "mNew", "zNew"].map((name) => `packages/cli/test/${name}.test.ts`);

  it("gives every file to exactly one half, the same split whatever order the files come in", () => {
    const [a, b] = [1, 2].map((i) => shardByTime(cliTests, seconds, i, 2));
    expect(a.length).toBeGreaterThan(0);
    expect(b.length).toBeGreaterThan(0);
    expect([...a, ...b].sort()).toEqual(cliTests);
    expect(a.filter((f) => b.includes(f))).toEqual([]);
    expect(shardByTime([...cliTests].reverse(), seconds, 1, 2).sort()).toEqual([...a].sort());
    for (const count of [1, 3, 5]) expect(Array.from({ length: count }, (_, i) => shardByTime(cliTests, seconds, i + 1, count)).flat().sort()).toEqual(cliTests);
  });

  it("evens the halves' recorded time out to within the heaviest file, the first the heavier", () => {
    // As today, and with a CLI test a pull request adds that the record does not have yet.
    for (const files of [cliTests, ...NEW_CLI_TESTS.filter((f) => !cliTests.includes(f)).map((f) => [...cliTests, f])]) {
      const [a, b] = [1, 2].map((i) => shardByTime(files, seconds, i, 2));
      const heaviest = Math.max(...files.map((f) => seconds[f] ?? 0));
      expect(load(a)).toBeGreaterThanOrEqual(load(b));
      expect(load(a) - load(b)).toBeLessThanOrEqual(heaviest);
    }
    // Two slow files and many quick ones: Vitest's split by count put both slow ones in one half.
    const toy = { "s1.test.ts": 100, "s2.test.ts": 100, ...Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`q${i}.test.ts`, 1])) };
    const halves = [1, 2].map((i) => shardByTime(Object.keys(toy), toy, i, 2));
    expect(halves.map((h) => h.filter((f) => f.startsWith("s")).length)).toEqual([1, 1]);
    expect(halves.map((h) => h.length)).toEqual([6, 6]);
    // Files of no measurable time (0 s recorded) still spread over both halves (on a tie of load, to the one with fewer).
    const quick = { "a.test.ts": 0, "b.test.ts": 0, "c.test.ts": 0, "d.test.ts": 0, "e.test.ts": 0 };
    expect([1, 2].map((i) => shardByTime(Object.keys(quick), quick, i, 2).length)).toEqual([3, 2]);
  });

  it("is what the cli's Vitest shards with, and keeps only the specs of its half", async () => {
    const config = readFileSync(join(repo, "packages/cli/vitest.config.ts"), "utf8");
    expect(config).toContain('import { TimedShards } from "../../tools/vitest.shards.ts"');
    expect(config).toMatch(/sequence: \{ sequencer: TimedShards \}/);
    const specs = cliTests.map((f) => ({ moduleId: join(repo, f) }));
    const half = async (index: number) => {
      const sequencer = new TimedShards({ config: { shard: { index, count: 2 } } } as never);
      return (await sequencer.shard(specs as never)).map((s) => (s as unknown as { moduleId: string }).moduleId);
    };
    const [a, b] = [await half(1), await half(2)];
    expect([...a, ...b].sort()).toEqual(specs.map((s) => s.moduleId).sort());
    expect(a.map((m) => m.slice(repo.length + 1)).sort()).toEqual([...shardByTime(cliTests, seconds, 1, 2)].sort());
  });

  it("is what the UI's Vitest shards with too: two halves of every UI test file, each once, evened by time", async () => {
    // The draft tier cuts a long UI run (all ~795 files for a core change) in two; without this, `--shard` cut by path hash.
    const config = readFileSync(join(repo, "apps/ui/vitest.ui.config.ts"), "utf8");
    expect(config).toContain('import { TimedShards } from "../../tools/vitest.shards.ts"');
    expect(config).toMatch(/sequence: \{ sequencer: TimedShards \}/);
    const uiTests = [
      ...(readdirSync(join(repo, "apps/ui/src"), { recursive: true }) as string[]).map((f) => `apps/ui/src/${f}`),
      ...(readdirSync(join(repo, "packages/react/test"), { recursive: true }) as string[]).map((f) => `packages/react/test/${f}`),
    ].filter((f) => /\.test\.tsx?$/.test(f)).sort();
    // The record holds the UI's files by repository path, as the sequencer looks them up.
    expect(uiTests.filter((f) => f in seconds).length).toBeGreaterThan(uiTests.length * 0.9);
    const specs = uiTests.map((f) => ({ moduleId: join(repo, f) }));
    const half = async (index: number) => {
      const sequencer = new TimedShards({ config: { shard: { index, count: 2 } } } as never);
      return (await sequencer.shard(specs as never)).map((s) => (s as unknown as { moduleId: string }).moduleId.slice(repo.length + 1));
    };
    const [a, b] = [await half(1), await half(2)];
    expect(a.length).toBeGreaterThan(0);
    expect(b.length).toBeGreaterThan(0);
    expect(a.filter((f) => b.includes(f))).toEqual([]);
    expect([...a, ...b].sort()).toEqual(uiTests);
    const heaviest = Math.max(...uiTests.map((f) => seconds[f] ?? 0));
    expect(Math.abs(load(a) - load(b))).toBeLessThanOrEqual(heaviest);
  });

  it("says so when its half gets none of the files, which the other half runs", async () => {
    // A change reaching one CLI test: Vitest's own line for the empty half ("No affected test files found") read as if
    // the test ran nowhere.
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const specs = [{ moduleId: join(repo, cliTests[0]) }];
      const half = (index: number) => new TimedShards({ config: { shard: { index, count: 2 } } } as never).shard(specs as never);
      expect(await half(1)).toHaveLength(1);
      expect(log).not.toHaveBeenCalled();
      expect(await half(2)).toEqual([]);
      expect(log).toHaveBeenCalledWith("--shard=2/2 (cut by time, tools/vitest.shards.ts): none of the 1 test file(s) here, the other half runs them");
    } finally {
      log.mockRestore();
    }
  });
});

describe("the real inventory", () => {
  const real = JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "..", "e2e", "features.json"), "utf8"));
  it("has a paths map whose every pattern names a feature and matches a file", () => {
    expect(Object.keys(real.paths ?? {}).length).toBeGreaterThan(0);
    expect(checkPaths(real, knownFiles(join(import.meta.dirname, "..", "..", "..")))).toEqual([]);
  });
});
