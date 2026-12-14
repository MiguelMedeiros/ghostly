import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { voiceDownloadName } from "@ghostly/core";
import { fileStore } from "@ghostly/browser/shared/idb";
import type { EngineState } from "@ghostly/browser/shared/types";
import { callApi, type ApiContext } from "../src/api";
import { parseArgs } from "../src/args";
import { COMMANDS, positionals } from "../src/commands";
import { asCliError } from "../src/errors";
import { jsonOut } from "../src/jsonOut";
import { openPersistentIndexedDb } from "../src/runtime/storage";
import { pasted } from "./support/pasted";
import { transfersOf } from "./support/chatView";
// covers: headless.files

/**
 * `file save --path` naming a folder: a bad_request that says to name a file or use --dir, never a hint to --force over
 * it (which then failed "is a folder"); one with a trailing separator that is not there is not_found, with no --dir hint
 * (which then failed "No such file or folder"); an empty --path or --dir is a usage error, not the current folder. A voice message
 * goes into --dir under the name Ghostly makes for it, as the apps' Download does, its row looked for among the chat's
 * newest first: the whole history of a 20,000-message chat costs a quarter of a second to read.
 */
let dir: string;
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "ghostly-file-save-folder-"));
  await openPersistentIndexedDb(join(dir, "db"));
  await fileStore.put({
    id: "chat-one-in-r", linkId: "chat-one", blob: new Blob(["report"]), createdAt: 1, direction: "in",
    metadata: { name: "report.txt", size: 6, mime: "text/plain", timestamp: 1 },
    transfer: { state: "done", transferred: 6, size: 6 },
  } as never);
  await fileStore.put({
    id: "chat-one-in-v", linkId: "chat-one", blob: new Blob(["MZ"]), createdAt: 1, direction: "in",
    metadata: { name: "Setup.exe", size: 2, mime: "audio/webm", timestamp: 1_700_000_000_000, voice: { duration: 4_200, peaks: [] } },
    transfer: { state: "done", transferred: 2, size: 2 },
  } as never);
  // Its sender claims a time past Date's end: files/3 takes any safe integer.
  await fileStore.put({
    id: "chat-one-in-far", linkId: "chat-one", blob: new Blob(["far"]), createdAt: 1_700_000_200_000, direction: "in",
    metadata: { name: "far.webm", size: 3, mime: "audio/webm", timestamp: 8_700_000_000_000_000, voice: { duration: 1_000, peaks: [] } },
    transfer: { state: "done", transferred: 3, size: 3 },
  } as never);
});

// The rows the chat shows: each at the place it came, the sender's claim kept beside it.
const rows = [
  { id: "peer_v", sender: "peer", timestamp: 1_700_000_005_000, sentAt: 1_700_000_000_000, file: { id: "chat-one-in-v" } },
  { id: "peer_far", sender: "peer", timestamp: 1_700_000_100_000, file: { id: "chat-one-in-far" } },
];
// Past the newest 200: only in the whole history, and among the history's file rows.
const older = { id: "peer_old", sender: "peer", timestamp: 1_600_000_005_000, file: { id: "chat-one-in-old" } };
const node = {
  getState: () => ({ links: [], groups: [], settings: {}, transport: {}, transfers: {} }) as unknown as EngineState,
  get transfers() { return transfersOf(this); },
  messagePage: vi.fn(async ({ linkId }: { linkId: string }) => ({ messages: linkId === "chat-one" ? rows : [], more: true })),
  getMessages: vi.fn(async (linkId: string) => linkId === "chat-one" ? [older, ...rows] : []),
  fileMessages: vi.fn(async (linkId: string) => linkId === "chat-one" ? [older, ...rows] : []),
};
beforeEach(() => { node.messagePage.mockClear(); node.getMessages.mockClear(); node.fileMessages.mockClear(); });
const ctx = { runtime: { server: { node }, paths: { name: "default" } }, hub: { onEvent: () => () => {}, onState: () => () => {}, lastSeq: 0, replay: () => [] }, mode: "daemon", version: "test" } as unknown as ApiContext;

describe("file save to a folder", () => {
  it("is a bad_request that points at --dir, with or without --force", async () => {
    const folder = join(dir, "folder");
    mkdirSync(folder);
    const message = `${folder} is a folder: name a file, or use --dir ${folder} (dir over the socket)`;
    await expect(callApi(ctx, "file.save", { file: "chat-one-in-r", path: folder })).rejects.toMatchObject({ code: "bad_request", message });
    await expect(callApi(ctx, "file.save", { file: "chat-one-in-r", path: folder, force: true })).rejects.toMatchObject({ code: "bad_request", message });
    await expect(callApi(ctx, "file.save", { file: "chat-one-in-r", path: "/" })).rejects.toMatchObject({ code: "bad_request", message: "/ is a folder: name a file, or use --dir / (dir over the socket)" });
    // --dir saves into it; a file there is still a confirm.
    expect(await callApi(ctx, "file.save", { file: "chat-one-in-r", dir: folder })).toMatchObject({ path: join(folder, "report.txt"), size: 6 });
    expect(readFileSync(join(folder, "report.txt"), "utf8")).toBe("report");
    await expect(callApi(ctx, "file.save", { file: "chat-one-in-r", path: join(folder, "report.txt") })).rejects.toMatchObject({ code: "confirm" });
  });

  it("a folder that is not there, or is a file, is named alone: the received file is all here", async () => {
    const missing = join(dir, "nofolder");
    await expect(callApi(ctx, "file.save", { file: "chat-one-in-r", dir: missing })).rejects.toMatchObject({ code: "not_found", message: `No such file or folder: ${missing}` });
    await expect(callApi(ctx, "file.save", { file: "chat-one-in-r", path: join(missing, "x.txt") })).rejects.toMatchObject({ code: "not_found", message: `No such file or folder: ${missing}` });
    const file = join(dir, "plain.txt");
    writeFileSync(file, "x");
    await expect(callApi(ctx, "file.save", { file: "chat-one-in-r", dir: file })).rejects.toMatchObject({ code: "not_found", message: `${file} is a file, not a folder` });
  });

  // Root writes into any folder: nothing to refuse.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a folder it may not write is named, never the save's own hidden temporary file", async () => {
    const folder = join(dir, "readonly");
    mkdirSync(folder, { mode: 0o555 });
    // As the socket and the CLI answer it.
    const save = (params: Record<string, unknown>) => callApi(ctx, "file.save", params).catch((error: unknown) => { throw asCliError(error); });
    const message = `Not allowed to write or read ${folder}`;
    await expect(save({ file: "chat-one-in-r", dir: folder })).rejects.toMatchObject({ code: "refused", message });
    await expect(save({ file: "chat-one-in-r", path: join(folder, "x.txt") })).rejects.toMatchObject({ code: "refused", message });
    expect(readdirSync(folder)).toEqual([]);
  });

  it("a --path that ends in a separator names a folder, never the file's name, whether the folder is there or not", async () => {
    // Before, resolve() dropped the slash: "--path downloads/" with no downloads folder left a file named downloads.
    // Before, a missing one hinted --dir <that folder>, which then failed "No such file or folder": none is hinted.
    const missing = join(dir, "newfolder");
    const refused = await callApi(ctx, "file.save", { file: "chat-one-in-r", path: `${missing}/` }).catch((error: unknown) => error);
    expect(refused).toMatchObject({ code: "not_found", message: `No such folder: ${missing} (make it first, or name a file in a folder that is there)` });
    expect((refused as { details?: unknown }).details).toBeUndefined();
    const file = join(dir, "slash.txt");
    writeFileSync(file, "x");
    await expect(callApi(ctx, "file.save", { file: "chat-one-in-r", path: `${file}/`, force: true })).rejects.toMatchObject({
      code: "not_found", message: `${file} is a file, not a folder: name a file in a folder that is there`,
    });
    expect(readdirSync(dir)).not.toContain("newfolder");
    expect(readFileSync(file, "utf8")).toBe("x");
  });

  it("a voice message goes into --dir under the name Ghostly makes for it, never the sender's", async () => {
    const folder = join(dir, "voice");
    mkdirSync(folder);
    // Named from its row's time, as the apps' Download names it, not the time its sender says.
    const name = voiceDownloadName("audio/webm", 1_700_000_005_000);
    expect(await callApi(ctx, "file.save", { file: "chat-one-in-v", dir: folder })).toMatchObject({ path: join(folder, name) });
    expect(readdirSync(folder)).toEqual([name]);
    // Found among the chat's newest: its whole history is not read.
    expect(node.messagePage).toHaveBeenCalledWith({ linkId: "chat-one", limit: 200 });
    expect(node.getMessages).not.toHaveBeenCalled();
  });

  it("a voice message older than the chat's newest is named from its row all the same, read among the file rows only", async () => {
    await fileStore.put({
      id: "chat-one-in-old", linkId: "chat-one", blob: new Blob(["old"]), createdAt: 1, direction: "in",
      metadata: { name: "old.webm", size: 3, mime: "audio/webm", timestamp: 1_600_000_000_000, voice: { duration: 1_000, peaks: [] } },
      transfer: { state: "done", transferred: 3, size: 3 },
    } as never);
    const folder = join(dir, "old");
    mkdirSync(folder);
    const name = voiceDownloadName("audio/webm", 1_600_000_005_000);
    expect(await callApi(ctx, "file.save", { file: "chat-one-in-old", dir: folder })).toMatchObject({ path: join(folder, name) });
    // The messages that carry a file (the store's file index), never the whole history: 1 s at 100,000 messages.
    expect(node.fileMessages).toHaveBeenCalledWith("chat-one");
    expect(node.getMessages).not.toHaveBeenCalled();
  });

  it("two voice messages of one second both go into --dir: the second under a free name, as a browser's Download picks", async () => {
    const folder = join(dir, "same-second");
    mkdirSync(folder);
    for (const [id, at] of [["chat-one-in-va", 1_760_000_000_100], ["chat-one-in-vb", 1_760_000_000_900], ["chat-one-in-vc", 1_760_000_000_500]] as const) {
      await fileStore.put({
        id, linkId: "chat-one", blob: new Blob([id]), createdAt: 1, direction: "in",
        metadata: { name: `${id}.webm`, size: id.length, mime: "audio/webm", timestamp: at, voice: { duration: 4_200, peaks: [] } },
        transfer: { state: "done", transferred: id.length, size: id.length },
      } as never);
    }
    const name = voiceDownloadName("audio/webm", 1_760_000_000_100), stem = name.slice(0, -".webm".length);
    expect(await callApi(ctx, "file.save", { file: "chat-one-in-va", dir: folder })).toMatchObject({ path: join(folder, name) });
    expect(await callApi(ctx, "file.save", { file: "chat-one-in-vb", dir: folder })).toMatchObject({ path: join(folder, `${stem} (2).webm`) });
    expect(await callApi(ctx, "file.save", { file: "chat-one-in-vc", dir: folder })).toMatchObject({ path: join(folder, `${stem} (3).webm`) });
    expect(readFileSync(join(folder, name), "utf8")).toBe("chat-one-in-va");
    expect(readFileSync(join(folder, `${stem} (2).webm`), "utf8")).toBe("chat-one-in-vb");
    expect(readFileSync(join(folder, `${stem} (3).webm`), "utf8")).toBe("chat-one-in-vc");
    // A --path the user named is never renamed: there it is still a confirm.
    await expect(callApi(ctx, "file.save", { file: "chat-one-in-vb", path: join(folder, name) })).rejects.toMatchObject({ code: "confirm" });
  });

  it("a voice message steps past a folder of its name in --dir as past a file; a --path folder is still refused", async () => {
    const folder = join(dir, "voice-folders");
    mkdirSync(folder);
    const name = voiceDownloadName("audio/webm", 1_700_000_005_000), stem = name.slice(0, -".webm".length);
    // A folder at its name and at its next one, a file at the one after.
    mkdirSync(join(folder, name));
    mkdirSync(join(folder, `${stem} (2).webm`));
    writeFileSync(join(folder, `${stem} (3).webm`), "other");
    // Before, it stopped at the first folder: "is a folder: use --dir <that folder>".
    expect(await callApi(ctx, "file.save", { file: "chat-one-in-v", dir: folder })).toMatchObject({ path: join(folder, `${stem} (4).webm`) });
    expect(readFileSync(join(folder, `${stem} (4).webm`), "utf8")).toBe("MZ");
    expect(readFileSync(join(folder, `${stem} (3).webm`), "utf8")).toBe("other");
    await expect(callApi(ctx, "file.save", { file: "chat-one-in-v", path: join(folder, name) })).rejects.toMatchObject({ code: "bad_request", details: { dir: join(folder, name) } });
  });

  it("a second file of one name in --dir is a confirm that names both ways out: --force replaces, --path keeps both", async () => {
    const folder = join(dir, "same-name");
    mkdirSync(folder);
    writeFileSync(join(folder, "report.txt"), "first");
    writeFileSync(join(folder, "report (2).txt"), "second");
    // Before, it said only "pass --force", and that replaced the other file with this one.
    await expect(callApi(ctx, "file.save", { file: "chat-one-in-r", dir: folder })).rejects.toMatchObject({
      code: "confirm",
      message: `${join(folder, "report.txt")} exists: pass --force (force: true over the socket) to replace it, or --path '${join(folder, "report (3).txt")}' (path over the socket) to keep both`,
      details: { path: join(folder, "report (3).txt") },
    });
    expect(readFileSync(join(folder, "report.txt"), "utf8")).toBe("first");
    expect(readdirSync(folder).sort()).toEqual(["report (2).txt", "report.txt"]);
    // A --path the user named is theirs: replacing it is the one way out there.
    await expect(callApi(ctx, "file.save", { file: "chat-one-in-r", path: join(folder, "report.txt") })).rejects.toMatchObject({
      code: "confirm", message: `${join(folder, "report.txt")} exists: pass --force (force: true over the socket) to replace it`,
    });
  });

  it("the name it offers to keep both of a long name fits a folder's entry, and saves", async () => {
    // 84 CJK characters + .pdf: 256 bytes, saved as 83 (253). Before, " (2)" made the offer 257 bytes: its stat failed
    // ENAMETOOLONG, read as free, and the offered --path failed "too long for this file system".
    const name = `${"文".repeat(84)}.pdf`;
    await fileStore.put({
      id: "chat-one-in-long", linkId: "chat-one", blob: new Blob(["long"]), createdAt: 1, direction: "in",
      metadata: { name, size: 4, mime: "application/pdf", timestamp: 1 },
      transfer: { state: "done", transferred: 4, size: 4 },
    } as never);
    const folder = join(dir, "long-name");
    mkdirSync(folder);
    const saved = `${"文".repeat(83)}.pdf`, offered = `${"文".repeat(82)} (2).pdf`;
    expect(await callApi(ctx, "file.save", { file: "chat-one-in-long", dir: folder })).toMatchObject({ path: join(folder, saved) });
    const refused = await callApi(ctx, "file.save", { file: "chat-one-in-long", dir: folder }).catch((error: unknown) => error);
    expect(refused).toMatchObject({ code: "confirm", details: { path: join(folder, offered) } });
    expect(await callApi(ctx, "file.save", { file: "chat-one-in-long", path: (refused as { details: { path: string } }).details.path })).toMatchObject({ path: join(folder, offered) });
    expect(readdirSync(folder).sort()).toEqual([offered, saved].sort());
  });

  it("the paths its hints suggest paste into a shell as one word: quoted, raw in details; one with a ' only there", async () => {
    // Before, "--path /x/report (2).txt" was a syntax error at "(" in bash and zsh, and a name with spaces two words.
    const quoted = (path: string) => `'${path}'`;
    const spaced = join(dir, "here and there");
    mkdirSync(spaced);
    writeFileSync(join(spaced, "report.txt"), "first");
    await expect(callApi(ctx, "file.save", { file: "chat-one-in-r", dir: spaced })).rejects.toMatchObject({
      code: "confirm",
      message: `${join(spaced, "report.txt")} exists: pass --force (force: true over the socket) to replace it, or --path ${quoted(join(spaced, "report (2).txt"))} (path over the socket) to keep both`,
      details: { path: join(spaced, "report (2).txt") },
    });
    // A ' quoted as '\'' read '\\'' in the JSON answer: pasted, the quote ended there and the rest of the path ran.
    const folder = join(dir, "it's here");
    mkdirSync(folder);
    writeFileSync(join(folder, "report.txt"), "first");
    await expect(callApi(ctx, "file.save", { file: "chat-one-in-r", dir: folder })).rejects.toMatchObject({
      code: "confirm",
      message: `${join(folder, "report.txt")} exists: pass --force (force: true over the socket) to replace it, or --path <the one in details.path> (path over the socket) to keep both`,
      details: { path: join(folder, "report (2).txt") },
    });
    await expect(callApi(ctx, "file.save", { file: "chat-one-in-r", path: folder })).rejects.toMatchObject({
      code: "bad_request", message: `${folder} is a folder: name a file, or use --dir <the one in details.dir> (dir over the socket)`, details: { dir: folder },
    });
  });

  it("a hint's path, copied from the answer as the terminal shows it, pastes as that one path or is not offered", async () => {
    // The sender names the file. Its keep-both path was quoted as '…'\''…', which the JSON answer prints as '…'\\''…':
    // pasted, the quote ended at the `'` and the rest of the name ran as commands.
    const folder = join(dir, "pasted");
    mkdirSync(folder);
    const name = "x'; touch PWNED; 'y.txt";
    await fileStore.put({
      id: "chat-one-in-q", linkId: "chat-one", blob: new Blob(["q"]), createdAt: 1, direction: "in",
      metadata: { name, size: 1, mime: "text/plain", timestamp: 1 }, transfer: { state: "done", transferred: 1, size: 1 },
    } as never);
    writeFileSync(join(folder, name), "first");
    const odd = join(dir, "it's \"a\" \\folder"), dollar = join(dir, "a (b) $HOME `id` folder");
    mkdirSync(odd);
    mkdirSync(dollar);
    const cases = [
      [{ file: "chat-one-in-q", dir: folder }, "--path"],
      [{ file: "chat-one-in-r", path: odd }, "--dir"],
      [{ file: "chat-one-in-r", path: dollar }, "--dir"],
    ] as const;
    const pastes: { hint: string; meant: string }[] = [];
    for (const [params, flag] of cases) {
      const failure = asCliError(await callApi(ctx, "file.save", params).then(() => { throw new Error("saved"); }, (error: unknown) => error));
      // What the terminal shows is the JSON line, its escapes as printed: the word after the flag, up to "(… over the socket)".
      const hint = new RegExp(`${flag} (.*) \\(\\w+ over the socket\\)`).exec(jsonOut({ error: failure.toJSON() }))![1]!;
      const meant = Object.values(failure.details!);
      expect(meant).toHaveLength(1);
      if (hint.startsWith("<")) continue; // no word to paste: the path is in details
      pastes.push({ hint, meant: meant[0] as string });
    }
    for (const { hint, meant } of pastes) expect(pasted(hint), hint).toEqual([meant]);
    expect(pastes.map(({ meant }) => meant)).toEqual([dollar]);
    expect(readdirSync(folder)).toEqual([name]);
  });

  it("a voice message whose sender claims a time no date can hold is named from its row's time, never NaN", async () => {
    const folder = join(dir, "far");
    mkdirSync(folder);
    const name = voiceDownloadName("audio/webm", 1_700_000_100_000);
    expect(await callApi(ctx, "file.save", { file: "chat-one-in-far", dir: folder })).toMatchObject({ path: join(folder, name) });
    expect(readdirSync(folder)).toEqual([name]);
  });

  it("an empty --path or --dir is a usage error", () => {
    const params = (argv: string[]) => {
      const command = COMMANDS["file save"];
      const parsed = parseArgs(argv, command.options ?? {});
      return command.params!(parsed, positionals(command, parsed.positionals));
    };
    expect(() => params(["chat-one-in-r", "--path", ""])).toThrow(expect.objectContaining({ code: "usage", message: "--path needs a file" }));
    expect(() => params(["chat-one-in-r", "--dir", ""])).toThrow(expect.objectContaining({ code: "usage", message: "--dir needs a folder" }));
    expect(params(["chat-one-in-r", "--path", "out.txt"])).toMatchObject({ path: join(process.cwd(), "out.txt") });
    // The separator that makes it a folder reaches the daemon.
    expect(params(["chat-one-in-r", "--path", "downloads/"])).toMatchObject({ path: `${join(process.cwd(), "downloads")}/` });
  });
});
