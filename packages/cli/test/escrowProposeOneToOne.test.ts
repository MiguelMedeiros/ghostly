// covers: payments.escrow.cli
import "fake-indexeddb/auto";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { callApi, type ApiContext } from "../src/api";
import { CliError } from "../src/errors";
import { chatViewOf, groupViewOf } from "./support/chatView";
import { error, ghostly, home, hyperdhtTestnet, localRelay, ok, Running, type Result } from "./support/cli";

/**
 * An escrow is 2-of-3: buyer, seller and an arbitrator who joins it in the chat it was proposed in. A 1:1 chat holds its
 * two people only, so an escrow proposed there could never get its arbitrator (their `escrow join` answered not_found)
 * and stayed `proposed` on both sides. `escrow propose` refuses a 1:1 chat up front, naming the way: a group with the
 * seller and the arbitrator, and the proposal there. A group still takes it.
 */
const CHAT = "c1aaaaaaaaaaaaaa";
const GROUP = "grp1escrowdesk00";

function fakeCtx() {
  const escrowPropose = vi.fn(async (req: { linkId: string }) => ({ escrow: { id: "esc_fake00000001", linkId: req.linkId, state: "proposed" } }));
  const node = {
    chatView: chatViewOf,
    groupView: groupViewOf,
    getState: () => ({
      links: [{ id: CHAT, label: "Bob Seller", peerPubKeyZ32: "o".repeat(52), status: "live" }],
      groups: [{ id: GROUP, name: "Escrow desk", status: "active", profile: "mesh", canSend: true, members: [], invited: [], memberLinks: {} }],
    }),
    escrowPropose,
  };
  const ctx = { runtime: { server: { node } } } as unknown as ApiContext;
  return { ctx, escrowPropose };
}

const proposal = { amount: 50_000, title: "Logo", terms: "One logo, three rounds." };

describe("escrow propose in a 1:1 chat", () => {
  it("is refused (bad_request) naming a group with the seller and the arbitrator, and the engine is never asked", async () => {
    const { ctx, escrowPropose } = fakeCtx();
    for (const ref of [CHAT, "Bob Seller"]) {
      for (const extra of [{}, { arbitrator: "y".repeat(52) }, { seller: "o".repeat(52), arbitrator: "y".repeat(52) }]) {
        const refused = await callApi(ctx, "escrow.propose", { chat: ref, ...proposal, ...extra }).then(
          () => undefined,
          (err: unknown) => err,
        );
        expect(refused, `${ref} ${JSON.stringify(extra)}`).toBeInstanceOf(CliError);
        const err = refused as CliError;
        expect(err.code).toBe("bad_request");
        expect(err.message).toContain("No arbitrator can join an escrow proposed in a 1:1 chat");
        expect(err.message).toContain("ghostly group create <name> --mesh");
        expect(err.message).toContain(`ghostly group invite <group> ${ref === CHAT ? CHAT : "'Bob Seller'"}`);
        expect(err.message).toContain("ghostly escrow propose group:<group> <sats> --title <text>");
        expect(err.details).toEqual({ chat: CHAT, reason: "needs_group" });
      }
    }
    expect(escrowPropose).not.toHaveBeenCalled();
  });

  it("still proposes in a group, by its id or its name", async () => {
    const { ctx, escrowPropose } = fakeCtx();
    for (const ref of [`group:${GROUP}`, "Escrow desk"]) {
      await expect(callApi(ctx, "escrow.propose", { chat: ref, ...proposal })).resolves.toMatchObject({ escrow: { state: "proposed" } });
    }
    expect(escrowPropose.mock.calls.map(([req]) => req.linkId)).toEqual([`group:${GROUP}`, `group:${GROUP}`]);
  });
});

describe("ghostly escrow propose between two paired profiles", { timeout: 240_000 }, () => {
  let relays: { url: string; server: Server }[] = [];
  let dht: { bootstrap: string; destroy(): Promise<void> };
  let env: NodeJS.ProcessEnv;
  const running: Running[] = [];
  const alice = home("escrow-1to1-alice"), bob = home("escrow-1to1-bob");
  const as = (dir: string, ...args: string[]): Promise<Result> => ghostly(["--home", dir, ...args], { env });
  const daemon = async (dir: string): Promise<void> => {
    const started = new Running(["--home", dir, "daemon"], env);
    running.push(started);
    await started.waitFor((line) => line.daemon === "ready");
  };
  let chat = "";

  beforeAll(async () => {
    relays = await Promise.all([localRelay(), localRelay()]);
    dht = await hyperdhtTestnet();
    env = { GHOSTLY_HYPERDHT_BOOTSTRAP: dht.bootstrap, GHOSTLY_PKARR_RELAYS: relays.map((r) => r.url).join(",") };
    for (const dir of [alice, bob]) ok(await as(dir, "settings", "set", "relays", JSON.stringify(relays.map((r) => r.url))));
    await daemon(alice);
    await daemon(bob);
    const invite = ok(await as(alice, "invite", "create", "--label", "bob"));
    ok(await as(bob, "invite", "join", invite.invite as string, "--label", "alice"));
    ok(await as(alice, "chat", "wait", "bob", "--until", "live", "--timeout", "90"));
    chat = ok(await as(alice, "chat", "show", "bob")).id as string;
    // A fresh pairing greets itself once live: Bob says "👋 joined" and Alice answers. Both lines can still be on their
    // way when `chat wait` returns, so the chat history only counts as settled once both are in it.
    await vi.waitFor(
      async () => {
        const messages = ok(await as(alice, "chat", "history", "bob")).messages as { from: string; text: string }[];
        const joins = messages.filter((m) => m.text === "👋 joined").map((m) => m.from).sort();
        expect(joins).toEqual(["me", "peer"]);
      },
      { timeout: 90_000, interval: 200 },
    );
  }, 200_000);

  afterAll(async () => {
    await Promise.all(running.map((r) => r.stop()));
    await dht?.destroy();
    for (const relay of relays) relay.server.close();
  }, 30_000);

  it("refuses the 1:1 chat (exit 1, bad_request, details.chat): no escrow is kept and no card goes to the contact", async () => {
    const before = (ok(await as(alice, "chat", "history", "bob")).messages as unknown[]).length;
    for (const extra of [[], ["--arbitrator", "y".repeat(52)]]) {
      const result = await as(alice, "escrow", "propose", "bob", "50000", "--title", "Logo", "--terms", "One logo", "--network", "regtest", ...extra);
      const refused = error(result, "bad_request", 1) as { message: string; details?: unknown };
      expect(refused.message).toContain("No arbitrator can join an escrow proposed in a 1:1 chat");
      expect(refused.message).toContain("ghostly group invite <group> bob");
      expect(refused.details).toEqual({ chat, reason: "needs_group" });
      expect(Object.keys(result.json)).toEqual(["error"]);
    }
    expect(ok(await as(alice, "escrow", "list"))).toEqual({ escrows: [] });
    expect(ok(await as(bob, "escrow", "list"))).toEqual({ escrows: [] });
    expect((ok(await as(alice, "chat", "history", "bob")).messages as unknown[]).length).toBe(before);
  });

  it("proposes in a group", async () => {
    const group = ok(await as(alice, "group", "create", "Escrow desk", "--mesh")).group as string;
    const proposed = ok(await as(alice, "escrow", "propose", `group:${group}`, "50000", "--title", "Logo", "--terms", "One logo", "--network", "regtest")) as {
      escrow: { id: string; state: string; network: string };
    };
    expect(proposed.escrow).toMatchObject({ state: "proposed", network: "regtest" });
    const listed = ok(await as(alice, "escrow", "list", "--chat", `group:${group}`)) as { escrows: { id: string; linkId: string }[] };
    expect(listed.escrows.map((e) => [e.id, e.linkId])).toEqual([[proposed.escrow.id, `group:${group}`]]);
  });
});
