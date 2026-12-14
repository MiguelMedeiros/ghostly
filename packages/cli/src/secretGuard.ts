/**
 * The app's secret guard (apps/ui/src/lib/parse/secrets.ts), with BIP39's lists in the app's other languages loaded
 * from the start: the web app loads them as its composer opens.
 */
import "../../../apps/ui/src/lib/parse/seedLists";
import { findSecret, type SecretFinding } from "../../../apps/ui/src/lib/parse/secrets";
import { LIMITS } from "@ghostly/core";
import { CliError } from "./errors";

export { findSecret };

/**
 * The most a text the guard reads may carry: 16 KiB of UTF-8, trimmed, a message's bound. Nothing else the engine sends
 * is longer (a memo goes as its first 140 characters, a note at most 4,000, a name or a status far less), and the guard
 * reads up to ~0.3 µs a character: a 5 MB memo held the daemon 2.9 s. A longer one is refused with its size, unread.
 */
export function checkGuardedSize(text: string, what: string): void {
  const bytes = Buffer.byteLength(text.trim());
  if (bytes > LIMITS.maxChatMessageBytes) throw new CliError("bad_request", `${what} is ${bytes} UTF-8 bytes, more than any text Ghostly sends (${LIMITS.maxChatMessageBytes}): shorten it`, { bytes, max: LIMITS.maxChatMessageBytes });
}

/** What a refusal says the text looks like. */
export function secretWords(secret: SecretFinding): string {
  if (secret.kind === "cashu") return "a Cashu token (money anyone who reads it can take)";
  if (secret.kind === "signer-link") return "a secret (a signer connection link with its secret)";
  if (secret.kind === "private-key") return "a secret (a private key file: an SSH, TLS or PGP key)";
  return secret.kind === "node-login" ? "a secret (a login to a node: a macaroon, a rune, an RPC password or cookie)" : "a secret (a seed or a private key)";
}

/**
 * The guard `send` has (docs/CLI.md § Safety), for any other text a command sends off the device (a group's name, the
 * name contacts see, a file's name, a revocation's reason): one that looks like a seed, a private key, a login to a node
 * or a Cashu token goes only with `--force`. `what` names the text ("group's name"), `verb` what `--force` does ("rename it").
 */
export function guardText(text: unknown, force: boolean, what: string, verb: string): void {
  if (force || typeof text !== "string" || !text) return;
  const secret = findSecret(text);
  if (secret) throw new CliError("confirm", `The ${what} looks like ${secretWords(secret)}; ${verb} with --force if you mean to`, { kind: secret.kind });
}
