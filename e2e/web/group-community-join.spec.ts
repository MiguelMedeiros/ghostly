import { linkTrace, watchPageLink } from "../support/callTrace";
import { expect, test } from "../support/fixtures";

/**
 * With a member's app open, a join through a community's link takes seconds, however long that app
 * has been open. It used to take 15–22 s to get in and 26–62 s to reach a member once the app had been
 * open a minute or more (e2e/web/group-join-timing.spec.ts, `E2E_JOIN_WARM_MS=150000`): the hub's own
 * polling of knocks, lobby and beacon spent its whole relay budget, and the entry session's signaling
 * waited for what was left. Now 3–7 s and 7–12 s. The member's app is open a minute and a quarter
 * first, past that point; two people join, one right after the other. The second one's admission
 * shares the door's relay budget with the first one's (about 10 requests on each relay of the 30 a
 * minute), hence a little more room; the bounds leave room for a busy machine too. STUN is answered here (`localStun`):
 * each offer and answer waits for it, up to 5 s when Google's public servers are slow, which no bound here allows for.
 * With the local server's reflexive candidate kept (e2e/support/stun.ts), an offer gathers in 0.4 s, not 5 s: over six
 * runs on a shared machine (2026-10-03) the first joiner got in within 2.8 to 7.4 s and reached a member within 5.6 to
 * 11.7 s, the second within 3.3 to 8.4 s and 5.6 to 12.7 s. Getting in comes in two steps, about
 * 3 s or about 7.5 s (most likely the relays' polling pace), so the first joiner's bound to get in stays where it was.
 */
const JOIN_BOUND_MS = [12_000, 12_000];
const REACH_BOUND_MS = [16_000, 20_000];
const groupChat = (page: import("@playwright/test").Page) => page.getByTestId("group-chat");

/**
 * Every step the joining card shows, in order, however quickly they go by, and what its live regions say meanwhile
 * (the text of each outermost one, recorded whenever it changes): what a screen reader is told.
 */
function watchSteps(): void {
  const w = window as unknown as { __stages?: string[]; __spoken?: string[] };
  if (w.__stages) return;
  w.__stages = [];
  w.__spoken = [];
  const LIVE = "[role=status], [role=alert], [aria-live]:not([aria-live=off])";
  let last = new Map<Element, string>();
  new MutationObserver(() => {
    const stage = document.querySelector("[data-testid=group-joining-steps]")?.getAttribute("data-stage");
    if (stage && w.__stages!.at(-1) !== stage) w.__stages!.push(stage);
    if (!document.querySelector("[data-testid=group-joining]")) return;
    const now = new Map([...document.querySelectorAll(LIVE)].filter(el => !el.parentElement?.closest(LIVE)).map(el => [el, el.textContent!.trim()] as const));
    for (const [el, text] of now) if (text && last.get(el) !== text) w.__spoken!.push(text);
    last = now;
  }).observe(document, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["data-stage"] });
}
/** All the joining card may say aloud: its title before the first step, then the step just reached, once each. */
const JOIN_SAID = new Set(["Waiting to be let in", "Knock sent to the group", "A member's app is answering", "Let in: getting the group's keys"]);

test("with a member's app open a while, joining a community through its link takes seconds and shows each step", { tag: ["@feature:groups.community.join"] }, async ({ peer }) => {
  test.setTimeout(4 * 60_000);
  const [alice, bob, carol] = await Promise.all(["alice", "bob", "carol"].map(name => peer(name, { localStun: true })));
  // Each app's links, step by step, with its requests to the relays: a joiner let in that never reached the member
  // showed only that, and the requests the relays' budget held back are in no network trace.
  await Promise.all([alice, bob, carol].map(p => watchPageLink(p.page)));
  await alice.page.getByTestId("sidebar-new-more").click();
  await alice.page.getByTestId("new-group").click();
  await expect(alice.page.getByTestId("new-group-kind-community").getByRole("radio")).toBeChecked();
  await alice.page.getByTestId("new-group-name").fill("Open plaza");
  await alice.page.getByTestId("new-group-create").click();
  const shareDialog = alice.page.getByTestId("group-share-dialog");
  const url = await shareDialog.getByTestId("group-link-url").inputValue();
  await shareDialog.getByTestId("group-share-done").click();
  // Open past the first minute: its relay budget in the steady state of a hub's polling.
  await alice.page.waitForTimeout(75_000);

  try {
    for (const [joiner, members, n] of [[bob, 2, 0], [carol, 3, 1]] as const) await joins(joiner, members, n);
  } catch (error) {
    for (const p of [alice, bob, carol]) await test.info().attach(`${p.name}-link-trace.txt`, { body: await linkTrace({ kind: "web", ...p }).catch(e => `(no trace: ${e})`), contentType: "text/plain" });
    throw error;
  }

  async function joins(joiner: typeof bob, members: number, n: number): Promise<void> {
    await joiner.page.addInitScript(watchSteps);
    await joiner.page.evaluate(watchSteps);
    const started = Date.now();
    await joiner.page.goto(url);
    await expect(groupChat(joiner.page)).toHaveAttribute("data-status", "active", { timeout: JOIN_BOUND_MS[n] });
    const joined = Date.now() - started;
    // A hub at least (the member who let it in): the others come through it.
    await expect(joiner.page.getByTestId("group-members")).toContainText(`${members} members · connected`, { timeout: REACH_BOUND_MS[n] });
    const reached = Date.now() - started;
    console.log(`  ${joiner.name} joined in ${joined} ms, reached a member in ${reached} ms`);
    expect(joined).toBeLessThan(JOIN_BOUND_MS[n]);
    expect(reached).toBeLessThan(REACH_BOUND_MS[n]);
    // The steps went forward only, and the card said something before the group opened.
    const stages = await joiner.page.evaluate(() => (window as unknown as { __stages: string[] }).__stages);
    const order = ["knocking", "knocked", "answered", "admitted"];
    expect(stages.length).toBeGreaterThan(0);
    expect(stages.map(s => order.indexOf(s))).toEqual(stages.map(s => order.indexOf(s)).sort((a, b) => a - b));
    // A screen reader was told each step reached in a few words, once: never the whole card with Cancel joining again.
    const spoken = await joiner.page.evaluate(() => (window as unknown as { __spoken: string[] }).__spoken);
    console.log(`  ${joiner.name} was told, while joining: ${JSON.stringify(spoken)}`);
    expect(spoken.filter(text => !JOIN_SAID.has(text))).toEqual([]);
    expect(spoken).toEqual([...new Set(spoken)]);
    await expect(alice.page.getByTestId("group-members")).toContainText(`${members} members`);
    // The connection control speaks for the group, through its hub: connected with three members as with two (counted
    // per member, the third person read "1 of 2 reachable" with a warning dot).
    await expect(joiner.page.getByTestId("group-connection-options")).toHaveAttribute("data-state", "connected");
    await expect(joiner.page.getByTestId("group-connection-options")).toHaveAccessibleName(/Connected to the group/);
  }
});
