import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { appCardId, appRef, canonicalJsonBytes, checkStatusCard, seedSigner, signAppRevocation, type AppManifest } from "@ghostly/core";
import type { EngineState, LinkView } from "@ghostly/browser/shared/types";
import { callApi, type ApiContext } from "../src/api";
import { parseArgs } from "../src/args";
import { COMMANDS, idSlot, numberSlot, positionals, takesText } from "../src/commands";
import { reportAppFrames } from "../src/appEvents";
import type { ServedApp } from "../src/appServe";
import { chatViewOf } from "./support/chatView";
// covers: headless.api

/** A served app in a chat, over a fake engine: what `app open` and `app close` ask of it, and what they refuse first. */
const REF = `${"y".repeat(52)}/chess`;
const CHESS: ServedApp = { ref: REF, title: "Chess", version: "2.3.0", sequence: 4, digest: "E".repeat(43), url: "https://raw.githubusercontent.com/o/chess/HEAD/app.ghostlyapp", permissions: ["chat", "name"], granted: ["chat", "name"], servedAt: 1 };
type Segment = { hex: string } | { fill: string; size: number };
const vectors = JSON.parse(readFileSync(resolve(import.meta.dirname, "../../core/test/vectors/app-bundle.json"), "utf8")) as {
  valid: { name: string; bytes: Segment[]; read: { digest: string; manifest: AppManifest } }[];
};
const bytesOf = (segments: Segment[]) => Buffer.concat(segments.map((s) => ("hex" in s ? Buffer.from(s.hex, "hex") : Buffer.alloc(s.size, Number.parseInt(s.fill, 16)))));
/** The key that signed the vectors (packages/core/test/appBundle.test.ts), which alone revokes their versions. */
const publisher = seedSigner(new Uint8Array(createHash("sha256").update("ghostly apps vectors: publisher").digest()));
const link = (id: string, fields: Partial<LinkView> = {}) => ({ id, peerPubKeyZ32: "p" + id, createdAt: 1, lastMessageAt: 0, profile: "paired-chat/1", textDelivery: "stream", ...fields }) as unknown as LinkView;

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fake({ mode = "daemon", apps = true, served = [CHESS] }: { mode?: string; apps?: boolean; served?: readonly ServedApp[] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ghostly-app-chat-"));
  dirs.push(dir);
  writeFileSync(join(dir, "apps.json"), JSON.stringify(served));
  // What is open on this side, by chat and reference, as the engine keeps it.
  const opened = new Set<string>();
  const node = {
    chatView: chatViewOf, getState: () => ({ links: [link("chat-one", { label: "Alice" })], groups: [] }) as unknown as EngineState,
    appId: ({ linkId, ref }: { linkId: string; ref: string }) => ({ app: `id:${linkId}:${ref.split("/")[1]}` }),
    appIsOpen: ({ linkId, ref }: { linkId: string; ref: string }) => opened.has(`${linkId} ${ref}`),
    appOpen: vi.fn(async ({ linkId, ref }: { linkId: string; ref: string }) => { opened.add(`${linkId} ${ref}`); return { app: "id" }; }),
    appClose: vi.fn(({ linkId, ref }: { linkId: string; ref: string }) => { opened.delete(`${linkId} ${ref}`); }),
    appsCloseOf: vi.fn(),
    appSend: vi.fn(async (): Promise<{ error: string | null }> => ({ error: null })),
    sendMessage: vi.fn(async (): Promise<{ error: string | null; refused?: boolean; messageId?: string }> => ({ error: null, messageId: "me_1" })),
  };
  let frames: (chat: string, frame: never) => void = () => {};
  const hub = { onAppFrame: (listener: typeof frames) => { frames = listener; return () => {}; }, emitLive: vi.fn() };
  reportAppFrames(hub as never, node, dir);
  const ctx = { runtime: { server: { node }, paths: { dir }, apps }, hub, mode, version: "test" } as unknown as ApiContext;
  return { ctx, node, hub, dir, frame: (frame: Record<string, unknown>) => frames("chat-one", frame as never) };
}

describe("app open", () => {
  it("says the app is open and sends its card, made from the served bundle", async () => {
    const { ctx, node } = fake();
    expect(await callApi(ctx, "app.open", { chat: "Alice", ref: "chess" })).toEqual({ chat: "chat-one", app: REF, version: "2.3.0", card: "me_1", peer: null, live: false });
    expect(node.appOpen).toHaveBeenCalledWith({ linkId: "chat-one", ref: REF, version: "2.3.0" });
    expect(node.sendMessage).toHaveBeenCalledWith({ linkId: "chat-one", text: "", card: { kind: "app", id: appCardId(REF), ref: REF, digest: CHESS.digest, sequence: 4, title: "Chess", version: "2.3.0", url: CHESS.url, opened: true } });
  });

  it("leaves out a version longer than a card takes, as a person's app does, so the card still goes", async () => {
    const version = "1.2.0-beta.3+20261106.a1b2c3d4e5f6a7b8";
    const { ctx, node } = fake({ served: [{ ...CHESS, version }] });
    expect(await callApi(ctx, "app.open", { chat: "Alice", ref: "chess" })).toMatchObject({ version, card: "me_1" });
    const { card } = (node.sendMessage.mock.calls[0] as unknown as [{ card: Record<string, unknown> }])[0];
    expect(card).not.toHaveProperty("version");
    expect(checkStatusCard(card)).not.toHaveProperty("error");
  });

  it("sends no card when the contact's app is open there already, or with noCard", async () => {
    const { ctx, node, frame } = fake();
    frame({ app: "id:chat-one:chess", o: "open", v: "2.2.0" });
    expect(await callApi(ctx, "app.open", { chat: "Alice", ref: REF })).toMatchObject({ card: null, peer: "2.2.0" });
    frame({ app: "id:chat-one:chess", o: "close" });
    expect(await callApi(ctx, "app.open", { chat: "Alice", ref: REF, noCard: true })).toMatchObject({ card: null, peer: null });
    expect(node.appOpen).toHaveBeenCalledTimes(2);
    expect(node.sendMessage).not.toHaveBeenCalled();
  });

  it("is not left half open when the card cannot go", async () => {
    const { ctx, node } = fake();
    node.sendMessage.mockResolvedValueOnce({ error: "You are offline" });
    await expect(callApi(ctx, "app.open", { chat: "Alice", ref: REF })).rejects.toMatchObject({ code: "unavailable", message: "You are offline" });
    expect(node.appClose).toHaveBeenCalledWith({ linkId: "chat-one", ref: REF });
    expect(node.appIsOpen({ linkId: "chat-one", ref: REF })).toBe(false);
  });

  it("leaves open an app an earlier open opened when its own card cannot go", async () => {
    const { ctx, node } = fake();
    await callApi(ctx, "app.open", { chat: "Alice", ref: REF });
    node.sendMessage.mockResolvedValueOnce({ error: "You are offline" });
    await expect(callApi(ctx, "app.open", { chat: "Alice", ref: REF })).rejects.toMatchObject({ code: "unavailable", message: "You are offline" });
    expect(node.appClose).not.toHaveBeenCalled();
    expect(node.appIsOpen({ linkId: "chat-one", ref: REF })).toBe(true);
  });

  it("refuses an app that is not served, a one-shot, and a daemon that offers no apps/1 yet, before the engine is asked", async () => {
    for (const [options, code] of [[{ served: [] }, "not_found"], [{ mode: "one-shot" }, "unavailable"], [{ apps: false }, "unavailable"]] as const) {
      const { ctx, node } = fake(options);
      await expect(callApi(ctx, "app.open", { chat: "Alice", ref: REF }), code).rejects.toMatchObject({ code });
      await expect(callApi(ctx, "app.close", { chat: "Alice", ref: REF }), code).rejects.toMatchObject({ code });
      expect(node.appOpen).not.toHaveBeenCalled();
      expect(node.appClose).not.toHaveBeenCalled();
    }
    const { ctx } = fake();
    await expect(callApi(ctx, "app.open", { chat: "Nobody", ref: REF })).rejects.toMatchObject({ code: "not_found" });
  });

  it("names a command that starts the daemon when none runs (there is no `daemon start`)", async () => {
    await expect(callApi(fake({ mode: "one-shot" }).ctx, "app.open", { chat: "Alice", ref: REF })).rejects.toMatchObject({ message: expect.stringContaining("ghostly daemon --detach") });
  });

  it("refuses a served version its publisher revoked since, sending no card, and says what to do", async () => {
    const { ctx, node, dir } = fake({ served: [] });
    const full = vectors.valid.find((v) => v.name.startsWith("an icon, screenshots"))!;
    const m = full.read.manifest;
    const bundle = join(dir, "full.ghostlyapp");
    writeFileSync(bundle, bytesOf(full.bytes));
    await callApi(ctx, "app.serve", { bundle, grant: ["chat", "name"] });
    const revocation = await signAppRevocation({ ghostlyRevoke: 1, app: appRef(m.publisher, m.name), upTo: m.sequence, reason: "Leaks the board" }, publisher);
    writeFileSync(join(dir, "ghostly-revoke.json"), canonicalJsonBytes([revocation] as never));
    await expect(callApi(ctx, "app.open", { chat: "Alice", ref: m.name })).rejects.toMatchObject({
      code: "refused", message: expect.stringContaining("app unserve it, or serve a newer version"), details: { reason: "revoked", detail: "Leaks the board" },
    });
    expect(node.appOpen).not.toHaveBeenCalled();
    expect(node.sendMessage).not.toHaveBeenCalled();
  });

  it("opens nothing while a served version's ghostly-revoke.json cannot be read, as app serve stops, and opens once it is gone", async () => {
    const revocations = ["https://raw.githubusercontent.com/o/chess/HEAD/ghostly-revoke.json"];
    const { ctx, node } = fake({ served: [{ ...CHESS, revocations }] });
    let answer = () => new Response("busy", { status: 503 });
    vi.stubGlobal("fetch", async () => answer());
    await expect(callApi(ctx, "app.open", { chat: "Alice", ref: "chess" })).rejects.toMatchObject({
      code: "unavailable", message: expect.stringContaining("whether its publisher revoked this version is unknown"),
    });
    answer = () => new Response("[1]", { status: 200 });
    await expect(callApi(ctx, "app.open", { chat: "Alice", ref: "chess" })).rejects.toMatchObject({ code: "refused", details: { reason: "bad-revocation" } });
    expect(node.appOpen).not.toHaveBeenCalled();
    expect(node.sendMessage).not.toHaveBeenCalled();
    answer = () => new Response("no", { status: 404 });
    expect(await callApi(ctx, "app.open", { chat: "Alice", ref: "chess" })).toMatchObject({ app: REF, card: "me_1" });
  });

  it("says why in the engine's words when the chat cannot carry an app", async () => {
    const { ctx, node } = fake();
    node.appOpen.mockRejectedValueOnce(new Error("This chat is not paired yet"));
    await expect(callApi(ctx, "app.open", { chat: "Alice", ref: REF })).rejects.toMatchObject({ code: "refused", message: "This chat is not paired yet" });
    expect(node.sendMessage).not.toHaveBeenCalled();
  });
});

describe("app close", () => {
  it("closes the served app in the chat", async () => {
    const { ctx, node } = fake();
    expect(await callApi(ctx, "app.close", { chat: "Alice", ref: "chess" })).toEqual({ chat: "chat-one", app: REF, closed: true });
    expect(node.appClose).toHaveBeenCalledWith({ linkId: "chat-one", ref: REF });
  });

  it("closes an app unserved on a daemon in every chat, which `app close` no longer names", async () => {
    const { ctx, node } = fake();
    await callApi(ctx, "app.open", { chat: "Alice", ref: "chess" });
    expect(await callApi(ctx, "app.unserve", { ref: "chess" })).toMatchObject({ unserved: REF, apps: 0 });
    expect(node.appsCloseOf).toHaveBeenCalledWith(REF);
    await expect(callApi(ctx, "app.close", { chat: "Alice", ref: "chess" })).rejects.toMatchObject({ code: "not_found" });
    // A one-shot holds no app open: it only changes the list.
    const oneShot = fake({ mode: "one-shot" });
    await callApi(oneShot.ctx, "app.unserve", { ref: "chess" });
    expect(oneShot.node.appsCloseOf).not.toHaveBeenCalled();
  });

  it("clears the peer's open state on app.unserve so serving and opening again sends the app card", async () => {
    const POLL: ServedApp = { ...CHESS, ref: `${"y".repeat(52)}/poll`, title: "Poll" };
    const { ctx, node, hub, dir, frame } = fake({ served: [CHESS, POLL] });
    frame({ app: "id:chat-one:chess", o: "open", v: "2.3.0" });
    hub.emitLive.mockClear();

    await callApi(ctx, "app.unserve", { ref: "chess" });
    frame({ app: "id:chat-one:chess", d: "late" });
    frame({ app: "id:chat-one:poll", o: "open", v: "1.0.0" });
    frame({ app: "id:chat-one:chess", o: "close" });

    expect(hub.emitLive.mock.calls.map(([type, , payload]) => [type, (payload as { app: string }).app])).toEqual([
      ["app.opened", POLL.ref],
    ]);

    writeFileSync(join(dir, "apps.json"), JSON.stringify([CHESS, POLL]));
    expect(await callApi(ctx, "app.open", { chat: "Alice", ref: "chess" })).toMatchObject({ card: "me_1", peer: null });
    expect(node.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("tells open chats the new version when app.serve updates a served app on a running daemon", async () => {
    const v1 = vectors.valid.find((v) => v.name === "the entry only")!;
    const v7 = vectors.valid.find((v) => v.name.startsWith("an icon, screenshots"))!;
    const vRef = appRef(v1.read.manifest.publisher, v1.read.manifest.name);

    const { ctx, node, dir } = fake({ served: [] });
    node.getState = () => ({
      links: [link("chat-one", { label: "Alice" }), link("chat-two", { label: "Bob" }), link("chat-unpaired", { label: "Wait" })],
      groups: [],
    }) as unknown as EngineState;
    const baseIsOpen = node.appIsOpen;
    node.appIsOpen = ({ linkId, ref }: { linkId: string; ref: string }) => {
      if (linkId === "chat-unpaired") throw new Error("This chat is not paired yet");
      return baseIsOpen({ linkId, ref });
    };

    const p1 = join(dir, "v1.ghostlyapp"), p7 = join(dir, "v7.ghostlyapp");
    writeFileSync(p1, bytesOf(v1.bytes));
    writeFileSync(p7, bytesOf(v7.bytes));

    await callApi(ctx, "app.serve", { bundle: p1, grant: ["chat"] });
    await callApi(ctx, "app.open", { chat: "Alice", ref: vRef, noCard: true });
    node.appOpen.mockClear();

    await callApi(ctx, "app.serve", { bundle: p7, grant: ["chat", "name"] });
    expect(node.appOpen).toHaveBeenCalledTimes(1);
    expect(node.appOpen).toHaveBeenCalledWith({ linkId: "chat-one", ref: vRef, version: v7.read.manifest.version });
    expect(node.sendMessage).not.toHaveBeenCalled();

    // Serving the identical bundle again sends no duplicate open, nor does a one-shot update.
    node.appOpen.mockClear();
    await callApi(ctx, "app.serve", { bundle: p7, grant: ["chat", "name"] });
    expect(node.appOpen).not.toHaveBeenCalled();

    const oneShot = fake({ mode: "one-shot", served: [] });
    await callApi(oneShot.ctx, "app.serve", { bundle: p1, grant: ["chat"] });
    await callApi(oneShot.ctx, "app.serve", { bundle: p7, grant: ["chat", "name"] });
    expect(oneShot.node.appOpen).not.toHaveBeenCalled();
  });
});

describe("app send", () => {
  it("hands the app's message to the engine as it is", async () => {
    const { ctx, node } = fake();
    for (const data of [{ p: "chess", v: 2, k: "move", g: "00", n: 0, m: "e2e4" }, 0, null, "", [1, 2]]) {
      expect(await callApi(ctx, "app.send", { chat: "Alice", ref: "chess", data })).toEqual({ chat: "chat-one", app: REF, sent: true });
      expect(node.appSend).toHaveBeenLastCalledWith({ linkId: "chat-one", ref: REF, data });
    }
  });

  it("says why a frame did not go, by the engine's name for it", async () => {
    const { ctx, node } = fake();
    for (const [reason, code] of [["not-open", "refused"], ["too-large", "bad_request"], ["offline", "unavailable"], ["peer-closed", "unavailable"], ["too-fast", "refused"]] as const) {
      node.appSend.mockResolvedValueOnce({ error: reason });
      await expect(callApi(ctx, "app.send", { chat: "Alice", ref: REF, data: 1 }), reason).rejects.toMatchObject({ code, details: { reason } });
    }
  });

  it("refuses no message, an app not served and a one-shot, before the engine is asked", async () => {
    const { ctx, node } = fake();
    await expect(callApi(ctx, "app.send", { chat: "Alice", ref: REF })).rejects.toMatchObject({ code: "bad_request" });
    await expect(callApi(fake({ served: [] }).ctx, "app.send", { chat: "Alice", ref: REF, data: 1 })).rejects.toMatchObject({ code: "not_found" });
    await expect(callApi(fake({ mode: "one-shot" }).ctx, "app.send", { chat: "Alice", ref: REF, data: 1 })).rejects.toMatchObject({ code: "unavailable" });
    expect(node.appSend).not.toHaveBeenCalled();
  });
});

describe("the app methods refuse a key they do not take", () => {
  /** What each method takes: the keys its command sends, and no other. */
  const TAKES: Record<string, string[]> = {
    "app.open": ["chat", "ref", "noCard"],
    "app.close": ["chat", "ref"],
    "app.send": ["chat", "ref", "data"],
    "app.serve": ["bundle", "grant", "url"],
    "app.served": [],
    "app.unserve": ["ref"],
  };
  const RAW = "https://raw.githubusercontent.com/ana/chess/HEAD/app.ghostlyapp";
  const plain = vectors.valid.find((v) => v.name === "the entry only")!;
  const plainRef = appRef(plain.read.manifest.publisher, plain.read.manifest.name);
  /** Each method's keys, all of them, and a near word for one: the command line's flag, a plural, a snake case. */
  const params = (dir: string): Record<string, { full: Record<string, unknown>; wrong: Record<string, unknown> }> => {
    const bundle = join(dir, "plain.ghostlyapp");
    writeFileSync(bundle, bytesOf(plain.bytes));
    return {
      // By the whole reference: the bundle served below is a chess app too.
      "app.open": { full: { chat: "Alice", ref: REF, noCard: true }, wrong: { chat: "Alice", ref: "chess", "no-card": true } },
      "app.close": { full: { chat: "Alice", ref: REF }, wrong: { chat: "Alice", ref: "chess", force: true } },
      "app.send": { full: { chat: "Alice", ref: REF, data: { k: "move" } }, wrong: { chat: "Alice", ref: "chess", data: 1, message: 2 } },
      "app.serve": { full: { bundle, grant: ["chat"], url: RAW }, wrong: { bundle, grants: ["chat"] } },
      "app.served": { full: {}, wrong: { ref: "chess" } },
      "app.unserve": { full: { ref: REF }, wrong: { ref: "chess", all: true } },
    };
  };
  const refusal = (method: string, keys: string[]) => ({
    code: "bad_request",
    message: `${method} takes no ${keys.map((k) => JSON.stringify(k)).join(", ")}: it takes ${TAKES[method].join(", ")}`,
    details: { unknown: keys, takes: TAKES[method] },
  });

  it.each(Object.keys(TAKES))("%s: a key it does not take is refused naming it, and nothing is opened, sent or written", async (method) => {
    const { ctx, node, dir } = fake();
    const { wrong } = params(dir)[method];
    const before = readFileSync(join(dir, "apps.json"), "utf8");
    const unknown = Object.keys(wrong).filter((key) => !TAKES[method].includes(key));
    expect(unknown, "the row has one key the method does not take").toHaveLength(1);
    await expect(callApi(ctx, method, wrong)).rejects.toMatchObject(refusal(method, unknown));
    for (const call of [node.appOpen, node.appClose, node.appSend, node.appsCloseOf, node.sendMessage]) expect(call).not.toHaveBeenCalled();
    expect(readFileSync(join(dir, "apps.json"), "utf8")).toBe(before);
  });

  it("app.open with the command line's \"no-card\" sends no card and opens nothing", async () => {
    const { ctx, node } = fake();
    await expect(callApi(ctx, "app.open", { chat: "Alice", ref: "chess", "no-card": true })).rejects.toMatchObject(refusal("app.open", ["no-card"]));
    expect(node.sendMessage).not.toHaveBeenCalled();
    expect(node.appIsOpen({ linkId: "chat-one", ref: REF })).toBe(false);
    expect(await callApi(ctx, "app.open", { chat: "Alice", ref: "chess", noCard: true })).toMatchObject({ card: null });
    expect(node.sendMessage).not.toHaveBeenCalled();
  });

  it("each takes every key it lists at once", async () => {
    const { ctx, node, dir } = fake();
    const rows = params(dir);
    for (const method of Object.keys(TAKES)) expect(Object.keys(rows[method].full).sort(), method).toEqual([...TAKES[method]].sort());
    expect(await callApi(ctx, "app.serve", rows["app.serve"].full)).toMatchObject({ served: { ref: plainRef, url: RAW, granted: ["chat"] } });
    expect(await callApi(ctx, "app.served", rows["app.served"].full)).toMatchObject({ apps: expect.arrayContaining([expect.objectContaining({ ref: plainRef }), expect.objectContaining({ ref: REF })]) });
    expect(await callApi(ctx, "app.open", rows["app.open"].full)).toMatchObject({ app: REF, card: null });
    expect(await callApi(ctx, "app.send", rows["app.send"].full)).toEqual({ chat: "chat-one", app: REF, sent: true });
    expect(node.appSend).toHaveBeenCalledWith({ linkId: "chat-one", ref: REF, data: { k: "move" } });
    expect(await callApi(ctx, "app.close", rows["app.close"].full)).toEqual({ chat: "chat-one", app: REF, closed: true });
    expect(await callApi(ctx, "app.unserve", rows["app.unserve"].full)).toMatchObject({ unserved: REF, apps: 1 });
  });

  it("each command sends only keys its method takes, every flag given", () => {
    const { dir } = fake();
    const bundle = join(dir, "plain.ghostlyapp");
    writeFileSync(bundle, bytesOf(plain.bytes));
    const argv: Record<string, [command: string, argv: string[]]> = {
      "app.open": ["app open", ["Alice", "chess", "--no-card"]],
      "app.close": ["app close", ["Alice", "chess"]],
      "app.send": ["app send", ["Alice", "chess", '{"k":"move"}']],
      "app.serve": ["app serve", [bundle, "--grant", "chat", "--grant", "name", "--url", RAW]],
      "app.served": ["app served", []],
      "app.unserve": ["app unserve", ["chess"]],
    };
    expect(Object.keys(argv).sort()).toEqual(Object.keys(TAKES).sort());
    for (const [method, [name, args]] of Object.entries(argv)) {
      const command = COMMANDS[name];
      expect(command.method).toBe(method);
      const parsed = parseArgs(args, command.options ?? {}, idSlot(command), { command: name, text: takesText(command), number: numberSlot(command) });
      const sent = command.params?.(parsed, positionals(command, parsed.positionals)) ?? {};
      expect(Object.keys(sent).sort(), method).toEqual([...TAKES[method]].sort());
    }
  });
});
