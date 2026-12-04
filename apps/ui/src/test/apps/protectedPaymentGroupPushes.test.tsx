// covers: apps.pls-escrow-studio
import "fake-indexeddb/auto";
import { act, fireEvent, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GroupMemberView, GroupView, LinkView } from "@ghostly/browser/shared/types";
import { PlsEscrowStudioHost } from "../../miniapps/PlsEscrowStudioHost";
import { loadStudioLocale } from "../../miniapps/plsEscrowStudio/i18n";
import { fakeEngine, groupView, linkView } from "../fakeEngine";
import { renderApp } from "../render";

// Protected Payment opened from a chat reads the groups for its mediator choices: another group's typing, messages or
// members coming online change none of them, so they must neither draw the form again nor walk the choices again.

const counts = vi.hoisted(() => ({ renders: 0, sameNamed: 0 }));
vi.mock("../../lib/identities", async (actual) => {
  const real = await actual<typeof import("../../lib/identities")>();
  return {
    ...real,
    usePeerChats: (...a: Parameters<typeof real.usePeerChats>) => {
      counts.renders++;
      return real.usePeerChats(...a);
    },
  };
});
vi.mock("../../lib/groups", async (actual) => {
  const real = await actual<typeof import("../../lib/groups")>();
  return {
    ...real,
    sameNamed: (...a: Parameters<typeof real.sameNamed>) => {
      counts.sameNamed++;
      return real.sameNamed(...a);
    },
  };
});

await loadStudioLocale("en");

const key = (s: string) => s.padEnd(52, "y").slice(0, 52);
const settle = (ms = 10) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });

const linkOf = (i: number, patch: Partial<LinkView> = {}): LinkView =>
  linkView({ id: `link-${i}`, peerPubKeyZ32: key(`peer${i}`), profile: "paired-chat/1", label: `Contact ${i}`, dataLink: "open", ...patch });

const member = (k: string, nick: string | undefined, patch: Partial<GroupMemberView> = {}): GroupMemberView =>
  ({ key: k, role: "member", me: false, ...(nick !== undefined && { nick }), online: true, missing: 0, ...patch }) as GroupMemberView;

/** Group g as Protected Payment makes them: me, contact 0 (in the first two only) and contact g+1. */
function groupOf(g: number, patch: Partial<GroupView> = {}, extra: GroupMemberView[] = []): GroupView {
  const withSeller = g < 2;
  const other = g + 1;
  return groupView({
    id: `grp${g}`,
    name: `Group ${g}`,
    status: "active",
    canSend: true,
    myKey: key(`me${g}`),
    members: [
      member(key(`me${g}`), undefined, { me: true }),
      member(key(`g${g}m0`), withSeller ? "Contact 0" : "Someone"),
      member(key(`g${g}m${other}`), `Contact ${other}`),
      ...extra,
    ],
    memberLinks: { ...(withSeller && { "link-0": key(`g${g}m0`) }), [`link-${other}`]: key(`g${g}m${other}`) },
    ...patch,
  });
}

async function openFromChat() {
  const view = renderApp(<PlsEscrowStudioHost onClose={() => {}} chat={{ linkId: "link-0", contactName: "Contact 0" }} />, { route: "/apps" });
  await screen.findByTestId("pls-protected-amount", undefined, { timeout: 10_000 });
  await settle(30);
  return view;
}

async function arbOptionIds(): Promise<string[]> {
  const pill = screen.getByTestId("pls-protected-arb-pill");
  if (pill.tagName !== "BUTTON") return ["invite-later"];
  if (pill.getAttribute("aria-expanded") !== "true") {
    fireEvent.click(pill);
    await screen.findByTestId("pls-protected-arb-options");
  }
  return screen.getAllByTestId("pls-protected-arb-option").map((o) => o.getAttribute("data-value") ?? "");
}

afterEach(() => {
  counts.renders = 0;
  counts.sameNamed = 0;
});

describe("Protected Payment and other groups' activity", () => {
  it("draws nothing and walks no choices again for typing, messages or presence in a group, and once for a roster change", async () => {
    const C = 12, G = 8;
    const links = Array.from({ length: C }, (_, i) => linkOf(i));
    const groups = Array.from({ length: G }, (_, g) => groupOf(g));
    fakeEngine.setState({ settings: { nick: "Ana" } as never, links, groups });
    await openFromChat();
    const before = await arbOptionIds();
    expect(before).toContain(`shared:grp0:${key("g0m1")}`);

    counts.renders = 0;
    counts.sameNamed = 0;
    const pushes: [at: number, (k: number) => GroupView][] = [
      // A member typing on and off, in a group the seller is not in and in one they are.
      [G - 1, (k) => groupOf(G - 1, k % 2 ? {} : { typing: [{ key: key(`g${G - 1}m${G}`) }] } as Partial<GroupView>)],
      [0, (k) => groupOf(0, k % 2 ? {} : { typing: [{ key: key("g0m1") }] } as Partial<GroupView>)],
      // A message, and members going offline or missing messages.
      [G - 1, (k) => groupOf(G - 1, { lastMessageAt: 1_800_000_000_000 + k })],
      [1, (k) => { const g = groupOf(1); return { ...g, members: g.members.map((m) => ({ ...m, online: k % 2 === 0, missing: k })) }; }],
    ];
    for (const [at, push] of pushes) {
      for (let k = 0; k < 20; k++) {
        const next = [...groups];
        next[at] = push(k);
        fakeEngine.update({ links, groups: next });
        await settle(5);
      }
    }
    expect({ renders: counts.renders, sameNamed: counts.sameNamed }).toEqual({ renders: 0, sameNamed: 0 });
    expect(await arbOptionIds()).toEqual(before);

    // A new member in a group the seller is in: one draw, and the choices name them.
    counts.renders = 0;
    const next = [...groups];
    next[0] = groupOf(0, {}, [member(key("g0new"), "Newcomer")]);
    fakeEngine.update({ links, groups: next });
    await settle(30);
    expect(counts.renders).toBe(1);
    const after = await arbOptionIds();
    expect(after).toContain(`shared:grp0:${key("g0new")}`);
    expect(after.filter((id) => id !== `shared:grp0:${key("g0new")}`)).toEqual(before);
  }, 30_000);

  /** The mediator choices as the view has always made them, by id: what a faster walk must give, in the same order. */
  function expectedChoices(links: LinkView[], groups: GroupView[], sellerId: string): string[] {
    const seller = links.find((l) => l.id === sellerId);
    const eligible = groups.filter(
      (g) =>
        !(g.invitation && !(g.invitation.viaLink && g.status)) &&
        g.status !== "lost" &&
        g.canSend &&
        g.members.filter((m) => !m.me).length >= 2,
    );
    const out: string[] = [];
    const seen = new Set<string>();
    for (const grp of eligible) {
      const sKey = grp.memberLinks?.[sellerId];
      if (!sKey || !grp.members.some((m) => m.key === sKey)) continue;
      for (const m of grp.members) {
        if (m.me || m.key === sKey) continue;
        out.push(`shared:${grp.id}:${m.key}`);
        seen.add(`${grp.id}:${m.key}`);
      }
    }
    for (const c of links) {
      if (c.id.startsWith("group:") || c.blocked || !c.peerPubKeyZ32 || c.id === sellerId) continue;
      if (seller?.peerPubKeyZ32 && c.peerPubKeyZ32 === seller.peerPubKeyZ32) continue;
      const shared = eligible.find((grp) => {
        const sKey = grp.memberLinks?.[sellerId];
        const aKey = grp.memberLinks?.[c.id];
        return Boolean(sKey && aKey && sKey !== aKey) && grp.members.some((m) => m.key === sKey) && grp.members.some((m) => m.key === aKey);
      });
      if (shared && seen.has(`${shared.id}:${shared.memberLinks![c.id]}`)) continue;
      out.push(`contact:${c.id}`);
    }
    out.push("invite-later");
    return out;
  }

  /** A seeded mix of groups: rosters, links to keys in or out of the roster, two links to one key, lost, muted, invitations. */
  function randomProfile(seed: number): { links: LinkView[]; groups: GroupView[] } {
    let x = seed >>> 0;
    const rnd = () => {
      x = (x + 0x6d2b79f5) >>> 0;
      let t = Math.imul(x ^ (x >>> 15), 1 | x);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T,>(xs: readonly T[]) => xs[Math.floor(rnd() * xs.length)]!;
    const C = 14, G = 16;
    const links = Array.from({ length: C }, (_, i) =>
      linkOf(i, i > 0 && rnd() < 0.1 ? { peerPubKeyZ32: key("peer0") } : i > 0 && rnd() < 0.08 ? { peerPubKeyZ32: undefined } : {}),
    );
    const groups = Array.from({ length: G }, (_, g) => {
      const members: GroupMemberView[] = [member(key(`me${g}`), undefined, { me: true })];
      const memberLinks: Record<string, string> = {};
      for (let i = 0; i < C; i++) {
        const r = rnd();
        if (r < 0.35) {
          const k = key(`g${g}c${i}`);
          members.push(member(k, pick([`Contact ${i}`, "Ana", "Bob", undefined])));
          if (rnd() < 0.85) memberLinks[`link-${i}`] = k;
        } else if (r < 0.4) {
          memberLinks[`link-${i}`] = key(`g${g}gone${i}`);
        }
      }
      if (rnd() < 0.2) members.push(member(key(`g${g}stranger`), "Stranger"));
      const linked = Object.keys(memberLinks);
      if (linked.length >= 2 && rnd() < 0.15) memberLinks[linked[1]!] = memberLinks[linked[0]!]!;
      const r = rnd();
      return groupView({
        id: `grp${g}`,
        name: `Group ${g}`,
        status: r < 0.1 ? "lost" : "active",
        canSend: rnd() > 0.1,
        myKey: key(`me${g}`),
        members,
        memberLinks,
        ...(r > 0.92 && { invitation: { linkId: "link-1", contact: "Contact 1", admin: "x", members: 3, accepted: false } }),
      });
    });
    return { links, groups };
  }

  it("offers the same mediator choices, in the same order, on seeded random profiles", async () => {
    const kinds = new Set<string>();
    for (const seed of [1, 7, 42, 1204, 10972]) {
      const { links, groups } = randomProfile(seed);
      fakeEngine.setState({ settings: { nick: "Ana" } as never, links, groups });
      const view = await openFromChat();
      const expected = expectedChoices(links, groups, "link-0");
      expect({ seed, ids: await arbOptionIds() }).toEqual({ seed, ids: expected });
      for (const id of expected) kinds.add(id.split(":")[0]!);
      view.unmount();
    }
    // The profiles hold both kinds of choice, not only "invite later".
    expect([...kinds].sort()).toEqual(["contact", "invite-later", "shared"]);
  }, 60_000);
});
