// covers: headless.files, headless.cli
import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openPersistentIndexedDb } from "../src/runtime/storage";
import { ghostly, home, ok, Running } from "./support/cli";

/*
 * A one-shot `file save` writes the file's bytes beside its target under a hidden `.ghostly-save-*.partial` name, and
 * gives them the target's name once whole. Stopped half-way, it leaves nothing there: Ctrl-C, a service manager's stop,
 * `timeout` or a dropped SSH session (SIGTERM, SIGHUP). Before, those two ended the process before its cleanup ran, and
 * the hidden part of a contact's file stayed in the folder for good: nothing else removes it.
 */
const SIZE = 24 * 1024 * 1024;

async function profileWithFile(name: string): Promise<string> {
  const dir = home(name);
  ok(await ghostly(["--home", dir, "profile", "set", "--name", "Saver"]));
  const profile = join(dir, "profiles", "default");
  mkdirSync(join(profile, "files", "ghostly"), { recursive: true });
  writeFileSync(join(profile, "files", "ghostly", "chat-in-big"), randomBytes(SIZE));
  const opened = await openPersistentIndexedDb(join(profile, "db"));
  try {
    const db = await new Promise<IDBDatabase>((resolve, reject) => { const r = opened.factory.open("ghostly"); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
    const tx = db.transaction(["files", "fileState"], "readwrite");
    tx.objectStore("files").put({ id: "chat-in-big", linkId: "chat", createdAt: 1, direction: "in", metadata: { name: "big.bin", size: SIZE, mime: "application/octet-stream", timestamp: 1 } });
    tx.objectStore("fileState").put({ id: "chat-in-big", bytes: "native", transfer: { state: "done", transferred: SIZE, size: SIZE } });
    await new Promise<void>((resolve, reject) => { tx.oncomplete = () => resolve(); tx.onabort = tx.onerror = () => reject(tx.error); });
    db.close();
  } finally { await opened.close(); }
  return dir;
}

describe("a one-shot file save stopped half-way", { timeout: 120_000 }, () => {
  it.each(["SIGINT", "SIGTERM", "SIGHUP"] as const)("by %s leaves nothing beside its target", async (signal) => {
    const dir = await profileWithFile(`file-save-${signal}`);
    // Every write slowed down, so the signal finds the save half-way.
    const slow = join(dir, "slow-writes.cjs");
    writeFileSync(slow, `require("node:fs/promises").open(__filename, "r").then((handle) => {
  const proto = Object.getPrototypeOf(handle), write = proto.write;
  proto.write = async function (...args) { await new Promise((done) => setTimeout(done, 25)); return write.apply(this, args); };
  return handle.close();
});
`);
    const out = join(dir, "out");
    mkdirSync(out);
    const run = new Running(["--home", dir, "file", "save", "chat-in-big", "--path", join(out, "big.bin")], { NODE_OPTIONS: `--require "${slow}"` });
    const until = Date.now() + 60_000;
    while (!readdirSync(out).some((name) => name.endsWith(".partial"))) {
      if (run.child.exitCode !== null || Date.now() > until) throw new Error(`no save under way\n${run.stderr}\n${JSON.stringify(run.lines)}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    run.child.kill(signal);
    await run.exited(20_000);
    expect(run.child.exitCode !== 0 || run.child.signalCode !== null, "stopped, not finished").toBe(true);
    expect(readdirSync(out)).toEqual([]);
  });
});
