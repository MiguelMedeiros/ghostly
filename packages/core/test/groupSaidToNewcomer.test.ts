// covers: groups.catch-up
import { describe, expect, it } from "vitest";
import { createIdentity, identityFromSeedB64 } from "../src/identity";
import { GroupSession, groupMessageId, type GroupMessageFrame } from "../src/groupSession";
import { Mesh, clone } from "./support/groupMesh";

/*
 * A line said again to a member let in after it, at the app's asking (WISP 902 · Group Mesh § Catch-up, Said again to
 * a newcomer): an open escrow proposal (WISP 208 § 4.1) has to reach a mediator who joins by the group's link after it
 * was written, though a new member gets no history otherwise. The same text and time, sealed under the current epoch
 * with `o` naming the first frame, to those members alone; once per member.
 */

/** Let in by `admin` at `at`, with edges to everyone already in except `apart`. */
async function letIn(mesh: Mesh, admin: GroupSession, name: string, at: number, opts: { apart?: GroupSession[] } = {}): Promise<GroupSession> {
  const seed = createIdentity().seedB64, key = identityFromSeedB64(seed).pubKeyZ32;
  for (const other of opts.apart ?? []) mesh.setEdge(key, other.myKey, false);
  const invite = admin.inviteFrame();
  const welcome = await admin.admit(key, at);
  const joined = GroupSession.join({ name: invite.name, admin: invite.admin }, welcome.slice(0, -1), welcome[welcome.length - 1], seed, at);
  if ("error" in joined) throw new Error(joined.error);
  const session = mesh.add(joined.state, name);
  await mesh.settle();
  for (const other of session.others) { const peer = mesh.sessions.get(other); if (peer && mesh.isOpen(key, other)) await mesh.open(session, peer); }
  return session;
}
const shown = (mesh: Mesh, who: GroupSession, text: string) => mesh.inbox.get(who.myKey)!.filter(m => m.text === text);
const linesTo = (mesh: Mesh, to: GroupSession, author: GroupSession, from = 0) =>
  mesh.sentFrames.slice(from).filter(f => f.to === to.myKey && f.frame.t === "group-msg" && (f.frame as GroupMessageFrame).s === author.myKey);
const PROPOSE = "```pls-escrow\n{\"t\":\"escrow\",\"op\":\"escrow.propose\"}\n```";

/** Alice (admin) and Bob (the buyer); Bob writes the proposal; then Mia is let in. */
async function proposed(opts: { miaApart?: boolean } = {}) {
  const mesh = new Mesh();
  mesh.clock = 1_000_000;
  const alice = mesh.add(GroupSession.create("Trade", 1_000), "Alice");
  const bob = await letIn(mesh, alice, "Bob", 2_000);
  const sent = await bob.sendText(PROPOSE, 3_000);
  if (!("id" in sent)) throw new Error(sent.error);
  await mesh.settle();
  const mia = await letIn(mesh, alice, "Mia", 4_000, opts.miaApart ? { apart: [bob] } : {});
  return { mesh, alice, bob, mia, firstId: sent.id };
}

describe("a line said again to a member let in after it", { timeout: 60_000 }, () => {
  it("reaches the newcomer once, under the first line's id and time, and nobody who read it", async () => {
    const { mesh, alice, bob, mia, firstId } = await proposed();
    expect(firstId).toBe(groupMessageId(bob.myKey, 1, 0));
    // A new member gets no history by itself.
    expect(shown(mesh, mia, PROPOSE)).toEqual([]);
    const mark = mesh.sentFrames.length;
    expect(await bob.sayAgainToNewcomers(firstId)).toBe("sent");
    await mesh.settle();
    expect(shown(mesh, mia, PROPOSE).map(m => [m.id, m.timestamp])).toEqual([[firstId, 3_000]]);
    // Sent to Mia alone; Alice read the first and shows it once.
    expect(linesTo(mesh, alice, bob, mark)).toEqual([]);
    expect(linesTo(mesh, mia, bob, mark)).toHaveLength(1);
    expect(shown(mesh, alice, PROPOSE)).toHaveLength(1);
    const copy = bob.state.sent.find(f => f.o)!;
    expect([copy.e, copy.o, copy.ts]).toEqual([bob.epoch, { e: 1, n: 0 }, 3_000]);
    // Handed to Alice later (a catch-up, a hub): kept, not shown again.
    await alice.handle(bob.myKey, clone(copy));
    expect(shown(mesh, alice, PROPOSE)).toHaveLength(1);
    // Asked again: nobody new, nothing goes.
    const again = mesh.sentFrames.length;
    expect(await bob.sayAgainToNewcomers(firstId)).toBe("reached");
    await mesh.settle();
    expect(mesh.sentFrames.slice(again).filter(f => f.frame.t === "group-msg")).toEqual([]);
  });

  it("goes once per member key, a later newcomer gets its own copy, and a message gets at most 8 copies", async () => {
    const { mesh, alice, bob, mia, firstId } = await proposed();
    expect(await bob.sayAgainToNewcomers(firstId)).toBe("sent");
    await mesh.settle();
    // Mia leaves; let in again, she comes with a new member key, as every admission does: a newcomer once more.
    await alice.remove(mia.myKey, 5_000);
    await mesh.settle();
    const nora = await letIn(mesh, alice, "Nora", 6_000);
    const mark = mesh.sentFrames.length;
    expect(await bob.sayAgainToNewcomers(firstId)).toBe("sent");
    await mesh.settle();
    expect(shown(mesh, nora, PROPOSE).map(m => m.id)).toEqual([firstId]);
    expect(linesTo(mesh, nora, bob, mark)).toHaveLength(1);
    expect(bob.state.sent.filter(f => f.o)).toHaveLength(2);
    expect(await bob.sayAgainToNewcomers(firstId)).toBe("reached");
    // Members coming and going cannot have it said without end: past 8 copies, nothing more.
    for (let i = 0; i < 6; i++) {
      await letIn(mesh, alice, `Member ${i}`, 7_000 + i);
      expect(await bob.sayAgainToNewcomers(firstId)).toBe("sent");
    }
    expect(bob.state.sent.filter(f => f.o)).toHaveLength(8);
    const last = await letIn(mesh, alice, "Late", 8_000);
    expect(await bob.sayAgainToNewcomers(firstId)).toBe("gone");
    await mesh.settle();
    expect(shown(mesh, last, PROPOSE)).toEqual([]);
  });

  it("reaches a newcomer whose edge was down through its catch-up when the edge opens", async () => {
    const { mesh, bob, mia, firstId } = await proposed({ miaApart: true });
    expect(await bob.sayAgainToNewcomers(firstId)).toBe("sent");
    await mesh.settle();
    expect(shown(mesh, mia, PROPOSE)).toEqual([]);
    await mesh.open(mia, bob);
    expect(shown(mesh, mia, PROPOSE).map(m => m.id)).toEqual([firstId]);
  });

  it("says nothing for a line that is not the asker's own", async () => {
    const { alice, bob, firstId } = await proposed();
    expect(await alice.sayAgainToNewcomers(firstId)).toBe("gone");
    expect(await bob.sayAgainToNewcomers(groupMessageId(bob.myKey, 1, 9))).toBe("gone");
    expect(await bob.sayAgainToNewcomers("not an id")).toBe("gone");
  });
});
