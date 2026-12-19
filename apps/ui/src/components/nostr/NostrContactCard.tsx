import { useEffect, useRef, useState } from "react";
import { engine } from "@ghostly/browser/platform/engine";
import type { NostrContactView, NostrDraftRequest, NostrNoteView } from "@ghostly/browser/nostr/types";
import { useEngineValue } from "../../lib/engineState";
import { agoIn } from "../../lib/relativeTime";
import { useI18n } from "../../contexts/I18nContext";
import { Button, Notice } from "../wallet/ui";
import { NostrPublishDialog } from "./NostrPublishDialog";
import { externalLinkProps } from "../../lib/externalLink";
import { problemLine } from "../../lib/problemText";
import { initial } from "../../lib/initial";
import { shownUrl } from "../../lib/parse";
import { namesText } from "../../lib/listText";
import { isolate } from "../../lib/ownStatus";
import { focusLost } from "../../lib/focus";


/**
 * What a contact's proven Nostr key lets the person see, each part on request: the profile (kind 0),
 * whom they follow (kind 3) with direction hints against the person's own list, and their recent notes
 * (kind 1), moderated by the person's own mute list. Every part shows where it came from and when. `compact` (on the
 * Nostr ID card's back) says what loading reveals in one short line. `turning`: that back is still swinging round,
 * and its buttons wait, as the rest of the back's do (ContactIdentitiesPanel.tsx). The engine state carries only how
 * many posts were loaded: the posts themselves are asked (`nostrContactNotes`) while this card is on screen.
 */
export function NostrContactCard({ linkId, view, name, compact = false, turning = false }: { linkId: string; view: NostrContactView; name: string; compact?: boolean; turning?: boolean }) {
  const { t, language } = useI18n();
  const ago = agoIn(language);
  // Only the Nostr part of the engine's state (the relays asked, the person's own keys): not every state.
  const nostr = useEngineValue(state => state?.nostr);
  const settings = nostr?.settings;
  const own = nostr?.own ?? [];
  const [error, setError] = useState("");
  const [publish, setPublish] = useState<NostrDraftRequest | null>(null);
  const busy = view.loading;
  const wait = !!busy || turning;
  const p = view.profile, f = view.follows, n = view.notes;
  const notes = useShownNotes(linkId, view, own.map(o => o.mute?.fetchedAt ?? 0).join(" "));
  // The last Older notes removes itself: the focus goes to the first note it brought in (`at`, its index here), to the
  // last note when none came, or to Refresh notes when none is shown, not to the page. `from`: the load time before the
  // press; `seen`: the load was seen running. The load's end is the signal, not its time (whole seconds: a load in the
  // same second keeps it); a load that failed (its error) drops the hand.
  const list = useRef<HTMLUListElement>(null), row = useRef<HTMLDivElement>(null);
  const older = useRef<{ at: number; from: number; seen: boolean } | undefined>(undefined);
  useEffect(() => {
    const hand = older.current;
    if (!hand || !n) return;
    if (busy) { hand.seen = true; return; }
    if (!hand.seen && n.fetchedAt === hand.from) return;
    if (view.error) { older.current = undefined; return; }
    if (n.count > 0 && !notes.fresh) return;
    older.current = undefined;
    const shown = list.current?.querySelectorAll<HTMLElement>("[data-testid=nostr-note]");
    if (focusLost()) (shown?.[hand.at] ?? shown?.[shown.length - 1] ?? row.current?.querySelector<HTMLElement>("[data-testid=nostr-load-notes]"))?.focus();
  }, [notes, busy, n, view.error]);
  const load = (what: "profile" | "follows" | "notes", more = false) => {
    setError("");
    older.current = more && n ? { at: notes.list?.length ?? 0, from: n.fetchedAt, seen: false } : undefined;
    void engine.call("nostrLoadContact", { linkId, subject: view.subject, what, more }).catch(e => { older.current = undefined; setError(problemLine(e, t)); });
  };
  const loadOwn = (subject: string) => { setError(""); void engine.call("nostrLoadOwn", { subject }).catch(e => setError(problemLine(e, t))); };
  const profile = p?.profile;
  const myKey = f?.hints?.myKey ?? own[0]?.subject;
  const relays = settings?.relays ?? [];
  const when = (x: { fetchedAt: number; relays: string[]; stale?: boolean }) => {
    const from = { relays: namesText(x.relays.map(r => r.replace(/^wss?:\/\//, "")), t), time: ago(x.fetchedAt) };
    return x.stale ? t("identities.nostr.staleFrom", from) : t("identities.nostr.from", from);
  };
  const relayList = namesText(relays.map(r => r.replace(/^wss?:\/\//, "")), t);
  // The contact's name in the note's sentence, isolated: "Ana (work)" keeps its brackets on its side in Arabic.
  const named = isolate(name);

  return (
    <div data-testid="nostr-contact" data-subject={view.subject} className="space-y-3 text-xs text-text-muted">
      {compact
        ? <p className="text-[11px]" data-testid="nostr-contact-note">{t("identities.nostr.contactNoteCompact", { relays: relayList, name: named })}</p>
        : <p className="text-[11px]">{t("identities.nostr.contactNote", { relays: relayList, name: named })}</p>}

      {/* Profile */}
      <div className="space-y-1.5">
        {profile ? (
          <div className="flex items-start gap-3">
            {profile.avatar ? <img src={profile.avatar} alt="" data-testid="nostr-profile-avatar" className="w-12 h-12 rounded-full object-cover shrink-0" /> : <div className="w-12 h-12 rounded-full bg-surface-alt shrink-0 grid place-items-center text-text-muted" aria-hidden="true">{initial(profile.name ?? "?")}</div>}
            <div className="min-w-0 flex-1 space-y-0.5">
              {/* What the key published, each in its own direction: in the app's, an Arabic app drew "@alice" as "alice@". */}
              <p className="text-sm text-text-primary break-words" data-testid="nostr-profile-name">{profile.name ? <bdi>{profile.name}</bdi> : t("identities.nostr.noName")}{profile.handle && <span className="text-xs text-text-muted"> · <bdi>@{profile.handle}</bdi></span>}</p>
              {profile.nip05 && <p data-testid="nostr-profile-nip05" className="break-all"><span dir="ltr">{profile.nip05}</span> <span className="text-[11px]">{t("identities.nostr.nip05Unchecked")}</span></p>}
              {profile.about && <p dir="auto" className="whitespace-pre-wrap break-words text-text-secondary" data-testid="nostr-profile-about">{profile.about}</p>}
              {/* An address, left to right as the activity panel's: in Arabic a bare host's closing "/" was drawn first. */}
              {profile.website && <a {...externalLinkProps(profile.website)} rel="noopener noreferrer nofollow" dir="ltr" data-testid="nostr-profile-website" className="text-accent underline break-all"><bdi>{shownUrl(profile.website)}</bdi></a>}
              {profile.hasPicture && !profile.avatar && <p className="text-[11px]">{t("identities.nostr.pictureHost")}</p>}
            </div>
          </div>
        ) : p && !p.found ? <p data-testid="nostr-profile-none">{t("identities.nostr.profileNone")}</p> : null}
        {p && <p className="text-[11px]" data-testid="nostr-profile-source">{profile ? t("identities.nostr.profileSourceChanged", { when: when(p), time: ago(profile.eventAt) }) : t("identities.nostr.profileSource", { when: when(p) })}</p>}
        <Button data-testid="nostr-load-profile" disabled={wait} onClick={() => load("profile")}>{busy === "profile" ? t("identities.activity.loading") : p ? t("identities.nostr.refreshProfile") : t("identities.nostr.loadProfile")}</Button>
      </div>

      {/* Social graph */}
      <div className="space-y-1.5">
        {f && <>
          <p className="text-text-primary text-sm" data-testid="nostr-follows-count">{f.count === 1 ? t("identities.nostr.followsOne") : t("identities.nostr.follows", { count: f.count })}</p>
          {f.hints ? (
            <ul className="space-y-0.5" data-testid="nostr-hints">
              <li data-testid="nostr-hint-follows-you">{f.hints.followsYou ? t("identities.activity.followsYou") : t("identities.nostr.notFollowsYou")} <span className="text-[11px]">{t("identities.nostr.followsYouHint")}</span></li>
              <li data-testid="nostr-hint-you-follow">{f.hints.youFollow ? t("identities.nostr.youFollowThem") : t("identities.nostr.notYouFollowThem")} <span className="text-[11px]">{t("identities.nostr.yourListLoaded", { time: ago(f.hints.myFollowsAt) })}</span></li>
              <li data-testid="nostr-hint-mutual">{f.hints.mutual === 1 ? t("identities.nostr.mutualOne") : t("identities.nostr.mutual", { count: f.hints.mutual })}</li>
            </ul>
          ) : myKey ? <p>{t("identities.nostr.loadOwnHint")} <Button data-testid="nostr-load-own" disabled={wait || own.find(o => o.subject === myKey)?.loading} onClick={() => loadOwn(myKey)}>{t("identities.nostr.loadMineShort")}</Button></p>
            : <p className="text-[11px]">{t("identities.nostr.addToCompare")}</p>}
          <p className="text-[11px]">{t("identities.nostr.followsSource", { when: when(f), time: ago(f.eventAt) })}</p>
        </>}
        <div className="flex flex-wrap gap-2">
          <Button data-testid="nostr-load-follows" disabled={wait} onClick={() => load("follows")}>{busy === "follows" ? t("identities.activity.loading") : f ? t("identities.nostr.refreshFollows") : t("identities.nostr.loadFollows")}</Button>
          {settings?.publish && myKey && f?.hints && (f.hints.youFollow
            ? <Button data-testid="nostr-unfollow" disabled={wait} onClick={() => setPublish({ subject: myKey, action: "unfollow", target: view.subject })}>{t("identities.nostr.unfollow")}</Button>
            : <Button data-testid="nostr-follow" disabled={wait} onClick={() => setPublish({ subject: myKey, action: "follow", target: view.subject })}>{t("identities.nostr.follow")}</Button>)}
        </div>
      </div>

      {/* Content */}
      <div className="space-y-1.5">
        {n && <>
          {n.authorMuted ? <Notice testId="nostr-notes-muted">{t("identities.nostr.muted")}</Notice> : n.count === 0 ? <p data-testid="nostr-notes-none">{t("identities.nostr.notesNone")}</p>
            : notes.error ? <Notice tone="error" testId="nostr-notes-error">{problemLine(notes.error, t)}</Notice>
            : !notes.list ? <p data-testid="nostr-notes-loading">{t("identities.activity.loading")}</p> : (
            <ul ref={list} className="space-y-2" data-testid="nostr-notes">
              {notes.list.map(note => (
                <li key={note.id} tabIndex={-1} data-testid="nostr-note" className="rounded-lg border border-border p-2 space-y-0.5">
                  <p dir="auto" className="text-text-primary whitespace-pre-wrap break-words">{note.content}</p>
                  <p className="text-[11px]">{ago(note.createdAt)}{note.reply ? ` · ${t("identities.nostr.aReply")}` : ""}</p>
                </li>
              ))}
            </ul>
          )}
          {n.hidden > 0 && <p className="text-[11px]" data-testid="nostr-notes-hidden">{n.hidden === 1 ? t("identities.nostr.hiddenOne") : t("identities.nostr.hidden", { count: n.hidden })}</p>}
          <p className="text-[11px]">{t("identities.nostr.notesSource", { when: when(n) })}</p>
        </>}
        <div ref={row} className="flex flex-wrap gap-2">
          <Button data-testid="nostr-load-notes" disabled={wait} onClick={() => load("notes")}>{busy === "notes" ? t("identities.activity.loading") : n ? t("identities.nostr.refreshNotes") : t("identities.nostr.loadNotes")}</Button>
          {n?.more && !n.authorMuted && <Button data-testid="nostr-notes-more" disabled={wait} onClick={() => load("notes", true)}>{t("identities.nostr.olderNotes")}</Button>}
        </div>
      </div>

      {(p || f || n) && <Button data-testid="nostr-forget" disabled={wait} onClick={() => void engine.call("nostrForgetContact", { linkId, subject: view.subject }).catch(e => setError(problemLine(e, t)))}>{t("identities.nostr.forget")}</Button>}
      {(error || view.error) && <Notice tone="error" testId="nostr-contact-error">{error || problemLine(view.error, t)}</Notice>}
      {publish && <NostrPublishDialog request={publish} onClose={() => setPublish(null)} onDone={() => load("follows")} />}
    </div>
  );
}

/**
 * The posts the card shows, asked once per load: again when the posts are loaded anew (their time or counts change) or
 * the person's mute lists are (`mutes`), never at each engine state. The last list stays up while the next comes.
 */
function useShownNotes(linkId: string, view: NostrContactView, mutes: string): { list?: NostrNoteView[]; error?: unknown; fresh?: boolean } {
  const n = view.notes;
  const who = `${linkId}\n${view.subject}`;
  const ask = n && !n.authorMuted && n.count > 0 ? `${who}\n${n.fetchedAt}\n${n.count}\n${n.hidden}\n${mutes}` : "";
  const [got, setGot] = useState<{ who: string; ask: string; list?: NostrNoteView[]; error?: unknown }>();
  useEffect(() => {
    if (!ask) return;
    let live = true;
    void engine.call("nostrContactNotes", { linkId, subject: view.subject })
      .then(list => { if (live) setGot({ who, ask, list }); }, error => { if (live) setGot({ who, ask, error }); });
    return () => { live = false; };
  }, [ask, who, linkId, view.subject]);
  if (!ask || got?.who !== who) return {};
  if (got.ask !== ask) return got.list ? { list: got.list } : {};
  return got.error !== undefined ? { error: got.error, fresh: true } : { list: got.list, fresh: true };
}
