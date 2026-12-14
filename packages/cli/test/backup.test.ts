import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deserialize, serialize } from "node:v8";
import { expect, it, vi } from "vitest";
import { seal } from "@ghostly/browser/backup/envelope";
import { createIdentity } from "@ghostly/core";
import type { ApiContext } from "../src/apiKit";
import { holdOf, resumeHolds } from "../src/holds";
import { openPersistentIndexedDb } from "../src/runtime/storage";
import { BIN, error, ghostly, home, ok, testEnv } from "./support/cli";
import { chatViewOf } from "./support/chatView";
// covers: headless.backup, backup.light

const PASS = { GHOSTLY_BACKUP_PASSPHRASE: "correct horse battery staple" };
/** Nothing of the environment's passphrase, whatever the shell running the tests holds. */
const NO_PASS = { GHOSTLY_BACKUP_PASSPHRASE: "" };
const header = (file: string) => { const bytes = readFileSync(file); return JSON.parse(bytes.subarray(0, bytes.indexOf(10)).toString("utf8")) as Record<string, unknown>; };
const pattern = (length: number, seed: number) => { const out = Buffer.alloc(length); for (let i = 0; i < length; i++) out[i] = (i * 31 + seed * 17 + (i >> 8)) & 255; return out; };

it("backs a profile up under a passphrase and restores it into a new one, never over an existing one", async () => {
  const dir = home("backup");
  ok(await ghostly(["--home", dir, "profile", "set", "--name", "Backup bot"]));
  const file = join(dir, "bot.ghostly-backup");
  error(await ghostly(["--home", dir, "profile", "backup", "--out", file], { env: { GHOSTLY_BACKUP_PASSPHRASE: "short" } }), "bad_request", 1);
  expect(readdirSync(dir).filter((name) => name.includes("ghostly-backup")), "a refused backup leaves no file, whole or partial").toEqual([]);
  const made = ok(await ghostly(["--home", dir, "profile", "backup", "--out", file], { env: PASS }));
  expect(made).toMatchObject({ path: file, protection: "passphrase", bytes: statSync(file).size });
  expect(header(file)).toMatchObject({ format: "ghostly-backup", version: 2, protection: "passphrase", kdf: { name: "PBKDF2-SHA256", iterations: 600_000 }, cipher: { name: "AES-256-GCM" } });
  expect(readFileSync(file, "latin1")).not.toContain("Backup bot");
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(readdirSync(dir).filter((name) => name.includes(".partial")), "the file being written took its name only when whole").toEqual([]);
  // A file there already: refused (exit 1), as a restore into a profile that exists. Not `confirm` (exit 5, "needs
  // --force"): backup takes no --force.
  expect(error(await ghostly(["--home", dir, "profile", "backup", "--out", file], { env: PASS }), "refused", 1).message).toBe(`${file} exists: choose another name`);

  const wrong = join(dir, "wrong");
  writeFileSync(wrong, "not the passphrase\n");
  error(await ghostly(["--home", dir, "profile", "restore", file, "copy", "--passphrase-file", wrong]), "refused", 1);
  error(await ghostly(["--home", dir, "profile", "restore", file, "default", "--copy"], { env: PASS }), "refused", 1);
  error(await ghostly(["--home", dir, "profile", "restore", file, "copy", "--copy"], { env: NO_PASS }), "usage", 2);
  expect(ok(await ghostly(["--home", dir, "profile", "restore", file, "copy", "--copy"], { env: PASS }))).toMatchObject({ restored: "copy", protection: "passphrase", current: false });
  expect(ok(await ghostly(["--home", dir, "--profile", "copy", "profile", "show"]))).toMatchObject({ profile: "copy", name: "Backup bot" });
  // --use says the restored profile is now the current one, as profile create --use does.
  expect(ok(await ghostly(["--home", dir, "profile", "restore", file, "used", "--use", "--copy"], { env: PASS }))).toMatchObject({ restored: "used", current: true });
  expect(ok(await ghostly(["--home", dir, "profile", "list"]))).toMatchObject({ profiles: expect.arrayContaining([{ name: "used", current: true, running: false }]) });
});

it("a profile's files travel with it, large ones too, and a damaged or cut backup restores nothing", async () => {
  const dir = home("backup-files");
  ok(await ghostly(["--home", dir, "profile", "set", "--name", "Files bot"]));
  // Files as the engine keeps them: real files under the profile's files folder, of any size.
  const files = join(dir, "profiles", "default", "files", "ghostly");
  mkdirSync(files, { recursive: true });
  const big = pattern(5 * 1024 * 1024 + 7, 1);
  writeFileSync(join(files, "chat-in-big"), big);
  for (let i = 0; i < 40; i++) writeFileSync(join(files, `chat-in-${i}`), pattern(2000 + i, i));
  writeFileSync(join(files, "chat-in-empty"), "");

  const file = join(dir, "files.ghostly-backup");
  expect(ok(await ghostly(["--home", dir, "profile", "backup", "--out", file], { env: PASS }))).toMatchObject({ files: 42 });
  const restored = ok(await ghostly(["--home", dir, "profile", "restore", file, "copy", "--copy"], { env: PASS })) as { folder: string };
  const copied = join(restored.folder, "files", "ghostly");
  expect(readdirSync(copied).length).toBe(42);
  expect(readFileSync(join(copied, "chat-in-big")).equals(big)).toBe(true);
  expect(readFileSync(join(copied, "chat-in-17")).equals(pattern(2017, 17))).toBe(true);
  expect(statSync(join(copied, "chat-in-empty")).size).toBe(0);
  expect(ok(await ghostly(["--home", dir, "--profile", "copy", "profile", "show"]))).toMatchObject({ name: "Files bot" });

  // Changed in the middle, or cut short: refused, and no half-made profile stays.
  const bytes = readFileSync(file);
  const changed = Buffer.from(bytes); changed[Math.floor(bytes.length / 2)] ^= 1;
  writeFileSync(join(dir, "changed.ghostly-backup"), changed);
  writeFileSync(join(dir, "cut.ghostly-backup"), bytes.subarray(0, bytes.length - 21));
  for (const damaged of ["changed.ghostly-backup", "cut.ghostly-backup"]) {
    expect(error(await ghostly(["--home", dir, "profile", "restore", join(dir, damaged), "broken", "--copy"], { env: PASS }), "refused", 1).message).toContain("damaged");
    expect(readdirSync(join(dir, "profiles")).sort()).toEqual(["copy", "default"]);
  }
});

it("--out naming a folder is refused in words that say so, and leaves no file of the folder's name", async () => {
  const dir = home("backup-folder");
  ok(await ghostly(["--home", dir, "profile", "set", "--name", "Folder bot"]));
  // A slash at its end and no such folder: before, the backup was written as a file named "backups".
  const missing = join(dir, "backups");
  const slashed = error(await ghostly(["--home", dir, "profile", "backup", "--out", `${missing}/`], { env: PASS }), "bad_request", 1);
  expect(slashed.message).toBe(`${missing} names a folder: name the backup's file in it, e.g. --out ${join(missing, "<name>.ghostly-backup")} (path over the socket)`);
  expect(existsSync(missing)).toBe(false);
  // A folder that is there: before, "exists: choose another name", as if a file were in the way.
  const folder = join(dir, "kept");
  mkdirSync(folder);
  for (const out of [folder, `${folder}/`]) {
    expect(error(await ghostly(["--home", dir, "profile", "backup", "--out", out], { env: PASS }), "bad_request", 1).message).toContain(`${folder} names a folder: name the backup's file in it`);
  }
  expect(readdirSync(folder)).toEqual([]);
  // The file in it, as the message says, is made.
  expect(ok(await ghostly(["--home", dir, "profile", "backup", "--out", join(folder, "bot.ghostly-backup")], { env: PASS }))).toMatchObject({ path: join(folder, "bot.ghostly-backup") });
});

it("a passphrase on the command line is refused in the same words however it comes (a typo of the flag too), for backup and restore, and never echoed", async () => {
  const dir = home("backup-passphrase-line");
  const file = join(dir, "bot.ghostly-backup");
  const secret = "a secret on the line";
  // Before, only a bare --passphrase got these words: with a value, "Too many arguments" (the secret read as a
  // positional), "--passphrase takes no value" (as if the flag existed), and restore "Unknown option --passphrase".
  // Compared as booleans: a failure names the case, never the output, which could hold the secret.
  for (const [name, line] of [
    ["backup --passphrase", ["profile", "backup", "--out", file, "--passphrase"]],
    ["backup --passphrase <secret>", ["profile", "backup", "--out", file, "--passphrase", secret]],
    ["backup --passphrase=<secret>", ["profile", "backup", "--out", file, `--passphrase=${secret}`]],
    ["restore --passphrase", ["profile", "restore", file, "copy", "--passphrase"]],
    ["restore --passphrase <secret>", ["profile", "restore", file, "copy", "--passphrase", secret]],
    ["restore --passphrase=<secret>", ["profile", "restore", file, "copy", `--passphrase=${secret}`]],
    // A typo of it: before, "Unknown option --pasphrase (did you mean --passphrase?)", the one form refused here.
    ["backup --pasphrase=<secret>", ["profile", "backup", "--out", file, `--pasphrase=${secret}`]],
    ["backup --passprase <secret>", ["profile", "backup", "--out", file, "--passprase", secret]],
    ["restore --pasphrase=<secret>", ["profile", "restore", file, "copy", `--pasphrase=${secret}`]],
  ] as const) {
    const run = await ghostly(["--home", dir, ...line], { env: NO_PASS });
    const failure = run.json.error as { code?: string; message?: string } | undefined;
    expect(run.code === 2 && failure?.code === "usage", `${name}: a usage error`).toBe(true);
    expect(failure?.message === "The passphrase comes from --passphrase-file or GHOSTLY_BACKUP_PASSPHRASE, never the command line", `${name}: the refusal for a passphrase on the line`).toBe(true);
    expect(run.stdout.includes(secret) || run.stderr.includes(secret), `${name}: the secret is not echoed`).toBe(false);
  }
  expect(readdirSync(dir).filter((name) => name.includes("ghostly-backup"))).toEqual([]);
  expect(existsSync(join(dir, "profiles", "copy"))).toBe(false);
});

it("a backup without a passphrase is made only when asked for by name, says so, and restores with none", async () => {
  const dir = home("backup-open");
  ok(await ghostly(["--home", dir, "profile", "set", "--name", "Open bot"]));
  const file = join(dir, "open.ghostly-backup");
  // Neither a passphrase nor the flag: nothing is made, and the message names the flag.
  expect(error(await ghostly(["--home", dir, "profile", "backup", "--out", file], { env: NO_PASS }), "usage", 2).message).toContain("--no-passphrase");
  // Both: refused, not guessed.
  expect(error(await ghostly(["--home", dir, "profile", "backup", "--out", file, "--no-passphrase"], { env: PASS }), "usage", 2).message).toContain("choose one");
  error(await ghostly(["--home", dir, "profile", "backup", "--out", file, "--passphrase"], { env: NO_PASS }), "usage", 2);
  expect(readdirSync(dir).filter((name) => name.includes("ghostly-backup"))).toEqual([]);

  const run = await ghostly(["--home", dir, "profile", "backup", "--out", file, "--no-passphrase"], { env: NO_PASS });
  expect(ok(run)).toMatchObject({ path: file, protection: "none" });
  // The warning is a note like every other on stderr: it starts with "ghostly: ". Stdout stays the one JSON answer.
  expect(run.stderr).toMatch(/^ghostly: Not encrypted: this file holds the profile's keys, chats and wallet secrets in the clear\./m);
  expect(run.stderr).not.toMatch(/^Not encrypted/m);
  expect(Object.keys(ok(run)).sort()).toEqual(["bytes", "files", "path", "protection"]);
  expect(run.stdout.trim().split("\n"), "one JSON line, the warning not among it").toHaveLength(1);
  expect(header(file)).toEqual({ format: "ghostly-backup", version: 2, protection: "none", check: { name: "SHA-256-chain" } });
  // No passphrase is asked for, and one in the environment is not needed.
  expect(ok(await ghostly(["--home", dir, "profile", "restore", file, "copy", "--copy"], { env: NO_PASS }))).toMatchObject({ restored: "copy", protection: "none" });
  expect(ok(await ghostly(["--home", dir, "--profile", "copy", "profile", "show"]))).toMatchObject({ name: "Open bot" });
  // Still checked: a changed byte is refused.
  const bytes = Buffer.from(readFileSync(file)); bytes[bytes.length - 50] ^= 1;
  writeFileSync(join(dir, "changed.ghostly-backup"), bytes);
  error(await ghostly(["--home", dir, "profile", "restore", join(dir, "changed.ghostly-backup"), "broken", "--copy"], { env: NO_PASS }), "refused", 1);
});

it("a backup an older CLI made (version 1) still restores", async () => {
  const dir = home("backup-v1");
  ok(await ghostly(["--home", dir, "profile", "set", "--name", "Old bot"]));
  // A close may leave the store's last rows in its journal: folded into the snapshot here, as that CLI's close did.
  const folding = await openPersistentIndexedDb(join(dir, "profiles", "default", "db"));
  await folding.compact();
  await folding.close();
  // As the CLI wrote it until now: the store and every file as base64 in one sealed JSON document. Its store was of
  // format 1, every value inline: this profile has no messages, so the messages store kept in rows.db has none to inline.
  const saved = deserialize(readFileSync(join(dir, "profiles", "default", "db", "snapshot.bin"))) as { format: number; databases: { stores: { records: unknown[]; onDisk?: boolean }[] }[] };
  for (const db of saved.databases) for (const kept of db.stores) if (kept.onDisk) { expect(kept.records).toEqual([]); delete kept.onDisk; }
  saved.format = 1;
  const store = serialize(saved).toString("base64");
  const payload = { format: "ghostly-cli-profile/1", createdAt: 1, store, files: [{ path: "ghostly/chat-in-a", data: pattern(3000, 3).toString("base64") }] };
  const file = join(dir, "old.ghostly-backup");
  writeFileSync(file, await seal(JSON.stringify(payload), PASS.GHOSTLY_BACKUP_PASSPHRASE));
  error(await ghostly(["--home", dir, "profile", "restore", file, "copy", "--copy"], { env: { GHOSTLY_BACKUP_PASSPHRASE: "not the passphrase" } }), "refused", 1);
  const restored = ok(await ghostly(["--home", dir, "profile", "restore", file, "copy", "--copy"], { env: PASS })) as { folder: string };
  expect(restored).toMatchObject({ restored: "copy", protection: "passphrase" });
  expect(readFileSync(join(restored.folder, "files", "ghostly", "chat-in-a")).equals(pattern(3000, 3))).toBe(true);
  expect(ok(await ghostly(["--home", dir, "--profile", "copy", "profile", "show"]))).toMatchObject({ name: "Old bot" });
});

it("a file that is no backup is called that at once, whatever the passphrase, and a sealed one with none asks in restore's words", async () => {
  const dir = home("backup-not-one");
  ok(await ghostly(["--home", dir, "profile", "set", "--name", "Bot"]));
  const notes = join(dir, "notes.txt"), empty = join(dir, "empty.ghostly-backup"), other = join(dir, "other.json");
  writeFileSync(notes, "groceries\nmilk\n");
  writeFileSync(empty, "");
  writeFileSync(other, JSON.stringify({ format: "something-else", version: 1 }));
  for (const file of [notes, empty, other]) {
    for (const env of [NO_PASS, PASS]) {
      expect(error(await ghostly(["--home", dir, "profile", "restore", file, "copy", "--copy"], { env }), "refused", 1).message).toBe("This is not a Ghostly backup");
    }
  }
  // A real sealed backup (both versions) and no passphrase: restore's own options, not backup's --no-passphrase.
  const sealed = join(dir, "sealed.ghostly-backup"), old = join(dir, "old.ghostly-backup");
  ok(await ghostly(["--home", dir, "profile", "backup", "--out", sealed], { env: PASS }));
  writeFileSync(old, await seal(JSON.stringify({ format: "ghostly-cli-profile/1" }), PASS.GHOSTLY_BACKUP_PASSPHRASE));
  for (const file of [sealed, old]) {
    const message = error(await ghostly(["--home", dir, "profile", "restore", file, "copy", "--copy"], { env: NO_PASS }), "usage", 2).message;
    expect(message).toContain("--passphrase-file or GHOSTLY_BACKUP_PASSPHRASE");
    expect(message).not.toContain("--no-passphrase");
  }
});

// A folder to restore was refused with Node's "EISDIR: illegal operation on a directory, read", and a backup into a
// folder that does not exist named a file the person never typed (`x.backup.partial-<pid>`).
it("a path that is wrong on this machine is named as the person typed it: a folder to restore, a missing folder to back up into", async () => {
  const dir = home("backup-paths");
  ok(await ghostly(["--home", dir, "profile", "set", "--name", "Bot"]));
  const folder = join(dir, "a-folder");
  mkdirSync(folder);
  expect(error(await ghostly(["--home", dir, "profile", "restore", folder, "copy", "--copy"], { env: NO_PASS }), "bad_request", 1).message).toBe(`${folder} is a folder: name a file`);
  const missing = join(dir, "nodir");
  const message = error(await ghostly(["--home", dir, "profile", "backup", "--out", join(missing, "x.ghostly-backup"), "--no-passphrase"], { env: NO_PASS }), "not_found", 3).message;
  expect(message).toBe(`No such file or folder: ${missing}`);
  expect(existsSync(missing)).toBe(false);
  // A file where the folder should be is there: named as a file, as `file save` names it, not as missing.
  const notes = join(dir, "notes.txt");
  writeFileSync(notes, "NOTES");
  const under = error(await ghostly(["--home", dir, "profile", "backup", "--out", join(notes, "b.bin"), "--no-passphrase"], { env: NO_PASS }), "not_found", 3).message;
  expect(under).toBe(`${notes} is a file, not a folder`);
  expect(readFileSync(notes, "utf8")).toBe("NOTES");
});

// The backup is written beside --out under a name of its own first: a folder it may not write named that file
// (`x.ghostly-backup.partial-<pid>-<hex>`, never there), and a name of 227 to 255 bytes, which the file system takes,
// was refused as too long once that name's ~28 bytes were added to it.
it("--out that cannot be written is named as the person typed it, and a name the file system takes is written", async () => {
  const dir = home("backup-out-names");
  ok(await ghostly(["--home", dir, "profile", "set", "--name", "Bot"]));
  const locked = join(dir, "ro");
  mkdirSync(locked, { mode: 0o500 });
  const denied = join(locked, "x.ghostly-backup");
  expect(error(await ghostly(["--home", dir, "profile", "backup", "--out", denied, "--no-passphrase"], { env: NO_PASS }), "refused", 1).message).toBe(`Not allowed to write or read ${denied}`);
  expect(readdirSync(locked)).toEqual([]);
  const long = join(dir, `${"b".repeat(255 - ".ghostly-backup".length)}.ghostly-backup`);
  expect(ok(await ghostly(["--home", dir, "profile", "backup", "--out", long, "--no-passphrase"], { env: NO_PASS }))).toMatchObject({ path: long, protection: "none" });
  const tooLong = join(dir, `${"c".repeat(256 - ".ghostly-backup".length)}.ghostly-backup`);
  expect(error(await ghostly(["--home", dir, "profile", "backup", "--out", tooLong, "--no-passphrase"], { env: NO_PASS }), "bad_request", 1).message).toBe(`A name in ${tooLong} is too long for this file system (at most 255 bytes)`);
  expect(readdirSync(dir).filter((name) => name.includes("partial")), "no half-written file left").toEqual([]);
});

// A passphrase file that was a folder named no path, one given as "" (an unset variable) said "No such file or folder: "
// and an empty one "comes from --passphrase-file" to someone who gave it; `--out ""` was the current folder. A picture
// that is a folder was not_found "No file" for a path that is there, and an evidence file that is a folder named no path.
it("the files profile commands read are named as every other file: a folder, a path given as \"\", an empty passphrase file", async () => {
  const dir = home("backup-read-paths");
  ok(await ghostly(["--home", dir, "profile", "set", "--name", "Bot"]));
  const folder = join(dir, "a-folder"), empty = join(dir, "empty-passphrase"), out = join(dir, "x.ghostly-backup");
  mkdirSync(folder);
  writeFileSync(empty, "\n");
  const NAMES_NO_FILE = 'A path given as "" names no file';
  for (const command of [["backup", "--out", out], ["restore", out, "copy"]]) {
    const run = (...args: string[]) => ghostly(["--home", dir, "profile", ...command, ...args], { env: NO_PASS });
    if (command[0] === "restore") ok(await ghostly(["--home", dir, "profile", "backup", "--out", out], { env: PASS }));
    expect(error(await run("--passphrase-file", folder), "bad_request", 1).message).toBe(`${folder} is a folder: name a file`);
    expect(error(await run("--passphrase-file", ""), "usage", 2).message).toBe(NAMES_NO_FILE);
    expect(error(await run("--passphrase-file", empty), "bad_request", 1).message).toBe(`${empty} is empty: it holds the backup's passphrase`);
  }
  expect(readdirSync(join(dir, "profiles"))).toEqual(["default"]);
  expect(error(await ghostly(["--home", dir, "profile", "backup", "--out", "", "--no-passphrase"], { env: NO_PASS }), "usage", 2).message).toBe(NAMES_NO_FILE);
  expect(error(await ghostly(["--home", dir, "profile", "picture", folder]), "bad_request", 1).message).toBe(`${folder} is a folder: name a file`);
  expect(error(await ghostly(["--home", dir, "identity", "complete", "draft", "--evidence-file", folder]), "bad_request", 1).message).toBe(`${folder} is a folder: name a file`);
});

// "-" was read as a file of that name ("No such file or folder: <cwd>/-"), where every other secret the CLI takes reads
// stdin for it: a pipe from a password manager keeps the passphrase off disk and out of the environment.
it("--passphrase-file - reads the passphrase from stdin, for backup and restore", async () => {
  const dir = home("backup-stdin");
  ok(await ghostly(["--home", dir, "profile", "set", "--name", "Piped bot"]));
  const file = join(dir, "piped.ghostly-backup"), pass = `${PASS.GHOSTLY_BACKUP_PASSPHRASE}\n`;
  expect(ok(await ghostly(["--home", dir, "profile", "backup", "--out", file, "--passphrase-file", "-"], { env: NO_PASS, input: pass }))).toMatchObject({ path: file, protection: "passphrase" });
  // Sealed with the piped passphrase, its line end dropped: the one in the environment opens it.
  expect(ok(await ghostly(["--home", dir, "profile", "restore", file, "env-copy", "--copy"], { env: PASS }))).toMatchObject({ restored: "env-copy" });
  error(await ghostly(["--home", dir, "profile", "restore", file, "wrong", "--passphrase-file", "-"], { env: NO_PASS, input: "not the passphrase\n" }), "refused", 1);
  expect(ok(await ghostly(["--home", dir, "profile", "restore", file, "copy", "--passphrase-file", "-", "--copy"], { env: NO_PASS, input: pass }))).toMatchObject({ restored: "copy", protection: "passphrase" });
  expect(ok(await ghostly(["--home", dir, "--profile", "copy", "profile", "show"]))).toMatchObject({ name: "Piped bot" });
  // Nothing on stdin: said in stdin's words, not a file's.
  const empty = error(await ghostly(["--home", dir, "profile", "backup", "--out", join(dir, "none.ghostly-backup"), "--passphrase-file", "-"], { env: NO_PASS, input: "" }), "bad_request", 1);
  expect(empty.message).toBe("Stdin is empty: it holds the backup's passphrase");
  expect(existsSync(join(dir, "none.ghostly-backup"))).toBe(false);
});

// Only one line break at a file's end was left out and the environment was taken as given, with nothing said: a backup
// made from a file with a second line break, a CRLF or a byte order mark opened with that file only, and the same
// passphrase from a password manager (the environment, a paste) was "Wrong passphrase".
it("a backup refuses a passphrase with a space, line break or byte order mark at an end, or a NUL, and names it", async () => {
  const dir = home("backup-loose-ends");
  ok(await ghostly(["--home", dir, "profile", "set", "--name", "Loose bot"]));
  const out = join(dir, "x.ghostly-backup"), file = join(dir, "pass"), pass = PASS.GHOSTLY_BACKUP_PASSPHRASE;
  const fromFile = async (bytes: string | Buffer) => { writeFileSync(file, bytes); return error(await ghostly(["--home", dir, "profile", "backup", "--out", out, "--passphrase-file", file], { env: NO_PASS }), "bad_request", 1).message; };
  const RULE = "(one line break at its end is left out already): the same passphrase typed or pasted would not open the backup. Take it out";
  expect(await fromFile(`${pass}\n\n`)).toBe(`The passphrase in ${file} ends with a line break ${RULE}`);
  expect(await fromFile(`${pass}\r`)).toBe(`The passphrase in ${file} ends with a carriage return ${RULE}`);
  expect(await fromFile(`\uFEFF${pass}\r\n`)).toBe(`The passphrase in ${file} starts with a byte order mark ${RULE}`);
  expect(await fromFile(`${pass}  \n`)).toBe(`The passphrase in ${file} ends with a space ${RULE}`);
  expect(await fromFile(" ".repeat(12))).toBe(`The passphrase in ${file} starts with a space ${RULE}`);
  expect(await fromFile(Buffer.from(`\uFEFF${pass}\r\n`, "utf16le"))).toBe(`${file} holds a NUL: a file saved as UTF-16? Save the passphrase as UTF-8 text`);
  const env = error(await ghostly(["--home", dir, "profile", "backup", "--out", out], { env: { GHOSTLY_BACKUP_PASSPHRASE: `${pass}\r` } }), "bad_request", 1);
  expect(env.message).toBe("The passphrase in GHOSTLY_BACKUP_PASSPHRASE ends with a carriage return: the same passphrase typed or pasted would not open the backup. Take it out");
  const piped = error(await ghostly(["--home", dir, "profile", "backup", "--out", out, "--passphrase-file", "-"], { env: NO_PASS, input: `\t${pass}\n` }), "bad_request", 1);
  expect(piped.message).toBe(`The passphrase in stdin starts with a tab ${RULE}`);
  expect(existsSync(out), "nothing written for a refused passphrase").toBe(false);
  // A space inside is the passphrase's own, and a CRLF file's line end is left out whole: the environment opens it.
  writeFileSync(file, `${pass}\r\n`);
  ok(await ghostly(["--home", dir, "profile", "backup", "--out", out, "--passphrase-file", file], { env: NO_PASS }));
  expect(ok(await ghostly(["--home", dir, "profile", "restore", out, "copy", "--copy"], { env: PASS }))).toMatchObject({ restored: "copy" });
});

// A file with more than one line (`pass show x | ...`: the password, then notes) sealed the backup with every line and
// said nothing: the first line alone, typed or set in the environment, was "Wrong passphrase".
it("a backup from a passphrase with more than one line says on stderr that every line is the passphrase", async () => {
  const dir = home("backup-lines");
  ok(await ghostly(["--home", dir, "profile", "set", "--name", "Lines bot"]));
  const out = join(dir, "x.ghostly-backup"), file = join(dir, "pass"), pass = PASS.GHOSTLY_BACKUP_PASSPHRASE;
  writeFileSync(file, `${pass}\nurl: example.org\n`);
  const made = await ghostly(["--home", dir, "profile", "backup", "--out", out, "--passphrase-file", file], { env: NO_PASS });
  expect(ok(made)).toMatchObject({ path: out, protection: "passphrase" });
  expect(made.stderr).toContain(`ghostly: the passphrase file ${file} has 2 lines; all 2 are the passphrase. A restore needs all of them. Use a one-line file (e.g. pass show x | head -1).\n`);
  // Made as before: both lines open it, the first alone does not (`--copy`: the backup is of this home's own profile).
  expect(ok(await ghostly(["--home", dir, "profile", "restore", out, "copy", "--copy", "--passphrase-file", file], { env: NO_PASS }))).toMatchObject({ restored: "copy" });
  expect(error(await ghostly(["--home", dir, "profile", "restore", out, "first-line", "--copy"], { env: PASS }), "refused", 1).message).toMatch(/^Wrong passphrase/);
  // Stdin with CRLF lines, and the environment.
  const piped = await ghostly(["--home", dir, "profile", "backup", "--out", join(dir, "piped.ghostly-backup"), "--passphrase-file", "-"], { env: NO_PASS, input: `${pass}\r\nline two\r\nline three\r\n` });
  ok(piped);
  expect(piped.stderr).toContain("ghostly: the passphrase on stdin has 3 lines; all 3 are the passphrase. A restore needs all of them. Pipe in one line (e.g. pass show x | head -1).\n");
  const env = await ghostly(["--home", dir, "profile", "backup", "--out", join(dir, "env.ghostly-backup")], { env: { GHOSTLY_BACKUP_PASSPHRASE: `${pass}\nnotes` } });
  ok(env);
  expect(env.stderr).toContain("ghostly: GHOSTLY_BACKUP_PASSPHRASE has 2 lines; all 2 are the passphrase. A restore needs all of them. Set it to one line.\n");
  // One line (its line break at the end left out) says nothing.
  writeFileSync(file, `${pass}\n`);
  const one = await ghostly(["--home", dir, "profile", "backup", "--out", join(dir, "one.ghostly-backup"), "--passphrase-file", file], { env: NO_PASS });
  ok(one);
  expect(one.stderr).not.toContain("lines;");
});

// The folder took the profile's name before anything was in it: a restore stopped half way (Ctrl-C, a kill) left a
// profile that was listed and opened, with the keys of the original and a file cut short.
it("a restore stopped while it writes leaves no profile, and the next one is whole", { timeout: 120_000 }, async () => {
  const dir = home("backup-stopped");
  ok(await ghostly(["--home", dir, "profile", "set", "--name", "Stopped bot"]));
  const files = join(dir, "profiles", "default", "files", "ghostly");
  mkdirSync(files, { recursive: true });
  const big = randomBytes(64 * 1024 * 1024);
  writeFileSync(join(files, "chat-in-big"), big);
  const file = join(dir, "big.ghostly-backup");
  ok(await ghostly(["--home", dir, "profile", "backup", "--out", file], { env: PASS }));

  // Killed the moment its folder appears beside the profiles: nothing of the file is in it yet, or only a part.
  const profiles = join(dir, "profiles");
  const child = spawn(process.execPath, [BIN, "--home", dir, "profile", "restore", file, "copy", "--copy"], { env: testEnv(PASS), stdio: "ignore" });
  const gone = new Promise<void>((done) => child.once("exit", () => done()));
  while (child.exitCode === null && child.signalCode === null && readdirSync(profiles).length < 2) await new Promise((r) => setImmediate(r));
  child.kill("SIGKILL");
  await gone;
  expect(child.signalCode, "the restore was still running when it was stopped").toBe("SIGKILL");
  expect(existsSync(join(profiles, "copy")), "no profile under the name it was restoring into").toBe(false);
  expect((ok(await ghostly(["--home", dir, "profile", "list"])).profiles as { name: string }[]).map((p) => p.name)).toEqual(["default"]);

  // The same name again: restored whole, and what the stopped one left is gone.
  const restored = ok(await ghostly(["--home", dir, "profile", "restore", file, "copy", "--copy"], { env: PASS })) as { folder: string };
  expect(readdirSync(profiles).sort()).toEqual(["copy", "default"]);
  expect(readFileSync(join(restored.folder, "files", "ghostly", "chat-in-big")).equals(big)).toBe(true);
  expect(ok(await ghostly(["--home", dir, "--profile", "copy", "profile", "show"]))).toMatchObject({ name: "Stopped bot" });
});

// The store came back as the backup held it: ecash the original spent afterwards stayed in the copy's balance, and
// its payments failed with the mint's "Token already spent". The app's restore marks the ecash to be checked.
it("a restored profile's ecash is marked to be checked with its mint the first time it starts", async () => {
  const dir = home("backup-ecash");
  ok(await ghostly(["--home", dir, "profile", "set", "--name", "Ecash bot"]));
  // A mint nobody answers at: what is asked of it stays to be asked.
  const proof = (secret: string, extra: Record<string, unknown> = {}) => ({ mint: "http://127.0.0.1:9", id: "009a1f293253e41e", amount: 64, secret, C: "02ab", ...extra });
  const rows = async (folder: string, store: string, put: unknown[] = []) => {
    const opened = await openPersistentIndexedDb(join(folder, "db"));
    try {
      const db = await new Promise<IDBDatabase>((resolve, reject) => { const r = opened.factory.open("ghostly"); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
      const tx = db.transaction(store, "readwrite");
      for (const row of put) tx.objectStore(store).put(row);
      const all = tx.objectStore(store).getAll();
      await new Promise<void>((resolve, reject) => { tx.oncomplete = () => resolve(); tx.onabort = tx.onerror = () => reject(tx.error); });
      db.close();
      return all.result as Record<string, unknown>[];
    } finally { await opened.close(); }
  };
  const original = join(dir, "profiles", "default");
  await rows(original, "proofs", [proof("free"), proof("held", { reserved: true })]);
  await rows(original, "swaps", [{ id: "swap-1", mint: "http://127.0.0.1:9", kind: "send", swap: { inputs: [], keepOutputs: [], sendOutputs: [] }, createdAt: Date.now() }]);

  const file = join(dir, "ecash.ghostly-backup");
  ok(await ghostly(["--home", dir, "profile", "backup", "--out", file], { env: PASS }));
  const restored = ok(await ghostly(["--home", dir, "profile", "restore", file, "copy", "--copy"], { env: PASS })) as { folder: string };
  // Its engine starts (any command does it), and the copy's money is the copy of a backup from then on.
  ok(await ghostly(["--home", dir, "--profile", "copy", "wallet", "list"]));
  const proofs = await rows(restored.folder, "proofs");
  expect(proofs.find((p) => p.secret === "free")).toMatchObject({ amount: 64, unchecked: true });
  expect(proofs.find((p) => p.secret === "held"), "ecash a payment holds is left to that payment").toEqual(proof("held", { reserved: true }));
  expect(await rows(restored.folder, "swaps")).toMatchObject([{ id: "swap-1", restored: true }]);
  expect(existsSync(join(restored.folder, "restored")), "done once: the mark is gone").toBe(false);
  // The profile it was copied from is as it was.
  ok(await ghostly(["--home", dir, "wallet", "list"]));
  expect((await rows(original, "proofs")).some((p) => p.unchecked)).toBe(false);
  expect(await rows(original, "swaps")).toEqual([expect.not.objectContaining({ restored: true })]);
});

it("--light leaves out files over 1 MB (voice messages over 4 MB), and the copy says each is not in this backup", async () => {
  const dir = home("backup-light");
  ok(await ghostly(["--home", dir, "profile", "set", "--name", "Light bot"]));
  const original = join(dir, "profiles", "default");
  const files = join(original, "files", "ghostly");
  mkdirSync(files, { recursive: true });
  const MIB = 1024 * 1024;
  const sizes: Record<string, number> = { "chat-in-small": 500_000, "chat-in-voice": 3 * MIB, "chat-in-photo": 2 * MIB, "chat-in-video": 20 * MIB };
  for (const [i, [id, size]] of Object.entries(sizes).entries()) writeFileSync(join(files, id), pattern(size, i));
  // Their records, as the engine keeps them: the voice message says it is one.
  const opened = await openPersistentIndexedDb(join(original, "db"));
  try {
    const db = await new Promise<IDBDatabase>((resolve, reject) => { const r = opened.factory.open("ghostly"); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
    const tx = db.transaction(["files", "fileState"], "readwrite");
    for (const [id, size] of Object.entries(sizes)) {
      tx.objectStore("files").put({ id, linkId: "chat", createdAt: 1, direction: "in", metadata: { name: `${id}.bin`, size, mime: "application/octet-stream", timestamp: 1, ...(id === "chat-in-voice" ? { voice: { duration: 600_000, peaks: [1] } } : {}) } });
      tx.objectStore("fileState").put({ id, bytes: "native", transfer: { state: "done", transferred: size, size } });
    }
    await new Promise<void>((resolve, reject) => { tx.oncomplete = () => resolve(); tx.onabort = tx.onerror = () => reject(tx.error); });
    db.close();
  } finally { await opened.close(); }

  const full = join(dir, "full.ghostly-backup"), light = join(dir, "light.ghostly-backup");
  ok(await ghostly(["--home", dir, "profile", "backup", "--out", full], { env: PASS }));
  expect(ok(await ghostly(["--home", dir, "profile", "backup", "--out", light, "--light"], { env: PASS }))).toMatchObject({ files: 2, light: true, leftOut: 2, leftOutBytes: 22 * MIB });
  expect(statSync(light).size).toBeLessThan(statSync(full).size / 4);

  const restored = ok(await ghostly(["--home", dir, "profile", "restore", light, "copy", "--copy"], { env: PASS })) as { folder: string };
  expect(readdirSync(join(restored.folder, "files", "ghostly")).sort()).toEqual(["chat-in-small", "chat-in-voice"]);
  // Its engine starts with the first command: the records of the files left out say so.
  const saved = join(dir, "out");
  mkdirSync(saved);
  expect(error(await ghostly(["--home", dir, "--profile", "copy", "file", "save", "chat-in-video", "--dir", saved]), "not_found", 3).message).toContain("Not in this backup");
  expect(readdirSync(saved), "nothing written for a file that is not here").toEqual([]);
  expect(existsSync(join(restored.folder, "restored")), "done once: the mark is gone").toBe(false);
});

// Only the store and the files were in a backup: the restored bot had the same chats, but stopped joining its owner's
// groups and answering calls by itself, and nothing said so.
it("a restored profile keeps auto-join (groups.json) and auto-answer (calls.json); a backup without them still restores", async () => {
  const dir = home("backup-auto");
  ok(await ghostly(["--home", dir, "profile", "set", "--name", "Auto bot"]));
  const original = join(dir, "profiles", "default");
  // As `group auto on --from` and `call auto on --from` write them: each chat with its contact's key.
  const groups = JSON.stringify({ autoJoin: { from: [{ chat: "mn39w7wtxecr59op", contact: "a".repeat(52) }, { chat: "sbxpw9uki9fxrwtz", contact: "b".repeat(52) }] } }, null, 2) + "\n";
  const calls = JSON.stringify({ autoAnswer: { on: true, from: ["mn39w7wtxecr59op"], rate: 48000 } }, null, 2) + "\n";
  writeFileSync(join(original, "groups.json"), groups, { mode: 0o600 });
  writeFileSync(join(original, "calls.json"), calls, { mode: 0o600 });

  const file = join(dir, "auto.ghostly-backup");
  ok(await ghostly(["--home", dir, "profile", "backup", "--out", file, "--no-passphrase"], { env: NO_PASS }));
  const restored = ok(await ghostly(["--home", dir, "profile", "restore", file, "copy", "--copy"], { env: NO_PASS })) as { folder: string };
  expect(readFileSync(join(restored.folder, "groups.json"), "utf8")).toBe(groups);
  expect(readFileSync(join(restored.folder, "calls.json"), "utf8")).toBe(calls);
  for (const name of ["groups.json", "calls.json"]) expect(statSync(join(restored.folder, name)).mode & 0o777).toBe(0o600);
  expect(ok(await ghostly(["--home", dir, "--profile", "copy", "group", "auto"]))).toEqual({ autoJoin: { on: true, from: ["mn39w7wtxecr59op", "sbxpw9uki9fxrwtz"] } });
  expect(ok(await ghostly(["--home", dir, "--profile", "copy", "call", "auto"]))).toEqual({ autoAnswer: { on: true, from: ["mn39w7wtxecr59op"], rate: 48000 } });

  // A profile that never set them (as every backup an older CLI made): the copy has neither, and both are off.
  const plain = home("backup-auto-none");
  ok(await ghostly(["--home", plain, "profile", "set", "--name", "Plain bot"]));
  const none = join(plain, "none.ghostly-backup");
  ok(await ghostly(["--home", plain, "profile", "backup", "--out", none, "--no-passphrase"], { env: NO_PASS }));
  const bare = ok(await ghostly(["--home", plain, "profile", "restore", none, "copy", "--copy"], { env: NO_PASS })) as { folder: string };
  expect(["groups.json", "calls.json", "holds.json", "apps.json"].filter((name) => existsSync(join(bare.folder, name)))).toEqual([]);
  expect(ok(await ghostly(["--home", plain, "--profile", "copy", "group", "auto"]))).toEqual({ autoJoin: { on: false, from: [] } });
});

// The apps a bot serves (`app serve`) were left out: the restored bot served none and offered apps/1 to no contact.
it("a restored profile keeps the apps it serves (apps.json)", async () => {
  const dir = home("backup-served");
  ok(await ghostly(["--home", dir, "profile", "set", "--name", "App bot"]));
  const original = join(dir, "profiles", "default");
  // As `app serve` writes it.
  const served = { ref: `${createIdentity().pubKeyZ32}/chess`, title: "Chess", version: "1.2.0", sequence: 3, digest: "d".repeat(64), url: "https://example.com/chess.ghostlyapp", permissions: ["chat"], granted: ["chat"], servedAt: 1 };
  const apps = JSON.stringify([served], null, 2) + "\n";
  writeFileSync(join(original, "apps.json"), apps, { mode: 0o600 });

  const file = join(dir, "served.ghostly-backup");
  ok(await ghostly(["--home", dir, "profile", "backup", "--out", file, "--no-passphrase"], { env: NO_PASS }));
  const restored = ok(await ghostly(["--home", dir, "profile", "restore", file, "copy", "--copy"], { env: NO_PASS })) as { folder: string };
  expect(readFileSync(join(restored.folder, "apps.json"), "utf8")).toBe(apps);
  expect(statSync(join(restored.folder, "apps.json")).mode & 0o777).toBe(0o600);
  expect(ok(await ghostly(["--home", dir, "--profile", "copy", "app", "served"]))).toMatchObject({ apps: [served] });
});

/** The restored daemon's start over its folder (`resumeHolds`), with these chats on DHT only, as its store has them. */
function startRestored(dir: string, chats: string[]) {
  let links = chats.map((id) => ({ id, profile: "paired-chat/1", deliveryMode: "dht", runnableTransports: ["webrtc/1"] }));
  const released: Record<string, unknown>[] = [];
  const node = {
    chatView: chatViewOf,
    getState: () => ({ links }),
    setDeliveryMode: vi.fn(async ({ linkId, mode }: { linkId: string; mode: string }) => { links = links.map((l) => (l.id === linkId ? { ...l, deliveryMode: mode } : l)); }),
  };
  const hub = { onState: () => () => {}, emit: (type: string, _id: string, fields: Record<string, unknown>) => { released.push({ type, ...fields }); } };
  const ctx = { runtime: { server: { node }, paths: { dir } }, hub, mode: "daemon" } as unknown as ApiContext;
  return { ctx, node, released, modes: () => Object.fromEntries(links.map((l) => [l.id, l.deliveryMode])) };
}

// A chat held off its direct link (`chat disconnect --hold`) is on DHT only in the store, and only holds.json says it
// comes back: the backup left that file out, so the restored copy kept the chat on DHT only for good, and nothing said why.
it("a restored profile keeps a chat's hold: the chat gets its live link back when the hold ends, at the start if it ended meanwhile", async () => {
  const dir = home("backup-holds");
  ok(await ghostly(["--home", dir, "profile", "set", "--name", "Held bot"]));
  const original = join(dir, "profiles", "default");
  // The held chats are the profile's (a start drops a hold whose chat its store does not have).
  const opened = await openPersistentIndexedDb(join(original, "db"));
  try {
    const db = await new Promise<IDBDatabase>((resolve, reject) => { const r = opened.factory.open("ghostly"); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
    const tx = db.transaction("links", "readwrite");
    for (const id of ["chat-held", "chat-ended"]) {
      tx.objectStore("links").put({ id, profile: "paired-chat/1", createdAt: 1, label: id, deliveryMode: "dht", seedB64: createIdentity().seedB64, encKeyB64: createIdentity().seedB64,
        peerPubKeyZ32: createIdentity().pubKeyZ32, participationSeed: createIdentity().seedB64, pairedPeerKey: createIdentity().pubKeyZ32, peerTrust: { version: 1 } });
    }
    await new Promise<void>((resolve, reject) => { tx.oncomplete = () => resolve(); tx.onabort = tx.onerror = () => reject(tx.error); });
    db.close();
  } finally { await opened.close(); }
  // As `chat disconnect --hold` writes it: two holds on at the backup.
  const now = Date.now(), until = now + 60 * 60_000;
  const holds = JSON.stringify({ "chat-held": { until, since: now }, "chat-ended": { until: now + 10 * 60_000, since: now } }) + "\n";
  writeFileSync(join(original, "holds.json"), holds, { mode: 0o600 });

  const file = join(dir, "held.ghostly-backup");
  ok(await ghostly(["--home", dir, "profile", "backup", "--out", file], { env: PASS }));
  const restored = ok(await ghostly(["--home", dir, "profile", "restore", file, "copy", "--copy"], { env: PASS })) as { folder: string };
  const copied = join(restored.folder, "holds.json");
  expect(existsSync(copied), "the holds travel with the backup").toBe(true);
  expect(readFileSync(copied, "utf8")).toBe(holds);
  expect(statSync(copied).mode & 0o777).toBe(0o600);

  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  // Restored and started half an hour later: one hold ended meanwhile.
  vi.setSystemTime(now + 30 * 60_000);
  try {
    const { ctx, node, released, modes } = startRestored(restored.folder, ["chat-held", "chat-ended", "chat-chosen"]);
    resumeHolds(ctx);
    await vi.advanceTimersByTimeAsync(0);
    // The hold that ended meanwhile: the chat is back on its live link at the start, not left on DHT only. The other is still on.
    expect(modes()).toEqual({ "chat-held": "dht", "chat-ended": "stream", "chat-chosen": "dht" });
    expect(holdOf(ctx, "chat-held")).toBe(until);
    expect(holdOf(ctx, "chat-ended")).toBeNull();
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    // Its time up, the held chat comes back too; a DHT only the chat chose itself (no hold) stays.
    expect(modes()).toEqual({ "chat-held": "stream", "chat-ended": "stream", "chat-chosen": "dht" });
    expect(node.setDeliveryMode).toHaveBeenCalledTimes(2);
    expect(released).toEqual([{ type: "chat.released", chat: "chat-ended", reason: "expired" }, { type: "chat.released", chat: "chat-held", reason: "expired" }]);
    expect(JSON.parse(readFileSync(copied, "utf8"))).toEqual({});
  } finally { vi.useRealTimers(); }
});

// The profile keeps its messages in rows.db: its snapshot names them only. A backup is one store with every value in
// it (format 1), which this ghostly and any older one restore.
it("a backup carries the messages kept in rows.db, as a store of format 1", async () => {
  const dir = home("backup-rows");
  ok(await ghostly(["--home", dir, "profile", "set", "--name", "Rows bot"]));
  const dbDir = join(dir, "profiles", "default", "db");
  const message = { linkId: "chat-1", id: "peer_1", text: "kept in rows.db", sender: "peer", timestamp: 1, via: "datalink" };
  const putIn = await openPersistentIndexedDb(dbDir);
  const d = await new Promise<IDBDatabase>((resolve, reject) => { const r = putIn.factory.open("ghostly"); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
  await new Promise<void>((resolve, reject) => { const t = d.transaction("messages", "readwrite"); t.objectStore("messages").put(message); t.oncomplete = () => resolve(); t.onerror = () => reject(t.error); });
  d.close();
  await putIn.compact();
  await putIn.close();
  expect((deserialize(readFileSync(join(dbDir, "snapshot.bin"))) as { format: number }).format).toBe(3);

  ok(await ghostly(["--home", dir, "profile", "backup", "--out", join(dir, "rows.ghostly-backup")], { env: PASS }));
  const restored = ok(await ghostly(["--home", dir, "profile", "restore", join(dir, "rows.ghostly-backup"), "rows-copy", "--copy"], { env: PASS })) as { folder: string };
  const copy = deserialize(readFileSync(join(restored.folder, "db", "snapshot.bin"))) as { format: number; databases: { name: string; stores: { name: string; records: [unknown, unknown][] }[] }[] };
  expect(copy.format).toBe(1);
  expect(copy.databases.find((db) => db.name === "ghostly")!.stores.find((s) => s.name === "messages")!.records).toEqual([[["chat-1", "peer_1"], message]]);
  // Opened, it moves its messages to rows.db again, and reads them back.
  const reopened = await openPersistentIndexedDb(join(restored.folder, "db"));
  const r = await new Promise<IDBDatabase>((resolve, reject) => { const q = reopened.factory.open("ghostly"); q.onsuccess = () => resolve(q.result); q.onerror = () => reject(q.error); });
  const got = await new Promise((resolve, reject) => { const q = r.transaction("messages").objectStore("messages").get(["chat-1", "peer_1"]); q.onsuccess = () => resolve(q.result); q.onerror = () => reject(q.error); });
  expect(got).toEqual(message);
  r.close();
  await reopened.close();
  expect(existsSync(join(restored.folder, "db", "rows.db"))).toBe(true);
});
