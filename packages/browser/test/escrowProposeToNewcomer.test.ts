// covers: payments.escrow.engine
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkStatusCard, createIdentity } from "@ghostly/core";
import { EscrowEsploraClient } from "../src/engine/escrowEsplora";
import { EscrowOps } from "../src/engine/escrowOps";
import type { GhostlyNode } from "../src/engine/node";
import { STORES, transact } from "../src/shared/idb";
import type { GroupView, Settings, StoredMessage } from "../src/shared/types";

/*
 * An open escrow proposal in a private group reaches a member let in after it (WISP 208 § 4.1, Proposals and
 * newcomers): a new member gets no history, so a mediator who joins by the group's link never saw the propose frame
 * and could not take the open arbitrator slot. The buyer's engine asks the group to say that very message again to the
 * newcomers (`Groups.sayAgainToNewcomers`, faked here as the group layer delivers it: the same row, under its own id).
 */

type Role = "buyer" | "seller" | "mediator";
const ROLES: readonly Role[] = ["buyer", "seller", "mediator"];
type Said = "sent" | "reached" | "wait" | "gone";

interface Peer {
  ops: EscrowOps;
  node: Record<string, unknown>;
  messages: StoredMessage[];
}

function offlineEsplora(): EscrowEsploraClient {
  return new EscrowEsploraClient({
    maxConcurrent: 1,
    timeoutMs: 1_000,
    urlsByNetwork: { mutinynet: ["https://esplora.test/api"] },
    fetch: async () => new Response("[]", { status: 200 }),
  });
}

function groupHarness(initial: readonly Role[]) {
  const groupId = "grp_newcomer_01";
  const linkId = `group:${groupId}`;
  const members = new Set<Role>(initial);
  const keys = Object.fromEntries(ROLES.map((r) => [r, createIdentity().pubKeyZ32])) as Record<Role, string>;
  const peers = {} as Record<Role, Peer>;
  /** Every `sayAgainToNewcomers` asked, by whom; `answers` replaces the group layer's answer, one call each. */
  const said: { by: Role; messageId: string; answer: Said }[] = [];
  const answers: Said[] = [];
  let seq = 0;

  const rowFor = (to: Role, row: StoredMessage, author: Role): StoredMessage =>
    ({ ...structuredClone(row), sender: to === author ? "me" : "peer", member: keys[author] }) as StoredMessage;

  for (const role of ROLES) {
    const messages: StoredMessage[] = [];
    const settings: Settings = {
      online: true,
      nick: role,
      relays: [],
      iceServers: [],
      mints: [],
      mintsInitialized: false,
      escrowAutoApproveSats: 1_000_000,
    };
    const view = (): GroupView | undefined =>
      members.has(role)
        ? ({
            id: groupId,
            name: "Protected payment",
            createdAt: 1_000,
            profile: "mesh",
            status: "active",
            myKey: keys[role],
            isAdmin: role === "buyer",
            canSend: true,
            lastMessageAt: 1_000,
            invited: [],
            memberLinks: {},
            members: [...members].map((r) => ({ key: keys[r], role: r === "buyer" ? "admin" : "member", me: r === role, nick: r, online: true, missing: 0 })),
          } as unknown as GroupView)
        : undefined;
    const node: Record<string, unknown> = {
      options: {},
      settings,
      networkOn: true,
      links: new Map(),
      bitcoins: { testnet: { sources: { active: undefined } } },
      groups: {
        view: (id: string) => (id === groupId ? view() : undefined),
        views: () => [view()].filter(Boolean),
        // The group layer: my message, under its own id, to each member now in the group that does not hold it.
        sayAgainToNewcomers: async (gid: string, messageId: string): Promise<Said> => {
          const mine = messages.find((m) => m.id === messageId && m.sender === "me");
          let answer: Said = answers.shift() ?? (gid === groupId && mine ? "reached" : "gone");
          if (answer === "reached" && mine) {
            for (const to of [...members].filter((r) => r !== role)) {
              if (peers[to].messages.some((m) => m.id === messageId)) continue;
              const row = rowFor(to, mine, role);
              peers[to].messages.push(row);
              await peers[to].ops.onStoredMessage(row);
              answer = "sent";
            }
          }
          said.push({ by: role, messageId, answer });
          return answer;
        },
      },
      storage: {
        getMessages: async () => [...messages],
        getMessage: async (_scope: string, id: string) => messages.find((m) => m.id === id),
      },
      metaChanged: () => {},
      sendGroupMessage: async (params: { groupId: string; text: string; card?: unknown }) => {
        const messageId = `${keys[role]}:0:${++seq}`;
        const checked = params.card ? checkStatusCard(params.card) : undefined;
        const card = checked && "card" in checked ? checked.card : undefined;
        const row = { id: messageId, linkId, sender: "me", member: keys[role], text: params.text, timestamp: Date.now() + seq, ...(card && { card }) } as StoredMessage;
        const to = [role, ...[...members].filter((r) => r !== role)];
        for (const r of to) peers[r].messages.push(rowFor(r, row, role));
        for (const r of to) await peers[r].ops.onStoredMessage(peers[r].messages.find((m) => m.id === messageId)!);
        return { error: null, messageId };
      },
      editMessage: async (params: { linkId: string; messageId: string; text: string; card?: unknown }) => {
        const checked = params.card ? checkStatusCard(params.card) : undefined;
        const card = checked && "card" in checked ? checked.card : undefined;
        for (const r of ROLES) {
          const i = peers[r].messages.findIndex((m) => m.id === params.messageId);
          if (i < 0) continue;
          peers[r].messages[i] = { ...peers[r].messages[i], text: params.text, ...(card && { card: structuredClone(card) }) };
          if (r !== role && card?.kind === "escrow") await peers[r].ops.onPeerCardObserved(peers[r].messages[i], card);
        }
        return { error: null, messageId: params.messageId };
      },
    };
    const ops = new EscrowOps(node as unknown as GhostlyNode);
    ops.setEsploraClient(offlineEsplora());
    peers[role] = { ops, node, messages };
  }

  /** `role` is let in (by the group's link): every member's engine hears that the roster changed, as `deviceOps` tells it. */
  const letIn = async (role: Role) => {
    members.add(role);
    for (const r of members) await peers[r].ops.groupMembersChanged(groupId);
  };
  const propose = (extra: { deadlineAt?: number } = {}) =>
    peers.buyer.ops.escrowPropose({
      linkId,
      title: "Logo design",
      network: "mutinynet",
      amountSats: 50_000,
      terms: "Three logo drafts, one revision.",
      ...extra,
    });
  return { groupId, linkId, keys, peers, members, said, answers, letIn, propose };
}

beforeEach(async () => {
  await transact([STORES.settings], (s) => {
    s[STORES.settings].clear();
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("an open escrow proposal and a member let in after it", { timeout: 30_000 }, () => {
  it("a mediator who joins by the link gets the propose frame and takes the open arbitrator slot", async () => {
    const h = groupHarness(["buyer", "seller"]);
    const proposed = await h.propose();
    const id = proposed.escrow.id;
    await h.peers.seller.ops.escrowJoin({ linkId: h.linkId, id, role: "seller" });
    await expect(h.peers.mediator.ops.escrowStatus({ id })).rejects.toThrow();

    await h.letIn("mediator");
    // Said again by the buyer only, the propose frame's own message, never the card.
    expect(h.said.map((s) => [s.by, s.messageId, s.answer])).toEqual([["buyer", proposed.messageId, "sent"]]);
    expect(h.peers.mediator.messages.map((m) => m.id)).toEqual([proposed.messageId]);
    const seen = await h.peers.mediator.ops.escrowStatus({ id });
    expect(seen.state).toBe("proposed");
    expect(h.peers.mediator.ops.isAcceptedProtocolMessage(h.linkId, proposed.messageId!)).toBe(true);
    expect(h.peers.mediator.ops["records"].get(id)!.rejectedFrames).toBe(0);

    await h.peers.mediator.ops.escrowJoin({ linkId: h.linkId, id, role: "arbitrator" });
    await vi.waitFor(async () => {
      const b = await h.peers.buyer.ops.escrowStatus({ id });
      expect(b.state).toBe("joined");
      expect(h.peers.buyer.ops["records"].get(id)!.machine.roles.arbitrator.peer).toBe(h.keys.mediator);
    });

    // Accepted: the roster changes again, nothing is said again.
    const before = h.said.length;
    await h.letIn("mediator");
    expect(h.said.slice(before)).toEqual([]);
  });

  it("is not said again once cancelled or past its deadline, nor by a member who did not propose it", async () => {
    const h = groupHarness(["buyer", "seller"]);
    const late = await h.propose({ deadlineAt: Date.now() - 60_000 });
    const cancelled = await h.propose();
    await h.peers.buyer.ops.escrowCancel({ id: cancelled.escrow.id, reason: "changed my mind" });
    expect((await h.peers.seller.ops.escrowStatus({ id: late.escrow.id })).state).toBe("proposed");

    await h.letIn("mediator");
    expect(h.said).toEqual([]);
    await expect(h.peers.mediator.ops.escrowStatus({ id: late.escrow.id })).rejects.toThrow();
  });

  it("a copy delivered twice, or to a member who had it, changes nothing", async () => {
    const h = groupHarness(["buyer", "seller"]);
    const proposed = await h.propose();
    const id = proposed.escrow.id;
    await h.letIn("mediator");
    for (const role of ["seller", "mediator"] as const) {
      const row = h.peers[role].messages.find((m) => m.id === proposed.messageId)!;
      await h.peers[role].ops.onStoredMessage({ ...row });
      await h.peers[role].ops.onStoredMessage({ ...row });
      const rec = h.peers[role].ops["records"].get(id)!;
      expect(rec.rejectedFrames).toBe(0);
      expect(rec.machine.state).toBe("proposed");
      expect([...h.peers[role].ops["records"].keys()]).toEqual([id]);
      expect(h.peers[role].ops.isAcceptedProtocolMessage(h.linkId, proposed.messageId!)).toBe(true);
    }
    // The group layer already reached everyone: asked again, nothing goes.
    await h.letIn("mediator");
    expect(h.said.map((s) => s.answer)).toEqual(["sent", "reached"]);
  });

  it("asks again while the current epoch's key has not arrived, a bounded number of times", async () => {
    const h = groupHarness(["buyer", "seller"]);
    const proposed = await h.propose();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    h.answers.push("wait", "wait");
    await h.letIn("mediator");
    expect(h.said.map((s) => s.answer)).toEqual(["wait"]);
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.advanceTimersByTimeAsync(5_000);
    // The copy's delivery stores through IndexedDB, whose callbacks the faked timers hold: waited for, not raced.
    await vi.waitFor(() => expect(h.said.map((s) => s.answer)).toEqual(["wait", "wait", "sent"]));
    expect(h.peers.mediator.messages.map((m) => m.id)).toEqual([proposed.messageId]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.said).toHaveLength(3);

    // A key that never comes: twelve more tries, then left to the next change of the roster.
    const other = groupHarness(["buyer", "seller"]);
    await other.propose();
    other.answers.push(...Array<Said>(40).fill("wait"));
    await other.letIn("mediator");
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(other.said).toHaveLength(13);
  });

  it("is still said again after a restart: the proposal's message is kept with the record", async () => {
    const h = groupHarness(["buyer", "seller"]);
    const proposed = await h.propose();
    const restarted = new EscrowOps(h.peers.buyer.node as unknown as GhostlyNode);
    restarted.setEsploraClient(offlineEsplora());
    await restarted.start();
    h.peers.buyer.ops.stop();
    h.peers.buyer.ops = restarted;
    await h.letIn("mediator");
    expect(h.said.map((s) => [s.by, s.messageId, s.answer])).toEqual([["buyer", proposed.messageId, "sent"]]);
    expect((await h.peers.mediator.ops.escrowStatus({ id: proposed.escrow.id })).state).toBe("proposed");
    restarted.stop();
  });
});
