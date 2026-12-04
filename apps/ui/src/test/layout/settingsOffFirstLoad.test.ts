// covers: calls.no-path
import { expect, it, vi } from "vitest";

/**
 * Settings is a page of its own the app loads when it is opened: what the app runs at start (`Root` and every module it
 * imports statically, the web build's first-load chunk) holds neither Network's form nor the Settings menu's search
 * index. The call note's link to the TURN server field named the field from NetworkSettings.tsx, which took the whole
 * form into the first load, and the index with it.
 */
const loaded = vi.hoisted(() => new Set<string>());
vi.mock("../../components/NetworkSettings", async (importOriginal) => {
  loaded.add("NetworkSettings");
  return importOriginal();
});
vi.mock("../../lib/settingsSections", async (importOriginal) => {
  loaded.add("settingsSections");
  return importOriginal();
});

it("the app's start leaves Network's settings and the Settings search to the Settings page", async () => {
  await import("../../Root");
  expect([...loaded]).toEqual([]);

  await import("../../pages/Settings");
  expect([...loaded].sort()).toEqual(["NetworkSettings", "settingsSections"]);
}, 30_000);
