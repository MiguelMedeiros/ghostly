import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { COMMUNITY_LIMITS, GROUP_LIMITS, MAX_GROUP_MEMBERS, MAX_GROUP_PICTURE_LENGTH, MESH_HUBS, groupName } from "@ghostly/core";
import { engine } from "@ghostly/browser/platform/engine";
import type { GroupMemberView, GroupView, LinkView } from "@ghostly/browser/shared/types";
import { useBackdropDismiss, useBackCloses } from "../hooks/useDismiss";
import { contactTag, publicKeyLabel } from "../lib/publicKeyLabel";
import { edgeDot, edgeLabel, groupStatusText, memberName, memberPhoto, othersName, sameNamed, withoutTypingOrCall } from "../lib/groups";
import { reachDot } from "../lib/connection";
import { useComposition } from "../hooks/useComposition";
import { useGroupNameField } from "../hooks/useGroupNameField";
import { useMinuteClock } from "../hooks/useMinuteClock";
import { useEngineValue } from "../lib/engineState";
import { usePeerChats } from "../lib/identities";
import { agoIn } from "../lib/relativeTime";
import { GroupLinkPanel } from "./GroupLinkPanel";
import { RemoveMemberDialog } from "./RemoveMemberDialog";
import { MakeAdminDialog } from "./MakeAdminDialog";
import { SecretGuardDialog } from "./SecretGuardDialog";
import { findSecret, type SecretFinding } from "../lib/parse/secrets";
import { GroupAvatar } from "./GroupAvatar";
import { AvatarOpener } from "./AvatarViewer";
import { shownContactName, useContactFaces, withContactFaces } from "./identities/contactFace";
import { avatarFromFile } from "../lib/avatarImage";
import { ContactMarks } from "./identities/ContactMarks";
import { Select } from "./ui/Select";
import { useI18n } from "../contexts/I18nContext";
import { problemText, type Problem } from "../lib/problemText";
import { Notice } from "./ui/Notice";
import { initial } from "../lib/initial";
import { isolate } from "../lib/ownStatus";

/** The focus fell to the page: what had it went away. */
const focusLost = () => !document.activeElement || document.activeElement === document.body;

/** What the admin says about a member as a hub (WISP 902 · Group Mesh § Hubs): up to their app, always, or never. */
const HUB_ROLES = ["auto", "pin", "exclude"] as const;

/** Of each 1:1 chat's link, what the panel reads: its name and picture, and whether its contact can be invited. */
type DialogLink = Pick<LinkView, "id" | "label" | "peerNick" | "peerPubKeyZ32" | "peerAvatar" | "profile" | "groups" | "dataLink" | "blocked">;
const dialogLink = ({ id, label, peerNick, peerPubKeyZ32, peerAvatar, profile, groups, dataLink, blocked }: LinkView): DialogLink =>
  ({ id, label, peerNick, peerPubKeyZ32, peerAvatar, profile, groups, dataLink, blocked });


/** Who is in a group, with what role; what the admin can do about it; whom to invite; and who can read what. */
/** `focusKey`: the member the chat opened this for (their name or picture above a message), shown and marked in the list. */
/** Closed, it gives the focus back to what opened it, or to `returnFocus` (the group's ⋮, whose row went with its menu). */
export function GroupMembersDialog({ group, onClose, focusKey, returnFocus }: { group: GroupView; onClose(): void; focusKey?: string; returnFocus?: RefObject<HTMLElement | null> }) {
  const id = useId();
  const { t, language } = useI18n();
  // What the panel shows of the engine's state, each compared by content (lib/engineState): the whole state drew it and
  // worked out every member's row again on every change, up to 20 a second while a file moves, with 256 in a community.
  // The group without who is typing in it or who is in its call, which the panel shows neither of: each start and
  // stop, each mic toggled drew it whole, with every contact to invite.
  const rawLive = useEngineValue(state => withoutTypingOrCall(state?.groups.find(g => g.id === group.id))) ?? group;
  const links = useEngineValue(state => state?.links.map(dialogLink));
  // A contact to invite is named as the chat list names their chat: a name given in the chat's header is kept in the
  // page's stored chat, not on the engine's link (`usePeerChats`), then the identity chosen for them (`shownContactName`),
  // then their own name. The link's names stay for a chat only the engine has.
  const chats = usePeerChats(!!links?.length, links);
  const faces = useContactFaces();
  const live = useMemo(
    () => withContactFaces(rawLive, links, faces, peerKey => chats.get(peerKey)?.label),
    [rawLive, links, faces, chats],
  );
  const contactName = (link: DialogLink) => {
    const chat = chats.get(link.peerPubKeyZ32);
    return shownContactName({
      nickname: chat?.label || link.label,
      face: faces(link.peerPubKeyZ32),
      nick: chat?.nick || link.peerNick,
      fallback: t("common.unnamedContact", { key: contactTag(link.peerPubKeyZ32) }),
    }).name;
  };
  const myNick = useEngineValue(state => state?.settings.nick);
  const myAvatar = useEngineValue(state => state?.settings.avatar);
  const dialog = useRef<HTMLDialogElement>(null);
  const backdrop = useBackdropDismiss(onClose);
  useBackCloses(onClose);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<Problem | null>(null);
  /** The member whose Remove was pressed, asked about before anything happens. */
  const [removing, setRemoving] = useState<GroupMemberView | null>(null);
  /** The member whose Hand over admin was pressed: the one admin role leaves me for them, so it is asked first too. */
  const [promoting, setPromoting] = useState<GroupMemberView | null>(null);
  /** What the dialog's live line says: whom the admin role went to, whom I removed, the group's new name or picture. */
  const [said, setSaid] = useState("");
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null, opener = returnFocus?.current;
    const element = dialog.current!; element.showModal();
    return () => {
      element.close();
      const back = before && before !== document.body && before.isConnected ? before : opener;
      if (back?.isConnected) back.focus();
    };
  }, [returnFocus]);
  const run = async (key: string, action: () => Promise<unknown>) => {
    setBusy(key); setError(null);
    try { await action(); } catch (e) { setError(e instanceof Error ? problemText(e, t) : { tone: "error", title: t("group.error.generic") }); } finally { setBusy(null); }
  };
  // For the rows, which are drawn again only when what they show changed: the same function from one state to the next.
  const runNow = useRef(run);
  runNow.current = run;
  const groupId = live.id;
  const setHub = useCallback((key: string, role: HubRole) => void runNow.current(key, () => engine.call("setGroupHub", { groupId, key, role: role === "auto" ? null : role })), [groupId]);
  // The name being typed, while the admin renames the group; null otherwise. The engine cleans it and says what it refuses.
  const [naming, setNaming] = useState<string | null>(null);
  const namingField = useGroupNameField(naming ?? "", setNaming);
  const namingKeys = useComposition();
  // A rename saved or let go hands the focus back to Rename: the field it was in is gone, and the page would have it.
  const renameButton = useRef<HTMLButtonElement>(null), backToRename = useRef(false);
  const endNaming = () => { backToRename.current = true; setNaming(null); };
  useEffect(() => {
    if (naming !== null || !backToRename.current) return;
    backToRename.current = false;
    if (focusLost()) renameButton.current?.focus();
  }, [naming]);
  // A name that looks like a secret asks first, as the chat composer does: every member reads it.
  const [secret, setSecret] = useState<SecretFinding | null>(null);
  const rename = async (confirmed = false) => {
    if (busy !== null) return;
    const name = naming ?? "";
    if (name.trim() === live.name) { endNaming(); return; }
    // Nothing visible in it: Save is off, and Enter does nothing either.
    if (!groupName(name)) return;
    const found = confirmed ? null : findSecret(name);
    if (found) { setSecret(found); return; }
    setSaid("");
    // Rename takes the focus back, the new name only in the heading: said once, as the engine keeps it.
    await run("rename", async () => { await engine.call("renameGroup", { groupId: live.id, name }); endNaming(); setSaid(t("group.event.renamedYou", { group: isolate(groupName(name)!) })); });
  };
  // Change picture's file field: where the focus goes once Remove, gone with the picture, has done its work.
  const pictureInput = useRef<HTMLInputElement>(null);
  const removePicture = () => {
    if (busy !== null) return;
    const from = document.activeElement;
    setSaid("");
    void run("picture", async () => {
      await engine.call("setGroupPicture", { groupId: live.id, picture: null });
      if (document.activeElement === from || focusLost()) pictureInput.current?.focus();
      setSaid(t("group.event.pictureRemovedYou"));
    });
  };
  // The file field keeps the focus, only its label changing: the new picture is said once it is set.
  const pickPicture = (file: File) => {
    setSaid("");
    void run("picture", async () => {
      await engine.call("setGroupPicture", { groupId: live.id, picture: await avatarFromFile(file, MAX_GROUP_PICTURE_LENGTH) });
      setSaid(t("group.event.pictureChangedYou"));
    });
  };
  // A contact just invited: their row, which says so in place of the Invite that had the focus.
  const inviteList = useRef<HTMLUListElement>(null);
  const invite = (linkId: string) => {
    if (busy !== null) return;
    const from = document.activeElement;
    void run(linkId, async () => {
      await engine.call("inviteToGroup", { groupId: live.id, linkId });
      if (document.activeElement === from || focusLost()) inviteList.current?.querySelector<HTMLElement>(`[data-link="${CSS.escape(linkId)}"]`)?.focus();
    });
  };
  // Its Invite, for the invite list's rows, which are drawn again only when what they show changes: the same function
  // from one draw to the next, as `setHub` is for the members' rows.
  const inviteNow = useRef(invite);
  inviteNow.current = invite;
  const onInvite = useCallback((linkId: string) => inviteNow.current(linkId), []);
  // Contacts: paired chats, minus members and pending invitations. Those without groups are shown, and say why. A blocked
  // contact is not: my app drops its accept, so its invitation would wait for nothing.
  const memberLinks = live.memberLinks;
  const contacts = useMemo(() => (links ?? []).filter(l => l.profile && !l.blocked && !memberLinks[l.id]), [links, memberLinks]);
  const invited = new Set(live.invited), full = live.members.length + live.invited.length >= MAX_GROUP_MEMBERS;
  // A member who is also a contact: the identities they shared in that chat. Community members are not contacts.
  const contactOf = (key: string) => {
    const linkId = Object.keys(live.memberLinks).find(id => live.memberLinks[id] === key);
    return linkId ? links?.find(l => l.id === linkId) : undefined;
  };
  const contactKey = (key: string) => contactOf(key)?.peerPubKeyZ32;
  // In a community my app holds an edge only with a hub or two (as a hub, with its members): everyone else is reached
  // through the hubs, which is not "not reachable". That holds for a hub my edge to is not up (yet, or any more) while
  // another edge is: what it says still comes through the hub I am linked to. With no edge up, no hub carries anyone to me:
  // each edge says its own state, and a member without one has no connection.
  const linked = live.members.some(m => m.edge?.state === "open");
  const viaHubs = (m: GroupMemberView) => live.profile === "community" && !m.me && linked && m.edge?.state !== "open";
  // Left, removed, or a fork that went on without me: my app reaches none of them again, so no row says it will, nor dots as if live.
  const out = live.status === "left" || live.status === "removed" || live.status === "forked";
  const photoOf = (m: GroupMemberView) => memberPhoto(live, m, links, faces, myAvatar);
  // What each row says of its member's edge ("3 min ago" in the interface's language), moved on once a minute.
  const now = useMinuteClock(dialog), since = agoIn(language);
  const hubChoice = live.profile === "mesh" && live.members.length > MESH_HUBS.threshold;
  // The member whose name or picture was tapped in the chat: their row, in sight and marked.
  const list = useRef<HTMLUListElement>(null);
  useEffect(() => {
    if (focusKey) list.current?.querySelector<HTMLElement>(`[data-key="${CSS.escape(focusKey)}"]`)?.scrollIntoView?.({ block: "nearest" });
  }, [focusKey]);
  // The link turned off or on elsewhere (the admin, another of my devices) swaps the link panel, or takes it away from a
  // community's member, with what had the focus: the list, next in the dialog, has it rather than the page.
  const linkOn = !!live.entryLink, wasOn = useRef(linkOn);
  // A group whose name has not arrived yet (or that the admin cleared) is "A group", as the page header calls it.
  const title = live.name || t("group.chat.unnamed");
  useEffect(() => {
    if (wasOn.current === linkOn) return;
    wasOn.current = linkOn;
    if (focusLost() || document.activeElement === dialog.current) list.current?.focus();
  }, [linkOn]);
  // Only the dialog's own cancel (Escape): the picture's picker closed with nothing picked sends one too, and it bubbles.
  return createPortal(<dialog ref={dialog} {...backdrop} onCancel={e => { e.preventDefault(); if (e.target === e.currentTarget) onClose(); }} aria-labelledby={`${id}-title`} data-testid="group-members-dialog"
    className="m-auto w-[calc(100%_-_2_*_max(1rem,env(safe-area-inset-left),env(safe-area-inset-right)))] max-w-md max-h-[min(90dvh,calc(100dvh_-_2_*_max(0.75rem,env(safe-area-inset-top),env(safe-area-inset-bottom))))] overflow-y-auto rounded-2xl border border-border bg-sidebar-bg p-5 text-text-primary shadow-2xl backdrop:bg-black/60">
    <div className="flex items-start justify-between gap-3">
      <div className="flex min-w-0 items-center gap-3">
        <AvatarOpener src={live.picture} name={title} testId="group-members-avatar-open" className="shrink-0 rounded-full">
          <GroupAvatar picture={live.picture} size={56} testId="group-members-avatar" className="bg-accent/15" />
        </AvatarOpener>
        <div className="min-w-0">
          {/* The group's and each person's name read in their own direction: a Latin name in Arabic is cut at its end. As
              wide as the name, the title stays beside the picture whichever way the name runs. A long name wraps rather
              than ends in "…": on a phone this panel is the group's only info screen, and a member has no Rename field. */}
          {naming === null ? <h2 id={`${id}-title`} dir="auto" data-testid="group-members-name" className="w-fit max-w-full break-words text-base font-semibold">{title}</h2>
            : <form className="flex items-center gap-2 touch:gap-3" onSubmit={e => { e.preventDefault(); void rename(); }}>
              <h2 id={`${id}-title`} className="sr-only">{title}</h2>
              {/* While the engine renames, the field is read-only and Save does nothing: disabled, they would drop the focus to the page. */}
              <input autoFocus data-testid="group-rename-input" aria-label={t("group.rename.label")} aria-describedby={`${id}-rename-hint`} ref={namingField.ref} value={naming} dir={namingField.dir} readOnly={busy !== null}
                onChange={namingField.onChange} onCompositionStart={namingField.onCompositionStart} onCompositionEnd={e => { namingField.onCompositionEnd(e); namingKeys.inputProps.onCompositionEnd(e); }} onKeyDown={e => { if (namingKeys.composing(e)) return; if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); endNaming(); } }}
                className="min-w-0 flex-1 rounded-md border border-field-border bg-surface-alt px-2 py-1 text-sm focus:border-accent focus:outline-none focus:ring-2 focus:ring-focus-ring read-only:opacity-60 touch:min-h-11" />
              <button type="submit" data-testid="group-rename-save" disabled={!groupName(naming)} aria-disabled={busy !== null || undefined}
                className="rounded bg-accent px-2.5 py-1 text-xs font-semibold text-panel-header hover:bg-accent-hover forced-colors:border forced-colors:border-[color:ButtonText] forced-colors:disabled:border-[color:GrayText] disabled:opacity-40 aria-disabled:opacity-40 touch:min-h-11 touch:px-3">{t("group.rename.save")}</button>
              <button type="button" data-testid="group-rename-cancel" onClick={endNaming} className="rounded text-xs text-text-muted hover:text-text-primary touch:min-h-11 touch:px-3">{t("group.rename.cancel")}</button>
            </form>}
          {/* Who sees the new name, in words while the field is open: it was a tooltip on Rename, which a phone never shows. */}
          {naming !== null && <p id={`${id}-rename-hint`} data-testid="group-rename-hint" className="mt-1 text-xs text-text-muted">{t("group.rename.hint")}</p>}
          <p className="text-xs text-text-muted">{live.members.length === 1 ? t("group.chat.memberOne") : t("group.chat.memberCount", { count: live.members.length })}{live.epoch !== undefined && <> · {t("group.members.epoch", { epoch: live.epoch })}</>}{live.status && live.status !== "active" && <> · {groupStatusText(live.status, t)}</>}</p>
          {/* Only the admin changes the name and the picture: cropped square and redrawn small here, before anything leaves the app.
              A line of small text on a desktop, they are a thumb's height on a phone, as the rest of the dialog is. */}
          {live.isAdmin && live.status === "active" && <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1">
            {naming === null && <button ref={renameButton} type="button" data-testid="group-rename" aria-disabled={busy !== null || undefined} onClick={() => { if (busy === null) setNaming(live.name); }}
              className="text-xs font-medium text-accent hover:underline aria-disabled:opacity-40 touch:min-h-11">{t("group.rename.action")}</button>}
            <label data-testid="group-picture-pick" className={`inline-flex cursor-pointer items-center rounded text-xs font-medium text-accent hover:underline has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-accent touch:min-h-11 ${busy !== null ? "pointer-events-none opacity-40" : ""}`}>
              {live.picture ? t("group.members.changePicture") : t("group.members.addPicture")}
              <input ref={pictureInput} data-testid="group-picture-input" type="file" accept="image/*" className="sr-only" disabled={busy !== null && busy !== "picture"}
                onChange={e => { const file = e.target.files?.[0]; e.target.value = ""; if (file && busy === null) pickPicture(file); }} />
            </label>
            {live.picture && <button type="button" data-testid="group-picture-remove" aria-disabled={busy !== null || undefined} onClick={removePicture}
              className="text-xs text-text-muted hover:text-danger aria-disabled:opacity-40 touch:min-h-11">{t("group.members.removePicture")}</button>}
          </div>}
        </div>
      </div>
      <button onClick={onClose} aria-label={t("common.close")} className="grid shrink-0 place-items-center rounded-full p-1.5 text-text-muted touch:h-[44px] touch:w-[44px] hover:bg-surface-hover hover:text-text-primary">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M18 6 6 18M6 6l12 12" /></svg>
      </button>
    </div>
    {live.status === "active" && (live.isAdmin || (live.profile === "community" && live.entryLink)) && <GroupLinkPanel group={live} />}
    {/* A private group's 32 members at most scroll with the dialog: in a box of their own, 14rem tall, an admin's rows
        (Hand over admin, Remove, a hub choice) showed one or two members at a time. A community's (up to 256) keep the box. */}
    <ul ref={list} tabIndex={-1} className={`mt-3 space-y-1 ${live.profile === "community" ? "max-h-56 overflow-y-auto " : ""}rounded-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-accent`} data-testid="group-member-list">
      {live.members.map(m => <MemberRow key={m.key} member={m} focused={m.key === focusKey} out={out} viaHub={viaHubs(m)} photo={photoOf(m)} myNick={m.me ? myNick : undefined}
        peerKey={m.me ? undefined : contactKey(m.key)} status={m.me || out ? "" : viaHubs(m) ? t("group.member.viaHub") : edgeLabel(m, now, t, since)}
        tools={!live.isAdmin || m.me ? "" : hubChoice ? "hubs" : "admin"} sameName={sameNamed(live.members).has(m.key)} busy={busy !== null} onHub={setHub} onPromote={setPromoting} onRemove={setRemoving} />)}
    </ul>
    {/* What being a hub means, once under the list: it was a tooltip on each badge, which a phone never shows. */}
    {live.members.some(m => m.hub) && <p data-testid="group-hubs-why" className="mt-1 text-xs text-text-muted">{t("group.hubs.note")}</p>}
    {live.isAdmin && live.status === "active" && live.profile !== "community" && <div className="mt-4">
      <h3 className="text-xs font-bold uppercase tracking-wider text-accent">{t("group.members.invite")}</h3>
      {/* Unanswered invitations hold a seat (until they are answered, a week at most), so a full group says how many of its 32 are only invited. */}
      {full && <p data-testid="group-invite-full" className="mt-1 text-sm text-text-muted">{live.invited.length > 0
        ? t("group.members.fullInvited", { max: MAX_GROUP_MEMBERS, invited: live.invited.length }) : t("group.link.full", { count: MAX_GROUP_MEMBERS })}</p>}
      {contacts.length === 0 && <p className="mt-1 text-sm text-text-muted">{t("group.members.noContacts")}</p>}
      <ul ref={inviteList} className="mt-1 max-h-40 space-y-1 overflow-y-auto" data-testid="group-invite-list">
        {contacts.map(link => {
          const pending = invited.has(link.id);
          return <InviteRow key={link.id} linkId={link.id} name={contactName(link)} pending={pending} groups={!!link.groups} open={link.dataLink === "open"}
            can={!!link.groups && !pending && !full} busy={busy !== null} onInvite={onInvite} />;
        })}
      </ul>
      {/* Why a contact has no Invite, in words: it was a tooltip, which a phone never shows. */}
      {contacts.some(link => !link.groups && !invited.has(link.id)) && <p data-testid="group-invite-why" className="mt-1 text-xs text-text-muted">{t("group.members.needsBothHint")}</p>}
    </div>}
    {error && <Notice problem={error} className="mt-3 text-sm" />}
    {/* Never me: a member named "You" reads "Remove “You”?" and "“You” is now the admin", not as if those lines were mine. */}
    {removing && <RemoveMemberDialog name={othersName(memberName(removing, t, sameNamed(live.members)), t)} linkOn={!!live.entryLink} returnFocus={list} onClose={() => setRemoving(null)}
      onConfirm={() => {
        const key = removing.key, name = othersName(memberName(removing, t, sameNamed(live.members)), t);
        setRemoving(null); setSaid("");
        void run(key, async () => { await engine.call("removeGroupMember", { groupId: live.id, key }); setSaid(t("group.event.goneByYou", { name: isolate(name) })); });
      }} />}
    {/* My invitations still unanswered are taken back with the role (engine makeAdmin): the question names them. Someone
        joining by the link is no contact here: they knock again, and the new admin answers. */}
    {promoting && <MakeAdminDialog name={othersName(memberName(promoting, t, sameNamed(live.members)), t)}linkEnds={!!live.entryLink && live.profile !== "community"}
      invited={live.profile === "community" ? [] : (links ?? []).filter(link => invited.has(link.id)).map(link => othersName(contactName(link), t))} returnFocus={list} onClose={() => setPromoting(null)}
      onConfirm={() => {
        const key = promoting.key, name = othersName(memberName(promoting, t, sameNamed(live.members)), t);
        setPromoting(null); setSaid("");
        void run(key, async () => { await engine.call("makeGroupAdmin", { groupId: live.id, key }); setSaid(t("group.event.admin", { name: isolate(name) })); });
      }} />}
    {/* The role handed over, a member removed, the group renamed or its picture changed, said once: the focus goes to the
        list (or Rename, or the picture's field) and what changed goes with the row's buttons, the row or a label, silently. */}
    <p role="status" data-testid="group-members-live" className="sr-only">{said}</p>
    {secret && <SecretGuardDialog finding={secret} onCancel={() => setSecret(null)} onConfirm={() => { setSecret(null); void rename(true); }} />}
    {/* A community whose link is off says so here too: "anyone with the link can join" no longer holds, and a member has no link panel. */}
    <p data-testid="group-read-note" className="mt-4 rounded-lg bg-surface-alt/80 p-3 text-xs leading-relaxed text-text-secondary">{live.profile === "community" ? t(live.status === "active" && !live.entryLink ? "group.readNoteCommunityOff" : "group.readNoteCommunity", { count: COMMUNITY_LIMITS.store }) : t("group.readNote", { count: GROUP_LIMITS.relay })}</p>
  </dialog>, document.body);
}

type HubRole = typeof HUB_ROLES[number];

interface MemberRowProps {
  member: GroupMemberView;
  /** The member the chat opened the list for. */
  focused: boolean;
  /** I am out of the group: no edge to them, now or to come, and no dot. */
  out: boolean;
  /** Reached through the hubs (a community): no edge of mine to speak of. */
  viaHub: boolean;
  photo?: string;
  /** My own name, for my row's initial. */
  myNick?: string;
  /** The contact this member also is, for their identities' marks. */
  peerKey?: string;
  /** What their edge says, in a few words. */
  status: string;
  /** What the admin can do about them: nothing, hand over and remove, and with hubs their role as one. */
  tools: "" | "admin" | "hubs";
  /** Another member shows their name too: their buttons tell them apart by the end of their key, as the questions do. */
  sameName: boolean;
  /** Something is being done in the dialog: nothing else starts. */
  busy: boolean;
  onHub(key: string, role: HubRole): void;
  onPromote(member: GroupMemberView): void;
  onRemove(member: GroupMemberView): void;
}

/** The same row: the member reads the same (a new object in every state of the engine), and nothing else changed. */
function sameRow(a: MemberRowProps, b: MemberRowProps): boolean {
  const { member: was, ...before } = a, { member: is, ...after } = b;
  return (Object.keys(after) as (keyof typeof after)[]).every(key => before[key] === after[key]) && (was === is || JSON.stringify(was) === JSON.stringify(is));
}

/**
 * One member of the list. Drawn again only when what it shows changed: a community has up to 256 of them, and the
 * engine sends a state up to 20 times a second, most of which change no member.
 */
const MemberRow = memo(function MemberRow({ member: m, focused, out, viaHub, photo, myNick, peerKey, status, tools, sameName, busy, onHub, onPromote, onRemove }: MemberRowProps) {
  const { t } = useI18n();
  // Whose the hub choice, Hand over admin and Remove are, as a screen reader says them down the list ("Remove Bob"): the
  // control shows its word or choice alone, and every row's read the same. The name is isolated, so a Latin one keeps its direction in Arabic.
  // Never mine (my row has none): a member named "You" is quoted.
  const whose = tools ? isolate(othersName(memberName(m, t, sameName ? new Set([m.key]) : undefined), t)) : "";
  const hubLabels = { auto: t("group.hubs.auto"), pin: t("group.hubs.pin"), exclude: t("group.hubs.exclude") };
  // The member the chat opened the list for: said as current too, not only shown;
  // forced colors drop its background and ring, an outline stays.
  return <li data-testid="group-member" data-key={m.key} data-role={m.role} data-focused={focused || undefined} aria-current={focused || undefined}
    className={`flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg px-2 py-1.5 hover:bg-surface-hover ${focused ? "bg-surface-hover ring-1 ring-accent/60 forced-colors:outline-2 forced-colors:-outline-offset-2 forced-colors:outline-[color:Highlight]" : ""}`}>
    {/* A community member my app holds no edge with is reached through the hubs: not "not reachable", and nothing says whether their app is open. */}
    {out ? null : viaHub ? <span role="img" aria-label={t("group.member.viaHub")} className={`h-2 w-2 shrink-0 rounded-full ${reachDot("bg-text-muted/50")}`} />
      : <span role="img" aria-label={m.online ? t("group.members.reachable") : t("group.members.notReachable")} className={`h-2 w-2 shrink-0 rounded-full ${reachDot(m.edge || m.me ? edgeDot(m) : m.online ? "bg-accent" : "bg-text-muted")}`} />}
    {/* Quoted on another member's photo button and viewer too ("View photo of “You”"); their face keeps the name's first letter. */}
    <MemberAvatar src={photo} name={m.me ? myNick || memberName(m, t) : othersName(memberName(m, t), t)} initialOf={myNick || memberName(m, t)} />
    {/* The name keeps room for about 16 characters: the badges and an admin's buttons go under it when the row is narrower (a phone, a long word in another language).
        Never more than the row: in rem, that room was 272 px at 200 % text, wider than a phone's row, and the dialog scrolled sideways. */}
    <span className="contact-row min-w-[min(8.5rem,100%)] flex-1">
      {/* Another member named "You" is quoted: beside my own "You" row it read as a second me. */}
      {/* The key is never cut: its start is what a contact with no name goes by, its end what the @ list and two members
          of one name are told apart by. It went from one end or the other (its start in Arabic) beside a long name: it
          goes under the name now, left to right in every language. */}
      <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 text-sm"><span dir="auto" data-testid="group-member-name" className="min-w-0 truncate">{m.me ? memberName(m, t) : othersName(memberName(m, t), t)}</span>{!m.me && <ContactMarks peerKey={peerKey} testId="group-member-marks" />}{/* An unnamed member's name is its key already ("Member 3r69cg...d51a"): the key again was cut to one character on a phone. */}
        {(m.me || m.nick) && <span dir="ltr" data-testid="group-member-key" className="shrink-0 font-mono text-[10px] text-text-muted">{publicKeyLabel(m.key)}</span>}</span>
      {status && <span className="block truncate text-[11px] text-text-muted" data-testid="group-member-status">{status}</span>}
      {/* A whole phrase under the status: "2 missing" beside a name read as two members missing, its meaning only in a tooltip. */}
      {!out && m.missing > 0 && <span className="block text-[11px] text-warn-ink" data-testid="group-member-missing">{t(m.missing === 1 ? "group.members.missingOne" : "group.members.missing", { count: m.missing })}</span>}
    </span>
    {m.role === "admin" && <span className="rounded-full bg-accent/15 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-accent">{t("group.members.admin")}</span>}
    {m.hub && <span data-testid="group-member-hub" className="rounded-full bg-surface-alt px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-text-secondary">{t("group.hubs.badge")}</span>}
    {/* As wide as the row at most, and wrapping: side by side, Hand over admin and Remove were wider than a phone's row at
        a large text size, and the list cut Remove at its edge (past the screen at 200 %). The hub choice's label wraps too:
        cut, it read "Hub if alw…" there. */}
    {tools && <span data-testid="group-member-actions" className="ms-auto flex max-w-full shrink-0 flex-wrap items-center justify-end gap-1 touch:gap-2">
      {tools === "hubs" && <Select size="sm" fit wrap aria-label={t("group.hubs.choiceFor", { name: whose })} data-testid="group-member-hub-role" busy={busy}
        value={m.hubRole ?? "auto"} options={HUB_ROLES.map(value => ({ value, label: hubLabels[value] }))} onChange={role => onHub(m.key, role)} />}
      <button disabled={busy} onClick={() => onPromote(m)} data-testid="group-make-admin" aria-label={t("group.members.makeAdminLabel", { name: whose })}
        className="rounded px-2 py-1 text-xs text-text-secondary hover:bg-surface-alt hover:text-text-primary disabled:opacity-40 touch:min-h-11 touch:px-3">{t("group.members.makeAdmin")}</button>
      <button disabled={busy} onClick={() => onRemove(m)} data-testid="group-remove-member" aria-label={t("group.members.removeLabel", { name: whose })}
        className="rounded px-2 py-1 text-xs text-danger-ink hover:bg-danger/10 disabled:opacity-40 touch:min-h-11 touch:px-3">{t("group.members.remove")}</button>
    </span>}
  </li>;
}, sameRow);

interface InviteRowProps {
  linkId: string;
  /** The contact as the chat list names their chat. */
  name: string;
  /** Invited already, waiting for their answer. */
  pending: boolean;
  /** Both apps announced private groups on the open session: the contact can be invited. */
  groups: boolean;
  /** Their chat's session is open (without `groups`, their app needs an update rather than to connect). */
  open: boolean;
  /** Invite is on: not invited yet, and the group has a seat. */
  can: boolean;
  /** Something is being done in the dialog: nothing else starts. */
  busy: boolean;
  onInvite(linkId: string): void;
}

/**
 * One contact to invite, drawn again only when what it shows changed: the dialog draws again as its members do (a
 * name, an edge), and every contact of the profile, hundreds of them, was drawn with it.
 */
const InviteRow = memo(function InviteRow({ linkId, name, pending, groups, open, can, busy, onInvite }: InviteRowProps) {
  const { t } = useI18n();
  // The row takes the focus from its Invite once the invitation went, and says "Invited…" in its place.
  return <li tabIndex={-1} data-testid="group-invite-contact" data-link={linkId} className="flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent">
    <span dir="auto" className="min-w-0 truncate text-sm">{name}</span>
    {pending ? <span className="text-xs text-text-muted">{t("group.members.invited")}</span>
      : !groups ? <span className="text-xs text-text-muted">{open ? t("group.members.needsUpdate") : t("group.members.notConnected")}</span>
      : <button disabled={!can} aria-disabled={busy || undefined} onClick={() => onInvite(linkId)} data-testid="group-invite"
        aria-label={t("group.members.inviteLabel", { name: isolate(othersName(name, t)) })}
        className="rounded bg-accent px-2.5 py-1 text-xs font-semibold text-panel-header hover:bg-accent-hover forced-colors:border forced-colors:border-[color:ButtonText] forced-colors:disabled:border-[color:GrayText] disabled:opacity-40 aria-disabled:opacity-40 touch:min-h-11 touch:px-3">{t("group.members.inviteAction")}</button>}
  </li>;
});

/**
 * A member's avatar in the list: their picture, which opens large, or their initial (drawn by CSS, so it is not read
 * out). `initialOf`: the name the initial is of, where `name` is quoted (`othersName`).
 */
function MemberAvatar({ src, name, initialOf = name }: { src?: string; name: string; initialOf?: string }) {
  return (
    <AvatarOpener src={src} name={name} testId="group-member-avatar"
      className="relative flex h-7 w-7 shrink-0 items-center justify-center overflow-hidden rounded-full bg-surface-hover text-xs">
      {src
        ? <img src={src} alt="" draggable={false} className="h-full w-full object-cover" />
        : <span aria-hidden="true" data-initial={initial(initialOf)} className="text-text-muted before:content-[attr(data-initial)]" />}
    </AvatarOpener>
  );
}
