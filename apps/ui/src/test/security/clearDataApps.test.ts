import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { engine } from "@ghostly/browser/platform/engine";
import { clearAllData } from "../../lib/clearData";
import { appsRunning, lockedSince, registerRunningApp } from "../../lib/apps/open";

// covers: app.clear-data, apps.running

vi.mock("@ghostly/browser/shared/fileBytes", async (importOriginal) => ({ ...await importOriginal<object>(), removeFileBytes: vi.fn(async () => {}) }));
vi.mock("../../lib/wakePush", async (importOriginal) => ({ ...await importOriginal<object>(), pushPlatform: () => null }));

afterEach(() => { vi.restoreAllMocks(); });

describe("Clear all data and the apps running", () => {
  it("stops every app running (a Desktop window of its own too) before the peer empties the profile, and an open on its way never starts", async () => {
    const order: string[] = [];
    vi.spyOn(engine, "call").mockImplementation(async (...args: unknown[]) => { order.push(String(args[0])); return undefined as never; });
    const stop = vi.fn(() => { order.push("app stopped"); });
    const unregister = registerRunningApp({ ref: "pubkeyalpha/cinema", digest: "d", runAnyway: false, linkId: null, takeDown: vi.fn(), stop });
    const opening = lockedSince();
    try {
      await clearAllData();
      expect(stop).toHaveBeenCalledTimes(1);
      expect(order.indexOf("app stopped")).toBeLessThan(order.indexOf("clearProfileData"));
      expect(opening(), "an open still on its way stops what it made").toBe(true);
    } finally {
      unregister();
    }
    expect(appsRunning()).toBe(false);
  });
});
