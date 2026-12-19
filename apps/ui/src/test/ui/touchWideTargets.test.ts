import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// covers: app.mobile-layout, app.accessibility

/**
 * On a touch screen 768 px wide or more (a phone on its side, a tablet), a thumb's target is 44 px, as on a phone held
 * upright. These screens grew theirs with `max-md:` alone, so there they stayed at the mouse's size: a wallet's Send,
 * Pay and Max, the update banner's Reload and ×, the install hint, Tasks, Apps, Saved, a device's standby, Profile's
 * Remove picture, Share's list and the escrow studio. `touch:` is `(width < 768px), (pointer: coarse)` (index.css).
 * happy-dom lays nothing out, so this pins the classes; the measure is a browser's (e2e `smallTargets`).
 */
const SRC = join(fileURLToPath(import.meta.url), "../../..");

const FILES = [
  // Money first.
  "components/wallet/ui.tsx",
  "components/wallet/CashuWallet.tsx",
  "components/wallet/TestCoins.tsx",
  "components/wallet/LightningAddressPay.tsx",
  "components/wallet/CashuOnchainWithdraw.tsx",
  "components/ConfirmRealMoney.tsx",
  "components/PayExternally.tsx",
  "components/UpdateBanner.tsx",
  "components/InstallApp.tsx",
  "components/saved/SidebarSaved.tsx",
  "components/tasks/SidebarTasks.tsx",
  "pages/Tasks.tsx",
  "pages/Apps.tsx",
  "components/apps/AppDescription.tsx",
  "components/TransportOptions.tsx",
  "components/DeviceStandby.tsx",
  "pages/Profile.tsx",
  "pages/SharePicker.tsx",
  "miniapps/plsEscrowStudio/PlsEscrowStudio.tsx",
];

/**
 * These may keep a `max-md:` that lays out a narrow screen (the escrow bar's side padding), so only the classes that
 * size a target, and the gap and clear border that come with them, must be `touch:`: the escrow bar's pill, row,
 * steppers, actions and ×, a wallet total's ×, the escrow studio's evidence picker and protected-payment buttons, the
 * name step's Skip, a device's × and ⋮, a Board card's stack toggle, parts and chips, and a peer's services. (The
 * reaction bar's Copy / Details / Select rows are a menu's: reactionChipsPhoneTargets.test.tsx.)
 */
const SIZED_FILES = [
  // Money first.
  "components/ActiveEscrowBar.tsx",
  "components/wallet/WalletTotals.tsx",
  "miniapps/plsEscrowStudio/EvidenceTab.tsx",
  "miniapps/plsEscrowStudio/ProtectedPaymentView.tsx",
  "components/NameStep.tsx",
  "components/devices/DeviceDialog.tsx",
  "components/devices/DevicesSection.tsx",
  "components/tasks/BoardCard.tsx",
  "components/PeerServices.tsx",
];

describe("controls that are 44 px on a phone are 44 px on any touch screen", () => {
  it.each(FILES)("%s sizes its targets with touch:, not max-md:", (file) => {
    const source = readFileSync(join(SRC, file), "utf8");
    // `@max-md/<name>:` is a container query (a card's own width), not the screen's: it stays.
    expect(source.match(/(?<![@\w-])max-md:[\w[\]().%-]+/g) ?? [], file).toEqual([]);
    expect(source, file).toMatch(/touch:(?:min-)?h-(?:11|\[44px\])/);
  });

  it.each(SIZED_FILES)("%s sizes its targets with touch:, not max-md:", (file) => {
    const source = readFileSync(join(SRC, file), "utf8");
    expect(source.match(/(?<![@\w-])max-md:(?:file:)?(?:min-[hw]|[hw]|border-y|gap(?:-[xy])?)-[\w[\]().%-]+/g) ?? [], file).toEqual([]);
    expect(source, file).toMatch(/touch:(?:file:)?(?:min-)?h-/);
  });
});
