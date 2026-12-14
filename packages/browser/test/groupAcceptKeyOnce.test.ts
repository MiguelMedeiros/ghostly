import { describe, expect, it } from "vitest";
import { createIdentity } from "@ghostly/core";
import { Groups, type GroupStore, type GroupsHost } from "../src/engine/groups";
import type { StoredGroup } from "../src/shared/types";
// covers: groups.invite, groups.remove-member

/**
 * A member key is made fresh for every accept and every join through a link, so a key the group's chain already
 * named is nobody new: an accept over a contact chat that names one is dropped, and nothing is noted about it.
 */
describe("an accept that names a key the group had before", () => {
  it("is dropped: the key stays out, and its former name stays its own", async () => {
    const groups = new Map<string, StoredGroup>();
    const store: GroupStore = { getGroups: async () => [...groups.values()], putGroup: async g => { groups.set(g.id, structuredClone(g)); }, deleteGroup: async id => { groups.delete(id); }, getMessages: async () => [] };
    const host: GroupsHost = {
      sendOnLink: () => {}, linkReady: () => true, contactName: link => link === "chat-ac" ? "Carol" : "Zed", edges: () => new Map(), openEdge: async () => "edge", closeEdge: async () => {},
      edgeNick: () => undefined, openEntry: async () => "entry", entries: () => new Map(), publish: async () => {}, resolve: async () => null, storeMessage: async () => {}, emit: () => {},
    };
    const alice = new Groups(host, store);
    const groupId = await alice.create("Ghosts", "mesh");
    await alice.invite(groupId, "chat-ac");
    const carol = createIdentity().pubKeyZ32;
    await alice.handleContactFrame("chat-ac", { t: "group-accept", g: groupId, key: carol });
    await alice.remove(groupId, carol);
    expect(alice.views()[0].formerNames).toEqual({ [carol]: "Carol" });
    await alice.invite(groupId, "chat-az");
    await alice.handleContactFrame("chat-az", { t: "group-accept", g: groupId, key: carol });
    const view = alice.views()[0];
    expect(view.members.map(m => m.key)).not.toContain(carol);
    expect(view.members).toHaveLength(1);
    expect(view.formerNames).toEqual({ [carol]: "Carol" });
    // A fresh key over the same chat still gets in.
    const zed = createIdentity().pubKeyZ32;
    await alice.handleContactFrame("chat-az", { t: "group-accept", g: groupId, key: zed });
    expect(alice.views()[0].members.find(m => m.key === zed)?.nick).toBe("Zed");
  });
});
