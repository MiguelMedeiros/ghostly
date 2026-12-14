import type { FileTransferRecord } from "@ghostly/core";
import { FILE_BYTES_STEP, fileBytesOf, type FileBytes } from "./fileBytes";
import { fileStore, type StoredFile } from "./idb";
import type { FileTransferView } from "./types";

/** The bytes a file holds: its metadata says, and a file stored before that says it with its Blob. */
export function storedSize(file: StoredFile): number {
  return file.metadata?.size ?? file.blob?.size ?? 0;
}

/**
 * A group's file (WISP 503) that is not here, read from its record: when the engine shows no transfer for it, it waits
 * for its person's Download. The engine keeps no view of such a file in the states it builds (one for every file a
 * group ever had would go into each of them), so the app's bubble and the CLI read it here. Null for any other file.
 */
export function waitingGroupFile(file: StoredFile | undefined): FileTransferView | null {
  if (!file?.group || file.direction !== "in" || file.transfer?.state !== "transferring") return null;
  return { state: "transferring", stage: "asking", transferred: 0, size: file.metadata?.size ?? file.transfer.size, direction: "in" };
}

/**
 * The view of a files/3 transfer that ended other than done (failed, declined, cancelled), from its record alone: what
 * the engine shows while it keeps one (`FileDesk.view`), the same fields in the same order. Null for any other.
 */
export function endedTransfer(record: FileTransferRecord | undefined): FileTransferView | null {
  if (!record) return null;
  const base = { transferred: record.confirmed, size: record.file.size, direction: record.direction };
  switch (record.state) {
    case "failed": return { ...base, state: "failed", error: record.error, retry: record.direction === "out" };
    case "declined": case "cancelled": return { ...base, state: "failed", error: record.error };
    default: return null;
  }
}

/**
 * A 1:1 file that ended other than done, read from its record: the engine keeps no view of one that ended before this
 * run, and lets one that ended in it go once newer ones ended (`FileDesk.finished`): one for every file a chat ever had
 * cancelled, declined or failed went into every state it built. The app's bubble and the CLI read it here. Null for
 * any other file.
 */
export function endedFileTransfer(file: Pick<StoredFile, "wire3" | "group"> | undefined): FileTransferView | null {
  return file && !file.group ? endedTransfer(file.wire3) : null;
}

async function backend(file: StoredFile): Promise<FileBytes | null> {
  return file.bytes ? fileBytesOf(file.bytes) : null;
}

/** The file as a Blob backed by storage, or null where it cannot be had as one (see `FileBytes.blob`). */
export async function storedBlob(file: StoredFile, type: string): Promise<Blob | null> {
  if (file.blob) return file.blob.slice(0, file.blob.size, type);
  return (await backend(file))?.blob(file.id, type) ?? null;
}

/** At most `length` bytes from `offset`. */
export async function readStored(file: StoredFile, offset: number, length: number): Promise<Uint8Array> {
  if (file.blob) return new Uint8Array(await file.blob.slice(offset, offset + length).arrayBuffer());
  const bytes = await backend(file);
  if (!bytes) throw new Error("The file is gone");
  return bytes.read(file.id, offset, length);
}

/** The file, a step at a time, from `offset`. */
export async function* streamStored(file: StoredFile, offset = 0): AsyncGenerator<Uint8Array> {
  const size = storedSize(file);
  while (offset < size) {
    const part = await readStored(file, offset, Math.min(FILE_BYTES_STEP, size - offset));
    if (!part.length) throw new Error("The file is shorter than it says");
    offset += part.length;
    yield part;
  }
}

/** A file's record and its bytes, wherever they are. */
export async function removeStored(id: string): Promise<void> {
  const file = await fileStore.get(id);
  await fileStore.delete(id);
  if (file?.bytes) await (await backend(file))?.remove(id);
}

/** Writes are gathered to this size before they go to storage: a chunk from the wire is 16 KiB. */
const GATHER = 256 * 1024;

/**
 * Writes one file in order, gathering small writes into larger ones. `written` counts what was handed over,
 * gathered or not; `flush` makes all of it durable. Its calls run one after another: a close while a flush still
 * writes the gathered part (a holder gone, then the transfer cancelled) would write that part a second time.
 *
 * The gathering buffer is made at the first small write and let go at a flush or close: a file waiting (paused,
 * its session gone) holds none. Made with every appender, a contact's 256 small files offered and then paused held
 * 64 MiB until a restart.
 */
export class FileAppender {
  private buffer: Uint8Array | null = null;
  private buffered = 0;
  private stored: number;
  private turn: Promise<unknown> = Promise.resolve();

  constructor(readonly bytes: FileBytes, readonly id: string, offset = 0) { this.stored = offset; }

  get written(): number { return this.stored + this.buffered; }

  append(chunk: Uint8Array): Promise<void> {
    return this.inTurn(async () => {
      if (this.buffered + chunk.length > GATHER) await this.drain();
      if (chunk.length >= GATHER) {
        await this.bytes.append(this.id, this.stored, chunk);
        this.stored += chunk.length;
        return;
      }
      this.buffer ??= new Uint8Array(GATHER);
      this.buffer.set(chunk, this.buffered);
      this.buffered += chunk.length;
    });
  }

  flush(): Promise<void> {
    return this.inTurn(async () => {
      await this.drain();
      this.buffer = null;
      await this.bytes.flush(this.id);
    });
  }

  close(): Promise<void> {
    return this.inTurn(async () => {
      await this.drain();
      this.buffer = null;
      await this.bytes.close(this.id);
    });
  }

  private inTurn(work: () => Promise<void>): Promise<void> {
    const done = this.turn.then(work);
    this.turn = done.catch(() => {});
    return done;
  }

  private async drain(): Promise<void> {
    if (!this.buffered || !this.buffer) return;
    const part = this.buffer.slice(0, this.buffered);
    await this.bytes.append(this.id, this.stored, part);
    this.stored += part.length;
    this.buffered = 0;
  }
}
