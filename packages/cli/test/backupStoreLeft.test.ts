import { mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ApiContext } from "../src/apiKit";
import { BACKUP_METHODS } from "../src/backup";
import { profilePaths } from "../src/profiles";
import { ghostly, home, ok, Running } from "./support/cli";
import { isolatedNetworkEnv } from "./support/network";
// covers: headless.backup, headless.daemon, headless.cli

/*
 * The store a backup writes for itself into the profile's db folder (every message, key and setting, in the clear)
 * goes on every way the backup ends: one that fails, one stopped with Ctrl-C (a one-shot leaves before its own cleanup
 * ran), and one whose process was killed (gone at the profile's next start). Left there, it outlived what the person
 * deleted since. The half-written backup beside --out goes with it.
 */
function profile(name: string) {
  const dir = home(name);
  const paths = { dir, db: join(dir, "db"), files: join(dir, "files") };
  mkdirSync(paths.db, { recursive: true });
  mkdirSync(paths.files, { recursive: true });
  return paths;
}

const backup = (paths: ReturnType<typeof profile>, store: { exportSnapshot(path: string): Promise<void> }) =>
  BACKUP_METHODS["profile.backup"]({ runtime: { paths, store } } as unknown as ApiContext, { path: join(paths.dir, "out.ghostly-backup"), noPassphrase: true });

describe("a backup that fails", () => {
  it("on a file it cannot read the size of, after the store's export, leaves no store behind", async () => {
    const paths = profile("backup-loop-file");
    // A link to itself: its stat fails (ELOOP), and not as a file gone meanwhile, which the walk leaves out.
    symlinkSync(join(paths.files, "f1"), join(paths.files, "f1"));
    await expect(backup(paths, { exportSnapshot: async (path) => writeFileSync(path, "STORE", { mode: 0o600 }) })).rejects.toThrow(/ELOOP/);
    expect(readdirSync(paths.db)).toEqual([]);
    expect(readdirSync(paths.dir).sort()).toEqual(["db", "files"]);
  });

  it("in the middle of writing the store (a disk full) leaves no part of it behind", async () => {
    const paths = profile("backup-store-cut");
    const exportSnapshot = async (path: string) => {
      const file = await open(path, "w", 0o600);
      try { await file.write("STORE-PART"); } finally { await file.close(); }
      throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
    };
    await expect(backup(paths, { exportSnapshot })).rejects.toThrow();
    expect(readdirSync(paths.db)).toEqual([]);
  });

  // A folder it may not write: the backup fails to open its half-written file there, after the store's export. A name
  // too long for that file (`<path>.partial-<pid>-<hex>`, as it was) also failed to remove it, and kept the store.
  const locked = (paths: ReturnType<typeof profile>) => {
    mkdirSync(join(paths.dir, "ro"), { mode: 0o500 });
    return join(paths.dir, "ro", "out.ghostly-backup");
  };

  it("into a folder it may not write leaves no store behind, and fails with the open's error on --out's name", async () => {
    const paths = profile("backup-locked-folder");
    const store = { exportSnapshot: async (path: string) => writeFileSync(path, "STORE", { mode: 0o600 }) };
    const out = locked(paths);
    await expect(BACKUP_METHODS["profile.backup"]({ runtime: { paths, store } } as unknown as ApiContext, { path: out, noPassphrase: true }))
      .rejects.toMatchObject({ code: "EACCES", syscall: "open", path: out });
    expect(readdirSync(paths.db)).toEqual([]);
    expect(readdirSync(join(paths.dir, "ro"))).toEqual([]);
  });

  it("into a folder it may not write, the process leaving meanwhile, still removes the store", async () => {
    const paths = profile("backup-locked-folder-exit");
    let exported!: () => void, release!: () => void;
    const ready = new Promise<void>((done) => { exported = done; }), gate = new Promise<void>((done) => { release = done; });
    const exportSnapshot = async (path: string) => { writeFileSync(path, "STORE", { mode: 0o600 }); exported(); await gate; };
    const running = BACKUP_METHODS["profile.backup"]({ runtime: { paths, store: { exportSnapshot } } } as unknown as ApiContext, { path: locked(paths), noPassphrase: true });
    running.catch(() => {});
    await ready;
    // What the process's exit runs, the backup still under way.
    const removeLeft = process.listeners("exit").find((listener) => listener.name === "removeLeft") as () => void;
    expect(removeLeft).toBeTypeOf("function");
    expect(() => removeLeft()).not.toThrow();
    expect(readdirSync(paths.db)).toEqual([]);
    release();
    await expect(running).rejects.toThrow();
  });
});

describe("a backup's start", () => {
  it("removes a half-written backup beside --out that a process gone since left, and not a live one's", async () => {
    const paths = profile("backup-partial-dead");
    const out = join(paths.dir, "out.ghostly-backup");
    // As older CLIs named it, and as this one does (any backup's into the folder); a live process's (this one's parent) stays.
    writeFileSync(`${out}.partial-999999999`, "STORE", { mode: 0o600 });
    writeFileSync(`${out}.partial-999999999-0a1b2c3d4e5f`, "STORE", { mode: 0o600 });
    writeFileSync(join(paths.dir, ".ghostly-backup-999999999-0a1b2c3d4e5f.partial"), "STORE", { mode: 0o600 });
    writeFileSync(`${out}.partial-${process.ppid}-0a1b2c3d4e5f`, "LIVE", { mode: 0o600 });
    writeFileSync(join(paths.dir, `.ghostly-backup-${process.ppid}-0a1b2c3d4e5f.partial`), "LIVE", { mode: 0o600 });
    writeFileSync(join(paths.dir, "other.partial-999999999-0a1b2c3d4e5f"), "OTHER", { mode: 0o600 });
    await backup(paths, { exportSnapshot: async (path) => writeFileSync(path, "STORE", { mode: 0o600 }) });
    expect(readdirSync(paths.dir).sort()).toEqual([`.ghostly-backup-${process.ppid}-0a1b2c3d4e5f.partial`, "db", "files", "other.partial-999999999-0a1b2c3d4e5f", `out.ghostly-backup`, `out.ghostly-backup.partial-${process.ppid}-0a1b2c3d4e5f`]);
  });

  // In a folder others write to (/tmp), another account's stopped backup (its file not this account's to remove, EPERM),
  // or a folder under that name (EISDIR), failed every backup into it, with no backup written.
  it("writes the backup when a half-written one beside --out cannot be removed", async () => {
    const paths = profile("backup-partial-stuck");
    mkdirSync(join(paths.dir, ".ghostly-backup-999999999-0a1b2c3d4e5f.partial"));
    await backup(paths, { exportSnapshot: async (path) => writeFileSync(path, "STORE", { mode: 0o600 }) });
    expect(readdirSync(paths.dir).sort()).toEqual([".ghostly-backup-999999999-0a1b2c3d4e5f.partial", "db", "files", "out.ghostly-backup"]);
  });
});

describe("a profile's start", { timeout: 120_000 }, () => {
  const env = { ...isolatedNetworkEnv(), GHOSTLY_WEBRTC: "0" };
  const before: Record<string, string | undefined> = {};
  beforeAll(() => { for (const [key, value] of Object.entries(env)) { before[key] = process.env[key]; process.env[key] = value; } });
  afterAll(() => { for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });

  it("removes the store a backup stopped mid-way left in its db folder, and nothing else", async () => {
    const paths = profilePaths(home("backup-store-killed"), "p");
    mkdirSync(paths.db, { recursive: true, mode: 0o700 });
    // As an older CLI named it, and as this one does.
    writeFileSync(join(paths.db, "backup-store-4242.bin"), "STORE", { mode: 0o600 });
    writeFileSync(join(paths.db, "backup-store-4242-0a1b2c3d4e5f.bin"), "STORE", { mode: 0o600 });
    const { openHost } = await import("../src/host");
    const host = await openHost(paths, "one-shot", "test");
    try {
      expect(readdirSync(paths.db).filter((name) => name.startsWith("backup-store-"))).toEqual([]);
      expect(readdirSync(paths.db).length).toBeGreaterThan(0);
    } finally { await host.close(); }
  });
});

describe("a one-shot backup stopped", { timeout: 120_000 }, () => {
  // Ctrl-C exits 130 with the `interrupted` error; a service manager's stop, `timeout` and a dropped SSH session
  // (SIGTERM, SIGHUP) answer the same way, with the exit a shell read when that signal ended it (143, 129).
  it.each([
    ["SIGINT", 130, null],
    ["SIGTERM", 143, null],
    ["SIGHUP", 129, null],
  ] as const)("by %s leaves neither the store in db/ nor the half-written backup beside --out", async (signal, code, ended) => {
    const dir = home(`backup-interrupt-${signal}`);
    const paths = profilePaths(dir, "default");
    ok(await ghostly(["--home", dir, "status"]));
    mkdirSync(paths.files, { recursive: true });
    for (let i = 0; i < 24; i++) writeFileSync(join(paths.files, `f${i}`), randomBytes(1 << 20));
    // Every write slowed down, so Ctrl-C finds the backup half-way.
    const slow = join(dir, "slow-writes.cjs");
    writeFileSync(slow, `require("node:fs/promises").open(__filename, "r").then((handle) => {
  const proto = Object.getPrototypeOf(handle), write = proto.write;
  proto.write = async function (...args) { await new Promise((done) => setTimeout(done, 25)); return write.apply(this, args); };
  return handle.close();
});
`);
    const outDir = join(dir, "out");
    mkdirSync(outDir);
    const run = new Running(["--home", dir, "profile", "backup", "--out", join(outDir, "b.ghostly-backup"), "--no-passphrase"], { NODE_OPTIONS: `--require "${slow}"` });
    const until = Date.now() + 60_000;
    while (!readdirSync(outDir).some((name) => name.endsWith(".partial"))) {
      if (run.child.exitCode !== null || Date.now() > until) throw new Error(`no backup under way\n${run.stderr}\n${JSON.stringify(run.lines)}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(readdirSync(paths.db).some((name) => name.startsWith("backup-store-"))).toBe(true);
    run.child.kill(signal);
    expect(await run.exited(20_000)).toBe(code);
    expect(run.child.signalCode).toBe(ended);
    expect(run.lines.at(-1)).toMatchObject({ error: { code: "interrupted" } });
    expect(readdirSync(paths.db).filter((name) => name.startsWith("backup-store-"))).toEqual([]);
    expect(readdirSync(outDir)).toEqual([]);
  });
});
