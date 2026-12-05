// covers: devices.handoff
import { expect, it, vi } from "vitest";

/**
 * Profile backups and restores live on the Profile page (loaded when opened) and run during a device handoff's bundle
 * and file-reading steps: what the app runs at start (`Root`, `handoffProfile` and their static imports) loads neither
 * `profileBackup` nor the backup stream reader/writer.
 */
const loaded = vi.hoisted(() => new Set<string>());
vi.mock("../../lib/profileBackup", async (importOriginal) => {
  loaded.add("profileBackup");
  return importOriginal();
});
vi.mock("@ghostly/browser/backup/stream", async (importOriginal) => {
  loaded.add("backupStream");
  return importOriginal();
});

it("the app's start and handoff host registration leave profileBackup and backup/stream unloaded until needed", async () => {
  await import("../../Root");
  const { handoffProfileHost } = await import("../../lib/handoffProfile");
  handoffProfileHost("1.0.0", "web");
  expect([...loaded]).toEqual([]);

  await import("../../pages/Profile");
  expect([...loaded].sort()).toEqual(["backupStream", "profileBackup"]);
}, 30_000);
