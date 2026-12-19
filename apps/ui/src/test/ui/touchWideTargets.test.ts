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

describe("controls that are 44 px on a phone are 44 px on any touch screen", () => {
  it.each(FILES)("%s sizes its targets with touch:, not max-md:", (file) => {
    const source = readFileSync(join(SRC, file), "utf8");
    // `@max-md/<name>:` is a container query (a card's own width), not the screen's: it stays.
    expect(source.match(/(?<![@\w-])max-md:[\w[\]().%-]+/g) ?? [], file).toEqual([]);
    expect(source, file).toMatch(/touch:(?:min-)?h-(?:11|\[44px\])/);
  });
});
