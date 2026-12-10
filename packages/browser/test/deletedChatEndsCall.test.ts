import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createIdentity } from "@ghostly/core";
import { GhostlyNode } from "../src/engine/node";
import type { StoredLink } from "../src/shared/types";
// covers: calls.paired

/**
 * A chat deleted while a call is on in it, from a page other than the call's (another tab of the extension, an engine
 * client): the engine hangs the call up on the chat's session before its link stops. It used to stop the link with
 * the call on, the call page's own hang-up then found no link to cross, and the contact stayed on "Reconnecting…"
 * until their media gave up.
 */
const nodes: GhostlyNode[] = [];
afterEach(async () => {
  for (const node of nodes.splice(0)) await node.shutdown();
  vi.useRealTimers();
});

function addChat(node: GhostlyNode, callOn: boolean) {
  const said: string[] = [];
  const link = {
    endCall: vi.fn((options: { declineRinging?: boolean }) => { said.push(`endCall:${options.declineRinging === true}`); return callOn; }),
    stop: vi.fn(async () => { said.push("stop"); }), depart: vi.fn(), setTyping: vi.fn(),
  };
  const row: StoredLink = { id: `chat-${crypto.randomUUID().slice(0, 8)}`, profile: "paired-chat/1", createdAt: 1, seedB64: createIdentity().seedB64,
    encKeyB64: createIdentity().seedB64, peerPubKeyZ32: createIdentity().pubKeyZ32, participationSeed: createIdentity().seedB64 };
  node["links"].set(row.id, { stored: row, myPubKeyZ32: "me", link: link as never, status: "online", dataLink: "open",
    presence: { online: true, lastPacketAt: 0, services: null }, lastMessageAt: 0, peerAck: 0, lastSyncAt: 0,
    poll: { polling: false, nextAt: 0, interval: 0 }, files: { receivedBytes: 0, wireIds: new Set(), incoming: new Map() } });
  return { row, link, said };
}

function engine() {
  const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn(), onAttention: vi.fn() }, { automaticWallets: false });
  nodes.push(node);
  return node;
}

describe("a chat deleted with a call on in it", () => {
  it("hangs the call up (and declines one ringing here) before its link stops, and keeps the session up for the hang-up to get there", async () => {
    const node = engine();
    const { row, said } = addChat(node, true);
    vi.useFakeTimers();
    node.removeLink({ linkId: row.id });
    expect(said).toEqual(["endCall:true"]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(said).toEqual(["endCall:true", "stop"]);
  });

  it("with no call on, its link stops at once", () => {
    const node = engine();
    const { row, said } = addChat(node, false);
    node.removeLink({ linkId: row.id });
    expect(said).toEqual(["endCall:true", "stop"]);
  });
});
