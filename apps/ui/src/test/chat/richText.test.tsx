import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { MessageBubble } from "../../components/MessageBubble";
import { previewText } from "../../lib/chatList";
import type { ChatMessage } from "../../lib/types";
import { renderApp } from "../render";
import { plainSpaces } from "../timeSpaces";

// covers: chat.rich.format, chat.rich.code, chat.rich.spoiler, chat.rich.blob, chat.rich.time, chats.list.rows

/** Sent on 2026-09-25 at 12:00 UTC: history, so no entry animation. */
const SENT = Date.UTC(2026, 8, 25, 12);
const message = (text: string, patch: Partial<ChatMessage> = {}): ChatMessage => ({ id: "m1", text, sender: "peer", timestamp: SENT, ...patch });
const bubble = (text: string, patch: Partial<ChatMessage> = {}) => renderApp(<MessageBubble message={message(text, patch)} peerPubKey="peer" />);
const text = () => screen.getByTestId("message-text");

describe("formatting", () => {
  it("draws bold, italic, strike and code as elements, without the markers", () => {
    bubble("*bold* _italic_ ~~strike~~ `code`");
    expect(text().querySelector("strong")).toHaveTextContent(/^bold$/);
    expect(text().querySelector("em")).toHaveTextContent(/^italic$/);
    expect(text().querySelector("s")).toHaveTextContent(/^strike$/);
    expect(text().querySelector("code")).toHaveTextContent(/^code$/);
    expect(text()).toHaveTextContent("bold italic strike code");
  });

  it("never renders markup from the message", () => {
    const { container } = bubble('<b>not bold</b> <img src=x onerror="alert(1)"> *<i>still text</i>*');
    expect(container.querySelector("b, i, img")).toBeNull();
    expect(text()).toHaveTextContent('<b>not bold</b> <img src=x onerror="alert(1)"> <i>still text</i>');
    expect(text().querySelector("strong")).toHaveTextContent("<i>still text</i>");
  });

  it("keeps links, inside formatting too", () => {
    bubble("*read https://ghostly.tools/docs.*");
    const link = within(text().querySelector("strong")!).getByRole("link");
    expect(link).toHaveAttribute("href", "https://ghostly.tools/docs");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
  });

  it("stays one inline line when there is no block, so the time sits at its end", () => {
    bubble("*hi*");
    expect(text().tagName).toBe("SPAN");
  });

  it("leaves big emoji, pictures and money as they were", () => {
    const { container, unmount } = bubble("👻");
    expect(container.querySelector(".chat-text-emoji")).toHaveTextContent("👻");
    unmount();
    bubble("https://media.giphy.com/media/abc123/200w");
    expect(screen.queryByTestId("message-text")).toBeNull();
  });
});

describe("spoilers", () => {
  it("hide their text from sight and from screen readers until tapped", async () => {
    const { user } = bubble("the butler did it: ||it was the gardener||");
    const spoiler = screen.getByRole("button", { name: "Hidden text. Tap to show it" });
    expect(spoiler.firstElementChild).toHaveAttribute("aria-hidden", "true");
    await user.click(spoiler);
    expect(screen.queryByRole("button", { name: "Hidden text. Tap to show it" })).toBeNull();
    expect(screen.getByTestId("rich-spoiler")).toHaveAttribute("data-shown");
    expect(screen.getByTestId("rich-spoiler").querySelector("[aria-hidden]")).toBeNull();
    expect(screen.getByTestId("rich-spoiler")).toHaveTextContent("it was the gardener");
  });

  it("open from the keyboard", async () => {
    const { user } = bubble("||secret||");
    await user.tab();
    expect(screen.getByTestId("rich-spoiler")).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(screen.getByTestId("rich-spoiler")).toHaveAttribute("data-shown");
  });

  it.each([["Enter", "{Enter}"], ["Space", " "]])("keep the focus on the text they uncover (%s)", async (_, keys) => {
    const { user } = bubble("the ending: ||the ghost was the narrator||");
    await user.tab();
    const spoiler = screen.getByTestId("rich-spoiler");
    expect(spoiler).toHaveFocus();
    await user.keyboard(keys);
    expect(spoiler).toHaveAttribute("data-shown");
    // The same node holds the focus (not the page's body), still focusable but out of the Tab order.
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).toBe(spoiler);
    expect(screen.getByTestId("rich-spoiler")).toBe(spoiler);
    expect(spoiler).toHaveAttribute("tabindex", "-1");
    expect(spoiler).not.toHaveAttribute("role");
    expect(spoiler).toHaveTextContent("the ghost was the narrator");
  });

  it("take no focus when tapped while it is elsewhere", async () => {
    bubble("||secret||");
    const outside = document.body.appendChild(document.createElement("button"));
    try {
      outside.focus();
      fireEvent.click(screen.getByTestId("rich-spoiler"));
      expect(screen.getByTestId("rich-spoiler")).toHaveAttribute("data-shown");
      expect(outside).toHaveFocus();
    } finally { outside.remove(); }
  });

  it("cover the new words of a contact's edit again, and stay shown when the edit leaves them as they were", async () => {
    const draw = (text: string) => <MessageBubble message={message(text)} peerPubKey="peer" />;
    const { user, rerender } = bubble("the answer is ||forty two||");
    await user.click(screen.getByTestId("rich-spoiler"));
    expect(screen.getByTestId("rich-spoiler")).toHaveAttribute("data-shown");
    // Only the words around it change: what was uncovered is still the same.
    rerender(draw("the answer, as said, is ||forty two||"));
    expect(screen.getByTestId("rich-spoiler")).toHaveAttribute("data-shown");
    // New words under it: covered, until tapped again.
    rerender(draw("the answer, as said, is ||a new secret||"));
    expect(screen.getByTestId("rich-spoiler")).not.toHaveAttribute("data-shown");
    expect(screen.getByRole("button", { name: "Hidden text. Tap to show it" }).firstElementChild).toHaveAttribute("aria-hidden", "true");
  });

  it("keep a link inside unreachable until shown", async () => {
    const { user } = bubble("||https://x.example/secret||");
    expect(screen.getByTestId("rich-spoiler").querySelector("[inert]")).not.toBeNull();
    await user.click(screen.getByTestId("rich-spoiler"));
    expect(screen.getByRole("link")).toHaveAttribute("href", "https://x.example/secret");
  });
});

describe("code blocks", () => {
  // The highlighter is a lazy import, read and transformed on first use: on a loaded machine that alone took longer
  // than a test waits for the block to be drawn again. Loaded once here, each test waits only for its own redraw.
  beforeAll(async () => { await import("../../components/rich/highlight"); }, 60_000);

  it("show the code with its language, highlighted once the highlighter loads", async () => {
    bubble("look:\n```ts\nconst answer: number = 42;\n```\nnice");
    const block = screen.getByTestId("rich-codeblock");
    expect(block).toHaveAttribute("data-lang", "ts");
    expect(block).toHaveTextContent("ts");
    expect(block.querySelector("pre")).toHaveTextContent("const answer: number = 42;");
    await waitFor(() => expect(block).toHaveAttribute("data-highlighted"));
    expect(block.querySelector(".hljs-keyword")).toHaveTextContent("const");
    expect(block.querySelector(".hljs-number")).toHaveTextContent("42");
    // A block makes the text a block too; the words around it stay.
    expect(text().tagName).toBe("DIV");
    expect(text()).toHaveTextContent(/^look:.*nice$/);
  });

  it("stay plain for a language the build does not know, or none", async () => {
    bubble("```brainfuck\n+[-->-[>>+>-----<<]<--<---]>-.\n```\n```\nplain\n```");
    const [unknown, none] = screen.getAllByTestId("rich-codeblock");
    expect(none).toHaveTextContent("Code");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(unknown).not.toHaveAttribute("data-highlighted");
    expect(unknown.querySelector("pre")).toHaveTextContent("+[-->-[>>+>-----<<]<--<---]>-.");
  });

  it("copy their code", async () => {
    const { user } = bubble("```py\nprint('hi')\n```");
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    await user.click(screen.getByTestId("rich-codeblock-copy"));
    expect(writeText).toHaveBeenCalledWith("print('hi')");
    expect(screen.getByTestId("rich-codeblock-copy")).toHaveTextContent("Copied");
  });

  // Direction controls and invisible characters: drawn as what they are, so the block reads in the order Copy writes.
  const RAW = /[\u200b\u202a-\u202e\u2066-\u2069]/;
  const TRICKY = "echo one; \u2067\u2066echo two \u2069\u2066# note\u2069\u2069\nls \u202etxt.exe\u200b";

  it("draw a direction control or an invisible character as a marker, warn, and copy what was sent", async () => {
    const { user } = bubble("```sh\n" + TRICKY + "\n```");
    const block = screen.getByTestId("rich-codeblock");
    await waitFor(() => expect(block).toHaveAttribute("data-highlighted"));
    const pre = block.querySelector("pre")!;
    expect(pre.textContent).not.toMatch(RAW);
    expect(pre.textContent).toBe("echo one; <U+2067><U+2066>echo two <U+2069><U+2066># note<U+2069><U+2069>\nls <U+202E>txt.exe<U+200B>");
    expect(pre.querySelectorAll(".rich-hidden-char")).toHaveLength(8);
    expect(within(block).getByTestId("rich-codeblock-hidden")).toHaveTextContent("This code holds hidden or direction-changing characters");
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    await user.click(screen.getByTestId("rich-codeblock-copy"));
    expect(writeText).toHaveBeenCalledWith(TRICKY);
  });

  // In Arabic a bare <U+…> in the sentence had its < and > mirrored around the U: drawn as <…+U>.
  it.each(["en", "pt", "es", "fr", "it", "ja", "zh", "ar"] as const)("name the marker left to right in the warning (%s)", (language) => {
    renderApp(<MessageBubble message={message("```\nls ‮txt.exe\n```")} peerPubKey="peer" />, { language });
    const note = screen.getByTestId("rich-codeblock-hidden");
    const marker = note.querySelector("[dir=ltr]");
    expect(marker).toHaveTextContent(/^<U\+…>$/);
    expect(note.textContent!.split("<U+…>")).toHaveLength(2);
  });

  it("draw the markers in a block that is not highlighted too", () => {
    bubble("```\nls \u202etxt.exe\n```");
    const block = screen.getByTestId("rich-codeblock");
    expect(block.querySelector("pre")!.textContent).toBe("ls <U+202E>txt.exe");
    expect(within(block).getByTestId("rich-codeblock-hidden")).toBeInTheDocument();
  });

  it("draw the markers in inline code", () => {
    bubble("run `rm \u202efdp.txt` now");
    const code = text().querySelector("code")!;
    expect(code.textContent).toBe("rm <U+202E>fdp.txt");
    expect(code.querySelector(".rich-hidden-char")).toHaveTextContent("<U+202E>");
  });

  it("show a block without any as before, with no warning", async () => {
    bubble("```py\nprint('hi')\n```");
    const block = screen.getByTestId("rich-codeblock");
    await waitFor(() => expect(block).toHaveAttribute("data-highlighted"));
    expect(block.querySelector("pre")!.textContent).toBe("print('hi')");
    expect(block.querySelector(".rich-hidden-char")).toBeNull();
    expect(within(block).queryByTestId("rich-codeblock-hidden")).toBeNull();
  });

  it("pretty-print a message that is JSON", () => {
    bubble('{"amount":21,"memo":"coffee"}');
    const block = screen.getByTestId("rich-codeblock");
    expect(block).toHaveAttribute("data-lang", "json");
    expect(block.querySelector("pre")!.textContent).toBe('{\n  "amount": 21,\n  "memo": "coffee"\n}');
  });
});

describe("long blobs", () => {
  const KEY = "A1b2".repeat(30);

  it("fold to a line with Show all and Copy", async () => {
    const { user } = bubble(`my key ${KEY}`);
    const blob = screen.getByTestId("rich-blob");
    const toggle = within(blob).getByTestId("rich-blob-toggle");
    expect(toggle).toHaveTextContent("Show all");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    await user.click(toggle);
    expect(blob).toHaveAttribute("data-open");
    expect(toggle).toHaveTextContent("Show less");
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    await user.click(within(blob).getByTestId("rich-blob-copy"));
    expect(writeText).toHaveBeenCalledWith(KEY);
  });

  it("are inline, so the one line break typed after one starts the next line right under it", () => {
    bubble(`key ${KEY}\nfrom the Mac`);
    // The message's text, pre-wrap, keeps its "\n": a block blob ended a line itself, and the "\n" drew one more, empty.
    expect(text().textContent).toMatch(/Copy\nfrom the Mac$/);
    const css = readFileSync(join(fileURLToPath(import.meta.url), "../../../components/rich/rich-text.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const rule = /\.rich-blob\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule).toMatch(/display:\s*inline-flex;/);
    expect(rule).toMatch(/(^|[;\s])width:\s*100%;/);
    // On a touch screen Copy's 46px hit area reaches 13px under the key's line: the next line's time must stay off it.
    // The room is kept under the very query that grows the hit areas (a phone on its side and a tablet too).
    const touch = "@media (width < 768px), (pointer: coarse)";
    const hitArea = css.split(touch).slice(1).some((block) => /^\s*\{[^@]*\.rich-action\.tap-target::after\s*\{[^}]*min-height:\s*46px/.test(block));
    expect(hitArea).toBe(true);
    const room = css.split(touch).slice(1).map((block) => /^\s*\{\s*\.rich-blob\s*\{([^}]*)\}/.exec(block)?.[1]).find(Boolean) ?? "";
    expect(room).toMatch(/margin-block-end:\s*14px;/);
  });
});

describe("times", () => {
  it("show the reader's local time on hover (title) and on a tap", async () => {
    const { user } = bubble("standup at 14:00 UTC");
    const time = screen.getByTestId("rich-time");
    const button = within(time).getByRole("button", { name: "14:00 UTC" });
    // Its spaces aside (timeSpaces.ts): the space before "AM"/"PM" is held by the app on one runtime and not another.
    const local = plainSpaces(new Date(Date.UTC(2026, 8, 25, 14)).toLocaleString([], { hour: "2-digit", minute: "2-digit", timeZoneName: "short" }));
    expect(plainSpaces(button.getAttribute("title")!)).toBe(`${local} your time`);
    expect(time.querySelector("time")).toHaveAttribute("datetime", "2026-09-25T14:00:00.000Z");
    expect(screen.queryByTestId("rich-time-local")).toBeNull();
    await user.click(button);
    expect(plainSpaces(screen.getByTestId("rich-time-local").textContent!)).toContain(`(${local} your time)`);
  });

  it("leaves a time without a zone alone", () => {
    bubble("see you at 14:00");
    expect(screen.queryByTestId("rich-time")).toBeNull();
  });

  it("translates the local-time label", () => {
    renderApp(<MessageBubble message={message("at 14:00 UTC")} peerPubKey="peer" />, { language: "pt" });
    expect(screen.getByRole("button", { name: "14:00 UTC" }).getAttribute("title")).toMatch(/no seu horário$/);
  });
});

describe("chat list previews", () => {
  it("read without markers, and never show a spoiler", () => {
    expect(previewText("*Hi* _there_ ~~old~~ `x` ||the ending||")).toBe("Hi there old x ▒▒▒");
    expect(previewText("```ts\nconst a = 1;\n```")).toBe("const a = 1;");
  });

  it("still name money", () => {
    expect(previewText("cashuAeyJ0b2tlbiI6W3sibWludCI6Imh0dHBzOi8vbWludCJ9XX0")).toBe("⚡ Ecash");
  });
});
