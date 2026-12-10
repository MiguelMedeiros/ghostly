// covers: headless.groups
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LinkView } from "@ghostly/browser/shared/types";
import type { ApiContext } from "../src/api";

const CHAT = "chatErin";
const NO_GROUPS = "Their app does not take part in groups: they need an updated Ghostly first.";

/** A one-shot whose chat with Erin is open, and whose engine refuses an invite as `refusals` says, then sends it. */
function oneShot(refusals: number) {
  const link = { id: CHAT, peerNick: "erin", dataLink: "open", deliveryMode: "auto" } as unknown as LinkView;
  let tries = 0;
  const ctx = { mode: "one-shot", runtime: { server: { node: { chatView: (id: string) => (id === CHAT ? link : undefined) } } } } as unknown as ApiContext;
  const run = async () => {
    if (++tries <= refusals) throw new Error(NO_GROUPS);
    return { id: "group1" };
  };
  return { ctx, run, tries: () => tries };
}

/**
 * A one-shot `group invite` right after its chat connected, before the contact's groups hello came: the engine refused
 * it as an old app ("does not take part in groups") and the one-shot answered that at once, to a contact that takes
 * part in groups. It waits for the hello now, within the same bounded wait, and says the engine's refusal when it never
 * comes (an old app).
 */
describe("a one-shot invite over a chat open without the contact's groups hello yet", () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });

  it("is tried again until the hello came, and sent once", async () => {
    const { linkFirst } = await import("../src/linkFirst");
    const { ctx, run, tries } = oneShot(2);
    await expect(linkFirst(ctx, "group.invite", { group: "Desk", chat: CHAT }, run)).resolves.toEqual({ id: "group1" });
    expect(tries()).toBe(3);
  });

  it("says the engine's refusal when the hello never comes within the wait", async () => {
    vi.stubEnv("GHOSTLY_TEST_ONE_SHOT_LINK_MS", "1200");
    const { linkFirst } = await import("../src/linkFirst");
    const { ctx, run, tries } = oneShot(Infinity);
    const started = Date.now();
    await expect(linkFirst(ctx, "group.invite", { group: "Desk", chat: CHAT }, run)).rejects.toThrow(NO_GROUPS);
    expect(Date.now() - started).toBeGreaterThanOrEqual(1000);
    expect(tries()).toBeGreaterThan(1);
  });

  it("refuses any other method's old-app answer at once, as before", async () => {
    const { linkFirst } = await import("../src/linkFirst");
    const { ctx, run, tries } = oneShot(1);
    await expect(linkFirst(ctx, "group.accept", { group: "Desk" }, run)).rejects.toThrow(NO_GROUPS);
    expect(tries()).toBe(1);
  });
});
