import { describe, expect, it } from "vitest";
import en from "../../locales/en";
import { LOCALES } from "../i18n/locales";
import { translateWith } from "../../locales/translate";
import { appsBlock, appsComposerHint, appsStopped, appsUnavailable } from "../../lib/apps/availability";
import type { PeerLinkState } from "../../lib/platform";
// covers: apps.chat.card

/*
 * Why + → Apps cannot reach the same app on the contact's side (WISP 1200 § In a chat): not live yet, or a contact whose
 * app never offers apps/1 (an older Ghostly such as 1.1, or one with apps off). Only the first is about being online.
 */
const t = translateWith(en);
const peer = (live: boolean, peerOffers: string[] | null): PeerLinkState => ({
  pairing: live ? { status: "ready" } : { status: "waiting" },
  dataLink: live ? "open" : "idle",
  sessionOffers: { mine: ["apps/1", "calls/1"], peer: peerOffers },
}) as unknown as PeerLinkState;

describe("+ → Apps", () => {
  it("says nothing when both offer apps/1 on a live chat", () => {
    expect(appsBlock(peer(true, ["apps/1"]))).toBeNull();
    expect(appsComposerHint(peer(true, ["apps/1"]), "Olga", t)).toBeNull();
  });

  it("asks for you both online while the chat is not live", () => {
    expect(appsComposerHint(peer(false, null), "Olga", t)).toBe("Apps need you both online");
    expect(appsComposerHint(peer(false, ["apps/1"]), "Olga", t)).toBe("Apps need you both online");
  });

  it("names a live contact whose app offers no apps/1 (an older Ghostly), rather than asking them to come online", () => {
    expect(appsBlock(peer(true, ["calls/1", "files/3"]))).toBe("contact-cannot");
    expect(appsComposerHint(peer(true, ["calls/1", "files/3"]), "Olga", t)).toBe("⁨Olga⁩'s app can't run apps yet");
    expect(appsComposerHint(peer(true, null), "Olga", t)).toBe("⁨Olga⁩'s app can't run apps yet");
  });

  it("says the chat stopped on a key change, and opens nothing, rather than asking for you both online", () => {
    const stopped = { ...peer(false, ["apps/1"]), pairing: { status: "error", keyMismatch: true } } as unknown as PeerLinkState;
    expect(appsBlock(stopped)).toBe("key-changed");
    expect(appsStopped(appsBlock(stopped))).toBe(true);
    expect(appsComposerHint(stopped, "Olga", t)).toBe("This chat stopped: your contact's key changed.");
    expect(appsUnavailable(appsBlock(stopped), "Chess", "Olga", t)).toBe("This chat stopped: your contact's key changed.");
    // Blocked as well: the block is what is said.
    expect(appsBlock({ ...stopped, blocked: true } as PeerLinkState)).toBe("blocked");
    expect(appsStopped(appsBlock(peer(false, ["apps/1"])))).toBe(false);
  });

  it("says nothing in a chat whose own app does not offer apps/1", () => {
    expect(appsComposerHint({ ...peer(true, []), sessionOffers: { mine: ["calls/1"], peer: [] } } as PeerLinkState, "Olga", t)).toBeNull();
  });
});

describe("a chat's app card", () => {
  it("isolates the app's title and the contact's name in every language, so \"Chess!\" does not read \"!Chess\" in Arabic", () => {
    expect(appsUnavailable("not-live", "Chess!", "Bob!", t)).toBe("⁨Chess!⁩ needs you both online");
    for (const [language, dict] of Object.entries(LOCALES)) {
      const said = translateWith(dict, language as never);
      expect(appsUnavailable("not-live", "Chess!", "Bob!", said), language).toContain("⁨Chess!⁩");
      expect(appsUnavailable("contact-older", "Chess!", "Bob!", said), language).toContain("⁨Bob!⁩");
      expect(appsComposerHint(peer(true, null), "Bob!", said), language).toContain("⁨Bob!⁩");
    }
  });
});
