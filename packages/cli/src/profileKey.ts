import { closeSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { ProfileKeyRecord } from "@ghostly/browser/shared/profileKey";
import { CliError, localFileError, secretFileError } from "./errors";
import { DEFAULT_PROFILE } from "./profiles";

/**
 * An encrypted profile on the CLI (WISP 04, Encrypted profile, Headless clients): the wrapped data key in
 * `<profile>/profile-key.json` (0600), opened with the profile's passphrase before the engine starts. The passphrase
 * comes from `--passphrase-file` (a path, or `/dev/fd/<n>`), else GHOSTLY_PROFILE_PASSPHRASE, else a prompt when stdin
 * is a terminal; never the command line. A profile without the file works as it always did.
 */
export const PROFILE_KEY = "profile-key.json";
export const PASSPHRASE_ENV = "GHOSTLY_PROFILE_PASSPHRASE";
/** `profile passphrase`'s new one, when it is not typed. */
export const NEW_PASSPHRASE_ENV = "GHOSTLY_PROFILE_NEW_PASSPHRASE";
/** Wrong passphrases in a row, kept beside the record: after FREE_ATTEMPTS, a wait that doubles from 1 s to 5 min. */
const ATTEMPTS = "profile-key.attempts";
const FREE_ATTEMPTS = 3;
const MAX_DELAY_MS = 5 * 60_000;
/** Tries a terminal gets before the command gives up. */
const PROMPTS = 3;
const WRONG = "Wrong passphrase";

/** The id the record is bound to: the profile's name, empty for the default profile, as on the other clients. */
export const profileKeyId = (profile: string): string => (profile === DEFAULT_PROFILE ? "" : profile);

/** The profile's wrapped key record, or null when the profile is not encrypted. */
export function readProfileKey(dir: string): ProfileKeyRecord | null {
  let text: string;
  try { text = readFileSync(join(dir, PROFILE_KEY), "utf8"); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw localFileError(error, join(dir, PROFILE_KEY)) ?? error;
  }
  try { return JSON.parse(text) as ProfileKeyRecord; } catch {
    throw new CliError("refused", "This profile's key file is damaged and cannot be read");
  }
}

/** Replaces the record in one write: a new file (0600), synced, renamed over the old one. */
export function writeProfileKey(dir: string, record: ProfileKeyRecord): void {
  const file = join(dir, PROFILE_KEY), next = `${file}.next`;
  rmSync(next, { force: true });
  const fd = openSync(next, "wx", 0o600);
  try { writeSync(fd, JSON.stringify(record) + "\n"); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(next, file);
  const folder = openSync(dir, "r");
  try { fsyncSync(folder); } catch { /* a file system that does not sync folders */ } finally { closeSync(folder); }
}

export interface PassphraseSource {
  /** `--passphrase-file`'s value, if given. */
  file?: unknown;
  /** What the command calls the file, as an error names it. */
  flag?: string;
  /** The environment variable it may come from. */
  env: string;
  /** The variable's value when the command read (and removed) it already, as `listen` does at its start. */
  given?: string;
  /** What a prompt says, and what the usage error names when there is no way to ask. */
  prompt: string;
  missing: string;
  /** A new passphrase is typed twice. */
  confirm?: boolean;
}

/** The I/O a prompt uses: the terminal, or a test's. */
export interface Terminal {
  isTTY: boolean;
  read(prompt: string): Promise<string>;
}

/** Whether `source` reads from the terminal (no file, nothing in the environment). */
const typedFrom = (source: PassphraseSource, terminal: Terminal): boolean =>
  typeof source.file !== "string" && !source.given && !process.env[source.env] && terminal.isTTY;

/** One passphrase, from the first of: the file, the environment, the terminal. Never from argv. */
export async function readPassphrase(source: PassphraseSource, terminal: Terminal = processTerminal()): Promise<string> {
  if (typeof source.file === "string") {
    const flag = source.flag ?? "--passphrase-file";
    let value: string;
    try { value = readFileSync(source.file, "utf8").replace(/\r?\n$/, ""); } catch (error) { throw secretFileError(error, source.file, flag, "the passphrase") ?? error; }
    if (!value) throw new CliError("bad_request", `${flag} names an empty file: it holds the profile's passphrase`);
    return value;
  }
  const value = source.given || process.env[source.env];
  if (value) return value;
  if (!terminal.isTTY) throw new CliError("usage", source.missing);
  const typed = await terminal.read(source.prompt);
  if (source.confirm && (await terminal.read("Type it again: ")) !== typed) throw new CliError("bad_request", "The two passphrases differ");
  if (!typed) throw new CliError("usage", source.missing);
  return typed;
}

interface Attempts { failures: number; retryAt: number }

function attempts(dir: string): Attempts {
  try {
    const parsed = JSON.parse(readFileSync(join(dir, ATTEMPTS), "utf8")) as Partial<Attempts>;
    return { failures: Number(parsed.failures) || 0, retryAt: Number(parsed.retryAt) || 0 };
  } catch { return { failures: 0, retryAt: 0 }; }
}

/**
 * One try at the profile's passphrase, paced as the lock screen's are: three wrong ones are free, then each waits twice
 * as long as the last (1 s up to 5 min), across commands. It slows a person at the device, not a reader of the folder.
 * `open` fails with "Wrong passphrase" (a `CliError` or an `Error`) for a wrong one; any other failure is passed on,
 * `refused` when it is not a `CliError` already.
 */
export async function tryProfileKey<T>(dir: string, open: () => Promise<T>): Promise<T> {
  const before = attempts(dir), now = Date.now();
  if (before.retryAt > now) throw new CliError("refused", `${WRONG}. Try again in ${Math.ceil((before.retryAt - now) / 1000)} s`);
  let opened: T;
  try { opened = await open(); } catch (error) {
    if (!(error instanceof Error) || error.message !== WRONG) throw error instanceof CliError ? error : new CliError("refused", error instanceof Error ? error.message : String(error));
    const failures = before.failures + 1;
    const retryAt = failures < FREE_ATTEMPTS ? 0 : Date.now() + Math.min(MAX_DELAY_MS, 1000 * 2 ** (failures - FREE_ATTEMPTS));
    try { writeSmall(join(dir, ATTEMPTS), JSON.stringify({ failures, retryAt })); } catch { /* a read-only folder: no pace */ }
    throw new CliError("refused", WRONG);
  }
  if (before.failures) rmSync(join(dir, ATTEMPTS), { force: true });
  return opened;
}

function writeSmall(file: string, text: string): void {
  const fd = openSync(file, "w", 0o600);
  try { writeSync(fd, text); } finally { closeSync(fd); }
}

/** Where an encrypted profile's passphrase comes from, as the usage error says it. */
export function profileSource(profile: string, file?: unknown, given?: string): PassphraseSource {
  return {
    file, given, env: PASSPHRASE_ENV, prompt: `Passphrase of profile ${profile}: `,
    missing: `Profile ${profile} is encrypted: its passphrase comes from --passphrase-file, ${PASSPHRASE_ENV} or a terminal`,
  };
}

/**
 * The start gate: the profile's 32-byte data key, unwrapped with its passphrase before anything of the engine runs
 * (handed to the runtime as `storageKey`; the caller zeroes it once the store is open). Null for a profile that is not
 * encrypted. `given`: GHOSTLY_PROFILE_PASSPHRASE's value when the command took it out of the environment already. A
 * terminal gets PROMPTS tries; a file or the environment one.
 */
export function unlockProfile(dir: string, profile: string, file?: unknown, given?: string, terminal: Terminal = processTerminal()): Promise<Buffer | null> {
  return withPassphrase(dir, profile, profileSource(profile, file, given), terminal, (key) => key);
}

/**
 * The passphrase, once it opened the record: `daemon --detach` and `daemon restart` check it before they start (or
 * stop) anything, and hand it to the daemon they start. Null for a profile that is not encrypted.
 */
export function checkedPassphrase(dir: string, profile: string, file?: unknown, terminal: Terminal = processTerminal()): Promise<string | null> {
  return withPassphrase(dir, profile, profileSource(profile, file), terminal, (key, passphrase) => { key.fill(0); return passphrase; });
}

async function withPassphrase<T>(dir: string, profile: string, source: PassphraseSource, terminal: Terminal, take: (key: Buffer, passphrase: string) => T): Promise<T | null> {
  const record = readProfileKey(dir);
  if (!record) return null;
  const { unwrapProfileKeyRecord } = await import("./runtime/profileMessageStore");
  for (let left = typedFrom(source, terminal) ? PROMPTS : 1; ; left--) {
    const passphrase = await readPassphrase(source, terminal);
    try {
      const key = await tryProfileKey(dir, async () => unwrapProfileKeyRecord(record, passphrase, profileKeyId(profile)));
      return take(key, passphrase);
    } catch (error) {
      if (left <= 1 || !(error instanceof CliError) || error.message !== WRONG) throw error;
      process.stderr.write(`ghostly: ${WRONG}\n`);
    }
  }
}

/**
 * `profile passphrase`: the same data key under a new passphrase, the record replaced in one write. Nothing else in
 * the profile is read or written, so it works while a daemon runs the profile.
 */
export async function changeProfilePassphrase(dir: string, profile: string, file: unknown, newFile: unknown, terminal: Terminal = processTerminal()): Promise<void> {
  const record = readProfileKey(dir);
  if (!record) throw new CliError("refused", `Profile ${profile} is not encrypted`);
  const { rewrapProfileKey } = await import("@ghostly/browser/shared/profileKey");
  const current = await readPassphrase({ ...profileSource(profile, file), prompt: `Current passphrase of profile ${profile}: ` }, terminal);
  const next = await readPassphrase({
    file: newFile, flag: "--new-passphrase-file", env: NEW_PASSPHRASE_ENV, prompt: "New passphrase (at least 12 characters): ", confirm: true,
    missing: `The new passphrase comes from --new-passphrase-file, ${NEW_PASSPHRASE_ENV} or a terminal`,
  }, terminal);
  if ([...next].length < 12) throw new CliError("bad_request", "Use at least 12 characters for the profile passphrase");
  writeProfileKey(dir, await tryProfileKey(dir, () => rewrapProfileKey(record, current, next, profileKeyId(profile))));
}

/** The process's terminal: stdin in raw mode, nothing echoed, the prompt on stderr. Ctrl-C leaves as an interrupt. */
export function processTerminal(): Terminal {
  const input = process.stdin;
  return {
    isTTY: input.isTTY === true && typeof input.setRawMode === "function",
    read: (prompt) => new Promise((resolve, reject) => {
      process.stderr.write(prompt);
      let typed = "";
      const done = (error?: CliError) => {
        input.off("data", onData);
        input.setRawMode(false);
        input.pause();
        process.stderr.write("\n");
        if (error) reject(error); else resolve(typed);
      };
      const onData = (chunk: Buffer) => {
        for (const char of chunk.toString("utf8")) {
          if (char === "\r" || char === "\n") return done();
          if (char === "\u0003") return done(new CliError("interrupted", "Stopped (Ctrl-C) before the passphrase was given"));
          if (char === "\u0004" && !typed) return done();
          if (char === "\u007f" || char === "\b") typed = typed.slice(0, -1);
          else if (char >= " ") typed += char;
        }
      };
      input.setRawMode(true);
      input.resume();
      input.on("data", onData);
    }),
  };
}
