// covers: extension.engine
import { describe, expect, it, vi } from "vitest";
import { copyingSink } from "../src/engine/copyingSink";
import type { EngineClientSink } from "../src/engine/server";
import type { PostedEvent } from "../src/shared/rpc";
import type { EngineState, EscrowSummaryView } from "../src/shared/types";

/*
 * The extension's port copies each state to each page. The engine builds every escrow's summary again for each state
 * (`EscrowOps.summaries`), so each state carried all of them to every tab, though none changed: ~730 bytes an escrow,
 * 36 KB a state at 50 escrows, about a contact typing or a file's progress (every 250 ms). Now a state whose escrows are
 * the ones this page was sent last leaves them out (`keptEscrows`), and the page keeps its own (`keptState`).
 */

const escrow = (i: number, more: Partial<EscrowSummaryView> = {}): EscrowSummaryView => ({
  id: `esc_${i}`, linkId: `chat-${i % 3}`, title: `Escrow ${i}`, state: "settled", network: "signet", collateralType: "plain",
  amountSats: 10_000 + i, sellerBondSats: 0, totalCollateralSats: 10_000 + i, minConfirmations: 1, confirmations: 3, timelockBlocks: 144,
  termsHash: "ab".repeat(32), addressMismatch: false, myRole: "buyer", boundKeysCount: 3, fallbackPayoutAddress: `tb1p${"q".repeat(58)}`,
  roleSlots: { buyer: { label: "Me", bound: true, signed: true, open: false, isMe: true }, seller: { label: "Ana", bound: true, signed: true, open: false }, arbitrator: { label: "Bruno", bound: true, signed: true, open: false } },
  updatedAt: 1_700_000_000_000 - i, ...more,
}) as EscrowSummaryView;

/** As the engine does: every summary a new object, each state. */
const stateOf = (escrows: EscrowSummaryView[], typing = false) => ({
  settings: { nick: "me" }, links: [{ id: "chat-0", peerTyping: typing }], groups: [], payments: {}, wallet: { balance: 0 }, transfers: {},
  ...(escrows.length > 0 && { escrows: structuredClone(escrows) }),
}) as unknown as EngineState;

describe("escrows over the extension's port", () => {
  it("a state whose escrows are the ones the page has leaves them out, and the page's escrows stay the engine's", async () => {
    const sinks = new Set<EngineClientSink>();
    const bytes: number[] = [];
    let now = stateOf(Array.from({ length: 50 }, (_, i) => escrow(i)));
    const post = (state: EngineState) => { now = state; for (const sink of sinks) sink.post({ kind: "state", state }); };

    // The real page client, whose port copies each message as JSON.
    vi.resetModules();
    const host = await import("../src/host");
    const { engine } = await import("../src/platform/engine");
    host.setBrowserHost({
      version: "test", features: { shareLocalServices: false, openServices: false }, requestLocalAccess: async () => false, openService: async () => {},
      connect: async (onMessage: (message: PostedEvent) => void) => {
        const sink = copyingSink((message) => {
          const text = JSON.stringify(message);
          if (message.kind === "state") bytes.push(text.length);
          onMessage(JSON.parse(text));
        });
        sinks.add(sink);
        sink.post({ kind: "state", state: now });
        return { send: () => {} };
      },
    } as Parameters<typeof host.setBrowserHost>[0]);
    await engine.connect();
    const same = () => expect(engine.state!.escrows).toEqual(now.escrows);
    same();
    const first = bytes.at(-1)!;

    // A contact typing, then stopping: the same escrows, built again.
    post(stateOf(now.escrows!, true));
    same();
    expect(engine.state!.links[0].peerTyping).toBe(true);
    post(stateOf(now.escrows!));
    same();
    expect(bytes.at(-1)!, "a state about a contact typing carries no escrow").toBeLessThan(first / 10);

    // One escrow's confirmations move: the escrows go again.
    post(stateOf(now.escrows!.map((e, i) => (i === 7 ? { ...e, confirmations: 4 } : e))));
    same();
    expect(engine.state!.escrows![7].confirmations).toBe(4);
    post(stateOf(now.escrows!));
    same();

    // Every escrow gone (the state has none, as the engine's does then), and one back.
    post(stateOf([]));
    expect(engine.state!.escrows).toBeUndefined();
    post(stateOf([escrow(1)]));
    same();
    post(stateOf([escrow(1)]));
    same();
  });

  it("a tab that opens later gets the escrows whole: each tab's port has its own last state", () => {
    const escrows = [escrow(0), escrow(1)];
    const a: PostedEvent[] = [], b: PostedEvent[] = [];
    const tabA = copyingSink((m) => a.push(m));
    tabA.post({ kind: "state", state: stateOf(escrows) });
    tabA.post({ kind: "state", state: stateOf(escrows) });
    const tabB = copyingSink((m) => b.push(m));
    tabB.post({ kind: "state", state: stateOf(escrows) });
    const last = (list: PostedEvent[]) => (list.at(-1) as Extract<PostedEvent, { kind: "state" }>).state;
    expect(last(a).escrows).toBeUndefined();
    expect(last(b).escrows?.map((e) => e.id)).toEqual(["esc_0", "esc_1"]);
  });
});
