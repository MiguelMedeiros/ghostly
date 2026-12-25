import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createIdentity, encodeGroupEntryLink } from "@ghostly/core";
import type { EngineState, GroupView, StoredMessage } from "@ghostly/browser/shared/types";
import { callApi, type ApiContext } from "../src/api";
import { parseArgs } from "../src/args";
import { COMMANDS, TEXT_COMMANDS, idSlot, positionals } from "../src/commands";
import { CliError, EXIT, asCliError } from "../src/errors";
import { EventHub, type GhostlyEvent } from "../src/events";
import { openPersistentIndexedDb } from "../src/runtime/storage";
import { pageOf } from "./support/messagePage";
import { groupViewOf } from "./support/chatView";
import { groupJson, groupMessageJson } from "../src/views";
// covers: headless.groups, headless.group-admin, headless.group-call, groups.rename

/**
 * What a bot in a group reads: who wrote a message (the roster names mesh and community senders), the id of what it
 * sent (to reply to it or react to it later), and a group that never prints its entry link unless asked.
 */
const LINK = "https://ghostly.tools/g#secret";
const group = {
  id: "g1", name: "Crew", createdAt: 1, profile: "mesh", isAdmin: true, canSend: true, lastMessageAt: 0, invited: [], memberLinks: {}, entryLink: LINK,
  members: [
    { key: "mekey", role: "admin", me: true, online: true, missing: 0 },
    { key: "anakey", role: "member", me: false, online: true, missing: 0, nick: "Ana" },
    { key: "bokey", role: "member", me: false, online: true, missing: 0 },
  ],
} as unknown as GroupView;
beforeAll(async () => { await openPersistentIndexedDb(join(mkdtempSync(join(tmpdir(), "ghostly-groups-")), "db")); });

const message = (id: string, fields: Partial<StoredMessage> = {}): StoredMessage => ({ linkId: "group:g1", id, text: "t " + id, sender: "peer", timestamp: 1, via: "datalink", ...fields });

function fake(messages: StoredMessage[] = []) {
  const node = {
    getState: () => ({ links: [], groups: [group], settings: {}, transport: {} }) as unknown as EngineState,
    groupView: groupViewOf,
    getSettings: () => ({}),
    groupMessages: vi.fn(async () => messages),
    messagePage: vi.fn(async (params: { limit?: number; before?: string | number }) => pageOf(messages, params)),
    sendGroupMessage: vi.fn(async () => ({ error: null, messageId: "mekey:0:7" })),
    groupTaken: vi.fn(() => 0),
    groupChangeTaken: vi.fn(() => 0),
    removeGroupMember: vi.fn(async () => undefined),
    rotateGroup: vi.fn(async () => undefined),
    renameGroup: vi.fn(async () => undefined),
    removalsPending: vi.fn(() => []),
  };
  const ctx = { runtime: { server: { node }, paths: { name: "default" } }, hub: { onEvent: () => () => {}, onState: () => () => {}, lastSeq: 0, replay: () => [] }, groupAuto: { get: () => ({ on: false, from: [] }) }, mode: "daemon", version: "test" } as unknown as ApiContext;
  return { ctx, node };
}

describe("group join", () => {
  it("a word that is no group link is bad_request, as invite join answers a non-invite; the engine's other errors pass", async () => {
    const answer = (error: Error) => ({ getState: () => ({ links: [], groups: [], settings: {}, transport: {} }) as unknown as EngineState, joinGroupByLink: vi.fn(async () => { throw error; }) });
    const ctx = (node: ReturnType<typeof answer>) => ({ runtime: { server: { node }, paths: { name: "default" } }, hub: { onEvent: () => () => {}, onState: () => () => {}, lastSeq: 0, replay: () => [] }, mode: "daemon", version: "test" }) as unknown as ApiContext;
    await expect(callApi(ctx(answer(new Error("This is not a link to a group"))), "group.join", { link: "hello" })).rejects.toMatchObject({ code: "bad_request", message: "This is not a link to a group" });
    await expect(callApi(ctx(answer(new Error("Go online to join a group"))), "group.join", { link: LINK })).rejects.toThrow("Go online to join a group");
    await expect(callApi(ctx(answer(new Error("Go online to join a group"))), "group.join", { link: LINK })).rejects.not.toMatchObject({ code: "bad_request" });
  });
});

describe("a one-shot group join", () => {
  // Found in a bug hunt: with no daemon it left at once with {"group": id} and exit 0; the knock ends with the
  // command, so nobody let it in, even with the community's admin online, and nothing said so.
  const knocking = (stage: string) => ({ id: "g9", name: "", createdAt: 1, profile: "community", isAdmin: false, canSend: false, lastMessageAt: 0, invited: [], memberLinks: {}, members: [],
    invitation: { linkId: "c1", contact: "", admin: "", members: 0, accepted: true, viaLink: true, stage } }) as unknown as GroupView;
  function oneShot(mode: "one-shot" | "daemon" = "one-shot", joined = knocking("knocking")) {
    let groups: GroupView[] = [];
    const listeners = new Set<(s: EngineState) => void>();
    const getState = () => ({ links: [], groups, settings: {}, transport: {} }) as unknown as EngineState;
    const node = { getState, joinGroupByLink: vi.fn(async () => { groups = [joined]; return { groupId: "g9" }; }) };
    const ctx = { runtime: { server: { node }, paths: { name: "default" } }, hub: { onEvent: () => () => {}, onState: (l: (s: EngineState) => void) => { listeners.add(l); return () => listeners.delete(l); }, lastSeq: 0, replay: () => [] }, mode, version: "test" } as unknown as ApiContext;
    const set = (g: GroupView[]) => { groups = g; for (const l of listeners) l(getState()); };
    return { ctx, set };
  }

  it("waits until a member's app lets it in, and says it is in", async () => {
    const { ctx, set } = oneShot();
    const answer = callApi(ctx, "group.join", { link: LINK });
    setTimeout(() => set([knocking("admitted")]), 5);
    setTimeout(() => set([{ ...knocking("admitted"), status: "active", invitation: undefined } as GroupView]), 10);
    expect(await answer).toEqual({ group: "g9", joined: true, stage: null });
  });

  it("after 60 s not in, says so and the next step; the knock is kept for a daemon", async () => {
    vi.useFakeTimers();
    try {
      const daemon = "Not in yet: no member's app has let you in. A member's app lets you in only while this profile is running: keep it running (ghostly daemon --detach), then ghostly group show g9";
      const after60 = async (joined: GroupView) => {
        const { ctx } = oneShot("one-shot", joined);
        const answer = callApi(ctx, "group.join", { link: LINK });
        await vi.advanceTimersByTimeAsync(60_000);
        return answer;
      };
      // Found in a bug hunt: a link replaced (or turned off) reaches nobody and nothing says so; the line named only a
      // daemon, which knocks for an hour at a link nobody reads. The app says the other cause after 2 minutes.
      expect(await after60(knocking("knocked"))).toEqual({ group: "g9", joined: false, stage: "knocked",
        warning: `${daemon}. If the link was replaced or turned off, nobody answers it: ask someone in the group for the current link, then ghostly group join <link>` });
      // Not for a knock not out yet (the network), one a member answered (the link reached them), or one others wait
      // with (a slow door): the line stays as it was.
      for (const joined of [knocking("knocking"), knocking("answered"), { ...knocking("knocked"), invitation: { ...knocking("knocked").invitation!, waiting: 2 } },
        { ...knocking("knocked"), invitation: { ...knocking("knocked").invitation!, othersKnocked: true } }] as GroupView[])
        expect(await after60(joined), JSON.stringify(joined.invitation)).toEqual({ group: "g9", joined: false, stage: joined.invitation!.stage, warning: daemon });
    } finally { vi.useRealTimers(); }
  });

  // Found in a bug hunt: a contact's invitation to the group, not accepted, keeps its place and the link is only noted
  // beside it; nothing knocks, so it waited the full 60 s and then said to keep a daemon running, which never gets in.
  it("a contact's invitation to the group, not accepted yet: answers at once with group accept", async () => {
    vi.useFakeTimers();
    try {
      const invited = { ...knocking("knocking"), invitation: { linkId: "c1", contact: "Alice", admin: "ak", members: 3, accepted: false } } as unknown as GroupView;
      const answer = callApi(oneShot("one-shot", invited).ctx, "group.join", { link: LINK });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await Promise.race([answer, Promise.resolve("still waiting")])).toEqual({ group: "g9", joined: false, stage: null,
        warning: "Not in yet: Alice invited you to this group and the invitation waits for your answer. Accept it: ghostly group accept g9" });
    } finally { vi.useRealTimers(); }
  });

  it("let in but no welcome after 60 s: says it was let in, not that nobody did", async () => {
    vi.useFakeTimers();
    try {
      const answer = callApi(oneShot("one-shot", knocking("admitted")).ctx, "group.join", { link: LINK });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await answer).toEqual({ group: "g9", joined: false, stage: "admitted",
        warning: "Not in yet: a member's app let you in, and the group's welcome has not finished arriving. It arrives only while this profile is running: keep it running (ghostly daemon --detach), then ghostly group show g9" });
    } finally { vi.useRealTimers(); }
  });

  // Found in a bug hunt: at "replaced" it said nothing, exit 0, though knocking again does not get in: the next step is
  // the current link, and no daemon helps.
  it("stops at a replaced link, and says to ask for the current one", async () => {
    const { ctx, set } = oneShot();
    const answer = callApi(ctx, "group.join", { link: LINK });
    setTimeout(() => set([knocking("replaced")]), 5);
    expect(await answer).toEqual({ group: "g9", joined: false, stage: "replaced",
      warning: "This link was replaced or turned off: ask someone in the group for the current link, then ghostly group join <link>" });
  });

  it("at a full group, says how many members it holds of how many", async () => {
    const { ctx, set } = oneShot();
    const answer = callApi(ctx, "group.join", { link: LINK });
    const full = knocking("full");
    Object.assign(full.invitation!, { full: { n: 8, max: 8 } });
    setTimeout(() => set([full]), 5);
    expect(await answer).toEqual({ group: "g9", joined: false, stage: "full",
      warning: "No room yet: the group is full (8 of 8 members). Your app goes on knocking only while this profile is running, and gets in when there is room: keep it running (ghostly daemon --detach), then ghostly group show g9" });
  });

  // Found in a bug hunt: at "full" or "blocked" it left at once with no note, as if the join were over, though the
  // engine goes on knocking (the room comes back) and the knock ends with the one-shot.
  it("at a group with no room yet, answers at once and says the knock goes on only while the profile runs", async () => {
    const said = {
      full: "No room yet: the group is full",
      blocked: "No room yet: the group waits for every member's app to take more than eight members",
    };
    for (const stage of ["full", "blocked"] as const) {
      const { ctx, set } = oneShot();
      const answer = callApi(ctx, "group.join", { link: LINK });
      setTimeout(() => set([knocking(stage)]), 5);
      expect(await answer).toEqual({ group: "g9", joined: false, stage,
        warning: `${said[stage]}. Your app goes on knocking only while this profile is running, and gets in when there is room: keep it running (ghostly daemon --detach), then ghostly group show g9` });
    }
  });

  // Found in a bug hunt: through a daemon it answered {"group": id} only, so a script could not tell in from knocking
  // without a second `group show`. The daemon goes on knocking: it answers at once, with the stage it is at now.
  it("through a daemon, answers at once with whether it is in and at what stage", async () => {
    vi.useFakeTimers();
    try {
      const answer = callApi(oneShot("daemon").ctx, "group.join", { link: LINK });
      await vi.advanceTimersByTimeAsync(1_000);
      // Found in a bug hunt: not in yet, it named no way to follow the knock (the one-shot gives one).
      expect(await Promise.race([answer, Promise.resolve("still waiting")])).toEqual({ group: "g9", joined: false, stage: "knocking",
        warning: "Not in yet: the daemon goes on knocking at the group's link until a member's app lets you in: ghostly group show g9 follows it, ghostly group decline g9 stops it" });
      const active = { ...knocking("knocking"), status: "active", invitation: undefined } as unknown as GroupView;
      expect(await callApi(oneShot("daemon", active).ctx, "group.join", { link: LINK })).toEqual({ group: "g9", joined: true, stage: null });
    } finally { vi.useRealTimers(); }
  });

  // Found in a bug hunt: an accepted contact's invitation to the group, still waiting for its welcome, keeps its place
  // and the link is only noted beside it; nothing knocks, so it waited the full 60 s and said nobody had let it in.
  it("a contact's invitation to the group, accepted, its welcome not in: answers at once that the welcome comes with the profile running", async () => {
    vi.useFakeTimers();
    try {
      const accepted = { ...knocking("knocking"), invitation: { linkId: "c1", contact: "Alice", admin: "ak", members: 3, accepted: true } } as unknown as GroupView;
      const answer = callApi(oneShot("one-shot", accepted).ctx, "group.join", { link: LINK });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await Promise.race([answer, Promise.resolve("still waiting")])).toEqual({ group: "g9", joined: false, stage: null,
        warning: "Not in yet: you accepted Alice's invitation to this group, and its welcome has not arrived; the link was kept beside it, and knocks nowhere. The welcome arrives only while this profile is running: keep it running (ghostly daemon --detach), then ghostly group show g9" });
    } finally { vi.useRealTimers(); }
  });
});

describe("a one-shot group join of a link for a group id already held", () => {
  // Found in a bug hunt: in a group under the link's id already, the engine only keeps the link beside it (unless it is
  // my own group's link) and knocks nowhere, yet the one-shot answered `"joined": true` at once, no warning, and a
  // second group waited under the id that only `group show`'s `others` said.
  const id = "AbCdEfGhIjKlMnOpQrStUv";
  const host = createIdentity().pubKeyZ32;
  const code = encodeGroupEntryLink({ g: id, host });
  const url = `https://ghostly.tools/#/join/${code}`;
  const inGroup = { id, name: "Crew", createdAt: 1, profile: "mesh", status: "active", isAdmin: false, canSend: true, lastMessageAt: 0, invited: [], memberLinks: {}, members: [] } as unknown as GroupView;
  function held(before: GroupView, after: GroupView, mode: "one-shot" | "daemon" = "one-shot") {
    let groups = [before];
    const getState = () => ({ links: [], groups, settings: {}, transport: {} }) as unknown as EngineState;
    const node = { getState, joinGroupByLink: vi.fn(async () => { groups = [after]; return { groupId: id }; }) };
    return { runtime: { server: { node }, paths: { name: "default" } }, hub: { onEvent: () => () => {}, onState: () => () => {}, lastSeq: 0, replay: () => [] }, mode, version: "test" } as unknown as ApiContext;
  }
  const pick = `keep the one you are in (ghostly engine keepGroup '{"groupId":"${id}"}') or take the link's instead, which leaves the one you are in and deletes its history on this device (ghostly engine switchGroup '{"groupId":"${id}","to":"<its link, from group show --show-secret>"}' --yes)`;

  it("another's link, kept beside the group held: joined false at once, and says how to pick between them", async () => {
    const answer = await callApi(held(inGroup, { ...inGroup, others: [{ link: code }] }), "group.join", { link: url });
    expect(answer).toMatchObject({ group: id, joined: false, stage: null });
    expect(answer).toEqual({ group: id, joined: false, stage: null,
      warning: `Not joined: you are in a group under this link's id already, and only a group's welcome says whose a link is, so the link was kept beside that group and knocks nowhere. ghostly group show ${id} lists it under "others": ${pick}` });
  });

  // Found in a bug hunt: through a daemon it answered {"group": id} only, and nothing said the link was only kept.
  it("through a daemon, another's link kept beside the group held: says so, as the one-shot does", async () => {
    expect(await callApi(held(inGroup, { ...inGroup, others: [{ link: code }] }, "daemon"), "group.join", { link: url })).toEqual({ group: id, joined: false, stage: null,
      warning: `Not joined: you are in a group under this link's id already, and only a group's welcome says whose a link is, so the link was kept beside that group and knocks nowhere. ghostly group show ${id} lists it under "others": ${pick}` });
  });

  it("another's link with no room left beside it: joined false, and says it was not kept", async () => {
    const full = { ...inGroup, others: [1, 2, 3, 4].map((n) => ({ linkId: `c${n}`, contact: "", name: "Other", members: 2 })) } as GroupView;
    const answer = await callApi(held(full, full), "group.join", { link: code });
    expect(answer).toMatchObject({ group: id, joined: false, stage: null });
    expect((answer as { warning: string }).warning).toBe(`Not joined: you are in a group under this link's id already, and as many other groups as are kept already wait beside it to be picked, so the link was not kept. ghostly group show ${id} lists them under "others": ${pick}, then open the link again`);
  });

  it("my own group's link, as its admin: in, as before", async () => {
    const mine = { ...inGroup, isAdmin: true, entryLink: code } as GroupView;
    expect(await callApi(held(mine, mine), "group.join", { link: url })).toEqual({ group: id, joined: true, stage: null });
  });
});

describe("a group message names its author", () => {
  it("from the roster when the message came with the member's key only", () => {
    expect(groupMessageJson(message("a", { member: "anakey" }), group)).toMatchObject({ nick: "Ana", member: "anakey" });
    // A name the message carries wins; a member the roster has no name for stays null.
    expect(groupMessageJson(message("b", { member: "anakey", nick: "Ana B" }), group).nick).toBe("Ana B");
    expect(groupMessageJson(message("c", { member: "bokey" }), group)).toMatchObject({ nick: null, member: "bokey" });
    expect(groupMessageJson(message("d", { member: "gone" }), undefined).nick).toBeNull();
  });

  it("by the name the group knew them by, once they are out of the roster (removed, or back with a new key)", () => {
    const after = { ...group, formerNames: { oldkey: "Carol" } } as GroupView;
    expect(groupMessageJson(message("e", { member: "oldkey" }), after)).toMatchObject({ nick: "Carol", member: "oldkey" });
    expect(groupMessageJson(message("f", { member: "gone" }), after).nick).toBeNull();
  });

  it("a line of the group's own (created, joined, renamed…) is from system, not peer, even with my own key on it", () => {
    for (const event of ["created", "joined", "renamed"] as const) {
      const line = groupMessageJson(message(`event:1:${event}:1`, { event, member: "mekey" }), group);
      expect(line).toMatchObject({ from: "system", event, member: "mekey", delivery: null });
    }
    expect(groupMessageJson(message("g", { member: "anakey" }), group).from).toBe("peer");
    expect(groupMessageJson(message("h", { sender: "me", member: "mekey" }), group).from).toBe("me");
  });

  it("a membership line written before the member's name came says the name known now, as the app shows it", () => {
    const key = "a4w9nb5yqx";
    const roster = { ...group, members: [...group.members, { key, role: "member", me: false, online: true, missing: 0, nick: "Bob" }], formerNames: { oldkey12: "Carol" } } as GroupView;
    const line = (event: StoredMessage["event"], text: string, member: string, fields: Partial<StoredMessage> = {}) =>
      groupMessageJson(message(`event:1:${event}:1`, { event, text, member, ...fields }), roster).text;
    expect(line("joined", "Member a4w9nb5y joined", key)).toBe("Bob joined");
    expect(line("left", "Member a4w9nb5y left", key)).toBe("Bob left");
    expect(line("gone", "Member oldkey12 is no longer a member", "oldkey12")).toBe("Carol is no longer a member");
    // The row's own name wins, as for `nick`; a line already named, or a member nobody has named, stays as stored.
    expect(line("joined", "Member bokey joined", "bokey", { nick: "Bo" })).toBe("Bo joined");
    expect(line("joined", "Ana joined", "anakey")).toBe("Ana joined");
    expect(line("joined", "Member bokey joined", "bokey")).toBe("Member bokey joined");
    // A text that only happens to start like a placeholder is no event line: kept.
    expect(groupMessageJson(message("i", { text: "Member a4w9nb5y joined", member: key }), roster).text).toBe("Member a4w9nb5y joined");
  });

  it("in group history", async () => {
    const { ctx } = fake([message("a", { member: "anakey" }), message("b", { member: "bokey", timestamp: 2 })]);
    const page = await callApi(ctx, "group.history", { group: "Crew" }) as { messages: { id: string; nick: string | null; member: string }[] };
    expect(page.messages.map((m) => [m.id, m.member, m.nick])).toEqual([["a", "anakey", "Ana"], ["b", "bokey", null]]);
    await expect(callApi(ctx, "group.history", { group: "Crew", limit: 1.5 })).rejects.toMatchObject({ code: "bad_request", message: "limit must be a whole number from 1 to 10000" });
  });

  it("in the group.message event", async () => {
    const h = new EventHub(join(mkdtempSync(join(tmpdir(), "ghostly-groups-")), "events.jsonl"), () => 1000, "groups-events");
    await h.open();
    const events: GhostlyEvent[] = [];
    h.onEvent((e) => events.push(e));
    h.baseline({ links: [], groups: [group], settings: {}, transport: {} } as unknown as EngineState, new Map([["group:g1", []]]));
    h.sink.post({ kind: "messages", linkId: "group:g1", messages: [message("x", { member: "anakey" })] });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "group.message", group: "g1", message: { id: "x", member: "anakey", nick: "Ana" } });
  });
});

describe("group send", () => {
  it("answers with the id the message is kept under", async () => {
    const { ctx, node } = fake();
    expect(await callApi(ctx, "group.send", { group: "Crew", text: "status: busy", reply: "anakey:0:1" })).toEqual({ group: "g1", messageId: "mekey:0:7", sent: false, edges: 0 });
    expect(node.sendGroupMessage).toHaveBeenCalledWith({ groupId: "g1", text: "status: busy", replyTo: "anakey:0:1" });
    expect(TEXT_COMMANDS["group send"].usage).toContain("--reply <message>");
  });

  it("sent says whether an edge took it; a send the engine refuses (not a member) is refused, not sent", async () => {
    const { ctx, node } = fake();
    node.groupTaken.mockImplementation(() => 1);
    expect(await callApi(ctx, "group.send", { group: "Crew", text: "hi" })).toMatchObject({ sent: true, edges: 1 });
    node.sendGroupMessage.mockImplementation(async () => ({ error: "You were removed from this group", refused: true }) as never);
    await expect(callApi(ctx, "group.send", { group: "Crew", text: "anyone?" })).rejects.toMatchObject({ code: "refused", message: "You were removed from this group" });
    await expect(callApi(ctx, "group.send", { group: "Crew", text: "anyone?", wait: "sent", timeout: 1 })).rejects.toMatchObject({ code: "refused" });
    node.sendGroupMessage.mockImplementation(async () => ({ error: "This epoch's key has not arrived yet. Wait for a member to catch you up." }) as never);
    await expect(callApi(ctx, "group.send", { group: "Crew", text: "anyone?" })).rejects.toMatchObject({ code: "unavailable" });
  });

  it("--wait sent: until an edge took it, or a timeout (exit 4) that says it still goes", async () => {
    expect(TEXT_COMMANDS["group send"].usage).toContain("[--wait none|sent] [--timeout s]");
    const { ctx, node } = fake();
    await expect(callApi(ctx, "group.send", { group: "Crew", text: "anyone?", wait: "sent", timeout: 1 })).rejects.toMatchObject({ code: "timeout", message: expect.stringMatching(/goes when one opens/) });
    node.groupTaken.mockImplementation(() => 2);
    expect(await callApi(ctx, "group.send", { group: "Crew", text: "anyone?", wait: "sent" })).toMatchObject({ messageId: "mekey:0:7", edges: 2 });
    expect(node.groupTaken).toHaveBeenLastCalledWith({ groupId: "g1", messageId: "mekey:0:7" });
    await expect(callApi(ctx, "group.send", { group: "Crew", text: "x", wait: "delivered" })).rejects.toMatchObject({ code: "bad_request" });
  });
});

describe("group create", () => {
  it("gives the engine the name a group can have, and refuses one it cannot before anything is made", async () => {
    const { ctx, node } = fake();
    const createGroup = vi.fn(async () => ({ groupId: "g2" }));
    Object.assign(node, { createGroup, enableGroupLink: vi.fn(async () => ({ link: LINK })) });
    expect(await callApi(ctx, "group.create", { name: " Book\nclub ", profile: "mesh" })).toEqual({ group: "g2", link: null });
    expect(createGroup).toHaveBeenLastCalledWith({ name: "Book club", profile: "mesh" });
    for (const name of ["x".repeat(65), "   ", "\n"]) {
      await expect(callApi(ctx, "group.create", { name, profile: "mesh" }), JSON.stringify(name)).rejects.toMatchObject({ code: "bad_request" });
    }
    expect(createGroup).toHaveBeenCalledTimes(1);
  });
});

describe("group rename", () => {
  it("sends one clean line to the engine and refuses a name no member would see", async () => {
    const { ctx, node } = fake();
    await callApi(ctx, "group.rename", { group: "Crew", name: " Book\nclub " });
    expect(node.renameGroup).toHaveBeenCalledWith({ groupId: "g1", name: "Book club" });
    for (const name of ["", " \n ", "‮", "x".repeat(65)])
      await expect(callApi(ctx, "group.rename", { group: "Crew", name }), JSON.stringify(name)).rejects.toMatchObject({ code: "bad_request" });
    expect(node.renameGroup).toHaveBeenCalledTimes(1);
    expect(COMMANDS["group rename"].params!(parseArgs(["Crew", "Book", "club"], {}), { group: "Crew", name: "Book club" })).toEqual({ group: "Crew", name: "Book club" });
  });

  // Before: with no daemon it answered the new name at once, exit 0, and left before any edge was open;
  // the member online kept the old name until this profile next started the group.
  it("a one-shot waits until a member's edge took the new name, and says so; a daemon answers at once", async () => {
    const { ctx, node } = fake();
    expect(await callApi(ctx, "group.rename", { group: "Crew", name: "Book club" })).toMatchObject({ id: "g1", sent: false, edges: 0 });
    node.groupChangeTaken.mockImplementation(() => 1);
    expect(await callApi(ctx, "group.rename", { group: "Crew", name: "Book club" })).toMatchObject({ sent: true, edges: 1 });
    expect(node.groupChangeTaken).toHaveBeenLastCalledWith({ groupId: "g1", change: "meta" });
    const oneShot = Object.assign(ctx, { mode: "one-shot" });
    node.groupChangeTaken.mockImplementation(() => 0);
    setTimeout(() => node.groupChangeTaken.mockImplementation(() => 2), 300);
    expect(await callApi(oneShot, "group.rename", { group: "Crew", name: "Book club" })).toMatchObject({ sent: true, edges: 2 });
    node.groupChangeTaken.mockImplementation(() => 0);
    await expect(callApi(oneShot, "group.rename", { group: "Crew", name: "Book club", timeout: 1 }))
      .rejects.toMatchObject({ code: "timeout", message: expect.stringMatching(/kept and goes when the group next opens/), details: { group: "g1" } });
    expect(await callApi(oneShot, "group.rename", { group: "Crew", name: "Book club", wait: "none" })).toMatchObject({ sent: false, edges: 0 });
    expect(COMMANDS["group rename"].params!(parseArgs(["Crew", "Book", "--wait", "sent", "--timeout", "5"], COMMANDS["group rename"].options!), { group: "Crew", name: "Book" })).toMatchObject({ wait: "sent", timeout: 5 });
  });

  // Found in review: the name the group has already publishes no new statement, so the one-shot waited its 30 s and
  // exited 4, "kept and goes", with nothing pending; a script that renames on every run broke.
  it("a one-shot to the name the group has already answers at once, unchanged", async () => {
    const { ctx, node } = fake();
    expect(await callApi(Object.assign(ctx, { mode: "one-shot" }), "group.rename", { group: "Crew", name: "Crew", timeout: 30 })).toMatchObject({ name: "Crew", sent: false, edges: 0, unchanged: true });
    expect(node.renameGroup).toHaveBeenCalledWith({ groupId: "g1", name: "Crew" });
    expect(node.groupChangeTaken).not.toHaveBeenCalled();
  });

  it("a one-shot in a group with nobody else in it answers at once: no edge will ever take it", async () => {
    const { ctx, node } = fake();
    const alone = { ...group, members: group.members.filter((m) => m.me) } as GroupView;
    node.getState = () => ({ links: [], groups: [alone], settings: {}, transport: {} }) as unknown as EngineState;
    expect(await callApi(Object.assign(ctx, { mode: "one-shot" }), "group.rename", { group: "Crew", name: "Book club", timeout: 30 })).toMatchObject({ sent: false, edges: 0 });
  });
});

describe("group link", () => {
  it("turns the link on only for a real true (or on left out), and refuses an on that is no boolean", async () => {
    const { ctx, node } = fake();
    const enableGroupLink = vi.fn(async () => ({ link: LINK })), disableGroupLink = vi.fn(async () => undefined);
    Object.assign(node, { enableGroupLink, disableGroupLink });
    // A word or a number read as "not false" turned the link on and answered it: whoever holds it joins.
    for (const on of ["false", "off", 0, 1, "true", {}]) {
      await expect(callApi(ctx, "group.link", { group: "Crew", on }), JSON.stringify(on)).rejects.toMatchObject({ code: "bad_request", message: "on must be true or false" });
    }
    // Off with a new link is no request at all, as `group link --off --reset` is refused.
    await expect(callApi(ctx, "group.link", { group: "Crew", on: false, reset: true })).rejects.toMatchObject({ code: "bad_request" });
    expect(enableGroupLink).not.toHaveBeenCalled();
    expect(disableGroupLink).not.toHaveBeenCalled();
    // null reads as false, as every other boolean parameter reads it.
    expect(await callApi(ctx, "group.link", { group: "Crew", on: false })).toEqual({ group: "g1", link: null });
    expect(await callApi(ctx, "group.link", { group: "Crew", on: null })).toEqual({ group: "g1", link: null });
    expect(disableGroupLink).toHaveBeenCalledTimes(2);
    expect(await callApi(ctx, "group.link", { group: "Crew" })).toEqual({ group: "g1", link: LINK, url: expect.stringMatching(/#\/join\//) });
    expect(await callApi(ctx, "group.link", { group: "Crew", on: true, reset: true })).toEqual({ group: "g1", link: LINK, url: expect.stringMatching(/#\/join\//) });
    expect(enableGroupLink.mock.calls).toEqual([[{ groupId: "g1" }], [{ groupId: "g1", reset: true }]]);
  });

  it("is refused to a member removed from the group, as group send is, never the link it held when it was removed", async () => {
    // Before: the old link with exit 0, while `group show` said removed and link null; it may have been reset since.
    const { ctx, node } = fake();
    const enableGroupLink = vi.fn(async () => ({ link: LINK })), disableGroupLink = vi.fn(async () => undefined);
    Object.assign(node, { enableGroupLink, disableGroupLink });
    const out = (status: string, statusReason?: string) => {
      node.getState = () => ({ links: [], groups: [{ ...group, profile: "community", isAdmin: false, canSend: false, status, statusReason }], settings: {}, transport: {} }) as unknown as EngineState;
    };
    out("removed", "You were removed from this group");
    for (const params of [{}, { reset: true }, { on: false }])
      await expect(callApi(ctx, "group.link", { group: "Crew", ...params }), JSON.stringify(params)).rejects.toMatchObject({ code: "refused", message: "You were removed from this group" });
    out("left");
    await expect(callApi(ctx, "group.link", { group: "Crew" })).rejects.toMatchObject({ code: "refused", message: "You are not in this group" });
    expect(enableGroupLink).not.toHaveBeenCalled();
    expect(disableGroupLink).not.toHaveBeenCalled();
    // A community member counted out (`lost`: two members let people in at once and its admission did not count) is not
    // in the roster either, and its link may be one the admin has reset since: refused with why, as `pin` is.
    out("lost", "Two members let people in at the same moment and yours did not count. Asking to be let in again…");
    await expect(callApi(ctx, "group.link", { group: "Crew" })).rejects.toMatchObject({ code: "refused", message: "Two members let people in at the same moment and yours did not count. Asking to be let in again…" });
    expect(enableGroupLink).not.toHaveBeenCalled();
  });

  it("refuses every admin change of a member removed from a community, or counted out (lost), never the engine's code", async () => {
    // Before, remove, admin, hub, rename, rotate, picture and invite went to the engine, whose community answers the
    // group's reason in words alone: `engine` (a bot retries it), while send and link said `refused`. A `lost` profile
    // (let in, then not counted when two members let people in at once) got `engine` from all of them, link and call too.
    const lost = "Two members let people in at the same moment and yours did not count. Asking to be let in again…";
    for (const [status, statusReason] of [["removed", "You were removed from this group"], ["left", "You left this group"], ["lost", lost]]) {
      const { ctx, node } = fake();
      const engine = vi.fn(async () => { throw new Error(statusReason); });
      Object.assign(node, { removeGroupMember: engine, makeGroupAdmin: engine, setGroupHub: engine, renameGroup: engine, rotateGroup: engine, setGroupPicture: engine, inviteToGroup: engine, enableGroupLink: engine, disableGroupLink: engine, setGroupCall: engine });
      node.getState = () => ({ links: [], groups: [{ ...group, profile: "community", isAdmin: false, canSend: false, status, statusReason }], settings: {}, transport: {} }) as unknown as EngineState;
      const asked: [string, Record<string, unknown>][] = [
        ["group.remove", { member: "Ana" }], ["group.admin", { member: "Ana" }], ["group.hub", { member: "Ana", role: "pin" }],
        ["group.rename", { name: "X" }], ["group.rotate", {}], ["group.picture", { clear: true }], ["group.invite", { chat: "Ana" }],
        ["group.link", {}], ["group.call", { sfu: "https://sfu.example" }],
      ];
      for (const [method, params] of asked)
        await expect(callApi(ctx, method, { group: "Crew", ...params }), `${status} ${method}`).rejects.toMatchObject({ code: "refused", message: statusReason });
      expect(engine, status).not.toHaveBeenCalled();
    }
  });

  // Found in a bug hunt: a member asking for a community's link the admin turned off was told "Only the admin can
  // replace or turn off the group's link", which it had not asked; the app tells it the link is off.
  it("a community member asking for a link the admin turned off is told so, as the app says it", async () => {
    const { ctx, node } = fake();
    const enableGroupLink = vi.fn(async () => { throw new Error("Only the admin can replace or turn off the group's link"); });
    Object.assign(node, { enableGroupLink });
    node.getState = () => ({ links: [], groups: [{ ...group, profile: "community", isAdmin: false, status: "active", entryLink: undefined }], settings: {}, transport: {} }) as unknown as EngineState;
    await expect(callApi(ctx, "group.link", { group: "Crew" })).rejects.toMatchObject({ code: "refused",
      message: "The admin turned the link off: nobody can join with it, and the link shared before will not work again. Only the admin can make a new one." });
    expect(enableGroupLink).not.toHaveBeenCalled();
  });

  // A community's admin who turned its link off and ran `group link` to look at it got a new link, and joining was on
  // again for anyone a member handed it to, without a word. A community's link is on from its creation, so off is the
  // admin's doing: only --reset (`reset` or `on: true` over the socket) turns it on again.
  it("leaves a community's link the admin turned off as it is, and says how to make a new one", async () => {
    const { ctx, node } = fake();
    const enableGroupLink = vi.fn(async () => ({ link: LINK })), groupLinkTaken = vi.fn(() => 0);
    Object.assign(node, { enableGroupLink, groupLinkTaken });
    const off = (profile: "community" | "mesh") => { node.getState = () => ({ links: [], groups: [{ ...group, profile, status: "active", entryLink: undefined }], settings: {}, transport: {} }) as unknown as EngineState; };
    off("community");
    await expect(callApi(ctx, "group.link", { group: "Crew" })).rejects.toMatchObject({ code: "refused",
      message: "The link is off: nobody can join with it, and the link shared before will not work again. ghostly group link g1 --reset makes a new one to share (reset: true over the socket)" });
    expect(enableGroupLink).not.toHaveBeenCalled();
    // The command line asks for no more than a look: `on` goes only with --off.
    expect(COMMANDS["group link"].params!(parseArgs(["Crew"], COMMANDS["group link"].options!), { group: "Crew" })).toEqual({ group: "Crew", reset: false });
    expect(COMMANDS["group link"].params!(parseArgs(["Crew", "--off"], COMMANDS["group link"].options!), { group: "Crew" })).toEqual({ group: "Crew", on: false, reset: false });
    // Asked for in so many words, it is on again, as a new link (a reset says whether an edge took it yet).
    expect(await callApi(ctx, "group.link", { group: "Crew", reset: true })).toEqual({ group: "g1", link: LINK, url: expect.stringMatching(/#\/join\//), sent: false, edges: 0 });
    expect(await callApi(ctx, "group.link", { group: "Crew", on: true })).toEqual({ group: "g1", link: LINK, url: expect.stringMatching(/#\/join\//) });
    // A private group starts with no link: there `group link` is how it is turned on.
    off("mesh");
    expect(await callApi(ctx, "group.link", { group: "Crew" })).toEqual({ group: "g1", link: LINK, url: expect.stringMatching(/#\/join\//) });
    expect(enableGroupLink.mock.calls).toEqual([[{ groupId: "g1", reset: true }], [{ groupId: "g1" }], [{ groupId: "g1" }]]);
  });

  // A community's new link (or the link turned off) reaches the members as a commit, through an edge: a one-shot's
  // engine stopped before any took it, exit 0, and every member kept letting people in with the old link.
  describe("a community's link replaced or turned off", () => {
    function admin(mode: "one-shot" | "daemon", took: () => number | null, members = group.members) {
      const { ctx, node } = fake();
      const enableGroupLink = vi.fn(async () => ({ link: LINK })), disableGroupLink = vi.fn(async () => undefined), groupLinkTaken = vi.fn(took);
      Object.assign(node, { enableGroupLink, disableGroupLink, groupLinkTaken });
      node.getState = () => ({ links: [], groups: [{ ...group, profile: "community", isAdmin: true, status: "active", members }], settings: {}, transport: {} }) as unknown as EngineState;
      Object.assign(ctx, { mode });
      return { ctx, enableGroupLink, disableGroupLink, groupLinkTaken };
    }

    it("a one-shot waits until an edge took it, and says how many did", async () => {
      let looks = 0;
      const { ctx, enableGroupLink, groupLinkTaken } = admin("one-shot", () => (++looks > 2 ? 1 : 0));
      expect(await callApi(ctx, "group.link", { group: "Crew", reset: true })).toEqual({ group: "g1", link: LINK, url: expect.stringMatching(/#\/join\//), sent: true, edges: 1 });
      expect(enableGroupLink).toHaveBeenCalledWith({ groupId: "g1", reset: true });
      expect(groupLinkTaken).toHaveBeenLastCalledWith({ groupId: "g1" });
      expect(looks).toBe(3);
      looks = 0;
      expect(await callApi(ctx, "group.link", { group: "Crew", on: false })).toEqual({ group: "g1", link: null, sent: true, edges: 1 });
    });

    it("a one-shot that no edge answers in time exits as timeout, saying the old link still lets people in", async () => {
      const { ctx } = admin("one-shot", () => 0);
      await expect(callApi(ctx, "group.link", { group: "Crew", reset: true, timeout: 1 })).rejects.toMatchObject({ code: "timeout",
        message: expect.stringContaining("no member's edge took the new link yet, and until one does the members still let people in with the old link"), details: { group: "g1", link: LINK } });
      await expect(callApi(ctx, "group.link", { group: "Crew", on: false, timeout: 1 })).rejects.toMatchObject({ code: "timeout",
        message: expect.stringContaining("no member's edge took the link turned off yet"), details: { group: "g1", link: null } });
    });

    it("with a daemon (or --wait none) it answers at once with what took it so far; nobody else in it, nothing to wait for", async () => {
      const { ctx, groupLinkTaken } = admin("daemon", () => 0);
      expect(await callApi(ctx, "group.link", { group: "Crew", reset: true })).toMatchObject({ sent: false, edges: 0 });
      expect(groupLinkTaken).toHaveBeenCalledOnce();
      const none = admin("one-shot", () => 0);
      expect(await callApi(none.ctx, "group.link", { group: "Crew", reset: true, wait: "none" })).toMatchObject({ sent: false, edges: 0 });
      const alone = admin("one-shot", () => 0, group.members.filter(m => m.me));
      expect(await callApi(alone.ctx, "group.link", { group: "Crew", reset: true })).toMatchObject({ sent: false, edges: 0 });
      // The link shown again, not replaced: nothing changed, nothing to wait for.
      const shown = admin("one-shot", () => 0);
      expect(await callApi(shown.ctx, "group.link", { group: "Crew" })).toEqual({ group: "g1", link: LINK, url: expect.stringMatching(/#\/join\//) });
      expect(shown.groupLinkTaken).not.toHaveBeenCalled();
    });
  });

  it("says in its help that it prints the link, and that anyone who has it can join", () => {
    expect(COMMANDS["group link"].summary).toBe("Print the group's link (anyone who has it can join), turning a private group's on; --reset: a new one, the old one stops working (a community's link that is off: on again); --off");
    expect(COMMANDS["group create"].summary).toContain("anyone who has its link can join");
  });
});

describe("group hub", () => {
  // Found in a bug hunt: on a community it answered the engine's "A community group chooses its hubs by itself" as
  // `engine` (a fault worth a retry), admin or not; `group call` refuses the wrong profile before the engine.
  it("is refused on a community before the engine, saying what it is for", async () => {
    const { ctx, node } = fake();
    const setGroupHub = vi.fn(async () => undefined);
    Object.assign(node, { setGroupHub });
    node.getState = () => ({ links: [], groups: [{ ...group, profile: "community" }], settings: {}, transport: {} }) as unknown as EngineState;
    await expect(callApi(ctx, "group.hub", { group: "Crew", member: "Ana", role: "pin" })).rejects.toMatchObject({ code: "refused",
      message: "Crew is a community: it chooses its hubs by itself; group hub is for a private group past 16 members" });
    expect(setGroupHub).not.toHaveBeenCalled();
  });
});

describe("group accept", () => {
  // Found in a bug hunt: a community with nothing to accept (one this profile is in, or was removed from) answered
  // {"group": id}, exit 0, as if accepted: the engine's knock again does nothing there. A private group said "No
  // invitation to accept", without why.
  const as = (node: ReturnType<typeof fake>["node"], view: Partial<GroupView>) => {
    node.getState = () => ({ links: [], groups: [{ ...group, ...view }], settings: {}, transport: {} }) as unknown as EngineState;
  };
  const knock = { linkId: "c1", contact: "", admin: "", members: 0, accepted: true, viaLink: true, stage: "knocking" } as unknown as GroupView["invitation"];

  it("is refused for a group with no invitation, saying why, and never reaches the engine", async () => {
    const { ctx, node } = fake();
    const acceptGroupInvitation = vi.fn(async () => undefined);
    Object.assign(node, { acceptGroupInvitation });
    for (const profile of ["community", "mesh"] as const) {
      as(node, { profile, status: "active" });
      await expect(callApi(ctx, "group.accept", { group: "Crew" }), profile).rejects.toMatchObject({ code: "refused", message: "You are in Crew already: there is no invitation to accept" });
      as(node, { profile, status: "removed", statusReason: "You were removed from this group", isAdmin: false, canSend: false });
      await expect(callApi(ctx, "group.accept", { group: "Crew" }), profile).rejects.toMatchObject({ code: "refused", message: "You were removed from this group: there is no invitation to accept" });
    }
    as(node, { profile: "community", status: "left", isAdmin: false, canSend: false });
    await expect(callApi(ctx, "group.accept", { group: "Crew" })).rejects.toMatchObject({ code: "refused", message: "You are not in this group: there is no invitation to accept" });
    expect(acceptGroupInvitation).not.toHaveBeenCalled();
  });

  it("goes to the engine for an invitation or a knock, a removed member's knock to get back in too", async () => {
    const { ctx, node } = fake();
    const acceptGroupInvitation = vi.fn(async () => undefined);
    Object.assign(node, { acceptGroupInvitation });
    for (const view of [{ profile: "community", invitation: knock }, { profile: "community", status: "removed", invitation: knock }, { profile: "mesh", members: [], invitation: { linkId: "c1", contact: "Ana", admin: "anakey", members: 2 } }] as Partial<GroupView>[]) {
      as(node, view);
      expect(await callApi(ctx, "group.accept", { group: "Crew" })).toEqual({ group: "g1" });
    }
    expect(acceptGroupInvitation).toHaveBeenCalledTimes(3);
  });

  it("is refused when a link join's link was replaced or an invitation was taken back", async () => {
    const { ctx, node } = fake();
    const acceptGroupInvitation = vi.fn(async () => { throw new Error("This invitation was taken back"); });
    Object.assign(node, { acceptGroupInvitation });
    const replaced = { ...knock, stage: "replaced" } as unknown as GroupView["invitation"];
    as(node, { profile: "community", status: undefined, invitation: replaced });
    await expect(callApi(ctx, "group.accept", { group: "Crew" })).rejects.toMatchObject({ code: "refused",
      message: "This link was replaced or turned off: ask someone in the group for the current link, then ghostly group join <link>, or ghostly group decline Crew drops it" });
    as(node, { profile: "community", status: "removed", invitation: replaced });
    await expect(callApi(ctx, "group.accept", { group: "Crew" })).rejects.toMatchObject({ code: "refused",
      message: "This link was replaced or turned off: ask someone in the group for the current link, then ghostly group join <link>, or ghostly group decline Crew stops it" });
    expect(acceptGroupInvitation).not.toHaveBeenCalled();

    as(node, { profile: "mesh", status: undefined, members: [], invitation: { linkId: "c1", contact: "Ana", admin: "anakey", members: 2, takenBack: true } as unknown as GroupView["invitation"] });
    await expect(callApi(ctx, "group.accept", { group: "Crew" })).rejects.toMatchObject({ code: "refused",
      message: "Its invitation to Crew was taken back: ghostly group decline Crew drops it" });
    expect(acceptGroupInvitation).not.toHaveBeenCalled();
    expect(asCliError(new Error("This invitation was taken back"))).toMatchObject({ code: "refused", message: "This invitation was taken back" });
  });

  it("in a one-shot on a link join, waits to be let in instead of exiting before any knock is answered", async () => {
    let groups: GroupView[] = [{ ...group, status: undefined, profile: "community", isAdmin: false, canSend: false, members: [], invitation: { ...knock, unanswered: true } as unknown as GroupView["invitation"] }];
    const listeners = new Set<(s: EngineState) => void>();
    const getState = () => ({ links: [], groups, settings: {}, transport: {} }) as unknown as EngineState;
    const acceptGroupInvitation = vi.fn(async () => undefined);
    const node = { getState, groupView: groupViewOf, acceptGroupInvitation };
    const ctx = { runtime: { server: { node }, paths: { name: "default" } }, hub: { onEvent: () => () => {}, onState: (l: (s: EngineState) => void) => { listeners.add(l); return () => listeners.delete(l); }, lastSeq: 0, replay: () => [] }, mode: "one-shot", version: "test" } as unknown as ApiContext;
    const answer = callApi(ctx, "group.accept", { group: "g1" });
    setTimeout(() => {
      groups = [{ ...group, profile: "community", status: "active", invitation: undefined } as unknown as GroupView];
      for (const l of listeners) l(getState());
    }, 5);
    expect(await answer).toEqual({ group: "g1", joined: true, stage: null });
    expect(acceptGroupInvitation).toHaveBeenCalledWith({ groupId: "g1" });
  });
});

describe("group remove", () => {
  it("says on stderr, as the app's Remove dialog does, that the link still lets the member back while it is on", async () => {
    const { ctx, node } = fake();
    const remove = async (member: string) => await callApi(ctx, "group.remove", { group: "Crew", member }) as Record<string, unknown>;
    const removed = await remove("Ana");
    expect(node.removeGroupMember).toHaveBeenCalledWith({ groupId: "g1", key: "anakey" });
    expect(removed.warning).toBe("Ana can still join again with the group's link: ghostly group link g1 --reset gives it a new one and keeps them out");
    // A warning names no secret, and the answer is the group as before.
    expect(JSON.stringify(removed)).not.toContain(LINK);
    expect(removed).toMatchObject({ id: "g1", link: "<hidden>" });
    // No link on: nothing to say. A member the roster has no name for is "They".
    const noLink = { ...group, entryLink: undefined } as GroupView;
    node.getState = () => ({ links: [], groups: [noLink], settings: {}, transport: {} }) as unknown as EngineState;
    expect(await remove("Ana")).not.toHaveProperty("warning");
    node.getState = () => ({ links: [], groups: [group], settings: {}, transport: {} }) as unknown as EngineState;
    expect((await remove("bokey")).warning).toMatch(/^They can still join again/);
  });
});

describe("an admin-only command from a member who is not the admin", () => {
  // Found in a bug hunt: `group admin <g> Ana` told a plain member to use Ana's key, `group remove <g> <a name nobody
  // has>` that there is no such member, and only then (the key given) did the engine refuse; a community's engine
  // says just "Only the admin can do that" to remove, admin and rotate.
  it("is refused before the member is looked up, in words that say what only the admin does", async () => {
    for (const profile of ["mesh", "community"] as const) {
      const { ctx, node } = fake();
      const engine = vi.fn(async () => { throw new Error("Only the admin can do that"); });
      Object.assign(node, { removeGroupMember: engine, makeGroupAdmin: engine, rotateGroup: engine, setGroupHub: engine });
      const members = group.members.map((m) => ({ ...m, role: m.key === "anakey" ? "admin" : "member" }));
      node.getState = () => ({ links: [], groups: [{ ...group, profile, isAdmin: false, members }], settings: {}, transport: {} }) as unknown as EngineState;
      for (const [method, params, message] of [
        ["group.remove", { member: "Ana" }, "Only the admin can change the members of this group"],
        ["group.remove", { member: "nobody" }, "Only the admin can change the members of this group"],
        ["group.admin", { member: "Ana" }, "Only the admin can hand the admin role over"],
        ["group.admin", { member: "bokey" }, "Only the admin can hand the admin role over"],
        ["group.rotate", {}, "Only the admin can renew the group's secret"],
        ["group.hub", { member: "Ana", role: "pin" }, profile === "mesh" ? "Only the admin can choose the group's hubs"
          : "Crew is a community: it chooses its hubs by itself; group hub is for a private group past 16 members"],
      ] as const) await expect(callApi(ctx, method, { group: "Crew", ...params }), `${profile} ${method} ${JSON.stringify(params)}`).rejects.toMatchObject({ code: "refused", message });
      expect(engine).not.toHaveBeenCalled();
    }
  });

  // `isAdmin` is false too for a profile out of the group: a member removed, or the admin of a group that forked. Those
  // are told why, as the engine said it before, never that only the admin can do it.
  it("out of the group, the admin too, is told why, not that only the admin can", async () => {
    for (const profile of ["mesh", "community"] as const) {
      for (const [status, statusReason, admin] of [
        ["removed", "You were removed from this group", false],
        ["forked", "The admin signed two different changes after epoch 4. Membership changes are halted; the admin must re-form the group.", true],
      ] as const) {
        const { ctx, node } = fake();
        const engine = vi.fn(async () => { throw new Error("Only the admin can do that"); });
        Object.assign(node, { removeGroupMember: engine, makeGroupAdmin: engine, rotateGroup: engine, setGroupHub: engine });
        const members = group.members.map((m) => ({ ...m, role: (m.me ? admin : m.key === "anakey") ? "admin" : "member" }));
        node.getState = () => ({ links: [], groups: [{ ...group, profile, status, statusReason, isAdmin: false, members }], settings: {}, transport: {} }) as unknown as EngineState;
        const methods = [["group.remove", { member: "nobody" }], ["group.admin", { member: "Ana" }], ["group.rotate", {}], ...(profile === "mesh" ? [["group.hub", { member: "Ana", role: "pin" }]] as const : [])] as const;
        for (const [method, params] of methods) {
          await expect(callApi(ctx, method, { group: "Crew", ...params }), `${profile} ${status} ${method}`).rejects.toMatchObject({ code: "refused", message: statusReason });
        }
        expect(engine).not.toHaveBeenCalled();
      }
    }
  });
});

describe("group call", () => {
  const SFU = "https://call.example.com";
  const thursday = { ...group, id: "g7", name: "Thursday", profile: "community", entryLink: undefined } as unknown as GroupView;
  /** A community whose view names the node the last `setGroupCall` set, as the engine's does once the statement is signed. */
  function community(admin = true) {
    const { ctx, node } = fake();
    let call: { sfu: string; e2ee?: 1 } | undefined;
    // Left out, `e2ee` stays as it was, as the engine's `setCall` keeps it.
    const setGroupCall = vi.fn(async ({ sfu, e2ee }: { groupId: string; sfu: string | null; e2ee?: boolean }) => {
      const sealed = e2ee ?? call?.e2ee === 1;
      call = sfu === null ? undefined : sealed ? { sfu, e2ee: 1 } : { sfu };
    });
    Object.assign(node, { setGroupCall, getState: () => ({ links: [], groups: [{ ...thursday, isAdmin: admin, ...(call && { call }) }, group], settings: {}, transport: {} }) as unknown as EngineState });
    return { ctx, setGroupCall };
  }
  const show = async (ctx: ApiContext) => await callApi(ctx, "group.get", { group: "Thursday" }) as Record<string, unknown>;

  it("the admin sets it and group show prints call.sfu; --clear removes it", async () => {
    const { ctx, setGroupCall } = community();
    expect((await show(ctx)).call).toBeNull();
    expect(await callApi(ctx, "group.call", { group: "Thursday", sfu: SFU })).toMatchObject({ id: "g7", call: { sfu: SFU } });
    expect(setGroupCall).toHaveBeenLastCalledWith({ groupId: "g7", sfu: SFU });
    expect((await show(ctx)).call).toEqual({ sfu: SFU, e2ee: false });
    expect(await callApi(ctx, "group.call", { group: "Thursday", clear: true })).toMatchObject({ id: "g7", call: null });
    expect(setGroupCall).toHaveBeenLastCalledWith({ groupId: "g7", sfu: null });
    expect((await show(ctx)).call).toBeNull();
  });

  it("--e2ee turns sealed call media on with the node or alone, --no-e2ee off, and group show prints call.e2ee", async () => {
    const { ctx, setGroupCall } = community();
    await expect(callApi(ctx, "group.call", { group: "Thursday", e2ee: true })).rejects.toMatchObject({ code: "refused", message: "Thursday has no call node: ghostly group call Thursday --sfu <https origin> --e2ee" });
    expect(setGroupCall).not.toHaveBeenCalled();
    expect(await callApi(ctx, "group.call", { group: "Thursday", sfu: SFU, e2ee: true })).toMatchObject({ call: { sfu: SFU, e2ee: true } });
    expect(setGroupCall).toHaveBeenLastCalledWith({ groupId: "g7", sfu: SFU, e2ee: true });
    // The node named again without a word on e2ee: the engine keeps it on.
    await callApi(ctx, "group.call", { group: "Thursday", sfu: SFU });
    expect(setGroupCall).toHaveBeenLastCalledWith({ groupId: "g7", sfu: SFU });
    expect((await show(ctx)).call).toEqual({ sfu: SFU, e2ee: true });
    expect(await callApi(ctx, "group.call", { group: "Thursday", e2ee: false })).toMatchObject({ call: { sfu: SFU, e2ee: false } });
    expect(setGroupCall).toHaveBeenLastCalledWith({ groupId: "g7", sfu: SFU, e2ee: false });
    await callApi(ctx, "group.call", { group: "Thursday", e2ee: true });
    expect(setGroupCall).toHaveBeenLastCalledWith({ groupId: "g7", sfu: SFU, e2ee: true });
    await expect(callApi(ctx, "group.call", { group: "Thursday", e2ee: "yes" })).rejects.toMatchObject({ code: "bad_request", message: "e2ee must be true or false" });
  });

  it("an empty --sfu with --e2ee or --no-e2ee is refused as it is alone, not read as no --sfu", async () => {
    // `--sfu "$NODE" --no-e2ee` with NODE unset: before, the group's old node was signed again and the command answered 0.
    const { ctx, setGroupCall } = community();
    await callApi(ctx, "group.call", { group: "Thursday", sfu: SFU });
    setGroupCall.mockClear();
    for (const e2ee of [true, false]) {
      await expect(callApi(ctx, "group.call", { group: "Thursday", sfu: "", e2ee }), String(e2ee)).rejects.toMatchObject({ code: "bad_request", message: "sfu is required" });
    }
    expect(setGroupCall).not.toHaveBeenCalled();
  });

  it("refuses a member who is not the admin, and a private group, before the engine signs anything", async () => {
    const { ctx, setGroupCall } = community(false);
    await expect(callApi(ctx, "group.call", { group: "Thursday", sfu: SFU })).rejects.toMatchObject({ code: "refused", message: "Only the admin of Thursday sets its call node" });
    await expect(callApi(ctx, "group.call", { group: "Thursday", clear: true })).rejects.toMatchObject({ code: "refused" });
    await expect(callApi(ctx, "group.call", { group: "Crew", sfu: SFU })).rejects.toMatchObject({ code: "refused", message: "Crew is a private group: only a community group has calls through a node" });
    expect(setGroupCall).not.toHaveBeenCalled();
  });

  it("refuses a profile out of the community with why, as rename and picture do, not as one who is not its admin", async () => {
    // Before: "Only the admin of Thursday sets its call node" to a member removed, and to the admin who left it.
    const { ctx, node } = fake();
    for (const [status, statusReason, message] of [
      ["removed", "You were removed from this group", "You were removed from this group"],
      ["left", undefined, "You are not in this group"],
    ] as const) {
      node.getState = () => ({ links: [], groups: [{ ...thursday, isAdmin: false, status, statusReason }, group], settings: {}, transport: {} }) as unknown as EngineState;
      for (const params of [{ sfu: SFU }, { clear: true }]) {
        await expect(callApi(ctx, "group.call", { group: "Thursday", ...params }), status).rejects.toMatchObject({ code: "refused", message });
      }
    }
  });

  it("refuses anything but an https origin in its one spelling before signing, naming the origin when there is one", async () => {
    const { ctx, setGroupCall } = community();
    // A valid https origin of 202 characters, as the hunt typed it.
    const longOrigin = `https://${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.example.com`;
    for (const [sfu, message] of [
      ["http://call.example.com", "\"http://call.example.com\" is not an https origin: a call node is like https://call.example.com"],
      ["wss://call.example.com", "\"wss://call.example.com\" is not an https origin: a call node is like https://call.example.com"],
      ["call.example.com", "\"call.example.com\" is not an https origin: a call node is like https://call.example.com"],
      // Before: told "not an https origin" (no word of the limit), and capitals or :443 of a path, query or trailing /.
      // A word that long is described, not said back (agents#8585).
      [`https://${"a".repeat(200)}.com`, "(a 212-character word) is too long: a call node is an https origin of at most 200 characters"],
      [longOrigin, "(a 202-character word) is too long: a call node is an https origin of at most 200 characters"],
      ["HTTPS://Call.Example.com", "\"HTTPS://Call.Example.com\" is not in its one spelling (lower case, no default port, path, query or trailing /): ghostly group call Thursday --sfu https://call.example.com"],
      ["https://call.example.com:443", "\"https://call.example.com:443\" is not in its one spelling (lower case, no default port, path, query or trailing /): ghostly group call Thursday --sfu https://call.example.com"],
      // A short origin under a long path is told that origin, not the limit.
      [`https://call.example.com/${"p".repeat(200)}`, "(a 225-character word) is not in its one spelling (lower case, no default port, path, query or trailing /): ghostly group call Thursday --sfu https://call.example.com"],
      ["https://call.example.com/sfu", "\"https://call.example.com/sfu\" is not in its one spelling (lower case, no default port, path, query or trailing /): ghostly group call Thursday --sfu https://call.example.com"],
      ["https://call.example.com/", "\"https://call.example.com/\" is not in its one spelling (lower case, no default port, path, query or trailing /): ghostly group call Thursday --sfu https://call.example.com"],
      ["https://Call.Example.com:443", "\"https://Call.Example.com:443\" is not in its one spelling (lower case, no default port, path, query or trailing /): ghostly group call Thursday --sfu https://call.example.com"],
      // A query or a user:password@ (a node's token or credentials) is not said back (agents#8585).
      ["https://call.example.com?x=1", "\"https://call.example.com\" is not in its one spelling (lower case, no default port, path, query or trailing /): ghostly group call Thursday --sfu https://call.example.com"],
      ["https://alice:hunter2@call.example.com", "\"https://call.example.com\" is not in its one spelling (lower case, no default port, path, query or trailing /): ghostly group call Thursday --sfu https://call.example.com"],
    ] as const) await expect(callApi(ctx, "group.call", { group: "Thursday", sfu }), sfu).rejects.toMatchObject({ code: "bad_request", message });
    expect(setGroupCall).not.toHaveBeenCalled();
    // A port that is not the default one is part of the origin.
    await callApi(ctx, "group.call", { group: "Thursday", sfu: "https://call.example.com:8443" });
    expect(setGroupCall).toHaveBeenLastCalledWith({ groupId: "g7", sfu: "https://call.example.com:8443" });
  });

  it("refuses sfu with clear on the socket, as the command line refuses --sfu with --clear, before anything is signed", async () => {
    // Before: `clear` won, the node was cleared and `call: null` came back, exit 0.
    const { ctx, setGroupCall } = community();
    await callApi(ctx, "group.call", { group: "Thursday", sfu: SFU });
    setGroupCall.mockClear();
    await expect(callApi(ctx, "group.call", { group: "Thursday", sfu: SFU, clear: true })).rejects.toMatchObject({ code: "bad_request", message: "clear removes the call node: not with sfu" });
    await expect(callApi(ctx, "group.call", { group: "Thursday", e2ee: false, clear: true })).rejects.toMatchObject({ code: "bad_request", message: "clear removes the call node: not with e2ee" });
    expect(setGroupCall).not.toHaveBeenCalled();
    expect((await show(ctx)).call).toEqual({ sfu: SFU, e2ee: false });
  });

  it("takes --sfu or --clear, one of them, and --e2ee or --no-e2ee with --sfu or alone", () => {
    const command = COMMANDS["group call"];
    const params = (argv: string[]) => { const parsed = parseArgs(argv, command.options ?? {}, idSlot(command)); return command.params!(parsed, positionals(command, parsed.positionals)); };
    expect(params(["Thursday", "--sfu", SFU])).toEqual({ group: "Thursday", sfu: SFU });
    expect(params(["Thursday", "--clear"])).toEqual({ group: "Thursday", clear: true });
    // Every form the usage line takes, `--e2ee` or `--no-e2ee` alone too: before, only --sfu and --clear (agents#6029).
    expect(() => params(["Thursday"])).toThrow("Missing --sfu, --e2ee, --no-e2ee or --clear: ghostly group call <group> --sfu <https origin> [--e2ee | --no-e2ee] | --e2ee | --no-e2ee | --clear");
    expect(() => params(["Thursday", "--sfu", SFU, "--clear"])).toThrow("--clear removes the call node: not with --sfu");
    expect(params(["Thursday", "--sfu", SFU, "--e2ee"])).toEqual({ group: "Thursday", sfu: SFU, e2ee: true });
    expect(params(["Thursday", "--no-e2ee"])).toEqual({ group: "Thursday", e2ee: false });
    expect(() => params(["Thursday", "--clear", "--e2ee"])).toThrow("--clear removes the call node: not with --e2ee or --no-e2ee");
    expect(() => params(["Thursday", "--e2ee", "--no-e2ee"])).toThrow("--e2ee or --no-e2ee, not both");
    // No https origin, or one past the limit, is wrong whatever the profile holds: a usage error before it opens, with
    // the value not repeated. Before: bad_request (exit 1) from the API. Another spelling is left to the API (above).
    const longOrigin = `https://${"a".repeat(200)}.com`;
    for (const sfu of ["not-a-url", "http://call.example.com", "wss://call.example.com", "call.example.com", ""]) {
      expect(() => params(["Thursday", "--sfu", sfu, "--no-e2ee"]), sfu).toThrow(expect.objectContaining({ code: "usage", message: "--sfu takes the call node's https origin, like https://call.example.com" }));
    }
    expect(() => params(["Thursday", "--sfu", longOrigin])).toThrow(expect.objectContaining({ code: "usage", message: "--sfu is too long: a call node is an https origin of at most 200 characters" }));
    for (const sfu of ["https://Call.Example.com:443", "https://call.example.com/", "https://call.example.com:8443"]) expect(params(["Thursday", "--sfu", sfu]), sfu).toEqual({ group: "Thursday", sfu });
  });
});

describe("a picture", () => {
  it("refuses path with clear on the socket, as the command line refuses a <jpeg> with --clear, before the engine is asked", async () => {
    // Before: `clear` won and the picture was removed, exit 0.
    const { ctx, node } = fake();
    const setGroupPicture = vi.fn(async () => undefined), updateSettings = vi.fn(async () => undefined);
    Object.assign(node, { setGroupPicture, updateSettings });
    for (const [method, params] of [["group.picture", { group: "Crew" }], ["profile.picture", {}]] as const) {
      await expect(callApi(ctx, method, { ...params, path: "/tmp/me.jpg", clear: true }), method).rejects.toMatchObject({ code: "bad_request", message: "clear removes the picture: not with path" });
    }
    expect(setGroupPicture).not.toHaveBeenCalled();
    expect(updateSettings).not.toHaveBeenCalled();
  });
});

describe("an invitation not yet joined", () => {
  it("is refused by the admin commands, saying so, never sent to the engine as a group it has not", async () => {
    // Before: rename, picture, link, rotate and invite answered the engine's "Group not found" (exit 1) while `group
    // show` listed the group; remove and admin said "No member" of a roster that had not come yet.
    const invited = (accepted: boolean) => ({ id: "g2", name: "Lab group", createdAt: 1, profile: "mesh", isAdmin: false, canSend: false, lastMessageAt: 0, invited: [], memberLinks: {}, members: [],
      invitation: { linkId: "chat-ana", contact: "anakey", admin: "anakey", members: 2, accepted } }) as unknown as GroupView;
    const { ctx, node } = fake();
    const calls = [["group.rename", { name: "Mine" }], ["group.picture", { clear: true }], ["group.link", {}], ["group.link", { on: false }], ["group.rotate", {}],
      ["group.invite", { chat: "ana" }], ["group.remove", { member: "Ana" }], ["group.admin", { member: "Ana" }], ["group.hub", { member: "Ana" }]] as const;
    for (const [accepted, message] of [
      [false, "You are not in Lab group yet: ghostly group accept 'Lab group' joins it"],
      [true, "You are not in Lab group yet: you accepted its invitation, and its admin has not let you in"],
    ] as const) {
      node.getState = () => ({ links: [], groups: [group, invited(accepted)], settings: {}, transport: {} }) as unknown as EngineState;
      for (const [method, params] of calls) await expect(callApi(ctx, method, { group: "Lab group", ...params }), method).rejects.toMatchObject({ code: "refused", message });
    }
    expect(node.renameGroup).not.toHaveBeenCalled();
    expect(node.rotateGroup).not.toHaveBeenCalled();
    expect(node.removeGroupMember).not.toHaveBeenCalled();
    // A group joined is as before.
    await callApi(ctx, "group.rename", { group: "Crew", name: "Crew 2" });
    expect(node.renameGroup).toHaveBeenCalledWith({ groupId: "g1", name: "Crew 2" });
  });
});

describe("a group not joined yet, said the same by every command", () => {
  // Found in a bug hunt: `group leave` on an invitation answered the engine's "Group not found" of a group `group show`
  // listed; send, react, pin and typing said "You are not in this group (yet)" with no way in; a group joined by its
  // link, which has no name yet, read "You are not in  yet: you accepted its invitation", an invitation nobody sent.
  const invited = { id: "g2", name: "Lab group", createdAt: 1, profile: "mesh", isAdmin: false, canSend: false, lastMessageAt: 0, invited: [], memberLinks: {}, members: [],
    invitation: { linkId: "chat-ana", contact: "anakey", admin: "anakey", members: 2, accepted: false } } as unknown as GroupView;
  const knocking = { ...invited, id: "ZmoZar972sOso_z8IAP0ng", name: "", invitation: { linkId: "l1", contact: "", admin: "anakey", members: 0, accepted: true, viaLink: true, stage: "knocking" } } as unknown as GroupView;
  const unanswered = { ...knocking, invitation: { ...knocking.invitation, stage: "knocked", unanswered: true } } as unknown as GroupView;
  const replaced = { ...knocking, invitation: { ...knocking.invitation, stage: "replaced" } } as unknown as GroupView;
  // Its admin left, forgot it or handed the role on: `group accept` answers "This invitation was taken back", and only
  // `group decline` drops it from `group list`. Before, it was told `ghostly group accept` like a live one.
  const takenBack = { ...invited, invitation: { ...invited.invitation, takenBack: true } } as unknown as GroupView;
  function notIn(held: GroupView) {
    const { ctx, node } = fake();
    node.getState = () => ({ links: [], groups: [group, held], settings: {}, transport: {} }) as unknown as EngineState;
    Object.assign(node, {
      sendGroupMessage: vi.fn(async () => ({ error: "You are not in this group yet" })),
      react: vi.fn(async () => ({ error: "You are not in this group", refused: true })),
      pinMessage: vi.fn(async () => ({ error: "You are not in this group", refused: true })),
      chatView: () => undefined,
      leaveGroup: vi.fn(async () => { throw new Error("Group not found"); }),
    });
    return ctx;
  }

  it("names the way in, or out for leave, all refused", async () => {
    for (const [held, ref, message, out] of [
      [invited, "Lab group", "You are not in Lab group yet: ghostly group accept 'Lab group' joins it", "You are not in Lab group yet: ghostly group decline 'Lab group' turns it down"],
      [knocking, knocking.id, "You are not in this group yet: you opened its link, and no member's app has let you in", `You are not in this group yet: ghostly group decline ${knocking.id} turns it down`],
      [unanswered, unanswered.id, `You are not in this group yet: you opened its link, and nobody let you in (ghostly group accept ${unanswered.id} knocks again)`, `You are not in this group yet: ghostly group decline ${unanswered.id} turns it down`],
      [replaced, replaced.id, `This link to this group was replaced or turned off: ask someone in the group for the current link, then ghostly group join <link>, or ghostly group decline ${replaced.id} drops it`, `You are not in this group yet: ghostly group decline ${replaced.id} turns it down`],
      [takenBack, "Lab group", "Its invitation to Lab group was taken back: ghostly group decline 'Lab group' drops it", "You are not in Lab group yet: ghostly group decline 'Lab group' turns it down"],
    ] as const) {
      const ctx = notIn(held);
      const pinMessage = message.replace(`'${ref}'`, `group:${held.id}`).replace(`accept ${ref}`, `accept group:${held.id}`).replace(`decline ${ref}`, `decline group:${held.id}`);
      await expect(callApi(ctx, "group.send", { group: ref, text: "hi" }), ref).rejects.toMatchObject({ code: "refused", message });
      await expect(callApi(ctx, "group.react", { group: ref, message: "m1", emoji: "👍" }), ref).rejects.toMatchObject({ code: "refused", message });
      await expect(callApi(ctx, "chat.pin", { chat: `group:${held.id}`, message: "m1" }), ref).rejects.toMatchObject({ code: "refused", message: pinMessage });
      await expect(callApi(ctx, "group.typing", { group: ref }), ref).rejects.toMatchObject({ code: "refused", message });
      await expect(callApi(ctx, "group.rotate", { group: ref }), ref).rejects.toMatchObject({ code: "refused", message });
      // Refused before --yes is asked: nothing would be deleted.
      for (const yes of [true, false]) await expect(callApi(ctx, "group.leave", { group: ref, yes }), ref).rejects.toMatchObject({ code: "refused", message: out });
    }
  });

  it("a community knocked at is still left with --yes: its engine forgets the knock", async () => {
    // Only a private group not in yet is refused before the engine: a community's leave forgets a knock and answers
    // left. Refused, it pointed at `group decline`, which for a member knocking back in says to leave it instead.
    const community = { ...knocking, profile: "community" } as unknown as GroupView;
    const ctx = notIn(community);
    const node = (ctx as unknown as { runtime: { server: { node: Record<string, unknown> } } }).runtime.server.node;
    const leaveGroup = vi.fn(async () => ({}));
    Object.assign(node, { leaveGroup });
    // It deletes what the knock kept, so --yes is still asked first.
    await expect(callApi(ctx, "group.leave", { group: community.id }), "no --yes").rejects.toMatchObject({ code: "confirm" });
    expect(leaveGroup).not.toHaveBeenCalled();
    await expect(callApi(ctx, "group.leave", { group: community.id, yes: true })).resolves.toEqual({ left: community.id });
    expect(leaveGroup).toHaveBeenCalledWith({ groupId: community.id });
  });

  it("edit and delete --everyone say it too, not that the message is not there", async () => {
    // Found in a bug hunt: an invitation holds no message, so both answered "No message … in group" (not_found, exit 3),
    // as if the id were mistyped, where send, react and pin named the way in.
    for (const [held, ref, message] of [
      [invited, "Lab group", "You are not in Lab group yet: ghostly group accept 'Lab group' joins it"],
      [knocking, knocking.id, "You are not in this group yet: you opened its link, and no member's app has let you in"],
      [unanswered, unanswered.id, `You are not in this group yet: you opened its link, and nobody let you in (ghostly group accept ${unanswered.id} knocks again)`],
      [replaced, replaced.id, `This link to this group was replaced or turned off: ask someone in the group for the current link, then ghostly group join <link>, or ghostly group decline ${replaced.id} drops it`],
      [takenBack, "Lab group", "Its invitation to Lab group was taken back: ghostly group decline 'Lab group' drops it"],
    ] as const) {
      const ctx = notIn(held);
      const node = (ctx as unknown as { runtime: { server: { node: Record<string, unknown> } } }).runtime.server.node;
      const removeMessage = vi.fn(async () => ({ error: null, e: 1 }));
      Object.assign(node, { getMessage: vi.fn(async () => undefined), editMessage: vi.fn(async () => ({ error: "You are not in this group", refused: true })), removeMessage });
      const deleteMessage = message.replace(`'${ref}'`, `group:${held.id}`).replace(`accept ${ref}`, `accept group:${held.id}`).replace(`decline ${ref}`, `decline group:${held.id}`);
      // Refused (exit 1), as react and pin: it was not_found (exit 3), as if the message were missing.
      await expect(callApi(ctx, "group.edit", { group: ref, message: "m1", text: "fixed" }), ref).rejects.toMatchObject({ code: "refused", message });
      await expect(callApi(ctx, "chat.delete", { chat: `group:${held.id}`, message: "m1", everyone: true }), ref).rejects.toMatchObject({ code: "refused", message: deleteMessage });
      expect(removeMessage).not.toHaveBeenCalled();
    }
  });

  it("an admin alone online is told the command that hands the role on", async () => {
    const { ctx, node } = fake();
    Object.assign(node, { leaveGroup: vi.fn(async () => { throw new Error("You are the admin and nobody else in the group is online to take over. Try again when a member is, or make someone the admin first."); }) });
    await expect(callApi(ctx, "group.leave", { group: "Crew", yes: true })).rejects.toMatchObject({ code: "unavailable",
      message: "You are the admin and nobody else in Crew is online to take over: try again when a member is, or make one the admin first (ghostly group admin Crew <member key>)" });
  });

  describe("a community nobody is connected to", () => {
    // Found in a bug hunt: a one-shot's `group leave` has no edge yet, so a community's leave was always refused with the
    // engine's "Try again in a moment", code `engine`, which no retry could pass; it answers `unavailable` now, a state that changes, as a contact not connected is.
    const NOBODY = "Nobody in the group is connected right now to take your leave. Try again in a moment.";
    // The engine's hand-over refused the same way: before, `group admin` exited 0 with the role gone from this device
    // and its commit reaching nobody until this profile next had an edge.
    const NOBODY_FOR_ADMIN = "Nobody in the group is connected right now to take the hand-over. Try again in a moment.";
    const community = (isAdmin: boolean, connected: number) => ({ ...group, profile: "community", status: "active", isAdmin, community: { hub: false, hubs: 0, connected },
      members: group.members.map((m) => ({ ...m, role: m.me === isAdmin ? "admin" : "member", online: m.me || connected > 0 })) }) as unknown as GroupView;
    function held(view: GroupView, mode: "one-shot" | "daemon", refuse: boolean) {
      const { ctx, node } = fake();
      node.getState = () => ({ links: [], groups: [view], settings: {}, transport: {} }) as unknown as EngineState;
      const engine = { leaveGroup: vi.fn(async () => { if (refuse) throw new Error(NOBODY); return {}; }), forgetGroup: vi.fn(async () => { if (refuse) throw new Error(NOBODY); }),
        makeGroupAdmin: vi.fn(async () => { if (refuse) throw new Error(NOBODY_FOR_ADMIN); }) };
      Object.assign(node, engine);
      return { ctx: { ...ctx, mode } as ApiContext, ...engine };
    }

    it("a leave says it waits for a member online, with the step a one-shot needs, as unavailable", async () => {
      for (const isAdmin of [true, false]) {
        await expect(callApi(held(community(isAdmin, 0), "one-shot", true).ctx, "group.leave", { group: "Crew", yes: true })).rejects.toMatchObject({ code: "unavailable",
          message: "Nobody in Crew is connected to take your leave, and a command without a daemon has no connection yet: keep this profile online (ghostly daemon --detach), then ghostly group leave Crew --yes once a member is (ghostly group show Crew says who is)" });
        await expect(callApi(held(community(isAdmin, 0), "daemon", true).ctx, "group.leave", { group: "Crew", yes: true })).rejects.toMatchObject({ code: "unavailable",
          message: "Nobody in Crew is connected to take your leave: try again when a member is online (ghostly group show Crew says who is)" });
      }
      // The admin's forget is the same leave first, refused the same way.
      await expect(callApi(held(community(true, 0), "daemon", true).ctx, "group.forget", { group: "Crew", yes: true })).rejects.toMatchObject({ code: "unavailable",
        message: "Nobody in Crew is connected to take your leave: try again when a member is online (ghostly group show Crew says who is)" });
    });

    it("a hand-over says it waits for a member online, with the step a one-shot needs, as a leave does", async () => {
      await expect(callApi(held(community(true, 0), "one-shot", true).ctx, "group.admin", { group: "Crew", member: "anakey" })).rejects.toMatchObject({ code: "unavailable",
        message: "Nobody in Crew is connected to take the hand-over, and a command without a daemon has no connection yet: keep this profile online (ghostly daemon --detach), then ghostly group admin Crew anakey once a member is (ghostly group show Crew says who is)" });
      await expect(callApi(held(community(true, 0), "daemon", true).ctx, "group.admin", { group: "Crew", member: "anakey" })).rejects.toMatchObject({ code: "unavailable",
        message: "Nobody in Crew is connected to take the hand-over: try again when a member is online (ghostly group show Crew says who is)" });
      // What a script reads: `{"error": {code, message}}` and exit 1, as the leave's refusal (it was exit 0 and the group).
      const refused = await callApi(held(community(true, 0), "daemon", true).ctx, "group.admin", { group: "Crew", member: "anakey" }).catch((e: CliError) => e);
      expect(refused).toBeInstanceOf(CliError);
      expect((refused as CliError).toJSON()).toEqual({ code: "unavailable", message: "Nobody in Crew is connected to take the hand-over: try again when a member is online (ghostly group show Crew says who is)" });
      expect(EXIT[(refused as CliError).code]).toBe(1);
      // With a member connected the engine hands it on, and the answer is the group as before.
      const ok = held(community(true, 1), "daemon", false);
      await expect(callApi(ok.ctx, "group.admin", { group: "Crew", member: "anakey" })).resolves.toMatchObject({ id: "g1" });
      expect(ok.makeGroupAdmin).toHaveBeenCalledWith({ groupId: "g1", key: "anakey" });
      // Any other refusal keeps the engine's words.
      const other = held(community(true, 1), "daemon", false);
      other.makeGroupAdmin.mockRejectedValueOnce(new Error("Only the admin can do that"));
      await expect(callApi(other.ctx, "group.admin", { group: "Crew", member: "anakey" })).rejects.toThrow(/^Only the admin can do that$/);
    });
  });

  it("a link to a group held here names the CLI's command, not the app's menu", async () => {
    const id = "AbCdEfGhIjKlMnOpQrStUv";
    const link = `https://ghostly.tools/#/join/${encodeGroupEntryLink({ g: id, host: createIdentity().pubKeyZ32 })}`;
    const answer = (error: Error) => ({ getState: () => ({ links: [], groups: [], settings: {}, transport: {} }) as unknown as EngineState, joinGroupByLink: vi.fn(async () => { throw error; }) });
    const ctx = (node: ReturnType<typeof answer>) => ({ runtime: { server: { node }, paths: { name: "default" } }, hub: { onEvent: () => () => {}, onState: () => () => {}, lastSeq: 0, replay: () => [] }, mode: "daemon", version: "test" }) as unknown as ApiContext;
    await expect(callApi(ctx(answer(new Error("You are out of this group and its history is still here. Delete it from this device to join with a link."))), "group.join", { link })).rejects.toMatchObject({ code: "refused",
      message: `You are out of this group and its history is still here: ghostly group forget ${id} --yes deletes it from this device, then join with the link` });
    // The engine says this only of an invitation taken back (a live one goes on with the link), which `group accept`
    // refuses: before, the line offered `ghostly group accept` first.
    await expect(callApi(ctx(answer(new Error("You have an invitation to this group. Answer it first."))), "group.join", { link })).rejects.toMatchObject({ code: "refused",
      message: `Its invitation to this group was taken back: ghostly group decline ${id} drops it, then join with the link` });
  });
});

describe("an invitation that will not go on by itself", () => {
  it("says a link join nobody answered and an invitation taken back, which read as a live invitation", () => {
    const invited = (invitation: Record<string, unknown>) => ({ ...group, status: undefined, isAdmin: false, members: [], canSend: false, entryLink: undefined,
      invitation: { linkId: "l1", contact: "", admin: "anakey", members: 2, accepted: false, ...invitation } }) as unknown as GroupView;
    expect(groupJson(invited({ accepted: true, viaLink: true, stage: "knocked", unanswered: true })).invitation)
      .toEqual({ chat: null, accepted: true, viaLink: true, stage: "knocked", unanswered: true, since: 1,
        note: "You opened its link and nobody let you in: ghostly group accept g1 knocks again, ghostly group decline g1 drops it" });
    expect(groupJson(invited({ accepted: true, viaLink: true, stage: "replaced" })).invitation)
      .toEqual({ chat: null, accepted: true, viaLink: true, stage: "replaced", since: 1,
        note: "This link was replaced or turned off: ask someone in the group for the current link, then ghostly group join <link>; ghostly group decline g1 drops it" });
    // A removed community member knocking to get back in keeps its history on decline (`stops it`, not `drops it`).
    expect(groupJson({ ...invited({ accepted: true, viaLink: true, stage: "replaced" }), status: "removed" } as GroupView).invitation)
      .toEqual({ chat: null, accepted: true, viaLink: true, stage: "replaced", since: 1,
        note: "This link was replaced or turned off: ask someone in the group for the current link, then ghostly group join <link>; ghostly group decline g1 stops it" });
    expect(groupJson({ ...invited({ accepted: true, viaLink: true, stage: "knocked", unanswered: true }), status: "removed" } as GroupView).invitation)
      .toEqual({ chat: null, accepted: true, viaLink: true, stage: "knocked", unanswered: true, since: 1,
        note: "You opened its link and nobody let you in: ghostly group accept g1 knocks again, ghostly group decline g1 stops it" });
    expect(groupJson(invited({ linkId: "chat-ana", takenBack: true })).invitation)
      .toEqual({ chat: "chat-ana", accepted: false, viaLink: false, stage: null, takenBack: true });
    // One still going on is as before, with neither.
    expect(groupJson(invited({ linkId: "chat-ana" })).invitation).toEqual({ chat: "chat-ana", accepted: false, viaLink: false, stage: null });
  });

  // Found in a bug hunt: a link join read `status: "invited"` with no reason, nobody having invited it, and nothing
  // named the way to stop knocking.
  it("a link join's invitation carries a note that says it knocks at the link and how to stop it", () => {
    const knock = (invitation: Record<string, unknown>) => groupJson({ ...group, id: "g9", status: undefined, isAdmin: false, members: [], canSend: false, entryLink: undefined,
      invitation: { linkId: "fhm4bwkoccyq54h5", contact: "", admin: "", members: 0, accepted: true, viaLink: true, since: Date.now(), ...invitation } } as unknown as GroupView);
    // Its `chat` was the engine's id for the knock, which `chat show` does not know.
    expect(knock({ stage: "knocked" })).toMatchObject({ status: "invited", statusReason: null, invitation: { chat: null, viaLink: true, stage: "knocked",
      note: "You opened its link and knock until a member's app lets you in (stage says how far): ghostly group decline g9 stops it" } });
    // A contact's invitation has nothing to add: it is one.
    expect(groupJson({ ...group, status: undefined, invitation: { linkId: "chat-ana", contact: "Ana", admin: "anakey", members: 2, accepted: false } } as unknown as GroupView).invitation).not.toHaveProperty("note");
  });

  // Found in a bug hunt: a join on a replaced link stayed "knocked" for the hour with no word and no start time, where
  // the app says after 2 minutes that the link may have been replaced (GroupChat.tsx `LONG_KNOCK_MS`).
  it("a link join still knocked after 2 minutes says the link may have been replaced, and when the knock started", async () => {
    const t0 = 1_700_000_000_000;
    const invited = (invitation: Record<string, unknown>) => ({ ...group, status: undefined, isAdmin: false, members: [], canSend: false, entryLink: undefined, createdAt: t0 - 5_000,
      invitation: { linkId: "l1", contact: "", admin: "", members: 0, accepted: true, viaLink: true, stage: "knocked", since: t0, ...invitation } }) as unknown as GroupView;
    const stale = "Still no answer after 2 minutes. If the link was replaced or turned off, nobody answers it: ask someone in the group for the current link, then ghostly group join <link>";
    expect(groupJson(invited({}), false, t0 + 119_999).invitation).toEqual({ chat: null, accepted: true, viaLink: true, stage: "knocked", since: t0,
      note: "You opened its link and knock until a member's app lets you in (stage says how far): ghostly group decline g1 stops it" });
    expect(groupJson(invited({}), false, t0 + 120_000).invitation).toEqual({ chat: null, accepted: true, viaLink: true, stage: "knocked", since: t0, note: stale });
    // A private group's knock has no `since`: timed from the group's creation, as the app does.
    expect(groupJson(invited({ since: undefined }), false, t0 + 116_000).invitation).toMatchObject({ since: t0 - 5_000, note: stale });
    // Others waiting with it: a slow door, not a dead link.
    expect(groupJson(invited({ waiting: 2 }), false, t0 + 200_000).invitation).toMatchObject({ note: "Still waiting: the group lets people in a few at a time" });
    expect(groupJson(invited({ othersKnocked: true }), false, t0 + 200_000).invitation).toMatchObject({ note: "Still waiting: the group lets people in a few at a time" });
    // Past knocking, or knocks stopped (`unanswered` says it): no note.
    for (const more of [{ stage: "admitted" }, { stage: "answered" }, { stage: "replaced" }, { unanswered: true }])
      expect(groupJson(invited(more), false, t0 + 200_000).invitation?.note).not.toBe(stale);
    // A contact's invitation knocks nowhere: neither.
    expect(groupJson(invited({ viaLink: false }), false, t0 + 200_000).invitation).not.toHaveProperty("since");
    // group show says it on stderr too, as a person reads it.
    const { ctx, node } = fake();
    node.getState = () => ({ links: [], groups: [{ ...invited({}), invitation: { ...invited({}).invitation!, since: Date.now() - 180_000 } }], settings: {}, transport: {} }) as unknown as EngineState;
    expect(await callApi(ctx, "group.get", { group: group.id })).toMatchObject({ warning: stale });
    // Before the 2 minutes, nothing on stderr.
    node.getState = () => ({ links: [], groups: [{ ...invited({}), invitation: { ...invited({}).invitation!, since: Date.now() - 60_000 } }], settings: {}, transport: {} }) as unknown as EngineState;
    expect(await callApi(ctx, "group.get", { group: group.id })).not.toHaveProperty("warning");
  });
});

describe("a community's member whose signed leave this profile holds", () => {
  // Listed like any member offline: a bot had no way to leave them out of `group admin`, which does not hand them the role.
  it("says leaving: true, and no other member carries the field", () => {
    const view = { ...group, profile: "community", members: group.members.map(m => m.key === "anakey" ? { ...m, online: false, leaving: true } : m) } as unknown as GroupView;
    const members = groupJson(view).members;
    expect(members.find(m => m.key === "anakey")).toEqual({ key: "anakey", name: "Ana", role: "member", me: false, online: false, leaving: true });
    expect(members.filter(m => "leaving" in m).map(m => m.key)).toEqual(["anakey"]);
  });
});

describe("other groups under the same id", () => {
  it("are shown beside the group held, a link hidden unless asked for", () => {
    expect(groupJson(group)).not.toHaveProperty("others");
    const view = { ...group, others: [{ linkId: "chat-zed", contact: "zed-key", name: "Crew", members: 3 }, { link: LINK }] };
    expect(groupJson(view).others).toEqual([{ chat: "chat-zed", name: "Crew", members: 3 }, { link: "<hidden>" }]);
    expect(groupJson(view, true).others).toEqual([{ chat: "chat-zed", name: "Crew", members: 3 }, { link: LINK }]);
  });
});

describe("the entry link is a join secret", () => {
  it("is hidden in show, list and the admin commands unless asked for", async () => {
    const { ctx } = fake();
    expect(groupJson(group, true).link).toBe(LINK);
    expect(groupJson({ ...group, entryLink: undefined }).link).toBeNull();
    for (const [method, params] of [["group.get", {}], ["group.remove", { member: "Ana" }], ["group.rotate", {}], ["group.rename", { name: "Crew 2" }]] as const) {
      const hidden = await callApi(ctx, method, { group: "Crew", ...params });
      expect(JSON.stringify(hidden), method).not.toContain(LINK);
      expect(hidden, method).toMatchObject({ link: "<hidden>" });
      expect(await callApi(ctx, method, { group: "Crew", ...params, showSecret: true }), method).toMatchObject({ link: LINK });
    }
    expect(JSON.stringify(await callApi(ctx, "group.list", {}))).not.toContain(LINK);
    expect(await callApi(ctx, "group.list", { showSecret: true })).toMatchObject({ groups: [{ link: LINK }] });
  });

  it("--show-secret on the commands that print a group", () => {
    const params = (name: string, argv: string[], args: Record<string, string>) => {
      const spec = COMMANDS[name];
      return spec.params!(parseArgs(argv, spec.options ?? {}), args);
    };
    for (const name of ["group show", "group list", "group invite", "group remove", "group admin", "group rotate", "group rename"]) {
      expect(COMMANDS[name].usage, name).toContain("[--show-secret]");
      expect(params(name, ["x", "--show-secret"], { group: "Crew" }), name).toMatchObject({ showSecret: true });
      expect(params(name, ["x"], { group: "Crew" }), name).not.toHaveProperty("showSecret");
    }
  });

  it("is not in the group.created event", async () => {
    const h = new EventHub(join(mkdtempSync(join(tmpdir(), "ghostly-groups-")), "events.jsonl"), () => 1000, "groups-created");
    await h.open();
    const events: GhostlyEvent[] = [];
    h.onEvent((e) => events.push(e));
    h.baseline({ links: [], groups: [], settings: {}, transport: {} } as unknown as EngineState, new Map());
    h.sink.post({ kind: "state", state: { links: [], groups: [group], settings: {}, transport: {} } as unknown as EngineState });
    expect(events.map((e) => e.type)).toEqual(["group.created"]);
    expect(JSON.stringify(events[0])).not.toContain(LINK);
  });
});
