import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createProfileKey } from "@ghostly/browser/shared/profileKey";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { childEnv, dropSecretEnv } from "../src/childEnv";
import { main } from "../src/main";
import { streamFfmpeg } from "../src/voicePeaks";
import { home } from "./support/cli";
// covers: headless.daemon, headless.cli

/** What `spawn` was asked to start. A detached daemon is not started (a child that exited at once stands in); anything else runs for real. */
const spawned = vi.hoisted(() => [] as { command: string; args: readonly string[]; options: { detached?: boolean; env?: NodeJS.ProcessEnv } }[]);
vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  const { EventEmitter: Emitter } = await import("node:events");
  return {
    ...real,
    spawn: (command: string, args: readonly string[], options: { detached?: boolean; env?: NodeJS.ProcessEnv }) => {
      spawned.push({ command, args, options });
      if (!options?.detached) return real.spawn(command, args as string[], options as never);
      return Object.assign(new Emitter(), { exitCode: 1, signalCode: null, pid: undefined, unref() {} });
    },
  };
});

const BACKUP_PASSPHRASE = "correct horse battery staple";
const PROFILE_PASSPHRASE = "solar meadow granite lantern";

/** No child the CLI starts carries passphrases meant only for opening a backup or profile store. */
describe("passphrase environment cleanup for child processes", () => {
  let beforeBackup: string | undefined;
  let beforeProfile: string | undefined;
  beforeEach(() => {
    beforeBackup = process.env.GHOSTLY_BACKUP_PASSPHRASE;
    beforeProfile = process.env.GHOSTLY_PROFILE_PASSPHRASE;
    process.env.GHOSTLY_BACKUP_PASSPHRASE = BACKUP_PASSPHRASE;
    process.env.GHOSTLY_PROFILE_PASSPHRASE = PROFILE_PASSPHRASE;
    spawned.length = 0;
  });
  afterEach(() => {
    if (beforeBackup === undefined) delete process.env.GHOSTLY_BACKUP_PASSPHRASE;
    else process.env.GHOSTLY_BACKUP_PASSPHRASE = beforeBackup;
    if (beforeProfile === undefined) delete process.env.GHOSTLY_PROFILE_PASSPHRASE;
    else process.env.GHOSTLY_PROFILE_PASSPHRASE = beforeProfile;
  });

  it("daemon --detach starts an unsealed daemon with an environment that lacks both passphrases, and forwards GHOSTLY_PROFILE_PASSPHRASE only when profile-key.json is present", async () => {
    const dir = home("detach-env");
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try { await expect(main(["--home", dir, "daemon", "--detach", "--timeout", "1"])).rejects.toThrow(/did not start/); } finally { write.mockRestore(); }
    const daemon = spawned.find((call) => call.options.detached && call.args.includes("daemon"));
    const env = daemon?.options.env ?? {};
    // Names only: a failure prints no values from the environment.
    expect(Object.keys(env)).not.toContain("GHOSTLY_BACKUP_PASSPHRASE");
    expect(Object.keys(env)).not.toContain("GHOSTLY_PROFILE_PASSPHRASE");
    expect(env.GHOSTLY_DAEMON_DETACHED).toBe("1");
    expect(env.PATH).toBe(process.env.PATH);
    expect(process.env.GHOSTLY_BACKUP_PASSPHRASE).toBe(BACKUP_PASSPHRASE);
    expect(process.env.GHOSTLY_PROFILE_PASSPHRASE).toBe(PROFILE_PASSPHRASE);

    spawned.length = 0;
    // A real record: `daemon --detach` checks the passphrase against it before it starts the child.
    writeFileSync(join(dir, "profiles", "default", "profile-key.json"), JSON.stringify((await createProfileKey(PROFILE_PASSPHRASE, "")).record), { mode: 0o600 });
    const writeSealed = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try { await expect(main(["--home", dir, "daemon", "--detach", "--timeout", "1"])).rejects.toThrow(/did not start/); } finally { writeSealed.mockRestore(); }
    const sealedDaemon = spawned.find((call) => call.options.detached && call.args.includes("daemon"));
    const sealedEnv = sealedDaemon?.options.env ?? {};
    expect(Object.keys(sealedEnv)).not.toContain("GHOSTLY_BACKUP_PASSPHRASE");
    expect(sealedEnv.GHOSTLY_PROFILE_PASSPHRASE).toBe(PROFILE_PASSPHRASE);
  });

  it("ffmpeg, started by the daemon to read a voice note, runs without either passphrase", async () => {
    const dir = home("ffmpeg-env");
    const ffmpeg = join(dir, "ffmpeg");
    writeFileSync(ffmpeg, "#!/bin/sh\nenv > \"$0.env\"\nexit 1\n");
    chmodSync(ffmpeg, 0o755);
    await expect(streamFfmpeg(join(dir, "voice.ogg"), { start() {}, push: () => true }, ffmpeg)).rejects.toThrow();
    const env = readFileSync(`${ffmpeg}.env`, "utf8"), names = env.split("\n").map((line) => line.split("=")[0]);
    // Names only: a failure prints no values from the environment.
    expect(names).toContain("PATH");
    expect(names).not.toContain("GHOSTLY_BACKUP_PASSPHRASE");
    expect(names).not.toContain("GHOSTLY_PROFILE_PASSPHRASE");
    expect(env.includes(BACKUP_PASSPHRASE)).toBe(false);
    expect(env.includes(PROFILE_PASSPHRASE)).toBe(false);
  });

  it("one-shot profile opens drop GHOSTLY_PROFILE_PASSPHRASE from process.env once the store is open", async () => {
    const dir = home("oneshot-drop-env");
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      expect(await main(["--home", dir, "profile", "show"])).toBe(0);
    } finally {
      write.mockRestore();
    }
    expect(process.env.GHOSTLY_PROFILE_PASSPHRASE).toBeUndefined();
  });

  it("childEnv leaves out SECRET_ENV and keeps the rest; dropSecretEnv removes them from an environment in place", () => {
    const env = {
      PATH: "/bin",
      GHOSTLY_BACKUP_PASSPHRASE: BACKUP_PASSPHRASE,
      GHOSTLY_PROFILE_PASSPHRASE: PROFILE_PASSPHRASE,
      GHOSTLY_WEBHOOK: "http://127.0.0.1:1/hook",
      GHOSTLY_PROFILE: "bot",
    };
    expect(childEnv(env)).toEqual({ PATH: "/bin", GHOSTLY_PROFILE: "bot" });
    expect(env.GHOSTLY_BACKUP_PASSPHRASE).toBe(BACKUP_PASSPHRASE);
    expect(env.GHOSTLY_PROFILE_PASSPHRASE).toBe(PROFILE_PASSPHRASE);
    dropSecretEnv(env);
    expect(env).toEqual({ PATH: "/bin", GHOSTLY_PROFILE: "bot" });
  });
});
