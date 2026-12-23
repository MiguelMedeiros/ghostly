import type { LinkView } from "@ghostly/browser/shared/types";
import { describe, expect, it } from "vitest";
import { inviterAnswered } from "../src/api";
import { CliError } from "../src/errors";
import { oneShotJoinWait } from "../src/main";

const session = (get: (params: { chat: string }) => Promise<unknown> = async () => ({ id: "c1", stage: "waiting" })) => ({
  call: async (method: string, params?: unknown) => method === "chat.get" ? get(params as { chat: string }) : Promise.reject(new Error(method)),
});

describe("one-shot invite join", () => {
  it("says the chat did not pair while the inviter is away, and the next step", async () => {
    const { answer, note } = await oneShotJoinWait(session(), { chat: "c1", paired: false, stage: "waiting" }, "a");
    expect(answer).toEqual({ chat: "c1", paired: false, stage: "waiting" });
    expect(note).toBe("Not paired yet: the inviter's app is offline. It pairs when both are online: keep this profile running (ghostly daemon --detach), then ghostly chat wait a --until paired");
  });

  it("names the chat by its id when it has no label one can type as is", async () => {
    const s = session(async () => { throw new Error("gone"); });
    expect(await oneShotJoinWait(s, { chat: "c1", paired: false, stage: null }, "Bob Smith")).toMatchObject({ answer: { chat: "c1", paired: false, stage: null }, note: expect.stringMatching(/chat wait c1 --until paired$/) });
  });

  it("names the chat by its id when its label is one word a shell reads otherwise", async () => {
    // Found in a bug hunt: only a space sent the note to the id, so `--label "O'Brien"` read `chat wait O'Brien`, which
    // a shell holds for a closing quote, `$work` named no chat, and a backtick ran a command when pasted.
    for (const label of ["O'Brien", "$work", "`id`", "a(b)", "bob&"]) {
      expect((await oneShotJoinWait(session(), { chat: "c1", paired: false, stage: "waiting" }, label)).note).toMatch(/ghostly chat wait c1 --until paired$/);
    }
  });

  it("names the chat by its id when its label names another chat too", async () => {
    // Found in a bug hunt: a second join with the same `--label alice` (a new invite after one that never paired) was
    // told `chat wait alice --until paired`, which answered that "alice" names more than one chat.
    const s = session(async ({ chat }) => {
      if (chat === "c2") return { id: "c2", stage: "failed" };
      throw new CliError("bad_request", `${JSON.stringify(chat)} names more than one chat: use its id`);
    });
    expect((await oneShotJoinWait(s, { chat: "c2", paired: false, stage: "failed" }, "alice")).note).toMatch(/ghostly chat wait c2 --until paired$/);
  });

  it("says a paired chat paired, without a note", async () => {
    // `invite.join`'s stage is the engine's (`pairingProgress`), not the chat summary's, which is null once paired: `live`.
    expect(await oneShotJoinWait(session(), { chat: "c1", paired: true, stage: "live" })).toEqual({ answer: { chat: "c1", paired: true, stage: "live" } });
  });
});

describe("when a one-shot joiner may leave (api.ts invite.join)", () => {
  const link = (stage: string | null, live = false) => ({
    pairingProgress: stage === null ? undefined : { role: "joiner", stage, since: 0, startedAt: 0, attempt: 1 },
    textDelivery: live ? "stream" : "dht", dataLink: live ? "open" : "closed", profile: undefined,
  }) as unknown as LinkView;

  it("not while its knock is unanswered, though it has the inviter's key from the invite", () => {
    // Found in a bug hunt: the join answered `paired` a second after its knock and left, and its goodbye replaced the
    // knock on the relays before the inviter read it: the inviter's chat stayed `waiting` ("Nobody joined this chat yet").
    for (const stage of ["resolving", "knocking", "failed"]) expect(inviterAnswered(link(stage)), stage).toBe(false);
  });

  it("once the inviter answered, the chat is live or on the DHT, or it paired before (no first pairing under way)", () => {
    for (const stage of ["answering", "connecting", "live", "on-dht", null]) expect(inviterAnswered(link(stage)), String(stage)).toBe(true);
    expect(inviterAnswered(link("knocking", true))).toBe(true);
  });
});
