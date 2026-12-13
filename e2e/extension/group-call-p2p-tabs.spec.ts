import { expect, test } from "../support/extension";
import type { Peer } from "../support/fixtures";

// covers: calls.group.p2p

/**
 * The extension's tabs share one peer, which holds one session of this side in a group's direct call (WISP 603 § One
 * session) until it has not been heard for 30 s. A tab in the call that was reloaded or closed ran no cleanup and sent
 * no leave: for up to 30 s every tab said the call was on in another tab, the reloaded one too, and the other members
 * saw a call nobody was in. The page says it leaves as it goes now, and the call is free at once.
 */
test.describe.configure({ timeout: 10 * 60_000 });

/** Well under the 22-31 s the peer took to let a silent session go. */
const AT_ONCE = 10_000;

const groupChat = (peer: Peer) => peer.page.getByTestId("group-chat");
const callButton = (peer: Peer) => peer.page.getByTestId("p2p-group-call-join");

async function enter(peer: Peer): Promise<void> {
  await callButton(peer).click();
  await expect(peer.page.getByTestId("group-call")).toBeVisible({ timeout: 30_000 });
  await expect(callButton(peer)).toHaveAttribute("data-call", "joined");
}

test("a tab in a group's direct call that is reloaded or closed leaves it at once: the other tab and the other member see the call free", { tag: ["@client:extension", "@client:web", "@feature:extension.engine", "@feature:calls.group.p2p"] }, async ({ extensionPeer, webPeer }) => {
  const [ext, web] = await Promise.all([extensionPeer("p2p-call-tabs"), webPeer("p2p-call-tabs-member")]);
  // A private group the extension makes, and the web member joins by its link (the hash, on the web app's address).
  await ext.page.getByTestId("sidebar-new-more").click();
  await ext.page.getByTestId("new-group").click();
  await ext.page.getByTestId("new-group-name").fill("Tabs");
  await ext.page.getByTestId("new-group-kind-mesh").click();
  await ext.page.getByTestId("new-group-create").click();
  const url = await ext.page.getByTestId("group-share-dialog").getByTestId("group-link-url").inputValue();
  await ext.page.getByTestId("group-share-done").click();
  await web.page.goto(`/${new URL(url).hash}`);
  await expect(groupChat(web)).toHaveAttribute("data-status", "active", { timeout: 180_000 });
  for (const p of [ext, web]) await expect(p.page.getByTestId("group-members")).toContainText("1 of 1 reachable", { timeout: 120_000 });
  const second = { ...ext, page: await ext.context.newPage() };
  await second.page.goto(ext.page.url());
  await expect(groupChat(second)).toHaveAttribute("data-status", "active", { timeout: 60_000 });

  // The first tab starts the call: the second says it is on in another tab, the web member sees it on.
  await enter(ext);
  await expect(callButton(second)).toHaveAttribute("data-call", "elsewhere", { timeout: 30_000 });
  await expect(callButton(web)).toHaveAttribute("data-call", "on", { timeout: 60_000 });

  // Reloaded: the call is free for both tabs and for the web member at once.
  await ext.page.reload();
  await expect(groupChat(ext)).toHaveAttribute("data-status", "active", { timeout: 60_000 });
  for (const p of [ext, second, web]) await expect(callButton(p)).toHaveAttribute("data-call", "off", { timeout: AT_ONCE });

  // The second tab starts it again, and is closed: the same.
  await enter(second);
  await expect(callButton(ext)).toHaveAttribute("data-call", "elsewhere", { timeout: 30_000 });
  await expect(callButton(web)).toHaveAttribute("data-call", "on", { timeout: 60_000 });
  await second.page.close({ runBeforeUnload: true });
  for (const p of [ext, web]) await expect(callButton(p)).toHaveAttribute("data-call", "off", { timeout: AT_ONCE });
  // And the first tab can join it at once.
  await enter(ext);
  await expect(callButton(web)).toHaveAttribute("data-call", "on", { timeout: 60_000 });
});
