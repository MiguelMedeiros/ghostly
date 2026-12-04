// covers: headless.group-admin, chat.paired.block
import { describe, expect, it, vi } from "vitest";
import { engineError } from "@ghostly/core";
import type { EngineState, GroupView } from "@ghostly/browser/shared/types";
import { callApi, type ApiContext } from "../src/api";
import { EXIT, asCliError } from "../src/errors";
import { error, ghostly, home, ok } from "./support/cli";
import { groupViewOf } from "./support/chatView";

/**
 * A group invitation over a blocked contact's chat. My app drops that contact's accept and welcome, and sends it no
 * accept of mine. Before, `group invite` sent the invitation anyway (it held one of the group's places for a week), and
 * `group accept` answered done for an accept that never went. Both are now `refused` (exit 1) with `details.reason`
 * `contact_blocked`, until the contact is unblocked.
 */
const said = (thrown: unknown) => { const e = asCliError(thrown); return { json: e.toJSON(), exit: EXIT[e.code] }; };

describe("a group invitation over a blocked contact's chat", () => {
  it("is refused with contact_blocked, as --json prints it", () => {
    expect(said(engineError("groupContactBlocked"))).toEqual({ json: { code: "refused", message: "You blocked this contact. Unblock them to invite them to a group", details: { reason: "contact_blocked" } }, exit: 1 });
    expect(said(engineError("groupInviterBlocked"))).toEqual({ json: { code: "refused", message: "You blocked the contact who invited you. Unblock them to accept the invitation", details: { reason: "contact_blocked" } }, exit: 1 });
  });

  it("group accept of a blocked contact's kept invitation: refused, and group show says it is blocked", async () => {
    const group = { id: "g".repeat(22), name: "Theirs", profile: "mesh", members: [], isAdmin: false, canSend: false, lastMessageAt: 0, invited: [], memberLinks: {},
      invitation: { linkId: "chat-bob", contact: "Bob", admin: "a".repeat(52), members: 3, accepted: false, blocked: true } } as unknown as GroupView;
    const node = {
      getState: () => ({ links: [], groups: [group], settings: {}, transport: {} }) as unknown as EngineState,
      groupView: groupViewOf,
      acceptGroupInvitation: vi.fn(async () => { throw engineError("groupInviterBlocked"); }),
    };
    const ctx = { runtime: { server: { node }, paths: { name: "default" } }, hub: { onEvent: () => () => {}, onState: () => () => {}, lastSeq: 0, replay: () => [] }, groupAuto: { get: () => ({ on: false, from: [] }) }, mode: "daemon", version: "test" } as unknown as ApiContext;
    const refused = await callApi(ctx, "group.accept", { group: group.id }).then(() => expect.fail("accepted"), said);
    expect(refused).toEqual({ json: { code: "refused", message: "You blocked the contact who invited you. Unblock them to accept the invitation", details: { reason: "contact_blocked" } }, exit: 1 });
    expect(await callApi(ctx, "group.get", { group: group.id })).toMatchObject({ invitation: { chat: "chat-bob", blocked: true } });
  });

  it("group invite of a blocked contact: refused on the command line; unblocked, that refusal is gone", { timeout: 180_000 }, async () => {
    const ana = home("group-blocked-ana"), bob = home("group-blocked-bob");
    const invite = ok(await ghostly(["--home", ana, "invite", "create", "--label", "bob"]));
    const chat = ok(await ghostly(["--home", bob, "invite", "join", invite.link as string, "--label", "ana"])).chat as string;
    const peer = ok(await ghostly(["--home", bob, "chat", "show", chat])).peer as string;
    expect(peer).toMatch(/^[a-z0-9]{52}$/);
    ok(await ghostly(["--home", bob, "group", "create", "Crew", "--mesh"]));
    ok(await ghostly(["--home", bob, "engine", "setContactBlocked", JSON.stringify({ peerPubKeyZ32: peer, blocked: true })]));

    const refused = error(await ghostly(["--home", bob, "group", "invite", "Crew", "ana"]), "refused", 1);
    expect(refused).toEqual({ code: "refused", message: "You blocked this contact. Unblock them to invite them to a group", details: { reason: "contact_blocked" } });

    // Unblocked: no longer this refusal (the contact's app is not online here, which the engine says next).
    ok(await ghostly(["--home", bob, "engine", "setContactBlocked", JSON.stringify({ peerPubKeyZ32: peer, blocked: false })]));
    const again = await ghostly(["--home", bob, "group", "invite", "Crew", "ana"]);
    expect(again.json.error).not.toMatchObject({ details: { reason: "contact_blocked" } });
  });
});
