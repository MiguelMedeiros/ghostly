import { rmSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { EngineState, LinkView } from "@ghostly/browser/shared/types";
import { error, ghostly, home, localRelay, ok, type LocalRelay } from "./support/cli";
import { startOnceFound, type ApiContext } from "../src/api";
import { CallManager } from "../src/calls/manager";
// covers: headless.one-shot

/**
 * A one-shot that names a proof, a service, a payment or a call by an id that names nothing (a typo, one removed) says
 * not_found, in the words, code and exit it always had, with no saved chat started. It started every one first: with 20
 * chats saved, 20 relay requests and 0.4-0.7 s more per typo. An id that names something still starts them.
 */
describe("a one-shot on an id that names nothing", { timeout: 120_000 }, () => {
  let relay: LocalRelay;
  const dir = home("one-shot-unknown-id");
  let env: NodeJS.ProcessEnv;

  beforeAll(async () => {
    relay = await localRelay();
    env = { GHOSTLY_PKARR_RELAYS: relay.url };
    for (const label of ["bob", "carol", "dave"]) ok(await ghostly(["--home", dir, "invite", "create", "--label", label], { env }));
  });
  afterAll(() => relay?.close());

  it.each([
    [["identity", "remove", "idx"], `No identity proof "idx" (ghostly identity list)`],
    [["service", "enable", "svcx"], `No service "svcx" (ghostly service list)`],
    [["service", "enable", "svcx", "--off"], `No service "svcx" (ghostly service list)`],
    [["service", "remove", "svcx"], `No service "svcx" (ghostly service list)`],
    [["payment", "reclaim", "payx"], `No payment "payx" (ghostly payment list)`],
    [["call", "hangup", "callx"], `No chat "callx" (ghostly chat list)`],
  ])("%j says not_found with no chat started", async (args, message) => {
    relay.requests.length = 0;
    expect(error(await ghostly(["--home", dir, ...args], { env }), "not_found", 3).message).toBe(message);
    expect(relay.requests).toEqual([]);
  });

  it("starts the saved chats for a service it has", async () => {
    const { service } = ok(await ghostly(["--home", dir, "service", "add", "Notes", "http://127.0.0.1:8080"], { env })) as { service: string };
    relay.requests.length = 0;
    expect(ok(await ghostly(["--home", dir, "service", "enable", service, "--off"], { env }))).toEqual({ service, enabled: false });
    expect(relay.requests.length).toBeGreaterThan(0);
  });
});

/**
 * `call hangup <chat>` hangs up that chat's call, one that may ring once the chat starts: a one-shot starts that chat
 * alone. It started every saved chat and group first, to say "No call in chat": with 1,000 chats, 4.1 s, 5.2 s of CPU
 * and 29 relay requests instead of 0.5 s. With no chat named, any chat's call may be the one, so they all start.
 */
describe("a one-shot call hangup naming a chat", () => {
  const dir = home("one-shot-hangup-chat");
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("starts that chat alone", async () => {
    const links = [
      { id: "chat-ana", label: "ana", peerPubKeyZ32: "o".repeat(52), profile: "paired-chat/1" },
      { id: "chat-bob", label: "bob", peerPubKeyZ32: "y".repeat(52), profile: "paired-chat/1" },
    ] as LinkView[];
    const state = () => ({ links, groups: [], settings: {} }) as unknown as EngineState;
    const calls = new CallManager({
      engine: { getState: state, chatView: (id) => links.find((l) => l.id === id), getSettings: () => state().settings, setCallSignal: () => {} },
      emit: () => {}, profileDir: dir, answers: false,
    });
    const node = { startDeferredChat: vi.fn(async () => {}), startDeferredChats: vi.fn(async () => {}) };
    const ctx = { runtime: { server: { node }, paths: { name: "default", dir } }, calls, mode: "one-shot", version: "test" } as unknown as ApiContext;
    for (const ref of ["bob", "chat-bob"]) {
      node.startDeferredChat.mockClear();
      await startOnceFound(ctx, "call.hangup", { call: ref });
      expect(node.startDeferredChat.mock.calls).toEqual([["chat-bob"]]);
    }
    expect(node.startDeferredChats).not.toHaveBeenCalled();
    await expect(startOnceFound(ctx, "call.hangup", { call: "carol" })).rejects.toMatchObject({ code: "not_found" });
    // A call's id: a one-shot holds none by an id it is given (the daemon's, or none), as `hangup` says once started.
    await expect(startOnceFound(ctx, "call.hangup", { call: "dfc7797f7080" })).rejects.toMatchObject({
      code: "unavailable", message: "Calls need the daemon (a call outlives this command): start it with `ghostly daemon --detach`",
    });
    expect(node.startDeferredChats).not.toHaveBeenCalled();
    await startOnceFound(ctx, "call.hangup", {});
    expect(node.startDeferredChats).toHaveBeenCalledTimes(1);
    expect(node.startDeferredChat).toHaveBeenCalledTimes(1);
  });
});
