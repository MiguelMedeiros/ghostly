/**
 * Maps an OIDC proof's `iss` string to its provider id for icon rendering without pulling the full
 * OIDC provider configuration table (`./providers`) into the web app's first-load chunk.
 */
export type OidcProviderId = 'google' | 'microsoft' | 'apple' | 'gitlab' | 'twitch' | 'test';

export const TEST_ISSUER = /^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)*\.test$/;

const ISSUER_IDS: Readonly<Record<string, Exclude<OidcProviderId, 'test'>>> = {
  'https://accounts.google.com': 'google',
  'https://login.microsoftonline.com/{tenantid}/v2.0': 'microsoft',
  'https://appleid.apple.com': 'apple',
  'https://gitlab.com': 'gitlab',
  'https://id.twitch.tv/oauth2': 'twitch',
};

export function configuredTestIssuer(): string | undefined {
  try {
    const value = import.meta.env?.VITE_OIDC_TEST_ISSUER as string | undefined;
    return value && TEST_ISSUER.test(value) ? value : undefined;
  } catch { return undefined; }
}

/** The provider id a proof's subject (an issuer, as `OidcProvider.issuer` spells it) names. */
export function oidcProviderIdForIssuer(issuer: string, testIssuer = configuredTestIssuer()): OidcProviderId | undefined {
  if (Object.prototype.hasOwnProperty.call(ISSUER_IDS, issuer)) return ISSUER_IDS[issuer];
  if (testIssuer && issuer === testIssuer) return 'test';
  return undefined;
}
