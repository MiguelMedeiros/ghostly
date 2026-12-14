import { useId } from "react";
import { useI18n } from "../../contexts/I18nContext";
import { categoryLabel, contactName, currentStatus, dateTime, providerLabel, receivedStatus, shortSubject, useEngineValue, usePeerChats } from "../../lib/identities";
import { contactTag } from "../../lib/publicKeyLabel";
import { chatPath } from "../../lib/url";
import { Button, Row, Section } from "../wallet/ui";
import { ProviderMark, StatusPill } from "./ProviderMark";
import { sharingLinks } from "./contactLinks";
import { useProofClock } from "./proofClock";
import { useAppNavigation } from "../../hooks/useAppNavigation";

/** What needs a look comes first: a revoked or unconfirmed proof, then the verified ones, then the rest. */
const ORDER: Record<string, number> = { revoked: 0, unconfirmed: 0, verified: 1 };

/**
 * Identities → From your contacts: every identity a contact shared, in every chat, with its status as this
 * app checked it. The details and Check again stay in that chat's Identities; this is the overview.
 */
export function ContactIdentitiesSection() {
  // Only the chats a contact shared identities in, and those: the page stays open, and drew this again on every state.
  // The same list while no chat's changed (contactLinks.ts), so a state that changes none costs no walk of them all.
  const links = useEngineValue(state => sharingLinks(state?.links));
  // A status is worked out from the clock: drawn again when a proof expires.
  useProofClock();
  const nav = useAppNavigation();
  const { t } = useI18n();
  // Each row's Open chat is described by that row's contact name: a screen reader's list of buttons says whose chat.
  const nameId = useId();
  // Each contact's name as the chat list shows it, drawn again when they rename or get a nickname (`usePeerChats`).
  const chats = usePeerChats(links.length > 0, links);
  const received = links.flatMap(link => {
    const chat = chats.get(link.peerPubKeyZ32);
    return link.identities!.received.map(r => ({ r, status: currentStatus(r), chat, name: contactName(chat) ?? t("common.unnamedContact", { key: contactTag(link.peerPubKeyZ32) }) }));
  }).sort((a, b) => (ORDER[a.status] ?? 2) - (ORDER[b.status] ?? 2));
  if (!received.length) return null;
  return (
    <Section title={t("identities.received.title")} testId="identities-received">
      {received.map(({ r, status, chat, name }, i) => (
        <Row key={`${chat?.id}/${r.id}`} testId="identity-received" leading={<ProviderMark provider={r.provider} subject={r.subject} />}
          label={<span className="flex flex-wrap items-center gap-2"><bdi id={`${nameId}-${i}`}>{name}</bdi><StatusPill ok={status === "verified"} warn={status === "revoked" || status === "unconfirmed"} testId="identity-received-status">{receivedStatus(status, t)}</StatusPill></span>}
          hint={<>
            <span>{providerLabel(r.provider, t)} ·<bdi dir="ltr" className="font-mono break-all" title={r.subject}>{shortSubject(r.provider, r.subject)}</bdi></span>
            <span className="block">{t("identities.received.checked", { category: categoryLabel(r.provider, r.verified.attester, t), time: dateTime(r.checkedAt, t.language) })}</span>
          </>}>
          {chat && <Button data-testid="identity-received-open" aria-describedby={`${nameId}-${i}`} onClick={() => nav.conversation(chatPath(chat.id))}>{t("identities.openChat")}</Button>}
        </Row>
      ))}
    </Section>
  );
}
