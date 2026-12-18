import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LinkPreview } from "@ghostly/core";
import { engine } from "@ghostly/browser/platform/engine";
import { MessageInput } from "../../components/MessageInput";
import { MessageBubble } from "../../components/MessageBubble";
import { LockScreenProvider } from "../../contexts/LockScreenContext";
import { forgetLinkPreviews, makeLinkPreview } from "../../lib/linkPreviewFetch";
import { PREVIEW_DEBOUNCE_MS } from "../../hooks/useLinkPreviewDraft";
import { setSessionDraft } from "../../lib/storage";
import { renderApp } from "../render";
import { fakeEngine } from "../fakeEngine";
import { pngHead } from "../pngHead";

// covers: chat.link-preview.compose, chat.link-preview.render, chat.location.card

/** A JPEG data URL with a real frame header (320×180), as the sender's app would send. */
const thumbnail = (() => {
  const sof = [0xff, 0xc0, 0x00, 0x11, 0x08, 0, 180, 1, 64, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1];
  return "data:image/jpeg;base64," + btoa(String.fromCharCode(0xff, 0xd8, ...sof, 0xff, 0xda, 0x00, 0x02, 0xff, 0xd9));
})();

const ogPage = `<html><head><title>fallback</title>
  <meta property="og:title" content="Ghosts are real">
  <meta property="og:description" content="A story about peer-to-peer chat">
  <meta property="og:site_name" content="Example News">
</head><body></body></html>`;

/** Sites that answer with Open Graph tags (and allow it, as CORS would); every request is recorded. */
function sites() {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(ogPage, { headers: { "content-type": "text/html; charset=utf-8" } }));
}

const onSend = vi.fn<(text: string, mentions?: unknown, extra?: { preview?: LinkPreview }) => Promise<string | null>>();
const composer = (linkPreviews = true) =>
  renderApp(<LockScreenProvider><MessageInput onSend={onSend} linkPreviews={linkPreviews} /></LockScreenProvider>);
const field = () => screen.getByPlaceholderText<HTMLTextAreaElement>("Message…");
const type = (text: string) => fireEvent.change(field(), { target: { value: text } });
const send = () => fireEvent.click(screen.getByRole("button", { name: "Send message" }));

beforeEach(() => { onSend.mockReset().mockResolvedValue(null); forgetLinkPreviews(); });
afterEach(() => { vi.restoreAllMocks(); });

describe("a link preview in the composer", () => {
  // The text's rest (PREVIEW_DEBOUNCE_MS) runs on a fake clock that also keeps real time: `rest()` passes it at once.
  beforeEach(() => { vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout"] }); });
  afterEach(() => { vi.useRealTimers(); });
  /** Past the time the text rests before its link is read, and a little more: what would be asked has been by now. */
  const rest = () => act(() => vi.advanceTimersByTimeAsync(PREVIEW_DEBOUNCE_MS + 100));

  it("is read from the page once the text rests, shown, and sent with the message", async () => {
    const fetch = sites();
    composer();
    type("look https://news.example/story?utm_source=feed&id=9");
    await rest();
    const card = await screen.findByTestId("composer-link-preview");
    await waitFor(() => expect(card).toHaveAttribute("data-status", "ready"));
    expect(within(card).getByTestId("composer-link-preview-title")).toHaveTextContent("Ghosts are real");
    // The tracking parameter is not in what was asked, nor in what is sent.
    expect(fetch).toHaveBeenCalledOnce();
    expect(String(fetch.mock.calls[0][0])).toBe("https://news.example/story?id=9");
    expect(fetch.mock.calls[0][1]).toMatchObject({ credentials: "omit", referrerPolicy: "no-referrer" });
    send();
    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    expect(onSend).toHaveBeenCalledWith("look https://news.example/story?utm_source=feed&id=9", undefined, {
      preview: { u: "https://news.example/story?id=9", t: "Ghosts are real", d: "A story about peer-to-peer chat", s: "Example News" },
    });
    await waitFor(() => expect(screen.queryByTestId("composer-link-preview")).toBeNull());
  });

  it("draws the page's title and description in their own direction", async () => {
    sites();
    composer();
    type("look https://news.example/story");
    await rest();
    const card = await screen.findByTestId("composer-link-preview");
    await waitFor(() => expect(card).toHaveAttribute("data-status", "ready"));
    for (const id of ["composer-link-preview-title", "composer-link-preview-description"]) {
      expect(within(card).getByTestId(id), id).toHaveAttribute("dir", "auto");
    }
    // The site's name and the host share a line: each keeps its own direction there, the host left to right. Without it,
    // an Arabic site name in English was drawn with its "!" before its first word, and in Arabic the host came first.
    const line = within(card).getByTestId("composer-link-preview-site");
    expect(line).toHaveTextContent("Example News · news.example");
    expect([...line.querySelectorAll("bdi")].map(bdi => [bdi.textContent, bdi.getAttribute("dir")]))
      .toEqual([["Example News", null], ["news.example", "ltr"]]);
  });

  it("shows no title, description or site name that reads as another address: the contact's card drops them too", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(`<html><head>
      <meta property="og:title" content="https://www.paypal.com/signin">
      <meta property="og:description" content="paypal.com/signin">
      <meta property="og:site_name" content="paypal.com">
    </head></html>`, { headers: { "content-type": "text/html; charset=utf-8" } }));
    composer();
    type("look https://evil.example/r/91");
    await rest();
    const card = await screen.findByTestId("composer-link-preview");
    await waitFor(() => expect(card).toHaveAttribute("data-status", "ready"));
    expect(card).not.toHaveTextContent(/paypal/i);
    expect(within(card).getByTestId("composer-link-preview-title")).toHaveTextContent("evil.example");
    expect(within(card).queryByTestId("composer-link-preview-description")).toBeNull();
    expect(within(card).getByTestId("composer-link-preview-site")).toHaveTextContent(/^evil\.example$/);
  });

  it("can be removed: the link then goes as plain text, and is not read again in that draft", async () => {
    const fetch = sites();
    composer();
    type("https://news.example/a");
    await rest();
    await waitFor(() => expect(screen.getByTestId("composer-link-preview")).toHaveAttribute("data-status", "ready"));
    fireEvent.click(screen.getByTestId("link-preview-remove"));
    expect(screen.queryByTestId("composer-link-preview")).toBeNull();
    type("https://news.example/a and more");
    await rest();
    expect(screen.queryByTestId("composer-link-preview")).toBeNull();
    send();
    await waitFor(() => expect(onSend).toHaveBeenCalledWith("https://news.example/a and more"));
    expect(fetch).toHaveBeenCalledOnce();
  });

  // The × goes with the card: pressed from the keyboard, the focus fell to the page and the next keys went nowhere.
  it("gives the focus back to the message field when its × is pressed from the keyboard", async () => {
    sites();
    const { user } = composer();
    type("look https://news.example/a");
    await rest();
    await waitFor(() => expect(screen.getByTestId("composer-link-preview")).toHaveAttribute("data-status", "ready"));
    screen.getByTestId("link-preview-remove").focus();
    await user.keyboard("{Enter}");
    expect(screen.queryByTestId("composer-link-preview")).toBeNull();
    expect(field()).toHaveFocus();
  });

  it("asks nothing when previews are off, for local addresses, or when the site does not allow it", async () => {
    const fetch = sites();
    const view = composer(false);
    type("https://news.example/a");
    await rest();
    expect(screen.queryByTestId("composer-link-preview")).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    view.unmount();

    composer();
    type("my router http://192.168.0.1/ and http://printer.local/");
    await rest();
    expect(fetch).not.toHaveBeenCalled();
    // CORS refused: the fetch fails as a network error does, and there is simply no card.
    fetch.mockRejectedValue(new TypeError("Failed to fetch"));
    type("https://closed.example/page");
    await rest();
    await waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    await waitFor(() => expect(screen.queryByTestId("composer-link-preview")).toBeNull());
    send();
    await waitFor(() => expect(onSend).toHaveBeenCalledWith("https://closed.example/page"));
  });

  // Hide my IP from contacts: the site a link names learns this device's address when it is read, as a picture link
  // someone sent would (MessageBubble). A pasted link may be a contact's, so with it on nothing is read; it goes as text.
  it("asks nothing with Hide my IP on: the link goes as plain text", async () => {
    fakeEngine.update({ settings: { relayOnly: true } });
    const fetch = sites();
    composer();
    type("look https://their-server.example/page");
    await rest();
    expect(screen.queryByTestId("composer-link-preview")).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    send();
    await waitFor(() => expect(onSend).toHaveBeenCalledWith("look https://their-server.example/page"));
  });

  it("asks nothing for a kept draft's link before the engine says whether Hide my IP is on", async () => {
    engine.state = null;
    setSessionDraft("chat-kept", "look https://their-server.example/page");
    const fetch = sites();
    renderApp(<LockScreenProvider><MessageInput onSend={onSend} linkPreviews draftId="chat-kept" /></LockScreenProvider>);
    expect(field().value).toBe("look https://their-server.example/page");
    await rest();
    expect(fetch).not.toHaveBeenCalled();
    // Once the engine says it is off, the preview is made.
    act(() => fakeEngine.update({ settings: { relayOnly: false } }));
    await rest();
    await waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    expect(String(fetch.mock.calls[0][0])).toBe("https://their-server.example/page");
  });

  it("of a message being edited goes with the edit while its link stays: saved at once, or the site failing now", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("Failed to fetch"));
    const kept: LinkPreview = { u: "https://news.example/story", t: "Ghosts are real", s: "Example News" };
    const onSave = vi.fn<(text: string, extra?: { preview?: LinkPreview }) => Promise<string | null>>().mockResolvedValue(null);
    const editing = (text: string) => renderApp(<LockScreenProvider><MessageInput onSend={onSend} linkPreviews
      edit={{ key: "me_1", text, snippet: text, preview: kept, onSave, onClose: () => {} }} /></LockScreenProvider>);
    const save = () => fireEvent.keyDown(field(), { key: "Enter" });

    // Enter at once: no new preview made yet, the message's own goes with the edit.
    let view = editing("look https://news.example/story");
    await waitFor(() => expect(field()).toHaveValue("look https://news.example/story"));
    type("Look https://news.example/story");
    save();
    await waitFor(() => expect(onSave).toHaveBeenCalledWith("Look https://news.example/story", { preview: kept }));
    view.unmount();

    // The site fails now: the card stays as it was.
    onSave.mockClear();
    view = editing("look https://news.example/story");
    await waitFor(() => expect(field()).toHaveValue("look https://news.example/story"));
    type("Look https://news.example/story");
    await rest();
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(screen.getByTestId("composer-link-preview")).toHaveAttribute("data-status", "ready");
    save();
    await waitFor(() => expect(onSave).toHaveBeenCalledWith("Look https://news.example/story", { preview: kept }));
    view.unmount();

    // Removed with ×, or another link: it does not go.
    onSave.mockClear();
    view = editing("look https://news.example/story");
    await waitFor(() => expect(screen.getByTestId("composer-link-preview")).toHaveAttribute("data-status", "ready"));
    fireEvent.click(screen.getByTestId("link-preview-remove"));
    save();
    await waitFor(() => expect(onSave).toHaveBeenCalledWith("look https://news.example/story", undefined));
    view.unmount();
    onSave.mockClear();
    editing("look https://news.example/story");
    await waitFor(() => expect(field()).toHaveValue("look https://news.example/story"));
    type("look https://other.example/page");
    save();
    await waitFor(() => expect(onSave).toHaveBeenCalledWith("look https://other.example/page", undefined));
  });

  it("of a message being edited still goes with the edit when no new one may be made: Hide my IP on, or previews off", async () => {
    const fetch = sites();
    const kept: LinkPreview = { u: "https://news.example/story", t: "Ghosts are real", s: "Example News" };
    const onSave = vi.fn<(text: string, extra?: { preview?: LinkPreview }) => Promise<string | null>>().mockResolvedValue(null);
    const editing = (text: string, linkPreviews: boolean) => renderApp(<LockScreenProvider><MessageInput onSend={onSend} linkPreviews={linkPreviews}
      edit={{ key: "me_1", text, snippet: text, preview: kept, onSave, onClose: () => {} }} /></LockScreenProvider>);
    const save = () => fireEvent.keyDown(field(), { key: "Enter" });

    for (const [hideIp, linkPreviews] of [[true, true], [false, false]] as const) {
      fakeEngine.update({ settings: { relayOnly: hideIp } });
      onSave.mockClear();
      let view = editing("look https://news.example/story", linkPreviews);
      await waitFor(() => expect(field()).toHaveValue("look https://news.example/story"));
      type("Look https://news.example/story");
      await rest();
      expect(screen.getByTestId("composer-link-preview")).toHaveAttribute("data-status", "ready");
      save();
      await waitFor(() => expect(onSave).toHaveBeenCalledWith("Look https://news.example/story", { preview: kept }));
      view.unmount();

      // Removed with ×, it does not go; nor with its link gone.
      onSave.mockClear();
      view = editing("look https://news.example/story", linkPreviews);
      await waitFor(() => expect(screen.getByTestId("composer-link-preview")).toHaveAttribute("data-status", "ready"));
      fireEvent.click(screen.getByTestId("link-preview-remove"));
      save();
      await waitFor(() => expect(onSave).toHaveBeenCalledWith("look https://news.example/story", undefined));
      view.unmount();
      onSave.mockClear();
      view = editing("look https://news.example/story", linkPreviews);
      await waitFor(() => expect(field()).toHaveValue("look https://news.example/story"));
      type("look, no link");
      save();
      await waitFor(() => expect(onSave).toHaveBeenCalledWith("look, no link", undefined));
      view.unmount();
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("is not made for a link inside a spoiler: its card would tell what the spoiler hides", async () => {
    const fetch = sites();
    composer();
    type("guess the ending: ||https://news.example/ending||");
    await rest();
    expect(screen.queryByTestId("composer-link-preview")).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    // The same link outside the spoiler too: it shows, so its card tells nothing hidden.
    type("read https://news.example/ending, or guess: ||https://news.example/ending||");
    await rest();
    await waitFor(() => expect(screen.getByTestId("composer-link-preview")).toHaveAttribute("data-status", "ready"));
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("draws the page's picture only when its bytes say a size a preview takes: a few bytes can declare gigabytes", async () => {
    const decode = vi.fn(async () => ({ width: 400, height: 400, close() {} }));
    vi.stubGlobal("createImageBitmap", decode);
    const picture = (width: number, height: number) => {
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => String(input).endsWith(".png")
        ? new Response(pngHead(width, height), { headers: { "content-type": "image/png" } })
        : new Response(ogPage.replace("</head>", `<meta property="og:image" content="https://news.example/p.png"></head>`), { headers: { "content-type": "text/html" } }));
    };
    picture(20_000, 20_000);
    const preview = await makeLinkPreview("https://news.example/huge", new AbortController().signal);
    expect(preview).toMatchObject({ t: "Ghosts are real" });
    expect(preview!.i).toBeUndefined();
    expect(decode).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    picture(1200, 630);
    await makeLinkPreview("https://news.example/fine", new AbortController().signal);
    expect(decode).toHaveBeenCalledOnce();
    vi.unstubAllGlobals();
  });
});

describe("a link preview in a message", () => {
  const preview: LinkPreview = { u: "https://news.example/story?id=9", t: "Ghosts are real", d: "A story", s: "Example News", i: thumbnail };

  it("is drawn from the message alone, and opens the link outside the app", () => {
    const fetch = vi.spyOn(globalThis, "fetch");
    renderApp(<MessageBubble message={{ id: "m1", text: "look https://news.example/story?utm_source=x&id=9", sender: "peer", timestamp: 1_700_000_000_000, preview }} />);
    const card = screen.getByTestId("link-preview-card");
    expect(card).toHaveAttribute("href", "https://news.example/story?id=9");
    expect(card).toHaveAttribute("target", "_blank");
    expect(card).toHaveAttribute("rel", "noopener noreferrer");
    expect(within(card).getByTestId("link-preview-title")).toHaveTextContent("Ghosts are real");
    expect(within(card).getByTestId("link-preview-site")).toHaveTextContent("Example News");
    // The picture is the sender's own copy: a data URL, never the site's address.
    expect(within(card).getByTestId("link-preview-image")).toHaveAttribute("src", thumbnail);
    // Its box is known before it decodes, from the JPEG's header: the chat does not move when it shows.
    expect(within(card).getByTestId("link-preview-image").style.aspectRatio).toBe("320 / 180");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("draws YouTube and Vimeo as a video card, with nothing embedded", () => {
    const { container } = renderApp(<MessageBubble message={{ id: "m2", text: "https://youtu.be/dQw4w9WgXcQ", sender: "me", timestamp: 1_700_000_000_000,
      preview: { u: "https://youtu.be/dQw4w9WgXcQ", t: "A video", s: "YouTube", i: thumbnail } }} />);
    expect(screen.getByTestId("link-preview-card")).toHaveAttribute("data-video", "youtube");
    expect(container.querySelector("iframe, video, embed, object")).toBeNull();
  });

  it("never names another site than the link's, and keeps the end of a long host, which says whose it is", () => {
    const url = "https://paypal.com.receipts.account-verify.secure-login-session-0042.attacker-owned.example/r/91";
    renderApp(<MessageBubble message={{ id: "m6", text: `[Your PayPal receipt](${url})`, sender: "peer", timestamp: 1_700_000_000_000,
      preview: { u: url, t: "PayPal: receipt for your payment", d: "You sent $250.00 USD", s: "paypal.com" } }} />);
    const card = screen.getByTestId("link-preview-card");
    const host = "paypal.com.receipts.account-verify.secure-login-session-0042.attacker-owned.example";
    // The sender's site name reads as another address: the link's own host is drawn instead.
    expect(within(card).getByTestId("link-preview-site")).toHaveTextContent(host);
    expect(within(card).getByTestId("link-preview-site")).not.toHaveTextContent(/^paypal\.com$/);
    // The address line is cut at its start, never its end, and reads left to right on its own.
    for (const id of ["link-preview-site", "link-preview-url"]) {
      const line = within(card).getByTestId(id);
      expect(line.className).not.toMatch(/\btruncate\b/);
      expect(line.querySelector("bdi[dir=ltr]")).toHaveTextContent(host);
    }
  });

  it("keeps a site name that is a name, or the link's own host", () => {
    for (const [u, s] of [["https://github.com/x", "GitHub"], ["https://www.theverge.com/a", "The Verge"], ["https://news.github.com/a", "github.com"], ["https://a.example/", "Example 📰 News"]]) {
      const view = renderApp(<MessageBubble message={{ id: "m7", text: u, sender: "peer", timestamp: 1_700_000_000_000, preview: { u, t: "A page", s } }} />);
      expect(screen.getByTestId("link-preview-site")).toHaveTextContent(s);
      view.unmount();
    }
    // Another host, a look-alike, or hidden characters: the link's host instead.
    for (const s of ["paypal.com", "https://paypal.com/login", "paypal。com", "‮moc.lapyap", "Pay​Pal"]) {
      const view = renderApp(<MessageBubble message={{ id: "m8", text: "https://evil.example/a", sender: "peer", timestamp: 1_700_000_000_000, preview: { u: "https://evil.example/a", t: "A page", s } }} />);
      expect(screen.getByTestId("link-preview-site"), s).toHaveTextContent(/^evil\.example$/);
      view.unmount();
    }
  });

  it("draws no title or description that reads as another address than the link's, and keeps one that is words", () => {
    const u = "https://evil.example/r/91";
    for (const t of ["https://paypal.com/signin", "paypal.com", "paypal。com/signin"]) {
      const view = renderApp(<MessageBubble message={{ id: "m9", text: `[Your receipt](${u})`, sender: "peer", timestamp: 1_700_000_000_000,
        preview: { u, t, d: "paypal.com/signin", s: "paypal.com" } }} />);
      const card = screen.getByTestId("link-preview-card");
      expect(within(card).queryByTestId("link-preview-title"), t).toBeNull();
      expect(within(card).queryByTestId("link-preview-description"), t).toBeNull();
      expect(card, t).not.toHaveTextContent(/paypal/i);
      expect(within(card).getByTestId("link-preview-url")).toHaveTextContent("evil.example");
      view.unmount();
    }
    renderApp(<MessageBubble message={{ id: "m9b", text: "https://evil.example/a", sender: "peer", timestamp: 1_700_000_000_000,
      preview: { u: "https://evil.example/a", t: "Ghosts are real", d: "On evil.example since 2020" } }} />);
    expect(screen.getByTestId("link-preview-title")).toHaveTextContent("Ghosts are real");
    expect(screen.getByTestId("link-preview-description")).toHaveTextContent("On evil.example since 2020");
  });

  it("is not drawn for a link the text shows only inside a spoiler, as an older app still sends one", () => {
    const secret: LinkPreview = { u: "https://news.example/ending||", t: "The butler did it", s: "Example News", i: thumbnail };
    const view = renderApp(<MessageBubble message={{ id: "m10", text: "guess: ||https://news.example/ending||", sender: "peer", timestamp: 1_700_000_000_000, preview: secret }} />);
    expect(screen.getByTestId("rich-spoiler")).not.toHaveAttribute("data-shown");
    expect(screen.queryByTestId("link-preview-card")).toBeNull();
    expect(document.body).not.toHaveTextContent("The butler did it");
    view.unmount();
    // A link whose words are a spoiler hides where it goes too.
    renderApp(<MessageBubble message={{ id: "m11", text: "[||the ending||](https://news.example/ending)", sender: "peer", timestamp: 1_700_000_000_000,
      preview: { ...secret, u: "https://news.example/ending" } }} />);
    expect(screen.queryByTestId("link-preview-card")).toBeNull();
  });

  // An older app's card for a struck-through link opened /a~~: another page than the bubble's link above it.
  it("opens a struck-through link as the bubble does, and is not drawn for the address with its closing ~~", () => {
    const text = "~~https://news.example/a~~";
    const older = renderApp(<MessageBubble message={{ id: "m13", text, sender: "peer", timestamp: 1_700_000_000_000, preview: { u: "https://news.example/a~~", t: "Old news" } }} />);
    expect(screen.queryByTestId("link-preview-card")).toBeNull();
    older.unmount();
    renderApp(<MessageBubble message={{ id: "m14", text, sender: "peer", timestamp: 1_700_000_000_000, preview: { u: "https://news.example/a", t: "Old news" } }} />);
    expect(screen.getByTestId("link-preview-card")).toHaveAttribute("href", "https://news.example/a");
  });

  // The sender makes a card only for a link the bubble draws, with the address it opens; an older app or another
  // client sends one for an address in code, or read from a [text](url) link shorter than it opens.
  it("is not drawn for an address the bubble does not draw as a link with that same address", () => {
    for (const [text, u] of [
      ["`https://news.example/x`", "https://news.example/x%60"],
      ["`see https://news.example/story here`", "https://news.example/story"],
      ["```\nhttps://news.example/story\n```", "https://news.example/story"],
      ["[DC](https://en.wikipedia.org/wiki/Washington,_D.C.)", "https://en.wikipedia.org/wiki/Washington,_D.C"],
      ["||[the ending](https://news.example/ending.)||", "https://news.example/ending"],
    ]) {
      const view = renderApp(<MessageBubble message={{ id: "m15", text, sender: "peer", timestamp: 1_700_000_000_000, preview: { u, t: "Ghosts are real" } }} />);
      expect(screen.queryByTestId("link-preview-card"), text).toBeNull();
      view.unmount();
    }
  });

  it("is drawn for a link outside a spoiler, even when the spoiler holds it too", () => {
    for (const text of ["read ||this|| https://news.example/story", "||https://news.example/story|| is https://news.example/story", "[the story](https://news.example/story)"]) {
      const view = renderApp(<MessageBubble message={{ id: "m12", text, sender: "peer", timestamp: 1_700_000_000_000, preview: { u: "https://news.example/story", t: "Ghosts are real" } }} />);
      expect(screen.getByTestId("link-preview-card"), text).toHaveTextContent("Ghosts are real");
      view.unmount();
    }
  });

  it("draws the page's words in their own direction", () => {
    renderApp(<MessageBubble message={{ id: "m13", text: "https://news.example/story", sender: "peer", timestamp: 1_700_000_000_000,
      preview: { u: "https://news.example/story", t: "مرحبا بكم!", d: "Hello world!", s: "أخبار" } }} />);
    // In the app's direction, an English title in Arabic was drawn "!Hello world", an Arabic one in English with its "!" at its end's far side.
    for (const id of ["link-preview-title", "link-preview-description", "link-preview-site"]) {
      expect(screen.getByTestId(id), id).toHaveAttribute("dir", "auto");
    }
  });

  it("shows nothing extra for a message without a preview or a place", () => {
    renderApp(<MessageBubble message={{ id: "m3", text: "https://news.example/story", sender: "peer", timestamp: 1_700_000_000_000 }} />);
    expect(screen.queryByTestId("message-link-cards")).toBeNull();
  });
});

describe("a location card", () => {
  it("reads the place from the text, and loads the map from OpenStreetMap only on tap", () => {
    const { container } = renderApp(<MessageBubble message={{ id: "m4", text: "here: geo:0,0?q=38.6916,-9.2160(Torre%20de%20Bel%C3%A9m)", sender: "peer", timestamp: 1_700_000_000_000 }} />);
    const card = screen.getByTestId("location-card");
    expect(within(card).getByTestId("location-name")).toHaveTextContent("Torre de Belém");
    expect(within(card).getByTestId("location-coordinates")).toHaveTextContent("38.69160, -9.21600");
    expect(card).toHaveTextContent("OpenStreetMap, which then sees your IP address");
    expect(container.querySelector("img[src*='openstreetmap']")).toBeNull();
    fireEvent.click(within(card).getByTestId("location-show-map"));
    const tiles = [...within(card).getByTestId("location-map").querySelectorAll("img")];
    expect(tiles).toHaveLength(4);
    for (const tile of tiles) expect(tile.getAttribute("src")).toMatch(/^https:\/\/tile\.openstreetmap\.org\/15\/\d+\/\d+\.png$/);
    expect(within(card).getByTestId("location-open").getAttribute("href")).toMatch(/^(https:\/\/maps\.apple\.com\/|geo:|https:\/\/www\.openstreetmap\.org\/)/);
  });

  it("is not drawn for a place the text names only inside a spoiler: its coordinates would say what the spoiler hides", () => {
    for (const text of ["meet me at ||geo:48.8584,2.2945||", "||meet at https://www.google.com/maps/@48.8584,2.2945,15z tonight||",
      "> the place: ||geo:48.8584,2.2945||", "- *||https://www.openstreetmap.org/#map=15/48.8584/2.2945||*", "[||guess||](https://www.google.com/maps/@48.8584,2.2945,15z)"]) {
      const view = renderApp(<MessageBubble message={{ id: "m13", text, sender: "peer", timestamp: 1_700_000_000_000 }} />);
      expect(screen.queryByTestId("location-card"), text).toBeNull();
      expect(document.body, text).not.toHaveTextContent("48.85840");
      view.unmount();
    }
    // The same place outside the spoiler too: the bubble shows it, so its card tells nothing hidden.
    renderApp(<MessageBubble message={{ id: "m14", text: "geo:48.8584,2.2945 or is it ||geo:48.8584,2.2945||", sender: "peer", timestamp: 1_700_000_000_000 }} />);
    expect(screen.getByTestId("location-coordinates")).toHaveTextContent("48.85840, 2.29450");
  });

  const torre = "meet me at geo:0,0?q=38.6916,-9.2160(Torre%20de%20Bel%C3%A9m)";

  it("moves the focus to the map when Show map is used from the keyboard", async () => {
    const { user } = renderApp(<MessageBubble message={{ id: "m6", text: torre, sender: "peer", timestamp: 1_700_000_000_000 }} />);
    const button = screen.getByTestId("location-show-map");
    button.focus();
    await user.keyboard("{Enter}");
    expect(document.activeElement).not.toBe(document.body);
    const map = screen.getByRole("group", { name: "Torre de Belém" });
    expect(map).toHaveFocus();
    expect(map).toHaveAttribute("tabindex", "-1");
    expect(within(map).getByTestId("location-map")).toBeInTheDocument();
  });

  it("keeps the focus on the map's place when its tiles fail to load", async () => {
    const { user } = renderApp(<MessageBubble message={{ id: "m7", text: torre, sender: "peer", timestamp: 1_700_000_000_000 }} />);
    screen.getByTestId("location-show-map").focus();
    await user.keyboard("{Enter}");
    fireEvent.error(screen.getByTestId("location-map").querySelector("img")!);
    expect(screen.getByRole("status")).toHaveTextContent("The map could not load");
    expect(document.activeElement).not.toBe(document.body);
    expect(screen.getByRole("group", { name: "Torre de Belém" })).toHaveFocus();
  });

  it("takes no focus when Show map is tapped while the focus is elsewhere", () => {
    renderApp(<MessageBubble message={{ id: "m8", text: torre, sender: "peer", timestamp: 1_700_000_000_000 }} />);
    const outside = document.body.appendChild(document.createElement("button"));
    try {
      outside.focus();
      fireEvent.click(screen.getByTestId("location-show-map"));
      expect(screen.getByTestId("location-map")).toBeInTheDocument();
      expect(outside).toHaveFocus();
    } finally { outside.remove(); }
  });

  it("asks again before loading the map of another place a contact's edit names, and forgets a failed one's line", () => {
    const at = (text: string, seq?: number) => ({ id: "m15", text, sender: "peer" as const, timestamp: 1_700_000_000_000,
      ...(seq && { edit: { seq, at: 1_700_000_000_000 + seq, history: [] } }) });
    const { container, rerender } = renderApp(<MessageBubble message={at(torre)} />);
    fireEvent.click(screen.getByTestId("location-show-map"));
    expect(screen.getByTestId("location-map").querySelectorAll("img")).toHaveLength(4);
    // Shown for the Torre de Belém: an edit to another place is not what Show map was pressed for.
    rerender(<MessageBubble message={at("meet me at geo:48.8584,2.2945", 1)} />);
    expect(screen.getByTestId("location-coordinates")).toHaveTextContent("48.85840, 2.29450");
    expect(container.querySelector("img[src*='openstreetmap']")).toBeNull();
    fireEvent.click(screen.getByTestId("location-show-map"));
    expect(screen.getByTestId("location-map").querySelectorAll("img")).toHaveLength(4);
    // The same place again (a typo fixed around it): the map stays as it was asked for.
    rerender(<MessageBubble message={at("meet me there: geo:48.8584,2.2945", 2)} />);
    expect(screen.getByTestId("location-map").querySelectorAll("img")).toHaveLength(4);
    // A map that failed to load: its line is not said of the next place, which loads once asked.
    fireEvent.error(screen.getByTestId("location-map").querySelector("img")!);
    expect(screen.getByRole("status")).toHaveTextContent("The map could not load");
    rerender(<MessageBubble message={at(torre, 3)} />);
    expect(screen.queryByRole("status")).toBeNull();
    fireEvent.click(screen.getByTestId("location-show-map"));
    expect(screen.getByTestId("location-map").querySelectorAll("img")).toHaveLength(4);
  });

  it("names the map link's site cut at its start, as a preview's address", () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)");
    renderApp(<MessageBubble message={{ id: "m9", text: "https://www.google.com/maps/place/@38.6916,-9.2160,17z", sender: "peer", timestamp: 1_700_000_000_000 }} />);
    const source = screen.getByTestId("location-source");
    expect(source.className).not.toMatch(/\btruncate\b/);
    expect(source.querySelector("bdi[dir=ltr]")).toHaveTextContent("google.com");
  });

  it("draws its coordinates left to right, so a right-to-left language keeps each minus before its number", () => {
    renderApp(<MessageBubble message={{ id: "m10", text: "https://maps.google.com/?q=-23.5505,-46.6333", sender: "peer", timestamp: 1_700_000_000_000 }} />);
    const coordinates = screen.getByTestId("location-coordinates");
    expect(coordinates).toHaveTextContent("-23.55050, -46.63330");
    expect(coordinates).toHaveAttribute("dir", "ltr");
  });

  it("comes from a map link too", () => {
    renderApp(<MessageBubble message={{ id: "m5", text: "https://www.openstreetmap.org/?mlat=38.6916&mlon=-9.2160#map=16/38.6916/-9.2160", sender: "me", timestamp: 1_700_000_000_000 }} />);
    expect(screen.getByTestId("location-coordinates")).toHaveTextContent("38.69160, -9.21600");
    expect(screen.getByTestId("location-name")).toHaveTextContent("Location");
  });
});
