import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { NO_PICTURE_METADATA } from "@ghostly/core";
import { FILE_BYTES_STEP } from "@ghostly/browser/shared/fileBytes";
import type { EngineState, GroupView } from "@ghostly/browser/shared/types";
import { callApi, mentionsFor, type ApiContext } from "../src/api";
import { asCliError } from "../src/errors";
import { fitName, mimeOf, saveName } from "../src/files";
import { findMember, pictureFrom } from "../src/groupAdmin";
import { NodeFileBytes } from "../src/runtime/fileBytes";
import { groupViewOf } from "./support/chatView";
// covers: headless.files, headless.group-admin

const folder = () => mkdtempSync(join(tmpdir(), "ghostly-files-"));
/** A file of three steps whose copy in stops after the first, as in a process killed then: the next read never comes. */
const killedAfterOneStep = (): Blob => {
  const source = new Blob([new Uint8Array(FILE_BYTES_STEP * 3)]);
  let reads = 0;
  return { size: source.size, slice: (start: number, end: number) => (reads++ ? { arrayBuffer: () => new Promise(() => {}) } : source.slice(start, end)) } as unknown as Blob;
};
const fixtures = join(import.meta.dirname, "../../../e2e/support/avatar-fixtures");

describe("the Node file store", () => {
  it("appends in order, reads ranges, truncates, digests what is on disk, owner-only", async () => {
    const root = folder();
    const store = new NodeFileBytes(root);
    await store.append("f1", 0, new Uint8Array([1, 2, 3]));
    await expect(store.append("f1", 5, new Uint8Array([9]))).rejects.toThrow(/Append at 5/);
    await store.append("f1", 3, new Uint8Array([4, 5]));
    await store.flush("f1");
    await store.close("f1");
    expect(await store.size("f1")).toBe(5);
    expect(await store.read("f1", 1, 3)).toEqual(new Uint8Array([2, 3, 4]));
    await store.truncate("f1", 2);
    expect(await store.read("f1", 0, 10)).toEqual(new Uint8Array([1, 2]));
    const staged = await store.stage("f2", new Blob([new Uint8Array([1, 2])]));
    expect(staged).toBe(await store.digest("f1"));
    expect(await (await store.blob("f2", "text/plain"))!.arrayBuffer()).toEqual(new Uint8Array([1, 2]).buffer);
    expect(statSync(join(root, "ghostly", "f2")).mode & 0o777).toBe(0o600);
    expect(statSync(join(root, "ghostly")).mode & 0o777).toBe(0o700);
    await store.removeWhere("f");
    expect(await store.size("f1")).toBeNull();
    expect(await store.room()).toBeGreaterThan(0);
    await expect(store.size("../escape")).rejects.toThrow(/Invalid file id/);
  });

  it("stages a file in one read: its digest is hashed as it is copied, the same as one read from disk", async () => {
    const store = new NodeFileBytes(folder());
    const digest = vi.spyOn(store, "digest");
    // Over two steps and a part, and empty.
    const bytes = new Uint8Array(FILE_BYTES_STEP * 2 + 12_345).map((_, i) => (i * 31) & 0xff);
    const staged = await store.stage("big", new Blob([bytes]));
    const empty = await store.stage("empty", new Blob([]));
    expect(digest).not.toHaveBeenCalled();
    expect(staged).toBe(await store.digest("big"));
    expect(empty).toBe(await store.digest("empty"));
    expect(await store.size("big")).toBe(bytes.length);
    expect(await store.size("empty")).toBe(0);
  });

  it("a copy in that a killed process left unfinished goes at the profile's next open, and nothing else does", async () => {
    const root = join(folder(), "files");
    const killed = new NodeFileBytes(root);
    await killed.stage("whole", new Blob([new Uint8Array(10)]));
    void killed.stage("cut", killedAfterOneStep());
    await vi.waitFor(async () => expect(await killed.size("cut")).toBe(FILE_BYTES_STEP));
    // As the kill would: a handle the GC closed is an uncaught error on newer Node.
    await killed.close("cut");
    await killed.append("received", 0, new Uint8Array([1, 2, 3]));
    await killed.close("received");

    const next = await NodeFileBytes.open(root);
    expect(await next.size("cut")).toBeNull();
    expect(readdirSync(join(`${root}.staging`, "ghostly"))).toEqual([]);
    expect(await next.size("whole")).toBe(10);
    expect(await next.size("received")).toBe(3);
    // A copy in this run is kept, and one that failed leaves no mark either: nothing to drop at the open after.
    await next.stage("cut", new Blob([new Uint8Array(4)]));
    const unreadable = { size: 8, slice: () => ({ arrayBuffer: () => Promise.reject(new Error("EIO")) }) } as unknown as Blob;
    await expect(next.stage("failed", unreadable)).rejects.toThrow("EIO");
    expect(readdirSync(join(`${root}.staging`, "ghostly"))).toEqual([]);
    expect(await (await NodeFileBytes.open(root)).size("cut")).toBe(4);
  });

  it.skipIf(process.getuid?.() === 0)("a copy left behind that cannot be removed keeps its mark for the next start, and the others still go", async () => {
    const root = join(folder(), "files");
    const killed = new NodeFileBytes(root);
    void killed.stage("cut", killedAfterOneStep());
    await vi.waitFor(async () => expect(await killed.size("cut")).toBe(FILE_BYTES_STEP));
    await killed.close("cut");
    writeFileSync(join(root, "ghostly", "kept"), "x");
    // Another profile's copy cut short, and something that is no folder of marks: neither stops the rest.
    mkdirSync(join(root, "other"));
    writeFileSync(join(root, "other", "cut"), "x");
    mkdirSync(join(`${root}.staging`, "other"));
    writeFileSync(join(`${root}.staging`, "other", "cut"), "");
    writeFileSync(join(`${root}.staging`, "stray"), "");
    chmodSync(join(root, "ghostly"), 0o500);
    try {
      const opened = await NodeFileBytes.open(root);
      expect(await opened.size("kept")).toBe(1);
      // Kept, with its mark: the next start tries again.
      expect(await opened.size("cut")).toBe(FILE_BYTES_STEP);
      expect(readdirSync(join(`${root}.staging`, "ghostly"))).toEqual(["cut"]);
      expect(readdirSync(join(root, "other"))).toEqual([]);
      expect(readdirSync(join(`${root}.staging`, "other"))).toEqual([]);
    } finally { chmodSync(join(root, "ghostly"), 0o700); }
  });

  it("fits a name in the 255 bytes a file system takes, keeping its extension", () => {
    expect(fitName("report.pdf")).toBe("report.pdf");
    const cjk = fitName(`${"文".repeat(120)}.txt`);
    expect(Buffer.byteLength(cjk)).toBeLessThanOrEqual(255);
    expect(cjk).toBe(`${"文".repeat(83)}.txt`);
    // Emoji are 4 bytes and never cut in half.
    const emoji = fitName("😀".repeat(100));
    expect(emoji).toBe("😀".repeat(63));
    expect(fitName(`${"é".repeat(200)}.tar`)).toBe(`${"é".repeat(125)}.tar`);
    // A mark goes before the extension, and the stem makes room for it.
    expect(fitName(`${"文".repeat(83)}.txt`, " (2)")).toBe(`${"文".repeat(82)} (2).txt`);
    expect(fitName("report.pdf", " (12)")).toBe("report (12).pdf");
    // A cut that leaves a dot at the end loses it, as Windows would drop it from the name.
    expect(fitName(`${"文".repeat(84)}.${"文".repeat(20)}`)).toBe("文".repeat(84));
  });

  it("saves a file under a name no tool takes for an option: a leading dash gets a _ first", () => {
    expect(saveName("report.pdf")).toBe("report.pdf");
    expect(saveName("a-b--c.txt")).toBe("a-b--c.txt");
    expect(saveName("-rf")).toBe("_-rf");
    expect(saveName("-")).toBe("_-");
    expect(saveName("--checkpoint-action=exec=sh x.sh")).toBe("_--checkpoint-action=exec=sh x.sh");
    // What `sanitizeFileName` takes off the front (spaces, dots, invisible characters, separators) must not uncover one.
    for (const name of [" -x", ".-x", ". .-x", "\u200B-x", "/-x", "\\-x", ":-x", "\n-x"]) expect(saveName(name)).toBe("_-x");
    // The _ counts in the 255 bytes, and the extension stays.
    const long = saveName(`-${"文".repeat(120)}.txt`);
    expect(Buffer.byteLength(long)).toBeLessThanOrEqual(255);
    expect(long).toBe(`_-${"文".repeat(83)}.txt`);
    expect(saveName(`-${"a".repeat(199)}`)).toBe(`_-${"a".repeat(199)}`);
  });

  it("names types by extension, and never trusts a given one blindly", () => {
    expect(mimeOf("a/photo.JPG")).toBe("image/jpeg");
    expect(mimeOf("voice.webm")).toBe("audio/webm");
    expect(mimeOf("thing.bin")).toBe("application/octet-stream");
  });
});

describe("group administration", () => {
  const group = { name: "G", members: [{ key: "me", me: true }, { key: "abcd12", nick: "Ana", me: false }, { key: "abce34", nick: "Bo", me: false }] } as unknown as GroupView;
  it("finds members by key, prefix or name, never itself", () => {
    expect(findMember(group, "ana").key).toBe("abcd12");
    expect(findMember(group, "abce").key).toBe("abce34");
    expect(() => findMember(group, "abc")).toThrow(/more than one/);
    expect(() => findMember(group, "nobody")).toThrow(/No member/);
  });

  // This profile's own key or a prefix of it answered not_found "No member" as if it were not in the group.
  it("says a ref that names this profile itself is you, not that no member is there", () => {
    const own = { name: "Crew", members: [{ key: "595m389h77", me: true }, { key: "abcd12", nick: "Ana", me: false }] } as unknown as GroupView;
    for (const ref of ["595m389h77", "595m"]) {
      expect(() => findMember(own, ref)).toThrow(expect.objectContaining({ code: "bad_request", message: `${JSON.stringify(ref)} is you: name another member of Crew` }));
    }
    // This profile's own name too (its own row has none): "No member" read as if it were not in the group.
    for (const ref of ["Bia", "bia"]) {
      expect(() => findMember(own, ref, " Bia")).toThrow(expect.objectContaining({ code: "bad_request", message: `${JSON.stringify(ref)} is you: name another member of Crew` }));
    }
    expect(() => findMember(own, "Bo", "Bia")).toThrow(expect.objectContaining({ code: "not_found" }));
  });

  it("group admin, hub and remove say that this profile's own name is you", async () => {
    const own = { id: "g1", name: "Dev room", isAdmin: true, members:[{ key: "595m389h77", me: true }, { key: "abcd12", nick: "Ana", me: false }] } as unknown as GroupView;
    const node = { getState: () => ({ links: [], groups: [own], settings: { nick: "Bia" }, transport: {} }) as unknown as EngineState, groupView: groupViewOf, getSettings: () => ({ nick: "Bia" }), makeGroupAdmin: vi.fn(), setGroupHub: vi.fn(), removeGroupMember: vi.fn() };
    const ctx = { runtime: { server: { node }, paths: { name: "default" } }, hub: { onEvent: () => () => {}, onState: () => () => {}, lastSeq: 0, replay: () => [] }, mode: "daemon", version: "test" } as unknown as ApiContext;
    for (const method of ["group.admin", "group.hub", "group.remove"]) {
      await expect(callApi(ctx, method, { group: "Dev room", member: "Bia" })).rejects.toMatchObject({ code: "bad_request", message: '"Bia" is you: name another member of Dev room' });
    }
    expect(node.makeGroupAdmin).not.toHaveBeenCalled();
  });

  // Two members who call themselves "Bia": remove and admin answered only `"Bia" names more than one member`, with no
  // key and no next step, where a chat or a group of one name lists its ids in `details.matches`.
  it("group remove, admin and hub name each member a ref names, with its key, and where the keys are listed", async () => {
    const one = "bwczjndx1xgfd7rqp8m5t3hsk4yzoeiaw6ncb9ruj1xgfd7rqp8o", two = "ps3z8pur1xgfd7rqp8m5t3hsk4yzoeiaw6ncb9ruj1xgfd7rqp8o";
    const tea = { id: "g1", name: "Tea", isAdmin: true, members: [{ key: "595m389h77", me: true }, { key: one, nick: "Bia", me: false }, { key: two, nick: " Bia ", me: false }, { key: "zz9", me: false }] } as unknown as GroupView;
    const node = { getState: () => ({ links: [], groups: [tea], settings: { nick: "Ana" }, transport: {} }) as unknown as EngineState, groupView: groupViewOf, getSettings: () => ({ nick: "Ana" }), makeGroupAdmin: vi.fn(), setGroupHub: vi.fn(), removeGroupMember: vi.fn() };
    const ctx = { runtime: { server: { node }, paths: { name: "default" } }, hub: { onEvent: () => () => {}, onState: () => () => {}, lastSeq: 0, replay: () => [] }, mode: "daemon", version: "test" } as unknown as ApiContext;
    const both = {
      code: "bad_request",
      message: '"Bia" names more than one member of Tea: Bia (bwczjndx…), Bia (ps3z8pur…). Use its key (ghostly group show Tea)',
      details: { matches: [{ key: one, name: "Bia" }, { key: two, name: "Bia" }] },
    };
    for (const method of ["group.remove", "group.admin", "group.hub"]) {
      await expect(callApi(ctx, method, { group: "Tea", member: "bia", ...(method === "group.hub" ? { role: "pin" } : {}) }), method).rejects.toMatchObject({ ...both, message: both.message.replace('"Bia"', '"bia"') });
    }
    expect(node.removeGroupMember).not.toHaveBeenCalled();
    expect(node.makeGroupAdmin).not.toHaveBeenCalled();
    // A key prefix the words give is the way out.
    await callApi(ctx, "group.admin", { group: "Tea", member: "ps3z8pur" });
    expect(node.makeGroupAdmin).toHaveBeenCalledWith({ groupId: "g1", key: two });
    // A member with no name is named so; past five, the words count the rest (`details.matches` has them all).
    const many = { ...tea, members: [tea.members[0], ...Array.from({ length: 7 }, (_, i) => ({ key: `k${i}abcdefgh`, me: false }))] } as unknown as GroupView;
    let error: unknown;
    try { findMember(many, "k", undefined, false, "Tea"); } catch (caught) { error = caught; }
    expect(error).toMatchObject({ code: "bad_request", message: '"k" names more than one member of Tea: no name (k0abcdef…), no name (k1abcdef…), no name (k2abcdef…), no name (k3abcdef…), no name (k4abcdef…) and 2 more. Use its key (ghostly group show Tea)' });
    expect((error as { details: { matches: unknown[] } }).details.matches).toHaveLength(7);
  });

  // `No member "Zed" in Tea` named nowhere to look, where `No group "x" (ghostly group list)` does.
  it("says where the members are listed when no member answers to a ref", async () => {
    const tea = { id: "g1", name: "Tea", members: [{ key: "595m389h77", me: true }, { key: "abcd12", nick: "Bia", me: false }] } as unknown as GroupView;
    expect(() => findMember(tea, "Zed", "Ana", false, "Tea")).toThrow(expect.objectContaining({ code: "not_found", message: 'No member "Zed" in Tea (ghostly group show Tea)' }));
    // The group as typed goes quoted when a shell would split it; one no quoting survives, and no ref at all, by its id.
    const spaced = { ...tea, name: "Tea room" } as unknown as GroupView;
    expect(() => findMember(spaced, "Zed", undefined, false, "Tea room")).toThrow(expect.objectContaining({ message: `No member "Zed" in Tea room (ghostly group show 'Tea room')` }));
    expect(() => findMember(spaced, "Zed", undefined, false, "Bia's tea")).toThrow(expect.objectContaining({ message: 'No member "Zed" in Tea room (ghostly group show g1)' }));
    expect(() => findMember(spaced, "Zed")).toThrow(expect.objectContaining({ message: 'No member "Zed" in Tea room (ghostly group show g1)' }));
  });

  // Group names are the inviter's, so two joined groups can share one. The hint said `ghostly group show Tea` for the
  // group named by its id, and pasting it answered `"Tea" names more than one group: use its id`.
  it("a member refusal in one of two groups of one name names the group as the command did, not by that name", async () => {
    const one = "bwczjndx1xgfd7rqp8m5t3hsk4yzoeiaw6ncb9ruj1xgfd7rqp8o", two = "ps3z8pur1xgfd7rqp8m5t3hsk4yzoeiaw6ncb9ruj1xgfd7rqp8o";
    const first = { id: "g1", name: "Tea", members: [{ key: "595m389h77", me: true }, { key: "abcd12", nick: "Bo", me: false }] } as unknown as GroupView;
    const second = { id: "g2", name: "Tea", isAdmin: true, members:[{ key: "595m389h77", me: true }, { key: one, nick: "Bia", me: false }, { key: two, nick: "Bia", me: false }] } as unknown as GroupView;
    const node = {
      getState: () => ({ links: [], groups: [first, second], settings: { nick: "Ana" }, transport: {} }) as unknown as EngineState, groupView: groupViewOf,
      getSettings: () => ({ nick: "Ana" }), makeGroupAdmin: vi.fn(), setGroupHub: vi.fn(), removeGroupMember: vi.fn(), sendGroupMessage: vi.fn(), editMessage: vi.fn(), getMessage: vi.fn(),
    };
    const ctx = { runtime: { server: { node }, paths: { name: "default" } }, hub: { onEvent: () => () => {}, onState: () => () => {}, lastSeq: 0, replay: () => [] }, mode: "daemon", version: "test" } as unknown as ApiContext;
    // The name itself names both groups: that is the refusal the old hint led to.
    await expect(callApi(ctx, "group.get", { group: "Tea" })).rejects.toMatchObject({ message: expect.stringMatching(/"Tea" names more than one group/) });
    const both = '"bia" names more than one member of Tea: Bia (bwczjndx…), Bia (ps3z8pur…). Use its key (ghostly group show g2)';
    for (const method of ["group.remove", "group.admin", "group.hub"]) {
      const extra = method === "group.hub" ? { role: "pin" } : {};
      await expect(callApi(ctx, method, { group: "g2", member: "bia", ...extra }), method).rejects.toMatchObject({ code: "bad_request", message: both });
      await expect(callApi(ctx, method, { group: "g2", member: "Zed", ...extra }), method).rejects.toMatchObject({ code: "not_found", message: 'No member "Zed" in Tea (ghostly group show g2)' });
    }
    for (const method of ["group.send", "group.edit"]) {
      await expect(callApi(ctx, method, { group: "g2", message: "m1", text: "hi @bia", mentions: ["bia"] }), method).rejects.toMatchObject({ code: "bad_request", message: both });
      await expect(callApi(ctx, method, { group: "g2", message: "m1", text: "hi @Zed", mentions: ["Zed"] }), method).rejects.toMatchObject({ code: "not_found", message: 'No member "Zed" in Tea (ghostly group show g2)' });
    }
    // The hint it gives works: the group as typed is that one group.
    await expect(callApi(ctx, "group.get", { group: "g2" })).resolves.toMatchObject({ id: "g2" });
    expect(node.removeGroupMember).not.toHaveBeenCalled();
    expect(node.makeGroupAdmin).not.toHaveBeenCalled();
    expect(node.setGroupHub).not.toHaveBeenCalled();
    expect(node.sendGroupMessage).not.toHaveBeenCalled();
    expect(node.editMessage).not.toHaveBeenCalled();
  });

  // `--mention Bia` with two members of that name answered only `"Bia" names more than one member`, with no key and
  // no next step, as group remove and admin did.
  it("a mention of a name two members share names both with their keys", () => {
    const one = "bwczjndx1xgfd7rqp8m5t3hsk4yzoeiaw6ncb9ruj1xgfd7rqp8o", two = "ps3z8pur1xgfd7rqp8m5t3hsk4yzoeiaw6ncb9ruj1xgfd7rqp8o";
    const tea = { id: "g1", name: "Tea", members: [{ key: "595m389h77", me: true }, { key: one, nick: "Bia", me: false }, { key: two, nick: "Bia", me: false }] } as unknown as GroupView;
    expect(() => mentionsFor("hi @Bia", ["Bia"], tea, () => "Ana", "Tea")).toThrow(expect.objectContaining({
      code: "bad_request",
      message: '"Bia" names more than one member of Tea: Bia (bwczjndx…), Bia (ps3z8pur…). Use its key (ghostly group show Tea)',
      details: { matches: [{ key: one, name: "Bia" }, { key: two, name: "Bia" }] },
    }));
    // The key prefix it gives is the way out.
    expect(mentionsFor("hi @Bia", ["ps3z8pur"], tea)).toEqual([{ k: two, o: 3, l: 4 }]);
    expect(() => mentionsFor("@Zed", ["Zed"], tea, undefined, "Tea")).toThrow(expect.objectContaining({ code: "not_found", message: 'No member "Zed" in Tea (ghostly group show Tea)' }));
  });

  // `group send Tea hi --mention Ana`, Ana being this profile's own name: `not_found` "No member", where `group remove
  // Tea Ana` says it is you (and a prefix of its own key said so for the mention too).
  it("group send and edit say that a mention of this profile's own name is you, and where the members are listed", async () => {
    const crew = { id: "g1", name: "Crew", members: [{ key: "595m389h77", me: true }, { key: "abcd12", nick: "Bo", me: false }] } as unknown as GroupView;
    const node = { getState: () => ({ links: [], groups: [crew], settings: { nick: "Ana" }, transport: {} }) as unknown as EngineState, groupView: groupViewOf, getSettings: () => ({ nick: "Ana" }), sendGroupMessage: vi.fn(), editMessage: vi.fn(), getMessage: vi.fn() };
    const ctx = { runtime: { server: { node }, paths: { name: "default" } }, hub: { onEvent: () => () => {}, onState: () => () => {}, lastSeq: 0, replay: () => [] }, mode: "daemon", version: "test" } as unknown as ApiContext;
    for (const method of ["group.send", "group.edit"]) {
      await expect(callApi(ctx, method, { group: "Crew", message: "m1", text: "hi @Ana", mentions: ["ana"] }), method).rejects.toMatchObject({ code: "bad_request", message: '"ana" is you: name another member of Crew' });
      await expect(callApi(ctx, method, { group: "Crew", message: "m1", text: "hi @Zed", mentions: ["Zed"] }), method).rejects.toMatchObject({ code: "not_found", message: 'No member "Zed" in Crew (ghostly group show Crew)' });
    }
    expect(node.sendGroupMessage).not.toHaveBeenCalled();
    expect(node.editMessage).not.toHaveBeenCalled();
  });

  // A member chooses its own name: a member of a community calling itself "Bob" while the real Bob is away (or named
  // otherwise in the roster) took `group admin Crew Bob`, a grant, as `group invite` refuses a contact's own name.
  it("group admin and hub --pin take a member by key, never by the name it gave itself", async () => {
    const KEY = "ybndrfg8ejkmcpqxot1uwisza345h769ybndrfg8ejkmcpqxot1o";
    const crew = { id: "g1", name: "Crew", isAdmin: true, members: [{ key: "595m389h77", me: true }, { key: KEY, nick: "Bob", me: false }] } as unknown as GroupView;
    const node = { getState: () => ({ links: [], groups: [crew], settings: {}, transport: {} }) as unknown as EngineState, groupView: groupViewOf, getSettings: () => ({}), makeGroupAdmin: vi.fn(), setGroupHub: vi.fn(), removeGroupMember: vi.fn() };
    const ctx = { runtime: { server: { node }, paths: { name: "default" } }, hub: { onEvent: () => () => {}, onState: () => () => {}, lastSeq: 0, replay: () => [] }, mode: "daemon", version: "test" } as unknown as ApiContext;
    for (const [method, extra] of [["group.admin", {}], ["group.hub", { role: "pin" }]] as const) {
      await expect(callApi(ctx, method, { group: "Crew", member: "bob", ...extra })).rejects.toMatchObject({ code: "bad_request", message: expect.stringMatching(/only by the name it gave itself/), details: { member: KEY, name: "Bob" } });
    }
    expect(node.makeGroupAdmin).not.toHaveBeenCalled();
    expect(node.setGroupHub).not.toHaveBeenCalled();
    await callApi(ctx, "group.admin", { group: "Crew", member: KEY });
    expect(node.makeGroupAdmin).toHaveBeenCalledWith({ groupId: "g1", key: KEY });
    await callApi(ctx, "group.hub", { group: "Crew", member: KEY.slice(0, 8), role: "pin" });
    expect(node.setGroupHub).toHaveBeenCalledWith({ groupId: "g1", key: KEY, role: "pin" });
    // Neither grants anything: a name still names the member.
    await callApi(ctx, "group.hub", { group: "Crew", member: "Bob", role: "exclude" });
    await callApi(ctx, "group.remove", { group: "Crew", member: "Bob" });
    expect(node.removeGroupMember).toHaveBeenCalledWith({ groupId: "g1", key: KEY });
  });

  // An empty role (an unset variable in a script) was read as left out, so `role: ""` cleared the member's pin or
  // exclusion (role null) and answered ok. Given empty it is refused; left out it is still auto.
  it("group.hub refuses an empty role, and a role left out is still auto", async () => {
    const KEY = "ybndrfg8ejkmcpqxot1uwisza345h769ybndrfg8ejkmcpqxot1o";
    const crew = { id: "g1", name: "Crew", isAdmin: true, members: [{ key: "595m389h77", me: true }, { key: KEY, nick: "Bob", me: false }] } as unknown as GroupView;
    const node = { getState: () => ({ links: [], groups: [crew], settings: {}, transport: {} }) as unknown as EngineState, groupView: groupViewOf, getSettings: () => ({}), setGroupHub: vi.fn() };
    const ctx = { runtime: { server: { node }, paths: { name: "default" } }, hub: { onEvent: () => () => {}, onState: () => () => {}, lastSeq: 0, replay: () => [] }, mode: "daemon", version: "test" } as unknown as ApiContext;
    for (const role of ["", "PIN", "none"]) {
      await expect(callApi(ctx, "group.hub", { group: "Crew", member: KEY, role }), JSON.stringify(role)).rejects.toMatchObject({ code: "bad_request", message: "role must be one of pin, exclude, auto" });
    }
    expect(node.setGroupHub).not.toHaveBeenCalled();
    for (const [role, sent] of [["pin", "pin"], ["exclude", "exclude"], ["auto", null]] as const) {
      await callApi(ctx, "group.hub", { group: "Crew", member: KEY, role });
      expect(node.setGroupHub).toHaveBeenLastCalledWith({ groupId: "g1", key: KEY, role: sent });
    }
    node.setGroupHub.mockClear();
    await callApi(ctx, "group.hub", { group: "Crew", member: KEY });
    expect(node.setGroupHub).toHaveBeenCalledWith({ groupId: "g1", key: KEY, role: null });
  });

  // A community member whose signed leave the admin holds (no hub committed it yet) is still listed, and the engine
  // refuses to make it the admin: that refusal came out as `engine`, read by a bot as the engine failing.
  it("group admin to a member who has left answers refused, naming the member", async () => {
    const KEY = "ybndrfg8ejkmcpqxot1uwisza345h769ybndrfg8ejkmcpqxot1o";
    const crew = { id: "g1", name: "Crew", isAdmin: true, members: [{ key: "595m389h77", me: true }, { key: KEY, nick: "Bob", me: false }] } as unknown as GroupView;
    const left = new Error("This member has left the group. Make someone else the admin.");
    const node = { getState: () => ({ links: [], groups: [crew], settings: {}, transport: {} }) as unknown as EngineState, groupView: groupViewOf, getSettings: () => ({}), makeGroupAdmin: vi.fn(async () => { throw left; }) };
    const ctx = { runtime: { server: { node }, paths: { name: "default" } }, hub: { onEvent: () => () => {}, onState: () => () => {}, lastSeq: 0, replay: () => [] }, mode: "daemon", version: "test" } as unknown as ApiContext;
    await expect(callApi(ctx, "group.admin", { group: "Crew", member: KEY })).rejects.toMatchObject({
      code: "refused", message: "Bob (ybndrfg8…) has left Crew: make someone else the admin (ghostly group show Crew)", details: { member: KEY },
    });
    // The engine's own words, by any other way in (`ghostly engine makeGroupAdmin`), are a refusal too.
    expect(asCliError(left)).toMatchObject({ code: "refused", message: left.message });
    // The words are the engine's: a change there must fail here, not turn this back into `engine` unseen.
    expect(readFileSync(resolve(import.meta.dirname, "../../core/src/groupCommunity.ts"), "utf8")).toContain(`throw new Error(${JSON.stringify(left.message)})`);
  });

  it("a member's whole key is that member, whatever another member calls itself", () => {
    const KEY = "ybndrfg8ejkmcpqxot1uwisza345h769ybndrfg8ejkmcpqxot1o", OTHER = "o".repeat(52);
    const named = { name: "G", members: [{ key: "me", me: true }, { key: KEY, nick: "Bob", me: false }, { key: OTHER, nick: KEY, me: false }] } as unknown as GroupView;
    expect(findMember(named, KEY).key).toBe(KEY);
    expect(findMember(named, OTHER).key).toBe(OTHER);
    // A key with a line break, a space, an invisible character or capitals left on it is still that key; one no other
    // member has is no member, never the one calling itself that.
    const alone = { ...named, members: named.members.filter((m) => m.key !== KEY) } as GroupView;
    for (const ref of [`${KEY}\n`, ` ${KEY}`, `${KEY}${String.fromCodePoint(0x200b)}`, KEY.toUpperCase()]) {
      expect(findMember(named, ref).key).toBe(KEY);
      expect(() => findMember(alone, ref)).toThrow(expect.objectContaining({ code: "not_found" }));
    }
    expect(() => findMember(alone, KEY)).toThrow(expect.objectContaining({ code: "not_found" }));
    // A prefix and a name still stand side by side: two members is an error, never a guess.
    const prefixed = { name: "G", members: [{ key: "anaq77", nick: "Bo", me: false }, { key: "zzzz11", nick: "Ana", me: false }] } as unknown as GroupView;
    expect(() => findMember(prefixed, "ana")).toThrow(/more than one/);
  });

  it("takes a picture only as a JPEG within the bounds a contact checks", async () => {
    expect(await pictureFrom(join(fixtures, "avatar.jpg"))).toMatch(/^data:image\/jpeg;base64,\/9j/);
    await expect(pictureFrom(join(fixtures, "avatar.png"))).rejects.toMatchObject({ code: "bad_request" });
    await expect(pictureFrom(join(fixtures, "nothing.jpg"))).rejects.toMatchObject({ code: "not_found" });
  });

  it("says a picture that is not a JPEG is not one, and asks to resize only a JPEG past the bounds", async () => {
    const png = await pictureFrom(join(fixtures, "avatar.png")).catch((error: Error) => error.message);
    expect(png).toContain("avatar.png is not a JPEG: convert it to a JPEG of at most 512×512 px");
    expect(png).not.toContain("resize");
    const segment = (marker: number, body: number[]) => [0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 0xff, ...body];
    // 600×600: a JPEG, past the bounds.
    const big = Buffer.from([0xff, 0xd8, ...segment(0xdb, [0, ...new Array(64).fill(1)]), ...segment(0xc0, [8, 2, 88, 2, 88, 1, 1, 0x11, 0]),
      ...segment(0xc4, [0, ...new Array(16).fill(0)]), ...segment(0xda, [1, 1, 0, 0, 63, 0]), 0x12, 0x34, 0xff, 0xd9]);
    const dir = folder();
    writeFileSync(join(dir, "big.jpg"), big);
    await expect(pictureFrom(join(dir, "big.jpg"))).rejects.toMatchObject({ code: "bad_request", message: expect.stringContaining("resize it first") });
  });

  it("takes a picture without the details saved in it, and refuses one they cannot be removed from", async () => {
    const SECRET = "GHOSTLY-SECRET-GPS 52.37N 4.89E";
    const ascii = (value: string) => [...value].map((c) => c.charCodeAt(0));
    const segment = (marker: number, body: number[]) => [0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 0xff, ...body];
    const jpegWith = (secret?: string) => Buffer.from([0xff, 0xd8,
      ...(secret ? segment(0xe1, [...ascii("Exif\0\0"), 0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 0, 0, 0, 0, 0, ...ascii(secret)]) : []),
      ...segment(0xdb, [0, ...new Array(64).fill(1)]), ...segment(0xc0, [8, 0, 128, 0, 128, 1, 1, 0x11, 0]),
      ...segment(0xc4, [0, ...new Array(16).fill(0)]), ...segment(0xda, [1, 1, 0, 0, 63, 0]), 0x12, 0x34, 0xff, 0xd9]);
    const dir = folder();
    writeFileSync(join(dir, "photo.jpg"), jpegWith(SECRET));
    const url = await pictureFrom(join(dir, "photo.jpg"));
    expect(Buffer.from(url.slice(url.indexOf(",") + 1), "base64")).toEqual(jpegWith());
    writeFileSync(join(dir, "cut.jpg"), jpegWith(SECRET).subarray(0, -2));
    await expect(pictureFrom(join(dir, "cut.jpg"))).rejects.toMatchObject({ code: "refused", message: NO_PICTURE_METADATA });
  });
});
