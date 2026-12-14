import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { APP_RANGES_CAPABILITY, type AppRangeTask, type GhostLink } from "@ghostly/core";
import { Apps } from "../src/engine/apps";
import type { EngineEvent } from "../src/shared/rpc";
import { appsChat } from "./helpers/appsChat";
// covers: apps.ranges.wire

/**
 * The read lane in the engine (`app-ranges/1`, WISP 1200 § A read lane to the contact): a page serves one of its app's
 * linked files and answers each range the contact's app asks (`app-range` events, `appRangeAnswer`); and reads what the
 * contact's app serves (`appRemoteRead`).
 */

vi.mock("../src/shared/features", async (actual) => ({ ...await actual<typeof import("../src/shared/features")>(), APPS_ENABLED: false }));

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const step of cleanup.splice(0).reverse()) await step(); });

const FILM = Uint8Array.from({ length: 300_000 }, (_, i) => (i * 13 + 1) & 0xff);
const settled = async <T>(promise: Promise<T>) => promise.then(value => ({ value }), (error: Error) => ({ error: error.message }));

async function setup() {
  let contactLink: GhostLink | null = null;
  const chat = await appsChat(cleanup, {
    apps: true,
    contact: {
      appRangesSupport: true,
      // The contact serves FILM under "film" and nothing else.
      events: { onAppRangeTask: (task: AppRangeTask) => {
        if (task.file !== "film") return contactLink!.failAppRange(task, "gone");
        void contactLink!.sendAppRange(task, FILM.subarray(task.offset, task.offset + task.length), FILM.length);
      } },
    },
  });
  contactLink = chat.contact;
  const { call, contact, id, ref, app } = chat;
  await vi.waitFor(() => expect(contact.supportsAppRanges).toBe(true));
  await call("appOpen", { linkId: id, ref, version: "1.0.0" });
  contact.openApp(app, "1.0.0");
  await vi.waitFor(() => expect(chat.appEvents()).toHaveLength(1));
  const ranges = () => chat.events.filter((e): e is Extract<EngineEvent, { kind: "app-range" }> => e.kind === "app-range");
  return { ...chat, ranges };
}

describe("the read lane in the engine", () => {
  it("offers app-ranges/1 beside apps/1 where apps run", async () => {
    const { contact } = await setup();
    expect(contact.sessionOffers.peer).toContain(APP_RANGES_CAPABILITY);
  });

  it("a page reads a range of what the contact's app serves, and learns the file's size", async () => {
    const { call, contact, id, ref, app } = await setup();
    const served = contact.serveAppFile(app, "film") as { serve: string };
    const read = await call("appRemoteRead", { linkId: id, ref, serve: served.serve, offset: 50_000, length: 200_000 }) as { bytes: Uint8Array; size: number };
    expect(read.size).toBe(FILM.length);
    expect(read.bytes).toEqual(FILM.subarray(50_000, 250_000));
    expect(await call("appRemoteRead", { linkId: id, ref, serve: (contact.serveAppFile(app, "other") as { serve: string }).serve, offset: 0, length: 1 })).toEqual({ error: "gone" });
    expect(await call("appRemoteRead", { linkId: id, ref, serve: "not-a-serve-id", offset: 0, length: 1 })).toEqual({ error: "not-served" });
    expect(await call("appRemoteRead", { linkId: id, ref, serve: served.serve.replace(/^./, c => c === "A" ? "B" : "A"), offset: 0, length: 1 })).toEqual({ error: "not-served" });
    expect(await settled(call("appRemoteRead", { linkId: id, ref, serve: served.serve, offset: 0, length: 1024 * 1024 + 1 }))).toEqual({ error: "Not a range" });
  });

  it("a page serves one of its files: each range the contact asks comes to the pages, and the answer goes back", async () => {
    const { call, contact, id, ref, app, ranges } = await setup();
    const served = await call("appServe", { linkId: id, ref, file: "LinkIdOfAFilm000000000" }) as { serve: string };
    expect(served.serve).toMatch(/^[A-Za-z0-9_-]{22}$/);
    const reading = contact.readAppRange(app, served.serve, 1_000, 40_000);
    await vi.waitFor(() => expect(ranges()).toHaveLength(1));
    const [{ linkId, range }] = ranges();
    expect(linkId).toBe(id);
    expect(range).toEqual({ app, request: range.request, serve: served.serve, file: "LinkIdOfAFilm000000000", offset: 1_000, length: 40_000 });
    await call("appRangeAnswer", { linkId: id, app, request: range.request, bytes: FILM.subarray(1_000, 41_000), size: FILM.length });
    expect(await reading).toEqual({ bytes: FILM.subarray(1_000, 41_000), size: FILM.length });
    // A file that changed under the link says so; an answer for a request nobody waits on is dropped.
    const changed = contact.readAppRange(app, served.serve, 0, 1);
    await vi.waitFor(() => expect(ranges()).toHaveLength(2));
    await call("appRangeAnswer", { linkId: id, app, request: ranges()[1].range.request, error: "changed" });
    expect(await settled(changed)).toEqual({ error: "changed" });
    await call("appRangeAnswer", { linkId: id, app, request: ranges()[1].range.request, bytes: FILM.subarray(0, 1), size: FILM.length });
    // Unserved: the contact's next read is refused.
    await call("appUnserve", { linkId: id, serve: served.serve });
    expect(await settled(contact.readAppRange(app, served.serve, 0, 1))).toEqual({ error: "not-served" });
  });

  // Each serve kept a serve of its own until unserve or close: an app that served on each play grew the engine by one
  // a call (144 000 in an hour at 40 a second, 58 MiB).
  it("a page that serves the same file again and again holds one serve: the last id reads, and the app's close ends it", async () => {
    const { call, contact, server, id, ref, app, ranges } = await setup();
    const link = () => (server.node as unknown as { links: Map<string, { link?: GhostLink }> }).links.get(id)!.link!;
    const ids = new Set<string>();
    for (let i = 0; i < 1_000; i++) ids.add((await call("appServe", { linkId: id, ref, file: "LinkIdOfAFilm000000000" }) as { serve: string }).serve);
    expect(ids.size).toBe(1);
    expect(link().appServes(app)).toHaveLength(1);
    const [serve] = ids;
    const reading = contact.readAppRange(app, serve!, 0, 100);
    await vi.waitFor(() => expect(ranges()).toHaveLength(1));
    await call("appRangeAnswer", { linkId: id, app, request: ranges()[0].range.request, bytes: FILM.subarray(0, 100), size: FILM.length });
    expect(await reading).toEqual({ bytes: FILM.subarray(0, 100), size: FILM.length });
    await call("appClose", { linkId: id, ref });
    expect(link().appServes(app)).toEqual([]);
  });

  it("a request number the contact cancelled and asks again gets the bytes of its new ask, not the answer to the first", async () => {
    const { call, contact, id, ref, app, ranges } = await setup();
    const first = await call("appServe", { linkId: id, ref, file: "LinkIdOfAFilm000000000" }) as { serve: string };
    const second = await call("appServe", { linkId: id, ref, file: "LinkIdOfASong000000000" }) as { serve: string };
    // What reaches the contact's side for its request 9, as another client of the wire would ask it.
    const lane = (contact as unknown as { appRanges: { receiveData(...args: unknown[]): void; receiveAnswer(frame: unknown): void } }).appRanges;
    const data = vi.spyOn(lane, "receiveData"), answers = vi.spyOn(lane, "receiveAnswer");
    const raw = (frame: object) => (contact as unknown as { channel: { send(data: string): void } }).channel.send(JSON.stringify(frame));
    raw({ t: "ar-get", a: app, s: first.serve, r: 9, o: 0, n: 4 });
    await vi.waitFor(() => expect(ranges()).toHaveLength(1));
    // Cancelled, its number frees (WISP 1200), and the contact asks under it again, of the other file.
    raw({ t: "ar-cancel", a: app, r: 9 });
    raw({ t: "ar-get", a: app, s: second.serve, r: 9, o: 100, n: 4 });
    await vi.waitFor(() => expect(ranges()).toHaveLength(2));
    const [a, b] = ranges().map(event => event.range);
    expect([a.file, b.file]).toEqual(["LinkIdOfAFilm000000000", "LinkIdOfASong000000000"]);
    // The page answers each ask as it heard it: the film's first, then the song's.
    await call("appRangeAnswer", { linkId: id, app, request: a.request, bytes: Uint8Array.of(1, 1, 1, 1), size: 1_000 });
    await call("appRangeAnswer", { linkId: id, app, request: b.request, bytes: Uint8Array.of(2, 2, 2, 2), size: 2_000 });
    await vi.waitFor(() => expect(answers).toHaveBeenCalledTimes(1));
    expect(answers.mock.calls[0]![0]).toMatchObject({ t: "ar-end", r: 9, z: 2_000 });
    expect(data.mock.calls.map(([, request, offset, bytes]) => [request, offset, [...bytes as Uint8Array]])).toEqual([[9, 100, [2, 2, 2, 2]]]);
    // The cancelled ask, answered late, gave its place back: the app takes 4 asks in flight again, none `busy`.
    for (let r = 10; r < 14; r++) raw({ t: "ar-get", a: app, s: first.serve, r, o: 0, n: 1 });
    await vi.waitFor(() => expect(ranges()).toHaveLength(6));
    expect(answers).toHaveBeenCalledTimes(1);
  });

  // agents#1698: after the session's serves and requests ended (a reset), the contact numbers from 0 again. A page's late
  // answer to the earlier session's ask must not go out as the new one's, and an ask no page ever answers must not stay
  // in the engine's table for good.
  it("an ask of a session that ended: its late answer sends nothing, the new ask under the same number gets its own bytes, and neither stays behind", async () => {
    const { call, contact, server, id, ref, app, ranges } = await setup();
    const inner = server.node as unknown as { appRanges: Map<string, unknown>; links: Map<string, { link?: { appRanges: { reset(): void } } }> };
    const lane = (contact as unknown as { appRanges: { receiveData(...args: unknown[]): void; receiveAnswer(frame: unknown): void } }).appRanges;
    const data = vi.spyOn(lane, "receiveData"), answers = vi.spyOn(lane, "receiveAnswer");
    const raw = (frame: object) => (contact as unknown as { channel: { send(data: string): void } }).channel.send(JSON.stringify(frame));
    const x = await call("appServe", { linkId: id, ref, file: "FileX0000000000000000a" }) as { serve: string };
    raw({ t: "ar-get", a: app, s: x.serve, r: 0, o: 0, n: 10 });
    raw({ t: "ar-get", a: app, s: x.serve, r: 1, o: 20, n: 10 });
    await vi.waitFor(() => expect(ranges()).toHaveLength(2));
    // The session's serves and requests end (as a resume or a re-dial ends them), and the app serves another file.
    inner.links.get(id)!.link!.appRanges.reset();
    const y = await call("appServe", { linkId: id, ref, file: "FileY0000000000000000a" }) as { serve: string };
    raw({ t: "ar-get", a: app, s: y.serve, r: 0, o: 5000, n: 10 });
    await vi.waitFor(() => expect(ranges()).toHaveLength(3));
    const [old, , mine] = ranges().map(event => event.range);
    expect(inner.appRanges.size, "the asks of the ended session, settled there, are not kept").toBe(1);
    // The X read answers late, then Y's.
    await call("appRangeAnswer", { linkId: id, app, request: old.request, bytes: new Uint8Array(10).fill(0x58), size: 100_000 });
    await call("appRangeAnswer", { linkId: id, app, request: mine.request, bytes: new Uint8Array(10).fill(0x59), size: 200_000 });
    await vi.waitFor(() => expect(answers).toHaveBeenCalledTimes(1));
    expect(answers.mock.calls[0]![0]).toMatchObject({ t: "ar-end", r: 0, z: 200_000 });
    expect(data.mock.calls.map(([, request, offset, bytes]) => [request, offset, [...bytes as Uint8Array][0]])).toEqual([[0, 5000, 0x59]]);
    expect(inner.appRanges.size).toBe(0);
  });

  // WISP 1200: at most 4 in flight per app, counted until this side has stopped reading. A page reading a slow disk
  // answers late; a contact that closes and opens its app again, or whose session drops, must not get 4 more reads each time.
  it("a contact that closes and opens its app again meets busy while the page still reads its earlier asks, until the page answers", async () => {
    const { call, contact, id, ref, app, ranges, appEvents } = await setup();
    const busy: string[] = [];
    // As an app serves each time the contact's app opens.
    const serve = () => vi.waitFor(async () => {
      const answer = await call("appServe", { linkId: id, ref, file: "LinkIdOfAFilm000000000" }) as { serve?: string };
      expect(answer.serve).toBeTypeOf("string");
      return answer.serve!;
    });
    for (let cycle = 0; cycle < 10; cycle++) {
      const served = await serve();
      const before = ranges().length, busyBefore = busy.length;
      const reads = Array.from({ length: 5 }, (_, i) => settled(contact.readAppRange(app, served, i * 1024 * 1024, 1024 * 1024)).then(read => {
        if ("error" in read && read.error === "busy") busy.push(read.error);
      }));
      // The contact sends 4 and keeps the fifth: each reaches the page or comes back busy.
      await vi.waitFor(() => expect(ranges().length - before + busy.length - busyBefore).toBeGreaterThanOrEqual(4));
      contact.closeApp(app);
      await vi.waitFor(() => expect(appEvents().at(-1)?.event).toEqual({ app, o: "close" }));
      await Promise.all(reads);
      contact.openApp(app, "1.0.0");
    }
    expect(ranges().length, "reads asked of the page, none answered").toBeLessThanOrEqual(4);
    expect(busy.length).toBeGreaterThan(0);
    // Once the page answers one, the contact's next ask is taken.
    await call("appRangeAnswer", { linkId: id, app, request: ranges()[0]!.range.request, bytes: FILM.subarray(0, 1024 * 1024), size: FILM.length });
    const served = await serve();
    const before = ranges().length;
    void settled(contact.readAppRange(app, served, 0, 1));
    await vi.waitFor(() => expect(ranges()).toHaveLength(before + 1));
  });

  it("a version stopped here serves nothing, answers nothing and reads nothing (WISP 1200 § Takedowns)", async () => {
    const { call, contact, id, ref, app, ranges } = await setup();
    const served = await call("appServe", { linkId: id, ref, file: "LinkIdOfAFilm000000000", digest: "running" }) as { serve: string };
    const reading = contact.readAppRange(app, served.serve, 0, 1_000);
    await vi.waitFor(() => expect(ranges()).toHaveLength(1));
    // Its publisher revokes the running version while the page is reading the contact's ask.
    const runnable = vi.spyOn(Apps.prototype, "chatRunnable").mockRejectedValue(new Error("stopped: Its publisher revoked this version"));
    await call("appRangeAnswer", { linkId: id, app, request: ranges()[0].range.request, bytes: FILM.subarray(0, 1_000), size: FILM.length });
    expect(runnable).toHaveBeenCalledWith({ ref, digest: "running" });
    expect(await settled(reading)).toEqual({ error: "gone" });
    // Its serves ended with it: the contact's next ask is refused, and no page hears it.
    expect(await settled(contact.readAppRange(app, served.serve, 0, 1))).toEqual({ error: "not-served" });
    expect(ranges()).toHaveLength(1);
    expect(await settled(call("appServe", { linkId: id, ref, file: "LinkIdOfAFilm000000000", digest: "running" }))).toEqual({ error: "stopped: Its publisher revoked this version" });
    const theirs = contact.serveAppFile(app, "film") as { serve: string };
    expect(await settled(call("appRemoteRead", { linkId: id, ref, serve: theirs.serve, offset: 0, length: 1, digest: "running" }))).toEqual({ error: "stopped: Its publisher revoked this version" });
  });

  it("a contact blocked while a page reads its ask gets none of the file: its apps close here, calls to it are refused, and unblocked its open app reads open again", async () => {
    const { call, server, contact, contactGot, id, ref, app, ranges, appEvents } = await setup();
    const peerPubKeyZ32 = (server.node as unknown as { links: Map<string, { stored: { peerPubKeyZ32: string } }> }).links.get(id)!.stored.peerPubKeyZ32;
    const served = await call("appServe", { linkId: id, ref, file: "LinkIdOfAFilm000000000" }) as { serve: string };
    const reading = settled(contact.readAppRange(app, served.serve, 0, 1_000));
    await vi.waitFor(() => expect(ranges()).toHaveLength(1));
    await call("setContactBlocked", { peerPubKeyZ32, blocked: true });
    // This side's app closed in the chat, and the contact's reads as closed to the pages.
    await vi.waitFor(() => expect(contactGot.at(-1)).toEqual({ app, o: "close" }));
    expect(appEvents().at(-1)?.event).toEqual({ app, o: "close" });
    expect(await call("appIsOpen", { linkId: id, ref })).toBe(false);
    // The page answers the ask it was reading: no byte goes.
    await call("appRangeAnswer", { linkId: id, app, request: ranges()[0].range.request, bytes: FILM.subarray(0, 1_000), size: FILM.length });
    expect(await reading).toEqual({ error: "peer-closed" });
    for (const [method, params] of [
      ["appOpen", { linkId: id, ref, version: "1.0.0" }],
      ["appSend", { linkId: id, ref, data: "hi" }],
      ["appServe", { linkId: id, ref, file: "LinkIdOfAFilm000000000" }],
      ["appRemoteRead", { linkId: id, ref, serve: served.serve, offset: 0, length: 1 }],
    ] as const) expect(await settled(call(method, params as never)), method).toEqual({ error: "This contact is blocked" });
    await call("setContactBlocked", { peerPubKeyZ32, blocked: false });
    expect(appEvents().at(-1)?.event).toEqual({ app, o: "open", v: "1.0.0" });
  });

  // WISP 1200: at most 4 in flight per app. An ask dropped for a blocked contact kept its place for the session.
  it("asks of a blocked contact the engine drops free their places", async () => {
    const { call, server, contact, id, ref, app, ranges } = await setup();
    const node = server.node as unknown as { settings: { blockedContacts?: string[] }; links: Map<string, { stored: { peerPubKeyZ32: string } }> };
    const served = await call("appServe", { linkId: id, ref, file: "LinkIdOfAFilm000000000" }) as { serve: string };
    // Blocked as an engine that heard the asks before its apps closed sees it.
    node.settings.blockedContacts = [node.links.get(id)!.stored.peerPubKeyZ32];
    for (let i = 0; i < 6; i++) expect(await settled(contact.readAppRange(app, served.serve, 0, 1))).toEqual({ error: "gone" });
    delete node.settings.blockedContacts;
    void settled(contact.readAppRange(app, served.serve, 0, 1));
    await vi.waitFor(() => expect(ranges()).toHaveLength(1));
  });

  it("serves only while the contact's app is open, and says why not", async () => {
    const { call, contact, contactGot, id, ref, app, appEvents } = await setup();
    contact.closeApp(app);
    await vi.waitFor(() => expect(appEvents().at(-1)?.event).toEqual({ app, o: "close" }));
    expect(await call("appServe", { linkId: id, ref, file: "film" })).toEqual({ error: "peer-closed" });
    await call("appClose", { linkId: id, ref });
    await vi.waitFor(() => expect(contactGot.at(-1)).toEqual({ app, o: "close" }));
    expect(await call("appServe", { linkId: id, ref, file: "film" })).toEqual({ error: "not-open" });
    expect(await call("appRemoteRead", { linkId: id, ref, serve: "A".repeat(22), offset: 0, length: 1 })).toEqual({ error: "not-open" });
  });
});
