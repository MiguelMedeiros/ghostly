import { describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { ProfileBackups } from "../../components/ProfileBackups";
import { restoreOpenedBackup } from "../../lib/profileBackup";
import { renderApp } from "../render";

// covers: backup.profile.file

// Ghostly Browser: a page restoring a backup waits for it before it starts again for another tab's switch or peer
// restart, then reloads. A restore that failed or was cancelled said so, and the reload took that line away.
vi.mock("../../lib/profileBackup", async (original) => ({
  ...(await original<typeof import("../../lib/profileBackup")>()),
  openProfileBackup: vi.fn(async () => ({ name: "Work", protection: "passphrase", payload: { profile: { name: "Work" }, storage: {} } })),
  sameIdentityProfiles: vi.fn(async () => []),
  restoreOpenedBackup: vi.fn(),
}));

async function restoreThat(fails: Error) {
  vi.mocked(restoreOpenedBackup).mockRejectedValueOnce(fails);
  const view = renderApp(<ProfileBackups canSwitch />);
  const { user } = view;
  await user.click(screen.getByTestId("restore-open"));
  await user.upload(screen.getByTestId("restore-file"), new File(["sealed"], "work.ghostly-backup", { type: "application/json" }));
  await user.type(screen.getByTestId("restore-passphrase"), "a long backup passphrase");
  await waitFor(() => expect(screen.getByTestId("restore-go")).toBeEnabled());
  await user.click(screen.getByTestId("restore-go"));
  return view;
}

/** The page after its reload: a new one, while the old one never ran its cleanup (a reload runs none). */
const reloaded = () => within(renderApp(<ProfileBackups canSwitch />).container);

describe("a restore's failure across the reload that follows it", () => {
  it("still says the restore failed after the reload, once", async () => {
    const before = within((await restoreThat(new Error("QuotaExceededError: no room left"))).container);
    await waitFor(() => expect(before.getByTestId("backup-error")).toBeInTheDocument());

    const after = reloaded();
    expect(after.getByTestId("backup-error")).toHaveTextContent(before.getByTestId("backup-error").textContent!);
  });

  it("still says the restore was cancelled after the reload", async () => {
    const before = within((await restoreThat(Object.assign(new Error("Cancelled"), { name: "AbortError" }))).container);
    await waitFor(() => expect(before.getByTestId("backup-done")).toHaveTextContent("Cancelled. Nothing was restored."));

    expect(reloaded().getByTestId("backup-done")).toHaveTextContent("Cancelled. Nothing was restored.");
  });

  it("is not said again once the line is gone", async () => {
    const view = await restoreThat(new Error("Damaged bundle"));
    const before = within(view.container);
    await waitFor(() => expect(before.getByTestId("backup-error")).toBeInTheDocument());
    // Closing Restore takes the line away, as leaving the page does.
    await view.user.click(before.getByTestId("restore-open"));
    expect(before.queryByTestId("backup-error")).not.toBeInTheDocument();

    expect(reloaded().queryByTestId("backup-error")).not.toBeInTheDocument();
  });

  it("is not said again after the person left the page", async () => {
    const view = await restoreThat(new Error("Damaged bundle"));
    await waitFor(() => expect(within(view.container).getByTestId("backup-error")).toBeInTheDocument());
    view.unmount();

    expect(reloaded().queryByTestId("backup-error")).not.toBeInTheDocument();
  });
});
