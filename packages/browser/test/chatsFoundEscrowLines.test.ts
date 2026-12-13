import "fake-indexeddb/auto";
import { describe, expect, it, vi } from "vitest";
import { ChatTextSearch } from "../src/engine/chatSearch";
import { idbStoragePort } from "../src/engine/db";
import { messageMatchesSearch, normalizeSearchQuery } from "../src/engine/storagePort";
import { formatPlsEscrowBlock } from "../src/engine/escrowOps";
import { isHiddenPlsEscrowProtocolMessage } from "../src/shared/plsEscrowFilter";
import type { StoredMessage } from "../src/shared/types";
// covers: chats.list.search

/*
 * A chat's escrow protocol lines (WISP 208 frames Ghostly or pls-agent writes, `escrowProtocol`) are hidden from the
 * chat as from its list row, its unread count and its chimes, so the pages' search inside it never finds them. The
 * chat list's search, in the engine, still found the chat by their words: "escrow", "cancelled", the escrow's id.
 */

const ID = "esc_valid01abcde";
const frame = { t: "escrow", v: 1, op: "escrow.cancel", id: ID, ts: 1_760_000_000_000, by: "buyer" } as const;
const protocolLine = formatPlsEscrowBlock(frame, `🚫 Cancelled Taproot escrow ${ID}`);

const row = (linkId: string, id: string, text: string, patch: Partial<StoredMessage> = {}): StoredMessage =>
  ({ linkId, id, wireId: id, text, sender: "peer", timestamp: 1_760_000_000_000 + Number(id.replace(/\D/g, "")), via: "datalink", ...patch });

describe("the chat list's search and a chat's hidden escrow lines", () => {
  it("finds a chat by none of the words its hidden escrow lines carry, and by a person's own words around a fence", async () => {
    const hidden = row("hidden", "peer_1", protocolLine, { escrowProtocol: true });
    // The same words a person typed: shown in the chat, so found.
    const typed = row("typed", "peer_2", `Cancelled Taproot escrow ${ID}, see you`);
    // Prose a contact added next to a fence: the row shows, so it is found as any message is.
    const prose = row("prose", "peer_3", `terms: cancelled, the escrow is off\n${protocolLine}`, { escrowProtocol: true });
    expect(isHiddenPlsEscrowProtocolMessage(hidden)).toBe(true);
    expect(isHiddenPlsEscrowProtocolMessage(prose)).toBe(false);
    for (const message of [hidden, typed, prose, row("hidden", "peer_4", "see you tomorrow")]) await idbStoragePort.addMessage(message);

    const search = new ChatTextSearch(idbStoragePort);
    const chats = ["hidden", "typed", "prose"];
    expect(await search.found(chats, "cancelled")).toEqual(["typed", "prose"]);
    expect(await search.found(chats, ID)).toEqual(["typed", "prose"]);
    expect(await search.found(chats, "taproot escrow")).toEqual(["typed", "prose"]);
    // The chat's own messages still find it.
    expect(await search.found(chats, "see you")).toEqual(["hidden", "typed"]);
  });

  it("reads an escrow line's fences only when its words match the query", () => {
    // A search reads every row of a chat it does not find: a chat of escrow lines was parsed in whole at each letter.
    // A frame of its own: the filter checks each frame once, and the test above has checked protocolLine's.
    const line = formatPlsEscrowBlock({ ...frame, ts: frame.ts + 1 }, `🚫 Cancelled Taproot escrow ${ID}`);
    const lines = Array.from({ length: 200 }, (_, i) => row("lines", `peer_${i}`, line, { escrowProtocol: true }));
    const parse = vi.spyOn(JSON, "parse");
    try {
      expect(lines.filter((line) => messageMatchesSearch(line, normalizeSearchQuery("see you")))).toEqual([]);
      expect(parse).not.toHaveBeenCalled();
      // A query its words hold still meets the hidden line's check, which leaves it out.
      expect(lines.filter((line) => messageMatchesSearch(line, normalizeSearchQuery("cancelled")))).toEqual([]);
      expect(parse).toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
  });
});
