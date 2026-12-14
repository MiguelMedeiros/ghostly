import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { readAppBundle } from "@ghostly/core";
import { error, ghostly, ok } from "./support/cli";
// covers: apps.bundle

/*
 * `app init` (WISP 1200, Apps · Publishing): the folder it writes is one `app publish` signs as it is and `app verify`
 * accepts, its page type checks against `@ghostlytools/sdk/app`, and it never writes over a file without `--force`.
 */

const tmp = () => mkdtempSync(join(tmpdir(), "ghostly-app-init-"));
const TEMPLATE = ["README.md", "ghostly-app.json", "index.html"];

describe("app init", () => {
  it("writes an app that app publish signs and app verify accepts", async () => {
    const root = tmp();
    const dir = join(root, "demo");
    const made = ok(await ghostly(["app", "init", dir]));
    expect(made).toMatchObject({ dir, name: "demo", title: "Demo", files: ["ghostly-app.json", "index.html", "README.md"] });
    expect(readdirSync(dir).sort()).toEqual(TEMPLATE);
    const source = JSON.parse(readFileSync(join(dir, "ghostly-app.json"), "utf8")) as Record<string, unknown>;
    expect(source).toMatchObject({ name: "demo", title: "Demo", view: "chat", entry: "index.html", permissions: ["chat"] });
    // What publish writes itself is left out.
    for (const key of ["publisher", "sequence", "files"]) expect(source).not.toHaveProperty(key);

    const published = ok(await ghostly(["app", "publish", dir, "--key", join(root, "publisher.key")]));
    expect(published).toMatchObject({ name: "demo", sequence: 1, files: ["README.md", "index.html"], keyCreated: true });
    const verified = ok(await ghostly(["app", "verify", join(dir, "app.ghostlyapp")]));
    expect(verified).toMatchObject({ valid: true, ref: published.ref, digest: published.digest, name: "demo", title: "Demo" });
    const read = readAppBundle(new Uint8Array(readFileSync(join(dir, "app.ghostlyapp"))));
    if (!read.ok) throw new Error(read.reason);
    expect(new TextDecoder().decode(read.bundle.files.get("index.html"))).toBe(readFileSync(join(dir, "index.html"), "utf8"));
  });

  it("takes the name and the title given, and puts the title in the page as text", async () => {
    const dir = join(tmp(), "Some Folder");
    const title = `Tic <b>&</b> "Toe"`;
    ok(await ghostly(["app", "init", dir, "--name", "tic-tac-toe", "--title", title]));
    expect(JSON.parse(readFileSync(join(dir, "ghostly-app.json"), "utf8"))).toMatchObject({ name: "tic-tac-toe", title });
    const page = readFileSync(join(dir, "index.html"), "utf8");
    expect(page).toContain("<title>Tic &lt;b&gt;&amp;&lt;/b&gt; &quot;Toe&quot;</title>");
    expect(page).not.toContain("<b>&</b>");
    ok(await ghostly(["app", "publish", dir, "--key", join(tmp(), "publisher.key")]));
  });

  it("names the app after the folder", async () => {
    const dir = join(tmp(), "My Game_2");
    expect(ok(await ghostly(["app", "init", dir]))).toMatchObject({ name: "my-game-2", title: "My game 2" });
  });

  it("says the next command with the folder quoted for a shell when it needs it", async () => {
    const root = tmp();
    for (const folder of ["Bad Name", "a$b", "a`b`", "plain-folder"]) {
      const dirArg = join(root, folder);
      const result = await ghostly(["app", "init", dirArg]);
      const { next } = ok(result) as { next: string };
      // Printed as it is: no backslash a copy from the answer would carry into the shell.
      expect(result.stdout).toContain(`"next":"${next}"`);
      // The words a POSIX shell reads in the command, up to the key the person fills in.
      const command = next.slice(0, next.indexOf(" --key "));
      const words = execFileSync("sh", ["-c", `printf '%s\\0' ${command}`], { encoding: "utf8" }).split("\0").slice(0, -1);
      expect(words).toEqual(["ghostly", "app", "publish", dirArg]);
    }
    expect(ok(await ghostly(["app", "init", join(root, "plain")])).next).toBe(`ghostly app publish ${join(root, "plain")} --key <a key file outside ${join(root, "plain")}>`);
  });

  it("says the next command for a folder that starts with a dash as one the command takes, and it publishes", async () => {
    const root = tmp();
    for (const folder of ["-myapp", "--app", "-my app"]) {
      const result = await ghostly(["app", "init", "--", folder], { cwd: root });
      const { next, dir } = ok(result) as { next: string; dir: string };
      expect(dir).toBe(join(realpathSync(root), folder));
      // The line as a POSIX shell reads it, the key filled in: run through the CLI's own parser, it publishes that folder.
      const line = next.replace(/<a key file outside [^>]*>/, join(root, `${folder}.key`).replace(/\\/g, "\\\\").replace(/ /g, "\\ "));
      const words = execFileSync("sh", ["-c", `printf '%s\\0' ${line}`], { encoding: "utf8" }).split("\0").slice(0, -1);
      expect(words.slice(0, 3), next).toEqual(["ghostly", "app", "publish"]);
      expect(words[3]!.startsWith("-"), next).toBe(false);
      expect(ok(await ghostly(words.slice(1), { cwd: root })), next).toMatchObject({ sequence: 1, out: join(dir, "app.ghostlyapp") });
    }
  });

  it("says the next command with the folder as sh and zsh both read it, the same folder, and the CLI publishes it", async () => {
    const shells = ["sh", ...["/bin/zsh", "/usr/bin/zsh"].filter((zsh) => existsSync(zsh)).slice(0, 1)];
    // zsh reads `=ls` as /bin/ls and `~bob` as bob's home: those stay quoted, a `-` gets `./`, a plain one stays bare.
    const folders = ["myapp", "My App", "-myapp", "--app", "-my app", "=app", "=ls", "~bob/app", "a~b", "$HOME", "a`id`b", "x!y", "café", "日本"];
    for (const folder of folders) {
      const root = tmp();
      // `~user/…` is a usage error unless it is there under this folder (userPath).
      if (folder.startsWith("~bob/")) mkdirSync(join(root, folder), { recursive: true });
      const { next, dir } = ok(await ghostly(["app", "init", "--name", "demo", "--", folder], { cwd: root })) as { next: string; dir: string };
      expect(dir).toBe(join(realpathSync(root), folder));
      if (/^=|~/.test(folder)) expect(next, folder).toBe(`ghostly app publish '${folder}' --key <a key file outside '${folder}'>`);
      const key = join(tmp(), "publisher.key");
      const line = next.replace(/<a key file outside [^>]*>/, key);
      let words: string[] = [];
      for (const shell of shells) {
        words = execFileSync(shell, ["-c", `printf '%s\\0' ${line}`], { cwd: root, encoding: "utf8" }).split("\0").slice(0, -1);
        expect(words, `${shell}: ${next}`).toEqual(["ghostly", "app", "publish", folder.startsWith("-") ? `./${folder}` : folder, "--key", key]);
      }
      expect(ok(await ghostly(words.slice(1), { cwd: root })), next).toMatchObject({ name: "demo", sequence: 1, out: join(dir, "app.ghostlyapp") });
    }
    // An empty folder is no folder: refused, no line said.
    expect(error(await ghostly(["app", "init", "--", ""], { cwd: tmp() }), "usage", 2).message).toContain("Missing <dir>");
  }, 120_000);

  it("says the next command as it pastes from the printed answer, never with a folder the JSON escapes", async () => {
    const root = tmp();
    for (const folder of ["it's mine", "x'; echo HI #", 'say "hi"', "back\\slash", "two\nlines"]) {
      const dirArg = join(root, folder);
      const result = await ghostly(["app", "init", dirArg]);
      const { next, dir } = ok(result) as { next: string; dir: string };
      // What the person reads and copies: the printed text between the quotes, not the parsed value.
      const shown = /"next":"((?:[^"\\]|\\.)*)"/.exec(result.stdout)![1];
      expect(shown).toBe(next);
      expect(next).toBe("ghostly app publish <the folder> --key <a key file outside it>");
      expect(dir).toBe(resolve(dirArg));
    }
  });

  it("writes nothing over a file that is there, unless --force", async () => {
    const dir = tmp();
    writeFileSync(join(dir, "index.html"), "mine");
    writeFileSync(join(dir, "notes.txt"), "kept");
    const refused = error(await ghostly(["app", "init", dir, "--name", "demo"]), "refused", 1) as { message: string; details?: { reason: string; files: string[] } };
    expect(refused.details).toEqual({ reason: "exists", files: ["index.html"] });
    expect(readFileSync(join(dir, "index.html"), "utf8")).toBe("mine");
    expect(readdirSync(dir).sort()).toEqual(["index.html", "notes.txt"]);

    expect(ok(await ghostly(["app", "init", dir, "--name", "demo", "--force"]))).toMatchObject({ replaced: ["index.html"] });
    expect(readFileSync(join(dir, "index.html"), "utf8")).toContain("<title>Demo</title>");
    expect(readFileSync(join(dir, "notes.txt"), "utf8")).toBe("kept");
    expect(readdirSync(dir).sort()).toEqual([...TEMPLATE, "notes.txt"]);
  });

  it("refuses a name or a title no manifest takes, and writes nothing", async () => {
    const root = tmp();
    expect(error(await ghostly(["app", "init", join(root, "a"), "--name", "Bad Name"]), "usage", 2).message).toContain("--name");
    expect(error(await ghostly(["app", "init", join(root, "b"), "--title", "x".repeat(41)]), "usage", 2).message).toContain("--title");
    // A folder whose name has no letter to start an app's name with.
    expect(error(await ghostly(["app", "init", join(root, "123")]), "usage", 2).message).toContain("--name");
    expect(readdirSync(root)).toEqual([]);
    mkdirSync(join(root, "c"));
    writeFileSync(join(root, "c", "file"), "");
    expect(error(await ghostly(["app", "init", join(root, "c", "file"), "--name", "demo"]), "bad_request", 1).message).toContain("is a file");
    expect(existsSync(join(root, "c", "file", "index.html"))).toBe(false);
  });

  it("has a README whose steps, in order, end in a published app: the SDK is installed outside the published folder", async () => {
    const root = tmp();
    const dir = join(root, "demo");
    ok(await ghostly(["app", "init", dir]));
    const readme = readFileSync(join(dir, "README.md"), "utf8");
    const writeIt = readme.slice(readme.indexOf("## Write it"), readme.indexOf("## Build"));
    const install = /^npm install --save-dev(?: --prefix (\S+))? @ghostlytools\/sdk$/m.exec(writeIt);
    expect(install).not.toBeNull();
    // What the install leaves, offline: the package files and a node_modules of the SDK and its dependencies.
    const at = resolve(dir, install![1] ?? ".");
    // The editor still finds the types: node_modules is in the app's folder or one above it.
    expect(relative(at, dir).startsWith("..")).toBe(false);
    writeFileSync(join(at, "package.json"), "{}\n");
    writeFileSync(join(at, "package-lock.json"), "{}\n");
    const sdk = join(at, "node_modules", "@ghostlytools", "sdk");
    mkdirSync(sdk, { recursive: true });
    for (let i = 0; i < 100; i++) writeFileSync(join(sdk, `file${i}.d.ts`), "export {};\n");

    const published = ok(await ghostly(["app", "publish", dir, "--key", join(root, "publisher.key")]));
    expect(published).toMatchObject({ name: "demo", files: ["README.md", "index.html"] });
  });

  it("writes a page whose script type checks against @ghostlytools/sdk/app", async () => {
    const dir = join(tmp(), "demo");
    ok(await ghostly(["app", "init", dir]));
    const page = readFileSync(join(dir, "index.html"), "utf8");
    const script = /<script type="module">\n([\s\S]*?)<\/script>/.exec(page)?.[1];
    expect(script).toContain(`import('@ghostlytools/sdk/app').MiniAppApi`);
    const file = join(dir, "page.js");
    writeFileSync(file, script!);
    const program = ts.createProgram([file], {
      // As the page runs it: `<script type="module">` has a scope of its own.
      moduleDetection: ts.ModuleDetectionKind.Force,
      allowJs: true, checkJs: true, noEmit: true, strict: true, skipLibCheck: true, target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, lib: ["lib.es2022.d.ts", "lib.dom.d.ts"], types: [],
      paths: { "@ghostlytools/sdk/app": [resolve(import.meta.dirname, "../../sdk/src/app.ts")] },
    });
    const problems = ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
    expect(problems).toEqual([]);
  });
});
