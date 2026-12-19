import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { profilePaths } from "../src/profiles";
import { dhtOnlyChat, dhtOnlyNotice, waitNotice } from "../src/waitNotice";
import { ghostly, home, ok, Running } from "./support/cli";
// covers: headless.cli

/**
 * A command that waits (`send --wait`, `chat wait`, `file wait`) and Ctrl-C (agents#2354). On a terminal it says on
 * stderr what it waits for; on a pipe nothing. Ctrl-C ends it with one line saying what became of what it waited on,
 * the `interrupted` error and exit 130, a one-shot's profile closed first. It used to show nothing for up to 300 s,
 * end on Ctrl-C with no word, and leave the one-shot's `daemon.lock` behind.
 */
describe("a wait on a terminal, and Ctrl-C", { timeout: 120_000 }, () => {
  const dir = home("wait-interrupt");
  const paths = profilePaths(dir, "default");
  // stderr taken for a terminal's: the CLI reads `process.stderr.isTTY`, which a test's pipe never is.
  const tty = join(dir, "tty-stderr.cjs");
  const onTty = { NODE_OPTIONS: `--require "${tty}"` };
  const running: Running[] = [];
  const start = (args: string[], env: NodeJS.ProcessEnv = {}) => { const r = new Running(["--home", dir, ...args], env); running.push(r); return r; };
  const said = async (r: Running, text: string, ms = 30_000) => {
    const until = Date.now() + ms;
    while (!r.stderr.includes(text)) {
      if (r.child.exitCode !== null || Date.now() > until) throw new Error(`not said: ${text}\nstderr: ${r.stderr}\nstdout: ${JSON.stringify(r.lines)}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };
  const lockFiles = () => readdirSync(paths.dir).filter((name) => name.startsWith("daemon.lock"));

  beforeAll(async () => {
    writeFileSync(tty, "Object.defineProperty(process.stderr, \"isTTY\", { value: true });\n");
    // A chat whose contact never comes: an invite nobody joins.
    ok(await ghostly(["--home", dir, "invite", "create", "--label", "solo"]));
  }, 60_000);
  afterAll(async () => { await Promise.all(running.map((r) => r.stop())); });

  it("a one-shot chat wait says what it waits for; Ctrl-C ends it with a line, exit 130 and its profile released", async () => {
    const wait = start(["chat", "wait", "solo", "--until", "paired", "--timeout", "60"], onTty);
    await said(wait, "ghostly: waiting for chat solo to be paired (up to 60 s; Ctrl-C stops waiting)\n");
    expect(lockFiles()).toContain("daemon.lock");
    wait.child.kill("SIGINT");
    expect(await wait.exited(15_000)).toBe(130);
    expect(wait.stderr).toContain("ghostly: stopped waiting (Ctrl-C): chat solo was not paired yet\n");
    expect(wait.lines).toEqual([{ error: { code: "interrupted", message: "Stopped waiting (Ctrl-C): chat solo was not paired yet", details: { method: "chat.wait" } } }]);
    // Released as `daemon` releases it: no lock, no start mark.
    expect(lockFiles()).toEqual([]);
  });

  it("on a pipe it says nothing while it waits; a one-shot send stopped with Ctrl-C says the message still goes, and it does", async () => {
    const send = start(["send", "solo", "kept on Ctrl-C", "--wait", "delivered", "--timeout", "60"]);
    // Well past the moment a terminal is told (WAIT_NOTICE_MS), with the profile open.
    const until = Date.now() + 20_000;
    while (!lockFiles().includes("daemon.lock") && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 100));
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect(send.child.exitCode).toBeNull();
    expect(send.stderr).not.toContain("waiting for");
    send.child.kill("SIGINT");
    expect(await send.exited(15_000)).toBe(130);
    expect(send.stderr).toContain("ghostly: stopped waiting (Ctrl-C): it is kept here and goes with this profile's next command, or keep it online with `ghostly daemon --detach`\n");
    expect((send.lines[0]?.error as { code?: string } | undefined)?.code).toBe("interrupted");
    expect(lockFiles()).toEqual([]);
    const history = ok(await ghostly(["--home", dir, "chat", "history", "solo"])) as { messages: { text: string }[] };
    expect(history.messages.map((m) => m.text)).toContain("kept on Ctrl-C");
  });

  // `timeout 30 ghostly send …`, a service manager's stop, a closed terminal or SSH session: it ended on the spot with
  // nothing on stdout or stderr, its `daemon.lock` left behind, and a bot that saw no answer sent the text again.
  it.each([["SIGTERM", 143], ["SIGHUP", 129]] as const)("a one-shot send stopped with %s answers as Ctrl-C does, exit %i, its profile released", async (signal, code) => {
    const send = start(["send", "solo", `kept on ${signal}`, "--wait", "delivered", "--timeout", "60"]);
    const until = Date.now() + 20_000;
    while (!lockFiles().includes("daemon.lock") && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 100));
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect(send.child.exitCode).toBeNull();
    send.child.kill(signal);
    expect(await send.exited(15_000)).toBe(code);
    const words = `stopped waiting (${signal}): it is kept here and goes with this profile's next command, or keep it online with \`ghostly daemon --detach\``;
    expect(send.stderr).toContain(`ghostly: ${words}\n`);
    expect(send.lines).toEqual([{ error: { code: "interrupted", message: words[0].toUpperCase() + words.slice(1), details: { method: "chat.send" } } }]);
    expect(lockFiles()).toEqual([]);
    const history = ok(await ghostly(["--home", dir, "chat", "history", "solo"])) as { messages: { text: string }[] };
    expect(history.messages.map((m) => m.text)).toContain(`kept on ${signal}`);
  });

  // A one-shot's own default waits are in "knows the waits a one-shot does by default" below: on this chat, which nobody
  // joined, a file send without --wait answers at once.
  it("a one-shot file send that waits says so too; Ctrl-C says the file still goes once it is in the chat", async () => {
    const path = join(dir, "notes.txt");
    writeFileSync(path, "kept on Ctrl-C\n");
    const send = start(["file", "send", "solo", path, "--wait", "sent"], onTty);
    await said(send, "ghostly: copying notes.txt into the profile, then waiting for it to go out to solo (up to 300 s, or 30 s in a group; Ctrl-C stops the send while it is copied in, then only the waiting)\n");
    send.child.kill("SIGINT");
    expect(await send.exited(15_000)).toBe(130);
    expect(send.stderr).toContain("ghostly: stopped waiting (Ctrl-C): notes.txt was not sent to solo if it was still being copied in; if it was in the chat or group, it is kept here and goes with this profile's next command, or keep it online with `ghostly daemon --detach` (ghostly file list solo says which)\n");
    expect(lockFiles()).toEqual([]);
    // A few bytes are copied in at once: this one was in the chat, as the list says.
    const files = ok(await ghostly(["--home", dir, "file", "list", "solo"])) as { files: { file: { name: string } }[] };
    expect(files.files.map((f) => f.file.name)).toContain("notes.txt");
  });

  it("through a daemon, Ctrl-C ends the command (exit 130) and the daemon runs on; the daemon's own Ctrl-C still stops it, exit 0", async () => {
    const daemon = start(["daemon"]);
    await daemon.waitFor((line) => line.daemon === "ready");
    const send = start(["send", "solo", "through the daemon", "--wait", "delivered", "--timeout", "60"], onTty);
    await said(send, "ghostly: waiting for solo's app to confirm it (up to 60 s; Ctrl-C stops waiting, it still goes)\n");
    send.child.kill("SIGINT");
    expect(await send.exited(15_000)).toBe(130);
    expect(send.stderr).toContain("ghostly: stopped waiting (Ctrl-C): it is kept here and still goes by itself while this profile is online\n");
    expect(ok(await ghostly(["--home", dir, "daemon", "status"])).running).toBe(true);
    daemon.child.kill("SIGINT");
    expect(await daemon.exited(30_000)).toBe(0);
    expect(existsSync(paths.lock)).toBe(false);
  });
});

describe("what a wait says", () => {
  it("names what each kind waits for, and what Ctrl-C leaves", () => {
    expect(waitNotice("chat.send", { chat: "bob", wait: "none" }, "daemon")).toBeNull();
    expect(waitNotice("chat.list", {}, "one-shot")).toBeNull();
    expect(waitNotice("chat.send", { chat: "bob", wait: "sent" }, "one-shot")?.waiting).toBe("waiting for it to go out to bob (up to 30 s; Ctrl-C stops waiting, it still goes)");
    expect(waitNotice("group.send", { group: "crew", wait: "sent", timeout: 5 }, "daemon")?.waiting).toBe("waiting for a member's edge in group crew to take it (up to 5 s; Ctrl-C stops waiting, it still goes)");
    expect(waitNotice("chat.forward", { chat: "bob", to: ["ann", "cy"], wait: "sent" }, "daemon")?.waiting).toBe("waiting for it to go out to ann, cy (up to 30 s; Ctrl-C stops waiting, it still goes)");
    expect(waitNotice("file.wait", { file: "f1" }, "daemon")).toEqual({
      waiting: "waiting for file f1's transfer to end (up to 300 s; Ctrl-C stops waiting; the transfer goes on while this profile is online)",
      stopped: "file f1's transfer goes on while this profile is online",
    });
    expect(waitNotice("file.save", { file: "f1", wait: true, timeout: 9 }, "one-shot")?.waiting).toContain("up to 9 s");
    // A null wait is left out, as the socket reads it: the one-shot's own wait, and its notice.
    expect(waitNotice("chat.send", { chat: "bob", wait: null }, "one-shot")).toEqual(waitNotice("chat.send", { chat: "bob" }, "one-shot"));
    expect(waitNotice("chat.send", { chat: "bob", wait: null }, "one-shot")).not.toBeNull();
  });

  it("names a chat's state in words that read: --until text is a chat that can carry text", () => {
    // It read "waiting for chat bob to be text", and Ctrl-C "chat bob was not text yet".
    expect(waitNotice("chat.wait", { chat: "bob", until: "text" }, "daemon")).toEqual({
      waiting: "waiting for chat bob to carry text (up to 60 s; Ctrl-C stops waiting)",
      stopped: "chat bob could not carry text yet",
    });
    expect(waitNotice("chat.wait", { chat: "bob" }, "daemon")).toEqual({ waiting: "waiting for chat bob to be live (up to 60 s; Ctrl-C stops waiting)", stopped: "chat bob was not live yet" });
    expect(waitNotice("chat.wait", { chat: "bob", until: "paired" }, "daemon")?.stopped).toBe("chat bob was not paired yet");
    // A one-shot join by a group's link waits to be let in; through a daemon it answers at once.
    expect(waitNotice("group.join", { link: "x" }, "one-shot")).toEqual({ waiting: "waiting for a member's app to let this profile in (up to 60 s; Ctrl-C stops waiting)", stopped: "not let in yet: the knock goes on while this profile is running (ghostly daemon --detach)" });
    expect(waitNotice("group.join", { link: "x" }, "daemon")).toBeNull();
    // A one-shot invite join waits for the inviter's answer (it waited 60 s with nothing said, and Ctrl-C named no wait).
    expect(waitNotice("invite.join", { invite: "x", label: "bob" }, "one-shot")).toEqual({ waiting: "waiting for the inviter's app to answer (up to 60 s; Ctrl-C stops waiting)", stopped: "not paired yet: the knock goes on while this profile is running (ghostly daemon --detach), then ghostly chat wait bob --until paired" });
    expect(waitNotice("invite.join", { invite: "x", label: "O'Brien" }, "one-shot")?.stopped).toMatch(/chat wait <chat> --until paired$/);
    expect(waitNotice("invite.join", { invite: "x" }, "daemon")).toBeNull();
  });

  it("knows the waits a one-shot does by default, with no --wait, and that a daemon answers those at once", () => {
    expect(waitNotice("file.send", { chat: "bob", path: "/f" }, "one-shot")?.waiting).toBe("copying f into the profile, then waiting for it to go out to bob (up to 300 s, or 30 s in a group; Ctrl-C stops the send while it is copied in, then only the waiting)");
    // A group named without `group:` is told only by the engine: a group's file waits 30 s for an edge, a chat's 300 s.
    expect(waitNotice("file.send", { chat: "crew", path: "/f" }, "one-shot")).toEqual({
      waiting: "copying f into the profile, then waiting for it to go out to crew (up to 300 s, or 30 s in a group; Ctrl-C stops the send while it is copied in, then only the waiting)",
      stopped: "f was not sent to crew if it was still being copied in; if it was in the chat or group, it is kept here and goes with this profile's next command, or keep it online with `ghostly daemon --detach` (ghostly file list crew says which)",
    });
    expect(waitNotice("chat.react", { chat: "bob", message: "m", emoji: "👍" }, "one-shot")?.waiting).toBe("waiting for bob's app to confirm it (up to 30 s; Ctrl-C stops waiting, it still goes)");
    expect(waitNotice("chat.pin", { chat: "bob", message: "m", timeout: 5 }, "one-shot")?.waiting).toBe("waiting for bob's app to confirm it (up to 5 s; Ctrl-C stops waiting, it still goes)");
    expect(waitNotice("group.react", { group: "crew", message: "m", emoji: "👍" }, "one-shot")?.waiting).toBe("waiting for a member's edge in group crew to take it (up to 30 s; Ctrl-C stops waiting, it still goes)");
    expect(waitNotice("group.link", { group: "crew", on: true, reset: true }, "one-shot")?.waiting).toBe("waiting for a member's edge in group crew to take it (up to 30 s; Ctrl-C stops waiting, it still goes)");
    expect(waitNotice("group.link", { group: "crew", on: false, reset: false }, "one-shot")).not.toBeNull();
    expect(waitNotice("group.link", { group: "crew", on: true, reset: false }, "one-shot")).toBeNull();
    expect(waitNotice("chat.delete", { chat: "bob", message: "m", everyone: true }, "one-shot")).not.toBeNull();
    expect(waitNotice("chat.pin", { chat: "group:crew", message: "m" }, "one-shot")?.waiting).toBe("waiting for a member's edge in group crew to take it (up to 30 s; Ctrl-C stops waiting, it still goes)");
    expect(waitNotice("file.send", { chat: "group:crew", path: "/f" }, "one-shot")?.waiting).toBe("copying f into the profile, then waiting for a member's edge in group crew to take it (up to 30 s; Ctrl-C stops the send while it is copied in, then only the waiting)");
    expect(waitNotice("task.send", { chat: "bob", title: "t" }, "one-shot")).not.toBeNull();
    expect(waitNotice("chat.send", { chat: "bob", text: "hi" }, "one-shot")?.waiting).toBe("waiting for it to go out to bob (up to 30 s; Ctrl-C stops waiting, it still goes)");
    // Asked not to wait, or through a daemon (it answers at once), or a call that never waits: nothing.
    expect(waitNotice("file.send", { chat: "bob", path: "/f", wait: "none" }, "one-shot")).toBeNull();
    expect(waitNotice("chat.delete", { chat: "bob", message: "m" }, "one-shot")).toBeNull();
    expect(waitNotice("chat.send", { chat: "bob", text: "hi" }, "daemon")).toBeNull();
  });

  it("through a daemon, a file send that is still copying the file in says so, and that Ctrl-C stops the send", () => {
    // It said nothing while the daemon copied it in (6-30 s for 1 GiB): a slow copy read as a hung daemon. Ctrl-C there
    // stops the send (fileSendClientGone.test.ts): it said "it still goes", and the user waited for a file that never came.
    expect(waitNotice("file.send", { chat: "bob", path: "/home/me/big.iso" }, "daemon")).toEqual({
      waiting: "copying big.iso into the profile before it goes to bob (Ctrl-C stops the send)",
      stopped: "big.iso was not sent to bob: send it again when you want it",
    });
    expect(waitNotice("file.send", { chat: "group:crew", path: "/f", name: "notes.txt", wait: "none" }, "daemon")?.waiting).toBe("copying notes.txt into the profile before it goes to group crew (Ctrl-C stops the send)");
  });

  it("a file send that waits for the contact says Ctrl-C stops the send while the file is copied in, and only the waiting after", () => {
    // `--wait sent` through a daemon, and a one-shot's own wait: Ctrl-C during the copy (seconds per GiB) stopped the
    // send (the daemon's `stageWhileAsked`, the one-shot's profile closing under the copy), and the line said "it is
    // kept here and still goes": nothing was in the chat, and the user waited for a file that never came.
    expect(waitNotice("file.send", { chat: "bob", path: "/home/me/big.iso", wait: "sent" }, "daemon")).toEqual({
      waiting: "copying big.iso into the profile, then waiting for it to go out to bob (up to 300 s, or 30 s in a group; Ctrl-C stops the send while it is copied in, then only the waiting)",
      stopped: "big.iso was not sent to bob if it was still being copied in; if it was in the chat or group, it is kept here and still goes by itself while this profile is online (ghostly file list bob says which)",
    });
    expect(waitNotice("file.send", { chat: "bob", path: "/f", name: "notes.txt", timeout: 20 }, "one-shot")).toEqual({
      waiting: "copying notes.txt into the profile, then waiting for it to go out to bob (up to 20 s; Ctrl-C stops the send while it is copied in, then only the waiting)",
      stopped: "notes.txt was not sent to bob if it was still being copied in; if it was in the chat or group, it is kept here and goes with this profile's next command, or keep it online with `ghostly daemon --detach` (ghostly file list bob says which)",
    });
    // A chat named in words a shell would split: the command names it quoted.
    expect(waitNotice("file.send", { chat: "Ann Lee", path: "/f", wait: "sent" }, "daemon")?.stopped).toContain("(ghostly file list 'Ann Lee' says which)");
  });

  it("a send of a text past the 256 bytes the DHT carries reads its chat, and on the DHT only says why it waits instead of that it goes", () => {
    // Its notice said "it still goes" and Ctrl-C that it "still goes by itself" (dhtOnlyLongText.test.ts runs it).
    const long = "x".repeat(300);
    expect(dhtOnlyChat("chat.send", { chat: "bob", text: long, wait: "sent" })).toBe("bob");
    expect(dhtOnlyChat("chat.send", { chat: "bob", text: ` ${"é".repeat(128)} ` })).toBeUndefined();
    expect(dhtOnlyChat("chat.send", { chat: "group:crew", text: long })).toBeUndefined();
    expect(dhtOnlyChat("chat.edit", { chat: "bob", text: long })).toBeUndefined();
    const params = { chat: "Ann Lee", text: long, wait: "sent", timeout: 6 };
    const notice = waitNotice("chat.send", params, "daemon")!;
    expect(dhtOnlyNotice(notice, "chat.send", params, { deliveryMode: "dht", peerDeliveryMode: null }, "daemon")).toEqual({
      waiting: "waiting for it to go out to Ann Lee (up to 6 s; Ctrl-C stops waiting). Longer than the 256 bytes the DHT carries, and this chat is on the DHT only: it goes once you choose a live transport (ghostly chat transport 'Ann Lee' auto), or shorten it",
      stopped: "it is kept here. Longer than the 256 bytes the DHT carries, and this chat is on the DHT only: it goes once you choose a live transport (ghostly chat transport 'Ann Lee' auto), or shorten it",
    });
    expect(dhtOnlyNotice(notice, "chat.send", params, { deliveryMode: "auto", peerDeliveryMode: "dht" }, "daemon").stopped).toBe("it is kept here. Longer than the 256 bytes the DHT carries, and the contact keeps this chat on the DHT only: it goes once they choose a live transport, or shorten it");
    // Held (`chat disconnect --hold`): it goes by itself when the hold ends, said with when and `chat connect`.
    const until = new Date(2099, 0, 2, 9, 5).getTime();
    expect(dhtOnlyNotice(notice, "chat.send", params, { deliveryMode: "dht", peerDeliveryMode: null, heldUntil: until }, "one-shot").stopped).toBe("it is kept here. Longer than the 256 bytes the DHT carries, and this chat is held on the DHT only until 2099-01-02 09:05: it goes then while this profile is online (ghostly daemon --detach), or now with ghostly chat connect 'Ann Lee'");
    // A chat that can be live: the text goes once it is, as the notice says.
    expect(dhtOnlyNotice(notice, "chat.send", params, { deliveryMode: "auto", peerDeliveryMode: null }, "daemon")).toBe(notice);
  });

  it("a pin in a 1:1 chat reads its chat, and on the DHT only says it waits for a live session instead of that it goes", () => {
    // A pin goes on a live session only: the answer and a timeout say so (pins.test.ts), and the notice on a terminal
    // said "it still goes", Ctrl-C that it "goes with this profile's next command", neither true on the DHT only.
    expect(dhtOnlyChat("chat.pin", { chat: "bob", message: "m1" })).toBe("bob");
    expect(dhtOnlyChat("chat.pin", { chat: "bob", remove: true })).toBe("bob");
    expect(dhtOnlyChat("chat.pin", { chat: "group:crew", message: "m1" })).toBeUndefined();
    expect(dhtOnlyChat("chat.react", { chat: "bob", message: "m1", emoji: "👍" })).toBeUndefined();
    const params = { chat: "Ann Lee", message: "m1" };
    const notice = waitNotice("chat.pin", params, "one-shot")!;
    expect(dhtOnlyNotice(notice, "chat.pin", params, { deliveryMode: "dht", peerDeliveryMode: null }, "one-shot")).toEqual({
      waiting: "waiting for Ann Lee's app to confirm it (up to 30 s; Ctrl-C stops waiting). A pin goes only on a live session, and this chat is on the DHT only: it goes once you choose a live transport (ghostly chat transport 'Ann Lee' auto)",
      stopped: "it is kept here. A pin goes only on a live session, and this chat is on the DHT only: it goes once you choose a live transport (ghostly chat transport 'Ann Lee' auto)",
    });
    const unpin = { chat: "bob", remove: true, wait: "confirmed" };
    expect(dhtOnlyNotice(waitNotice("chat.pin", unpin, "daemon")!, "chat.pin", unpin, { deliveryMode: "auto", peerDeliveryMode: "dht" }, "daemon").stopped)
      .toBe("it is kept here. An unpin goes only on a live session, and the contact keeps this chat on the DHT only: it goes once they choose a live transport");
    // A chat that can be live: the pin goes once it is, as the notice says.
    expect(dhtOnlyNotice(notice, "chat.pin", params, { deliveryMode: "auto", peerDeliveryMode: null }, "one-shot")).toBe(notice);
  });
});
