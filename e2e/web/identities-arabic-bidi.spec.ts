import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { composerRow } from "../support/composer";
import { expect, test, type Peer } from "../support/fixtures";
import { shareIdentity } from "../support/identities";
import { pair } from "../support/paired";
import { testSshKey, type TestSshKey } from "../support/ssh";

let keys: TestSshKey[] = [];
test.afterEach(() => {
  for (const k of keys) k.dispose();
  keys = [];
});

async function setLanguage(page: Page, language: "en" | "ar") {
  await page.evaluate(lang => {
    const settings = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
    localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...settings, language: lang }));
  }, language);
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("dir", language === "ar" ? "rtl" : "ltr");
}

/** Horizontal center x of the first occurrence of `needle` inside `locator`'s text nodes. */
async function substringCenterX(locator: Locator, needle: string): Promise<number> {
  return locator.evaluate((root, sub) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const value = node.nodeValue ?? "";
      const idx = value.indexOf(sub);
      if (idx >= 0) {
        const range = document.createRange();
        range.setStart(node, idx);
        range.setEnd(node, idx + sub.length);
        const rect = range.getBoundingClientRect();
        if (rect.width > 0) return rect.left + rect.width / 2;
      }
    }
    throw new Error(`Substring ${JSON.stringify(sub)} not found in ${root.textContent}`);
  }, needle);
}

async function stubGitHub(peer: Peer, publicKey: string) {
  await peer.context.route("https://api.github.com/**", route => {
    const login = /^https:\/\/api\.github\.com\/users\/([^/]+)\/keys\?per_page=100$/.exec(route.request().url())?.[1];
    return login === "octo-cat"
      ? route.fulfill({ status: 200, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: JSON.stringify([{ id: 1, key: publicKey }]) })
      : route.fulfill({ status: 404, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: '{"message":"Not Found"}' });
  });
}

test(
  "in Arabic, ID card faces, shared-chat names, Public DID short handles/URLs, and composer picker hints keep their natural direction",
  { tag: ["@feature:proofs.deck", "@feature:proofs.composer", "@feature:proofs.page", "@feature:proofs.did", "@feature:app.i18n"] },
  async ({ peer }) => {
    const mine = testSshKey();
    keys.push(mine);

    const [alice, bob] = await Promise.all([
      peer("bidi-alice", { offlineMainnet: true }),
      peer("bidi-bob", { offlineMainnet: true }),
    ]);
    await stubGitHub(alice, mine.publicKey);
    await stubGitHub(bob, mine.publicKey);

    await alice.page.goto("/#/profile");
    await alice.page.getByTestId("account-nickname").fill("Alice!");
    await bob.page.goto("/#/profile");
    await bob.page.getByTestId("account-nickname").fill("Bob!");

    await pair(alice, bob);
    const chatHash = await alice.page.evaluate(() => location.hash);

    // Add both a raw SSH key proof ("مفتاح SSH") and a GitHub SSH proof ("@octo-cat", listed in Public DID).
    await alice.page.evaluate(() => { location.hash = "#/identities"; });
    await alice.page.getByTestId("identities-new").click();
    const addSsh = alice.page.getByTestId("add-identity");
    await addSsh.getByTestId("add-identity-ssh").click();
    await addSsh.getByTestId("add-identity-subject").fill(mine.publicKey);
    await addSsh.getByTestId("add-identity-start").click();
    const sshStatement = (await addSsh.getByTestId("add-identity-copy-1").textContent())!;
    await addSsh.getByTestId("add-identity-paste").fill(mine.sign(sshStatement));
    await addSsh.getByTestId("add-identity-finish").click();
    await expect(addSsh).toHaveCount(0);

    await alice.page.getByTestId("identities-new").click();
    const addGh = alice.page.getByTestId("add-identity");
    await addGh.getByTestId("add-identity-ssh-github").click();
    await addGh.getByTestId("add-identity-subject").fill("octo-cat");
    await addGh.getByTestId("add-identity-start").click();
    const ghStatement = (await addGh.getByTestId("add-identity-copy-1").textContent())!;
    await addGh.getByTestId("add-identity-paste").fill(mine.sign(ghStatement));
    await addGh.getByTestId("add-identity-finish").click();
    await expect(addGh).toHaveCount(0);

    // Share the SSH key proof with Bob! in English first.
    await alice.page.evaluate(h => { location.hash = h; }, chatHash);
    await shareIdentity(alice, "SHA256:");

    const shotsDir = process.env.E2E_SHOTS_DIR;
    if (shotsDir) {
      mkdirSync(shotsDir, { recursive: true });
      await alice.page.evaluate(() => { location.hash = "#/identities"; });
      await alice.page.getByTestId("identity-proof").filter({ hasText: "SHA256:" }).click();
      await expect(alice.page.getByTestId("identity-shared-chat")).toBeVisible();
      await alice.page.screenshot({ path: join(shotsDir, "identities-en.png") });
    }

    // Switch to Arabic and inspect Identities -> Yours (SSH card + shared-chat), Ghostly card -> Public DID, and chat composer picker.
    await setLanguage(alice.page, "ar");
    await alice.page.evaluate(() => { location.hash = "#/identities"; });
    const sshCard = alice.page.getByTestId("identity-proof").filter({ hasText: "SHA256:" });
    await sshCard.click();
    const sharedRow = alice.page.getByTestId("identity-shared-chat");
    await expect(sharedRow).toBeVisible();

    if (shotsDir) {
      await alice.page.screenshot({ path: join(shotsDir, "identities-deck-ar.png") });
    }

    const sshProvider = sshCard.locator(".id-card-provider");
    const arabicWordX = await substringCenterX(sshProvider, "مفتاح");
    const latinTokenX = await substringCenterX(sshProvider, "SSH");

    const ghCard = alice.page.getByTestId("identity-proof").filter({ hasText: "octo-cat" });
    await ghCard.click();
    const ghProvider = ghCard.locator(".id-card-provider");
    const ghArabicX = await substringCenterX(ghProvider, "مفتاح");
    const ghSshX = await substringCenterX(ghProvider, "SSH");
    await sshCard.click();

    const bobX = await substringCenterX(sharedRow, "Bob");
    const bangX = await substringCenterX(sharedRow, "!");

    // Check Ghostly card -> ghost row name "Alice!" and Public DID row for GitHub (مفتاح SSH) + octo-cat.
    await alice.page.getByTestId("identity-ghostly").click();
    const ghostlyRowName = alice.page.getByTestId("identity-ghostly-name");
    const aliceNameX = await substringCenterX(ghostlyRowName, "Alice");
    const aliceBangX = await substringCenterX(ghostlyRowName, "!");

    const didRow = alice.page.getByTestId("did-identity");
    await didRow.scrollIntoViewIfNeeded();
    await expect(didRow).toBeVisible();

    if (shotsDir) {
      await didRow.screenshot({ path: join(shotsDir, "public-did-ar.png") });
    }

    const didUrl = didRow.locator("p").nth(1);
    const httpsX = await substringCenterX(didUrl, "https://");
    const octoUrlX = await substringCenterX(didUrl, "/octo-cat");

    // Check composer + -> Identity picker: Ghostly card hint ("Alice!") and SSH card face.
    await alice.page.evaluate(h => { location.hash = h; }, chatHash);
    await (await composerRow(alice.page, "composer-identities-button")).click();
    const picker = alice.page.getByTestId("composer-identities");
    await expect(picker).toBeVisible();
    const hint = picker.getByTestId("composer-identity-hint");
    await expect(hint).toBeVisible();
    const hintAliceX = await substringCenterX(hint, "Alice");
    const hintBangX = await substringCenterX(hint, "!");

    if (shotsDir) {
      await picker.screenshot({ path: join(shotsDir, "composer-picker-ar.png") });
    }

    // In Arabic ("مفتاح SSH" = "SSH key"), "مفتاح" sits to the right of "SSH" on both SSH and GitHub (مفتاح SSH) cards.
    expect(arabicWordX, "IdCardFace provider label 'مفتاح SSH' places Arabic word right of SSH").toBeGreaterThan(latinTokenX);
    expect(ghArabicX, "IdCardFace provider label 'GitHub (مفتاح SSH)' places Arabic word right of SSH").toBeGreaterThan(ghSshX);
    // In "Bob!", "Bob" sits to the left of "!".
    expect(bobX, "identity-shared-chat 'Bob!' keeps '!' on the right of 'Bob'").toBeLessThan(bangX);
    // In "Alice!" on the Ghostly panel row, "Alice" sits to the left of "!".
    expect(aliceNameX, "identity-ghostly-name 'Alice!' keeps '!' on the right of 'Alice'").toBeLessThan(aliceBangX);
    // In PublicDid, https://github.com/octo-cat flows left to right.
    expect(httpsX, "PublicDid publicUri flows left to right").toBeLessThan(octoUrlX);
    // In ComposerIdentityPicker Ghostly hint, "Alice!" keeps "!" on the right of "Alice".
    expect(hintAliceX, "ComposerIdentityPicker hintSees 'Alice!' keeps '!' on the right of 'Alice'").toBeLessThan(hintBangX);
  },
);
