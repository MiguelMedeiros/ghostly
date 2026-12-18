import { describe, expect, it, vi } from 'vitest';
import { IDENTITY_CLOCK_SKEW, IdentityCheckUnavailable, identityStatement, newIdentityBinding, type IdentityStatement } from '@ghostly/core';
import type { IdentityFetch, RedirectSigner, SignerContext } from '../src/proofs/contract';
import type { OidcHost } from '../src/host';
import { createOidcIdentityProvider, type OidcEvidence } from '../src/proofs/providers/oidc';
import { IDENTITY_PROVIDERS } from '../src/proofs/registry';
import { JwksCache } from '../src/proofs/oidc/jwks';
import { OIDC_PROVIDERS, testProvider, type OidcProvider } from '../src/proofs/oidc/providers';
import { verifyIdentity } from '../src/proofs/verify';
import { signToken, testKey, type TestKey } from './helpers/oidcIssuer';
import { describeIdentityProof } from './helpers/identityProofContract';
// covers: proofs.oidc, proofs.contract

// Key generation is CPU-bound; give a loaded machine room.
vi.setConfig({ testTimeout: 60_000 });

const ISSUER = 'https://oidc.ghostly.test';
const test = testProvider(ISSUER);

/** A provider's network as `ctx.fetch` sees it: its JWKS and nothing else. */
function network(provider: OidcProvider, keys: () => TestKey[]) {
  const requests: string[] = [];
  const fetch: IdentityFetch = async url => {
    requests.push(url);
    if (url !== provider.jwksUri) throw new Error(`Unexpected network access: ${url}`);
    const text = JSON.stringify({ keys: keys().map(k => k.jwk) });
    return { status: 200, contentType: 'application/json', text, bytes: new TextEncoder().encode(text) };
  };
  return { fetch, requests };
}

const token = (key: TestKey, statement: IdentityStatement, claims: Record<string, unknown> = {}, provider = test) =>
  signToken(key, { iss: provider.issuer, aud: provider.clientIds.web, sub: 'alice-0001', iat: statement.binding.issuedAt + 5, exp: statement.binding.issuedAt + 3605, nonce: statement.id, ...claims });

describeIdentityProof('OpenID Connect', async () => {
  const key = await testKey('k1', 'ES256'), impostor = await testKey('k1', 'ES256', 2048, 'impostor');
  const provider = createOidcIdentityProvider({ providers: () => [test], jwks: new JwksCache(), host: () => undefined });
  return {
    provider, subject: ISSUER, fetch: network(test, () => [key]).fetch,
    prove: async s => ({ token: await token(key, s) }),
    // Signed with a key the issuer does not publish under that kid.
    proveAsOther: async s => ({ token: await token(impostor, s) }),
  };
});

function statementFor(subject: string, now = Math.floor(Date.now() / 1000)) {
  return identityStatement(newIdentityBinding({ provider: 'oidc', subject, validitySeconds: 7 * 86400, now }).binding);
}
const ctx = (fetch: IdentityFetch, now = Math.floor(Date.now() / 1000)) => ({ now, signal: new AbortController().signal, fetch });

describe('OpenID Connect identity provider', () => {
  it('is registered, and offers only providers with a client ID', () => {
    expect(IDENTITY_PROVIDERS.map(p => p.id)).toContain('oidc');
    const unconfigured = createOidcIdentityProvider({ providers: () => Object.values(OIDC_PROVIDERS), host: () => undefined });
    expect(unconfigured.subject.options).toEqual([]);
    expect(() => unconfigured.subject.normalize('https://accounts.google.com')).toThrow(/Choose a provider/);
    const google = { ...OIDC_PROVIDERS.google, clientIds: { web: 'g' } };
    const some = createOidcIdentityProvider({ providers: () => [google, OIDC_PROVIDERS.apple], host: () => undefined });
    expect(some.subject.options).toEqual([{ value: 'https://accounts.google.com', label: 'Google' }]);
    expect(some.subject.short!('https://accounts.google.com')).toBe('Google');
    expect(some.category).toBe('provider-attested');
  });

  it('proves the account the provider signed, with who attests it and what the person chose to show', async () => {
    const key = await testKey('k1', 'ES256');
    const provider = createOidcIdentityProvider({ providers: () => [test], jwks: new JwksCache(), host: () => undefined });
    const s = statementFor(ISSUER);
    const net = network(test, () => [key]);
    const verified = await verifyIdentity([provider], s, { token: await token(key, s, { email: 'alice@example.test', email_verified: true, name: 'Alice' }) }, ctx(net.fetch));
    expect(verified).toMatchObject({
      subject: `${ISSUER}#alice-0001`, attester: 'oidc.ghostly.test', source: 'ID token signed by oidc.ghostly.test',
      display: { name: 'Alice · alice@example.test', source: 'Signed by Test issuer; email verified by Test issuer; name set on the account, not checked by Test issuer' },
    });
    const bare = await verifyIdentity([provider], s, { token: await token(key, s) }, ctx(net.fetch));
    expect(bare.display).toBeUndefined();
    const unverified = await verifyIdentity([provider], s, { token: await token(key, s, { email: 'a@example.test' }) }, ctx(net.fetch));
    expect(unverified.display?.source).toMatch(/email not verified/);
    expect(unverified.display?.name).toBeUndefined();
  });

  it('never names the account after an email the provider did not verify', async () => {
    const key = await testKey('k1', 'ES256');
    const provider = createOidcIdentityProvider({ providers: () => [test], jwks: new JwksCache(), host: () => undefined });
    const s = statementFor(ISSUER);
    const net = network(test, () => [key]);
    const check = async (claims: Record<string, unknown>) => (await verifyIdentity([provider], s, { token: await token(key, s, claims) }, ctx(net.fetch))).display;
    // Marked unverified, or not marked at all (Microsoft never sends the claim): the email is no name.
    for (const email_verified of [false, 'false', undefined]) {
      const display = await check({ email: 'ceo@bank.test', email_verified });
      expect(display?.name).toBeUndefined();
      expect(JSON.stringify(display)).not.toContain('ceo@bank.test');
      expect(display?.source).toBe('Signed by Test issuer; email not verified by Test issuer');
      // The name the provider signed is still the name, without the email beside it.
      expect((await check({ email: 'ceo@bank.test', email_verified, name: 'Bank' }))?.name).toBe('Bank');
    }
    expect((await check({ email: 'ceo@bank.test', email_verified: true }))?.name).toBe('ceo@bank.test');
    expect((await check({ email: 'ceo@bank.test', email_verified: 'true', name: 'Bank' }))?.name).toBe('Bank · ceo@bank.test');
  });

  it('is checked by a contact days later, but only for a sign-in that followed its statement', async () => {
    const key = await testKey('k1', 'ES256');
    const provider = createOidcIdentityProvider({ providers: () => [test], jwks: new JwksCache(), host: () => undefined });
    const s = statementFor(ISSUER);
    const net = network(test, () => [key]);
    const later = s.binding.issuedAt + 5 * 86400;
    await expect(verifyIdentity([provider], s, { token: await token(key, s) }, ctx(net.fetch, later))).resolves.toBeTruthy();
    // A sign-in from before the statement, or long after it, is not the one the statement asked for.
    await expect(verifyIdentity([provider], s, { token: await token(key, s, { iat: s.binding.issuedAt - 3600, exp: s.binding.issuedAt }) }, ctx(net.fetch, later))).rejects.toThrow(/another time/);
    await expect(verifyIdentity([provider], s, { token: await token(key, s, { iat: s.binding.issuedAt + 3600, exp: s.binding.issuedAt + 7200 }) }, ctx(net.fetch, later))).rejects.toThrow(/another time/);
    // Once the provider stops publishing the key, nobody can check it any more.
    const gone = network(test, () => []);
    const elsewhere = createOidcIdentityProvider({ providers: () => [test], jwks: new JwksCache(), host: () => undefined });
    await expect(verifyIdentity([elsewhere], s, { token: await token(key, s) }, ctx(gone.fetch, later))).rejects.toThrow(/does not publish the key/);
  });

  it('refused on the person’s own check because this device’s clock is off, says the clock and by how much, with the same windows', async () => {
    const key = await testKey('k1', 'ES256');
    const provider = createOidcIdentityProvider({ providers: () => [test], jwks: new JwksCache(), host: () => undefined });
    const net = network(test, () => [key]);
    const real = 1_800_000_000;
    // The device makes the statement on its clock; the person signs in 30 s later, dated on the provider's right clock.
    const own = async (offSeconds: number, opts: { madeAgo?: number; own?: boolean } = {}) => {
      const device = real + offSeconds;
      const s = statementFor(ISSUER, device - (opts.madeAgo ?? 0));
      const evidence = { token: await token(key, s, { iat: real + 30, exp: real + 3630 }) };
      const c = { ...ctx(net.fetch, device + 30), ...(opts.own === false ? {} : { own: true as const }) };
      return verifyIdentity([provider], s, evidence, c).then(() => 'saved', (e: Error) => e.message);
    };
    const words = (amount: string, way: 'fast' | 'slow') => `This device's clock is about ${amount} ${way}. Set its date and time right, then sign in again.`;
    // Within the 5 minutes a proof's clocks may be apart, either way: saved, as before.
    expect(await own(0)).toBe('saved');
    expect(await own(4 * 60)).toBe('saved');
    expect(await own(-4 * 60)).toBe('saved');
    // Ahead (the sign-in reads as from before the statement) and behind (not valid yet): the clock, which way, how far.
    expect(await own(6 * 60)).toBe(words('6 minutes', 'fast'));
    expect(await own(30 * 60)).toBe(words('30 minutes', 'fast'));
    expect(await own(3 * 3600)).toBe(words('3 hours', 'fast'));
    expect(await own(3 * 86400)).toBe(words('3 days', 'fast'));
    expect(await own(-10 * 60)).toBe(words('10 minutes', 'slow'));
    expect(await own(-60 * 60)).toBe(words('60 minutes', 'slow'));
    expect(await own(-5 * 86400)).toBe(words('5 days', 'slow'));
    // The windows did not move: a clock just past them is still refused, just inside them still saved.
    expect(await own(IDENTITY_CLOCK_SKEW + 31)).toBe(words('6 minutes', 'fast'));
    expect(await own(-(IDENTITY_CLOCK_SKEW + 31))).toBe(words('6 minutes', 'slow'));
    expect(await own(IDENTITY_CLOCK_SKEW + 29)).toBe('saved');
    // A right clock with a sign-in that really came at another time (a statement made 20 minutes before): as before.
    expect(await own(0, { madeAgo: 20 * 60 })).toBe('The sign-in does not belong to this proof: it happened at another time');
    // A contact's check compares the signer's clocks, not this device's: its words do not change.
    expect(await own(6 * 60, { own: false })).toBe('The sign-in does not belong to this proof: it happened at another time');
    expect(await own(-10 * 60, { own: false })).toBe('Token is not valid yet');
  });

  it('could not run, rather than failed, while the provider keys cannot be fetched', async () => {
    const key = await testKey('k1', 'ES256');
    const s = statementFor(ISSUER);
    const evidence = { token: await token(key, s) };
    const answer = (status: number, text = ''): IdentityFetch => async () => ({ status, contentType: 'application/json', text, bytes: new TextEncoder().encode(text) });
    const outages: IdentityFetch[] = [
      async () => { throw new TypeError('fetch failed'); },
      async () => { throw new DOMException('The operation timed out.', 'TimeoutError'); },
      answer(503), answer(500), answer(429), answer(404), answer(200, '<html>'),
    ];
    for (const fetch of outages) {
      // A fresh cache each time: one per contact's app.
      const provider = createOidcIdentityProvider({ providers: () => [test], jwks: new JwksCache(), host: () => undefined });
      const failure = await verifyIdentity([provider], s, evidence, ctx(fetch)).catch((e: unknown) => e);
      expect(failure).toBeInstanceOf(IdentityCheckUnavailable);
    }
    // A key set it did read, without the key that signed the token, is still a failed proof.
    const provider = createOidcIdentityProvider({ providers: () => [test], jwks: new JwksCache(), host: () => undefined });
    const missing = await verifyIdentity([provider], s, evidence, ctx(answer(200, '{"keys":[]}'))).catch((e: unknown) => e);
    expect(missing).not.toBeInstanceOf(IdentityCheckUnavailable);
    expect(String(missing)).toMatch(/does not publish the key/);
  });

  it('refuses a token from another issuer, or for another subject, and account IDs it cannot show', async () => {
    const key = await testKey('k1', 'ES256');
    const provider = createOidcIdentityProvider({ providers: () => [test, { ...OIDC_PROVIDERS.google, clientIds: { web: 'g' } }], jwks: new JwksCache(), host: () => undefined });
    const s = statementFor(ISSUER);
    const net = network(test, () => [key]);
    await expect(verifyIdentity([provider], s, { token: await token(key, s, { iss: 'https://accounts.google.com' }) }, ctx(net.fetch))).rejects.toThrow(/not issued by Test issuer/);
    await expect(verifyIdentity([provider], statementFor('https://unknown.example'), { token: await token(key, s) }, ctx(net.fetch))).rejects.toThrow(/does not know this provider/);
    await expect(verifyIdentity([provider], s, { token: await token(key, s, { sub: 'has space' }) }, ctx(net.fetch))).rejects.toThrow(/cannot be shown/);
    for (const raw of [{ token: 'a.b' }, { token: 'x'.repeat(7000) }, { token: 'a.b.c', access_token: 'at' }])
      await expect(verifyIdentity([provider], s, raw, ctx(net.fetch))).rejects.toThrow();
  });

  it('names a Microsoft account with its tenant', async () => {
    const key = await testKey('k1');
    const microsoft = { ...OIDC_PROVIDERS.microsoft, clientIds: { web: '11111111-2222-3333-4444-555555555555' } };
    const provider = createOidcIdentityProvider({ providers: () => [microsoft], jwks: new JwksCache(), host: () => undefined });
    const s = statementFor(microsoft.issuer);
    const tid = '9188040d-6c67-4c5b-b112-36a304b66dad';
    const verified = await verifyIdentity([provider], s, { token: await token(key, s, { iss: `https://login.microsoftonline.com/${tid}/v2.0`, tid }, microsoft) }, ctx(network(microsoft, () => [key]).fetch));
    expect(verified).toMatchObject({ subject: `https://login.microsoftonline.com/${tid}/v2.0#alice-0001`, attester: 'login.microsoftonline.com' });
  });

  it('says a name the account set for itself is not the provider’s word', async () => {
    const key = await testKey('k1');
    const microsoft = { ...OIDC_PROVIDERS.microsoft, clientIds: { web: '11111111-2222-3333-4444-555555555555' } };
    const tid = '9188040d-6c67-4c5b-b112-36a304b66dad';
    const s = statementFor(microsoft.issuer);
    const signIn = async (p: typeof microsoft, claims: Record<string, unknown>) => (await verifyIdentity([createOidcIdentityProvider({ providers: () => [p], jwks: new JwksCache(), host: () => undefined })], s,
      { token: await token(key, s, claims, p) }, ctx(network(p, () => [key]).fetch))).display;
    // Any tenant's admin picks a user's name, and Microsoft never marks an email verified: the name stands alone.
    const ms = await signIn(microsoft, { iss: `https://login.microsoftonline.com/${tid}/v2.0`, tid, name: 'Satya Nadella' });
    expect(ms).toMatchObject({ name: 'Satya Nadella', source: 'Signed by Microsoft; name set on the account, not checked by Microsoft' });
    const upn = await signIn(microsoft, { iss: `https://login.microsoftonline.com/${tid}/v2.0`, tid, preferred_username: 'ceo@bank.test', email: 'ceo@bank.test' });
    expect(upn).toMatchObject({ name: 'ceo@bank.test', source: 'Signed by Microsoft; email not verified by Microsoft; name set on the account, not checked by Microsoft' });
    // A username unique at GitLab is GitLab's own; the display name beside it is not.
    const gitlab = { ...OIDC_PROVIDERS.gitlab, clientIds: { web: 'gitlab-client' } };
    const s2 = statementFor(gitlab.issuer);
    const atGitlab = async (claims: Record<string, unknown>) => (await verifyIdentity([createOidcIdentityProvider({ providers: () => [gitlab], jwks: new JwksCache(), host: () => undefined })], s2,
      { token: await token(key, s2, claims, gitlab) }, ctx(network(gitlab, () => [key]).fetch))).display;
    expect(await atGitlab({ nickname: 'alice' })).toMatchObject({ name: 'alice', source: 'Signed by GitLab' });
    expect((await atGitlab({ nickname: 'alice', name: 'Satya Nadella' }))?.source).toBe('Signed by GitLab; name set on the account, not checked by GitLab');
  });

  it('signs in through the platform window with the statement id as nonce, asking only for what the provider can give', async () => {
    const key = await testKey('k1', 'ES256');
    const apple = { ...OIDC_PROVIDERS.apple, clientIds: { web: 'tools.ghostly.signin' } };
    const opened: URL[] = [];
    const close = vi.fn();
    const host: OidcHost = {
      platform: 'web',
      open: vi.fn(async () => ({
        redirectUri: 'https://app.ghostly.tools/oidc-callback.html', close,
        async authorize(url: string) {
          const u = new URL(url); opened.push(u);
          const iss = u.origin === 'https://appleid.apple.com' ? apple.issuer : ISSUER;
          const t = await signToken(key, { iss, aud: u.searchParams.get('client_id'), sub: 'alice', iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 600, nonce: u.searchParams.get('nonce') });
          return `https://app.ghostly.tools/oidc-callback.html#id_token=${t}&state=${u.searchParams.get('state')}`;
        },
      })),
    };
    const provider = createOidcIdentityProvider({ providers: () => [test, apple], jwks: new JwksCache(), host: () => host });
    const signer = (id: string) => provider.signers.find(s => s.id === id) as RedirectSigner<OidcEvidence>;
    const signerCtx: SignerContext = { values: {}, signal: new AbortController().signal, onAuthUrl: vi.fn(), onProgress: vi.fn() };
    expect(provider.signers.map(s => s.id)).toEqual(['oidc-account', 'oidc-email', 'oidc-profile']);
    expect(signer('oidc-email').available!()).toBe(true);

    const s = statementFor(ISSUER);
    const evidence = await signer('oidc-profile').start(s, signerCtx);
    expect(opened[0].searchParams.get('nonce')).toBe(s.id);
    expect(opened[0].searchParams.get('scope')).toBe('openid email profile');
    expect(close).toHaveBeenCalledOnce();
    await expect(verifyIdentity([provider], s, JSON.parse(JSON.stringify(evidence)), ctx(network(test, () => [key]).fetch))).resolves.toMatchObject({ subject: `${ISSUER}#alice` });

    // Apple can only answer without scopes: the email the person asked for is not requested.
    await signer('oidc-email').start(statementFor(apple.issuer), signerCtx);
    expect(opened[1].searchParams.get('scope')).toBeNull();

    // The window opens before anything is awaited (the click's user activation).
    const sync = vi.fn(async () => { throw new Error('closed'); });
    const early = createOidcIdentityProvider({ providers: () => [test], host: () => ({ platform: 'web', open: sync }) });
    const pending = (early.signers[0] as RedirectSigner<OidcEvidence>).start(s, signerCtx);
    expect(sync).toHaveBeenCalledOnce();
    await expect(pending).rejects.toThrow();
  });

  it('is not offered where there is no sign-in window or nothing is configured', () => {
    const none = createOidcIdentityProvider({ providers: () => [test], host: () => undefined });
    expect(none.signers.every(s => !s.available!())).toBe(true);
    const unconfigured = createOidcIdentityProvider({ providers: () => Object.values(OIDC_PROVIDERS), host: () => ({ platform: 'web', open: vi.fn() }) });
    expect(unconfigured.signers.every(s => !s.available!())).toBe(true);
  });
});
