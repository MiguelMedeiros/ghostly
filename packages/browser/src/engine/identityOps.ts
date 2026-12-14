import { EXTERNAL_IDENTITIES_ENABLED } from '../shared/features';
import { IdentityProofs } from './identities';
import { X401Credentials } from './x401';
import { setOwnDidSource } from '../proofs/ownDid';
import { setPkarrRelaySource } from '../proofs/pkarrRelays';
import { ProfileDid } from './did';
import { ContactLinks } from './contactLinks';
import { ContactAsks } from './contactAsks';
import { effectiveNostrSettings, lazyNostrSocial } from './lazyNostrSocial';
import { PublicProfiles, type ProfileSubject } from './publicProfiles';
import { boundedIdentityFetch } from '../proofs/verify';
import { PublicActivity } from './publicActivity';
import type { NostrDraft, NostrDraftRequest, NostrLookupRequest, NostrLookupResult, NostrNoteView, NostrPublishResult } from '../nostr/types';
import { readPubkyProof } from '../proofs/storage';
import { currentProfileProof, PROFILE_RETRY, PROFILE_TTL, type ProfileChoice } from '../profiles/proof';
import { sanitizeDisplayText } from "@ghostly/core";
import { PeerProofs, emptyProofLedger, emptyIdentityLedger, receivedIdentityStatus, type ProofChallenge, type ProofEvidence, type ProofAdapter, type ProofScope } from "@ghostly/core";
import { decodeInviteCode, inviteOwnership, contactAskerHolds, identityFromSeed } from "@ghostly/core";
import type { ContactLinkView, PublicGraphView, PublicPostImageView, PublicPostsView } from "../shared/types";
import { identityCues } from "./cues";
import { type LiveLink, participationKeyOf } from "./nodeTypes";
import type { GhostlyNode } from "./node";


export class IdentityOps {
  readonly node: GhostlyNode;

  constructor(node: GhostlyNode) {
    this.node = node;
  }


  /** x401 credentials (WISP 3xx): kept for websites the headless CLI calls, never shared with a contact. */
  readonly x401 = new X401Credentials();


  /** Identity proofs: this profile's, and those shared in each paired chat (WISP 300). */
  readonly identities = new IdentityProofs({
    ledger: linkId => { const stored = this.node.links.get(linkId)?.stored; return stored?.profile ? stored.identities ?? emptyIdentityLedger() : undefined; },
    updateLedger: async (linkId, change) => {
      const before = this.node.links.get(linkId)?.stored.identities;
      const identities = await this.node.storage.updateIdentities(linkId, change);
      for (const cue of identityCues(before, identities)) this.node.cueFeedback(cue, linkId);
      const live = this.node.links.get(linkId);
      if (live) live.stored = { ...live.stored, identities };
      void this.nostrSocial.ledgerChanged(linkId).catch(() => {});
      return identities;
    },
    channel: linkId => {
      const link = this.node.links.get(linkId)?.link;
      return link?.identitySupport ? { scope: () => link.identityScope(), send: frame => link.sendIdentityProof(frame) } : undefined;
    },
    keys: linkId => {
      const live = this.node.links.get(linkId);
      return { mine: live && participationKeyOf(live), theirs: live?.stored.pairedPeerKey };
    },
    linkIds: () => [...this.node.links.keys()],
    online: () => this.node.networkOn,
    fetcher: (...request) => (this.node.options.identityFetch ?? globalThis.fetch)(...request),
    // The profile's own Pkarr relays are read as the chats read them, not under `identityFetch`'s public-address rule.
    relayFetcher: (...request) => globalThis.fetch(...request),
    relayOnly: () => this.node.settings.relayOnly === true,
    emit: (linkId) => { if (linkId) this.node.chatChanged(linkId); else this.node.stateSnapshot.allChatsChanged(); this.did.changed(); this.pruneSoon(); },
    redraw: linkId => this.node.chatChanged(linkId),
    publicProfile: (provider, subject) => this.publicProfiles.view({ provider, subject }),
    publish: (seed, records) => this.node.transport.publish(identityFromSeed(seed), records),
    // Revocation lookups of the contacts' proofs are never what a chat waits on: they give way to the chats' reads.
    resolve: async key => (await this.node.transport.resolve(key, { background: true }))?.records ?? null,
  });


  /** The profile's did:dht: a key of its own, public, never tied to a chat (WISP 310-did-dht). */
  readonly did = new ProfileDid({
    online: () => this.node.networkOn,
    emit: () => this.node.metaChanged(),
    listable: () => {
      const now = Date.now() / 1000;
      return new Map(this.identities.own().filter(v => v.publicUri && v.expiresAt > now).map(v => [v.id, v.publicUri!]));
    },
    expiresAt: id => {
      const view = this.identities.own().find(v => v.id === id);
      return view && view.expiresAt * 1000;
    },
    proofIds: () => this.identities.own().map(v => v.id),
    publish: (pubKeyZ32, payload) => {
      if (!this.node.transport.publishPayload) throw new Error("This app cannot publish a DID");
      // Background: the DID can wait for a chat's signaling.
      return this.node.transport.publishPayload(pubKeyZ32, payload, { background: true });
    },
  });


  /** The profile's contact link (WISP 8xx): one link that names nobody, its record kept on Pkarr while online. */
  readonly contactLinks = new ContactLinks({
    online: () => this.node.networkOn,
    emit: () => this.node.metaChanged(),
    // Background: the link record can wait for a chat's signaling.
    publish: (identity, records) => this.node.transport.publish(identity, records, { background: true }),
    resolve: async (pubKeyZ32) => (await this.node.transport.resolve(pubKeyZ32, { background: true }))?.records ?? null,
    // One this profile made or already joined: anyone who saw that invite could put it in a request, and accepting it
    // would name an existing chat as the request says and put the request's text in it.
    ownInvite: (code) => {
      const params = decodeInviteCode(code);
      return !params || inviteOwnership(params, [...this.node.links.values()].map((l) => l.stored)).kind !== "new";
    },
    // The chat is the requester's invite, joined; its name and first message are the ones the request carried.
    // Never a chat this profile has already: checked again here, since one may have been joined since the request came.
    accept: async (request) => {
      const params = decodeInviteCode(request.invite);
      if (!params || inviteOwnership(params, [...this.node.links.values()].map((l) => l.stored)).kind !== "new") throw new Error("This request's invite is for a chat you already have.");
      this.accepting = true;
      try {
        const { linkId } = await this.node.joinLink({ inviteCode: request.invite });
        // The requester chose the name: it is the contact's own, as the one its app says once the chat starts, never a
        // label (a name given on this side, which the CLI's name lookups trust). Cleaned as a label is.
        const peerNick = sanitizeDisplayText(request.name.trim().replace(/\s+/gu, " "), 48)?.replace(/ {2,}/g, " ");
        // The invite is a bearer code: whoever made it may not be who asked. The text is the request's, not confirmed,
        // until the requester's app proves in the chat that it holds the asker key (`contactAskerHeard`).
        const message = `peer_contact_${request.key.slice(0, 32)}`;
        const contactAsker = { link: request.link, key: request.key, message };
        const live = this.node.links.get(linkId);
        if (live) live.stored = { ...live.stored, peerNick, contactAsker };
        await this.node.storage.patchLink(linkId, { peerNick, contactAsker });
        this.node.chatChanged(linkId);
        // Dated by the request, never later than it came: the requester chose that date.
        await this.node.storeMessage({ linkId, id: message, text: request.text, sender: "peer", timestamp: Math.min(request.issued, request.receivedAt), via: "pkarr", unconfirmed: true });
        // A proof heard while the chat was being joined.
        const heard = this.askerHeard.get(linkId);
        if (heard) await this.node.contactAskerHeard(linkId, heard.frame, heard.keys);
        return linkId;
      } finally {
        this.accepting = false;
        this.askerHeard.clear();
      }
    },
  });


  /** An accept of a contact request is under way, and the last asker's proof each chat said meanwhile. */
  accepting = false;

  readonly askerHeard = new Map<string, { frame: unknown; keys: { mine: string; peer: string } }>();


  /**
   * The contact said it asked through this profile's link (WISP 8xx § Accept). The chat's request text is confirmed
   * when the proof is the asker key's for this chat; anything else changes nothing.
   */
  async contactAskerHeard(linkId: string, frame: unknown, keys: { mine: string; peer: string }): Promise<void> {
    const live = this.node.links.get(linkId);
    if (!live) return;
    const expected = live.stored.contactAsker;
    if (!expected) {
      // Heard between the join and the mark: kept for the accept to look at, and only while one runs.
      if (this.accepting) this.askerHeard.set(linkId, { frame, keys });
      return;
    }
    // This side joined the requester's invite: the contact is the inviter.
    if (!contactAskerHolds(frame, expected, { inviter: keys.peer, joiner: keys.mine })) return;
    live.stored = { ...live.stored, contactAsker: undefined };
    await this.node.storage.patchLink(linkId, { contactAsker: undefined });
    if (await this.node.storage.patchMessage(linkId, expected.message, m => m.unconfirmed ? { unconfirmed: undefined } : null)) await this.node.messagesChanged(linkId, [expected.message]);
  }


  /**
   * A chat a request of this profile's started is live: its proof that this side asked goes to the contact, on each
   * session (WISP 8xx § Accept). Nothing for any other chat.
   */
  sayContactAsker(linkId: string): void {
    const link = this.node.links.get(linkId)?.link;
    const keys = link?.participationKeys;
    if (!link || !keys) return;
    // This side made the invite the owner joined: the inviter.
    void this.contactAsks.proof(linkId, { inviter: keys.mine, joiner: keys.peer }).then(frame => { if (frame) link.sendContactAsker(frame); }).catch(() => {});
  }


  /** Requests this profile sends through others' contact links (WISP 8xx). */
  readonly contactAsks = new ContactAsks({
    online: () => this.node.networkOn,
    emit: () => this.node.metaChanged(),
    publish: (identity, records) => this.node.transport.publish(identity, records, { background: true }),
    resolve: async (pubKeyZ32) => (await this.node.transport.resolve(pubKeyZ32, { background: true }))?.records ?? null,
    // The chat waits like an invite nobody joined yet; the text already went in the request, so it is never sent again.
    createChat: async ({ label, text }) => {
      const chat = await this.node.createLink();
      if (label) this.node.renameLink({ linkId: chat.linkId, label });
      await this.node.storeMessage({ linkId: chat.linkId, id: `me_contact_${crypto.randomUUID()}`, text, sender: "me", timestamp: Date.now(), via: "pkarr" });
      return chat;
    },
    ownLink: (linkKeyZ32) => this.contactLinks.owns(linkKeyZ32),
  });


  /** The Nostr social layer (profile, follows, notes, publication) on top of verified Nostr proofs. */
  readonly nostrSocial = lazyNostrSocial({
    settings: () => this.node.settings.nostr,
    online: () => this.node.networkOn,
    emit: (linkId) => linkId ? this.node.chatChanged(linkId) : this.node.stateSnapshot.allChatsChanged(),
    // Asked for each chat's view in every engine state: the proofs' own subjects, not their views (which count every chat).
    ownSubjects: () => this.identities.subjects("nostr"),
    contactSubjects: linkId => {
      const live = this.node.links.get(linkId), stored = live?.stored;
      if (!stored?.profile || !stored.identities) return [];
      const mine = participationKeyOf(live!);
      const t = Math.floor(Date.now() / 1000);
      return [...new Set(stored.identities.received.filter(r => r.binding.provider === "nostr" && receivedIdentityStatus(r, stored.pairedPeerKey, mine, t) === "verified").map(r => r.verified.subject))];
    },
    linkIds: () => [...this.node.links.keys()],
    readContacts: linkId => this.node.links.get(linkId)?.stored.nostrSocial,
    writeContacts: async (linkId, nostrSocial) => {
      const live = this.node.links.get(linkId);
      if (!live) return;
      await this.node.storage.patchLink(linkId, { nostrSocial });
      live.stored = { ...live.stored, nostrSocial };
    },
    setDisplay: async (linkId, subject, display) => {
      const identities = await this.node.storage.updateIdentities(linkId, l => ({ ...l, received: l.received.map(r => r.binding.provider === "nostr" && r.verified.subject === subject ? { ...r, display } : r) }));
      const live = this.node.links.get(linkId);
      if (live) live.stored = { ...live.stored, identities };
    },
  });


  /** Public profiles of verified identities, read when their cards are on screen (PUBLIC-PROFILES.md). */
  readonly publicProfiles = new PublicProfiles({
    enabled: () => this.node.settings.publicProfiles !== false,
    online: () => this.node.networkOn,
    fetch: boundedIdentityFetch({ online: () => this.node.networkOn, fetcher: (...request) => (this.node.options.identityFetch ?? globalThis.fetch)(...request) }),
    emit: () => this.node.stateSnapshot.allChatsChanged(),
    eligible: () => this.profileSubjects(),
    nostrRelays: () => effectiveNostrSettings(this.node.settings.nostr).relays,
    relayOnly: () => this.node.settings.relayOnly === true,
    own: () => this.ownProfileSubjects(),
  });


  /** A contact's verified identity's posts and follows, asked when its card is chosen (PUBLIC-PROFILES.md, "Posts and follows"). */
  readonly publicActivity = new PublicActivity({
    enabled: () => this.node.settings.publicProfiles !== false,
    online: () => this.node.networkOn,
    fetch: boundedIdentityFetch({ online: () => this.node.networkOn, fetcher: (...request) => (this.node.options.identityFetch ?? globalThis.fetch)(...request) }),
    eligible: () => this.profileSubjects(),
    nostrRelays: () => effectiveNostrSettings(this.node.settings.nostr).relays,
    own: () => this.ownProfileSubjects(),
    relayOnly: () => this.node.settings.relayOnly === true,
    contacts: () => this.contactSubjects(),
    ownNostrFollows: () => this.nostrSocial.ownFollows(),
    nostrMuted: (note, author) => this.nostrSocial.hides(note, author),
  });


  /** The profile's own identities with a current proof. */
  ownProfileSubjects(): ProfileSubject[] {
    const t = Math.floor(Date.now() / 1000);
    return this.identities.own().filter(p => p.expiresAt > t).map(p => ({ provider: p.provider, subject: p.subject }));
  }


  /** What contacts shared that verifies now, with the chat it came in (paired chats only). */
  contactSubjects(): (ProfileSubject & { linkId: string })[] {
    const t = Math.floor(Date.now() / 1000);
    const out: (ProfileSubject & { linkId: string })[] = [];
    for (const live of this.node.links.values()) {
      const stored = live.stored;
      if (!stored.profile || !stored.identities || stored.group) continue;
      const mine = participationKeyOf(live);
      for (const r of stored.identities.received)
        if (receivedIdentityStatus(r, stored.pairedPeerKey, mine, t) === "verified") out.push({ provider: r.binding.provider, subject: r.verified.subject, linkId: stored.id });
    }
    return out;
  }


  /** Every identity whose public profile may be shown: the profile's own current proofs, and what contacts shared that verifies now. */
  profileSubjects(): ProfileSubject[] {
    const t = Math.floor(Date.now() / 1000);
    const out: ProfileSubject[] = this.identities.own().filter(p => p.expiresAt > t).map(p => ({ provider: p.provider, subject: p.subject }));
    for (const c of this.contactSubjects()) out.push({ provider: c.provider, subject: c.subject });
    return out;
  }


  profileRequests = new Map<string, Promise<void>>();

  async choosePublicProfile({ linkId, choice }: { linkId: string; choice: ProfileChoice }): Promise<void> {
    if (!EXTERNAL_IDENTITIES_ENABLED) throw new Error('External identities are unavailable in this release');
    if (!['auto','ghostly','nostr','pubky-import','keet-import','pubky-storage'].includes(choice)) throw new Error('Unknown profile choice');
    const live = this.node.links.get(linkId); if (!live) return;
    await this.node.storage.patchLink(linkId,{profileChoice:choice}); live.stored={...live.stored,profileChoice:choice};this.node.chatChanged(linkId);
    if(choice!=='ghostly') void this.node.refreshPublicProfiles({linkId}).catch(()=>{});
  }

  async refreshPublicProfiles({ linkId, force = false }: { linkId: string; force?: boolean }): Promise<void> {
    if (!EXTERNAL_IDENTITIES_ENABLED) return;
    const existing=this.profileRequests.get(linkId); if(existing)return existing;
    const task=this.loadPublicProfiles(linkId,force).finally(()=>this.profileRequests.delete(linkId));
    this.profileRequests.set(linkId,task); return task;
  }

  async loadPublicProfiles(linkId: string, force: boolean): Promise<void> {
    if (!EXTERNAL_IDENTITIES_ENABLED) return;
    const live=this.node.links.get(linkId);if(!live || !this.node.networkOn || live.stored.profileChoice==='ghostly')return;
    const mine=live.myPubKeyZ32;
    // Participation, not rendezvous, is the proof audience.
    const audience=participationKeyOf(live) ?? mine;
    for(const proof of live.stored.peerProofs?.remote ?? []) {
      if(!currentProfileProof(proof,live.stored.pairedPeerKey,audience))continue;
      const {adapter,externalKey:key}=proof.challenge;
      const old=live.stored.publicProfiles?.find(p=>p.adapter===adapter && p.key===key);
      if(old && Date.now()-(old.checkedAt ?? old.fetchedAt) < (!force && (old.name || old.avatar) ? PROFILE_TTL : PROFILE_RETRY))continue;
      const { lookupPublicProfile } = await import('../profiles/public');
      const result=await lookupPublicProfile(adapter,key);
      if(this.node.links.get(linkId)!==live || live.stored.profileChoice==='ghostly' || !(live.stored.peerProofs?.remote ?? []).some(r=>r.challenge.adapter===adapter && r.challenge.externalKey===key && currentProfileProof(r,live.stored.pairedPeerKey,audience)))continue;
      // Keep a successful local copy during outages; never replace it with a miss.
      const saved=result.source==='unavailable' && old ? {...old,checkedAt:result.fetchedAt} : result;
      const publicProfiles=[...(live.stored.publicProfiles??[]).filter(p=>p.adapter!==adapter),saved].slice(-4);
      await this.node.storage.patchLink(linkId,{publicProfiles});live.stored={...live.stored,publicProfiles};this.node.chatChanged(linkId);
    }
  }


  async proofsFor(linkId: string): Promise<PeerProofs> {
    if (!EXTERNAL_IDENTITIES_ENABLED) throw new Error("External identities are unavailable in this release");
    const live = this.node.links.get(linkId);
    if (!live?.link) throw new Error("Peer is offline");
    const scope = await live.link.peerProofScope();
    if (!live.proofs) this.createProofManager(live, scope);
    return live.proofs!;
  }


  createProofManager(live: LiveLink, initial: ProofScope): void {
    live.proofs = new PeerProofs({
      readStorage: readPubkyProof,
      scope: () => {
        const session = live.link?.proofSession;
        if (!session || live.stored.pairedPeerKey !== initial.audience) throw new Error("Authenticated proof channel unavailable");
        return { ...initial, session };
      },
      supports: adapter => live.link?.peerProofAdapters.includes(adapter) ?? false,
      send: frame => {
        if (!live.link) throw new Error("Peer is offline");
        live.link.sendPeerProof(frame);
      },
      storage: {
        read: () => live.stored.peerProofs ?? emptyProofLedger(),
        update: async change => {
          const peerProofs = await this.node.storage.updatePeerProofs(live.stored.id, change);
          live.stored = { ...live.stored, peerProofs }; this.node.chatChanged(live.stored.id);
          void this.node.refreshPublicProfiles({ linkId: live.stored.id }).catch(() => {});
        },
      },
      onError: error => { live.proofError = error; this.node.chatChanged(live.stored.id); },
    });
  }


  async preparePeerProof({ linkId, externalKey, adapter }: { linkId: string; externalKey: string; adapter?: ProofAdapter }): Promise<ProofChallenge> {
    return (await this.proofsFor(linkId)).prepare(externalKey, adapter);
  }

  async submitPeerProof({ linkId, challenge, event }: { linkId: string; challenge: ProofChallenge; event: ProofEvidence }): Promise<void> {
    await (await this.proofsFor(linkId)).submit(challenge, event);
    if (challenge.adapter === 'pubky-storage') {
      const deadline = Date.now() + 25_000;
      while (Date.now() < deadline) {
        const record = this.node.links.get(linkId)?.stored.peerProofs?.local.find(r => r.event.id === event.id);
        if (record?.status === 'accepted') return;
        if (!record || record.status !== 'pending') throw new Error('Pubky proof was cancelled');
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      await (await this.proofsFor(linkId)).withdraw('pubky-storage');
      throw new Error('Contact did not confirm the Pubky file. Reconnect and try again.');
    }
  }

  async withdrawPeerProof({ linkId, adapter }: { linkId: string; adapter?: ProofAdapter }): Promise<void> {
    await (await this.proofsFor(linkId)).withdraw(adapter);
  }


  // -- identity proofs ------------------------------------------------------

  beginIdentityProof(params: { provider: string; subject: string; validityDays?: number }) { return this.identities.begin(params); }

  async completeIdentityProof(params: { draftId: string; evidence: unknown }) {
    const proof = await this.identities.complete(params);
    // Proofs are checked before they are kept: added is verified.
    this.node.cueFeedback({ cue: "sealed", key: proof.id });
    return proof;
  }

  cancelIdentityProof(params: { draftId: string }): void { this.identities.cancel(params); }

  removeIdentityProof(params: { id: string }): Promise<void> { return this.identities.remove(params); }

  shareIdentityProof(params: { linkId: string; id: string }): Promise<void> { return this.identities.share(params); }

  withdrawIdentityProof(params: { linkId: string; id: string }): Promise<void> { return this.identities.withdraw(params); }

  recheckIdentityProof(params: { linkId: string; id: string }): Promise<void> { return this.identities.recheck(params); }

  newX401HolderKey() { return this.x401.newKey(); }

  addX401Credential(params: { credential: string; label?: string }) { return this.x401.add(params); }

  x401Credentials(params: { values?: boolean } = {}) { return this.x401.list(params); }

  removeX401Credential(params: { id: string }): Promise<boolean> { return this.x401.remove(params); }

  setDidListed(params: { id: string; listed: boolean }): Promise<void> { return this.did.setListed(params); }

  /** A new contact link for the profile; the one before is turned off. */
  createContactLink(): Promise<ContactLinkView> { return this.contactLinks.create(); }

  turnOffContactLink(): Promise<void> { return this.contactLinks.turnOff(); }

  /** The contact link was shown or copied, or Requests opened: look for requests now and often for a while. */
  contactLinkShown(): void { this.contactLinks.shown(); }

  acceptContactRequest({ id }: { id: string }): Promise<{ linkId: string }> { return this.contactLinks.accept(id); }

  declineContactRequest({ id }: { id: string }): Promise<void> { return this.contactLinks.decline(id); }

  /** Sends a request through someone's contact link; the chat made for it. */
  askContactLink(params: { code: string; name: string; text: string; label?: string }): Promise<{ chatId: string }> { return this.contactAsks.ask(params); }

  lookupIdentityDisplay(params: { linkId: string; id: string }): Promise<void> {
    // A Nostr profile comes through the social layer, from the relays the person configured.
    const r = this.node.links.get(params.linkId)?.stored.identities?.received.find(x => x.id === params.id);
    if (r?.binding.provider === "nostr") return this.nostrSocial.loadContact({ linkId: params.linkId, subject: r.verified.subject, what: "profile" });
    return this.identities.lookupDisplay(params);
  }

  loadPublicProfile(params: { provider: string; subject: string; force?: boolean }): Promise<void> {
    return this.publicProfiles.request({ provider: String(params.provider), subject: String(params.subject), force: params.force === true });
  }

  loadPublicPosts(params: { provider: string; subject: string; more?: boolean; force?: boolean }): Promise<PublicPostsView | null> {
    return this.publicActivity.loadPosts({ provider: String(params.provider), subject: String(params.subject), more: params.more === true, force: params.force === true });
  }

  loadPublicGraph(params: { provider: string; subject: string; force?: boolean }): Promise<PublicGraphView | null> {
    return this.publicActivity.loadGraph({ provider: String(params.provider), subject: String(params.subject), force: params.force === true });
  }

  loadPublicPostImage(params: { provider: string; subject: string; postId: string; index: number }): Promise<PublicPostImageView> {
    return this.publicActivity.loadImage({ provider: String(params.provider), subject: String(params.subject), postId: String(params.postId), index: Number(params.index) });
  }

  nostrLoadContact(params: { linkId: string; subject: string; what: "profile" | "follows" | "notes"; more?: boolean }): Promise<void> { return this.nostrSocial.loadContact(params); }

  nostrForgetContact(params: { linkId: string; subject: string }): Promise<void> { return this.nostrSocial.forgetContact(params); }

  nostrLoadOwn(params: { subject: string }): Promise<void> { return this.nostrSocial.loadOwn(params); }

  nostrOwnFollows(params: { subject: string }): string[] { return this.nostrSocial.ownFollowList({ subject: String(params?.subject) }); }

  nostrContactNotes(params: { linkId: string; subject: string }): NostrNoteView[] { return this.nostrSocial.contactNotes({ linkId: String(params?.linkId), subject: String(params?.subject) }); }

  nostrLookup(params: NostrLookupRequest): Promise<NostrLookupResult> { return this.nostrSocial.lookup(params); }

  nostrDraft(params: NostrDraftRequest): Promise<NostrDraft> { return this.nostrSocial.draft(params); }

  nostrPublish(params: { draftId: string; event: unknown }): Promise<NostrPublishResult> { return this.nostrSocial.publish(params); }

  async loadAndStart(): Promise<void> {
    await this.identities.load();
    this.identities.start();
    await this.did.load();
    setOwnDidSource(() => this.did.id);
    setPkarrRelaySource(() => this.node.settings.relays);
    this.did.start();
    await this.contactLinks.load();
    this.contactLinks.start();
    await this.contactAsks.load();
    this.contactAsks.start();
    await this.nostrSocial.load();
    await this.publicProfiles.load();
  }

  /**
   * The public profiles and their posts drop what belongs to identities no longer eligible: each goes over every chat's
   * proofs, so it runs once the identity changes of the moment are in, not after each. A removal withdraws its proof
   * from every chat it was shared in, one write each: every chat was read twice per chat (7 s at 2,000 chats).
   */
  private pruneTimer: ReturnType<typeof setTimeout> | undefined;
  private pruneSoon(): void {
    this.pruneTimer ??= setTimeout(() => {
      this.pruneTimer = undefined;
      void this.publicProfiles.prune().catch(() => {});
      this.publicActivity.prune();
    }, 50);
  }

  stop(): Promise<void> {
    clearTimeout(this.pruneTimer);
    this.pruneTimer = undefined;
    this.identities.stop();
    const didClosed = this.did.close();
    this.contactLinks.stop();
    this.contactAsks.stop();
    this.nostrSocial.stop();
    this.publicProfiles.stop();
    this.publicActivity.clear();
    return didClosed;
  }

  withdrawAll(): Promise<unknown>[] {
    return [this.did.deactivate(), this.contactLinks.withdraw(), this.identities.revokeAll()];
  }
}
