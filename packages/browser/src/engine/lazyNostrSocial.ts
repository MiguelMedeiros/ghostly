import { STORES, store, wrap } from "../shared/idb";
import { DEFAULT_NOSTR_RELAYS, normalizeNostrRelays } from "../nostr/relays";
import type { NostrContactView, NostrDraft, NostrDraftRequest, NostrLookupRequest, NostrLookupResult, NostrNoteView, NostrPublishResult, NostrSocialSettings, NostrSocialState } from "../nostr/types";
import type { NostrSocial, NostrSocialHost } from "./nostrSocial";

const OWN_KEY = "nostrSocial";

/** The settings with defaults filled in and the relay list validated; a broken stored list falls back to the defaults. */
export function effectiveNostrSettings(s: NostrSocialSettings | undefined): NostrSocialSettings {
  let relays: string[];
  try { relays = normalizeNostrRelays(s?.relays ?? DEFAULT_NOSTR_RELAYS); } catch { relays = [...DEFAULT_NOSTR_RELAYS]; }
  return { relays, autoLoadProfiles: s?.autoLoadProfiles === true, publish: s?.publish === true };
}

/**
 * Lazy wrapper around `NostrSocial`: keeps the Nostr social layer (`nostrSocial.ts`, `nostr/relay.ts`,
 * `profiles/public.ts`, and `nostr-tools/pure`) out of the web app's first load until the profile has
 * cached Nostr social state, a Nostr identity proof, or invokes a Nostr social action.
 */
export function lazyNostrSocial(host: NostrSocialHost) {
  let instance: NostrSocial | undefined;
  let loading: Promise<NostrSocial> | undefined;
  let loaded = false;

  const ensure = (): Promise<NostrSocial> => {
    if (instance) return Promise.resolve(instance);
    return loading ??= import("./nostrSocial").then(async ({ NostrSocial }) => {
      const made = new NostrSocial(host);
      if (loaded) await made.load();
      instance = made;
      host.emit();
      return made;
    }, (error: unknown) => {
      loading = undefined;
      throw error;
    });
  };

  const hasSavedState = async (): Promise<boolean> => {
    if (host.ownSubjects().length > 0) return true;
    for (const id of host.linkIds()) {
      if (host.contactSubjects(id).length > 0) return true;
      const cache = host.readContacts(id);
      if (cache && Object.keys(cache).length > 0) return true;
    }
    const settings = await store(STORES.settings, "readonly");
    const saved = await wrap<Record<string, unknown> | undefined>(settings.get(OWN_KEY));
    return !!saved && Object.keys(saved).length > 0;
  };

  return {
    async load(): Promise<void> {
      loaded = true;
      if (instance) { await instance.load(); return; }
      if (loading || await hasSavedState()) await ensure();
    },
    state(): NostrSocialState {
      if (instance) return instance.state();
      if (host.ownSubjects().length > 0) void ensure().catch(() => {});
      return { settings: effectiveNostrSettings(host.settings()), own: [] };
    },
    ownFollows(): string[] {
      return instance ? instance.ownFollows() : [];
    },
    ownFollowList(params: { subject: string }): string[] {
      return instance ? instance.ownFollowList(params) : [];
    },
    hides(note: { id: string; text: string; mentions: string[] }, author: string): boolean {
      return instance ? instance.hides(note, author) : false;
    },
    linkView(linkId: string): NostrContactView[] | undefined {
      if (instance) return instance.linkView(linkId);
      if (host.contactSubjects(linkId).length > 0) void ensure().catch(() => {});
      return undefined;
    },
    contactNotes(params: { linkId: string; subject: string }): NostrNoteView[] {
      return instance ? instance.contactNotes(params) : [];
    },
    async loadContact(params: { linkId: string; subject: string; what: "profile" | "follows" | "notes"; more?: boolean }): Promise<void> {
      return (await ensure()).loadContact(params);
    },
    async lookup(request: NostrLookupRequest): Promise<NostrLookupResult> {
      return (await ensure()).lookup(request);
    },
    async forgetContact(params: { linkId: string; subject: string }): Promise<void> {
      if (!instance && !loading) {
        const cache = host.readContacts(params.linkId);
        if (!cache || !Object.keys(cache).length) return;
      }
      return (await ensure()).forgetContact(params);
    },
    async ledgerChanged(linkId: string): Promise<void> {
      if (!instance && !loading) {
        const hasOwn = host.ownSubjects().length > 0;
        const hasContact = host.contactSubjects(linkId).length > 0;
        const cache = host.readContacts(linkId);
        const hasCache = !!cache && Object.keys(cache).length > 0;
        if (!hasOwn && !hasContact && !hasCache) return;
      }
      return (await ensure()).ledgerChanged(linkId);
    },
    async loadOwn(params: { subject: string }): Promise<void> {
      return (await ensure()).loadOwn(params);
    },
    async draft(request: NostrDraftRequest): Promise<NostrDraft> {
      return (await ensure()).draft(request);
    },
    async publish(params: { draftId: string; event: unknown }): Promise<NostrPublishResult> {
      return (await ensure()).publish(params);
    },
    forgetLink(linkId: string): void {
      instance?.forgetLink(linkId);
    },
    stop(): void {
      instance?.stop();
    },
  };
}
