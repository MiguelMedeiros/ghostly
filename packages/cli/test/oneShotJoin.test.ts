import { describe, expect, it } from "vitest";
import { CliError } from "../src/errors";
import { oneShotJoinWait } from "../src/main";

/** `views`: what `chat.get` answers, one per call, the last one again; a function answers by the chat asked. */
const session = (views: unknown[] | ((params: { chat: string }) => Promise<unknown>)) => {
  let calls = 0;
  const get = typeof views === "function" ? views : async () => views[Math.min(calls++, views.length - 1)];
  return {
    // `chat wait --until paired` answers at once for a joiner: the inviter's key comes in the invite.
    call: async (method: string, params?: unknown) => method === "chat.get" ? get(params as { chat: string }) : method === "chat.wait" ? { id: "c1", stage: "knocking" } : Promise.reject(new Error(method)),
  };
};
const join = (s: ReturnType<typeof session>, chat: string, label?: string) => oneShotJoinWait(s, { chat }, label, 50, 5);

describe("one-shot invite join", () => {
  it("says the chat did not pair while the inviter is away, and the next step", async () => {
    const { answer, note } = await join(session([{ id: "c1", stage: "waiting" }]), "c1", "a");
    expect(answer).toEqual({ chat: "c1", paired: false, stage: "waiting" });
    expect(note).toBe("Not paired yet: the inviter's app is offline. It pairs when both are online: keep this profile running (ghostly daemon --detach), then ghostly chat wait a --until paired");
  });

  it("is not paired while its knock is unanswered, though it has the inviter's key", async () => {
    // Found in a bug hunt: the join answered `paired` a second after its knock and left, and its goodbye replaced the
    // knock on the relays before the inviter read it: the inviter's chat stayed `waiting` ("Nobody joined this chat yet").
    for (const stage of ["resolving", "knocking"]) {
      expect((await join(session([{ id: "c1", stage }]), "c1")).answer).toEqual({ chat: "c1", paired: false, stage });
    }
  });

  it("waits for the inviter's answer, then says it paired", async () => {
    const s = session([{ id: "c1", stage: "resolving" }, { id: "c1", stage: "knocking" }, { id: "c1", stage: "connecting" }]);
    expect(await join(s, "c1")).toEqual({ answer: { chat: "c1", paired: true, stage: "connecting" } });
    for (const stage of ["answering", "on-dht"]) expect((await join(session([{ id: "c1", stage }]), "c1")).answer.paired).toBe(true);
    expect((await join(session([{ id: "c1", stage: "knocking", live: true }]), "c1")).answer.paired).toBe(true);
  });

  it("says a chat that paired before (the same invite joined again) paired", async () => {
    expect(await join(session([{ id: "c1", stage: null }]), "c1")).toEqual({ answer: { chat: "c1", paired: true, stage: null } });
  });

  it("names the chat by its id when it has no label one can type as is", async () => {
    const s = session(async () => { throw new Error("gone"); });
    expect(await join(s, "c1", "Bob Smith")).toMatchObject({ answer: { chat: "c1", paired: false, stage: null }, note: expect.stringMatching(/chat wait c1 --until paired$/) });
  });

  it("names the chat by its id when its label is one word a shell reads otherwise", async () => {
    // Found in a bug hunt: only a space sent the note to the id, so `--label "O'Brien"` read `chat wait O'Brien`, which
    // a shell holds for a closing quote, `$work` named no chat, and a backtick ran a command when pasted.
    const s = session([{ id: "c1", stage: "waiting" }]);
    for (const label of ["O'Brien", "$work", "`id`", "a(b)", "bob&"]) {
      expect((await join(s, "c1", label)).note).toMatch(/ghostly chat wait c1 --until paired$/);
    }
  });

  it("names the chat by its id when its label names another chat too", async () => {
    // Found in a bug hunt: a second join with the same `--label alice` (a new invite after one that never paired) was
    // told `chat wait alice --until paired`, which answered that "alice" names more than one chat.
    const s = session(async ({ chat }) => {
      if (chat === "c2") return { id: "c2", stage: "failed" };
      throw new CliError("bad_request", `${JSON.stringify(chat)} names more than one chat: use its id`);
    });
    expect((await join(s, "c2", "alice")).note).toMatch(/ghostly chat wait c2 --until paired$/);
  });

  it("says a live chat paired, without a note", async () => {
    expect(await join(session([{ id: "c1", stage: "live", live: true }]), "c1")).toEqual({ answer: { chat: "c1", paired: true, stage: "live" } });
  });
});
