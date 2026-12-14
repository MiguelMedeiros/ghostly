import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { OtherTab } from "../../components/OtherTab";
import { translatorFor } from "../../locales";
import { dropLinks, forwardLink, linkInAddress, takeLinks } from "../../lib/otherTabLink";

// covers: app.single-peer-per-browser

/*
 * A link opened in a tab that waits for the profile's lock (apps/ui/src/lib/otherTabLink.ts): it goes to the tab
 * holding that profile, once, and the waiting tab hears it was taken; another profile's tab never takes it.
 */

const CODE = "ghostly1p" + "q".repeat(211);
const stops: (() => void)[] = [];
afterEach(() => { while (stops.length) stops.pop()!(); });

describe("linkInAddress", () => {
  it("reads the links the app's intakes take, and nothing else", () => {
    expect(linkInAddress(`#${CODE}`)).toBe(CODE);
    expect(linkInAddress(`#/${CODE}`)).toBe(`/${CODE}`);
    expect(linkInAddress("#web%2Bghostly%3Aghostly1abc")).toBe("web%2Bghostly%3Aghostly1abc");
    expect(linkInAddress("#/join/group2/abc")).toBe("/join/group2/abc");
    expect(linkInAddress("#work#ghostly1zabc")).toBe("work#ghostly1zabc");
    // A doubled `#` before it (a `#` typed after the app's own `#/`): the link it doubles.
    expect(linkInAddress(`##${CODE}`)).toBe(`/${CODE}`);
    expect(linkInAddress(`#/#${CODE}`)).toBe(`/${CODE}`);
    expect(linkInAddress("##/join/group2/abc")).toBe("/join/group2/abc");
    expect(linkInAddress("#/#web%2Bghostly%3Aghostly1abc")).toBe("/web%2Bghostly%3Aghostly1abc");
    for (const plain of ["", "#", "#/", "#/chat/0123abcd", "#/settings", "#/shared"]) expect(linkInAddress(plain)).toBeNull();
  });

  it("reads a link pasted after a page as the app's tab opens it (`DoubledHashLink`), and a page's own anchor as no link", () => {
    for (const after of ["#/settings#/join/group2/abc", "#/chat/x#/join/group1/abc", "#/settings#web+ghostly:ghostly1abc", "#/settings##/join/group2/abc", `#/settings#/#${CODE}`, "#/settings#/chat/x#/join/group2/abc"]) {
      expect(linkInAddress(after)).toBe(after.slice(1));
    }
    for (const plain of ["#/settings#", "#/settings#/", "#/settings#about", "#/chat/0123abcd#/chat/0123abcd", `#/settings#${"#".repeat(50_000)}x`]) expect(linkInAddress(plain)).toBeNull();
  });

  it("reads an older invite link's `#/chat/…` forms, never a chat's own address", () => {
    expect(linkInAddress(`#/chat/${CODE}`)).toBe(`/chat/${CODE}`);
    expect(linkInAddress("#/chat/c2VlZA/pubkeyz32/ZW5j")).toBe("/chat/c2VlZA/pubkeyz32/ZW5j");
    expect(linkInAddress("#/chat/a1b2c3d4-e5f6")).toBeNull();
    // A chat's address with a `/` after it is still that chat's (`chatRouteSession`), not an older invite.
    expect(linkInAddress("#/chat/a1b2c3d4-e5f6/")).toBeNull();
  });
});

describe("a link handed to the tab that holds the profile", () => {
  it("is opened there once, and the waiting tab hears it was taken", async () => {
    const open = vi.fn();
    stops.push(takeLinks("ghostly-peer", open));
    const taken = vi.fn();
    stops.push(forwardLink("ghostly-peer", CODE, taken, 20));
    await vi.waitFor(() => expect(taken).toHaveBeenCalledTimes(1));
    expect(open).toHaveBeenCalledExactlyOnceWith(CODE);
    // Asked no more once taken: nothing reaches the holder a second time.
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("waits for a holder that starts listening late, and another profile's tab never takes it", async () => {
    const other = vi.fn();
    stops.push(takeLinks("ghostly-peer-work", other));
    const taken = vi.fn();
    stops.push(forwardLink("ghostly-peer", CODE, taken, 20));
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(taken).not.toHaveBeenCalled();
    const open = vi.fn();
    stops.push(takeLinks("ghostly-peer", open));
    await vi.waitFor(() => expect(taken).toHaveBeenCalledTimes(1));
    expect(open).toHaveBeenCalledExactlyOnceWith(CODE);
    expect(other).not.toHaveBeenCalled();
  });

  it("stops when this tab takes the lock itself before anyone took it", async () => {
    const taken = vi.fn();
    const stop = forwardLink("ghostly-peer", CODE, taken, 20);
    stop();
    const open = vi.fn();
    stops.push(takeLinks("ghostly-peer", open));
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(open).not.toHaveBeenCalled();
    expect(taken).not.toHaveBeenCalled();
  });
});

describe("a link handed to a tab on standby", () => {
  it("is refused at once, so the waiting tab drops it, and is never said to have opened", async () => {
    stops.push(dropLinks("ghostly-peer"));
    const taken = vi.fn();
    const dropped = vi.fn();
    stops.push(forwardLink("ghostly-peer", CODE, taken, 20, dropped));
    await vi.waitFor(() => expect(dropped).toHaveBeenCalledTimes(1));
    expect(taken).not.toHaveBeenCalled();
  });
});

describe("the waiting screen", () => {
  it("says the link opens here if the other tab closes, and where it went once taken", () => {
    const t = translatorFor("en");
    const { rerender } = render(<OtherTab state="link" t={t} />);
    expect(screen.getByTestId("other-tab").textContent).toContain("Close it and this tab opens your link.");
    rerender(<OtherTab state="linkTaken" t={t} />);
    expect(screen.getByTestId("other-tab").textContent).toContain("Your link opened in Ghostly in your other tab.");
  });

  it("is said to a screen reader as it changes: the same polite status stays mounted while the share or link goes over", () => {
    const t = translatorFor("en");
    const { rerender } = render(<OtherTab state="sharing" t={t} />);
    const said = screen.getByRole("status");
    expect(said).toHaveAttribute("aria-live", "polite");
    expect(said).toHaveTextContent("Sending to Ghostly in your other tab…");
    rerender(<OtherTab state="shareNone" t={t} />);
    expect(screen.getByRole("status")).toBe(said);
    expect(said).toHaveTextContent("Nothing was shared, or it was already picked up.");
    rerender(<OtherTab state="link" t={t} />);
    rerender(<OtherTab state="linkTaken" t={t} />);
    expect(screen.getByRole("status")).toBe(said);
    expect(said).toHaveTextContent("Your link opened in Ghostly in your other tab.");
  });

  it("is drawn in the person's theme, as the page under it is, not always in dark colours", () => {
    render(<OtherTab state="plain" t={translatorFor("en")} />);
    const screenStyle = screen.getByTestId("other-tab").style;
    expect(screenStyle.background).toContain("var(--theme-app-bg");
    expect(screenStyle.color).toContain("var(--theme-text-secondary");
  });
});
