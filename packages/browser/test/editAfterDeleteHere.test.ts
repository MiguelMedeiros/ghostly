// covers: chat.edit.wire
import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { twoEngines } from "./helpers/twoEngines";

/**
 * A delete here of my message whose edit the contact has not confirmed yet (WISP 400 § Edits, § Delete for everyone):
 * the delete forgets this device's copy and tells nobody, and the edit already made still reaches the contact, as it
 * would have. Two real engines, Alice and Bob, over a stand-in for Iroh; Bob is away (stopped) or the edit is held by
 * the send pace (10 in 10 s per chat).
 */

Object.defineProperty(globalThis.navigator, "storage", { value: { estimate: async () => ({ quota: 50 * 1024 ** 3, usage: 10 * 1024 ** 3 }) }, configurable: true });

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });

const LONG = { timeout: 40_000, interval: 25 };

async function world() {
  const w = await twoEngines();
  cleanup.push(w.close);
  await w.ready();
  return w;
}

/** Alice sends a text and Bob has it: delivered on her side. */
async function sent(w: Awaited<ReturnType<typeof world>>, text: string) {
  const { messageId, error } = await w.node("alice").sendMessage({ linkId: w.linkId, text });
  expect(error).toBeFalsy();
  await vi.waitFor(async () => expect(await w.row("bob", text)).toBeDefined(), LONG);
  await vi.waitFor(async () => expect((await w.rows("alice")).find(m => m.id === messageId)?.delivery).toBe("delivered"), LONG);
  return messageId!;
}

describe("an edit of a message I delete here before the contact confirms it", () => {
  it("still reaches the contact who was away, and nothing of it is left here once confirmed", async () => {
    const w = await world();
    const id = await sent(w, "Meet at 9");
    await w.away("bob");
    expect(await w.node("alice").editMessage({ linkId: w.linkId, messageId: id, text: "Meet at 10" })).toMatchObject({ error: null });
    expect((await w.rows("alice")).find(m => m.id === id)?.edit?.pending).toBe(true);
    expect(w.node("alice").deleteMessage({ linkId: w.linkId, messageId: id })).toEqual({ everyone: false });
    await vi.waitFor(async () => expect((await w.rows("alice")).find(m => m.id === id)).toBeUndefined());

    await w.back("bob");
    await vi.waitFor(async () => expect(await w.row("bob", "Meet at 10")).toMatchObject({ edit: { seq: 1 } }), LONG);
    expect(await w.row("bob", "Meet at 9")).toBeUndefined();
    // Confirmed: the record goes, in memory and on disk, and the message never comes back here.
    await vi.waitFor(async () => expect((await w.storedLink("alice"))?.keptEdits).toBeUndefined(), LONG);
    expect(w.live("alice")?.stored.keptEdits).toBeUndefined();
    expect((await w.rows("alice")).find(m => m.id === id)).toBeUndefined();
  }, 120_000);

  it("still goes after Alice's app restarts before Bob comes back", async () => {
    const w = await world();
    const id = await sent(w, "Total: 40 sats");
    await w.away("bob");
    expect(await w.node("alice").editMessage({ linkId: w.linkId, messageId: id, text: "Total: 50 sats" })).toMatchObject({ error: null });
    w.node("alice").deleteMessage({ linkId: w.linkId, messageId: id });
    // Kept with the chat's row (not shown: no row of it here) before the app closes.
    await vi.waitFor(async () => expect((await w.storedLink("alice"))?.keptEdits?.map(k => [k.id, k.e, k.text])).toEqual([[id, 1, "Total: 50 sats"]]));
    await vi.waitFor(async () => expect((await w.rows("alice")).find(m => m.id === id)).toBeUndefined());
    await w.stop("alice");
    await w.start("alice");

    await w.back("bob");
    await vi.waitFor(async () => expect(await w.row("bob", "Total: 50 sats")).toMatchObject({ edit: { seq: 1 } }), LONG);
    await vi.waitFor(async () => expect((await w.storedLink("alice"))?.keptEdits).toBeUndefined(), LONG);
    expect((await w.rows("alice")).find(m => m.id === id)).toBeUndefined();
  }, 120_000);

  it("held by the send pace while the contact is live, still goes once the pace allows", async () => {
    const w = await world();
    const ids: string[] = [];
    for (let i = 0; i < 11; i++) ids.push(await w.node("alice").sendMessage({ linkId: w.linkId, text: `line ${i}` }).then(r => r.messageId!));
    await vi.waitFor(async () => expect((await w.rows("alice")).filter(m => ids.includes(m.id) && m.delivery === "delivered")).toHaveLength(11), LONG);
    await vi.waitFor(async () => expect((await w.rows("bob")).filter(m => m.text.startsWith("line "))).toHaveLength(11), LONG);
    // 11 edits at once: 10 go now, the 11th waits for the pace, and is deleted here meanwhile.
    for (let i = 0; i < 11; i++) expect(await w.node("alice").editMessage({ linkId: w.linkId, messageId: ids[i], text: `line ${i}, fixed` })).toMatchObject({ error: null });
    w.node("alice").deleteMessage({ linkId: w.linkId, messageId: ids[10] });
    await vi.waitFor(async () => expect((await w.rows("alice")).find(m => m.id === ids[10])).toBeUndefined());
    // Held when it was deleted: the contact still has the first text.
    expect(await w.row("bob", "line 10")).toBeDefined();

    await vi.waitFor(async () => expect((await w.rows("bob")).filter(m => m.text.endsWith(", fixed"))).toHaveLength(11), LONG);
    await vi.waitFor(() => expect(w.live("alice")?.stored.keptEdits).toBeUndefined(), LONG);
  }, 120_000);

  it("a delete for everyone of an edited message still takes it off the contact's device: no edit is kept", async () => {
    const w = await world();
    const id = await sent(w, "Wrong address");
    await w.away("bob");
    expect(await w.node("alice").editMessage({ linkId: w.linkId, messageId: id, text: "Right address" })).toMatchObject({ error: null });
    expect(await w.node("alice").removeMessage({ linkId: w.linkId, messageId: id })).toEqual({ error: null });
    await vi.waitFor(async () => expect((await w.rows("alice")).find(m => m.id === id)).toBeUndefined());
    expect(w.live("alice")?.stored.keptEdits).toBeUndefined();

    await w.back("bob");
    await vi.waitFor(async () => expect(await w.row("bob", "Wrong address")).toBeUndefined(), LONG);
    expect(await w.row("bob", "Right address")).toBeUndefined();
    await vi.waitFor(() => expect(w.live("alice")?.stored.removals).toEqual([]), LONG);
    expect((await w.storedLink("alice"))?.keptEdits).toBeUndefined();
  }, 120_000);

  it("a purge of it (the CLI's `--purge`) leaves none of its words here: the kept edit goes, and never reaches the contact", async () => {
    const w = await world();
    const id = await sent(w, "Room 12");
    await w.away("bob");
    expect(await w.node("alice").editMessage({ linkId: w.linkId, messageId: id, text: "Room 14" })).toMatchObject({ error: null });
    const message = (await w.rows("alice")).find(m => m.id === id)!;
    w.node("alice").deleteMessage({ linkId: w.linkId, messageId: id });
    await vi.waitFor(async () => expect((await w.rows("alice")).find(m => m.id === id)).toBeUndefined());
    await w.node("alice").forgetQuotesOf(message);
    expect(w.live("alice")?.stored.keptEdits).toBeUndefined();
    expect(JSON.stringify(await w.storedLink("alice"))).not.toContain("Room 14");

    await w.back("bob");
    await new Promise(resolve => setTimeout(resolve, 3_000));
    expect(await w.row("bob", "Room 12")).toBeDefined();
    expect(await w.row("bob", "Room 14")).toBeUndefined();
  }, 120_000);
});
