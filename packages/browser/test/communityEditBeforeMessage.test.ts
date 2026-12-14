// covers: groups.edit, groups.reactions, groups.community.send
import { afterEach, describe, expect, it } from "vitest";
import { COMMUNITY_REACTION_FRAME, communityEditFrame, parseCommunityEdit, readReaction } from "@ghostly/core";
import { GroupEdits } from "../src/engine/groupEdits";
import { Reactions } from "../src/engine/reactions";
import type { StoredMessage } from "../src/shared/types";
import { CommunityWorld, type Peer } from "./communityWorld";

/**
 * A member's edit and another's reaction that reach me in a community before their message (its frame was lost on the
 * way to me). My app holds them for it a while, in memory only (`EditBuffer`, the reactions' wait); my community took
 * their frames, so no catch-up hands them again. Across a restart the message kept its first text and the reaction
 * never showed. On headless engines (`CommunityWorld`), each member's app the real `GroupEdits` and `Reactions` on its
 * rows, as `GroupOps.communityApp` wires them, made again when the app restarts.
 */

interface App { edits: GroupEdits; reactions: Reactions; handed: string[] }
const apps = new Map<Peer, App>();

function appOf(world: CommunityWorld, peer: Peer, groupId: () => string): App {
  const row = (chat: string, id: string) => peer.messages.findIndex(m => m.linkId === chat && m.id === id);
  const messages = async (chat: string) => peer.messages.filter(m => m.linkId === chat);
  const message = async (chat: string, id: string) => peer.messages[row(chat, id)];
  const patch = async (chat: string, id: string, change: (m: StoredMessage) => Partial<StoredMessage> | null) => {
    const at = row(chat, id);
    const next = at >= 0 ? change(peer.messages[at]!) : null;
    if (!next) return undefined;
    return peer.messages[at] = { ...peer.messages[at]!, ...next };
  };
  const membership = () => {
    const view = world.view(peer, groupId());
    return view?.myKey ? { me: view.myKey, members: new Set(view.members.map(m => m.key)), community: true } : undefined;
  };
  return {
    edits: new GroupEdits({ messages, message, patch, remove: async () => {}, removeMine: async () => {}, changed: () => {}, membership, send: async () => null, now: () => world.now }),
    reactions: new Reactions({ messages, message, patch, changed: () => {}, now: () => world.now }),
    handed: [],
  };
}

async function community() {
  const world = new CommunityWorld();
  let id = "";
  const hooks = (p: Peer) => ({
    // As `GroupOps.communityApp`.
    communityApp: async (g: string, sender: string, frame: Record<string, unknown>) => {
      const app = apps.get(p)!;
      app.handed.push(String(frame.t));
      if (frame.t === COMMUNITY_REACTION_FRAME) { const r = readReaction(frame); if (r) await app.reactions.receiveInGroup(`group:${g}`, sender, r); return; }
      const edit = parseCommunityEdit(frame, sender);
      if (edit) await app.edits.receive(g, sender, edit);
    },
    // As the node's: the row, then what waited for it.
    storeMessage: async (m: StoredMessage) => {
      if (p.messages.some(r => r.id === m.id)) return false;
      p.messages.push(m);
      await apps.get(p)!.edits.stored(m);
      await apps.get(p)!.reactions.stored(m);
      return true;
    },
  });
  const admin = world.add("admin", hooks, { staysOnline: true });
  apps.set(admin, appOf(world, admin, () => id));
  id = await admin.groups.create("Releases");
  const link = await admin.groups.enableLink(id);
  await world.run(30_000);
  const peers = [admin];
  for (const name of ["bob", "carol"]) {
    const p = world.add(name, hooks);
    apps.set(p, appOf(world, p, () => id));
    await p.groups.joinByLink(link);
    await world.until(() => world.member(p, id), 5 * 60_000, 500);
    peers.push(p);
  }
  await world.until(() => peers.every(p => world.view(p, id)!.members.length === 3), 5 * 60_000, 1000);
  await world.run(30_000);
  const [, bob, carol] = peers as [Peer, Peer, Peer];
  const keyOf = (p: Peer) => world.view(p, id)!.myKey!;
  const bobKey = keyOf(bob), adminKey = keyOf(admin);

  // Bob's next message is lost on every way to Carol until `lose` is cleared; his edit and the admin's 🎉 reach her.
  let lose: number | "next" | null = "next";
  world.drop = (_from, to, f) => {
    if (to !== carol || f.t !== "group-msg" || f.s !== bobKey || lose === null) return false;
    if (lose === "next") lose = f.n as number;
    return f.n === lose;
  };
  const messageId = (await bob.groups.send(id, "original")).messageId!;
  await world.run(3_000);
  await bob.groups.sendCommunityApp(id, communityEditFrame({ id: messageId, e: 1, ts: world.now, m: "edited" }));
  await admin.groups.sendCommunityApp(id, { t: COMMUNITY_REACTION_FRAME, id: messageId, e: "🎉", n: 1 });
  await world.until(() => apps.get(carol)!.handed.length === 2, 60_000, 500);
  expect(world.texts(carol, id)).not.toContain("original");

  const shown = (p: Peer) => {
    const m = p.messages.find(r => r.id === messageId);
    return m && { text: m.text, reaction: m.reactions?.[adminKey]?.e };
  };
  const comes = async () => {
    lose = null;
    await world.until(() => !!shown(carol), 60_000, 1000);
    await world.run(10_000);
  };
  return { world, id, carol, shown, comes };
}

afterEach(() => { apps.clear(); });

describe("a member's edit and a reaction that reach me in a community before their message", { timeout: 180_000 }, () => {
  it("show when the message comes after my app restarted", async () => {
    const { world, id, carol, shown, comes } = await community();
    // Carol's app closes and opens again: what its engines held for the message is gone, her community's state saved.
    await world.restart(carol);
    apps.set(carol, appOf(world, carol, () => id));
    await comes();
    expect(shown(carol)).toEqual({ text: "edited", reaction: "🎉" });
  });

  it("show when the message comes after my app was killed (its community's state not saved)", async () => {
    const { world, id, carol, shown, comes } = await community();
    await world.restart(carol, true);
    apps.set(carol, appOf(world, carol, () => id));
    await comes();
    expect(shown(carol)).toEqual({ text: "edited", reaction: "🎉" });
  });

  it("show once, as they did, when my app kept running", async () => {
    const { carol, shown, comes } = await community();
    await comes();
    expect(shown(carol)).toEqual({ text: "edited", reaction: "🎉" });
    const row = carol.messages.find(m => m.text === "edited")!;
    expect(row.edit?.seq).toBe(1);
    expect(row.reactions && Object.keys(row.reactions)).toHaveLength(1);
  });
});
