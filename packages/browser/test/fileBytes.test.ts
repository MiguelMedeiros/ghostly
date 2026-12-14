import "fake-indexeddb/auto";
import { fromBase64Url } from "@ghostly/core";
import { sha256 } from "@noble/hashes/sha2.js";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FILE_BYTES_STEP, NO_ROOM_TO_PLAY, blobDigest, checkFileId, digestText, dropFileSpace, fileBytes, fileBytesOf, registerFileBytes, removeFileBytes, resetFileBytes, type FileBytes } from "../src/shared/fileBytes";
import { IdbFileBytes } from "../src/shared/fileBytesIdb";
import { NATIVE_BLOB_MAX, NativeFileBytes, type NativeInvoke } from "../src/shared/fileBytesNative";
import { fileStore } from "../src/shared/idb";
import { FileAppender, readStored, removeStored, storedBlob, storedSize, streamStored } from "../src/shared/storedFiles";
// covers: files.storage

/** Deterministic bytes for any offset: a file of any size can be written and checked without holding it. */
function pattern(offset: number, length: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = ((offset + i) * 31 + ((offset + i) >> 11)) & 0xff;
  return out;
}
const STEP = FILE_BYTES_STEP;

/** Byte for byte, at memory speed: toEqual walks a Uint8Array one element at a time (a second per MB, more on CI). */
function expectBytes(actual: Uint8Array, expected: Uint8Array) {
  expect(actual.length).toBe(expected.length);
  expect(actual.findIndex((byte, i) => byte !== expected[i]), "the first byte that differs").toBe(-1);
}

afterEach(() => resetFileBytes());

describe("files in IndexedDB pieces (no file system)", () => {
  it("appends at any size, reads any range across pieces, and hashes what it stored", async () => {
    const bytes = new IdbFileBytes();
    const id = "chat-in-ranges";
    const size = 3 * STEP + 12_345;
    const hash = sha256.create();
    // Wire-sized writes and a large one, in order.
    for (let offset = 0; offset < size;) {
      const length = Math.min(offset < STEP ? 16 * 1024 : 700_000, size - offset);
      const part = pattern(offset, length);
      hash.update(part);
      await bytes.append(id, offset, part);
      offset += length;
    }
    await bytes.close(id);
    expect(await bytes.size(id)).toBe(size);
    expect(await bytes.digest(id)).toBe(digestText(hash.digest()));
    for (const [offset, length] of [[0, 10], [STEP - 5, 10], [2 * STEP - 1, STEP + 2], [size - 3, 100]]) {
      expectBytes(await bytes.read(id, offset, length), pattern(offset, Math.min(length, size - offset)));
    }
    const blob = (await bytes.blob(id, "image/png"))!;
    expect(blob.size).toBe(size);
    expect(blob.type).toBe("image/png");
    expect(new Uint8Array(await blob.slice(STEP, STEP + 4).arrayBuffer())).toEqual(pattern(STEP, 4));
  });

  it("refuses a write out of order, and goes back to a point with truncate (a resumed transfer)", async () => {
    const bytes = new IdbFileBytes();
    const id = "chat-in-resume";
    await bytes.append(id, 0, pattern(0, STEP + 100));
    await expect(bytes.append(id, 5, pattern(5, 1))).rejects.toThrow("out of order");
    await bytes.flush(id);
    await bytes.truncate(id, STEP - 7);
    expect(await bytes.size(id)).toBe(STEP - 7);
    // Another instance (a restart) continues where the file stands.
    const again = new IdbFileBytes();
    await again.append(id, STEP - 7, pattern(STEP - 7, 3 * STEP));
    await again.close(id);
    expect(await again.size(id)).toBe(4 * STEP - 7);
    expect(await again.digest(id)).toBe(await blobDigest(new Blob([pattern(0, 4 * STEP - 7) as BlobPart])));
    await again.truncate(id, 2 * STEP);
    expect(await again.size(id)).toBe(2 * STEP);
    await again.truncate(id, 0);
    expect(await again.size(id)).toBeNull();
  });

  it("what was only gathered in memory is lost by a crash; what was flushed is not", async () => {
    const bytes = new IdbFileBytes();
    const id = "chat-in-crash";
    await bytes.append(id, 0, pattern(0, 1000));
    await bytes.flush(id);
    await bytes.append(id, 1000, pattern(1000, 500));
    // A new instance reads storage only: the process that held the rest in memory is gone.
    expect(await new IdbFileBytes().size(id)).toBe(1000);
  });

  it("stages a picked file with its digest and progress, and removes by id, by chat and by space", async () => {
    const bytes = new IdbFileBytes();
    const source = new Blob([pattern(0, 2 * STEP + 1) as BlobPart]);
    const seen: number[] = [];
    const digest = await bytes.stage("chatA-out-1", source, (n) => seen.push(n));
    expect(digest).toBe(await blobDigest(source));
    expect(seen.at(-1)).toBe(source.size);
    await bytes.append("chatA-in-2", 0, pattern(0, 10));
    await bytes.append("chatB-in-3", 0, pattern(0, 10));
    await bytes.flush("chatA-in-2"); await bytes.flush("chatB-in-3");
    await bytes.removeWhere("chatA-");
    expect(await bytes.size("chatA-out-1")).toBeNull();
    expect(await bytes.size("chatA-in-2")).toBeNull();
    expect(await bytes.size("chatB-in-3")).toBe(10);
    await bytes.remove("chatB-in-3");
    expect(await bytes.size("chatB-in-3")).toBeNull();
    expect(await bytes.blob("chatB-in-3", "")).toBeNull();
  });

  it("keeps a 0-byte file appended or staged so size, blob and digest find it after close", async () => {
    const bytes = new IdbFileBytes();
    const emptyDigest = await blobDigest(new Blob([]));

    await bytes.append("chat-in-empty", 0, new Uint8Array(0));
    await bytes.close("chat-in-empty");
    expect(await bytes.size("chat-in-empty")).toBe(0);
    expect(await bytes.digest("chat-in-empty")).toBe(emptyDigest);
    expect(await bytes.read("chat-in-empty", 0, 16)).toEqual(new Uint8Array(0));
    const appendedBlob = await bytes.blob("chat-in-empty", "text/plain");
    expect(appendedBlob?.size).toBe(0);
    expect(appendedBlob?.type).toBe("text/plain");
    // Survives restart (fresh instance reads IndexedDB).
    const afterRestart = new IdbFileBytes();
    expect(await afterRestart.size("chat-in-empty")).toBe(0);
    expect((await afterRestart.blob("chat-in-empty", "text/plain"))?.size).toBe(0);
    await afterRestart.remove("chat-in-empty");
    expect(await afterRestart.size("chat-in-empty")).toBeNull();

    expect(await bytes.stage("chat-out-empty", new Blob([]))).toBe(emptyDigest);
    expect(await bytes.size("chat-out-empty")).toBe(0);
    expect((await bytes.blob("chat-out-empty", "text/plain"))?.size).toBe(0);

    // Writing real bytes after an initial empty append still lands at offset 0.
    await bytes.append("chat-in-grow", 0, new Uint8Array(0));
    await bytes.flush("chat-in-grow");
    await bytes.append("chat-in-grow", 0, pattern(0, 12));
    await bytes.close("chat-in-grow");
    expect(await bytes.size("chat-in-grow")).toBe(12);
    expectBytes(await bytes.read("chat-in-grow", 0, 12), pattern(0, 12));
  });

  it("ids are plain names", () => {
    for (const id of ["../x", "a/b", "", "a.b", "x".repeat(201)]) expect(() => checkFileId(id)).toThrow("Invalid file id");
    expect(checkFileId("abc-in-XYZ_1")).toBe("abc-in-XYZ_1");
  });
});

describe("choosing where files go", () => {
  it("falls back to IndexedDB where there is no worker, and a platform can put its own first", async () => {
    resetFileBytes();
    expect((await fileBytes()).kind).toBe("idb");
    expect(await fileBytesOf("opfs")).toBeNull();
    const invoke = vi.fn(async () => null);
    registerFileBytes("native", async () => new NativeFileBytes(invoke as unknown as NativeInvoke), true);
    expect((await fileBytes()).kind).toBe("native");
    await removeFileBytes("chat-");
    expect(invoke).toHaveBeenCalledWith("file_bytes_remove_where", { space: "ghostly", prefix: "chat-" });
    await dropFileSpace("ghostly_work");
    expect(invoke).toHaveBeenCalledWith("file_bytes_remove_where", { space: "ghostly_work", prefix: "" });
    await expect(dropFileSpace("../x")).rejects.toThrow("Invalid profile space");
    registerFileBytes("native", async () => null);
  });

  it("a Desktop file is linked from another space by name, never by path; the others have no links", async () => {
    // covers: devices.handoff
    const invoke = vi.fn(async () => null);
    const staged = new NativeFileBytes(invoke as unknown as NativeInvoke).forSpace("ghostly_staged");
    await staged.link("ghostly", "chat-in-v", "chat-in-w");
    expect(invoke).toHaveBeenCalledWith("file_bytes_link", { space: "ghostly_staged", id: "chat-in-w", fromSpace: "ghostly", fromId: "chat-in-v" });
    await expect(staged.link("ghostly", "../x", "chat-in-w")).rejects.toThrow("Invalid file id");
    resetFileBytes();
    expect((await fileBytes()).link).toBeUndefined();
  });
});

describe("files on Desktop (Rust commands)", () => {
  /** The Rust side, as a map of files: what each command does to the file named by space and id. */
  function fakeRust(jsonIpc = false) {
    const files = new Map<string, Uint8Array>();
    const key = (a: { space: string; id: string }) => `${a.space}/${a.id}`;
    const invoke = vi.fn(async (command: string, args?: Record<string, unknown> | Uint8Array, options?: { headers: Record<string, string> }) => {
      if (command === "file_bytes_append") {
        // Desktop: a raw body, placed by headers. Android: JSON args, the bytes as base64url.
        const json = args instanceof Uint8Array ? null : args as { space: string; id: string; offset: number; bytes: string };
        const body = json ? fromBase64Url(json.bytes) : args as Uint8Array;
        const k = json ? key(json) : `${options!.headers["x-space"]}/${options!.headers["x-id"]}`, have = files.get(k) ?? new Uint8Array();
        if ((json ? json.offset : Number(options!.headers["x-offset"])) !== have.length) throw "File write out of order";
        const next = new Uint8Array(have.length + body.length);
        next.set(have); next.set(body, have.length);
        files.set(k, next);
        return null;
      }
      const a = args as { space: string; id: string; offset: number; length: number; size: number; name: string; prefix: string };
      switch (command) {
        case "file_bytes_size": return files.get(key(a))?.length ?? null;
        case "file_bytes_read": { const f = files.get(key(a))!; return f.slice(a.offset, a.offset + a.length).buffer; }
        case "file_bytes_digest": return digestText(sha256(files.get(key(a))!));
        case "file_bytes_truncate": files.set(key(a), files.get(key(a))!.slice(0, a.size)); return null;
        case "file_bytes_remove": files.delete(key(a)); return null;
        case "file_bytes_room": return 123;
        case "file_bytes_usage": {
          const mine = [...files].filter(([k]) => k.startsWith(`${a.space}/`)), staged = mine.filter(([k]) => k.startsWith(`${a.space}/save-`));
          const sum = (list: typeof mine) => list.reduce((n, [, f]) => n + f.length, 0);
          return { files: sum(mine) - sum(staged), count: mine.length - staged.length, staged: sum(staged) };
        }
        case "file_bytes_save": return a.name === "keep.bin";
        default: return null;
      }
    });
    return { files, invoke, bytes: new NativeFileBytes(invoke as unknown as NativeInvoke, { jsonIpc }) };
  }

  it("on Android a step crosses as a base64url string in the JSON args, never as a Uint8Array", async () => {
    const { files, invoke, bytes } = fakeRust(true);
    const source = new Blob([pattern(0, 2 * STEP + 5) as BlobPart]);
    expect(await bytes.stage("c-out-1", source)).toBe(await blobDigest(source));
    await bytes.forSpace("ghostly_work").append("c-in-1", 0, pattern(7, 3));
    const appends = invoke.mock.calls.filter(([command]) => command === "file_bytes_append");
    expect(appends).toHaveLength(4);
    expect(appends.some(([, body]) => body instanceof Uint8Array)).toBe(false);
    expect(appends[1]).toEqual(["file_bytes_append", { space: "ghostly", id: "c-out-1", offset: STEP, bytes: expect.any(String) }]);
    expect(appends[3]![1]).toEqual({ space: "ghostly_work", id: "c-in-1", offset: 0, bytes: "2fgX" });
    expectBytes(files.get("ghostly/c-out-1")!, pattern(0, 2 * STEP + 5));
  });

  it("stages a step at a time as raw bodies, hashes in Rust, and hands small files out as Blobs", async () => {
    const { invoke, bytes } = fakeRust();
    const source = new Blob([pattern(0, 2 * STEP + 5) as BlobPart]);
    const digest = await bytes.stage("c-out-1", source);
    expect(digest).toBe(await blobDigest(source));
    const appends = invoke.mock.calls.filter(([command]) => command === "file_bytes_append");
    expect(appends).toHaveLength(3);
    expect(appends.every(([, body]) => body instanceof Uint8Array && body.length <= STEP)).toBe(true);
    expect(await bytes.read("c-out-1", STEP - 1, 2)).toEqual(pattern(STEP - 1, 2));
    expect((await bytes.blob("c-out-1", "image/png"))!.size).toBe(source.size);
    expect(await bytes.room()).toBe(123);
    // What the profile's files take, for Settings: the files, and the copies staged for a save apart.
    await bytes.stage("save-backup-1", new Blob([new Uint8Array(10)]));
    expect(await bytes.usage()).toEqual({ files: source.size, count: 1, staged: 10 });
    expect(invoke).toHaveBeenCalledWith("file_bytes_usage", { space: expect.any(String) });
    expect(await bytes.save("c-out-1", "keep.bin")).toBe(true);
    expect(await bytes.save("c-out-1", "other")).toBe(false);
  });

  // covers: files.download
  it("a save names the page's language, so Rust titles the system's Save dialog in it", async () => {
    const { invoke, bytes } = fakeRust();
    vi.stubGlobal("document", { documentElement: { lang: "pt" } });
    try {
      await bytes.save("c-out-1", "keep.bin");
      expect(invoke).toHaveBeenLastCalledWith("file_bytes_save", { space: "ghostly", id: "c-out-1", name: "keep.bin", lang: "pt" });
    } finally {
      vi.unstubAllGlobals();
    }
    // Where there is no page (a worker, a test in Node), the name of no language: Rust words it in English.
    await bytes.save("c-out-1", "keep.bin");
    expect(invoke).toHaveBeenLastCalledWith("file_bytes_save", { space: "ghostly", id: "c-out-1", name: "keep.bin", lang: "" });
  });

  it("a received file too large to show is only saved, never read into memory", async () => {
    const { invoke, bytes } = fakeRust();
    invoke.mockImplementationOnce(async () => NATIVE_BLOB_MAX + 1);
    expect(await bytes.blob("c-in-big", "")).toBeNull();
    expect(invoke.mock.calls.filter(([command]) => command === "file_bytes_read")).toHaveLength(0);
  });

  // covers: files.video.stream
  it("a large file streams from the URL Rust gives, closed once by its token, and never read into memory", async () => {
    const { invoke } = fakeRust();
    invoke.mockImplementation(async (command: string, args?: unknown) => {
      if (command === "file_bytes_stream_open") return (args as { id: string }).id === "c-in-big" ? { url: "ghostly-file://localhost/tok_1", token: "tok_1" } : Promise.reject("No such file");
      return null;
    });
    const bytes = new NativeFileBytes(invoke as unknown as NativeInvoke);
    const stream = await bytes.stream("c-in-big", "video/mp4");
    expect(stream!.url).toBe("ghostly-file://localhost/tok_1");
    expect(invoke).toHaveBeenCalledWith("file_bytes_stream_open", expect.objectContaining({ id: "c-in-big", mime: "video/mp4" }));
    stream!.release();
    stream!.release();
    expect(invoke.mock.calls.filter(([command]) => command === "file_bytes_stream_close")).toEqual([["file_bytes_stream_close", { token: "tok_1" }]]);
    expect(invoke.mock.calls.filter(([command]) => command === "file_bytes_read")).toHaveLength(0);
    // Gone, or a path for an id: nothing.
    expect(await bytes.stream("c-in-gone", "video/mp4")).toBeNull();
    await expect(bytes.stream("../x", "video/mp4")).rejects.toThrow("Invalid file id");
    // An app from before the scheme answers nothing it knows: nothing streams.
    expect(await fakeRust().bytes.stream("c-in-big", "video/mp4")).toBeNull();
  });

  // covers: files.video.stream
  it("a file the disk has no room to play says so, apart from one that is gone", async () => {
    const { invoke } = fakeRust();
    invoke.mockImplementation(async (command: string) => (command === "file_bytes_stream_open" ? Promise.reject(NO_ROOM_TO_PLAY) : null));
    const bytes = new NativeFileBytes(invoke as unknown as NativeInvoke);
    await expect(bytes.stream("c-in-big", "video/mp4")).rejects.toThrow(NO_ROOM_TO_PLAY);
  });

  it("a failed copy leaves nothing behind", async () => {
    const { files, bytes } = fakeRust();
    const broken = { size: 3 * STEP, slice: (from: number) => from >= STEP ? { arrayBuffer: () => Promise.reject(new Error("unreadable")) } : new Blob([pattern(0, STEP) as BlobPart]) } as unknown as Blob;
    await expect(bytes.stage("c-out-2", broken)).rejects.toThrow("unreadable");
    expect(files.size).toBe(0);
  });
});

describe("stored files, wherever their bytes are", () => {
  it("a small file is its Blob, a large one its storage; both read, stream and go away the same way", async () => {
    resetFileBytes(["idb"]);
    const storage = await fileBytes();
    await storage.append("l-in-big", 0, pattern(0, 2 * STEP + 3));
    await storage.close("l-in-big");
    const large = { id: "l-in-big", linkId: "l", bytes: "idb" as const, createdAt: 1, metadata: { name: "a", size: 2 * STEP + 3, mime: "", timestamp: 1 } };
    const small = { id: "l-in-small", linkId: "l", blob: new Blob([pattern(0, 10) as BlobPart]), createdAt: 1 };
    await fileStore.put(large); await fileStore.put(small);
    expect(storedSize(large)).toBe(2 * STEP + 3);
    expect(storedSize(small)).toBe(10);
    expect(await readStored(large, STEP, 4)).toEqual(pattern(STEP, 4));
    expect(await readStored(small, 2, 4)).toEqual(pattern(2, 4));
    const parts: Uint8Array[] = [];
    for await (const part of streamStored(large)) parts.push(part);
    expect(parts.map((p) => p.length)).toEqual([STEP, STEP, 3]);
    expect((await storedBlob(large, "image/gif"))!.type).toBe("image/gif");
    await removeStored("l-in-big");
    expect(await fileStore.get("l-in-big")).toBeUndefined();
    expect(await storage.size("l-in-big")).toBeNull();
  });

  it("gathers wire-sized writes into larger ones and counts what it was handed", async () => {
    const appended: number[] = [];
    const storage = { append: vi.fn(async (_id: string, _offset: number, bytes: Uint8Array) => { appended.push(bytes.length); }), flush: vi.fn(async () => {}), close: vi.fn(async () => {}) } as unknown as FileBytes;
    const appender = new FileAppender(storage, "x-in-1", 100);
    for (let i = 0; i < 20; i++) await appender.append(pattern(i * 16384, 16384));
    expect(appender.written).toBe(100 + 20 * 16384);
    expect(appended).toEqual([16 * 16384]);
    await appender.append(pattern(0, 300 * 1024));
    await appender.flush();
    expect(appended).toEqual([16 * 16384, 4 * 16384, 300 * 1024]);
    expect(storage.flush).toHaveBeenCalledWith("x-in-1");
  });

  it("holds no gathering memory before its first small write or once flushed: a contact's paused files hold none", async () => {
    let file = new Uint8Array(0);
    const storage = {
      append: vi.fn(async (_id: string, offset: number, bytes: Uint8Array) => {
        const grown = new Uint8Array(offset + bytes.length);
        grown.set(file); grown.set(bytes, offset);
        file = grown;
      }),
      flush: vi.fn(async () => {}), close: vi.fn(async () => {}),
    } as unknown as FileBytes;
    // A contact's 256 small files offered and paused, half of them after their first bytes: made, flushed, and kept.
    // Each held a 256 KiB buffer: 64 MiB until a restart.
    setFlagsFromString("--expose-gc");
    const gc = runInNewContext("gc") as () => void;
    const held = () => { gc(); gc(); return process.memoryUsage().arrayBuffers; };
    const before = held();
    const paused = Array.from({ length: 256 }, (_, i) => new FileAppender(storage, `x-paused-${i}`));
    for (const [i, appender] of paused.entries()) {
      if (i % 2) await appender.append(new Uint8Array(1024));
      await appender.flush();
    }
    expect(held() - before).toBeLessThan(8 * 1024 * 1024);
    expect(paused).toHaveLength(256);
    // Paused after its first bytes, then resumed: it gathers again, from where it was.
    const appender = new FileAppender(storage, "x-in-3");
    await appender.append(pattern(0, 1024));
    await appender.flush();
    for (let i = 0; i < 3; i++) await appender.append(pattern(1024 + i * 16384, 16384));
    await appender.close();
    expectBytes(file, pattern(0, 1024 + 3 * 16384));
  });

  it("a close while a flush still writes stores the gathered part once, so a resumed file goes on from its true size", async () => {
    // Like the CLI's files: the size is checked, then the bytes go at the end of the file.
    let file = new Uint8Array(0);
    const later = () => new Promise<void>((resolve) => setImmediate(resolve));
    const storage = {
      append: vi.fn(async (_id: string, offset: number, bytes: Uint8Array) => {
        await later();
        if (offset !== file.length) throw new Error(`append at ${offset}, the file has ${file.length}`);
        await later();
        const grown = new Uint8Array(file.length + bytes.length);
        grown.set(file); grown.set(bytes, file.length);
        file = grown;
      }),
      flush: vi.fn(async () => {}), close: vi.fn(async () => {}),
    } as unknown as FileBytes;
    const appender = new FileAppender(storage, "x-in-2");
    await appender.append(pattern(0, 300 * 1024));
    for (let i = 0; i < 12; i++) await appender.append(pattern(300 * 1024 + i * 16384, 16384));
    const flushed = appender.flush();
    const closed = appender.close();
    await Promise.all([flushed, closed]);
    expect(appender.written).toBe(300 * 1024 + 12 * 16384);
    expectBytes(file, pattern(0, 300 * 1024 + 12 * 16384));
  });
});
