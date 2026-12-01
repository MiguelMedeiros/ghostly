import type { ProofAdapter, ProofRecord } from '@ghostly/core';

export interface PublicProfile {
  adapter: ProofAdapter; key: string; name?: string; avatar?: string;
  fetchedAt: number; checkedAt?: number; source: 'nostr-signed' | 'pubky-index' | 'unavailable';
  eventAt?: number; eventId?: string;
}
export type ProfileChoice = 'auto' | 'ghostly' | ProofAdapter;
export const PROFILE_TTL = 24 * 60 * 60 * 1000;
export const PROFILE_RETRY = 5 * 60 * 1000;

/** Built-in providers whose verified identities have a public profile (`PUBLIC_PROFILE_READERS` keys). */
export const PUBLIC_PROFILE_PROVIDERS: ReadonlySet<string> = new Set(["nostr", "pubky", "atproto"]);
export const hasPublicProfile = (provider: string) => PUBLIC_PROFILE_PROVIDERS.has(provider);
export function currentProfileProof(r: ProofRecord, subject?: string, audience?: string, now = Date.now()): boolean {
  return r.status === 'accepted' && r.challenge.expiresAt * 1000 > now && r.challenge.subject === subject && r.challenge.audience === audience;
}
export function selectedProfile(profiles: PublicProfile[] = [], proofs: ProofRecord[] = [], choice: ProfileChoice = 'auto', subject?: string, audience?: string, now = Date.now()): PublicProfile | undefined {
  if (choice === 'ghostly') return;
  return profiles.filter(p => (p.name || p.avatar) && (choice === 'auto' || choice === p.adapter) && proofs.some(r => r.challenge.adapter === p.adapter && r.challenge.externalKey === p.key && currentProfileProof(r, subject, audience, now)))
    .sort((a,b) => a.adapter.localeCompare(b.adapter))[0];
}
