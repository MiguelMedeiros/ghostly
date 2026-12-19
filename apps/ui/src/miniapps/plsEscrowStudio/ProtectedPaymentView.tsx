import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { useLocation } from "react-router-dom";
import { ESCROW_LIMITS, ESCROW_MAINNET_ENABLED, cardLine, groupName, stripHidden } from "@ghostly/core";
import { engine } from "@ghostly/browser/platform/engine";
import type { GroupMemberView as EngineMemberView, GroupView as EngineGroupView, LinkView } from "@ghostly/browser/shared/types";
import { SecretGuardDialog } from "../../components/SecretGuardDialog";
import { useI18n } from "../../contexts/I18nContext";
import { useAmountText } from "../../hooks/useAmountText";
import { useAppNavigation } from "../../hooks/useAppNavigation";
import { composingKey } from "../../hooks/useComposition";
import { useFittedNameField } from "../../hooks/useGroupNameField";
import { formatAmount } from "../../lib/amount";
import { useEngineValue } from "../../lib/engineState";
import { fitText } from "../../lib/fitText";
import { focusInPlace } from "../../lib/focus";
import { groupPath, groupRouteId, invitationRow, memberName, othersName, sameNameForm, sameNamed, withKeyEnd } from "../../lib/groups";
import { contactName as chatName, usePeerChats } from "../../lib/identities";
import { initial } from "../../lib/initial";
import { isolate } from "../../lib/ownStatus";
import { findSecret, type SecretFinding } from "../../lib/parse/secrets";
import { contactTag } from "../../lib/publicKeyLabel";
import { radioGroupKeys, radioTabStop } from "../../lib/radioGroup";
import { Select } from "../../components/ui/Select";
import { Button, Notice, chosenInForcedColors } from "../../components/wallet/ui";
import type { StudioChatContext } from "./PlsEscrowStudio";
import type { StudioTranslate } from "./i18n";
import type { Language } from "../../lib/settings";

type ContactLink = Pick<
  LinkView,
  "id" | "label" | "peerNick" | "peerPubKeyZ32" | "profile" | "groups" | "dataLink" | "blocked"
> & {
  /** The chat stopped as the contact's key changed (WISP 400): nothing goes to them until the person acts. */
  keyChanged: boolean;
};

const pickContactLink = ({
  id,
  label,
  peerNick,
  peerPubKeyZ32,
  profile,
  groups,
  dataLink,
  blocked,
  pairing,
}: LinkView): ContactLink => ({
  id,
  label,
  peerNick,
  peerPubKeyZ32,
  profile,
  groups,
  dataLink,
  blocked,
  keyChanged: !!pairing?.keyMismatch,
});

/** What this view reads of a group member: who they are and what they are called, not whether they are online. */
type GroupMemberView = Pick<EngineMemberView, "key" | "me" | "nick">;
/**
 * What this view reads of a group: a member typing, a message or a member coming online changes none of it, so the
 * form is not drawn again (nor its mediator choices walked again) for every other group's activity.
 */
type GroupView = Pick<EngineGroupView, "id" | "name" | "status" | "canSend" | "invitation" | "invited" | "memberLinks"> & {
  members: GroupMemberView[];
};

const pickPaymentGroup = ({ id, name, status, canSend, invitation, invited, memberLinks, members }: EngineGroupView): GroupView => ({
  id,
  name,
  status,
  canSend,
  invitation,
  invited,
  memberLinks,
  members: members.map(({ key, me, nick }) => ({ key, me, nick })),
});

const AMOUNT_PRESETS = [25_000, 50_000, 100_000] as const;
const DEFAULT_TIMELOCK_BLOCKS = 144;

interface GroupArbChoice {
  id: string;
  label: string;
  arbitratorPeer?: string;
}

interface OneToOneArbChoice {
  id: string;
  label: string;
  kind: "shared-group" | "contact" | "invite-later";
  sharedGroupId?: string;
  /** "Carol · Family": a shared-group choice posts into that group, so the pill always names it; the option when its name repeats. */
  inGroupLabel?: string;
  sharedSellerMemberKey?: string;
  sharedArbMemberKey?: string;
  contactLinkId?: string;
}

interface ProposalDraft {
  title: string;
  terms: string;
  amountSats: number;
}

/** A request held for a new group until the contacts invited to it are members. */
interface WaitingProposal extends ProposalDraft {
  groupId: string;
  invitees: { linkId: string; name: string }[];
}

/** The member key of a contact chat that is in the group now, or nothing. */
function memberKeyOf(grp: GroupView | undefined, linkId: string): string | undefined {
  const key = grp?.memberLinks?.[linkId];
  return key && grp!.members.some((m) => m.key === key) ? key : undefined;
}

function stripUnsafeFormatChars(raw: string): string {
  return raw
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (c) => (c === "\u200c" || c === "\u200d" ? c : ""))
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The description's length as the engine counts a card's title (`cleanLine`): code points, once the hidden characters
 * it drops are gone, so 🎨 is one and 👍🏽 two. UTF-16 units counted 🎨 as two: 60 of them filled a field of 120.
 */
const titleLength = (raw: string) => [...stripHidden(raw)].length;
const fitsTitle = (raw: string) => titleLength(raw) <= ESCROW_LIMITS.maxTitleChars;

/** The card's title: the description on one line, cut between whole characters (`fitText`) at no more than the engine keeps. */
function cleanSingleLineTitle(raw: string): string {
  return fitText(stripUnsafeFormatChars(raw), fitsTitle);
}

function cleanGroupTitle(raw: string, fallback: string): string {
  const cleaned = cleanSingleLineTitle(raw);
  const candidate = cleaned.slice(0, 48);
  const safeCandidate =
    candidate && !findSecret(cleaned) && !findSecret(candidate) ? groupName(candidate) : "";
  return safeCandidate || groupName(fallback.slice(0, 48)) || "Protected Payment";
}

export function ProtectedPaymentView({
  chat,
  onClose,
  s,
  language,
  noticeSlot = null,
}: {
  chat?: StudioChatContext | null;
  onClose: () => void;
  s: StudioTranslate;
  language: Language;
  /** Where to say what the payment comes to while Developer tools show over the form (kept, hidden): null while it shows. */
  noticeSlot?: HTMLElement | null;
}) {
  const { t } = useI18n();
  const nav = useAppNavigation();
  const location = useLocation();
  const amountInputId = useId();
  const amountHintId = useId();
  const descInputId = useId();
  const descCountId = useId();
  const groupSelectId = useId();

  const groups = useEngineValue((st) => st?.groups.map(pickPaymentGroup));
  const links = useEngineValue((st) => st?.links.map(pickContactLink));
  const myNick = useEngineValue((st) => st?.settings.nick);
  const peerChats = usePeerChats(Boolean(links?.length), links);

  const baseContactName = useCallback(
    (link: ContactLink): string =>
      chatName(peerChats.get(link.peerPubKeyZ32)) ||
      link.label ||
      link.peerNick ||
      t("common.unnamedContact", { key: contactTag(link.peerPubKeyZ32) }),
    [peerChats, t],
  );

  const eligibleGroups = useMemo<GroupView[]>(
    () =>
      (groups ?? []).filter(
        (g) =>
          !invitationRow(g) &&
          g.status !== "lost" &&
          g.canSend &&
          g.members.filter((m) => !m.me).length >= 2,
      ),
    [groups],
  );

  const pairedContacts = useMemo<ContactLink[]>(
    () => (links ?? []).filter((l) => !l.id.startsWith("group:") && !l.blocked && !l.keyChanged && Boolean(l.peerPubKeyZ32)),
    [links],
  );

  // Names are what each contact says it is called: two that show the same one are told apart by the end of their key.
  const contactDisplayName = useMemo(() => {
    const byForm = new Map<string, number>();
    for (const c of pairedContacts) {
      const form = sameNameForm(baseContactName(c));
      byForm.set(form, (byForm.get(form) ?? 0) + 1);
    }
    return (link: ContactLink): string => {
      const name = baseContactName(link);
      return (byForm.get(sameNameForm(name)) ?? 0) > 1 ? withKeyEnd(name, link.peerPubKeyZ32) : name;
    };
  }, [pairedContacts, baseContactName]);

  // The member keys of contacts I blocked, in any group: never a mediator, offered or by default.
  const blockedMemberKeys = useMemo(() => {
    const keys = new Set<string>();
    const blockedIds = new Set<string>();
    for (const l of links ?? []) {
      if (!l.blocked) continue;
      blockedIds.add(l.id);
      if (l.peerPubKeyZ32) keys.add(l.peerPubKeyZ32);
    }
    for (const g of groups ?? []) {
      for (const [linkId, key] of Object.entries(g.memberLinks ?? {})) if (blockedIds.has(linkId)) keys.add(key);
    }
    return keys;
  }, [links, groups]);

  // Determine active context: explicit group chat, explicit 1:1 chat, or standalone (#/apps)
  const routeGrpId = groupRouteId(location.pathname);
  const explicitGroupId = chat?.linkId?.startsWith("group:")
    ? chat.linkId.slice("group:".length)
    : !chat?.linkId && routeGrpId
      ? routeGrpId
      : null;

  const isExplicitOneToOne = Boolean(chat?.linkId && !chat.linkId.startsWith("group:"));

  const [selectedGroupId, setSelectedGroupId] = useState<string>("");
  const activeGroup: GroupView | undefined = useMemo(() => {
    if (explicitGroupId) {
      return (groups ?? []).find((g) => g.id === explicitGroupId);
    }
    if (isExplicitOneToOne) return undefined;
    if (eligibleGroups.length === 0) return undefined;
    return eligibleGroups.find((g) => g.id === selectedGroupId) ?? eligibleGroups[0];
  }, [explicitGroupId, isExplicitOneToOne, groups, eligibleGroups, selectedGroupId]);

  const useGroupRoster = explicitGroupId
    ? Boolean(
        activeGroup &&
          !invitationRow(activeGroup) &&
          activeGroup.status !== "lost" &&
          activeGroup.canSend &&
          activeGroup.members.filter((m) => !m.me).length >= 1,
      )
    : Boolean(activeGroup && activeGroup.members.filter((m) => !m.me).length >= 2);
  const useContactFlow = !explicitGroupId && !useGroupRoster && (isExplicitOneToOne || pairedContacts.length > 0);

  // ---- Group Roster State ----
  const groupOtherMembers = useMemo<GroupMemberView[]>(
    () => (activeGroup ? activeGroup.members.filter((m) => !m.me) : []),
    [activeGroup],
  );
  const groupDupes = useMemo(
    () => (activeGroup ? sameNamed(activeGroup.members, myNick ?? "") : new Set<string>()),
    [activeGroup, myNick],
  );

  const [selectedSellerMemberKey, setSelectedSellerMemberKey] = useState<string>("");
  const [sellerPickerOpen, setSellerPickerOpen] = useState(false);
  const [arbPickerOpen, setArbPickerOpen] = useState(false);
  const sellerToggleRef = useRef<HTMLButtonElement>(null);
  const arbPillRef = useRef<HTMLButtonElement>(null);
  const focusTargetNext = useRef<"seller" | "arb" | null>(null);

  useLayoutEffect(() => {
    if (focusTargetNext.current === "seller" && !sellerPickerOpen) {
      focusTargetNext.current = null;
      focusInPlace(sellerToggleRef.current);
    } else if (focusTargetNext.current === "arb" && !arbPickerOpen) {
      focusTargetNext.current = null;
      focusInPlace(arbPillRef.current);
    }
  }, [sellerPickerOpen, arbPickerOpen]);

  const activeSellerMember = useMemo<GroupMemberView | undefined>(() => {
    if (!useGroupRoster || groupOtherMembers.length === 0) return undefined;
    return groupOtherMembers.find((m) => m.key === selectedSellerMemberKey) ?? groupOtherMembers[0];
  }, [useGroupRoster, groupOtherMembers, selectedSellerMemberKey]);

  const groupArbChoices = useMemo<GroupArbChoice[]>(() => {
    if (!useGroupRoster || !activeSellerMember) return [];
    // Roster order: a market listing is signed only by its own sender, so it never puts a member first.
    const remaining = groupOtherMembers.filter((m) => m.key !== activeSellerMember.key && !blockedMemberKeys.has(m.key));
    const choices: GroupArbChoice[] = remaining.map((m) => ({
      id: `member:${m.key}`,
      label: othersName(memberName(m, t, groupDupes), t),
      arbitratorPeer: m.key,
    }));
    choices.push({
      id: "open",
      label: s("simple.arbitratorOpen"),
      arbitratorPeer: undefined,
    });
    return choices;
  }, [useGroupRoster, activeSellerMember, groupOtherMembers, blockedMemberKeys, t, groupDupes, s]);

  const [selectedGroupArbId, setSelectedGroupArbId] = useState<string>("");
  const activeGroupArb = useMemo<GroupArbChoice | undefined>(() => {
    if (groupArbChoices.length === 0) return undefined;
    return groupArbChoices.find((c) => c.id === selectedGroupArbId) ?? groupArbChoices[0];
  }, [groupArbChoices, selectedGroupArbId]);

  // ---- 1:1 / Standalone Contact Flow State ----
  const [selectedContactSellerId, setSelectedContactSellerId] = useState<string>("");
  const activeContactSeller = useMemo<{ linkId: string; name: string; peerPubKeyZ32?: string } | undefined>(() => {
    if (!useContactFlow) return undefined;
    if (isExplicitOneToOne && chat) {
      const match = links?.find((l) => l.id === chat.linkId);
      return {
        linkId: chat.linkId,
        name: chat.contactName,
        peerPubKeyZ32: match?.peerPubKeyZ32,
      };
    }
    const chosen = pairedContacts.find((c) => c.id === selectedContactSellerId) ?? pairedContacts[0];
    if (!chosen) return undefined;
    return {
      linkId: chosen.id,
      name: contactDisplayName(chosen),
      peerPubKeyZ32: chosen.peerPubKeyZ32,
    };
  }, [useContactFlow, isExplicitOneToOne, chat, links, pairedContacts, selectedContactSellerId, contactDisplayName]);

  const contactArbChoices = useMemo<OneToOneArbChoice[]>(() => {
    if (!useContactFlow || !activeContactSeller) return [];
    const out: OneToOneArbChoice[] = [];
    const seenNames = new Set<string>();

    for (const grp of eligibleGroups) {
      const sellerMemberKey = grp.memberLinks?.[activeContactSeller.linkId];
      if (!sellerMemberKey || !grp.members.some((m) => m.key === sellerMemberKey)) continue;
      const dupes = sameNamed(grp.members, myNick ?? "");
      for (const m of grp.members) {
        if (m.me || m.key === sellerMemberKey || blockedMemberKeys.has(m.key)) continue;
        const mLabel = othersName(memberName(m, t, dupes), t);
        out.push({
          id: `shared:${grp.id}:${m.key}`,
          label: mLabel,
          kind: "shared-group",
          sharedGroupId: grp.id,
          inGroupLabel: s("simple.memberInGroup", { name: isolate(mLabel), group: isolate(grp.name) }),
          sharedSellerMemberKey: sellerMemberKey,
          sharedArbMemberKey: m.key,
        });
        seenNames.add(`${grp.id}:${m.key}`);
      }
    }

    for (const c of pairedContacts) {
      if (c.id === activeContactSeller.linkId) continue;
      if (activeContactSeller.peerPubKeyZ32 && c.peerPubKeyZ32 === activeContactSeller.peerPubKeyZ32) continue;
      const sharedGrp = eligibleGroups.find((grp) => {
        const sKey = grp.memberLinks?.[activeContactSeller.linkId];
        const aKey = grp.memberLinks?.[c.id];
        return (
          Boolean(sKey && aKey && sKey !== aKey) &&
          grp.members.some((m) => m.key === sKey) &&
          grp.members.some((m) => m.key === aKey)
        );
      });
      if (sharedGrp) {
        const aKey = sharedGrp.memberLinks![c.id]!;
        if (seenNames.has(`${sharedGrp.id}:${aKey}`)) continue;
      }
      out.push({
        id: `contact:${c.id}`,
        label: othersName(contactDisplayName(c), t),
        kind: "contact",
        contactLinkId: c.id,
      });
    }

    // A mediator shared in two groups is two choices that post into different groups: name the group on each.
    const labelCount = new Map<string, number>();
    for (const c of out) labelCount.set(c.label, (labelCount.get(c.label) ?? 0) + 1);
    for (const c of out) {
      if (c.inGroupLabel && (labelCount.get(c.label) ?? 0) > 1) c.label = c.inGroupLabel;
    }

    out.push({
      id: "invite-later",
      label: s("simple.arbitratorInviteLater"),
      kind: "invite-later",
    });
    return out;
  }, [useContactFlow, activeContactSeller, eligibleGroups, pairedContacts, blockedMemberKeys, myNick, t, s, contactDisplayName]);

  const [selectedContactArbId, setSelectedContactArbId] = useState<string>("");
  const activeContactArb = useMemo<OneToOneArbChoice | undefined>(() => {
    if (contactArbChoices.length === 0) return undefined;
    return contactArbChoices.find((c) => c.id === selectedContactArbId) ?? contactArbChoices[0];
  }, [contactArbChoices, selectedContactArbId]);

  // ---- Amount & Description State ----
  const [rawAmountDigits, setRawAmountDigits] = useState<string>("50000");
  const amountField = useAmountText(rawAmountDigits, setRawAmountDigits, language, 0, t);
  const [description, setDescription] = useState<string>("");
  // Kept to the 120 characters the card's title holds, cut between whole characters: maxLength counted UTF-16 units.
  const descriptionField = useFittedNameField(description, setDescription, fitsTitle);
  const [submitting, setSubmitting] = useState(false);
  // A title of its own when the app can say what went wrong; the engine's English behind the ⓘ.
  const [submitError, setSubmitError] = useState<{ title?: string; details?: string } | null>(null);
  const [secretFinding, setSecretFinding] = useState<SecretFinding | null>(null);
  const createdGroupRef = useRef<{ key: string; groupId: string } | null>(null);
  const [waiting, setWaiting] = useState<WaitingProposal | null>(null);
  const invitedSeenRef = useRef(new Set<string>());
  const editsRef = useRef(0);
  const waitingGroup = waiting ? groups?.find((g) => g.id === waiting.groupId) : undefined;
  const waitingFor = waiting ? waiting.invitees.filter((invitee) => !memberKeyOf(waitingGroup, invitee.linkId)) : [];

  // An edit while it waits, or while the press still makes the group or invites, stops it: the next press sends what
  // the form says now, in the same group.
  useEffect(() => {
    editsRef.current += 1;
    setSubmitError(null);
    setWaiting(null);
  }, [rawAmountDigits, amountField.text, description, selectedGroupId, selectedSellerMemberKey, selectedGroupArbId, selectedContactSellerId, selectedContactArbId]);

  const amountSats = rawAmountDigits === "" ? 0 : Number(rawAmountDigits);
  const amountValid =
    !amountField.problem &&
    rawAmountDigits !== "" &&
    Number.isSafeInteger(amountSats) &&
    amountSats >= ESCROW_LIMITS.dustSats &&
    amountSats <= ESCROW_LIMITS.maxSats;
  const satsUnit = s(ESCROW_MAINNET_ENABLED ? "simple.satsUnit" : "simple.testSatsUnit");
  const amountHint =
    amountField.problem && amountField.hint
      ? amountField.hint
      : rawAmountDigits !== "" && !amountValid
        ? amountSats > ESCROW_LIMITS.maxSats
          ? s("simple.amountMaxHint", { max: formatAmount(ESCROW_LIMITS.maxSats, language), unit: satsUnit })
          : s("simple.amountMinHint", { min: formatAmount(ESCROW_LIMITS.dustSats, language), unit: satsUnit })
        : null;

  const trimmedDescription = stripUnsafeFormatChars(description);
  const hasParticipants = useGroupRoster ? Boolean(activeGroup && activeSellerMember) : Boolean(activeContactSeller);
  // The card's title is the description on one line: the engine refuses one of only joiners, fillers or marks.
  const titleShows = cardLine(cleanSingleLineTitle(trimmedDescription), Infinity) !== undefined;
  // A chat stopped on a key change takes nothing either, as its composer's + → Protected Payment.
  const chatKeyChanged = Boolean(chat?.linkId && links?.find((l) => l.id === chat.linkId)?.keyChanged);
  const canSubmit = Boolean(!chat?.blocked && !chatKeyChanged && hasParticipants && amountValid && titleShows);

  const reusableSharedGroup = useMemo<GroupView | undefined>(() => {
    if (!useContactFlow || !activeContactSeller) return undefined;
    if (activeContactArb?.kind !== "contact" || !activeContactArb.contactLinkId) return undefined;
    const arbLinkId = activeContactArb.contactLinkId;
    return eligibleGroups.find((grp) => {
      const sKey = grp.memberLinks?.[activeContactSeller.linkId];
      const aKey = grp.memberLinks?.[arbLinkId];
      return (
        Boolean(sKey && aKey && sKey !== aKey) &&
        grp.members.some((m) => m.key === sKey) &&
        grp.members.some((m) => m.key === aKey)
      );
    });
  }, [useContactFlow, activeContactSeller, activeContactArb, eligibleGroups]);

  const willCreateNewGroup = Boolean(
    useContactFlow &&
      activeContactSeller &&
      activeContactArb?.kind !== "shared-group" &&
      !reusableSharedGroup,
  );

  const counterpartyName = useGroupRoster
    ? activeSellerMember
      ? memberName(activeSellerMember, t, groupDupes)
      : ""
    : activeContactSeller?.name ?? "";
  // Someone named as the app calls me is quoted (`othersName`), as the recipient and mediator lists show them.
  const shownCounterpartyName = othersName(counterpartyName, t);

  const shownArbitratorName = useGroupRoster
    ? activeGroupArb?.label ?? s("simple.arbitratorOpen")
    : activeContactArb?.inGroupLabel ?? activeContactArb?.label ?? s("simple.arbitratorInviteLater");

  const arbPillText = willCreateNewGroup
    ? activeContactArb?.kind === "contact"
      ? s("simple.inviteMediator", { name: isolate(shownArbitratorName) })
      : s("simple.arbitratorInviteLater")
    : s("simple.autoArbitrator", { name: isolate(shownArbitratorName) });

  const newRoomNoteText = willCreateNewGroup
    ? activeContactArb?.kind === "contact"
      ? s("simple.newRoomOpenRolesNote", {
          seller: isolate(shownCounterpartyName),
          mediator: isolate(shownArbitratorName),
        })
      : s("simple.newRoomInviteLaterNote", {
          seller: isolate(shownCounterpartyName),
        })
    : null;

  const youInitial = initial(myNick?.trim() || s("simple.youLabel"));
  const peerInitial = counterpartyName ? initial(counterpartyName) : "?";

  // The group a request went out in, until the view leaves for it (below).
  const [sentIn, setSentIn] = useState<string | null>(null);

  const leaveFor = useCallback(
    (groupId: string) => {
      const targetPath = groupPath(groupId);
      onClose();
      if (location.pathname !== targetPath) {
        nav.conversation(targetPath);
      }
    },
    [onClose, location.pathname, nav],
  );

  const proposeIn = useCallback(
    async (groupId: string, draft: ProposalDraft, sellerPeer?: string, arbitratorPeer?: string) => {
      await engine.call("escrowPropose", {
        linkId: `group:${groupId}`,
        amountSats: draft.amountSats,
        title: draft.title,
        terms: draft.terms,
        collateralType: "taproot-csv-v1",
        timelockBlocks: DEFAULT_TIMELOCK_BLOCKS,
        network: "mutinynet",
        ...(sellerPeer ? { sellerPeer } : {}),
        ...(arbitratorPeer ? { arbitratorPeer } : {}),
      });
      setSentIn(groupId);
    },
    [setSentIn],
  );

  // Sent, it closes the Studio and opens the group; not while Developer tools show over the form (a wait for invitees
  // ends there too): that would close them, and the Builder's work with them. Said there, it leaves on the way back.
  useEffect(() => {
    if (!sentIn || noticeSlot) return;
    setSentIn(null);
    leaveFor(sentIn);
  }, [sentIn, noticeSlot, leaveFor]);

  const submitProposal = async (confirmedSecret = false) => {
    if (!canSubmit || submitting || waiting) return;
    const foundSecret = confirmedSecret ? null : findSecret(trimmedDescription);
    if (foundSecret) {
      setSecretFinding(foundSecret);
      return;
    }
    setSubmitting(true);
    setSubmitError(null);
    const press = editsRef.current;

    try {
      const title = cleanSingleLineTitle(trimmedDescription);
      let targetGroupId: string;
      let sellerPeer: string | undefined;
      let arbitratorPeer: string | undefined;

      if (useGroupRoster && activeGroup && activeSellerMember) {
        targetGroupId = activeGroup.id;
        sellerPeer = activeSellerMember.key;
        arbitratorPeer = activeGroupArb?.arbitratorPeer;
      } else if (useContactFlow && activeContactSeller) {
        if (
          activeContactArb?.kind === "shared-group" &&
          activeContactArb.sharedGroupId &&
          activeContactArb.sharedSellerMemberKey
        ) {
          targetGroupId = activeContactArb.sharedGroupId;
          sellerPeer = activeContactArb.sharedSellerMemberKey;
          arbitratorPeer = activeContactArb.sharedArbMemberKey;
        } else if (reusableSharedGroup && activeContactArb?.contactLinkId) {
          targetGroupId = reusableSharedGroup.id;
          sellerPeer = reusableSharedGroup.memberLinks?.[activeContactSeller.linkId];
          arbitratorPeer = reusableSharedGroup.memberLinks?.[activeContactArb.contactLinkId];
        } else {
          const contactRoomKey = `${activeContactSeller.linkId}:${
            activeContactArb?.kind === "contact" ? (activeContactArb.contactLinkId ?? "") : "invite-later"
          }`;
          const cachedGroupId =
            createdGroupRef.current?.key === contactRoomKey ? createdGroupRef.current.groupId : undefined;
          const cachedLost =
            cachedGroupId !== undefined &&
            Boolean(engine.state?.groups.some((g) => g.id === cachedGroupId && g.status === "lost"));

          if (cachedGroupId && !cachedLost) {
            targetGroupId = cachedGroupId;
          } else {
            const grpName = cleanGroupTitle(title, s("simple.title"));
            const created = await engine.call("createGroup", { name: grpName, profile: "mesh" });
            targetGroupId = created.groupId;
            createdGroupRef.current = { key: contactRoomKey, groupId: targetGroupId };
            if (activeContactArb?.kind === "invite-later") {
              await engine.call("enableGroupLink", { groupId: targetGroupId }).catch(() => {});
            }
          }

          // The recipient, and the mediator when one is picked, join on accepting the invitation; a new member gets no
          // history (WISP 900), so the request waits for them. A retry invites again only who is neither in nor invited.
          const invitees = [{ linkId: activeContactSeller.linkId, name: othersName(activeContactSeller.name, t) }];
          if (activeContactArb?.kind === "contact" && activeContactArb.contactLinkId) {
            invitees.push({ linkId: activeContactArb.contactLinkId, name: activeContactArb.label });
          }
          const before = engine.state?.groups.find((g) => g.id === targetGroupId);
          for (const invitee of invitees) {
            if (memberKeyOf(before, invitee.linkId) || before?.invited?.includes(invitee.linkId)) continue;
            try {
              await engine.call("inviteToGroup", { groupId: targetGroupId, linkId: invitee.linkId });
            } catch (err) {
              setSubmitError({
                title: s("simple.inviteFailed", { name: isolate(invitee.name) }),
                details: err instanceof Error ? err.message : String(err),
              });
              setSubmitting(false);
              return;
            }
          }

          // The form changed while the group was made or the invitations went out: what was pressed is not sent.
          if (editsRef.current !== press) {
            setSubmitting(false);
            return;
          }
          const freshGroup = engine.state?.groups.find((g) => g.id === targetGroupId);
          if (invitees.some((invitee) => !memberKeyOf(freshGroup, invitee.linkId))) {
            invitedSeenRef.current = new Set();
            setWaiting({ groupId: targetGroupId, invitees, title, terms: title, amountSats });
            setSubmitting(false);
            return;
          }
          sellerPeer = memberKeyOf(freshGroup, activeContactSeller.linkId);
          arbitratorPeer = invitees[1] ? memberKeyOf(freshGroup, invitees[1].linkId) : undefined;
        }
      } else {
        setSubmitting(false);
        return;
      }

      // Only the title reaches the recipient and the mediator; the terms are kept as a hash, so they carry the same text.
      await proposeIn(targetGroupId, { title, terms: title, amountSats }, sellerPeer, arbitratorPeer);
    } catch (err) {
      setSubmitError({ details: err instanceof Error ? err.message : String(err) });
      setSubmitting(false);
    }
  };

  // Waiting for the invitees of a new group: the request goes out once every one is a member, pinned to them. One who
  // was invited and is now neither in nor invited said no (or the invitation was taken back): said, and nothing is sent.
  useEffect(() => {
    if (!waiting) return;
    const grp = groups?.find((g) => g.id === waiting.groupId);
    if (!grp) return;
    for (const invitee of waiting.invitees) {
      if (grp.invited?.includes(invitee.linkId)) invitedSeenRef.current.add(invitee.linkId);
    }
    const declined = waiting.invitees.find(
      (invitee) =>
        !memberKeyOf(grp, invitee.linkId) &&
        !grp.invited?.includes(invitee.linkId) &&
        invitedSeenRef.current.has(invitee.linkId),
    );
    if (declined) {
      setWaiting(null);
      setSubmitError({ title: s("simple.inviteDeclined", { name: isolate(declined.name) }) });
      return;
    }
    if (waiting.invitees.some((invitee) => !memberKeyOf(grp, invitee.linkId))) return;
    setWaiting(null);
    setSubmitting(true);
    const [seller, mediator] = waiting.invitees;
    proposeIn(
      waiting.groupId,
      waiting,
      memberKeyOf(grp, seller!.linkId),
      mediator ? memberKeyOf(grp, mediator.linkId) : undefined,
    ).catch((err: unknown) => {
      setSubmitError({ details: err instanceof Error ? err.message : String(err) });
      setSubmitting(false);
    });
  }, [waiting, groups, s, proposeIn]);

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    void submitProposal(false);
  };

  const canSwitchGroup = !explicitGroupId && !isExplicitOneToOne && eligibleGroups.length > 1;
  const canSwitchSellerInGroup = useGroupRoster && groupOtherMembers.length > 1;
  const canSwitchSellerInContacts = useContactFlow && !isExplicitOneToOne && pairedContacts.length > 1;
  const canSwitchSeller = canSwitchSellerInGroup || canSwitchSellerInContacts;
  const arbOptions = useGroupRoster ? groupArbChoices : contactArbChoices;
  const currentArbId = useGroupRoster ? activeGroupArb?.id ?? "" : activeContactArb?.id ?? "";
  const canSwitchArb = arbOptions.length > 1;

  const sellerOptions = useMemo(() => {
    if (canSwitchSellerInGroup) {
      return groupOtherMembers.map((m) => ({ value: m.key, label: othersName(memberName(m, t, groupDupes), t) }));
    }
    if (canSwitchSellerInContacts) {
      return pairedContacts.map((c) => ({ value: c.id, label: othersName(contactDisplayName(c), t) }));
    }
    return [];
  }, [canSwitchSellerInGroup, canSwitchSellerInContacts, groupOtherMembers, pairedContacts, t, groupDupes, contactDisplayName]);

  const currentSellerValue = canSwitchSellerInGroup
    ? activeSellerMember?.key ?? ""
    : canSwitchSellerInContacts
      ? activeContactSeller?.linkId ?? ""
      : "";

  const sellerTabStop = radioTabStop(
    sellerOptions.map((o) => ({ checked: o.value === currentSellerValue, disabled: false })),
  );
  const arbTabStop = radioTabStop(
    arbOptions.map((o) => ({ checked: o.id === currentArbId, disabled: false })),
  );

  const handleFormKeyDown = (e: KeyboardEvent<HTMLFormElement>) => {
    if (e.key !== "Escape" || composingKey(e.nativeEvent, null)) return;
    if (sellerPickerOpen) {
      e.preventDefault();
      e.stopPropagation();
      focusTargetNext.current = "seller";
      setSellerPickerOpen(false);
    } else if (arbPickerOpen) {
      e.preventDefault();
      e.stopPropagation();
      focusTargetNext.current = "arb";
      setArbPickerOpen(false);
    }
  };

  const errorNotice = submitError && (
    <Notice
      tone="error"
      testId="pls-protected-error"
      title={submitError.title ?? s("simple.proposeErrorTitle")}
      next={submitError.title ? undefined : s("simple.proposeErrorNext")}
      details={submitError.details}
    />
  );
  const waitNotice = waitingFor.length > 0 && (
    <Notice tone="wait" testId="pls-protected-waiting">
      {waitingFor.length > 1
        ? s("simple.waitingForTwo", {
            seller: isolate(waitingFor[0]!.name),
            mediator: isolate(waitingFor[1]!.name),
          })
        : s("simple.waitingForOne", { name: isolate(waitingFor[0]!.name) })}
    </Notice>
  );

  return (
    <>
      <form
        data-testid="pls-protected-payment"
        onSubmit={(e) => void handleSubmit(e)}
        onKeyDown={handleFormKeyDown}
        className="flex flex-col flex-1 min-h-0 gap-3.5 min-w-0"
      >
        {/* Card 1: Connected Avatars + Auto Arbitrator */}
      <section
        data-testid="pls-protected-avatars-card"
        className="@container/parties rounded-2xl border border-border-bright bg-surface p-4 space-y-3.5 min-w-0"
      >
        {!explicitGroupId && !isExplicitOneToOne && activeGroup && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2.5 min-w-0">
            <label htmlFor={groupSelectId} className="text-xs font-semibold text-text-secondary">
              {s("simple.groupSelectLabel")}
            </label>
            {canSwitchGroup ? (
              <Select
                id={groupSelectId}
                data-testid="pls-protected-group-select"
                size="sm"
                fit
                value={activeGroup.id}
                options={eligibleGroups.map((g) => ({ value: g.id, label: g.name }))}
                onChange={(val) => {
                  setSelectedGroupId(val);
                  setSellerPickerOpen(false);
                  setArbPickerOpen(false);
                }}
              />
            ) : (
              <span data-testid="pls-protected-group-name" className="text-xs font-semibold text-text-primary [overflow-wrap:anywhere]">
                {isolate(activeGroup.name)}
              </span>
            )}
          </div>
        )}

        {/* Side by side while the card fits all three (17rem, so larger text stacks too); else one under the other. */}
        <div
          data-testid="pls-protected-parties"
          className="flex flex-col items-center gap-1.5 @min-[17rem]/parties:flex-row @min-[17rem]/parties:items-start @min-[17rem]/parties:justify-between @min-[17rem]/parties:gap-2 sm:@min-[17rem]/parties:gap-3 min-w-0"
        >
          {/* Left Avatar: You */}
          <div
            data-testid="pls-protected-party-you"
            className="flex flex-col items-center text-center gap-1.5 w-full max-w-[12rem] @min-[17rem]/parties:w-[5.5rem] shrink-0 min-w-0"
          >
            <span
              aria-hidden="true"
              className="grid h-[48px] w-[48px] shrink-0 place-items-center rounded-full border-2 border-accent/45 bg-accent/15 text-lg font-bold text-accent"
            >
              {youInitial}
            </span>
            <div className="min-w-0 w-full">
              <span className="block text-sm font-bold text-text-primary leading-tight [overflow-wrap:anywhere]">
                {s("simple.youLabel")}
              </span>
              <span className="block text-[11px] text-text-secondary leading-tight mt-0.5 [overflow-wrap:anywhere]">
                {s("simple.youSub")}
              </span>
            </div>
          </div>

          {/* Center Lock Line */}
          <div
            data-testid="pls-protected-held"
            className="w-full @min-[17rem]/parties:w-auto @min-[17rem]/parties:flex-1 @min-[17rem]/parties:min-w-[4.5rem] @min-[17rem]/parties:pt-2 flex flex-col items-center gap-1.5"
          >
            <div className="flex flex-col @min-[17rem]/parties:flex-row @min-[17rem]/parties:w-full items-center" aria-hidden="true">
              <div className="h-3 w-[2px] @min-[17rem]/parties:h-[2px] @min-[17rem]/parties:w-auto @min-[17rem]/parties:flex-1 bg-accent/40" />
              <span className="grid h-[32px] w-[32px] shrink-0 place-items-center rounded-full border border-accent/45 bg-accent/15 text-sm">
                🔒
              </span>
              <div className="h-3 w-[2px] @min-[17rem]/parties:h-[2px] @min-[17rem]/parties:w-auto @min-[17rem]/parties:flex-1 bg-accent/40" />
            </div>
            <span className="text-[11px] font-semibold text-accent text-center leading-tight [overflow-wrap:anywhere]">
              {s("simple.heldSafely")}
            </span>
          </div>

          {/* Right Avatar: Counterparty */}
          <div
            data-testid="pls-protected-party-other"
            className="flex flex-col items-center text-center gap-1.5 w-full max-w-[12rem] @min-[17rem]/parties:w-[5.5rem] shrink-0 min-w-0"
          >
            <span
              aria-hidden="true"
              className="grid h-[48px] w-[48px] shrink-0 place-items-center rounded-full border-2 border-member-8/50 bg-member-8/15 text-lg font-bold text-text-primary"
            >
              {peerInitial}
            </span>
            <div className="min-w-0 w-full">
              {canSwitchSeller ? (
                <button
                  ref={sellerToggleRef}
                  type="button"
                  data-testid="pls-protected-seller-toggle"
                  aria-expanded={sellerPickerOpen}
                  onClick={() => {
                    setSellerPickerOpen((v) => !v);
                    setArbPickerOpen(false);
                  }}
                  className="inline-flex items-center justify-center gap-1 max-w-full min-h-[28px] max-md:min-h-[44px] px-1 rounded-md cursor-pointer hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
                >
                  <span
                    data-testid="pls-protected-seller-name"
                    className="text-sm font-bold text-text-primary leading-tight [overflow-wrap:anywhere]"
                  >
                    {isolate(shownCounterpartyName)}
                  </span>
                  <span aria-hidden="true" className="text-xs font-bold text-accent shrink-0">▾</span>
                </button>
              ) : (
                <span
                  data-testid="pls-protected-seller-name"
                  className="block text-sm font-bold text-text-primary leading-tight [overflow-wrap:anywhere]"
                >
                  {shownCounterpartyName ? isolate(shownCounterpartyName) : s("simple.counterpartyLabel")}
                </span>
              )}
              <span className="block text-[11px] text-text-secondary leading-tight mt-0.5 [overflow-wrap:anywhere]">
                {s("simple.counterpartySub")}
              </span>
            </div>
          </div>
        </div>

        {/* Inline Counterparty Picker (when expanded) */}
        {canSwitchSeller && sellerPickerOpen && (
          <div
            role="radiogroup"
            aria-label={s("simple.counterpartyLabel")}
            data-testid="pls-protected-seller-options"
            onKeyDown={(e) => radioGroupKeys(e)}
            className="flex flex-wrap justify-center gap-1.5 rounded-xl border border-border bg-surface-alt p-2 min-w-0"
          >
            {sellerOptions.map((opt, idx) => {
              const chosen = opt.value === currentSellerValue;
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="radio"
                  aria-checked={chosen}
                  tabIndex={idx === sellerTabStop ? 0 : -1}
                  data-testid="pls-protected-seller-option"
                  data-value={opt.value}
                  onClick={() => {
                    if (canSwitchSellerInGroup) setSelectedSellerMemberKey(opt.value);
                    else setSelectedContactSellerId(opt.value);
                    focusTargetNext.current = "seller";
                    setSellerPickerOpen(false);
                  }}
                  className={`min-h-[34px] max-md:min-h-[44px] rounded-full border px-3 py-1 text-xs font-semibold cursor-pointer [overflow-wrap:anywhere] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring ${
                    chosen
                      ? `border-accent bg-accent/15 text-accent font-bold ${chosenInForcedColors}`
                      : "border-border-bright bg-surface text-text-secondary hover:bg-surface-hover hover:text-text-primary"
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        )}

        {/* Auto Arbitrator Pill or No-Peers Prompt */}
        {hasParticipants ? (
          <div className="space-y-2 min-w-0">
            <div className="flex justify-center min-w-0">
              {canSwitchArb ? (
                <button
                  ref={arbPillRef}
                  type="button"
                  data-testid="pls-protected-arb-pill"
                  aria-expanded={arbPickerOpen}
                  onClick={() => {
                    setArbPickerOpen((v) => !v);
                    setSellerPickerOpen(false);
                  }}
                  className="inline-flex flex-wrap items-center justify-center gap-x-2 gap-y-0.5 max-w-full min-h-[36px] max-md:min-h-[44px] rounded-full border border-border-bright bg-surface-alt px-3.5 py-1.5 text-xs text-text-secondary cursor-pointer hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
                >
                  <span aria-hidden="true">🛡️</span>
                  <span className="font-medium text-text-primary [overflow-wrap:anywhere]">
                    {arbPillText}
                  </span>
                  <span className="font-semibold text-accent whitespace-nowrap">
                    {s("simple.changeAction")} <span aria-hidden="true">▾</span>
                  </span>
                </button>
              ) : (
                <div
                  data-testid="pls-protected-arb-pill"
                  className="inline-flex flex-wrap items-center justify-center gap-x-2 gap-y-0.5 max-w-full rounded-full border border-border-bright bg-surface-alt px-3.5 py-1.5 text-xs text-text-secondary"
                >
                  <span aria-hidden="true">🛡️</span>
                  <span className="font-medium text-text-primary [overflow-wrap:anywhere]">
                    {arbPillText}
                  </span>
                </div>
              )}
            </div>

            {newRoomNoteText && (
              <p
                data-testid="pls-protected-open-roles-note"
                className="rounded-lg border border-border bg-surface-alt px-3 py-2 text-xs text-text-secondary text-center [overflow-wrap:anywhere]"
              >
                {newRoomNoteText}
              </p>
            )}

            {canSwitchArb && arbPickerOpen && (
              <div
                role="radiogroup"
                aria-label={s("simple.arbitratorSelectLabel")}
                data-testid="pls-protected-arb-options"
                onKeyDown={(e) => radioGroupKeys(e)}
                className="flex flex-wrap justify-center gap-1.5 rounded-xl border border-border bg-surface-alt p-2 min-w-0"
              >
                {arbOptions.map((opt, idx) => {
                  const chosen = opt.id === currentArbId;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      role="radio"
                      aria-checked={chosen}
                      tabIndex={idx === arbTabStop ? 0 : -1}
                      data-testid="pls-protected-arb-option"
                      data-value={opt.id}
                      onClick={() => {
                        if (useGroupRoster) setSelectedGroupArbId(opt.id);
                        else setSelectedContactArbId(opt.id);
                        focusTargetNext.current = "arb";
                        setArbPickerOpen(false);
                      }}
                      className={`min-h-[34px] max-md:min-h-[44px] rounded-full border px-3 py-1 text-xs font-semibold cursor-pointer [overflow-wrap:anywhere] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring ${
                        chosen
                          ? `border-accent bg-accent/15 text-accent font-bold ${chosenInForcedColors}`
                          : "border-border-bright bg-surface text-text-secondary hover:bg-surface-hover hover:text-text-primary"
                      }`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        ) : (
          <p
            data-testid="pls-protected-no-peers"
            className="rounded-xl border border-border bg-surface-alt px-3 py-2.5 text-xs text-text-secondary text-center [overflow-wrap:anywhere]"
          >
            {s("simple.noPeersPrompt")}
          </p>
        )}
      </section>

      {/* Card 2: Amount + Quick Chips */}
      <section
        data-testid="pls-protected-amount-card"
        className="rounded-2xl border border-border-bright bg-surface p-4 space-y-2.5 min-w-0 focus-within:border-accent focus-within:ring-2 focus-within:ring-focus-ring"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
          <label htmlFor={amountInputId} className="text-xs font-semibold text-text-secondary [overflow-wrap:anywhere]">
            {s("simple.amountLabel")}
          </label>
          {!ESCROW_MAINNET_ENABLED && (
            <span
              role="note"
              data-testid="pls-protected-test-money"
              className="inline-flex items-center rounded-full border border-test-money/45 bg-test-money/10 px-2.5 py-0.5 text-[11px] font-semibold text-test-money-ink [overflow-wrap:anywhere]"
            >
              {s("simple.testMoneyBadge")}
            </span>
          )}
        </div>
        <div className="flex items-baseline justify-between gap-2 min-w-0">
          <input
            id={amountInputId}
            data-testid="pls-protected-amount"
            type="text"
            inputMode="numeric"
            dir="ltr"
            autoComplete="off"
            spellCheck={false}
            value={amountField.text}
            aria-invalid={amountHint ? true : undefined}
            aria-describedby={amountHint ? amountHintId : undefined}
            onChange={(e) => amountField.change(e.target.value)}
            className="w-full min-w-0 bg-transparent text-2xl sm:text-3xl font-extrabold tracking-tight text-text-primary placeholder-text-muted focus:outline-none"
          />
          <span
            data-testid="pls-protected-amount-unit"
            className={`shrink-0 text-sm font-bold ${ESCROW_MAINNET_ENABLED ? "text-accent" : "text-test-money-ink"}`}
          >
            {satsUnit}
          </span>
        </div>

        <div className="grid grid-cols-3 gap-2 pt-0.5 min-w-0">
          {AMOUNT_PRESETS.map((preset) => {
            const active = !amountField.problem && amountSats === preset && rawAmountDigits !== "";
            return (
              <button
                key={preset}
                type="button"
                data-testid={`pls-protected-chip-${preset}`}
                aria-pressed={active}
                onClick={() => amountField.change(formatAmount(preset, language))}
                className={`min-w-0 min-h-[34px] max-md:min-h-[44px] rounded-full border px-2 py-1 text-xs font-semibold cursor-pointer break-words focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring ${
                  active
                    ? `border-accent bg-accent/15 text-accent font-bold ${chosenInForcedColors}`
                    : "border-border-bright bg-surface-alt text-text-secondary hover:bg-surface-hover hover:text-text-primary"
                }`}
              >
                {formatAmount(preset, language)}
              </button>
            );
          })}
        </div>

        {amountHint ? (
          <p id={amountHintId} data-testid="pls-protected-amount-hint" className="text-xs text-danger-ink [overflow-wrap:anywhere]">
            {amountHint}
          </p>
        ) : null}
      </section>

      {/* Card 3: Agreement Description */}
      <section
        data-testid="pls-protected-desc-card"
        className="rounded-2xl border border-border-bright bg-surface p-4 space-y-1.5 min-w-0 focus-within:border-accent focus-within:ring-2 focus-within:ring-focus-ring"
      >
        <div className="flex items-baseline justify-between gap-2 min-w-0">
          <label htmlFor={descInputId} className="min-w-0 text-xs font-semibold text-text-secondary [overflow-wrap:anywhere]">
            {s("simple.descriptionLabel")}
          </label>
          <span id={descCountId} data-testid="pls-protected-description-count" className="shrink-0 text-xs text-text-muted tabular-nums">
            {s("simple.descriptionCount", {
              count: formatAmount(titleLength(description), language),
              max: formatAmount(ESCROW_LIMITS.maxTitleChars, language),
            })}
          </span>
        </div>
        <input
          id={descInputId}
          data-testid="pls-protected-description"
          type="text"
          dir="auto"
          required
          aria-describedby={descCountId}
          placeholder={s("simple.descriptionPlaceholder")}
          value={description}
          ref={descriptionField.ref}
          onChange={descriptionField.onChange}
          onCompositionStart={descriptionField.onCompositionStart}
          onCompositionEnd={descriptionField.onCompositionEnd}
          className="w-full min-w-0 bg-transparent text-sm sm:text-base font-medium text-text-primary placeholder-text-muted focus:outline-none"
        />
      </section>

      {/* Row 4: 2 Human Safety Guarantee Cards */}
      <div data-testid="pls-protected-guarantees" className="grid grid-cols-1 min-[340px]:grid-cols-2 gap-2.5 min-w-0">
        <div className="rounded-xl border border-border bg-surface p-3 space-y-0.5 min-w-0">
          <p className="flex items-center gap-1.5 text-xs font-bold text-text-primary [overflow-wrap:anywhere]">
            <span
              aria-hidden="true"
              className="inline-grid h-[18px] w-[18px] shrink-0 place-items-center rounded-full bg-success/20 text-[11px] font-extrabold text-success"
            >
              ✓
            </span>
            <span>{s("simple.guaranteeReleaseTitle")}</span>
          </p>
          <p className="text-xs text-text-secondary [overflow-wrap:anywhere]">{s("simple.guaranteeReleaseBody")}</p>
        </div>

        <div className="rounded-xl border border-border bg-surface p-3 space-y-0.5 min-w-0">
          <p className="flex items-center gap-1.5 text-xs font-bold text-text-primary [overflow-wrap:anywhere]">
            <span
              aria-hidden="true"
              className="inline-grid h-[18px] w-[18px] shrink-0 place-items-center rounded-full bg-accent/20 text-[11px] font-extrabold text-accent"
            >
              ↺
            </span>
            <span>{s("simple.guaranteeRefundTitle")}</span>
          </p>
          <p className="text-xs text-text-secondary [overflow-wrap:anywhere]">{s("simple.guaranteeRefundBody")}</p>
        </div>
      </div>

      {!noticeSlot && errorNotice}

      {/* Mounted all along, so the wait is read out when it starts and again when who is awaited changes: closing
          the view ends the wait with nothing sent. */}
      <div role="status" aria-live="polite" aria-atomic="true" data-testid="pls-protected-waiting-status" className="min-w-0 empty:-mt-3.5">
        {!noticeSlot && waitNotice}
      </div>

      {/* Primary Bottom Action */}
      <div className="mt-auto pt-1.5 min-w-0">
        <Button
          type="submit"
          variant="primary"
          data-testid="pls-protected-submit"
          loading={submitting || Boolean(waiting)}
          disabled={!canSubmit}
          className="w-full min-h-[48px] rounded-xl text-sm sm:text-base font-bold justify-center shadow-sm"
        >
          {s("simple.submitButton")}
        </Button>
      </div>
      </form>
      {secretFinding && (
        <SecretGuardDialog
          finding={secretFinding}
          recipient={activeGroup?.name || shownCounterpartyName || undefined}
          onCancel={() => setSecretFinding(null)}
          onConfirm={() => {
            setSecretFinding(null);
            void submitProposal(true);
          }}
        />
      )}
      {noticeSlot &&
        createPortal(
          <>
            {errorNotice}
            <div role="status" aria-live="polite" aria-atomic="true" data-testid="pls-protected-away-status" className="min-w-0">
              {sentIn ? (
                <div className="flex flex-wrap items-center gap-2 min-w-0">
                  <Notice tone="success" testId="pls-protected-sent" className="min-w-0 flex-[1_1_12rem] text-xs font-medium">
                    {s("simple.sentInGroup", {
                      group: isolate(groups?.find((g) => g.id === sentIn)?.name || s("simple.title")),
                    })}
                  </Notice>
                  <Button
                    data-testid="pls-protected-sent-open"
                    onClick={() => {
                      setSentIn(null);
                      leaveFor(sentIn);
                    }}
                  >
                    {t("chat.entity.openGroup")}
                  </Button>
                </div>
              ) : (
                waitNotice
              )}
            </div>
          </>,
          noticeSlot,
        )}
    </>
  );
}
