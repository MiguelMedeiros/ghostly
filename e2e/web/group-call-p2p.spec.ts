import type { BrowserContext } from "@playwright/test";
import { expect, openApp, openProfilePage, test, type Peer, type PeerOptions } from "../support/fixtures";
import { shareTestPattern } from "../support/sealProbe";

/**
 * A group's call with no call node (WISP 603), end to end between browsers that never pair and with no SFU, no LiveKit
 * and no token server: a private group's members (`group-mesh/1`) call each other directly, their presence and signals
 * sealed on the group's edges, and a community without a call node (`group-community/1`) does the same with its frames
 * passed on live by its hubs. Join call says how many are in it before anyone joins; camera and a shared screen go at
 * once; the call goes on in its small window while another chat is open; whoever leaves the call or is removed from the
 * group goes from everyone's window; and with Hide my IP on and no TURN server to go through, nothing is joined.
 */
test.describe.configure({ timeout: 10 * 60_000 });

/** Who is in the call, as Join call describes it: each name isolated (U+2068 … U+2069) in the sentence. */
const IN_CALL_ALICE = /^In the call: \W?Alice\W?$/;

const groupChat = (peer: Peer) => peer.page.getByTestId("group-chat");
/** Opens a group from the chat list: its row, by its name. */
const openRow = (peer: Peer, name: string) => peer.page.getByTestId("sidebar").getByTestId("group-row").filter({ hasText: name }).click();
const wallpaper = (peer: Peer) => peer.page.locator(".chat-wallpaper");
const callButton = (peer: Peer) => peer.page.getByTestId("p2p-group-call-join");
const faces = (peer: Peer) => peer.page.locator('[data-testid="group-call-tile"][data-kind="face"]');
const tile = (peer: Peer, identity: string, kind: "face" | "screen") =>
  peer.page.locator(`[data-testid="group-call-tile"][data-identity="${identity}"][data-kind="${kind}"]`);

/** The tile's video plays: a picture with a size, and its time moving on. */
async function plays(peer: Peer, identity: string, kind: "face" | "screen"): Promise<void> {
  const video = tile(peer, identity, kind).locator("video");
  await expect(video).toHaveCount(1, { timeout: 30_000 });
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.videoWidth), { timeout: 30_000 }).toBeGreaterThan(0);
  const at = await video.evaluate((v: HTMLVideoElement) => v.currentTime);
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime), { timeout: 15_000 }).toBeGreaterThan(at);
}

/** How many of the others this member hears: remote microphones playing, each in its own <audio>. */
const hearing = (peer: Peer): Promise<number> =>
  peer.page.getByTestId("group-call-audio").evaluateAll((els) => (els as HTMLAudioElement[]).filter((el) => el.srcObject && !el.paused).length);

/** This member's key in the call: the identity of its own tile, the one named You. */
const ownKey = async (peer: Peer): Promise<string> =>
  (await faces(peer).filter({ has: peer.page.getByText("You", { exact: true }) }).getAttribute("data-identity"))!;

async function setName(peer: Peer, name: string): Promise<void> {
  await openProfilePage(peer.page);
  await peer.page.getByTestId("account-nickname").fill(name);
  await expect(peer.page.getByTestId("account-nickname")).toHaveValue(name);
  await peer.page.goBack();
  await expect(peer.page.getByTitle("New Chat")).toBeVisible();
}

/** New group: a private one (`group-mesh/1`) or a community, the default, with no call node. Its link. */
async function newGroup(peer: Peer, name: string, kind: "mesh" | "community"): Promise<string> {
  await peer.page.getByTestId("sidebar-new-more").click();
  await peer.page.getByTestId("new-group").click();
  await peer.page.getByTestId("new-group-name").fill(name);
  if (kind === "mesh") await peer.page.getByTestId("new-group-kind-mesh").click();
  await peer.page.getByTestId("new-group-create").click();
  const url = await peer.page.getByTestId("group-share-dialog").getByTestId("group-link-url").inputValue();
  await peer.page.getByTestId("group-share-done").click();
  await expect(peer.page.getByTestId("group-name")).toHaveText(name);
  return url;
}

async function join(peer: Peer, url: string): Promise<void> {
  await peer.page.goto(url);
  await expect(groupChat(peer)).toHaveAttribute("data-status", "active", { timeout: 180_000 });
}

/** Start call or Join call pressed: the call's window opens. */
async function enter(peer: Peer): Promise<void> {
  await callButton(peer).click();
  await expect(peer.page.getByTestId("group-call")).toBeVisible({ timeout: 30_000 });
}

/** A private group of three named members, every edge up: Alice made it, Bob and Carol joined by its link. */
async function privateGroupOfThree(peer: (name: string, options?: PeerOptions) => Promise<Peer>, aliceOptions: PeerOptions = {}): Promise<[Peer, Peer, Peer]> {
  const [alice, bob, carol] = await Promise.all([peer("alice", aliceOptions), peer("bob"), peer("carol")]);
  await Promise.all([setName(alice, "Alice"), setName(bob, "Bob"), setName(carol, "Carol")]);
  const url = await newGroup(alice, "Thursday", "mesh");
  for (const p of [bob, carol]) await join(p, url);
  for (const p of [alice, bob, carol]) await expect(p.page.getByTestId("group-members")).toContainText("2 of 2 reachable", { timeout: 120_000 });
  return [alice, bob, carol];
}

test("three members of a private group call each other directly: Join call says how many, camera and screen at once, and the call goes on in its small window in another chat", { tag: ["@feature:calls.group.p2p"] }, async ({ peer }) => {
  // Alice's screen is a test pattern on a canvas (Chromium's fake screen comes with its picker's choices).
  const [alice, bob, carol] = await privateGroupOfThree(peer, { beforeOpen: (context: BrowserContext) => shareTestPattern(context) });
  // Bob has another chat to go to during the call; he is back on the group after.
  await newGroup(bob, "Elsewhere", "mesh");
  await openRow(bob, "Thursday");
  await expect(bob.page.getByTestId("group-name")).toHaveText("Thursday");

  // Nobody in the call: Start call, for all three. No call node is asked: a private group has none.
  for (const p of [alice, bob, carol]) {
    await expect(callButton(p)).toHaveAttribute("data-call", "off");
    await expect(callButton(p)).toHaveAccessibleName("Start call");
    await expect(p.page.getByTestId("group-call-join")).toHaveCount(0);
  }

  // Alice starts it: Bob and Carol see Join call (1), and who is in it.
  await enter(alice);
  await expect(callButton(alice)).toHaveAttribute("data-call", "joined");
  for (const p of [bob, carol]) {
    await expect(callButton(p)).toHaveAccessibleName("Join call (1)", { timeout: 60_000 });
    await expect(callButton(p)).toHaveAttribute("data-call", "on");
    await expect(callButton(p)).toHaveAccessibleDescription(IN_CALL_ALICE);
  }
  // Bob joins: Carol's says two.
  await enter(bob);
  await expect(callButton(carol)).toHaveAccessibleName("Join call (2)", { timeout: 60_000 });
  await enter(carol);

  // All three see the three faces and hear the other two, each over a connection of its own.
  const callers = [alice, bob, carol];
  for (const p of callers) {
    await expect(faces(p)).toHaveCount(3, { timeout: 60_000 });
    await expect.poll(() => hearing(p), { timeout: 60_000 }).toBe(2);
  }
  const [a, b, c] = await Promise.all(callers.map(ownKey));
  expect(new Set([a, b, c]).size).toBe(3);

  // Alice turns her camera on, then shares her screen: Bob and Carol get both at once, the screen large.
  await alice.page.getByTestId("group-call-camera").click();
  for (const p of [bob, carol]) await plays(p, a, "face");
  await alice.page.getByTestId("group-call-screen").click();
  for (const p of [bob, carol]) {
    await expect(p.page.getByTestId("group-call-stage")).toBeVisible({ timeout: 30_000 });
    await plays(p, a, "screen");
    await plays(p, a, "face");
  }

  // She stops sharing: back to the grid of three faces, her camera still on, nobody's screen left.
  await alice.page.getByTestId("group-call-screen").click();
  for (const p of [bob, carol]) {
    await expect(p.page.getByTestId("group-call-stage")).toHaveCount(0, { timeout: 30_000 });
    await expect(p.page.getByTestId("group-call-grid")).toBeVisible();
    await expect(p.page.locator('[data-testid="group-call-tile"][data-kind="screen"]')).toHaveCount(0);
    await expect(faces(p)).toHaveCount(3);
    await plays(p, a, "face");
  }

  // Bob makes the window small and opens his other chat: the call goes on in its small window, everyone still in it.
  await bob.page.getByTestId("group-call-minimize").click();
  await expect(bob.page.getByTestId("group-call")).toHaveAttribute("data-mini", "true");
  await openRow(bob, "Elsewhere");
  await expect(bob.page.getByTestId("group-name")).toHaveText("Elsewhere");
  const small = bob.page.getByTestId("group-call");
  await expect(small).toBeVisible();
  await expect(small).toHaveAttribute("data-mini", "true");
  await expect(small).toHaveAttribute("data-count", "3");
  await expect.poll(() => hearing(bob), { timeout: 30_000 }).toBe(2);
  for (const p of [alice, carol]) {
    await expect(faces(p)).toHaveCount(3);
    expect(await hearing(p)).toBe(2);
  }
  // Its button takes him back to the group, the call still on; there it opens whole again.
  await bob.page.getByTestId("group-call-minimize").click();
  await expect(bob.page.getByTestId("group-name")).toHaveText("Thursday");
  await expect(small).toHaveAttribute("data-mini", "true");
  await bob.page.getByTestId("group-call-minimize").click();
  await expect(small).toHaveAttribute("data-mini", "false");
  await expect(faces(bob)).toHaveCount(3);
  await expect.poll(() => hearing(bob), { timeout: 30_000 }).toBe(2);
});

test("whoever leaves a private group's call, or is removed from the group, goes from the others' windows at once; the others stay connected", { tag: ["@feature:calls.group.p2p"] }, async ({ peer }) => {
  const [alice, bob, carol] = await privateGroupOfThree(peer);
  const callers = [alice, bob, carol];
  await enter(alice);
  for (const p of [bob, carol]) {
    await expect(callButton(p)).toHaveAttribute("data-call", "on", { timeout: 60_000 });
    await enter(p);
  }
  for (const p of callers) {
    await expect(faces(p)).toHaveCount(3, { timeout: 60_000 });
    await expect.poll(() => hearing(p), { timeout: 60_000 }).toBe(2);
  }
  const c = await ownKey(carol);

  // Carol leaves the call: her tile and her voice go from Alice's and Bob's windows, who still hear each other.
  await carol.page.getByTestId("group-call-leave").click();
  await expect(carol.page.getByTestId("group-call")).toHaveCount(0);
  for (const p of [alice, bob]) {
    await expect(tile(p, c, "face")).toHaveCount(0, { timeout: 15_000 });
    await expect(faces(p)).toHaveCount(2);
    await expect.poll(() => hearing(p), { timeout: 15_000 }).toBe(1);
  }
  await expect(callButton(carol)).toHaveAccessibleName("Join call (2)", { timeout: 30_000 });

  // She joins again, and the admin removes her from the group: she is out of the call, and gone from the others'.
  await enter(carol);
  for (const p of callers) await expect(faces(p)).toHaveCount(3, { timeout: 60_000 });
  await alice.page.getByTestId("group-call-minimize").click();
  await expect(alice.page.getByTestId("group-call")).toHaveAttribute("data-mini", "true");
  await alice.page.getByTestId("group-members").click();
  const members = alice.page.getByTestId("group-members-dialog");
  await members.getByTestId("group-member").filter({ hasText: "Carol" }).getByTestId("group-remove-member").click();
  await alice.page.getByTestId("group-remove-confirm").click();
  await expect(members.getByTestId("group-member").filter({ hasText: "Carol" })).toHaveCount(0, { timeout: 30_000 });
  await alice.page.keyboard.press("Escape");
  await expect(members).toHaveCount(0);
  await alice.page.getByTestId("group-call-minimize").click();
  await expect(alice.page.getByTestId("group-call")).toHaveAttribute("data-mini", "false");
  await expect(carol.page.getByTestId("group-call")).toHaveCount(0, { timeout: 60_000 });
  for (const p of [alice, bob]) {
    await expect(tile(p, c, "face")).toHaveCount(0, { timeout: 60_000 });
    await expect(faces(p)).toHaveCount(2);
    await expect.poll(() => hearing(p), { timeout: 15_000 }).toBe(1);
  }
  await expect(callButton(carol)).toHaveCount(0);
});

test("a community with no call node calls directly too: Join call (1) reaches a member live, and no call frame is kept in the chat", { tag: ["@feature:calls.group.p2p"] }, async ({ peer }) => {
  const [alice, bob] = await Promise.all([peer("alice"), peer("bob")]);
  await Promise.all([setName(alice, "Alice"), setName(bob, "Bob")]);
  const url = await newGroup(alice, "Plaza", "community");
  await join(bob, url);
  // No call node named: the call button is the direct one, never the node's.
  for (const p of [alice, bob]) {
    await expect(callButton(p)).toHaveAccessibleName("Start call", { timeout: 60_000 });
    await expect(p.page.getByTestId("group-call-join")).toHaveCount(0);
  }
  const box = alice.page.getByPlaceholder("Message…");
  await expect(box).toBeEnabled({ timeout: 120_000 });
  await box.fill("Before the call");
  await box.press("Enter");
  await expect(wallpaper(bob).getByText("Before the call", { exact: true })).toBeVisible({ timeout: 120_000 });

  await enter(alice);
  await expect(callButton(bob)).toHaveAccessibleName("Join call (1)", { timeout: 60_000 });
  await expect(callButton(bob)).toHaveAccessibleDescription(IN_CALL_ALICE);
  await enter(bob);
  for (const p of [alice, bob]) {
    await expect(faces(p)).toHaveCount(2, { timeout: 60_000 });
    await expect.poll(() => hearing(p), { timeout: 60_000 }).toBe(1);
  }
  const b = await ownKey(bob);

  // Bob leaves, then Alice: Start call again for both.
  await bob.page.getByTestId("group-call-leave").click();
  await expect(tile(alice, b, "face")).toHaveCount(0, { timeout: 15_000 });
  await alice.page.getByTestId("group-call-leave").click();
  await expect(callButton(bob)).toHaveAccessibleName("Start call", { timeout: 60_000 });

  // The call's frames went live and were never kept: the chat holds the one text, also once Bob opens it again.
  for (const p of [alice, bob]) await expect(wallpaper(p).getByTestId("message-text")).toHaveCount(1);
  await openApp(bob.page, bob.name, () => bob.page.reload());
  await expect(groupChat(bob)).toHaveAttribute("data-status", "active", { timeout: 120_000 });
  await expect(wallpaper(bob).getByText("Before the call", { exact: true })).toBeVisible();
  await expect(wallpaper(bob).getByTestId("message-text")).toHaveCount(1);
});

/** Every WebRTC connection the page makes: its ICE policy and the candidates it gathered. Before the page opens. */
async function recordConnections(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    const connections: { policy?: string; candidates: string[] }[] = [];
    (window as unknown as { connections: typeof connections }).connections = connections;
    const Native = window.RTCPeerConnection;
    window.RTCPeerConnection = class extends Native {
      constructor(config?: RTCConfiguration) {
        super(config);
        const seen = { policy: config?.iceTransportPolicy, candidates: [] as string[] };
        connections.push(seen);
        this.addEventListener("icecandidate", (event) => { if (event.candidate?.candidate) seen.candidates.push(event.candidate.candidate); });
      }
    };
  });
}

test("with Hide my IP on and no TURN server to go through, Start call joins nothing and says why", { tag: ["@feature:calls.group.p2p"] }, async ({ peer }) => {
  const alice = await peer("alice", { beforeOpen: recordConnections });
  const page = alice.page;
  await newGroup(alice, "Hidden", "mesh");
  const group = new URL(page.url()).hash;
  await expect(callButton(alice)).toHaveAccessibleName("Start call");
  await expect(callButton(alice)).not.toHaveAttribute("aria-disabled", "true");

  // Hide my IP on, through a TURN server. Then its credential is gone, as a profile restored from a backup has it
  // (backups leave it out): Hide my IP stays on, and there is no TURN server a call can go through.
  await page.goto("/#/settings/network");
  await page.getByPlaceholder("turn:turn.example.org:3478").fill("turn:127.0.0.1:9");
  await page.getByPlaceholder("Username").fill("ghost");
  await page.getByPlaceholder("Credential").fill("s3cret-boo");
  await page.getByTestId("network-save").click();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  await page.getByTestId("network-relay-only").click();
  await expect(page.getByTestId("network-relay-only")).toHaveAttribute("aria-checked", "true");
  await page.evaluate(() => new Promise<void>((resolve, reject) => {
    const request = indexedDB.open("ghostly");
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      const settings = db.transaction("settings", "readwrite").objectStore("settings");
      const read = settings.get("settings");
      read.onsuccess = () => {
        const stored = read.result as { iceServers?: { credential?: string }[] };
        for (const server of stored.iceServers ?? []) delete server.credential;
        const write = settings.put(stored, "settings");
        write.onsuccess = () => { db.close(); resolve(); };
        write.onerror = () => reject(write.error);
      };
      read.onerror = () => reject(read.error);
    };
  }));
  await page.goto(`/${group}`);
  await openApp(page, alice.name, () => page.reload());
  await page.goto("/#/settings/network");
  await expect(page.getByTestId("network-relay-only")).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("network-turn-field")).toContainText("Enter the credential again: backups leave it out.");

  // On the group: Start call is off and says why, and pressed it joins nothing and makes no connection.
  await page.goto(`/${group}`);
  await expect(groupChat(alice)).toHaveAttribute("data-status", "active", { timeout: 60_000 });
  const button = callButton(alice);
  await expect(button).toHaveAccessibleName("Start call");
  await expect(button).toHaveAttribute("aria-disabled", "true");
  await expect(page.getByTestId("p2p-group-call-info")).toBeVisible();
  const connections = () => page.evaluate(() => (window as unknown as { connections: { policy?: string; candidates: string[] }[] }).connections.map((c) => ({ ...c, candidates: [...c.candidates] })));
  const before = (await connections()).length;
  await button.click({ force: true });
  const notice = page.getByTestId("p2p-group-call-problem-notice");
  await expect(notice).toContainText("Can't join while Hide my IP is on");
  await expect(notice).toContainText("Hide my IP sends calls through your TURN server, and none is set. Add one in Settings, Network, or turn Hide my IP off.");
  await expect(page.getByTestId("p2p-group-call-retry")).toHaveCount(0);
  await page.waitForTimeout(3_000);
  await expect(page.getByTestId("group-call")).toHaveCount(0);
  await expect(button).toHaveAttribute("data-call", "off");
  const made = await connections();
  expect(made.length).toBe(before);
  // Whatever this page connected since Hide my IP went on went through relays alone: no address of this device given out.
  for (const c of made) {
    expect(c.policy).toBe("relay");
    expect(c.candidates.filter((candidate) => !/ typ relay /.test(candidate))).toEqual([]);
  }
});
