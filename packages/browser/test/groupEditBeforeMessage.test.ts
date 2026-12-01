// covers: groups.edit, groups.protocol.edits
import { describe, expect, it } from "vitest";
import { GroupSession, type GroupEditFrame, type GroupMessageFrame, type GroupSessionHooks } from "../../core/src/groupSession";
import { GROUP_EDIT_FRAME, type GroupIncomingEdit } from "../../core/src/groupEdits";
import { Mesh, admit, clone } from "../../core/test/support/groupMesh";
import { GroupEdits } from "../src/engine/groupEdits";
import type { StoredMessage } from "../src/shared/types";

/**
 * A private group's edit that reaches a member before its message (its edges were down while the author wrote and
 * edited; the edit came first, the message later through a paced catch-up, a hub, or after a restart). The member's
 * app holds such an edit a minute at most, and not across a restart; its group dropped every later copy as one taken
 * already, so the message showed its first text for good. Here: the real `GroupSession`s, and the member's app the
 * real `GroupEdits` on rows in memory, as the engine wires them (`groupEdit`, then `stored` once a message is stored).
 */

/** A member's app: its rows, what its group handed it as edits, and its edits engine (made again on a restart). */
interface App { rows: StoredMessage[]; handed: GroupIncomingEdit[]; restart(): void }

function appOf(mesh: Mesh, key: string): { app: App; hooks: Partial<GroupSessionHooks> } {
  const rows: StoredMessage[] = [], handed: GroupIncomingEdit[] = [];
  const session = () => mesh.sessions.get(key)!;
  const engine = () => new GroupEdits({
    messages: async chat => rows.filter(m => m.linkId === chat),
    message: async (chat, id) => rows.find(m => m.linkId === chat && m.id === id),
    patch: async (chat, id, change) => {
      const at = rows.findIndex(m => m.linkId === chat && m.id === id);
      const patch = at >= 0 ? change(rows[at]) : null;
      if (!patch) return undefined;
      return rows[at] = { ...rows[at], ...patch };
    },
    remove: async () => {}, removeMine: async () => {}, changed: () => {},
    membership: () => ({ me: key, members: new Set(session().others), community: false }),
    send: async () => null,
    now: () => mesh.clock ?? Date.now(),
  });
  let edits = engine();
  return {
    app: { rows, handed, restart: () => { edits.stop(); edits = engine(); } },
    hooks: {
      edit: async ({ sender, ...edit }) => { handed.push({ sender, ...edit }); await edits.receive(session().id, sender, edit); },
      message: async m => {
        const row: StoredMessage = { linkId: `group:${session().id}`, id: m.id, text: m.text, sender: "peer", member: m.sender, timestamp: m.timestamp, via: "datalink" };
        if (rows.some(r => r.id === row.id)) return;
        rows.push(row);
        await edits.stored(row);
      },
    },
  };
}

describe("a private group's edit that came over a minute before its message", { timeout: 60_000 }, () => {
  async function group() {
    const mesh = new Mesh();
    mesh.tick(0);
    const alice = mesh.add(GroupSession.create("Crew"), "Alice");
    const bob = await admit(mesh, alice, "Bob");
    let app: App | undefined, hooks: Partial<GroupSessionHooks> = {};
    mesh.app = key => { const made = appOf(mesh, key); app = made.app; hooks = made.hooks; return hooks; };
    const carol = await admit(mesh, alice, "Carol");
    mesh.app = null;
    // Carol's app starts again on the state her group saved: a new session, the same rows, a new edits engine.
    const restart = async () => {
      await carol.flush();
      app!.restart();
      mesh.app = () => hooks;
      const session = mesh.add(clone(mesh.saved.get(carol.myKey)!));
      mesh.app = null;
      return session;
    };
    // Carol's edges are down while Bob writes and edits.
    for (const s of [alice, bob]) mesh.setEdge(carol.myKey, s.myKey, false);
    const id = ((await bob.sendText("Deploy: running")) as { id: string }).id;
    await mesh.settle();
    await bob.sendEdit(id, { v: 1, ts: 2, text: "Deploy: done" });
    await mesh.settle();
    const toCarol = <T>(t: string) => mesh.sentFrames.find(f => f.from === bob.myKey && f.to === carol.myKey && f.frame.t === t)!.frame as T;
    return { mesh, alice, bob, carol, app: app!, restart, id, edit: toCarol<GroupEditFrame>(GROUP_EDIT_FRAME), message: toCarol<GroupMessageFrame>("group-msg") };
  }
  const editsSentBy = (mesh: Mesh, key: string) => mesh.sentFrames.filter(f => f.from === key && f.frame.t === GROUP_EDIT_FRAME).length;

  it("shows the edit when the message comes from its author, though the author's resend on the edge was dropped as a copy", async () => {
    const { mesh, bob, carol, app, id, edit } = await group();
    // The edit overtakes the message (another path): Carol's app was handed it once, and holds it for the message.
    await carol.handle(bob.myKey, clone(edit));
    expect(app.handed.map(e => [e.id, e.e])).toEqual([[id, 1]]);
    expect(app.rows).toEqual([]);
    // Past the minute the app holds it.
    mesh.tick(61_000);
    // The edge opens: Bob's catch-up hands the message, and his app says his latest edits on the new edge again.
    await mesh.open(bob, carol);
    await bob.sendEdit(id, { v: 1, ts: 2, text: "Deploy: done" }, carol.myKey);
    await mesh.settle();
    expect(app.rows.map(m => [m.id, m.text, m.edit?.seq])).toEqual([[id, "Deploy: done", 1]]);
  });

  it("shows it after a restart, when another member's catch-up hands the message", async () => {
    const { mesh, alice, bob, carol, app, restart, id, edit } = await group();
    // Alice hands Bob's edit on first (Carol's sync asked her for Bob while his message was still on its way to her).
    await carol.handle(alice.myKey, clone(edit));
    expect(app.handed).toHaveLength(1);
    // Carol's app restarts: what its engine held for the message is gone; her group's state is saved.
    const restarted = await restart();
    mesh.tick(61_000);
    // Her edge to Alice opens, and she asks for Bob: Alice's catch-up hands his message and his edit (dropped as a copy).
    await mesh.open(restarted, alice, { a: [bob.myKey] });
    expect(mesh.sentFrames.filter(f => f.from === alice.myKey && f.to === restarted.myKey && f.frame.t === GROUP_EDIT_FRAME)).not.toHaveLength(0);
    expect(app.rows.map(m => [m.id, m.text, m.edit?.seq])).toEqual([[id, "Deploy: done", 1]]);
  });

  it("hands nothing on again for it, and copies of the edit still go nowhere: no edit loops between members", async () => {
    const { mesh, alice, bob, carol, app, id, edit, message } = await group();
    mesh.setEdge(carol.myKey, alice.myKey, true);
    await carol.handle(bob.myKey, clone(edit));
    await mesh.settle();
    // Taken, it was handed on as a member hands one on (Alice had it from Bob already).
    const handedOn = editsSentBy(mesh, carol.myKey), aliceHad = mesh.edits.get(alice.myKey)!.length;
    mesh.tick(61_000);
    await carol.handle(bob.myKey, clone(message));
    await mesh.settle();
    expect(app.rows.map(m => [m.id, m.text])).toEqual([[id, "Deploy: done"]]);
    // The message made her app take the edit again; her group said it to no one.
    expect(app.handed).toHaveLength(2);
    expect(editsSentBy(mesh, carol.myKey)).toBe(handedOn);
    // Copies going round (Carol → Alice → Carol → Bob, the author) are dropped where they come, and none is said on.
    const before = mesh.sentFrames.length;
    await alice.handle(carol.myKey, clone(edit));
    await carol.handle(alice.myKey, clone(edit));
    await bob.handle(carol.myKey, clone(edit));
    await carol.handle(bob.myKey, clone(edit));
    await mesh.settle();
    expect(mesh.sentFrames.length).toBe(before);
    expect(mesh.edits.get(alice.myKey)).toHaveLength(aliceHad);
    expect(app.handed).toHaveLength(2);
  });
});
