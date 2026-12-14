import { afterEach, describe, expect, it, vi } from "vitest";
import { appFingerprint } from "@ghostly/core";
import { memoryHost } from "../../lib/apps/memoryHost";
import { stopRunningApps } from "../../lib/apps/open";
import { appWithContact } from "../../lib/apps/running";
import { webOpener } from "../../lib/apps/webOpener";
import type { AppEntry } from "../../lib/platform";
import { LOCALES as locales } from "../i18n/locales";
import { translateWith } from "../../locales/translate";

// covers: apps.view

// An app open alone (the Apps page) is the only page on screen: the client's own bar above it, and a Desktop app
// window's title, say it is an app and whose, by its publisher's fingerprint. Its title alone ("Ghostly") is any words
// its publisher chose.
vi.mock("../../lib/apps/runnerCheck", () => ({ runnerAvailable: vi.fn(async () => true), runnerPolicy: vi.fn(async () => true), forgetRunnerCheck: () => {}, isRunnerPolicy: () => true }));
vi.mock("../../lib/apps/broker", async (actual) => ({
  ...(await actual<typeof import("../../lib/apps/broker")>()),
  startApp: ({ container }: { container: HTMLElement }) => {
    const frame = document.createElement("iframe");
    container.appendChild(frame);
    return { frame, phase: "running", stop: () => frame.remove() };
  },
}));

const PUBLISHER = "ybndrfg8ejkmcpqxot1uwisza345h769ybndrfg8ejkmcpqxot1u";
const REF = `${PUBLISHER}/lookalike`;
const ENTRY: AppEntry = { ref: REF, digest: "d", version: "1.0.0", title: "Ghostly", permissions: [], entry: "<p>app</p>", view: "full" };
const en = translateWith(locales.en, "en");

afterEach(() => {
  stopRunningApps();
  document.body.replaceChildren();
});

describe("an app open alone says whose it is", () => {
  it("its bar and its name carry the publisher's fingerprint, not its title alone", async () => {
    const host = memoryHost("ghostly-app://localhost/", "ghostly-app://localhost/");
    host.entry = async () => ENTRY;
    const open = webOpener({ apps: () => host, nameIn: () => undefined, closeLabel: () => "Close", appByLabel: (fingerprint) => en("apps.view.appBy", { fingerprint }) });
    await open(REF, null);
    const layer = document.querySelector<HTMLElement>("[data-place=alone]")!;
    const fingerprint = appFingerprint(PUBLISHER);
    const by = layer.querySelector<HTMLElement>("[data-testid=mini-app-by]")!;
    expect(by.textContent).toBe(`App by ${fingerprint}`);
    // The fingerprint reads left to right in every language, as on the install screen.
    expect(by.querySelector("bdi")!.dir).toBe("ltr");
    // The layer's name: its title and that line, both drawn by the client.
    const name = layer.getAttribute("aria-labelledby")!.split(" ").map((id) => document.getElementById(id)!.textContent).join(" ");
    expect(name).toBe(`Ghostly App by ${fingerprint}`);
    expect(layer.hasAttribute("aria-label")).toBe(false);
  });

  it("a Desktop app window opened alone is titled with its publisher's fingerprint", () => {
    expect(appWithContact("Ghostly", null, en, false, REF)).toBe(`⁨Ghostly⁩ · app by ${appFingerprint(PUBLISHER)}`);
  });
});
