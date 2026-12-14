import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { FileTransferRecord } from "@ghostly/core";
import { registerFileBytes } from "@ghostly/browser/shared/fileBytes";
import { fileStore, type StoredFile } from "@ghostly/browser/shared/idb";
import { endedTransfer } from "@ghostly/browser/shared/storedFiles";
import type { EngineState, FileTransferView, LinkView } from "@ghostly/browser/shared/types";
import { callApi, type ApiContext } from "../src/api";
import { NodeFileBytes } from "../src/runtime/fileBytes";
import { openPersistentIndexedDb } from "../src/runtime/storage";
import { chatViewOf, groupViewOf } from "./support/chatView";
// covers: headless.files

/**
 * A 1:1 file that ended failed, declined or cancelled before this run has no transfer in the engine's state (nor one
 * that ended in this run once newer ones ended): only its record says how it ended. Every file command answers it as it
 * did when the engine kept a view of it in every state: the answers below were taken on the build before (the views
 * then built at start by `FileDesk.restore`), and must stay the same byte for byte (the CLI's JSON is a contract).
 */
const LINK = "chat-one";
const link = { id: LINK, label: "Alice", peerPubKeyZ32: "palice", createdAt: 1, lastMessageAt: 0, profile: "paired-chat/1", dataLink: "open",
  capabilities: { files: true, largeFiles: true }, pairing: { status: "ready" } } as unknown as LinkView;

const SIZE = 12_582_912, AT = 1_700_000_000_000;
const record = (direction: "in" | "out", wire: string, state: FileTransferRecord["state"], error: string, confirmed = 8_388_608): FileTransferRecord =>
  ({ id: wire, direction, file: { id: wire, name: `${wire}.bin`, size: SIZE, mime: "application/octet-stream", timestamp: AT }, state, confirmed, since: AT, error });

/** Each way a 1:1 file ends other than done, sent and received. */
const FILES: [string, FileTransferRecord][] = [
  [`${LINK}-out-failed`, record("out", "failed", "failed", "The contact stopped answering")],
  [`${LINK}-out-declined`, record("out", "declined", "declined", "Declined by your contact", 0)],
  [`${LINK}-out-cancelled`, record("out", "cancelled", "cancelled", "You cancelled it")],
  [`${LINK}-in-failed`, record("in", "wfailed", "failed", "The file arrived damaged")],
  [`${LINK}-in-cancelled`, record("in", "wcancelled", "cancelled", "Cancelled by the sender")],
  [`${LINK}-in-declined`, record("in", "wdeclined", "declined", "You declined it", 0)],
];

/** As the engine keeps it: the record, and the transfer it showed as it ended (`FileDesk.save`). */
const stored = (id: string, r: FileTransferRecord): StoredFile => ({
  id, linkId: LINK, createdAt: AT, direction: r.direction, ...(r.direction === "out" && { wireId: r.id }),
  metadata: { name: r.file.name, size: r.file.size, mime: r.file.mime, timestamp: r.file.timestamp },
  transfer: { state: "failed", transferred: r.confirmed, size: r.file.size, error: r.error }, wire3: r,
} as StoredFile);

let dir: string;
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "ghostly-file-ended-record-"));
  await openPersistentIndexedDb(join(dir, "db"));
  registerFileBytes("native", async () => new NodeFileBytes(join(dir, "files")), true);
  for (const [id, r] of FILES) await fileStore.put(stored(id, r));
});

function world(transfers: Record<string, FileTransferView>) {
  const node = {
    chatView: chatViewOf, groupView: groupViewOf,
    getState: () => ({ links: [link], groups: [], settings: {}, transport: {}, transfers }) as unknown as EngineState,
    transfers: new Map(Object.entries(transfers)),
    fileAction: vi.fn(),
    fileMessages: async () => FILES.map(([id, r], i) => ({ linkId: LINK, id: r.direction === "out" ? `me_${AT + i}` : `peer_${r.id}`, sender: r.direction === "out" ? "me" : "peer",
      timestamp: AT + i, text: "", file: { id, name: r.file.name, size: r.file.size, mime: r.file.mime } })),
  };
  const ctx = { runtime: { server: { node }, paths: { name: "default" } }, hub: { onEvent: () => () => {}, onState: () => () => {}, lastSeq: 0, replay: () => [] }, mode: "daemon", version: "test" } as unknown as ApiContext;
  return { ctx, node };
}

/** What each file command answers (or refuses) for each file, as JSON, and what reached the engine. */
async function answers(transfers: Record<string, FileTransferView>): Promise<string> {
  const { ctx, node } = world(transfers);
  const out: Record<string, unknown> = {};
  const run = async (key: string, method: string, params: Record<string, unknown>) => {
    try { out[key] = { ok: await callApi(ctx, method, params) }; } catch (error) {
      const { code, message, details } = error as { code?: string; message?: string; details?: unknown };
      out[key] = { error: { code, message, details } };
    }
  };
  await run("list", "file.list", { chat: LINK });
  for (const [id] of FILES) {
    await run(`${id} wait`, "file.wait", { file: id, timeout: 1 });
    if (id.includes("-in-")) await run(`${id} save`, "file.save", { file: id, path: join(dir, "saved.bin") });
    for (const action of ["accept", "decline", "pause", "resume", "cancel", "resend", "request"]) await run(`${id} ${action}`, "file.action", { file: id, action });
  }
  out.engine = node.fileAction.mock.calls;
  return JSON.stringify(out, null, 2);
}

describe("a 1:1 file that ended, with no transfer in the engine's state", () => {
  it("list, wait, save and every action answer as when the engine kept a view of it, byte for byte", async () => {
    const before = readFileSync(join(import.meta.dirname, "fixtures", "endedFileAnswers.json"), "utf8").trimEnd();
    expect(await answers({})).toBe(before);
  });

  it("the answers kept are those the engine's views give today", async () => {
    const before = readFileSync(join(import.meta.dirname, "fixtures", "endedFileAnswers.json"), "utf8").trimEnd();
    expect(await answers(Object.fromEntries(FILES.map(([id, r]) => [id, endedTransfer(r)!])))).toBe(before);
  });
});
