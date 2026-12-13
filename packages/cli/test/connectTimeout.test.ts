import { afterEach, describe, expect, it, vi } from "vitest";
import type { EngineState, LinkView } from "@ghostly/browser/shared/types";
import { callApi, type ApiContext } from "../src/api";
import { COMMANDS } from "../src/commands";
import { parseArgs } from "../src/args";
import { chatViewOf } from "./support/chatView";
// covers: headless.chat

/** `chat connect` to a contact that is not there: `--timeout`, and a timeout that says what happens next. */
const link = { id: "chat-one", label: "bia", peerPubKeyZ32: "pchat-one", createdAt: 1, lastMessageAt: 0, profile: "paired-chat/1", peerParticipationKey: "k",
  textDelivery: "stream", deliveryMode: "stream", pairing: { status: "connecting" } } as unknown as LinkView;

/** An attempt to go live that ended without it: the contact was dialled and did not answer. */
const ended = { liveAttempt: { at: 1, side: "dialled", failed: [{ transport: "hyperdht/1", error: "PEER_NOT_FOUND: Peer not found" }] } } as unknown as Partial<LinkView>;

function fake(mode: "one-shot" | "daemon", connect: () => Promise<void>, fields: Partial<LinkView> = {}, wasLive = false) {
  const chat = { ...link, ...fields } as LinkView;
  const node = { chatView: chatViewOf, getState: () => ({ links: [chat], groups: [], settings: {}, transport: {} }) as unknown as EngineState, connect: vi.fn(connect) };
  const hub = { onEvent: () => () => {}, onState: () => () => {}, emit: () => {}, lastSeq: 0, replay: () => [], wasLive: () => wasLive };
  const ctx = { runtime: { server: { node }, paths: { name: "default", dir: "/nonexistent" } }, hub, mode, version: "test" } as unknown as ApiContext;
  return { ctx, node };
}
const never = () => new Promise<void>(() => {});

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("chat connect", () => {
  it("takes --timeout, 1 to 90 s (the link's own wait)", () => {
    const command = COMMANDS["chat connect"]!;
    expect(command.usage).toBe("chat connect <chat> [--timeout s]");
    expect(command.params!(parseArgs(["chat", "connect", "bia", "--timeout", "5"], command.options!), { chat: "bia" })).toEqual({ chat: "bia", timeout: 5 });
    expect(() => command.params!(parseArgs(["chat", "connect", "bia", "--timeout", "91"], command.options!), { chat: "bia" })).toThrow(/timeout/);
  });

  it("gives up after --timeout, and says the one-shot's next step", async () => {
    vi.useFakeTimers();
    const { ctx } = fake("one-shot", never);
    const connect = callApi(ctx, "chat.connect", { chat: "bia", timeout: 5 }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await connect).toMatchObject({
      code: "timeout", details: { chat: "chat-one" },
      message: "Timed out after 5 s: the contact did not answer. Try again later, or keep this profile online with `ghostly daemon --detach`: it reconnects by itself",
    });
  });

  it("the link's own timeout says the daemon goes on, with the wait that follows it", async () => {
    vi.useFakeTimers();
    const timedOut = Object.assign(new Error("Timed out connecting to the peer"), { code: "timeout" });
    const { ctx } = fake("daemon", () => new Promise<void>((_, reject) => { setTimeout(() => reject(timedOut), 89_000); }), ended);
    const connect = callApi(ctx, "chat.connect", { chat: "bia" }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(89_000);
    expect(await connect).toMatchObject({
      code: "timeout",
      message: "Timed out after 90 s: the contact did not answer. It reconnects by itself while this profile is online; ghostly chat wait bia --until live waits for it",
    });
  });

  it("right after the daemon's start, a chat no attempt of this run reached yet is still resuming, not unanswered", async () => {
    // `daemon restart`, then `chat connect bob --timeout 2` with the contact online: "the contact did not answer".
    vi.spyOn(process, "uptime").mockReturnValue(3);
    vi.useFakeTimers();
    const { ctx } = fake("daemon", never, { peerOnline: true });
    const connect = callApi(ctx, "chat.connect", { chat: "bia", timeout: 2 }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await connect).toMatchObject({
      code: "timeout", details: { chat: "chat-one" },
      message: "Timed out after 2 s: the chat is still resuming after the daemon's start, and no attempt to reach the contact has ended yet. It reconnects by itself while this profile is online; ghostly chat wait bia --until live waits for it",
    });
    // An attempt that ended without the contact: it did not answer, however new the daemon is.
    const tried = fake("daemon", never, { peerOnline: true, ...ended });
    const again = callApi(tried.ctx, "chat.connect", { chat: "bia", timeout: 2 }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await again).toMatchObject({ code: "timeout", message: expect.stringMatching(/^Timed out after 2 s: the contact did not answer\. It reconnects by itself/) });
  });

  it("right after the daemon's start, a contact read offline did not answer, and a chat live earlier in this run is not resuming", async () => {
    // B's daemon stopped, A's restarted: A read B's record offline, and still said the chat was resuming for 5 minutes.
    vi.spyOn(process, "uptime").mockReturnValue(70);
    vi.useFakeTimers();
    const offline = callApi(fake("daemon", never, { peerOnline: false, peerLastSeenAt: 1_794_966_364_215 }).ctx, "chat.connect", { chat: "bia", timeout: 5 }).catch((error: unknown) => error);
    // Live since the start, then held by the contact: nothing is resuming here.
    const wasLive = callApi(fake("daemon", never, { peerOnline: true }, true).ctx, "chat.connect", { chat: "bia", timeout: 5 }).catch((error: unknown) => error);
    // No record of the contact read yet: it may still come back.
    const unread = callApi(fake("daemon", never, { peerOnline: false, peerLastSeenAt: 0 }).ctx, "chat.connect", { chat: "bia", timeout: 5 }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await offline).toMatchObject({ code: "timeout", message: expect.stringMatching(/^Timed out after 5 s: the contact did not answer\. It reconnects by itself/) });
    expect(await wasLive).toMatchObject({ code: "timeout", message: expect.stringMatching(/^Timed out after 5 s: your contact's app reads online, and no attempt to reach it has ended yet\. It reconnects by itself/) });
    expect(await unread).toMatchObject({ code: "timeout", message: expect.stringMatching(/^Timed out after 5 s: the chat is still resuming after the daemon's start/) });
  });

  it("later, a contact that reads online with no attempt ended yet is said so; one that does not, did not answer", async () => {
    vi.spyOn(process, "uptime").mockReturnValue(3_600);
    vi.useFakeTimers();
    const online = callApi(fake("daemon", never, { peerOnline: true }).ctx, "chat.connect", { chat: "bia", timeout: 2 }).catch((error: unknown) => error);
    const away = callApi(fake("daemon", never, { peerOnline: false }).ctx, "chat.connect", { chat: "bia", timeout: 2 }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await online).toMatchObject({ code: "timeout", message: expect.stringMatching(/^Timed out after 2 s: your contact's app reads online, and no attempt to reach it has ended yet\. It reconnects by itself/) });
    expect(await away).toMatchObject({ code: "timeout", message: expect.stringMatching(/^Timed out after 2 s: the contact did not answer\. It reconnects by itself/) });
  });

  it("with no relay answering, it says so, not that the chat is resuming or the contact did not answer", async () => {
    // Every Pkarr relay down: "the chat is still resuming" while `chat show` said "no relay answered".
    vi.spyOn(process, "uptime").mockReturnValue(3);
    vi.useFakeTimers();
    const down = { pairing: { status: "error", error: "Could not publish connection details: Publish failed on every relay: Error: http://127.0.0.1:4611 did not answer a moment ago; retry shortly; Error: http://127.0.0.1:4612 timed out. Retrying in 5 s." } } as unknown as Partial<LinkView>;
    const refused = { pairing: { status: "error", error: "Could not publish connection details: Publish failed on every relay: Error: http://127.0.0.1:4611 responded 503. Retrying." } } as unknown as Partial<LinkView>;
    const resuming = callApi(fake("daemon", never, down).ctx, "chat.connect", { chat: "bia", timeout: 5 }).catch((error: unknown) => error);
    const tried = callApi(fake("daemon", never, { ...down, ...ended }).ctx, "chat.connect", { chat: "bia", timeout: 5 }).catch((error: unknown) => error);
    const oneShot = callApi(fake("one-shot", never, refused).ctx, "chat.connect", { chat: "bia", timeout: 5 }).catch((error: unknown) => error);
    // Any other failure keeps the words it had.
    const other = callApi(fake("daemon", never, { pairing: { status: "error", error: "Invite expired" } } as unknown as Partial<LinkView>).ctx, "chat.connect", { chat: "bia", timeout: 5 }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await resuming).toMatchObject({
      code: "timeout", details: { chat: "chat-one" },
      message: "Timed out after 5 s: no Pkarr relay answered (127.0.0.1:4611, 127.0.0.1:4612), so this chat's connection details could not go out (ghostly status shows each relay under discovery.health). It reconnects by itself while this profile is online; ghostly chat wait bia --until live waits for it",
    });
    expect(await tried).toMatchObject({ code: "timeout", message: expect.stringMatching(/^Timed out after 5 s: no Pkarr relay answered \(127\.0\.0\.1:4611, 127\.0\.0\.1:4612\), so /) });
    // A one-shot's `ghostly status` asks no relay and has no discovery.health: it pointed there all the same.
    expect(await oneShot).toMatchObject({
      code: "timeout",
      message: "Timed out after 5 s: no Pkarr relay took it (127.0.0.1:4611), so this chat's connection details could not go out (with the daemon running, ghostly status shows each relay under discovery.health). Try again later, or keep this profile online with `ghostly daemon --detach`: it reconnects by itself",
    });
    expect(await other).toMatchObject({ code: "timeout", message: expect.stringMatching(/^Timed out after 5 s: the chat is still resuming after the daemon's start/) });
  });

  it("a contact whose app is not there is unavailable, with HyperDHT's words in details", async () => {
    const notFound = new Error("PEER_NOT_FOUND: Peer not found");
    expect(await callApi(fake("daemon", async () => { throw notFound; }).ctx, "chat.connect", { chat: "bia" }).catch((error: unknown) => error)).toMatchObject({
      code: "unavailable", details: { chat: "chat-one", reason: "PEER_NOT_FOUND: Peer not found" },
      message: "Your contact's app isn't reachable on HyperDHT: it may be closed. It reconnects by itself while this profile is online; ghostly chat wait bia --until live waits for it",
    });
    const frozen = new Error("PEER_CONNECTION_FAILED: Could not connect to peer");
    expect(await callApi(fake("one-shot", async () => { throw frozen; }).ctx, "chat.connect", { chat: "bia" }).catch((error: unknown) => error)).toMatchObject({
      code: "unavailable", details: { reason: "PEER_CONNECTION_FAILED: Could not connect to peer" },
      message: "Your contact's app isn't answering on HyperDHT: it may be asleep or frozen. Try again later, or keep this profile online with `ghostly daemon --detach`: it reconnects by itself",
    });
  });

  it("the link giving up on the contact says what happens next too", async () => {
    const gaveUp = Object.assign(new Error("Could not connect to the peer"), { code: "unreachable" });
    expect(await callApi(fake("daemon", async () => { throw gaveUp; }).ctx, "chat.connect", { chat: "bia" }).catch((error: unknown) => error)).toMatchObject({
      code: "unavailable", details: { chat: "chat-one", reason: "Could not connect to the peer" },
      message: "The contact did not answer. It reconnects by itself while this profile is online; ghostly chat wait bia --until live waits for it",
    });
    const notFound = Object.assign(new Error("Could not connect to the peer: PEER_NOT_FOUND: Peer not found"), { code: "unreachable" });
    expect(await callApi(fake("daemon", async () => { throw notFound; }).ctx, "chat.connect", { chat: "bia" }).catch((error: unknown) => error)).toMatchObject({
      code: "unavailable", message: expect.stringMatching(/^Your contact's app isn't reachable on HyperDHT: it may be closed\. It reconnects by itself/),
    });
  });

  it("answers as soon as the link is up, and keeps any other error", async () => {
    const { ctx } = fake("daemon", async () => {});
    expect(await callApi(ctx, "chat.connect", { chat: "bia", timeout: 5 })).toMatchObject({ id: "chat-one" });
    const unreachable = Object.assign(new Error("The contact is not reachable"), { code: "unreachable" });
    await expect(callApi(fake("daemon", async () => { throw unreachable; }).ctx, "chat.connect", { chat: "bia" })).rejects.toBe(unreachable);
  });
});
