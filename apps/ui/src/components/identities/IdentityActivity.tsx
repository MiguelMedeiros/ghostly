import { useEffect, useRef, useState } from "react";
import { engine } from "@ghostly/browser/platform/engine";
import type { LinkView, PublicPostImageView, PublicPostView, PublicProfileView } from "@ghostly/browser/shared/types";
import { usePublicActivity } from "../../hooks/usePublicActivity";
import { useLoadPublicProfiles } from "../../hooks/usePublicProfileRequest";
import { externalLinkProps } from "../../lib/externalLink";
import { shownUrl } from "../../lib/parse";
import { contactTag } from "../../lib/publicKeyLabel";
import { chatNamesForPeer } from "../../lib/storage";
import { RichText } from "../rich/RichText";
import { ACTIVITY_NETWORKS } from "./activityNetworks";
import { ago } from "./contactBadges";
import { contactFace, faceChoice, shownContactName } from "./contactFace";
import { hostList, profileCounts } from "./profileWords";
import { useI18n, type Translate } from "../../contexts/I18nContext";
import { ownDirection } from "../../lib/ownDirection";
import { textDirection } from "../../lib/documentLanguage";
import { isolate } from "../../lib/ownStatus";
import { problemLine } from "../../lib/problemText";
import type { Language } from "../../lib/settings";
import { formatAt } from "../../lib/time";
import { focusLost } from "../../lib/focus";
import "./identity-activity.css";


const fullDate = (seconds: number, language: Language) => formatAt(seconds * 1000, { dateStyle: "medium", timeStyle: "short" }, language);

/** What a chip reads of a chat's link: whose it is, and the identities that contact shared (the name they are shown by). */
export type ChipLink = Pick<LinkView, "id" | "peerPubKeyZ32"> & { identities?: Pick<NonNullable<LinkView["identities"]>, "received"> };

/** A contact's name for a chip, as the chat list shows it: a nickname, the identity they are shown as, their own name, or their key's tag. */
function contactName(linkId: string, links: readonly ChipLink[], t: Translate): string {
  const link = links.find(l => l.id === linkId);
  const peer = link?.peerPubKeyZ32;
  const session = peer ? chatNamesForPeer(peer) : undefined;
  const face = peer ? contactFace(link?.identities?.received, faceChoice(peer)) : undefined;
  return shownContactName({ nickname: session?.label, face, nick: session?.nick, fallback: t("common.unnamedContact", { key: contactTag(peer ?? linkId) }) }).name;
}

/**
 * The chosen identity of a contact, under the deck of their cards (ContactIdentitiesPanel.tsx): its public profile, its
 * counts, who of the reader's people it follows or is followed by, and its recent posts. Asked only while it is on
 * screen, from the hosts named at the bottom; what the account says about itself, never part of the proof. Posts are
 * safe rich text (apps/ui/src/lib/parse, no markup), their pictures loaded on a tap.
 */
export function IdentityActivity({ provider, subject, profile, links }: { provider: string; subject: string; profile?: PublicProfileView; links: readonly ChipLink[] }) {
  const { t } = useI18n();
  const on = useLoadPublicProfiles();
  const { posts, graph, loading, error, more, retry } = usePublicActivity(provider, subject, on);
  // The last More posts and a working Try again remove themselves: the focus goes to the first post they brought in
  // (the heading when none came, Try again when it failed again), not to the page. `at`: the first new post's index;
  // `waited`: the load was seen running (Try again's starts a render after the press).
  const heading = useRef<HTMLHeadingElement>(null), list = useRef<HTMLOListElement>(null), again = useRef<HTMLButtonElement>(null);
  const handTo = useRef<{ at: number; waited: boolean } | undefined>(undefined);
  useEffect(() => {
    const hand = handTo.current;
    if (!hand) return;
    if (loading) { hand.waited = true; return; }
    if (!hand.waited) return;
    handTo.current = undefined;
    if (!focusLost()) return;
    const post = list.current?.querySelectorAll<HTMLElement>("[data-testid=contact-activity-post]")[hand.at];
    (post ?? again.current ?? heading.current)?.focus();
  }, [loading, posts, error]);
  const network = Object.prototype.hasOwnProperty.call(ACTIVITY_NETWORKS, provider) ? ACTIVITY_NETWORKS[provider] : undefined;
  if (!network) return null;
  if (!on) return <p className="identity-activity-note" data-testid="contact-activity-off">{t("identities.activity.off", { settings: t("settings.title"), section: t("settings.security") })}</p>;
  const found = profile?.found ? profile : undefined;
  const counts = found ? profileCounts(found, t) : "";
  const hosts = [...new Set([...(found?.hosts ?? []), ...(posts?.hosts ?? []), ...(graph?.hosts ?? [])])];
  const state = loading === "posts" ? "loading" : error && !posts ? "error" : posts ? (posts.posts.length ? "posts" : "empty") : "idle";

  return (
    <section className="identity-activity" data-testid="contact-activity" data-provider={provider} data-state={state} aria-label={t("identities.activity.label", { network })}>
      {found && <div className="identity-activity-profile" data-testid="contact-activity-profile">
        {found.avatar?.startsWith("data:image/") && <img src={found.avatar} alt="" className="identity-activity-avatar" data-testid="contact-activity-avatar" />}
        <div className="identity-activity-who">
          {found.name && <span className="identity-activity-name" data-testid="contact-activity-name"><bdi>{found.name}</bdi></span>}
          {found.handle && <span className="identity-activity-handle" data-testid="contact-activity-handle"><bdi>{found.handle}</bdi></span>}
          {counts && <span className="identity-activity-counts" data-testid="contact-activity-counts">{counts}</span>}
        </div>
      </div>}
      {found?.about && <p className="identity-activity-about" data-testid="contact-activity-about"><bdi>{found.about}</bdi></p>}
      {(found?.website || posts?.profileUrl) && <div className="identity-activity-links">
        {found?.website && <a {...externalLinkProps(found.website)} rel="noopener noreferrer nofollow" dir="ltr" className="identity-activity-link" data-testid="contact-activity-website"><bdi>{shownUrl(found.website)}</bdi></a>}
        {posts?.profileUrl && <a {...externalLinkProps(posts.profileUrl)} className="identity-activity-link" data-testid="contact-activity-open-profile">{t("identities.activity.openIn", { network })}</a>}
      </div>}

      <Chips graph={graph} links={links} />

      <div className="identity-activity-posts-head">
        <h4 ref={heading} tabIndex={-1} className="identity-activity-heading">{t("identities.activity.posts")}</h4>
        {state === "error" && <button ref={again} type="button" className="identity-activity-button" data-testid="contact-activity-retry" onClick={() => { handTo.current = { at: 0, waited: false }; retry(); }}>{t("identities.activity.retry")}</button>}
      </div>
      {state === "loading" && <p className="identity-activity-note" data-testid="contact-activity-loading">{t("identities.activity.loading")}</p>}
      {state === "error" && <p className="identity-activity-note" role="alert" data-testid="contact-activity-error">{t("identities.activity.error", { error: error ?? "" })}</p>}
      {state === "empty" && <p className="identity-activity-note" data-testid="contact-activity-empty">{t("identities.activity.empty")}</p>}
      {posts && posts.posts.length > 0 && <ol ref={list} className="identity-activity-posts" data-testid="contact-activity-posts">
        {posts.posts.map(p => <Post key={p.id} post={p} provider={provider} subject={subject} network={network} />)}
      </ol>}
      {posts?.hidden ? <p className="identity-activity-note" data-testid="contact-activity-hidden">{t("identities.activity.hidden", { count: posts.hidden })}</p> : null}
      {posts?.more && <button type="button" className="identity-activity-button" data-testid="contact-activity-more" aria-disabled={loading === "more" || undefined} onClick={() => { if (!loading) handTo.current = { at: posts.posts.length, waited: false }; more(); }}>{loading === "more" ? t("identities.activity.loading") : t("identities.activity.more")}</button>}
      {error && posts && <p className="identity-activity-note" role="alert" data-testid="contact-activity-error">{t("identities.activity.error", { error })}</p>}

      {hosts.length > 0 && <p className="identity-activity-source" data-testid="contact-activity-source">{t("identities.activity.source", { hosts: hostList(hosts, t) })}</p>}
    </section>
  );
}

/** "Follows you", "You follow", and the reader's contacts it follows or is followed by. Only what is true is shown. */
function Chips({ graph, links }: { graph?: PublicGraphViewLike | null; links: readonly ChipLink[] }) {
  const { t, language } = useI18n();
  if (!graph?.compared) return null;
  const any = graph.followsYou || graph.youFollow || graph.contacts.length > 0;
  if (!any) return null;
  const rtl = textDirection(language) === "rtl";
  return (
    <ul className="identity-activity-chips" data-testid="contact-activity-chips" aria-label={t("identities.activity.peopleYouKnow")}>
      {graph.followsYou && <li className="identity-activity-chip" data-accent="" data-testid="contact-activity-follows-you">{t("identities.activity.followsYou")}</li>}
      {graph.youFollow && <li className="identity-activity-chip" data-testid="contact-activity-you-follow">{t("identities.activity.youFollow")}</li>}
      {graph.contacts.map(c => {
        const name = contactName(c.linkId, links, t);
        const shown = rtl ? isolate(name) : name;
        const how = c.follows && c.followedBy ? t("identities.activity.mutual", { name: shown }) : c.follows ? t("identities.activity.follows", { name: shown }) : t("identities.activity.followedBy", { name: shown });
        // The arrow points from the follower to the one followed: mirrored where the app reads right to left, since it
        // then sits to the right of the name ("⇄" is the same either way).
        return <li key={c.linkId} className="identity-activity-chip" data-testid="contact-activity-contact" data-link={c.linkId} title={how} aria-label={how}>
          <span aria-hidden="true" className="inline-block rtl:-scale-x-100">{c.follows && c.followedBy ? "⇄" : c.follows ? "→" : "←"}</span> <bdi>{name}</bdi>
        </li>;
      })}
    </ul>
  );
}
type PublicGraphViewLike = NonNullable<ReturnType<typeof usePublicActivity>["graph"]>;

function Post({ post, provider, subject, network }: { post: PublicPostView; provider: string; subject: string; network: string }) {
  const { t, language } = useI18n();
  return (
    <li tabIndex={-1} className="identity-activity-post" data-testid="contact-activity-post" data-post={post.id}>
      {post.text && <RichText text={post.text} className="identity-activity-post-text" testId="contact-activity-post-text" />}
      {post.images.length > 0 && <div className="identity-activity-images">
        {post.images.map((img, i) => <PostImage key={i} index={i} image={img} postId={post.id} provider={provider} subject={subject} />)}
      </div>}
      <div className="identity-activity-post-meta">
        <time dateTime={new Date(post.createdAt * 1000).toISOString()} title={fullDate(post.createdAt, language)} data-testid="contact-activity-post-time">{ago(post.createdAt, undefined, language)}</time>
        {post.reply && <span>· {t("identities.activity.reply")}</span>}
        {post.url && <a {...externalLinkProps(post.url)} className="identity-activity-link" data-testid="contact-activity-post-open" aria-label={t("identities.activity.openPostIn", { network })}>{t("identities.activity.open")}</a>}
      </div>
    </li>
  );
}

/** A post's picture: a button naming the host until tapped, then the re-encoded picture (or why there is none). */
function PostImage({ image, index, postId, provider, subject }: { image: { host?: string; alt?: string }; index: number; postId: string; provider: string; subject: string }) {
  const [shown, setShown] = useState<PublicPostImageView>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { t } = useI18n();
  const from = image.host ?? t("identities.activity.accountServer");
  if (shown?.src) return <img src={shown.src} alt={image.alt ?? ""} width={shown.width} height={shown.height} className="identity-activity-picture" data-testid="contact-activity-post-picture" />;
  const load = () => {
    if (busy) return;
    setBusy(true); setError("");
    void engine.call("loadPublicPostImage", { provider, subject, postId, index })
      .then(v => { setShown(v); if (!v.src) setError(v.miss ? t("identities.activity.notShownWhy", { reason: v.miss }) : t("identities.activity.notShown")); }, e => setError(problemLine(e, t)))
      .finally(() => setBusy(false));
  };
  return (
    <span className="identity-activity-image">
      <button type="button" className="identity-activity-image-button" data-testid="contact-activity-post-image" aria-disabled={busy || undefined} onClick={load}
        title={t("identities.activity.imageHint", { from })}>
        {busy ? t("identities.activity.loading") : t("identities.activity.showPicture")}<span className="identity-activity-image-host">{from}</span>
      </button>
      {image.alt && <span className="identity-activity-image-alt">{image.alt}</span>}
      {error && <span className="identity-activity-note" role="alert" dir={ownDirection(error)} data-testid="contact-activity-post-image-error">{error}</span>}
    </span>
  );
}
