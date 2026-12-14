import {
  CHUNK_KIND,
  LIMITS,
  encodeControl,
  sendBody,
  type ChunkFrame,
  type FileFrame,
  type FrameChannel,
  type ResetFrame,
} from "./frames";
import type { WireReply } from "./replies";
import type { ImageMeta } from "./image";
import { PLAYABLE_VIDEO, type VideoMeta } from "./video";
import { PLAYABLE_AUDIO, type VoiceMeta } from "./voice";

/**
 * Files over the data link. A `file` frame announces name, size and type, the
 * bytes follow as chunks, and the receiver only keeps the file if exactly the
 * announced number of bytes arrived. Nothing touches Pkarr: files go peer to
 * peer or not at all.
 */
export interface FileInfo {
  /** Chosen by the sender. */
  id: string;
  name: string;
  size: number;
  mime: string;
  timestamp: number;
  /** A voice message: its length and the shape of its sound (files/2 and held items only). */
  voice?: VoiceMeta;
  /** A video: its length, size and a small first frame (optional; old apps ignore it). */
  video?: VideoMeta;
  /** A picture: its size as it is shown, so its box is laid out before it arrives (optional; old apps ignore it). */
  image?: ImageMeta;
  /** The message this file answers (`r`, WISP 401 § Replies): files/2, files/3 and held items; older apps ignore it. */
  reply?: WireReply;
  /** How many times it has been forwarded (`fw`, WISP 401 § Forwards): files/2, files/3 and held items; older apps ignore it. */
  forwarded?: number;
  /**
   * The chat app id of the mini-app that sent this file ahead (`app`, WISP 1200 § Sending a film ahead): files/3 only;
   * older apps ignore it and keep the file as any file.
   */
  app?: string;
}

/** Where a platform puts incoming bytes: memory, IndexedDB, disk. */
export interface FileSink {
  write(chunk: Uint8Array): void | Promise<void>;
  close(digest?: string): void | Promise<void>;
  abort(): void;
}

export interface FileTransferEvents {
  /** Return a sink to accept the file, null to refuse it, or the reason for refusing it. */
  onIncoming(file: FileInfo): FileSink | string | null;
  onProgress?(fileId: string, transferred: number, direction: "in" | "out"): void;
  onComplete?(fileId: string, direction: "in" | "out"): void;
  onFailed?(fileId: string, reason: string, direction: "in" | "out"): void;
}

const FILE_ID = /^[A-Za-z0-9_-]{8,64}$/;
const MIME = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/i;
const MAX_NAME_LENGTH = 200;

/**
 * Invisible and direction-changing characters: bidi overrides turn
 * "invoice\u202Efdp.exe" into what reads as "invoiceexe.pdf", zero-width ones hide
 * text. Cf covers both; line and paragraph separators break the layout.
 */
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/**
 * Characters that draw as blank but are not spaces: the Hangul fillers, the braille blank, the combining grapheme
 * joiner. A run of them, or of spaces (em space and the like), would push the real extension out of view:
 * "Invoice.pdf" + 120 blanks + ".exe" reads as a PDF in a truncated bubble.
 */
const BLANK = /[\u034F\u115F\u1160\u2800\u3164\uFFA0]/gu;

/**
 * A run of whitespace, with the marks that sit on it: a mark that draws nothing (a variation selector, a Mongolian or
 * Khmer one) between two spaces must not keep them apart, or " \uFE0F" repeated is a blank run again.
 */
const SPACE_RUN = /(?:\s\p{M}*)+/gu;

/**
 * A run of characters meant to draw nothing (variation selectors, the Khmer inherent vowels, the Mongolian free
 * variation selectors). WebKit draws some of them as wide blanks after a letter, so "Invoice.pdf" + 150 of one +
 * ".exe" reads as a PDF there. A letter keeps one variation selector (its variant form); the rest go.
 */
const IGNORABLE_RUN = /\p{Default_Ignorable_Code_Point}+/gu;
const VARIATION_SELECTOR = /^\p{Variation_Selector}/u;

function dropIgnorable(run: string, offset: number, text: string): string {
  const kept = VARIATION_SELECTOR.exec(run)?.[0];
  return kept && offset > 0 && !/\s/u.test(text[offset - 1]) ? kept : "";
}

/**
 * Names Windows keeps for devices, whatever the case, with any extension, and with spaces before the dot:
 * "CON", "nul.txt", "COM1 .log" open a device there, not a file.
 */
const WINDOWS_DEVICE = /^(CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[0-9¹²³]|LPT[0-9¹²³])\s*(\.|$)/i;

/**
 * At most `MAX_NAME_LENGTH` characters. A longer name loses the end of its stem, not its extension (up to 15
 * characters after the last dot): "…report.pdf" stays a PDF to the system it is saved on.
 */
function shorten(name: string): string {
  const chars = [...name];
  if (chars.length <= MAX_NAME_LENGTH) return name;
  const extension = [.../\.[^.\s]{1,15}$/u.exec(name)?.[0] ?? ""];
  return chars.slice(0, MAX_NAME_LENGTH - extension.length).join("").trimEnd() + extension.join("");
}

/** UTF-16 units of a file name read before it is cleaned: far past `MAX_NAME_LENGTH`, whatever it hides. */
const MAX_RAW_NAME_UNITS = MAX_NAME_LENGTH * 64;
/** Of those, the units kept from its end, so that its extension is still the one it shows. */
const RAW_NAME_TAIL_UNITS = 256;

/**
 * `name` cut to `MAX_RAW_NAME_UNITS` before anything reads it whole: its start and its end, the middle gone (never half
 * of a surrogate pair). A 10 MiB name was cleaned whole, seconds of the CLI's daemon, to keep 200 characters of it.
 * "Invoice.pdf" + blanks + ".exe" keeps its ".exe".
 */
export function boundFileName(name: string): string {
  if (name.length <= MAX_RAW_NAME_UNITS) return name;
  let head = MAX_RAW_NAME_UNITS - RAW_NAME_TAIL_UNITS, tail = name.length - RAW_NAME_TAIL_UNITS;
  if (/[\uD800-\uDBFF]/.test(name[head - 1])) head--;
  if (/[\uDC00-\uDFFF]/.test(name[tail])) tail++;
  return name.slice(0, head) + name.slice(tail);
}

/** A file name is display text and a download suggestion, never a path. */
export function sanitizeFileName(name: string): string {
  const visible = boundFileName(name).replace(INVISIBLE, "").replace(BLANK, "").replace(/[/\\:]/g, "")
    .replace(IGNORABLE_RUN, dropIgnorable).replace(SPACE_RUN, " ");
  // Whitespace before the dots must not hide them: " .bashrc" is a dotfile too. Dots and spaces at the end go as
  // Windows drops them when it names the file: "a.exe." is saved there as "a.exe", and its mark must name that file.
  const clean = shorten(visible.replace(/^[\s.]+/, "").trim()).replace(/[\s.]+$/, "");
  if (WINDOWS_DEVICE.test(clean)) return shorten("_" + clean).replace(/[\s.]+$/, "");
  return clean || "file";
}

export function sanitizeMime(mime: string): string {
  return MIME.test(mime) ? mime.toLowerCase() : "application/octet-stream";
}

/** A size for people: B, KB, MB, GB, TB (powers of 1024), one decimal from KB up. */
export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024, unit = 0;
  // The unit is picked on the shown (rounded) value: 1023.97 KB is "1.0 MB", never "1024.0 KB".
  while (Math.round(value * 10) / 10 >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
  return `${value.toFixed(1)} ${units[unit]}`;
}

/** Raster images a UI may show inline. SVG is left out on purpose: it can carry scripts. */
export const PREVIEWABLE_IMAGE = /^image\/(png|jpe?g|gif|webp)$/;

/**
 * The type received bytes are served with. The peer picks the announced type,
 * and a blob: URL typed text/html or image/svg+xml would run in the app's
 * origin, so anything but a previewable image or playable audio or video is opaque bytes.
 * Audio and video keep their type because WebKit will not play what is typed as bytes.
 */
export function safeBlobType(mime: string): string {
  const clean = sanitizeMime(mime);
  return PREVIEWABLE_IMAGE.test(clean) || PLAYABLE_AUDIO.test(clean) || PLAYABLE_VIDEO.test(clean) ? clean : "application/octet-stream";
}

interface Incoming {
  file: FileInfo;
  sink: FileSink;
  received: number;
  idleTimer?: ReturnType<typeof setTimeout>;
  /** Writes are chained so a slow sink cannot reorder chunks. */
  queue: Promise<void>;
}

export class FileTransfers {
  private nextStreamId = 1;
  private readonly incoming = new Map<number, Incoming>();
  /** `lost`: stopped because the link went away (`closeAll`), not by the peer's reset. */
  private readonly outgoing = new Map<number, { fileId: string; cancelled: boolean; lost?: boolean }>();

  constructor(
    private readonly channel: FrameChannel,
    private readonly events: FileTransferEvents,
  ) {}

  /** Streams a file to the peer. Resolves once every byte is handed to the channel. */
  async send(file: FileInfo, source: AsyncIterable<Uint8Array>): Promise<void> {
    if (file.size > LIMITS.maxFileBytes) throw new Error("File is too large");
    const id = this.nextStreamId++;
    const state: { fileId: string; cancelled: boolean; lost?: boolean } = { fileId: file.id, cancelled: false };
    this.outgoing.set(id, state);

    try {
      this.channel.send(
        encodeControl({
          t: "file",
          id,
          f: file.id,
          ts: file.timestamp,
          n: sanitizeFileName(file.name),
          s: file.size,
          m: sanitizeMime(file.mime),
        }),
      );
      let sent = 0;
      const counted = async function* (this: FileTransfers) {
        for await (const part of source) {
          sent += part.length;
          yield part;
          this.events.onProgress?.(file.id, sent, "out");
        }
      }.call(this);
      await sendBody(this.channel, CHUNK_KIND.fileBody, id, counted, () => state.cancelled);
      // Only a reset from the peer is a refusal; the link closing under the send is said as a paired chat says it.
      if (state.cancelled) throw new Error(state.lost ? "Connection lost" : "The peer refused the file");
      if (sent !== file.size) throw new Error("File changed while it was being sent");
      this.events.onComplete?.(file.id, "out");
    } catch (error) {
      if (!state.cancelled) {
        try {
          this.channel.send(encodeControl({ t: "rst", id, d: "f", e: "aborted" }));
        } catch {
          // channel already closed
        }
      }
      this.events.onFailed?.(file.id, error instanceof Error ? error.message : String(error), "out");
      throw error;
    } finally {
      this.outgoing.delete(id);
    }
  }

  handleFile(frame: FileFrame): void {
    if (this.incoming.has(frame.id)) return;
    const refuse = (reason: string) => {
      try {
        this.channel.send(encodeControl({ t: "rst", id: frame.id, d: "f", e: reason }));
      } catch {
        // channel already closed
      }
    };
    if (!FILE_ID.test(frame.f)) return refuse("invalid file id");
    if (frame.s > LIMITS.maxFileBytes) return refuse("file too large");
    if (this.incoming.size >= LIMITS.maxIncomingFilesPerPeer) return refuse("too many transfers");

    const file: FileInfo = {
      id: frame.f,
      name: sanitizeFileName(frame.n),
      size: frame.s,
      mime: sanitizeMime(frame.m),
      timestamp: frame.ts,
    };
    const sink = this.events.onIncoming(file);
    if (!sink || typeof sink === "string") return refuse(sink || "refused");

    const entry: Incoming = { file, sink, received: 0, queue: Promise.resolve() };
    this.incoming.set(frame.id, entry);
    this.armIdleTimer(frame.id, entry);
  }

  handleChunk(chunk: ChunkFrame): void {
    const entry = this.incoming.get(chunk.id);
    if (!entry) return;

    entry.received += chunk.payload.length;
    if (entry.received > entry.file.size) return this.failIncoming(chunk.id, "more data than announced", true);

    if (chunk.payload.length > 0) {
      const payload = chunk.payload.slice();
      entry.queue = entry.queue.then(() => entry.sink.write(payload));
      this.events.onProgress?.(entry.file.id, entry.received, "in");
    }
    if (!chunk.end) return this.armIdleTimer(chunk.id, entry);

    if (entry.received !== entry.file.size) return this.failIncoming(chunk.id, "incomplete file", false);
    clearTimeout(entry.idleTimer);
    this.incoming.delete(chunk.id);
    entry.queue
      .then(() => entry.sink.close())
      .then(
        () => this.events.onComplete?.(entry.file.id, "in"),
        () => {
          entry.sink.abort();
          this.events.onFailed?.(entry.file.id, "could not store the file", "in");
        },
      );
  }

  handleReset(frame: ResetFrame): void {
    if (this.incoming.has(frame.id)) this.failIncoming(frame.id, frame.e || "cancelled by the sender", false);
    const sending = this.outgoing.get(frame.id);
    if (sending) sending.cancelled = true;
  }

  /** The link went away: nothing in flight can finish. */
  closeAll(): void {
    for (const id of [...this.incoming.keys()]) this.failIncoming(id, "connection lost", false);
    // A send the peer had already reset stays refused: that came first.
    for (const sending of this.outgoing.values()) if (!sending.cancelled) { sending.cancelled = true; sending.lost = true; }
  }

  private armIdleTimer(id: number, entry: Incoming): void {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => this.failIncoming(id, "transfer stalled", true), LIMITS.bodyIdleTimeoutMs);
  }

  private failIncoming(id: number, reason: string, notifyPeer: boolean): void {
    const entry = this.incoming.get(id);
    if (!entry) return;
    clearTimeout(entry.idleTimer);
    this.incoming.delete(id);
    entry.sink.abort();
    if (notifyPeer) {
      try {
        this.channel.send(encodeControl({ t: "rst", id, d: "f", e: reason }));
      } catch {
        // channel already closed
      }
    }
    this.events.onFailed?.(entry.file.id, reason, "in");
  }
}
