import { act, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { PublicGraphView, PublicPostsView, PublicProfileView } from "@ghostly/browser/shared/types";
import { IdentityActivity } from "../../components/identities/IdentityActivity";
import { linkView } from "../fakeEngine";
import { renderApp } from "../render";
import { saveSession } from "../../lib/storage";
import { LANGUAGES, lookup } from "../i18n/locales";

// covers: proofs.public-activity, proofs.public-activity.graph, proofs.public-profile.setting

const KEY = "y".repeat(52);
const now = () => Math.floor(Date.now() / 1000);
const profile = (patch: Partial<PublicProfileView> = {}): PublicProfileView => ({
  found: true, name: "Pat", handle: "@pat", about: "Builds things", website: "https://pat.example/blog", followers: 1204, following: 87,
  hosts: ["nexus.pubky.app"], fetchedAt: now() - 60, ...patch,
});
const posts = (patch: Partial<PublicPostsView> = {}): PublicPostsView => ({
  posts: [
    { id: "p1", createdAt: now() - 7200, text: "Hello **world** https://example.com/x", url: `https://pubky.app/post/${KEY}/p1`, images: [{ host: "nexus.pubky.app", alt: "a cat" }] },
    { id: "p2", createdAt: now() - 86400, text: "<img src=x onerror=alert(1)>", reply: true, images: [] },
  ],
  more: true, hosts: ["nexus.pubky.app"], fetchedAt: now(), profileUrl: `https://pubky.app/profile/${KEY}`, ...patch,
});
const graph = (patch: Partial<PublicGraphView> = {}): PublicGraphView => ({
  compared: true, followsYou: true, youFollow: false, contacts: [{ linkId: "L-carol", follows: true, followedBy: true }], hosts: ["nexus.pubky.app"], fetchedAt: now(), ...patch,
});
const links = [linkView({ id: "L-carol", peerPubKeyZ32: "carolkey" })];

function show(options: { posts?: PublicPostsView | null | Error; graph?: PublicGraphView | null; profile?: PublicProfileView } = {}) {
  const shown = renderApp(<IdentityActivity provider="pubky" subject={KEY} profile={options.profile ?? profile()} links={links} />);
  shown.engine.on("loadPublicPosts", () => { const p = options.posts === undefined ? posts() : options.posts; if (p instanceof Error) throw p; return p; });
  shown.engine.on("loadPublicGraph", () => (options.graph === undefined ? graph() : options.graph));
  return shown;
}

describe("a contact's identity: profile, people you know, posts", () => {
  it("asks once for posts and follows of exactly this identity, and shows them", async () => {
    const { engine } = show();
    saveSession({ id: "s-carol", mySeedB64: "seed", peerPubKeyB64: "carolkey", encKeyB64: "enc", messages: [], createdAt: 0, label: "Carol" });
    await screen.findByTestId("contact-activity-posts");
    expect(engine.callsTo("loadPublicPosts")).toEqual([{ provider: "pubky", subject: KEY, force: false }]);
    expect(engine.callsTo("loadPublicGraph")).toEqual([{ provider: "pubky", subject: KEY, force: false }]);
    expect(screen.getByTestId("contact-activity-name")).toHaveTextContent("Pat");
    expect(screen.getByTestId("contact-activity-counts")).toHaveTextContent("1,204 followers · 87 following");
    expect(screen.getByTestId("contact-activity-website")).toHaveAttribute("href", "https://pat.example/blog");
    expect(screen.getByTestId("contact-activity-website")).toHaveAttribute("rel", "noopener noreferrer nofollow");
    expect(screen.getByTestId("contact-activity-open-profile")).toHaveAttribute("href", `https://pubky.app/profile/${KEY}`);
    expect(screen.getByTestId("contact-activity-follows-you")).toBeInTheDocument();
    expect(screen.queryByTestId("contact-activity-you-follow")).toBeNull();
    const chip = screen.getByTestId("contact-activity-contact");
    expect(chip).toHaveTextContent("Carol");
    expect(chip).toHaveAttribute("aria-label", "Follows Carol, and Carol follows them");
    const [first, second] = screen.getAllByTestId("contact-activity-post");
    expect(within(first).getByTestId("contact-activity-post-time")).toHaveTextContent(/2 h|2 hours/);
    expect(within(first).getByTestId("contact-activity-post-open")).toHaveAttribute("href", `https://pubky.app/post/${KEY}/p1`);
    expect(first.querySelector("strong")).toHaveTextContent("world");
    // Markup in a post is text, never an element.
    expect(second.querySelector("img")).toBeNull();
    expect(within(second).getByTestId("contact-activity-post-text")).toHaveTextContent("<img src=x onerror=alert(1)>");
    expect(second).toHaveTextContent("Reply");
    expect(screen.getByTestId("contact-activity-source")).toHaveTextContent("Loaded from nexus.pubky.app");
  });

  it("pictures load only on a tap, from the post kept by the engine", async () => {
    const { engine, user } = show();
    engine.on("loadPublicPostImage", () => ({ src: "data:image/jpeg;base64,/9j/2Q==", hosts: ["nexus.pubky.app"], width: 64, height: 48 }));
    const button = await screen.findByTestId("contact-activity-post-image");
    expect(button).toHaveTextContent("nexus.pubky.app");
    expect(engine.callsTo("loadPublicPostImage")).toEqual([]);
    expect(document.querySelector("img[src^='https:']")).toBeNull();
    await user.click(button);
    const picture = await screen.findByTestId("contact-activity-post-picture");
    expect(picture).toHaveAttribute("alt", "a cat");
    expect(engine.callsTo("loadPublicPostImage")).toEqual([{ provider: "pubky", subject: KEY, postId: "p1", index: 0 }]);
  });

  it("a refused picture says why", async () => {
    const { engine, user } = show();
    engine.on("loadPublicPostImage", () => ({ miss: "it is a GIF", hosts: [] }));
    await user.click(await screen.findByTestId("contact-activity-post-image"));
    expect(await screen.findByTestId("contact-activity-post-image-error")).toHaveTextContent("Not shown: it is a GIF.");
  });

  it("more posts on demand", async () => {
    const { engine, user } = show();
    await user.click(await screen.findByTestId("contact-activity-more"));
    await act(async () => {});
    expect(engine.callsTo("loadPublicPosts")).toContainEqual({ provider: "pubky", subject: KEY, more: true });
  });

  // The last More posts and a working Try again remove themselves: the focus fell to the page, the next Tab at its top.
  it("the last More posts, pressed from the keyboard, hands the focus to the first post it brought in", async () => {
    const { engine, user } = show();
    const more = await screen.findByTestId("contact-activity-more");
    const older = [{ id: "p3", createdAt: now() - 90000, text: "third", images: [] }, { id: "p4", createdAt: now() - 95000, text: "fourth", images: [] }];
    engine.on("loadPublicPosts", () => posts({ posts: [...posts().posts, ...older], more: false }));
    more.focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByTestId("contact-activity-more")).toBeNull());
    const shown = screen.getAllByTestId("contact-activity-post");
    expect(shown).toHaveLength(4);
    expect(shown[2]).toHaveFocus();
  });

  it("a working Try again hands the focus to the first post; one that finds none, to the heading; one that fails, keeps it", async () => {
    const { engine, user } = show({ posts: new Error("The Pubky index answered 503") });
    engine.on("loadPublicPosts", () => { throw new Error("The Pubky index answered 503"); });
    (await screen.findByTestId("contact-activity-retry")).focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(screen.getByTestId("contact-activity-retry")).toHaveFocus());

    engine.on("loadPublicPosts", () => posts({ posts: [], more: false }));
    await user.keyboard("{Enter}");
    await screen.findByTestId("contact-activity-empty");
    await waitFor(() => expect(screen.getByRole("heading", { name: "Posts" })).toHaveFocus());
  });

  it("a working Try again with posts hands the focus to the first one", async () => {
    const { engine, user } = show({ posts: new Error("The Pubky index answered 503") });
    const again = await screen.findByTestId("contact-activity-retry");
    engine.on("loadPublicPosts", () => posts());
    again.focus();
    await user.keyboard("{Enter}");
    await screen.findByTestId("contact-activity-posts");
    await waitFor(() => expect(screen.getAllByTestId("contact-activity-post")[0]).toHaveFocus());
  });

  it("loading, empty and error states; Try again asks again", async () => {
    let release!: (v: PublicPostsView) => void;
    const { engine, user } = renderApp(<IdentityActivity provider="pubky" subject={KEY} profile={profile()} links={links} />);
    engine.on("loadPublicGraph", () => graph({ compared: false, followsYou: false, contacts: [] }));
    engine.on("loadPublicPosts", () => new Promise<PublicPostsView>(r => { release = r; }));
    expect(await screen.findByTestId("contact-activity-loading")).toBeInTheDocument();
    expect(screen.queryByTestId("contact-activity-chips")).toBeNull();
    await act(async () => release(posts({ posts: [], more: false })));
    expect(await screen.findByTestId("contact-activity-empty")).toHaveTextContent("No posts yet.");
    engine.on("loadPublicPosts", () => { throw new Error("The Pubky index answered 503"); });
    screen.getByTestId("contact-activity");
    const again = renderApp(<IdentityActivity provider="pubky" subject={"z".repeat(52)} links={links} />);
    expect(await within(again.container).findByTestId("contact-activity-error")).toHaveTextContent("503");
    engine.on("loadPublicPosts", () => posts());
    await user.click(within(again.container).getByTestId("contact-activity-retry"));
    await within(again.container).findByTestId("contact-activity-posts");
    expect(engine.callsTo("loadPublicPosts").slice(-1)[0]).toEqual({ provider: "pubky", subject: "z".repeat(52), force: true });
  });

  it("relays that do not answer are said in the reader's language, as a first page or a next one", async () => {
    const pt = renderApp(<IdentityActivity provider="nostr" subject={"a".repeat(64)} links={links} />, { language: "pt" });
    pt.engine.on("loadPublicGraph", () => null);
    pt.engine.on("loadPublicPosts", () => { throw new Error("No relay answered"); });
    const error = await within(pt.container).findByTestId("contact-activity-error");
    expect(error).toHaveTextContent("Não foi possível carregar as publicações: Os relays não responderam. Verifique sua conexão e tente de novo.");
    expect(error).not.toHaveTextContent("No relay answered");
    expect(within(pt.container).getByTestId("contact-activity-retry")).toBeInTheDocument();
    pt.unmount();

    const ja = renderApp(<IdentityActivity provider="nostr" subject={"b".repeat(64)} links={links} />, { language: "ja" });
    ja.engine.on("loadPublicGraph", () => null);
    ja.engine.on("loadPublicPosts", () => posts());
    const more = await within(ja.container).findByTestId("contact-activity-more");
    ja.engine.on("loadPublicPosts", () => { throw new Error("No relay answered"); });
    await ja.user.click(more);
    const later = await within(ja.container).findByTestId("contact-activity-error");
    expect(later).toHaveTextContent("投稿を読み込めませんでした: リレーが応答しませんでした。接続を確認して、もう一度お試しください。");
  });

  it("with Load public profiles off, nothing is asked", async () => {
    const { engine } = renderApp(<IdentityActivity provider="pubky" subject={KEY} profile={profile()} links={links} />);
    act(() => engine.update({ settings: { ...engine.state.settings, publicProfiles: false } }));
    expect(await screen.findByTestId("contact-activity-off")).toBeInTheDocument();
    await act(async () => {});
    // The first render may have asked before the state arrived; after it, nothing more.
    const asked = engine.callsTo("loadPublicPosts").length;
    await act(async () => {});
    expect(engine.callsTo("loadPublicPosts").length).toBe(asked);
    expect(screen.queryByTestId("contact-activity-posts")).toBeNull();
  });

  it.each(LANGUAGES)("with public profiles off, the note names the Settings section the menu shows (%s)", async (language) => {
    const { engine, unmount } = renderApp(<IdentityActivity provider="pubky" subject={KEY} profile={profile()} links={links} />, { language });
    act(() => engine.update({ settings: { ...engine.state.settings, publicProfiles: false } }));
    const note = await screen.findByTestId("contact-activity-off");
    expect(note).toHaveTextContent(lookup(language, "settings.title")!);
    expect(note).toHaveTextContent(lookup(language, "settings.security")!);
    unmount();
  });

  it("a network without posts shows nothing", () => {
    const { container } = renderApp(<IdentityActivity provider="domain" subject="example.com" links={links} />);
    expect(container.querySelector("[data-testid=contact-activity]")).toBeNull();
  });
});
