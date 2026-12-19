import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, linkSync, lstatSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { asCliError } from "../src/errors";
import type { GhostlyEvent } from "../src/events";
import { eventHandler, readCursor, startAt } from "../src/listen";
// covers: headless.hooks

/**
 * `listen --cursor` keeps its file by writing the number over itself, 19 digits and a line feed at offset 0. Before,
 * every handled event made a `.tmp` file and renamed it over the cursor: on ext4 a rename over a file flushes the new
 * file's data first, so on a busy disk each event could hold the listener for seconds. A file not in that form (none
 * yet, an older build's, a link) is still replaced whole by a rename, once.
 */

let seq = 100;
const event = (type = "message.received"): GhostlyEvent => ({ seq: ++seq, id: `${type}:${seq}`, type, at: 5, chat: "c1" });
const padded = (n: number) => `${String(n).padStart(19, "0")}\n`;

async function handled(cursor: string, events: GhostlyEvent[], types: string[] = [], cursorFailed?: (error: unknown) => void) {
  const handle = eventHandler({ types, print: false, write: () => {}, cursor, cursorFailed });
  for (const one of events) handle(one);
  await handle.idle();
  // A stop writes the cursor past events --type dropped at once (between writes they wait `CURSOR_WRITE_MS`).
  await handle.stop();
}

describe("listen --cursor", () => {
  // Windows has no O_NOFOLLOW: every write there is still the rename.
  it.skipIf(process.platform === "win32")("is written in place: the same file each event, no temporary file, the number at a fixed width", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ghostly-cursor-")), cursor = join(dir, "bot.cursor");
    const [first, second, dropped] = [event(), event(), event("chat.renamed")];
    await handled(cursor, [first], ["message.received"]);
    const made = statSync(cursor);
    // A handled event, then one --type drops: both move the cursor in the file that is there (before: a new file each).
    await handled(cursor, [second, dropped], ["message.received"]);
    expect(statSync(cursor).ino).toBe(made.ino);
    expect(readdirSync(dir)).toEqual(["bot.cursor"]);
    expect(readCursor(cursor)).toBe(dropped.seq);
    expect(readFileSync(cursor, "utf8")).toBe(padded(dropped.seq));
    expect(made.mode & 0o777).toBe(0o600);
  });

  it("a cursor from an older build (a shorter number) is read, then replaced whole by the padded one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ghostly-cursor-"));
    const old = join(dir, "old.cursor"), edited = join(dir, "edited.cursor");
    writeFileSync(old, "42\n");
    // Edited by hand: the number, then blank lines past the 20 bytes a cursor now takes.
    writeFileSync(edited, `7\n${" ".repeat(40)}\n`);
    expect(startAt(undefined, old, () => {}).from).toBe(42);
    expect(startAt(undefined, edited, () => {}).from).toBe(7);
    const next = event();
    await handled(old, [next]);
    await handled(edited, [next]);
    for (const path of [old, edited]) {
      expect(readFileSync(path, "utf8"), path).toBe(padded(next.seq));
      expect(readCursor(path)).toBe(next.seq);
    }
  });

  it("a restart resumes after the last event kept, a larger number over a smaller one and back", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ghostly-cursor-")), cursor = join(dir, "bot.cursor");
    const events = [event(), event(), event()];
    await handled(cursor, events);
    expect(startAt(undefined, cursor, () => {}).from).toBe(events[2].seq);
    // Digits in a width that only grows or shrinks by zeros: a number with more digits, then fewer, reads as written.
    const handle = eventHandler({ types: [], print: false, write: () => {}, cursor });
    handle({ ...event(), seq: 123_456_789_012 });
    await handle.idle();
    expect(startAt(undefined, cursor, () => {}).from).toBe(123_456_789_012);
    const fewer = { ...event(), seq: 5 };
    const again = eventHandler({ types: [], print: false, write: () => {}, cursor });
    again(fewer);
    await again.idle();
    expect(startAt(undefined, cursor, () => {}).from).toBe(5);
    expect(statSync(cursor).size).toBe(20);
  });

  it("a cursor file left empty or zero-filled (a disk that lost its data) is refused, never read as an event", () => {
    const dir = mkdtempSync(join(tmpdir(), "ghostly-cursor-"));
    for (const [name, text] of [["empty", ""], ["zeros", "\0".repeat(20)]] as const) {
      writeFileSync(join(dir, name), text);
      let code: string | undefined;
      try { readCursor(join(dir, name)); } catch (error) { code = asCliError(error).code; }
      expect(code, name).toBe("bad_request");
    }
  });

  it("a link where the cursor goes is replaced by a file, never written through", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ghostly-cursor-"));
    const target = join(dir, "kept.txt"), cursor = join(dir, "bot.cursor"), dangling = join(dir, "dangling.cursor");
    writeFileSync(target, "not a cursor\n");
    symlinkSync(target, cursor);
    // A link to nothing: making the cursor must not make the file it names.
    symlinkSync(join(dir, "made-through-link"), dangling);
    const next = event();
    await handled(cursor, [next]);
    await handled(dangling, [next]);
    expect(readFileSync(target, "utf8")).toBe("not a cursor\n");
    expect(existsSync(join(dir, "made-through-link"))).toBe(false);
    for (const path of [cursor, dangling]) {
      expect(lstatSync(path).isSymbolicLink(), path).toBe(false);
      expect(readCursor(path), path).toBe(next.seq);
      expect(statSync(path).mode & 0o777).toBe(0o600);
    }
  });

  it("a hard link where the cursor goes is replaced by a file of its own: the other name keeps its bytes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ghostly-cursor-"));
    const other = join(dir, "other.txt"), cursor = join(dir, "bot.cursor");
    // 20 bytes, the width of a cursor: a second name of it must still not be written in place.
    writeFileSync(other, "ABCDEFGHIJKLMNOPQRS\n");
    linkSync(other, cursor);
    const next = event();
    await handled(cursor, [next]);
    expect(readFileSync(other, "utf8")).toBe("ABCDEFGHIJKLMNOPQRS\n");
    expect(statSync(other).nlink).toBe(1);
    expect(statSync(cursor).ino).not.toBe(statSync(other).ino);
    expect(readFileSync(cursor, "utf8")).toBe(padded(next.seq));
    expect(statSync(cursor).mode & 0o777).toBe(0o600);
  });

  // A cursor once made by another user (a one-off run under sudo) or made read-only by hand, in a folder the listener
  // can write to: replaced by a new file, as before, never a stop at the first event. (Windows: always the rename; root
  // writes any file.)
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a cursor the listener may not write is replaced by the padded one, the listener going on", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ghostly-cursor-"));
    const old = join(dir, "old.cursor"), kept = join(dir, "kept.cursor");
    writeFileSync(old, "42\n");
    // One this version wrote (20 bytes), then made read-only.
    writeFileSync(kept, padded(42));
    chmodSync(old, 0o400);
    chmodSync(kept, 0o400);
    const failed: unknown[] = [];
    const next = event();
    await handled(old, [next], [], (error) => failed.push(error));
    await handled(kept, [next], [], (error) => failed.push(error));
    expect(failed).toEqual([]);
    for (const path of [old, kept]) {
      expect(readFileSync(path, "utf8"), path).toBe(padded(next.seq));
      expect(statSync(path).mode & 0o777, path).toBe(0o600);
    }
    expect(readdirSync(dir).sort()).toEqual(["kept.cursor", "old.cursor"]);
  });

  it.skipIf(process.platform === "win32")("a pipe where the cursor goes is refused, never waited on", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ghostly-cursor-")), cursor = join(dir, "bot.cursor");
    const failed: unknown[] = [];
    // The pipe comes once the listener runs (a start reads the cursor, and reading a pipe waits for a writer).
    const handle = eventHandler({ types: [], print: false, write: () => {}, cursor, cursorFailed: (error) => failed.push(error) });
    execFileSync("mkfifo", [cursor]);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      handle(event());
      await handle.idle();
    } finally {
      stderr.mockRestore();
    }
    expect(failed).toHaveLength(1);
    expect(lstatSync(cursor).isFIFO()).toBe(true);
  });

  // Reading a pipe waits for a writer: a start with one where the cursor goes hung there, with no word, --since or not.
  it.skipIf(process.platform === "win32")("a pipe where the cursor goes is refused at the start too, never read", () => {
    const dir = mkdtempSync(join(tmpdir(), "ghostly-cursor-")), cursor = join(dir, "bot.cursor");
    execFileSync("mkfifo", [cursor]);
    for (const since of [undefined, 0]) {
      // A writer comes after a while, so a start that reads the pipe takes its number (and fails here) instead of
      // waiting for ever; one that refuses it leaves the writer waiting, stopped below.
      const writer = spawn("sh", ["-c", `sleep 1; printf 7 > "$0"`, cursor], { stdio: "ignore" });
      try {
        expect(() => startAt(since, cursor, () => {})).toThrow(expect.objectContaining({ code: "bad_request", message: `${cursor} is not a file: name a file` }));
      } finally {
        writer.kill("SIGKILL");
      }
    }
    expect(lstatSync(cursor).isFIFO()).toBe(true);
  });
});
