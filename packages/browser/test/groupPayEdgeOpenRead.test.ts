import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GhostlyNode } from "../src/engine/node";
import { db } from "../src/engine/db";
import type { GroupPayFrame, GroupView } from "../src/shared/types";
// covers: groups.payments.notes, groups.protocol.reactions

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });

describe("a private group's edges that open", () => {
  it("read the group's history once for my reactions and my payment notes said again", async () => {
    // Each edge that opens says my latest reactions and my latest payment notes again. The reactions shared one read of
    // the whole history; the payment notes read it all again for themselves, at the same moment: two whole-history reads
    // per group as its edges come up at every start.
    const g = `paynotes-${crypto.randomUUID()}`, chat = `group:${g}`, me = "me".padEnd(52, "y");
    const mine: GroupPayFrame = { t: "group-pay", g, id: "req00001", k: "req", f: "*", to: me, v: "21", u: "sat", d: 0, r: "cashu", ts: 1_000, st: "open" };
    await db.addMessage({ linkId: chat, id: "admin:1:0", member: "admin", text: "hello group", sender: "peer", timestamp: 1_500, via: "datalink", reactions: { me: { e: "👍", n: 2_000, at: 2_000 } } });
    await db.addMessage({ linkId: chat, id: "pay:req00001", member: me, text: "⚡ Requested 21 sats", sender: "me", timestamp: 1_000, via: "datalink",
      groupPay: { id: "req00001", kind: "request", from: "*", to: me, amount: "21", unit: "sat", decimals: 0, rail: "cashu", createdAt: 1_000, state: "open", mine } });
    cleanup.push(async () => { for (const m of await db.getMessages(chat)) await db.deleteMessage(chat, m.id); });
    const transport = { publish: vi.fn(async () => {}), resolve: vi.fn(async () => null), describe: () => ({ protocol: "in-process", relays: [] }) };
    const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn() }, { transport, automaticWallets: false });
    const inner = node as unknown as {
      links: Map<string, unknown>; groups: { signReaction(): object; view(id: string): GroupView | undefined };
      resendGroupReactions(groupId: string, linkId: string): Promise<void>; groupPayments: { edgeReady(groupId: string, linkId: string): Promise<void> };
    };
    const sent = new Map<string, unknown[]>();
    for (let e = 0; e < 7; e++) inner.links.set(`edge-${e}`, { stored: {}, link: { sendGroupFrame: (frame: Record<string, unknown>) => { sent.set(`edge-${e}`, [...sent.get(`edge-${e}`) ?? [], frame.id]); } } });
    vi.spyOn(inner.groups, "signReaction").mockReturnValue({});
    vi.spyOn(inner.groups, "view").mockImplementation(id => id === g
      ? { id: g, status: "active", myKey: me, createdAt: 0, members: [{ key: me }, { key: "admin" }] } as unknown as GroupView : undefined);
    const reads = vi.spyOn(db, "getMessages");
    cleanup.push(() => { reads.mockRestore(); });
    // As an edge's opening runs them (transportOps): the payment notes first, then the reactions.
    await Promise.all(Array.from({ length: 7 }, (_, e) => [inner.groupPayments.edgeReady(g, `edge-${e}`), inner.resendGroupReactions(g, `edge-${e}`)]).flat());
    expect(reads.mock.calls.filter(([id]) => id === chat)).toHaveLength(1);
    // Each edge still hears my payment note and my reaction.
    expect([...sent.values()].map(ids => [...ids].sort())).toEqual(Array(7).fill(["admin:1:0", "req00001"]));
  });
});
