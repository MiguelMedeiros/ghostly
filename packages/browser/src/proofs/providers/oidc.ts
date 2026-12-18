import { IDENTITY_CLOCK_SKEW, type IdentityStatement } from "@ghostly/core";
import { englishSay, type IdentityProofProvider, type IdentityPlatform, type RedirectSigner } from "../contract";
import { getBrowserHost, type OidcHost } from "../../host";
import { audiences, isConfigured, oidcProviders, providerForIssuer, type OidcProvider, type OidcReveal } from "../oidc/providers";
import { signInForProof } from "../oidc/flow";
import { MAX_ID_TOKEN_LENGTH, OidcTimeError, verifyIdToken } from "../oidc/verify";
import { JwksCache, sharedJwksCache } from "../oidc/jwks";
import { oidcDisplaySource } from "../displaySource";

/**
 * Identity proofs through OpenID Connect: the person signs in with a provider (Google, Microsoft,
 * Apple, GitLab, Twitch) whose ID token carries the statement id as `nonce`. The token is the evidence;
 * a contact's app checks the provider's signature against its published keys, the issuer, Ghostly's
 * client ID, the nonce and when the sign-in happened. No Ghostly server is involved, and the proof is
 * only as good as the provider's word: it is attested, not a key the person holds.
 *
 * The statement's subject is the issuer the person picked; the account comes out of `verify`.
 * Configuration and flows per provider: ../oidc/, docs/OIDC-PROVIDERS.md, docs/wisps/3xx-oidc-proofs.md.
 */
export interface OidcEvidence { token: string }

/** How long after the statement the sign-in may have happened: time to pick an account and approve. */
const SIGN_IN_WINDOW = 15 * 60;
const TOKEN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const SUB = /^[\x21-\x7e]{1,255}$/;

function currentHost(): OidcHost | undefined {
  try { return getBrowserHost().oidc; } catch { return undefined; }
}

const hostOf = (issuer: string) => { try { return new URL(issuer).host; } catch { return issuer; } };

/**
 * How far this device's clock is from the provider's, in words, when it is further than a proof's clocks may be apart:
 * `seconds` is this device's time minus the provider's (ahead when positive). Undefined within that.
 */
function clockOff(seconds: number): string | undefined {
  if (!(Math.abs(seconds) > IDENTITY_CLOCK_SKEW)) return undefined;
  const minutes = Math.round(Math.abs(seconds) / 60);
  const amount = minutes < 120 ? `${minutes} minutes` : minutes < 48 * 60 ? `${Math.round(minutes / 60)} hours` : `${Math.round(minutes / 1440)} days`;
  return `This device's clock is about ${amount} ${seconds > 0 ? "fast" : "slow"}. Set its date and time right, then sign in again.`;
}

export interface OidcIdentityOptions {
  /** The OIDC providers this build knows (tests pass configured ones). */
  providers?: () => OidcProvider[];
  /** The platform's sign-in window. */
  host?: () => OidcHost | undefined;
  /** Provider keys, cached across proofs. */
  jwks?: JwksCache;
  /** The UI-side fetch for GitLab's code exchange. */
  fetch?: typeof fetch;
}

export function createOidcIdentityProvider(options: OidcIdentityOptions = {}): IdentityProofProvider<OidcEvidence> {
  const providers = options.providers ?? (() => oidcProviders());
  const host = options.host ?? currentHost;
  const configured = () => providers().filter(p => audiences(p).length > 0);

  const signer = (id: string, label: string, description: string, reveal: OidcReveal[]): RedirectSigner<OidcEvidence> => ({
    id, kind: "redirect", label, description,
    available: () => { const h = host(); return !!h && providers().some(p => isConfigured(p, h.platform)); },
    start(statement: IdentityStatement, ctx) {
      // Before any await: the popup and the extension's permission prompt need the click's user activation.
      const h = host();
      const opening = h?.open();
      return (async () => {
        if (!h || !opening) throw new Error("Signing in with a provider is not available here.");
        const provider = providerForIssuer(statement.binding.subject, providers());
        if (!provider || !isConfigured(provider, h.platform)) { void opening.then(w => w.close(), () => {}); throw new Error("This provider is not set up in this Ghostly build."); }
        ctx.onProgress((ctx.say ?? englishSay)("signIn", "Sign in with {{provider}} in the window that opened.", { provider: provider.name }));
        const token = await signInForProof({
          provider, platform: h.platform, nonce: statement.id, window: await opening, signal: ctx.signal, fetch: options.fetch,
          // What the provider cannot put in its token is not asked for.
          reveal: reveal.filter(r => provider.reveal[r]),
        });
        return { token };
      })();
    },
  });

  return {
    id: "oidc",
    label: "Account at a provider",
    category: "provider-attested",
    summary: "Sign in with Google, Microsoft, Apple…",
    description: "Sign in with Google, Microsoft, Apple, GitLab or Twitch: the provider vouches to Ghostly, with a signed token, that the account is yours.",
    limits: "Attested by the provider, not by a key you hold: your contact trusts that company.",
    platforms: ["web", "extension", "desktop"] satisfies IdentityPlatform[],
    subject: {
      label: "Provider",
      help: "Your contact sees your account’s identifier at that provider, plus what you choose to add. GitLab also adds the groups you belong to directly; Apple never gives Ghostly your email.",
      get options() { return configured().map(p => ({ value: p.issuer, label: p.name })); },
      normalize(input: string) {
        const provider = providerForIssuer(input.trim(), configured());
        if (!provider) throw new Error("Choose a provider");
        return provider.issuer;
      },
      short: subject => providerForIssuer(subject, providers())?.name ?? hostOf(subject),
    },
    // Providers rotate their signing keys within weeks (Google about every two); a contact can only
    // check a token while its key is still published, so a proof is short-lived.
    validity: { defaultDays: 7, maxDays: 14 },
    privacy: "Your contact’s app downloads the provider’s public keys (for example from www.googleapis.com), so the provider sees that some app checked a sign-in, not whose. Your contact sees the account identifier and what you chose to share.",
    signers: [
      signer("oidc-account", "Sign in: share the account only", "The token carries the provider’s identifier for your account, nothing else.", []),
      signer("oidc-email", "Sign in: share the account and email", "Adds your email address, where the provider offers it.", ["email"]),
      signer("oidc-profile", "Sign in: share the account, email and name", "Adds your email address and name or username, where the provider offers them.", ["email", "profile"]),
    ],
    parseEvidence(raw) {
      const e = raw as OidcEvidence;
      if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).join(",") !== "token" ||
          typeof e.token !== "string" || e.token.length > MAX_ID_TOKEN_LENGTH || !TOKEN.test(e.token)) throw new Error("Invalid sign-in token");
      return { token: e.token };
    },
    async verify(statement, { token }, ctx) {
      const provider = providerForIssuer(statement.binding.subject, providers());
      if (!provider) throw new Error("This app does not know this provider");
      const id = await verifyIdToken(token, {
        provider, nonce: statement.id, now: ctx.now, jwks: options.jwks ?? sharedJwksCache,
        fetch: async (url, { maxBytes }) => { const r = await ctx.fetch(url, { maxBytes, signal: ctx.signal }); return { status: r.status, text: r.text }; },
        issuedWithin: [statement.binding.issuedAt - IDENTITY_CLOCK_SKEW, statement.binding.issuedAt + SIGN_IN_WINDOW],
      }).catch((e: unknown) => {
        // The person's own check runs right after they signed in, and the provider dated that sign-in on its own clock:
        // one refused for its time and that far from this device's clock says the clock is off, not the sign-in. The
        // windows stay as they are; only the words change. A contact's check compares two other clocks: words as before.
        const off = ctx.own && e instanceof OidcTimeError ? clockOff(ctx.now - e.issuedAt) : undefined;
        throw off ? new Error(off) : e;
      });
      if (!SUB.test(id.subject)) throw new Error("The provider’s account identifier cannot be shown");
      const attester = hostOf(provider.issuer);
      const person = id.name ?? id.username;
      // A display name is the account's own words (its holder's, or any directory admin's): only a GitLab or Twitch
      // username, unique at the provider, is the provider's. Any other carries that caveat, never shown as checked.
      const handle = !id.name && (provider.id === "gitlab" || provider.id === "twitch");
      // Only an email the provider marks verified names the account; one it does not (Microsoft never says) is left out.
      const email = id.emailVerified ? id.email : undefined;
      const name = email ? (person && `${person} · ${email}`.length <= 64 ? `${person} · ${email}` : email) : person;
      const url = id.username && /^[A-Za-z0-9_.-]{1,64}$/.test(id.username)
        ? provider.id === "gitlab" ? `https://gitlab.com/${id.username}` : provider.id === "twitch" ? `https://www.twitch.tv/${id.username}` : undefined
        : undefined;
      return {
        // Microsoft's issuer names the account's tenant; the others are fixed.
        subject: `${provider.id === "microsoft" ? id.issuer : provider.issuer}#${id.subject}`,
        attester,
        source: `ID token signed by ${attester}`,
        // With an email, always: a recheck then replaces a display stored before (which kept the email as the name).
        ...(name || url || id.email ? { display: {
          ...(name ? { name } : {}), ...(url ? { url } : {}), fetchedAt: id.issuedAt,
          source: oidcDisplaySource(provider.name, id.email ? id.emailVerified ? "verified" : "unverified" : undefined, !!person && !handle),
        } } : {}),
      };
    },
  };
}

export const oidc = createOidcIdentityProvider();
