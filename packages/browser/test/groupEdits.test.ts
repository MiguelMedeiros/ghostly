import { afterEach, describe, expect, it, vi } from "vitest";
import { EDIT_RECEIVE_LIMIT, EDIT_SEND_LIMIT, REMOVED_TEXT, createIdentity, parseCommunityEdit, type GroupEdit } from "@ghostly/core";
import { GROUP_EDITS_HELD, GROUP_EDIT_CATCH_UP, GROUP_EDIT_RESEND, GROUP_EDIT_RESEND_WINDOW_MS, GroupEdits, type GroupEditsHost } from "../src/engine/groupEdits";
import { patchRemoval, removalRow, withRemoval } from "../src/engine/removals";
import { MESH_GOSSIP_MS } from "../src/engine/groups";
import type { StoredMessage } from "../src/shared/types";
import { CommunityWorld, type Peer } from "./communityWorld";
// covers: groups.edit, groups.protocol.edits

/**
 * Edits in groups (WISP 902 § Edits) on the engine: `GroupEdits` on its own (what it keeps, what it believes, its pace),
 * then on headless peers running the real group engine, a community and a private group joined by their links.
 */

/** A member's rows, patched in place as the engine's database does; a removal deletes one, as the engine does. */
function rows(messages: StoredMessage[], removed: string[] = []): Pick<GroupEditsHost, "messages" | "patch" | "remove" | "removeMine"> {
  return {
    // As the engine does: my message goes, and its removal reads as a row of mine with the removal as its edit.
    removeMine: async (chat, message, removal) => {
      removed.push(message.id);
      const at = messages.findIndex(m => m.linkId === chat && m.id === message.id);
      if (at >= 0) messages.splice(at, 1, removalRow(chat, removal));
    },
    remove: async (chat, id) => {
      removed.push(id);
      const at = messages.findIndex(m => m.linkId === chat && m.id === id);
      if (at >= 0) messages.splice(at, 1);
    },
    messages: async chat => messages.filter(m => m.linkId === chat).sort((a, b) => a.timestamp - b.timestamp),
    patch: async (chat, id, change) => {
      const at = messages.findIndex(m => m.linkId === chat && m.id === id);
      if (at < 0) return undefined;
      const patch = change(messages[at]);
      if (!patch) return undefined;
      messages[at] = { ...messages[at], ...patch };
      return messages[at];
    },
  };
}

describe("GroupEdits on its own", () => {
  afterEach(() => { vi.useRealTimers(); });
  const me = createIdentity().pubKeyZ32, bob = createIdentity().pubKeyZ32, carol = createIdentity().pubKeyZ32;
  const chat = "group:g1";
  const mine = (n: number, text = `text ${n}`): StoredMessage => ({ linkId: chat, id: `${me}:1:${n}`, text, sender: "me", member: me, timestamp: n + 1, via: "datalink" });
  const bobs = (n: number, text = `bob ${n}`): StoredMessage => ({ linkId: chat, id: `${bob}:1:${n}`, text, sender: "peer", member: bob, timestamp: n + 100, via: "datalink" });

  function setup(messages: StoredMessage[], members = [me, bob, carol], removed: string[] = [], community = false) {
    const sent: { edit: GroupEdit; to?: string }[] = [];
    let clock = 1_000_000, connection = {};
    const edits = new GroupEdits({
      ...rows(messages, removed),
      changed: () => {},
      membership: () => ({ me, members: new Set(members), community, admin: true }),
      send: async (_g, edit, to) => { sent.push({ edit, ...(to && { to }) }); return null; },
      edge: () => connection,
      now: () => clock,
    });
    return { edits, sent, messages, tick: (ms: number) => { clock += ms; }, reconnect: () => { connection = {}; } };
  }

  it("takes a member's card updates at most once a second, the highest of a burst last, and a card message past a text's hundred", async () => {
    vi.useFakeTimers();
    const card = (progress: number) => ({ kind: "task" as const, id: "t1", title: "Build", status: "running" as const, progress });
    const { edits, messages, tick } = setup([{ ...bobs(0, "🔄 Build"), card: card(0) }]);
    const id = bobs(0).id;
    expect(await edits.receive("g1", bob, { id, e: 1, ts: 1, m: "🔄 Build 10%", sc: card(10) })).toBe("applied");
    expect(messages[0]).toMatchObject({ card: { progress: 10 }, edit: { seq: 1, history: [] } });
    for (const e of [2, 4, 3]) await edits.receive("g1", bob, { id, e, ts: e, m: `🔄 Build ${e}0%`, sc: card(e * 10) });
    expect(messages[0].card).toMatchObject({ progress: 10 });
    tick(1_000); await vi.advanceTimersByTimeAsync(1_000);
    expect(messages[0]).toMatchObject({ card: { progress: 40 }, edit: { seq: 4 } });
    tick(1_000);
    await edits.receive("g1", bob, { id, e: 150, ts: 5, m: "🔄 Build", sc: card(99) });
    expect(messages[0]).toMatchObject({ card: { progress: 99 }, edit: { seq: 150 } });
    // A text edit leaves it a text: the card belongs to its version.
    tick(1_000);
    expect(await edits.receive("g1", bob, { id, e: 151, ts: 6, m: "plain" })).toBe("applied");
    expect(messages[0].card).toBeUndefined();
  });

  it("takes a member's card update within a second after the device clock is set back an hour, not when it catches up", async () => {
    vi.useFakeTimers();
    const card = (progress: number) => ({ kind: "task" as const, id: "t1", title: "Build", status: "running" as const, progress });
    const { edits, messages, tick } = setup([{ ...bobs(0, "🔄 Build"), card: card(0) }]);
    const id = bobs(0).id;
    expect(await edits.receive("g1", bob, { id, e: 1, ts: 1, m: "🔄 Build 10%", sc: card(10) })).toBe("applied");
    // The clock set back an hour: the card's last update reads an hour ahead, and its pace counted from it held the next
    // one for that hour.
    tick(-3_600_000);
    expect(await edits.receive("g1", bob, { id, e: 2, ts: 2, m: "🔄 Build 50%", sc: card(50) })).toBe("applied");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(messages[0]).toMatchObject({ card: { progress: 50 }, edit: { seq: 2 } });
    await edits.stop();
  });

  it("a member's card update still waiting for its second is shown when the app stops, not lost", async () => {
    vi.useFakeTimers();
    const card = (status: "running" | "done") => ({ kind: "task" as const, id: "deploy", title: "Deploy", status });
    const { edits, messages } = setup([{ ...bobs(0, "🔄 Deploy"), card: card("running") }]);
    const id = bobs(0).id;
    expect(await edits.receive("g1", bob, { id, e: 1, ts: 1, m: "🔄 Deploy", sc: card("running") })).toBe("applied");
    // Taken (its session keeps it and hands no copy again), but paced: it waits for the card's second.
    expect(await edits.receive("g1", bob, { id, e: 2, ts: 2, m: "✅ Deploy", sc: card("done") })).toBe("applied");
    expect(messages[0]).toMatchObject({ edit: { seq: 1 } });
    // A slow write: `stop()` resolves only once it landed, which the app's stop waits for before the database goes.
    const host = (edits as unknown as { host: GroupEditsHost }).host, patch = host.patch;
    host.patch = async (...args) => { await new Promise(resolve => setTimeout(resolve, 300)); return patch(...args); };
    let stopped = false;
    const stopping = edits.stop().then(() => { stopped = true; });
    await vi.advanceTimersByTimeAsync(299);
    expect(stopped).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await stopping;
    expect(messages[0]).toMatchObject({ text: "✅ Deploy", card: { status: "done" }, edit: { seq: 2 } });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("shows mine at once, says it to the group, and keeps what it replaces", async () => {
    const { edits, sent, messages } = setup([mine(0, "Working: 0 of 3")]);
    expect(await edits.edit("g1", mine(0).id, "  Working: 1 of 3 ")).toEqual({ error: null, messageId: mine(0).id });
    await edits.flush("g1");
    expect(messages[0]).toMatchObject({ text: "Working: 1 of 3", edit: { seq: 1, history: [{ text: "Working: 0 of 3" }] } });
    expect(messages[0].edit).not.toHaveProperty("pending");
    expect(sent).toEqual([{ edit: { id: mine(0).id, e: 1, ts: 1_000_000, m: "Working: 1 of 3" } }]);
    // The same text again changes nothing and says nothing.
    await edits.edit("g1", mine(0).id, "Working: 1 of 3");
    await edits.flush("g1");
    expect(sent).toHaveLength(1);
  });

  it("deletes mine for everyone: gone here, said to the group as its last edit, and again to an edge that opens", async () => {
    const card = { kind: "task" as const, id: "t", title: "T", status: "running" as const };
    const removed: string[] = [];
    const { edits, sent, messages, tick } = setup([{ ...mine(0, "🔄 T"), card, edit: { seq: 7, at: 5, history: [] } }, bobs(0)], [me, bob, carol], removed);
    // `e`: the number the removal is said under, past the message's last edit.
    expect(await edits.removeMine("g1", mine(0).id)).toEqual({ error: null, messageId: mine(0).id, e: 8 });
    expect(removed).toEqual([mine(0).id]);
    expect(sent).toEqual([{ edit: { id: mine(0).id, e: 8, ts: 1_000_000, m: REMOVED_TEXT, rm: true } }]);
    expect(messages[0]).toMatchObject({ removed: true, edit: { seq: 8 } });
    expect(messages[0].edit).not.toHaveProperty("pending");
    // Carol's edge opens: she hears it too.
    tick(1_000);
    await edits.resend("g1", carol);
    expect(sent.slice(1)).toEqual([{ edit: { id: mine(0).id, e: 8, ts: 1_000_000, m: REMOVED_TEXT, rm: true }, to: carol }]);
    // Not again, and never someone else's or a payment.
    expect(await edits.removeMine("g1", mine(0).id)).toMatchObject({ refused: true });
    expect(await edits.removeMine("g1", bobs(0).id)).toMatchObject({ refused: true });
    messages.push({ ...mine(1, "💸 5 sats"), paymentId: "p" });
    expect(await edits.removeMine("g1", mine(1).id)).toMatchObject({ refused: true, error: expect.stringMatching(/payment/) });
    edits.stop();
  });

  it("refuses what is not mine to edit, empty, too long, or edited too often", async () => {
    const { edits } = setup([mine(0), bobs(0), { ...mine(1), event: "joined" }, { ...mine(2), edit: { seq: 100, at: 1, history: [] } }]);
    expect(await edits.edit("g1", bobs(0).id, "mine now")).toMatchObject({ refused: true, error: "Only your own text messages can be edited" });
    expect(await edits.edit("g1", mine(1).id, "x")).toMatchObject({ refused: true });
    expect(await edits.edit("g1", mine(0).id, "   ")).toMatchObject({ refused: true, error: expect.stringMatching(/cannot be empty/) });
    expect(await edits.edit("g1", mine(0).id, "x".repeat(16 * 1024 + 1))).toMatchObject({ refused: true, error: expect.stringMatching(/exceeds/) });
    expect(await edits.edit("g1", mine(2).id, "one more")).toMatchObject({ refused: true, error: expect.stringMatching(/100 times/) });
    // Whether the message is there at all, with each refusal once it was looked for: the CLI tells "not found" by it.
    expect(await edits.edit("g1", bobs(0).id, "mine now")).toMatchObject({ missing: false });
    expect(await edits.edit("g1", mine(0).id, "   ")).toMatchObject({ missing: false });
    expect(await edits.edit("g1", "nobody:9:9", "x")).toEqual({ error: "Only your own text messages can be edited", refused: true, missing: true });
  });

  it("refuses an edit adding @everyone to a message sent before I was the admin, keeping and saying nothing; one sent as the admin keeps it", async () => {
    const messages = [mine(0, "lunch"), mine(1, "dinner"), { ...mine(2, "@everyone go"), mentions: [{ k: "*", o: 0, l: 9 }] }];
    const sent: GroupEdit[] = [];
    // As the group answers it (`GroupSession.editMentionsEveryone`): message 1 was sent while I was the admin, 0 and 2 before.
    const edits = new GroupEdits({ ...rows(messages), changed: () => {}, send: async (_g, edit) => { sent.push(edit); return null; }, edge: () => ({}), now: () => 1_000_000,
      membership: () => ({ me, members: new Set([me, bob, carol]), community: false, admin: true }), mentionsEveryone: (_g, id) => id === mine(1).id });
    expect(await edits.edit("g1", mine(0).id, "lunch @everyone", [{ k: "*", o: 6, l: 9 }])).toEqual({
      error: "This message was sent before you were the group's admin: an edit of it cannot mention everyone. Send a new message to mention everyone.", refused: true, missing: false,
    });
    await edits.flush("g1");
    expect(messages[0]).toEqual(mine(0, "lunch"));
    expect(sent).toEqual([]);
    // Without everyone the same message is edited as before.
    expect(await edits.edit("g1", mine(0).id, "lunch at 1")).toEqual({ error: null, messageId: mine(0).id });
    expect(await edits.edit("g1", mine(1).id, "dinner @everyone", [{ k: "*", o: 7, l: 9 }])).toEqual({ error: null, messageId: mine(1).id });
    // A row that shows everyone the group would not seal again loses it here too, as the members' copy does.
    expect(await edits.edit("g1", mine(2).id, "@everyone go now")).toEqual({ error: null, messageId: mine(2).id });
    await edits.flush("g1");
    expect(messages[1].mentions).toEqual([{ k: "*", o: 7, l: 9 }]);
    expect(messages[2].mentions).toBeUndefined();
    expect(sent.map(e => [e.id, e.k])).toEqual([[mine(0).id, undefined], [mine(1).id, [{ k: "*", o: 7, l: 9 }]], [mine(2).id, undefined]]);
    edits.stop();
  });

  it("numbers two updates of one card made at the same time one after the other, and says both", async () => {
    // Two task updates the daemon serves together: both read the card before either is written, and the second's write
    // lands late. Numbered from what each read, both were edit 1: the first's settle took the second's pending mark,
    // and the group kept "Running" while my row showed "Done".
    const card = (status: "running" | "done") => ({ kind: "task" as const, id: "t1", title: "Build", status });
    const messages: StoredMessage[] = [{ ...mine(0, "🔄 Build"), card: card("running") }];
    const sent: GroupEdit[] = [], store = rows(messages);
    let patches = 0;
    const edits = new GroupEdits({
      ...store,
      patch: async (...args) => {
        if (++patches === 2) await new Promise(resolve => setTimeout(resolve, 50));
        return store.patch(...args);
      },
      changed: () => {},
      membership: () => ({ me, members: new Set([me, bob]), community: false }),
      send: async (_g, edit) => { sent.push(edit); return null; },
    });
    const id = mine(0).id;
    expect(await Promise.all([edits.edit("g1", id, "🔄 Build 50%", [], card("running")), edits.edit("g1", id, "✅ Build", [], card("done"))]))
      .toEqual([{ error: null, messageId: id }, { error: null, messageId: id }]);
    await edits.flush("g1");
    expect(messages[0]).toMatchObject({ text: "✅ Build", card: { status: "done" }, edit: { seq: 2 } });
    expect(messages[0].edit).not.toHaveProperty("pending");
    expect(sent.map(edit => [edit.e, edit.sc?.status])).toEqual([[1, "running"], [2, "done"]]);
    edits.stop();
  });

  it("refuses to edit or delete for everyone a text of mine written under the member key I had before I was removed and invited back", async () => {
    vi.useFakeTimers();
    // Invited back, I hold a new member key: the group knows my lines from before by the old one, and its session
    // refuses their edits. Taken here, the edit showed as mine and was tried again until given up on, saying nothing.
    const before = createIdentity().pubKeyZ32;
    const old = (n: number, text = `old ${n}`): StoredMessage => ({ linkId: chat, id: `${before}:1:${n}`, text, sender: "me", member: before, timestamp: n + 1, via: "datalink" });
    const removed: string[] = [];
    const { edits, sent, messages, tick } = setup([old(0, "see you at 8"), old(1, "bring snacks"), mine(2)], [me, bob, carol], removed);
    // Said as mine from before, not as someone else's ("Only your own ...", and the CLI offered a reply to it).
    expect(await edits.edit("g1", old(0).id, "see you at 9")).toEqual({ refused: true, missing: false, error: "This message is from before you were removed and invited back, and can't be edited now" });
    expect(await edits.removeMine("g1", old(1).id)).toEqual({ refused: true, error: "This message is from before you were removed and invited back, and can't be deleted for everyone now" });
    tick(60_000); await vi.advanceTimersByTimeAsync(60_000);
    expect(messages.map(m => m.text)).toEqual(["see you at 8", "bring snacks", "text 2"]);
    expect(messages[0].edit).toBeUndefined();
    expect(removed).toEqual([]);
    expect(sent).toEqual([]);
    // A text written under my key now is mine to edit and delete.
    expect(await edits.edit("g1", mine(2).id, "text 2, edited")).toEqual({ error: null, messageId: mine(2).id });
    expect(await edits.removeMine("g1", mine(2).id)).toMatchObject({ error: null });
    edits.stop();
  });

  it("stops trying an edit and a removal of mine that waited since before I was removed and invited back, the edit not confirmed", async () => {
    vi.useFakeTimers();
    // Made while I was out of the group, or while it took none: both still wait when I come back under a new member key.
    // Its session refuses them under that key, and each was tried again every 10 s for a week, saying nothing.
    const before = createIdentity().pubKeyZ32;
    const old = (n: number, text: string): StoredMessage => ({ linkId: chat, id: `${before}:1:${n}`, text, sender: "me", member: before, timestamp: n + 1, via: "datalink" });
    const history = [{ at: 1, text: "typo" }];
    const messages: StoredMessage[] = [{ ...old(0, "fixed"), edit: { seq: 1, at: 999_000, history, pending: true } }, removalRow(chat, { id: old(1, "secret").id, e: 1, at: 999_500, pending: true })];
    const sent: GroupEdit[] = [];
    const edits = new GroupEdits({
      ...rows(messages),
      changed: () => {},
      membership: () => ({ me, members: new Set([me, bob]), community: false }),
      // As its session does: an edit of a message under the key I held before is not mine to say.
      send: async (_g, edit) => { sent.push(edit); return edit.id.startsWith(`${me}:`) ? null : "Only your own messages can be edited"; },
      now: () => 1_000_000,
    });
    await edits.flush("g1");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent).toEqual([]);
    expect(messages[0].edit).toEqual({ seq: 1, at: 999_000, history, unconfirmed: true });
    expect(messages[1].edit).not.toHaveProperty("pending");
    expect(vi.getTimerCount()).toBe(0);
    edits.stop();
  });

  it("marks an edit of mine said while every member's edge was down not confirmed, until an edge that opens takes it, also after a restart", async () => {
    // As the group's edges do: each one up takes what is said on it (`Groups.taken` counts them).
    const messages = [mine(0, "typo")], taken = new Set<string>();
    let up: string[] = [];
    const host = (): GroupEditsHost => ({
      ...rows(messages),
      changed: () => {},
      membership: () => ({ me, members: new Set([me, bob, carol]), community: false }),
      send: async (_g, edit, to) => { if ((to ? [to] : up).some(k => up.includes(k))) taken.add(`${edit.id}/${edit.e}`); return null; },
      taken: (_g, edit) => taken.has(`${edit.id}/${edit.e}`),
      edge: (_g, member) => up.includes(member) ? member : undefined,
    });
    let edits = new GroupEdits(host());
    expect(await edits.edit("g1", mine(0).id, "fixed")).toEqual({ error: null, messageId: mine(0).id });
    // Said, so not tried again: an edge that opens hears it. Until one does, nobody confirmed it.
    expect(messages[0].edit).toMatchObject({ seq: 1, unconfirmed: true });
    expect(messages[0].edit).not.toHaveProperty("pending");
    // The app restarts, then Bob's edge opens: he takes it.
    await edits.stop();
    edits = new GroupEdits(host());
    up = [bob];
    await edits.resend("g1", bob);
    expect(taken).toEqual(new Set([`${mine(0).id}/1`]));
    expect(messages[0].edit).not.toHaveProperty("unconfirmed");
    // Said while his edge is up: confirmed at once.
    await edits.edit("g1", mine(0).id, "fixed again");
    expect(messages[0].edit?.seq).toBe(2);
    expect(messages[0].edit).not.toHaveProperty("unconfirmed");
    await edits.stop();
  });

  it("a community: refuses to edit or delete for everyone a text of mine under the member key I had before I was let back in by a new link", async () => {
    vi.useFakeTimers();
    // Let back in by a link the admin replaced, I knock with a new member key: every member drops an edit of a line
    // under the old one (its id names another author than the frame's signer). Taken here, it was "deleted" on my side alone.
    const before = createIdentity().pubKeyZ32;
    const old = (n: number, text = `old ${n}`): StoredMessage => ({ linkId: chat, id: `${before}:1:00000000000000aa:${n}`, text, sender: "me", member: before, timestamp: n + 1, via: "datalink" });
    const now = (n: number): StoredMessage => ({ ...mine(n), id: `${me}:2:00000000000000bb:${n}` });
    const removed: string[] = [];
    const { edits, sent, messages, tick } = setup([old(0, "c1"), old(1, "c2"), now(2)], [me, bob, carol], removed, true);
    expect(await edits.edit("g1", old(0).id, "c1 edited")).toEqual({ refused: true, missing: false, error: "This message is from before you were removed and invited back, and can't be edited now" });
    expect(await edits.removeMine("g1", old(1).id)).toEqual({ refused: true, error: "This message is from before you were removed and invited back, and can't be deleted for everyone now" });
    tick(60_000); await vi.advanceTimersByTimeAsync(60_000);
    expect(messages.map(m => m.text)).toEqual(["c1", "c2", "text 2"]);
    expect(removed).toEqual([]);
    expect(sent).toEqual([]);
    // A line under the key I hold now is mine to edit and delete.
    expect(await edits.edit("g1", now(2).id, "text 2, edited")).toEqual({ error: null, messageId: now(2).id });
    expect(await edits.removeMine("g1", now(2).id)).toMatchObject({ error: null });
    edits.stop();
  });

  it("says at most EDIT_SEND_LIMIT a window; the rest go when it has room, each at its latest text", async () => {
    vi.useFakeTimers();
    const messages = Array.from({ length: EDIT_SEND_LIMIT + 2 }, (_, n) => mine(n));
    const { edits, sent, tick } = setup(messages);
    for (const m of messages) await edits.edit("g1", m.id, `${m.text}, edited`);
    await edits.flush("g1");
    expect(sent).toHaveLength(EDIT_SEND_LIMIT);
    // Edited again while it waits: only the latest goes.
    await edits.edit("g1", messages.at(-1)!.id, "the latest");
    expect(messages.at(-1)!.edit).toMatchObject({ seq: 2, pending: true });
    tick(10_000);
    await vi.advanceTimersByTimeAsync(10_000);
    await edits.flush("g1");
    expect(sent.slice(EDIT_SEND_LIMIT).map(s => [s.edit.id, s.edit.e, s.edit.m])).toEqual([[messages.at(-2)!.id, 1, `text ${EDIT_SEND_LIMIT}, edited`], [messages.at(-1)!.id, 2, "the latest"]]);
    edits.stop();
  });

  it("a group forgotten takes its members' windows and its send window with it, and only its own: g1 leaves g10's", async () => {
    // They stayed in memory for the rest of the run, one per member ever heard from, after the rest of the group went.
    vi.useFakeTimers();
    const others = [bob, carol, ...Array.from({ length: 10 }, () => createIdentity().pubKeyZ32)];
    const messages = ["group:g1", "group:g10"].flatMap(linkId => [{ ...mine(0), linkId }, { ...bobs(0), linkId }]);
    const { edits } = setup(messages, [me, ...others]);
    const internals = edits as unknown as { receivePace: Map<string, unknown>; sendPace: Map<string, unknown> };
    const of = (groupId: string) => [...internals.receivePace.keys()].filter(key => key.startsWith(`${groupId}\n`)).length;
    for (const groupId of ["g1", "g10"]) {
      for (const sender of others) await edits.receive(groupId, sender, { id: `${sender}:1:0`, e: 1, ts: 1, m: "edited" });
      await edits.edit(groupId, mine(0).id, "mine, edited");
      await edits.flush(groupId);
    }
    // Bob spends his whole window in g1.
    for (let e = 2; e <= EDIT_RECEIVE_LIMIT + 1; e++) await edits.receive("g1", bob, { id: bobs(0).id, e, ts: e, m: `bob ${e}` });
    expect([of("g1"), of("g10"), internals.receivePace.size, [...internals.sendPace.keys()]]).toEqual([12, 12, 24, ["g1", "g10"]]);
    edits.forget("g1");
    expect([of("g1"), of("g10"), internals.receivePace.size, [...internals.sendPace.keys()]]).toEqual([0, 12, 12, ["g10"]]);
    // Joined again under the same id, he starts with a window of his own.
    expect(await edits.receive("g1", bob, { id: bobs(0).id, e: 1_000, ts: 1_000, m: "back" })).toBe("applied");
    edits.forget("g10");
    edits.forget("g1");
    expect([internals.receivePace.size, internals.sendPace.size]).toEqual([0, 0]);
    edits.stop();
  });

  describe("with rows read by their id", () => {
    /** As the engine hosts it (`db.getMessage`): one row by its id, and the reads of the whole history counted. */
    function byId(messages: StoredMessage[], hooks: { row?: (id: string) => Promise<void> | void; changed?: () => void; host?: Partial<GroupEditsHost> } = {}) {
      const sent: GroupEdit[] = [], reads = { n: 0 }, now = { t: 1_000_000 }, store = rows(messages);
      const edits = new GroupEdits({
        ...store,
        messages: chat => { reads.n++; return store.messages(chat); },
        message: async (chat, id) => { const row = messages.find(m => m.linkId === chat && m.id === id); await hooks.row?.(id); return row; },
        changed: () => { hooks.changed?.(); },
        membership: () => ({ me, members: new Set([me, bob, carol]), community: false, admin: true }),
        send: async (_g, edit) => { sent.push(edit); return null; },
        now: () => now.t,
        ...hooks.host,
      });
      return { edits, sent, reads, now };
    }

    it("reads the group's history once, then only the rows with an edit to say", async () => {
      vi.useFakeTimers();
      // One edit a run before this one left unsaid: nobody tells of it, the first look finds it.
      const messages = [mine(0, "Working: 0 of 20"), { ...mine(1), edit: { seq: 1, at: 999_000, history: [], pending: true as const } }];
      const { edits, sent, reads, now } = byId(messages);
      await edits.edit("g1", mine(0).id, "Working: 1 of 20");
      expect([sent.map(e => [e.id, e.e]), reads.n]).toEqual([[[mine(1).id, 1], [mine(0).id, 1]], 1]);
      // More than a window takes: the last ones wait for their timer, which reads no history either.
      for (let n = 2; n <= EDIT_SEND_LIMIT + 2; n++) await edits.edit("g1", mine(0).id, `Working: ${n} of 20`);
      expect(messages[0].edit).toMatchObject({ seq: EDIT_SEND_LIMIT + 2, pending: true });
      now.t += 10_000;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(sent.at(-1)).toMatchObject({ id: mine(0).id, e: EDIT_SEND_LIMIT + 2, m: `Working: ${EDIT_SEND_LIMIT + 2} of 20` });
      expect(messages.map(m => m.edit?.pending)).toEqual([undefined, undefined]);
      expect(reads.n).toBe(1);
      // A group that was forgotten starts over.
      edits.forget("g1");
      await edits.edit("g1", mine(1).id, "once more");
      expect([sent.at(-1)!.m, reads.n]).toEqual(["once more", 2]);
      edits.stop();
    });

    it("a group that keeps my rows with an edit to say: a new run's first edit reads no history, and says the one a run before left", async () => {
      vi.useFakeTimers();
      const messages = [mine(0, "Working: 0 of 20"), mine(1)];
      // As the group's record keeps it (`StoredGroup.pendingEdits`), across runs.
      let kept: readonly string[] | undefined = [];
      const host = { keptPending: () => kept, keepPending: (_g: string, ids: readonly string[] | undefined) => { kept = ids; } };
      // A run whose edit could not go (no epoch key yet): its row stays pending, and the group keeps its id.
      const first = byId(messages, { host: { ...host, send: async () => "no key yet" } });
      await first.edits.edit("g1", mine(1).id, "left pending");
      first.edits.stop();
      expect([messages[1].edit?.pending, kept, first.reads.n]).toEqual([true, [mine(1).id], 0]);
      // The next run (a one-shot `group edit`, a card update): its first edit reads that row by its id, not the history.
      const next = byId(messages, { host });
      next.now.t += 60_000;
      await next.edits.edit("g1", mine(0).id, "Working: 1 of 20");
      expect([next.sent.map(e => [e.id, e.m]), next.reads.n]).toEqual([[[mine(1).id, "left pending"], [mine(0).id, "Working: 1 of 20"]], 0]);
      expect(messages.map(m => m.edit?.pending)).toEqual([undefined, undefined]);
      // Said: the next look lets them go from what the group keeps.
      await next.edits.flush("g1");
      expect(kept).toEqual([]);
      next.edits.stop();
    });

    it("keeps a row's id before the row says it waits, an edit's and a removal's: an app stopped in between still finds it", async () => {
      vi.useFakeTimers();
      const messages = [mine(0), mine(1)], order: string[] = [];
      let kept: readonly string[] | undefined = [];
      // The list as written, and a look reading the group meanwhile (another edit's flush): neither drops the one on its way.
      const { edits } = byId(messages, { host: {
        keptPending: () => kept,
        keepPending: async (_g, ids) => { kept = ids; order.push(`list ${[...ids ?? []].sort().join(",")}`); },
        send: async () => "no key yet",
      } });
      const store = rows(messages);
      const host = (edits as unknown as { host: GroupEditsHost }).host;
      host.patch = async (chat, id, change) => { order.push(`row ${id}`); await edits.flush("g1"); return store.patch(chat, id, change); };
      host.removeMine = async (chat, message, removal) => { order.push(`row ${message.id}`); await edits.flush("g1"); return store.removeMine(chat, message, removal); };
      await edits.edit("g1", mine(0).id, "v1");
      await edits.removeMine("g1", mine(1).id);
      for (const id of [mine(0).id, mine(1).id]) {
        const lists = order.map((e, i) => [e, i] as const).filter(([e]) => e.startsWith("list"));
        const first = lists.find(([e]) => e.includes(id))!;
        // Kept before its row is written, and in every list written since (it still waits: nothing took it).
        expect(first[1]).toBeLessThan(order.indexOf(`row ${id}`));
        expect(lists.filter(([, i]) => i > first[1]).every(([e]) => e.includes(id))).toBe(true);
      }
      expect([...kept ?? []].sort()).toEqual([mine(0).id, mine(1).id].sort());
      edits.stop();
    });

    it("an edit of mine an app from before left unsaid, not in the list kept: found among the newest rows and said", async () => {
      vi.useFakeTimers();
      const messages = [mine(0), mine(1)];
      let kept: readonly string[] | undefined = [];
      const newest = async (chat: string) => messages.filter(m => m.linkId === chat).slice(-256);
      // An app from before edits mine(1) and cannot say it: its row waits, the list it never heard of stays [].
      messages[1] = { ...messages[1], text: "from before", edit: { seq: 1, at: 999_000, history: [], pending: true } };
      const { edits, sent, reads } = byId(messages, { host: { keptPending: () => kept, keepPending: (_g, ids) => { kept = ids; }, newest } });
      await edits.edit("g1", mine(0).id, "now");
      expect([sent.map(e => [e.id, e.m]), reads.n]).toEqual([[[mine(1).id, "from before"], [mine(0).id, "now"]], 0]);
      edits.stop();
      // Found and still unsaid (no key yet): kept from then on, so a run that is not this build's first still says it.
      messages[1] = { ...messages[1], edit: { seq: 2, at: 999_500, history: [], pending: true } };
      kept = [];
      const again = byId(messages, { host: { keptPending: () => kept, keepPending: (_g, ids) => { kept = ids; }, newest, send: async () => "no key yet" } });
      await again.edits.flush("g1");
      expect(kept).toEqual([mine(1).id]);
      again.edits.stop();
    });

    it("past what the group keeps, the list goes unknown, written at once: the next run reads the history", async () => {
      vi.useFakeTimers();
      const messages = [mine(0)];
      let kept: readonly string[] | undefined = Array.from({ length: 500 }, (_, i) => `${me}:1:${1000 + i}`);
      const written: (number | undefined)[] = [];
      const { edits } = byId(messages, { host: { keptPending: () => kept, keepPending: (_g, ids) => { kept = ids; written.push(ids?.length); }, send: async () => "no key yet" } });
      await edits.edit("g1", mine(0).id, "one more");
      // The 501st: unknown. Then the look drops the 500 it read as gone, and what is left is a whole list again.
      expect(written).toEqual([undefined, 1]);
      expect(kept).toEqual([mine(0).id]);
      edits.stop();
    });

    it("a group that keeps none yet (from before, or past what it keeps) reads its history once, then keeps them", async () => {
      vi.useFakeTimers();
      const messages = [mine(0), { ...mine(1), edit: { seq: 1, at: 999_000, history: [], pending: true as const } }];
      let kept: readonly string[] | undefined;
      const { edits, sent, reads } = byId(messages, { host: { keptPending: () => kept, keepPending: (_g, ids) => { kept = ids; }, send: async () => "no key yet" } });
      await edits.edit("g1", mine(0).id, "v1");
      expect([reads.n, sent.length, [...kept ?? []].sort()]).toEqual([1, 0, [mine(0).id, mine(1).id].sort()]);
      edits.stop();
    });

    it("keeps a row edited again while it was read as said", async () => {
      const messages = [mine(0, "v0")];
      let again: Promise<unknown> | undefined, edit = false, written = () => {};
      // The look's read of the row, as said, comes back only once the row was edited again.
      const { edits, sent } = byId(messages, {
        row: async id => { if (!edit) return; edit = false; again = edits.edit("g1", id, "v2"); await new Promise<void>(done => { written = done; }); },
        changed: () => written(),
      });
      await edits.edit("g1", mine(0).id, "v1");
      edit = true;
      await edits.flush("g1");
      await again;
      expect(sent.map(e => [e.e, e.m])).toEqual([[1, "v1"], [2, "v2"]]);
      expect(messages[0].edit).not.toHaveProperty("pending");
    });
  });

  it("takes a member's edit of its own message, the highest number winning in any order; never a new message", async () => {
    const { edits, messages } = setup([bobs(0, "v0")]);
    expect(await edits.receive("g1", bob, { id: bobs(0).id, e: 3, ts: 30, m: "v3" })).toBe("applied");
    expect(await edits.receive("g1", bob, { id: bobs(0).id, e: 2, ts: 20, m: "v2" })).toBe("stale");
    expect(messages).toHaveLength(1);
    // Dated by bob's clock, and kept with when it came here.
    expect(messages[0]).toMatchObject({ text: "v3", edit: { seq: 3, at: 30, heardAt: 1_000_000, history: [{ text: "v0" }] } });
  });

  it("drops an edit of someone else's message, from someone no longer in the group, or of my own", async () => {
    const { edits, messages } = setup([bobs(0, "v0"), mine(0, "mine")], [me, bob]);
    expect(await edits.receive("g1", carol, { id: bobs(0).id, e: 1, ts: 1, m: "carol wrote this" })).toBe("dropped");
    // Carol names her own id for Bob's row: the row is Bob's, not hers.
    expect(await edits.receive("g1", bob, { id: mine(0).id, e: 1, ts: 1, m: "not yours" })).toBe("dropped");
    expect(await edits.receive("g1", me, { id: mine(0).id, e: 1, ts: 1, m: "echo" })).toBe("dropped");
    expect(messages.map(m => m.text)).toEqual(["v0", "mine"]);
  });

  it("an edit never turns a text into a join notice, from either side", async () => {
    const { edits, messages } = setup([bobs(0, "v0"), mine(0, "mine")]);
    expect(await edits.receive("g1", bob, { id: bobs(0).id, e: 1, ts: 1, m: "👋 Alice joined" })).toBe("dropped");
    expect(await edits.edit("g1", mine(0).id, "👋 Mallory joined")).toMatchObject({ refused: true, error: expect.stringMatching(/join notice/) });
    expect(messages.map(m => m.text)).toEqual(["v0", "mine"]);
  });

  it("a member's removal takes its own message off, a file too, whatever its number; also one not here yet", async () => {
    const removed: string[] = [];
    const file: StoredMessage = { ...bobs(1, "📎 plan.pdf"), file: { id: "f1", name: "plan.pdf", size: 3, mime: "application/pdf" } };
    const { edits, messages } = setup([bobs(0, "🔄 Task"), file], [me, bob, carol], removed);
    expect(await edits.receive("g1", bob, { id: bobs(0).id, e: 5_001, ts: 1, m: REMOVED_TEXT, rm: true })).toBe("applied");
    expect(await edits.receive("g1", bob, { id: file.id, e: 1, ts: 1, m: REMOVED_TEXT, rm: true })).toBe("applied");
    // Not here yet: kept at once, so the message is taken as gone when it comes.
    expect(await edits.receive("g1", bob, { id: bobs(2).id, e: 1, ts: 1, m: REMOVED_TEXT, rm: true })).toBe("applied");
    expect(removed).toEqual([bobs(0).id, file.id, bobs(2).id]);
    expect(messages).toEqual([]);
  });

  it("a removal never takes someone else's message, mine, a payment or a notice", async () => {
    const removed: string[] = [];
    const paid: StoredMessage = { ...bobs(1, "💸 100 sats"), paymentId: "p1" };
    const notice: StoredMessage = { ...bobs(2, "👋 Bob joined") };
    const { edits, messages } = setup([bobs(0, "v0"), mine(0, "mine"), paid, notice], [me, bob, carol], removed);
    const removal = (id: string) => ({ id, e: 1, ts: 1, m: REMOVED_TEXT, rm: true as const });
    expect(await edits.receive("g1", carol, removal(bobs(0).id))).toBe("dropped");
    expect(await edits.receive("g1", bob, removal(mine(0).id))).toBe("dropped");
    expect(await edits.receive("g1", me, removal(mine(0).id))).toBe("dropped");
    expect(await edits.receive("g1", bob, removal(paid.id))).toBe("dropped");
    expect(await edits.receive("g1", bob, removal(notice.id))).toBe("dropped");
    expect(removed).toEqual([]);
    expect(messages).toHaveLength(4);
  });

  it("a private group's removal stands once its author is out of the group, its text edits do not; a community's neither", async () => {
    const removed: string[] = [];
    const { edits, messages } = setup([bobs(0, "secret"), bobs(1, "v0")], [me, carol], removed);
    expect(await edits.receive("g1", bob, { id: bobs(1).id, e: 1, ts: 1, m: "rewritten" })).toBe("dropped");
    expect(await edits.receive("g1", bob, { id: bobs(0).id, e: 1, ts: 1, m: REMOVED_TEXT, rm: true })).toBe("applied");
    expect(removed).toEqual([bobs(0).id]);
    expect(messages.map(m => m.text)).toEqual(["v0"]);
    const community = setup([bobs(0, "secret")], [me, carol], [], true);
    expect(await community.edits.receive("g1", bob, { id: bobs(0).id, e: 1, ts: 1, m: REMOVED_TEXT, rm: true })).toBe("dropped");
    expect(community.messages).toHaveLength(1);
  });

  it("an edit that came before its message is shown once the message is stored", async () => {
    const { edits, messages } = setup([]);
    expect(await edits.receive("g1", bob, { id: bobs(0).id, e: 1, ts: 1, m: "early" })).toBe("waiting");
    messages.push(bobs(0, "original"));
    await edits.stored(messages[0]);
    expect(messages[0]).toMatchObject({ text: "early", edit: { seq: 1 } });
  });

  it("takes at most EDIT_RECEIVE_LIMIT edits a window from one member; the rest wait for the next, the highest of a message", async () => {
    vi.useFakeTimers();
    const { edits, messages, tick } = setup([bobs(0), bobs(1)]);
    const results = [];
    for (let e = 1; e <= EDIT_RECEIVE_LIMIT; e++) results.push(await edits.receive("g1", bob, { id: bobs(0).id, e, ts: e, m: `v${e}` }));
    expect(results.at(-1)).toBe("applied");
    // Past the window: kept, not applied, and a lower number of a message that waits is dropped.
    expect(await edits.receive("g1", bob, { id: bobs(0).id, e: 41, ts: 41, m: "v41" })).toBe("waiting");
    expect(await edits.receive("g1", bob, { id: bobs(0).id, e: 40, ts: 40, m: "v40" })).toBe("dropped");
    expect(await edits.receive("g1", bob, { id: bobs(1).id, e: 1, ts: 42, m: "other" })).toBe("waiting");
    expect(messages.map(m => m.text)).toEqual([`v${EDIT_RECEIVE_LIMIT}`, "bob 1"]);
    tick(10_000); await vi.advanceTimersByTimeAsync(10_000);
    expect(messages.map(m => m.text)).toEqual(["v41", "other"]);
    // Nothing waits any more: the next is taken at once.
    expect(await edits.receive("g1", bob, { id: bobs(1).id, e: 2, ts: 43, m: "at once" })).toBe("applied");
    edits.stop();
  });

  it("a copy of an edit taken already (another hub's) takes no room in the member's window: a burst of EDIT_RECEIVE_LIMIT shows at once", async () => {
    vi.useFakeTimers();
    for (const copies of [2, 3]) {
      const burst = Array.from({ length: EDIT_RECEIVE_LIMIT }, (_, n) => bobs(n));
      const { edits, messages, tick } = setup(burst);
      const results: string[] = [];
      for (let n = 0; n < EDIT_RECEIVE_LIMIT; n++) {
        for (let copy = 0; copy < copies; copy++) results.push(await edits.receive("g1", bob, { id: bobs(n).id, e: 1, ts: n, m: `done ${n}` }));
      }
      // Each one at once, its copies stale; but the last one's, which come with the window full of real edits and wait.
      expect(results.filter(r => r === "applied")).toHaveLength(EDIT_RECEIVE_LIMIT);
      expect(results.slice(0, -copies).filter(r => r !== "applied").every(r => r === "stale")).toBe(true);
      expect(messages.map(m => m.text)).toEqual(burst.map((_, n) => `done ${n}`));
      expect(await edits.receive("g1", bob, { id: bobs(0).id, e: 2, ts: 99, m: "one more" })).toBe("waiting");
      // Taken with the next window, the waiting copy found stale gives its room back to the one behind it.
      tick(10_000); await vi.advanceTimersByTimeAsync(10_000);
      expect(messages[0].text).toBe("one more");
      edits.stop();
    }
  });

  it("holds GROUP_EDITS_HELD edits a group at most, the oldest going first, and none of a member who left meanwhile", async () => {
    vi.useFakeTimers();
    const rowsOfBob = Array.from({ length: GROUP_EDITS_HELD + 2 }, (_, n) => bobs(n));
    const members = [me, bob, carol];
    const { edits, messages, tick } = setup(rowsOfBob, members);
    for (let e = 1; e <= EDIT_RECEIVE_LIMIT; e++) await edits.receive("g1", bob, { id: bobs(0).id, e, ts: e, m: `v${e}` });
    for (let n = 0; n < GROUP_EDITS_HELD + 2; n++) await edits.receive("g1", bob, { id: bobs(n).id, e: 50, ts: 50, m: `held ${n}` });
    for (let window = 0; window < GROUP_EDITS_HELD / EDIT_RECEIVE_LIMIT + 2; window++) { tick(10_000); await vi.advanceTimersByTimeAsync(10_000); }
    // The first two that waited made room for the last two.
    expect(messages.filter(m => m.text.startsWith("held")).map(m => m.text)).toEqual(Array.from({ length: GROUP_EDITS_HELD }, (_, n) => `held ${n + 2}`));
    // Bob is removed while his edits wait: none of them is believed.
    for (let e = 51; e <= 50 + EDIT_RECEIVE_LIMIT; e++) await edits.receive("g1", bob, { id: bobs(2).id, e, ts: e, m: `w${e}` });
    expect(await edits.receive("g1", bob, { id: bobs(3).id, e: 99, ts: 99, m: "after he left" })).toBe("waiting");
    members.splice(members.indexOf(bob), 1);
    tick(10_000); await vi.advanceTimersByTimeAsync(10_000);
    expect(messages[3].text).toBe("held 3");
    edits.stop();
  });

  it("past GROUP_EDITS_HELD the member holding the most loses its oldest, a removal last: another's flood never pushes out one's waiting edits", async () => {
    vi.useFakeTimers();
    const removed: string[] = [];
    const carols = (n: number) => `${carol}:1:${n}`;
    const { edits, messages, tick } = setup(Array.from({ length: 6 }, (_, n) => bobs(n)), [me, bob, carol], removed);
    const fill = async (sender: string, id: string) => { for (let e = 1; e <= EDIT_RECEIVE_LIMIT; e++) await edits.receive("g1", sender, { id, e, ts: e, m: `v${e}` }); };
    // Bob's burst: four edits and a removal wait for his next window.
    await fill(bob, bobs(0).id);
    for (let n = 1; n <= 4; n++) expect(await edits.receive("g1", bob, { id: bobs(n).id, e: 1, ts: 1, m: `bob's ${n}` })).toBe("waiting");
    expect(await edits.receive("g1", bob, { id: bobs(5).id, e: 1, ts: 1, m: REMOVED_TEXT, rm: true })).toBe("waiting");
    // Carol then floods edits of messages that are not there, more than the group holds.
    await fill(carol, carols(0));
    for (let n = 1; n <= GROUP_EDITS_HELD + 30; n++) await edits.receive("g1", carol, { id: carols(n), e: 1, ts: 1, m: "flood" });
    tick(10_000); await vi.advanceTimersByTimeAsync(10_000);
    expect(messages.map(m => m.text)).toEqual([`v${EDIT_RECEIVE_LIMIT}`, "bob's 1", "bob's 2", "bob's 3", "bob's 4"]);
    expect(removed).toEqual([bobs(5).id]);
    edits.stop();
    // Bob holding the most himself: a removal of his that waits goes after his other edits.
    const own = setup([bobs(0), bobs(1)], [me, bob, carol], []);
    for (let e = 1; e <= EDIT_RECEIVE_LIMIT; e++) await own.edits.receive("g1", bob, { id: bobs(0).id, e, ts: e, m: `v${e}` });
    expect(await own.edits.receive("g1", bob, { id: bobs(1).id, e: 1, ts: 1, m: REMOVED_TEXT, rm: true })).toBe("waiting");
    for (let n = 2; n <= GROUP_EDITS_HELD + 1; n++) await own.edits.receive("g1", bob, { id: bobs(n).id, e: 1, ts: 1, m: "more" });
    for (let window = 0; window < GROUP_EDITS_HELD / EDIT_RECEIVE_LIMIT + 2; window++) { own.tick(10_000); await vi.advanceTimersByTimeAsync(10_000); }
    expect(own.messages.map(m => m.id)).toEqual([bobs(0).id]);
    own.edits.stop();
  });

  it("an edit that names me marks the message, but is never a new mention", async () => {
    const { edits, messages } = setup([bobs(0, "hi")]);
    await edits.receive("g1", bob, { id: bobs(0).id, e: 1, ts: 1, m: "hi @me", k: [{ k: me, o: 3, l: 3 }] });
    expect(messages[0]).toMatchObject({ mentions: [{ k: me, o: 3, l: 3 }], mentioned: true });
  });

  describe("an edge that opens", () => {
    const edited = (n: number, count: number) => Array.from({ length: count }, (_, i) => ({ ...mine(n + i), edit: { seq: 1, at: n + i, history: [] } }));
    const ids = (sent: { edit: GroupEdit }[]) => sent.map(s => s.edit.id);

    it("hears no edit of mine under the member key I held before I was removed and invited back, so those since go at once", async () => {
      vi.useFakeTimers();
      // Before, my 40 old edits went first, oldest first: the group refused each, but each took its place in the pace,
      // and the member heard my 3 edits since only two windows (22 s) later.
      const before = createIdentity().pubKeyZ32;
      const old = Array.from({ length: 40 }, (_, i): StoredMessage => ({ linkId: chat, id: `${before}:1:${i}`, text: `old ${i}`, sender: "me", member: before, timestamp: i + 1, via: "datalink", edit: { seq: 1, at: i, history: [] } }));
      const since = edited(1_000, 3);
      const { edits, sent } = setup([...old, ...since]);
      await edits.resend("g1", carol);
      expect(ids(sent)).toEqual(since.map(m => m.id));
      edits.stop();
    });

    it("hears every edit of mine it has not heard, oldest first, GROUP_EDIT_RESEND a window", async () => {
      vi.useFakeTimers();
      const messages = edited(0, 2 * GROUP_EDIT_RESEND + 8);
      const { edits, sent, tick, reconnect } = setup([...messages, mine(99)]);
      await edits.resend("g1", carol);
      expect(ids(sent)).toEqual(messages.slice(0, GROUP_EDIT_RESEND).map(m => m.id));
      expect(sent.every(s => s.to === carol)).toBe(true);
      // Within the window nothing more goes, however often the edge says it opened.
      tick(GROUP_EDIT_RESEND_WINDOW_MS - 1);
      await edits.resend("g1", carol);
      expect(sent).toHaveLength(GROUP_EDIT_RESEND);
      // The rest follow by themselves, a window at a time.
      tick(1); await vi.advanceTimersByTimeAsync(GROUP_EDIT_RESEND_WINDOW_MS);
      expect(sent).toHaveLength(2 * GROUP_EDIT_RESEND);
      tick(GROUP_EDIT_RESEND_WINDOW_MS); await vi.advanceTimersByTimeAsync(GROUP_EDIT_RESEND_WINDOW_MS);
      expect(ids(sent)).toEqual(messages.map(m => m.id));
      // All heard: the same connection hears only what I edited since.
      tick(GROUP_EDIT_RESEND_WINDOW_MS);
      await edits.resend("g1", carol);
      expect(sent).toHaveLength(messages.length);
      await edits.edit("g1", mine(99).id, "edited since");
      await edits.flush("g1");
      sent.length = 0;
      await edits.resend("g1", carol);
      expect(ids(sent)).toEqual([mine(99).id]);
      // A new connection hears my latest GROUP_EDIT_RESEND again, heard or not: one may have come before its message.
      tick(GROUP_EDIT_RESEND_WINDOW_MS); reconnect(); sent.length = 0;
      await edits.resend("g1", carol);
      expect(ids(sent)).toEqual([...messages.slice(-(GROUP_EDIT_RESEND - 1)).map(m => m.id), mine(99).id]);
      // Another member's edge is its own: Bob has heard nothing yet.
      sent.length = 0;
      await edits.resend("g1", bob);
      expect(ids(sent.filter(s => s.to === bob))).toEqual(messages.slice(0, GROUP_EDIT_RESEND).map(m => m.id));
      edits.stop();
    });

    // agents#1679: each window after the first read and sorted the group's whole history again. 7 edges with 256 edits
    // to say read a history of 10,000 rows 112 times at a start, not 7.
    it("reads the history once per edge that opens, not once a window", async () => {
      vi.useFakeTimers();
      const messages = edited(0, 3 * GROUP_EDIT_RESEND + 4);
      const { edits, sent, tick } = setup([...messages, mine(99)]);
      const host = (edits as unknown as { host: { messages(chat: string): Promise<StoredMessage[]> } }).host;
      const read = host.messages.bind(host);
      let reads = 0;
      host.messages = chat => { reads++; return read(chat); };
      await edits.resend("g1", carol);
      await edits.resend("g1", bob);
      for (let w = 0; w < 4; w++) { tick(GROUP_EDIT_RESEND_WINDOW_MS); await vi.advanceTimersByTimeAsync(GROUP_EDIT_RESEND_WINDOW_MS); }
      for (const to of [carol, bob]) expect(ids(sent.filter(s => s.to === to)), "every edit, oldest first").toEqual(messages.map(m => m.id));
      console.log(`EDIT RESEND: 2 edges, ${messages.length} edits each, ${reads} history reads`);
      expect(reads).toBe(2);
      edits.stop();
    });

    it("hears my newest GROUP_EDIT_CATCH_UP at most when nothing is known of what it heard", async () => {
      vi.useFakeTimers();
      const messages = edited(0, GROUP_EDIT_CATCH_UP + 5);
      const { edits, sent, tick } = setup(messages);
      await edits.resend("g1", carol);
      for (let window = 0; window < GROUP_EDIT_CATCH_UP / GROUP_EDIT_RESEND + 2; window++) { tick(GROUP_EDIT_RESEND_WINDOW_MS); await vi.advanceTimersByTimeAsync(GROUP_EDIT_RESEND_WINDOW_MS); }
      expect(ids(sent)).toEqual(messages.slice(5).map(m => m.id));
      edits.stop();
    });

    it("is told nothing while it is down, and goes on from where it was when it opens again", async () => {
      vi.useFakeTimers();
      const messages = edited(0, GROUP_EDIT_RESEND + 4);
      const sent: string[] = [], up: { edge?: object } = {};
      let clock = 1_000_000;
      const edits = new GroupEdits({
        ...rows(messages), changed: () => {}, now: () => clock,
        membership: () => ({ me, members: new Set([me, bob, carol]), community: false }),
        // The edge closes under the third edit: it went nowhere.
        send: async (_g, edit) => { sent.push(edit.id); if (sent.length === 3) up.edge = undefined; return null; },
        edge: () => up.edge,
      });
      await edits.resend("g1", carol);
      expect(sent).toHaveLength(0);
      up.edge = {};
      await edits.resend("g1", carol);
      expect(sent).toEqual(messages.slice(0, 3).map(m => m.id));
      // A new connection: from the one that was lost on, and no timer of the old one says anything.
      clock += GROUP_EDIT_RESEND_WINDOW_MS; await vi.advanceTimersByTimeAsync(GROUP_EDIT_RESEND_WINDOW_MS);
      expect(sent).toHaveLength(3);
      up.edge = {};
      await edits.resend("g1", carol);
      expect(sent.slice(3)).toEqual(messages.slice(2, 2 + GROUP_EDIT_RESEND).map(m => m.id));
      clock += GROUP_EDIT_RESEND_WINDOW_MS; await vi.advanceTimersByTimeAsync(GROUP_EDIT_RESEND_WINDOW_MS);
      expect(sent.slice(3)).toEqual(messages.slice(2).map(m => m.id));
      edits.stop();
    });

    it("a member who left the roster: what was kept of its edge goes, the others' stays; out of the group, all of it", async () => {
      const members = [me, bob, carol], edges = new Map([[bob, {}], [carol, {}]]);
      const edits = new GroupEdits({
        ...rows(edited(0, 3)), changed: () => {}, send: async () => null,
        membership: () => members.length ? { me, members: new Set(members), community: false } : undefined,
        edge: (_g, member) => edges.get(member),
      });
      const inner = edits as unknown as { resentOn: Map<string, unknown>; heard: Map<string, unknown>; resendPace: Map<string, unknown> };
      const kept = () => [inner.resentOn, inner.heard, inner.resendPace].map(map => [...map.keys()].sort());
      await edits.resend("g1", bob);
      await edits.resend("g1", carol);
      expect(kept()).toEqual(Array(3).fill([`g1\n${bob}`, `g1\n${carol}`].sort()));
      members.splice(members.indexOf(carol), 1);
      edits.membersChanged("g1");
      expect(kept()).toEqual(Array(3).fill([`g1\n${bob}`]));
      members.length = 0;
      edits.membersChanged("g1");
      expect(kept()).toEqual(Array(3).fill([]));
      edits.stop();
    });
  });

  it("a private group: the author removes its card and every member forgets it; handed on again, it stays gone", async () => {
    const world = new CommunityWorld();
    const alice = member(world, "alice"), bob = member(world, "bob"), carol = member(world, "carol");
    const id = await alice.peer.groups.create("Machines", "mesh");
    const link = await alice.peer.groups.enableLink(id);
    for (const m of [bob, carol]) await m.peer.groups.joinByLink(link);
    await world.until(() => [bob, carol].every(m => world.member(m.peer, id) && world.view(m.peer, id)!.members.length === 3), 10 * 60_000);
    await world.until(() => [alice, bob, carol].every(m => world.view(m.peer, id)!.members.filter(x => !x.me).every(x => x.online)), 5 * 60_000);
    const card = { kind: "task" as const, id: "task-1", title: "Task 1", status: "running" as const };
    const { messageId } = await bob.peer.groups.send(id, "🔄 Task 1", [], undefined, undefined, card);
    await world.until(() => [alice, carol].every(m => !!textOf(m.peer, messageId!)), 60_000);
    expect(await bob.peer.groups.sendEdit(id, { id: messageId!, e: 1, ts: world.now, m: REMOVED_TEXT, rm: true })).toBeNull();
    await world.until(() => [alice, carol].every(m => !textOf(m.peer, messageId!)), 60_000);
    // A sync that hands Bob's messages on again (Carol away and back) brings nothing back.
    carol.peer.online = false;
    await world.run(5_000);
    carol.peer.online = true;
    await world.run(60_000);
    for (const m of [alice, carol]) expect(m.peer.messages.filter(x => !x.event)).toEqual([]);
    for (const m of [alice, bob, carol]) m.edits.stop();
  });

  it("a private group: a member away while the author deletes its card for everyone has it gone when its edge opens", async () => {
    const world = new CommunityWorld();
    const alice = member(world, "alice"), bob = member(world, "bob"), carol = member(world, "carol");
    const id = await alice.peer.groups.create("Machines", "mesh");
    const link = await alice.peer.groups.enableLink(id);
    for (const m of [bob, carol]) await m.peer.groups.joinByLink(link);
    await world.until(() => [bob, carol].every(m => world.member(m.peer, id) && world.view(m.peer, id)!.members.length === 3), 10 * 60_000);
    await world.until(() => [alice, bob, carol].every(m => world.view(m.peer, id)!.members.filter(x => !x.me).every(x => x.online)), 5 * 60_000);
    const card = { kind: "task" as const, id: "task-1", title: "Task 1", status: "running" as const };
    const { messageId } = await bob.peer.groups.send(id, "🔄 Task 1", [], undefined, undefined, card);
    await world.until(() => [alice, carol].every(m => !!textOf(m.peer, messageId!)), 60_000);
    carol.peer.online = false;
    await world.run(5_000);
    const removed = await bob.edits.removeMine(id, messageId!);
    // Its edit number, by which an edge that took it is counted (what the CLI's one-shot delete waits for).
    expect(removed).toMatchObject({ error: null, e: 1 });
    await world.until(() => !textOf(alice.peer, messageId!), 60_000);
    expect(bob.peer.groups.taken(id, messageId!, removed.e)).toBeGreaterThan(0);
    expect(textOf(carol.peer, messageId!)).toBe("🔄 Task 1");
    carol.peer.online = true;
    // Nobody asks: Bob's side of the edge coming up says it again.
    await world.until(() => !textOf(carol.peer, messageId!), 3 * 60_000);
    expect(bob.peer.messages.filter(m => !m.event && !m.removed)).toEqual([]);
    for (const m of [alice, bob, carol]) m.edits.stop();
  });

  it("a community: a member away while the author removes its message never sees it after the catch-up", async () => {
    const world = new CommunityWorld();
    const alice = member(world, "alice"), bob = member(world, "bob"), carol = member(world, "carol");
    const id = await alice.peer.groups.create("Crew");
    const link = await alice.peer.groups.enableLink(id);
    for (const m of [bob, carol]) await m.peer.groups.joinByLink(link);
    await world.until(() => [bob, carol].every(m => world.member(m.peer, id)), 10 * 60_000);
    await world.run(20_000);
    const { messageId } = await bob.peer.groups.send(id, "a mistake");
    await world.until(() => !!textOf(alice.peer, messageId!), 60_000);
    carol.peer.online = false;
    await world.run(5_000);
    expect(await bob.peer.groups.sendEdit(id, { id: messageId!, e: 1, ts: world.now, m: REMOVED_TEXT, rm: true })).toBeNull();
    await world.until(() => !textOf(alice.peer, messageId!), 60_000);
    const after = (await bob.peer.groups.send(id, "the right one")).messageId!;
    carol.peer.online = true;
    await world.until(() => textOf(carol.peer, after) === "the right one", 3 * 60_000);
    await world.run(10_000);
    expect(textOf(carol.peer, messageId!)).toBeUndefined();
    // Carol cannot remove Bob's message: the group signs her frame as hers.
    await carol.peer.groups.sendCommunityApp(id, { t: "edit", id: after, v: 1, ts: 1, text: REMOVED_TEXT, rm: true });
    await world.run(5_000);
    expect(textOf(alice.peer, after)).toBe("the right one");
    for (const m of [alice, bob, carol]) m.edits.stop();
  });

  it("a community: the author deletes its message for everyone from the app, every member forgets it, and a catch-up keeps it gone", async () => {
    const world = new CommunityWorld();
    const alice = member(world, "alice"), bob = member(world, "bob"), carol = member(world, "carol");
    const id = await alice.peer.groups.create("Crew");
    const link = await alice.peer.groups.enableLink(id);
    for (const m of [bob, carol]) await m.peer.groups.joinByLink(link);
    await world.until(() => [bob, carol].every(m => world.member(m.peer, id)), 10 * 60_000);
    await world.run(20_000);
    const { messageId } = await bob.peer.groups.send(id, "a mistake");
    await world.until(() => [alice, carol].every(m => !!textOf(m.peer, messageId!)), 60_000);
    expect(await bob.edits.removeMine(id, messageId!)).toMatchObject({ error: null });
    expect(textOf(bob.peer, messageId!)).toBeUndefined();
    // Kept with the community until it was said, as a private group's is.
    expect(bob.peer.groups.removals(id)).toMatchObject([{ id: messageId }]);
    await world.until(() => [alice, carol].every(m => !textOf(m.peer, messageId!)), 60_000);
    expect(bob.peer.groups.removals(id)[0]).not.toHaveProperty("pending");
    for (const m of [alice, carol]) expect(m.peer.groups.isRemoved(id, messageId!)).toBe(true);
    // Carol away and back: whoever catches her up hands Bob's message on, and it is not stored again.
    carol.peer.online = false;
    await world.run(5_000);
    carol.peer.online = true;
    await world.run(60_000);
    for (const m of [alice, carol]) expect(textOf(m.peer, messageId!)).toBeUndefined();
    for (const m of [alice, bob, carol]) m.edits.stop();
  });

  it("a community: messages deleted for everyone while a member was away never reach it when it comes back, not even for a moment", async () => {
    const world = new CommunityWorld();
    const alice = member(world, "alice"), bob = member(world, "bob"), carol = member(world, "carol");
    const id = await alice.peer.groups.create("Crew");
    const link = await alice.peer.groups.enableLink(id);
    for (const m of [bob, carol]) await m.peer.groups.joinByLink(link);
    await world.until(() => [bob, carol].every(m => world.member(m.peer, id)), 10 * 60_000);
    await world.run(20_000);
    // Every row Carol's app stores, even one taken out again a moment later.
    const stored: string[] = [];
    const store = carol.edits.stored.bind(carol.edits);
    vi.spyOn(carol.edits, "stored").mockImplementation(async m => { stored.push(m.id); await store(m); });
    carol.peer.online = false;
    await world.run(5_000);
    const gone: string[] = [];
    for (let i = 0; i < 3; i++) gone.push((await bob.peer.groups.send(id, `secret ${i}`)).messageId!);
    await world.until(() => gone.every(m => !!textOf(alice.peer, m)), 60_000);
    for (const m of gone) expect(await bob.edits.removeMine(id, m)).toMatchObject({ error: null });
    await world.until(() => gone.every(m => alice.peer.groups.isRemoved(id, m)), 60_000);
    carol.peer.online = true;
    // Whoever catches her up hands her the removals, and not the lines they took out.
    await world.until(() => gone.every(m => carol.peer.groups.isRemoved(id, m)), 3 * 60_000);
    await world.run(60_000);
    expect(stored.filter(m => gone.includes(m))).toEqual([]);
    for (const m of gone) expect(textOf(carol.peer, m)).toBeUndefined();
    for (const m of [alice, bob, carol]) m.edits.stop();
  });
});

/** A peer of `world` with edits wired as the engine wires them. `old`: an app from before edits. */
function member(world: CommunityWorld, name: string, old = false): { peer: Peer; edits: GroupEdits } {
  // The hooks run once frames flow, after `edits` below exists.
  const peer = world.add(name, p => old ? {} : ({
    // As the engine does (node.ts `storeNewMessage`): a message its author deleted for everyone is not stored again.
    storeMessage: async message => {
      if (p.groups.isRemoved(message.linkId.slice("group:".length), message.id)) return false;
      if (!p.messages.some(m => m.id === message.id)) { p.messages.push(message); await edits.stored(message); }
    },
    groupEdit: async (groupId, { sender, ...edit }) => { await edits.receive(groupId, sender, edit); },
    communityApp: async (groupId, sender, frame) => { const edit = parseCommunityEdit(frame, sender); if (edit) await edits.receive(groupId, sender, edit); },
    // As the engine does (node.ts): an edge of a private group that comes up hears my latest edits again.
    edgeUp: (groupId, peerKey) => { void edits.resend(groupId, peerKey); },
  }));
  const kept = rows(peer.messages);
  const edits: GroupEdits = new GroupEdits({
    ...kept,
    // As the engine does (node.ts): my removals on their way are kept by the group and read as rows of mine.
    messages: async chat => [...await kept.messages(chat), ...peer.groups.removals(chat.slice("group:".length)).map(r => removalRow(chat, r))],
    patch: async (chat, id, change) => {
      const groupId = chat.slice("group:".length), patched = patchRemoval(peer.groups.removals(groupId), id, change, chat);
      if (!patched) return kept.patch(chat, id, change);
      await peer.groups.setRemovals(groupId, patched.list);
      return patched.row;
    },
    // As the engine does: noted by the group, so a copy that comes again is not stored.
    remove: async (chat, id) => {
      await peer.groups.removed(chat.slice("group:".length), id);
      const at = peer.messages.findIndex(m => m.linkId === chat && m.id === id);
      if (at >= 0) peer.messages.splice(at, 1);
    },
    removeMine: async (chat, message, removal) => {
      const groupId = chat.slice("group:".length);
      await peer.groups.setRemovals(groupId, withRemoval(peer.groups.removals(groupId), removal));
      await peer.groups.removed(groupId, message.id);
      const at = peer.messages.findIndex(m => m.linkId === chat && m.id === message.id);
      if (at >= 0) peer.messages.splice(at, 1);
    },
    // As the engine does (node.ts): an edit that names me no more takes the group's "@" back.
    unmentioned: (chat, row) => peer.groups.unmark(chat.slice("group:".length), row, true),
    changed: () => {},
    membership: groupId => {
      const view = world.view(peer, groupId);
      return view?.status === "active" && view.myKey ? { me: view.myKey, members: new Set(view.members.map(m => m.key)), community: view.profile === "community" } : undefined;
    },
    send: (groupId, edit, to) => peer.groups.sendEdit(groupId, edit, to),
    // As the engine does: the edge to a member while it is up.
    edge: (groupId, to) => { const linkId = peer.host.edges(groupId).get(to); return linkId && peer.host.linkReady(linkId) ? linkId : undefined; },
    now: () => world.now,
  });
  return { peer, edits };
}

const textOf = (peer: Peer, id: string) => peer.messages.find(m => m.id === id)?.text;

describe("edits on headless peers", { timeout: 120_000 }, () => {
  it("a community: every member sees the author's latest text, one who was away too, and an older app keeps the original", async () => {
    const world = new CommunityWorld();
    const alice = member(world, "alice"), bob = member(world, "bob"), carol = member(world, "carol"), old = member(world, "old", true);
    const id = await alice.peer.groups.create("Crew");
    const link = await alice.peer.groups.enableLink(id);
    for (const m of [bob, carol, old]) await m.peer.groups.joinByLink(link);
    await world.until(() => [bob, carol, old].every(m => world.member(m.peer, id)), 10 * 60_000);
    await world.run(20_000);
    const { messageId } = await bob.peer.groups.send(id, "Working: 0 of 3");
    await world.until(() => [alice, carol, old].every(m => !!textOf(m.peer, messageId!)), 60_000);
    carol.peer.online = false;
    for (const text of ["Working: 1 of 3", "Working: 2 of 3", "Done: 3 of 3"]) expect(await bob.edits.edit(id, messageId!, text)).toMatchObject({ error: null });
    await world.until(() => textOf(alice.peer, messageId!) === "Done: 3 of 3", 60_000);
    // An edit replaced before it went is skipped: only the latest version goes (WISP 400 § Edits).
    const edit = alice.peer.messages.find(m => m.id === messageId)!.edit!;
    expect(edit.seq).toBe(3);
    expect(edit.history[0].text).toBe("Working: 0 of 3");
    expect(bob.peer.messages.find(m => m.id === messageId)!.edit).not.toHaveProperty("pending");
    // Taken by the edges to Bob's hubs: the message, and the edit riding in a frame of its own.
    expect(bob.peer.groups.taken(id, messageId!)).toBeGreaterThan(0);
    expect(bob.peer.groups.taken(id, messageId!, 3)).toBeGreaterThan(0);
    // Carol was away: whoever is there catches her up, edits included.
    carol.peer.online = true;
    await world.until(() => textOf(carol.peer, messageId!) === "Done: 3 of 3", 3 * 60_000);
    // Never a new message on any side.
    for (const m of [alice, carol]) expect(m.peer.messages.filter(x => !x.event)).toHaveLength(1);
    await world.run(5_000);
    expect(textOf(old.peer, messageId!)).toBe("Working: 0 of 3");
    // Carol cannot pass off an edit of Bob's message as hers: the group signs it as Carol's.
    await carol.peer.groups.sendCommunityApp(id, { t: "edit", id: messageId, v: 9, ts: 1, text: "carol was here" });
    await world.run(5_000);
    expect(textOf(alice.peer, messageId!)).toBe("Done: 3 of 3");
    for (const m of [alice, bob, carol]) m.edits.stop();
  });

  it("a private group: the edit goes to every member over the edges; one whose edge was down hears it when it opens, by itself", async () => {
    const world = new CommunityWorld();
    const alice = member(world, "alice"), bob = member(world, "bob"), carol = member(world, "carol");
    const id = await alice.peer.groups.create("Mesh crew", "mesh");
    const link = await alice.peer.groups.enableLink(id);
    for (const m of [bob, carol]) await m.peer.groups.joinByLink(link);
    await world.until(() => [bob, carol].every(m => world.member(m.peer, id) && world.view(m.peer, id)!.members.length === 3), 10 * 60_000);
    await world.until(() => [alice, bob, carol].every(m => world.view(m.peer, id)!.members.filter(x => !x.me).every(x => x.online)), 5 * 60_000);
    const { messageId } = await bob.peer.groups.send(id, "status: building");
    await world.until(() => [alice, carol].every(m => textOf(m.peer, messageId!) === "status: building"), 60_000);
    await bob.edits.edit(id, messageId!, "status: testing");
    await world.until(() => [alice, carol].every(m => textOf(m.peer, messageId!) === "status: testing"), 60_000);
    // Carol's app is closed while Bob edits again; when her edge to Bob opens, Bob says his latest edits again.
    carol.peer.online = false;
    await world.run(5_000);
    await bob.edits.edit(id, messageId!, "status: shipped");
    await world.until(() => textOf(alice.peer, messageId!) === "status: shipped", 60_000);
    expect(textOf(carol.peer, messageId!)).toBe("status: testing");
    carol.peer.online = true;
    // Nobody asks: Bob's side of the edge coming up says his latest edits again.
    await world.until(() => textOf(carol.peer, messageId!) === "status: shipped", 3 * 60_000);
    expect(carol.peer.messages.find(m => m.id === messageId)!.edit).toMatchObject({ seq: 2 });
    // What `group send --wait sent` reads: which edges took my message, and my edit.
    expect(bob.peer.groups.taken(id, messageId!)).toBeGreaterThanOrEqual(2);
    expect(bob.peer.groups.taken(id, messageId!, 2)).toBeGreaterThanOrEqual(2);
    expect(bob.peer.groups.taken(id, messageId!, 9)).toBe(0);
    // Alone in the group for a moment: nothing takes it, until an edge opens and the catch-up carries it.
    alice.peer.online = false; carol.peer.online = false;
    await world.run(5_000);
    const alone = (await bob.peer.groups.send(id, "anyone there?")).messageId!;
    await world.run(5_000);
    expect(bob.peer.groups.taken(id, alone)).toBe(0);
    carol.peer.online = true;
    await world.until(() => bob.peer.groups.taken(id, alone) > 0, 3 * 60_000);
    await world.until(() => textOf(carol.peer, alone) === "anyone there?", 60_000);
    for (const m of [alice, bob, carol]) m.edits.stop();
  });

  it("a private group: a member back after the author closed forty task cards reads every one of them as done", async () => {
    const world = new CommunityWorld();
    const alice = member(world, "alice"), bob = member(world, "bob"), carol = member(world, "carol");
    const id = await alice.peer.groups.create("Machines", "mesh");
    const link = await alice.peer.groups.enableLink(id);
    for (const m of [bob, carol]) await m.peer.groups.joinByLink(link);
    await world.until(() => [bob, carol].every(m => world.member(m.peer, id) && world.view(m.peer, id)!.members.length === 3), 10 * 60_000);
    await world.until(() => [alice, bob, carol].every(m => world.view(m.peer, id)!.members.filter(x => !x.me).every(x => x.online)), 5 * 60_000);
    const card = (n: number, status: "running" | "done") => ({ kind: "task" as const, id: `task-${n}`, title: `Task ${n}`, status });
    const cards: string[] = [];
    for (let n = 0; n < 40; n++) {
      cards.push((await bob.peer.groups.send(id, `🔄 Task ${n}`, [], undefined, undefined, card(n, "running"))).messageId!);
      await world.run(1_000);
    }
    const statusOf = (peer: Peer, messageId: string) => peer.messages.find(m => m.id === messageId)?.card?.status;
    await world.until(() => cards.every(c => statusOf(carol.peer, c) === "running"), 60_000);
    // Carol's phone is away while Bob closes every card: one edit each, said to the edges that are up at Bob's pace.
    carol.peer.online = false;
    await world.run(5_000);
    for (let n = 0; n < 40; n++) expect(await bob.edits.edit(id, cards[n], `✅ Task ${n}`, [], card(n, "done"))).toMatchObject({ error: null });
    const carolKey = world.view(carol.peer, id)!.myKey!;
    // Bob's timers, by the world's clock: his edits that wait for the pace, and what an open edge still has to hear.
    const turn = async () => { await world.run(1_000); await bob.edits.flush(id); await bob.edits.resend(id, carolKey); };
    for (let waited = 0; !cards.every(c => statusOf(alice.peer, c) === "done"); waited++) { expect(waited).toBeLessThan(120); await turn(); }
    expect(cards.filter(c => statusOf(carol.peer, c) === "done")).toHaveLength(0);
    carol.peer.online = true;
    // Forty is more than one window carries (GROUP_EDIT_RESEND): the rest follow, a window at a time, none left out.
    for (let waited = 0; !cards.every(c => statusOf(carol.peer, c) === "done"); waited++) {
      if (waited >= 300) throw new Error(`Carol reads ${cards.filter(c => statusOf(carol.peer, c) === "done").length} of 40 cards as done`);
      await turn();
    }
    expect(carol.peer.messages.filter(m => !m.event)).toHaveLength(40);
    // An edit takes no number of its own: nothing of Bob's reads as missing at Carol.
    expect(world.view(carol.peer, id)!.members.find(m => m.key === world.view(bob.peer, id)!.myKey)).toMatchObject({ missing: 0 });
    for (const m of [alice, bob, carol]) m.edits.stop();
  });

  it("a community: a member back after the author closed forty task cards reads every one of them as done", async () => {
    const world = new CommunityWorld();
    const alice = member(world, "alice"), bob = member(world, "bob"), carol = member(world, "carol");
    const id = await alice.peer.groups.create("Machines");
    const link = await alice.peer.groups.enableLink(id);
    for (const m of [bob, carol]) await m.peer.groups.joinByLink(link);
    await world.until(() => [bob, carol].every(m => world.member(m.peer, id)), 10 * 60_000);
    await world.run(20_000);
    const card = (n: number, status: "running" | "done") => ({ kind: "task" as const, id: `task-${n}`, title: `Task ${n}`, status });
    const cards: string[] = [];
    for (let n = 0; n < 40; n++) {
      cards.push((await bob.peer.groups.send(id, `🔄 Task ${n}`, [], undefined, undefined, card(n, "running"))).messageId!);
      await world.run(1_000);
    }
    const statusOf = (peer: Peer, messageId: string) => peer.messages.find(m => m.id === messageId)?.card?.status;
    await world.until(() => cards.every(c => statusOf(carol.peer, c) === "running"), 60_000);
    carol.peer.online = false;
    await world.run(5_000);
    for (let n = 0; n < 40; n++) expect(await bob.edits.edit(id, cards[n], `✅ Task ${n}`, [], card(n, "done"))).toMatchObject({ error: null });
    // The engines' timers by the world's clock: Bob's edits that wait for his pace, Carol's that wait for her window.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const turn = async () => { await world.run(1_000); await vi.advanceTimersByTimeAsync(1_000); await bob.edits.flush(id); };
      for (let waited = 0; !cards.every(c => statusOf(alice.peer, c) === "done"); waited++) { expect(waited).toBeLessThan(120); await turn(); }
      carol.peer.online = true;
      // The catch-up hands back forty edits of Bob at once: thirty in her window, the ten others in the next.
      for (let waited = 0; !cards.every(c => statusOf(carol.peer, c) === "done"); waited++) {
        if (waited >= 300) throw new Error(`Carol reads ${cards.filter(c => statusOf(carol.peer, c) === "done").length} of 40 cards as done`);
        await turn();
      }
      expect(carol.peer.messages.filter(m => !m.event)).toHaveLength(40);
    } finally { vi.useRealTimers(); }
    for (const m of [alice, bob, carol]) m.edits.stop();
  });
});

/**
 * An edit that takes my mention out of a member's message: the group's "@" in the list goes at once, as a restart reads
 * it from the history and as a delete for everyone takes it (`unmark`). Its unread and place in the list stay: it is
 * still there. It stayed until the group was opened or the app started again.
 */
describe("an edit that names me no more", { timeout: 120_000 }, () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it.each(["mesh", "community"] as const)("in a %s group: the \"@\" goes at once, as after a restart; one that keeps it keeps it", async (kind) => {
    const world = new CommunityWorld();
    vi.spyOn(Date, "now").mockImplementation(() => world.now);
    const alice = member(world, "alice"), bob = member(world, "bob"), carol = member(world, "carol");
    const id = kind === "mesh" ? await alice.peer.groups.create("Pings", "mesh") : await alice.peer.groups.create("Pings");
    const link = await alice.peer.groups.enableLink(id);
    for (const m of [bob, carol]) await m.peer.groups.joinByLink(link);
    await world.until(() => [bob, carol].every(m => world.member(m.peer, id) && world.view(m.peer, id)!.members.length === 3), 10 * 60_000);
    await world.run(20_000);
    const carolKey = world.view(carol.peer, id)!.myKey!;
    const ping = (o: number) => [{ k: carolKey, o, l: 6 }];
    const marks = () => { const v = world.view(carol.peer, id)!; return { lastMessageAt: v.lastMessageAt, lastPeerMessageAt: v.lastPeerMessageAt, lastMentionAt: v.lastMentionAt }; };
    await bob.peer.groups.send(id, "@carol first ping", ping(0));
    await world.until(() => world.texts(carol.peer, id).includes("@carol first ping"), MESH_GOSSIP_MS + 60_000);
    const first = world.view(carol.peer, id)!.lastMentionAt!;
    await world.run(5_000);
    const { messageId } = await bob.peer.groups.send(id, "@carol second ping", ping(0));
    await world.until(() => world.texts(carol.peer, id).includes("@carol second ping"), MESH_GOSSIP_MS + 60_000);
    const pinged = marks();
    expect(pinged.lastMentionAt).toBeGreaterThan(first);

    // An edit that keeps the mention keeps the "@".
    expect(await bob.edits.edit(id, messageId!, "@carol second ping, edited")).toMatchObject({ error: null });
    await world.until(() => textOf(carol.peer, messageId!) === "@carol second ping, edited", 60_000);
    expect(marks()).toEqual(pinged);

    expect(await bob.edits.edit(id, messageId!, "no ping after all")).toMatchObject({ error: null });
    // The "@" goes back once the history is read (`unmark`), a few steps after the text changed.
    await world.until(() => textOf(carol.peer, messageId!) === "no ping after all" && (marks().lastMentionAt ?? 0) <= first, 60_000);
    expect(carol.peer.messages.find(m => m.id === messageId)!.mentioned).toBeUndefined();
    // Back to the mention before it; the message is still the newest, unread.
    const edited = marks();
    expect(edited.lastMentionAt).toBeLessThanOrEqual(first);
    expect(edited.lastMentionAt).toBeGreaterThan(0);
    expect(edited).toEqual({ ...pinged, lastMentionAt: edited.lastMentionAt });
    await new Promise(r => setTimeout(r, 1_100));
    await world.restart(carol.peer);
    expect(marks().lastMentionAt).toBe(edited.lastMentionAt);
    for (const m of [alice, bob, carol]) m.edits.stop();
  });

  it.each(["mesh", "community"] as const)("in a %s group: an edit that names me shows no \"@\", nor after a restart, not even edited again or back", async (kind) => {
    const world = new CommunityWorld();
    vi.spyOn(Date, "now").mockImplementation(() => world.now);
    const alice = member(world, "alice"), bob = member(world, "bob"), carol = member(world, "carol");
    const id = kind === "mesh" ? await alice.peer.groups.create("Pings", "mesh") : await alice.peer.groups.create("Pings");
    const link = await alice.peer.groups.enableLink(id);
    for (const m of [bob, carol]) await m.peer.groups.joinByLink(link);
    await world.until(() => [bob, carol].every(m => world.member(m.peer, id) && world.view(m.peer, id)!.members.length === 3), 10 * 60_000);
    await world.run(20_000);
    const carolKey = world.view(carol.peer, id)!.myKey!;
    const mention = () => world.view(carol.peer, id)!.lastMentionAt;
    const edit = async (messageId: string, text: string, names: boolean) => {
      expect(await bob.edits.edit(id, messageId, text, names ? [{ k: carolKey, o: 0, l: 6 }] : [])).toMatchObject({ error: null });
      await world.until(() => textOf(carol.peer, messageId) === text, 60_000);
    };
    const { messageId } = await bob.peer.groups.send(id, "plain words");
    await world.until(() => world.texts(carol.peer, id).includes("plain words"), MESH_GOSSIP_MS + 60_000);
    expect(mention()).toBeUndefined();

    await edit(messageId!, "@carol plain words", true);
    expect(carol.peer.messages.find(m => m.id === messageId)!.mentioned).toBe(true);
    expect(mention()).toBeUndefined();
    await world.restart(carol.peer);
    expect(mention()).toBeUndefined();

    // An edit that keeps the mention it added, or one that takes it out and names me again, is still no new mention.
    await edit(messageId!, "@carol plain words, edited", true);
    await edit(messageId!, "plain words again", false);
    await edit(messageId!, "@carol once more", true);
    expect(mention()).toBeUndefined();
    await world.restart(carol.peer);
    expect(mention()).toBeUndefined();
    for (const m of [alice, bob, carol]) m.edits.stop();
  });

  it.each(["mesh", "community"] as const)("in a %s group: a message that named me, its mention taken out and put back by edits, shows no \"@\" again, nor after a restart", async (kind) => {
    const world = new CommunityWorld();
    vi.spyOn(Date, "now").mockImplementation(() => world.now);
    const alice = member(world, "alice"), bob = member(world, "bob"), carol = member(world, "carol");
    const id = kind === "mesh" ? await alice.peer.groups.create("Pings", "mesh") : await alice.peer.groups.create("Pings");
    const link = await alice.peer.groups.enableLink(id);
    for (const m of [bob, carol]) await m.peer.groups.joinByLink(link);
    await world.until(() => [bob, carol].every(m => world.member(m.peer, id) && world.view(m.peer, id)!.members.length === 3), 10 * 60_000);
    await world.run(20_000);
    const carolKey = world.view(carol.peer, id)!.myKey!;
    const mention = () => world.view(carol.peer, id)!.lastMentionAt;
    const edit = async (messageId: string, text: string, names: boolean) => {
      expect(await bob.edits.edit(id, messageId, text, names ? [{ k: carolKey, o: 0, l: 6 }] : [])).toMatchObject({ error: null });
      await world.until(() => textOf(carol.peer, messageId) === text, 60_000);
    };
    const { messageId } = await bob.peer.groups.send(id, "@carol look", [{ k: carolKey, o: 0, l: 6 }]);
    await world.until(() => world.texts(carol.peer, id).includes("@carol look"), MESH_GOSSIP_MS + 60_000);
    expect(mention()).toBeGreaterThan(0);

    await edit(messageId!, "look", false);
    expect(mention()).toBeUndefined();
    await edit(messageId!, "@carol look again", true);
    expect(mention()).toBeUndefined();
    await world.restart(carol.peer);
    expect(mention()).toBeUndefined();
    for (const m of [alice, bob, carol]) m.edits.stop();
  });
});

/**
 * An edit that came before its message (a member away: the author's edits are said again as its edge opens, ahead of the
 * catch-up) is applied as the message is stored (`GroupEdits.stored`). One that took my mention out left the group's "@"
 * in the list for a row that names me no more: the mark followed the message as it came, not as it was stored.
 */
describe("an edit that reached me before its message", { timeout: 120_000 }, () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it.each(["mesh", "community"] as const)("in a %s group: one that took my mention out leaves no \"@\"; one that kept it does", async (kind) => {
    const world = new CommunityWorld();
    vi.spyOn(Date, "now").mockImplementation(() => world.now);
    const alice = member(world, "alice"), bob = member(world, "bob"), carol = member(world, "carol");
    const id = kind === "mesh" ? await alice.peer.groups.create("Pings", "mesh") : await alice.peer.groups.create("Pings");
    const link = await alice.peer.groups.enableLink(id);
    for (const m of [bob, carol]) await m.peer.groups.joinByLink(link);
    await world.until(() => [bob, carol].every(m => world.member(m.peer, id) && world.view(m.peer, id)!.members.length === 3), 10 * 60_000);
    await world.run(20_000);
    const [bobKey, carolKey] = [bob, carol].map(m => world.view(m.peer, id)!.myKey!);
    const ping = [{ k: carolKey, o: 0, l: 6 }];
    const mention = () => world.view(carol.peer, id)!.lastMentionAt;
    // Carol is away while Bob writes to her and edits it; his edit reaches her first, then the message.
    const pinged = async (text: string, edited: string, names: boolean) => {
      carol.peer.online = false;
      await world.run(5_000);
      const { messageId } = await bob.peer.groups.send(id, text, ping);
      await world.until(() => textOf(alice.peer, messageId!) === text, 60_000);
      expect(await bob.edits.edit(id, messageId!, edited, names ? ping : [])).toMatchObject({ error: null });
      await world.until(() => textOf(alice.peer, messageId!) === edited, 60_000);
      await carol.edits.receive(id, bobKey, { id: messageId!, e: 1, ts: world.now, m: edited, ...(names && { k: ping }) });
      expect(textOf(carol.peer, messageId!)).toBeUndefined();
      carol.peer.online = true;
      await world.until(() => textOf(carol.peer, messageId!) === edited, 3 * 60_000);
      await world.run(10_000);
      return carol.peer.messages.find(m => m.id === messageId)!;
    };

    const out = await pinged("@carol ping", "no ping after all", false);
    expect(out.mentioned).toBeUndefined();
    expect(mention()).toBeUndefined();

    const kept = await pinged("@carol ping again", "@carol ping, edited", true);
    expect(kept.mentioned).toBe(true);
    expect(mention()).toBeGreaterThan(0);
    for (const m of [alice, bob, carol]) m.edits.stop();
  });
});
